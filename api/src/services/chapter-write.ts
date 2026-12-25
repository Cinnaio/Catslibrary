import type { DbClient } from '../db/pool'
import { first } from '../db/query'

export type ChapterWriteFields = { title?: string; content: string; order?: number; sourceUrl?: string; editor?: boolean }

/** Book imports also lock the novel before locking or inserting chapters. */
export async function lockChapterNovel(db: DbClient, novelId: string): Promise<boolean> {
  return Boolean(await first(db, 'SELECT id FROM novels WHERE id=$1 FOR UPDATE', [novelId]))
}

/** The caller locks and verifies the chapter in the same transaction before invoking this write. */
export async function writeLockedChapter(db: DbClient, id: string, novelId: string, fields: ChapterWriteFields, now = Date.now()) {
  const wordCount = fields.content.replace(/<[^>]*>/g, '').length
  const row = await first<Record<string, unknown>>(db, `UPDATE chapters SET title=COALESCE($1,title),
    content=$2, sort_order=COALESCE($3,sort_order), word_count=$4, source_url=COALESCE($5,source_url),
    incoming_body_origin=CASE WHEN $8 THEN '手动编辑' ELSE 'AI 改写' END,
    source_type=CASE WHEN $8 AND content IS DISTINCT FROM $2 AND source_type<>'ai' AND ai_task_id=''
      THEN 'editor-revised' ELSE source_type END
    WHERE id=$6 AND novel_id=$7 RETURNING *`,
  [fields.title ?? null, fields.content, fields.order ?? null, wordCount, fields.sourceUrl ?? null, id, novelId, !!fields.editor])
  if (!row) throw new Error('Locked chapter was removed')
  await db.query('UPDATE novels SET updated_at=GREATEST(updated_at,$1) WHERE id=$2', [now, novelId])
  return row
}
