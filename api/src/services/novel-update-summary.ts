import type { DbClient } from '../db/pool'
import { all } from '../db/query'
import type { PendingChapterCounts } from '@shared/novel-updates'

export interface SourceChapterCandidate {
  url: string
  title: string
  order: number
  access: 'public' | 'protected' | 'unknown'
}

/** 每次读取都与当前已入库章节对照，入库、导入和删除后不留下过期的待更新计数。 */
export async function getPendingChapterCounts(db: DbClient, novelIds: string[]): Promise<Map<string, PendingChapterCounts>> {
  if (!novelIds.length) return new Map()
  const rows = await all<{ id: string; known: boolean; total: number; protected: number; public: number; unknown: number }>(
    db,
    `
    SELECT n.id, n.source_chapter_snapshot IS NOT NULL AS known, counts.*
    FROM novels n CROSS JOIN LATERAL (
      SELECT COUNT(*)::integer AS total,
        COUNT(*) FILTER (WHERE item->>'access'='protected')::integer AS protected,
        COUNT(*) FILTER (WHERE item->>'access'='public')::integer AS public,
        COUNT(*) FILTER (WHERE item->>'access'='unknown')::integer AS unknown
      FROM jsonb_array_elements(COALESCE(n.source_chapter_snapshot, '[]'::jsonb)) item
      -- 分开匹配链接与标题序号，让数据库可以分别按等值条件关联。
      WHERE NOT EXISTS (
        SELECT 1 FROM chapters c WHERE c.novel_id=n.id AND c.source_url=item->>'url'
      )
      AND NOT EXISTS (
        SELECT 1 FROM chapters c WHERE c.novel_id=n.id AND c.source_url=''
          AND TRIM(c.title)=item->>'title' AND c.sort_order::text=item->>'order'
      )
      -- 只有片段链接允许跨来源按标题和序号匹配，普通链接跳过这一轮查找。
      AND (COALESCE(item->>'url','') NOT LIKE '%#chapter-%' OR NOT EXISTS (
        SELECT 1 FROM chapters c WHERE c.novel_id=n.id
          AND TRIM(c.title)=item->>'title' AND c.sort_order::text=item->>'order'
      ))
      AND NOT EXISTS (
        SELECT 1 FROM scrape_chapter_identities i JOIN chapters c ON c.id=i.chapter_id AND c.novel_id=i.novel_id
        WHERE i.novel_id=n.id AND i.last_url=item->>'url'
      )
      -- 批量求出完整映射，避免按每个目录项重复聚合。两侧键都排除 NULL。
      AND (n.id,COALESCE(item->>'url','')) NOT IN (
        SELECT r.novel_id,m.source_url FROM source_chapter_mappings m
        JOIN source_sync_runs r ON r.id=m.sync_run_id AND r.status='applied'
        JOIN chapters c ON c.id=m.local_chapter_id AND c.novel_id=r.novel_id
        WHERE r.novel_id=ANY($1::text[]) AND m.source_url<>''
        GROUP BY r.novel_id,m.source_url,m.sync_run_id,m.source_chapter_key
        HAVING COUNT(DISTINCT m.local_chapter_id)>=MAX(m.part_count)
      )
    ) counts WHERE n.id=ANY($1::text[])`,
    [novelIds],
  )
  return new Map(
    rows.map((row) => [
      row.id,
      {
        pendingChapterCount: row.known ? row.total : null,
        pendingProtectedChapterCount: row.known ? row.protected : null,
        pendingPublicChapterCount: row.known ? row.public : null,
        pendingUnknownChapterCount: row.known ? row.unknown : null,
      },
    ]),
  )
}
