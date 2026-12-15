import type { DiscussionPoint, NotebookEntry } from '@shared/library-notebook'
import type { DbClient } from '../../db/pool'
import { all } from '../../db/query'

export type Speech = {
  cursor: string
  question: string
  reviewed: DiscussionPoint['reviewed']
  point_reviews?: Record<string, 'saved' | 'ignored'>
}
const correction = /改成|改为|改一下|推翻|改主意|取消|删掉|去掉|作废|否决|不要再|不再是|不对|不是.{1,60}而是|还是让|重新设定/
const reconsider = /搁置|暂缓|暂时放下|先放一放|重新启用|重新采用|恢复原案|恢复原设定|改回|沿用原案|回到原方案/
const decision = /就这么定|确定|决定|就用|就让|定为|设定为|保留|记住|敲定/
const preference = /我(?:最|更|很|特别|就|不)?喜欢|我欣赏|吸引我|打动我|我在意的是|只借|只想借|只参考|不想借|不要借|别借|不想照搬|不要照搬|不想学|不想带入|不要带入/
const idea = /我想|我觉得|我希望|不如|可以让|设定|主角|男主|女主|世界观|背景|结局|伏笔|性格|身世|情节|动机|相识|从小|人物|故事发生/
const uncertain = /[?？]|要不要|是不是|能不能|可不可以|怎么|为什么|或许|也许|考虑一下|没确定|不确定|没决定|未决定|还没定/

// Extract author wording only. A possible match is a review hint, never an instruction to replace a note.
export function discussionPoints(row: Speech, notes: NotebookEntry[] = []): DiscussionPoint[] {
  const { question } = row
  if (question.length < 5 || /不要记录|别记住|不用记|不要记住/.test(question)) return []
  const lines = question
    .split(/(?<=[。！？!?；;\n])/u)
    .map((line) => line.trim())
    .filter(Boolean)
  // Preserve the two existing numbering schemes for decisions and pauses. New
  // preferences get unused suffixes even if they precede a previously reviewed line.
  const legacy = (s: string) => correction.test(s) || decision.test(s)
  const decisions = lines.filter(legacy)
  const prior = lines.filter((s) => legacy(s) || reconsider.test(s))
  const fallback = prior.length ? -1 : lines.findIndex((s) => idea.test(s))
  const selected = lines.filter((s, i) => i === fallback || legacy(s) || reconsider.test(s) || preference.test(s))
  if (!selected.length) {
    const question = lines.find((s) => uncertain.test(s))
    if (question) selected.push(question)
  }
  let decisionId = 0, pauseId = decisions.length, preferenceId = prior.length
  return selected.map((line, i) => {
    const multiple = selected.length > 1
    let suffix = i + 1
    if (prior.length > 1) {
      if (!legacy(line) && !reconsider.test(line)) suffix = ++preferenceId
      else if (decisions.length < 2 || legacy(line)) suffix = ++decisionId
      else suffix = ++pauseId
    }
    const cursor = multiple ? row.cursor + '.' + suffix : row.cursor
    const reviewed = row.reviewed || row.point_reviews?.[cursor] || ''
    // Clients use original as the editable text. Never prefill a sibling decision.
    return makePoint(cursor, reviewed, line, multiple ? line : question, notes)
  })
}

export function discussionPoint(row: Speech, notes: NotebookEntry[] = []) {
  const pending = discussionPoints(row, notes).filter((p) => !p.reviewed)
  return pending.find((p) => p.label === '修正') ?? pending.find((p) => p.label !== '待解问题') ?? pending[0]
}

function makePoint(cursor: string, reviewed: Speech['reviewed'], line: string, original: string, notes: NotebookEntry[]): DiscussionPoint {
  const label = uncertain.test(line) ? '待解问题' : correction.test(line) || reconsider.test(line) ? '修正' : decision.test(line) ? '决定' : '想法'
  const matches = notes.filter(({ data }) => data.kind !== '参考' && data.kind !== '临时试写' && original.includes(data.title))
  const target = matches.length === 1 ? matches[0] : undefined
  const kind =
    target?.data.kind ??
    (/世界观|魔法|规则/.test(line)
      ? '世界观'
      : /人物|女主|男主|主角|性格|身世|从小/.test(line)
        ? '人物'
        : /背景|时代|故事发生/.test(line)
          ? '故事背景'
          : /情节|结局|伏笔/.test(line)
            ? '情节'
            : '项目记忆')
  const excerpt = line.length > 180 ? line.slice(0, 179).replace(/[\uD800-\uDBFF]$/, '') + '…' : line
  const title =
    target?.data.title ??
    (excerpt
      .split(/[，。？！、：]/)[0]
      ?.slice(0, 22)
      .replace(/[\uD800-\uDBFF]$/, '') ||
      kind)
  return { cursor, label, kind, title, excerpt, original, target: target?.id, reviewed }
}

export function visibleLibraryTurn(restrictedParam: string) {
  return (
    '(' + restrictedParam + " OR (NOT t.restricted AND NOT EXISTS (SELECT 1 FROM novels n WHERE n.id=ANY(t.dependencies) AND n.content_rating='restricted')))"
  )
}

export function olderPoints(rows: Speech[]) {
  // Rows arrive newest first. Reverse within each turn too before taking the latest ten.
  const points = rows.flatMap((r) => discussionPoints(r).reverse()).filter((p) => !p.reviewed)
  const key = (p: DiscussionPoint) => p.label === '修正' || p.label === '决定'
  const other = points.filter((p) => !key(p))
  const preferred = (p: DiscussionPoint) => p.label === '想法' && preference.test(p.excerpt)
  const selected = new Set([...points.filter(key), ...other.filter(preferred), ...other.filter((p) => !preferred(p))].slice(0, 10))
  return points
    .filter((p) => selected.has(p))
    .reverse()
    .map(({ cursor, excerpt }) => ({ cursor, excerpt }))
}

export async function discussion(db: DbClient, session: string, restricted: boolean, entries: NotebookEntry[]) {
  const rows = await all<Speech>(
    db,
    `SELECT t.id::text AS cursor,t.question,t.review_state AS reviewed,t.point_reviews FROM ai_library_turns t
     WHERE t.session_id=$1 AND t.answer IS NOT NULL AND ${visibleLibraryTurn('$2')} ORDER BY t.id DESC LIMIT 120`,
    [session, restricted],
  )
  const points = rows.flatMap((r) => discussionPoints(r, entries))
  const earlier = new Set(olderPoints(rows.slice(10)).map((p) => p.cursor))
  const pending = new Set(points.filter((p) => !p.reviewed).slice(0, 20))
  return points.filter((p, i) => i < 20 || pending.has(p) || earlier.has(p.cursor))
}
