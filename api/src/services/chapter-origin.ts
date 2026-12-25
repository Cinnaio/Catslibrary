import type { DbClient } from '../db/pool'
import { all } from '../db/query'

export function webOrigin(url: string, channel = '网页抓取') {
  try {
    const source = new URL(url)
    if (['http:', 'https:'].includes(source.protocol)) return channel + ' · ' + source.hostname
  } catch { /* The channel is known even when the URL is missing. */ }
  return channel
}

export function importOrigin(run: {
  source_type: string; source_url: string; source_label: string
  supplementary_binding_id?: string; supplementary_backup_job_id?: string
}) {
  if (run.source_type === 'url' && !run.supplementary_binding_id) return webOrigin(run.source_url, '链接导入')
  const channel = run.supplementary_backup_job_id ? '蓝奏备用源' : run.supplementary_binding_id ? '蓝奏附加源' : '文件导入'
  const file = run.source_label.split(/[?#]/)[0]?.split(/[\\/]/).pop()?.trim().slice(0, 120)
  return file ? channel + ' · ' + file : channel
}

type OriginRow = {
  id: string; title: string; position: number; body_origin: string | null; saved_at: number | null
  source_type: string; source_url: string; backup: boolean; original: boolean
}

function describe(row: OriginRow) {
  if (row.body_origin) return row.body_origin
  if (!row.original) return '来源未记录'
  if (row.backup) return '蓝奏备用源'
  if (row.source_type === 'ai') return 'AI 发布'
  if (row.source_type === 'editor') return '手动新增'
  if (row.source_type === 'import') return webOrigin(row.source_url, '历史导入')
  if (/^https?:\/\//i.test(row.source_url)) return webOrigin(row.source_url, '网页来源（推断）')
  return '来源未记录'
}

// The mobile directory groups adjacent chapters before filtering. Read only
// attribution metadata from one snapshot, without repeating labels per chapter.
export async function chapterOrigins(db: DbClient, novelId: string, page: number, query: string, directory = false) {
  const rows = await all<OriginRow>(db, `SELECT c.id,c.title,c.sort_order AS position,c.body_origin,
    floor(extract(epoch FROM c.content_saved_at)*1000)::bigint AS saved_at,
    c.source_type,c.source_url,c.followup_backup_number IS NOT NULL AS backup,
    CASE WHEN c.body_origin IS NULL THEN NOT EXISTS (
      SELECT 1 FROM chapter_revisions r WHERE r.novel_id=c.novel_id AND r.chapter_id=c.id
        AND r.kind='updated' AND (r.content_changed OR r.source_changed)
    ) ELSE false END AS original
    FROM chapters c WHERE c.novel_id=$1 AND ($2='' OR c.sort_order::text=$2 OR strpos(lower(c.title),lower($2))>0)
    ORDER BY c.sort_order DESC,c.id DESC ` + (directory ? '' : 'LIMIT 21 OFFSET $3'),
  directory ? [novelId, ''] : [novelId, query.trim().slice(0, 100), page * 20])
  function item(row: OriginRow) {
    return { id: row.id, title: row.title, order: row.position,
      savedAt: row.saved_at == null ? null : Number(row.saved_at) }
  }
  if (directory) {
    const groups: Array<{ origin: string; kind: 'known' | 'inferred' | 'unknown'; chapters: ReturnType<typeof item>[] }> = []
    for (const row of rows) {
      const origin = describe(row)
      const last = groups.at(-1)
      if (last && last.origin === origin) last.chapters.push(item(row))
      else groups.push({
        origin, kind: origin === '来源未记录' ? 'unknown' : origin.startsWith('网页来源（推断）') ? 'inferred' : 'known',
        chapters: [item(row)],
      })
    }
    return { groups, items: [], hasMore: false }
  }
  return { items: rows.slice(0, 20).map(row => ({ ...item(row), origin: describe(row) })), hasMore: rows.length > 20 }
}
