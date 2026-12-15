import { createHash } from 'node:crypto'
import type { Db } from '../../db/pool'
import { all } from '../../db/query'
import type { ContinuationSnapshotV1 } from './writing'
import { cleanStoryText } from './story-memory'

// Origin describes the recorded write path, not proof of authorship.
// Use alias c in every query. Even older publications may have only a generation link.
export const originSql = `CASE
  WHEN c.source_type='ai' OR c.ai_task_id<>'' OR EXISTS (
    SELECT 1 FROM ai_generations g WHERE g.chapter_id=c.id AND g.novel_id=c.novel_id
      AND g.kind IN ('continue','write_chapter') AND g.status='published') THEN 'AI发布'
  WHEN EXISTS (SELECT 1 FROM ai_chapter_edit_history h WHERE h.chapter_id=c.id AND h.novel_id=c.novel_id) THEN '有AI编辑记录'
  WHEN c.source_type='editor-revised' THEN '编辑器修订'
  WHEN c.source_type='editor' THEN '编辑器录入'
  WHEN c.source_type='import' OR c.source_url<>'' THEN '外部来源'
  ELSE '来源未知' END`

type Origin = 'AI发布' | '有AI编辑记录' | '编辑器修订' | '编辑器录入' | '外部来源' | '来源未知'
type Row = { id: string; title: string; sort_order: number; search_revision: number; origin: Origin; content: string }
export const generated = (origin?: Origin) => origin === 'AI发布' || origin === '有AI编辑记录'

function sample(row: Row) {
  const text = cleanStoryText(row.content)
  const lines = text.split(/\n+/u).map(line => line.trim()).filter(Boolean)
  const lengths = lines.map(line => Array.from(line).length).sort((a, b) => a - b)
  const median = Math.round((lengths[Math.floor((lines.length - 1) / 2)]! + lengths[Math.floor(lines.length / 2)]!) / 2)
  const quoted = lines.filter(line => /“[^”]+”|「[^」]+」|『[^』]+』/u.test(line)).length
  // Preserve exchanges and paragraph breaks. A lone acknowledgement is rarely a useful sample.
  const opening = lines.slice(0, 8).join('\n')
  const excerpt = Array.from(opening).slice(0, 180).join('')
  const stop = Math.max(...['。', '！', '？', '”', '」', '』', '\n'].map(mark => excerpt.lastIndexOf(mark)))
  return { chapterId: row.id, revision: Number(row.search_revision), title: row.title, sortOrder: row.sort_order,
    origin: row.origin, fingerprint: createHash('sha256').update(text).digest('hex'),
    excerpt: excerpt.length < opening.length && stop >= 60 ? excerpt.slice(0, stop + 1).trimEnd() : excerpt,
    ...(lines.length >= 5 ? { median, quotedPercent: Math.round(100 * quoted / lines.length) } : {}) }
}

export type StyleBaseline = {
  recent: Array<{ chapterId: string; origin: Origin }>
  examples: ReturnType<typeof sample>[]
  differences: string[]
}

// Only fetch bodies for the earliest and latest attributable examples plus
// recent chapters. A new task sees current revisions without a full-book analysis.
export async function styleBaseline(db: Db, novelId: string, anchor: ContinuationSnapshotV1['anchor'], recentIds: string[]): Promise<StyleBaseline> {
  const rows = await all<Row>(db, `WITH origins AS (
    SELECT c.id,c.sort_order,` + originSql + ` AS origin FROM chapters c
    WHERE c.novel_id=$1 AND (c.sort_order,c.id)<=($2,$3) AND c.content<>''
  ), candidates AS (
    SELECT * FROM origins WHERE origin IN ('外部来源','编辑器录入','编辑器修订')
  ), chosen AS (
    (SELECT id FROM candidates ORDER BY sort_order,id LIMIT 1)
    UNION (SELECT id FROM candidates ORDER BY sort_order DESC,id DESC LIMIT 1)
    UNION (SELECT id FROM candidates WHERE origin='编辑器修订' ORDER BY sort_order DESC,id DESC LIMIT 1)
  )
  SELECT c.id,c.title,c.sort_order,c.search_revision,c.content,o.origin
    FROM origins o JOIN chapters c ON c.id=o.id
    WHERE o.id=ANY($4::text[]) OR o.id IN (SELECT id FROM chosen)
    ORDER BY c.sort_order,c.id`, [novelId, anchor.sortOrder, anchor.chapterId, recentIds])
  const recent = rows.filter(row => recentIds.includes(row.id)).map(row => ({ chapterId: row.id, origin: row.origin }))
  const known = rows.filter(row => !generated(row.origin) && row.origin !== '来源未知')
  const edited = known.filter(item => item.origin === '编辑器修订').at(-1)
  const examples = known.filter((row, i) => i === 0 || i === known.length - 1 || row === edited)
    .map(sample).filter(s => s.excerpt)
  const differences: string[] = []
  const latest = rows.at(-1)
  const base = examples.at(-1)
  if (latest && base && generated(latest.origin)) {
    const current = sample(latest)
    if (base.median && current.median && base.quotedPercent !== undefined && current.quotedPercent !== undefined) {
      if (current.median >= base.median * 2 || base.median >= current.median * 2)
        differences.push(current.median > base.median ? '近期段落偏长' : '近期段落偏短')
      if (Math.abs(base.quotedPercent - current.quotedPercent) >= 35)
        differences.push(current.quotedPercent > base.quotedPercent ? '近期含引号段落比例较高' : '近期含引号段落比例较低')
    }
  }
  return { recent, examples, differences }
}
