import type { DiscussionPoint, NotebookEntry } from '@shared/library-notebook'
import type { DbClient } from '../../db/pool'
import { all } from '../../db/query'

type Speech = { cursor: string; question: string; reviewed: DiscussionPoint['reviewed'] }
const correction = /改成|改为|改一下|推翻|改主意|取消|删掉|去掉|作废|否决|不要再|不再是|不对|不是.{1,60}而是|还是让|重新设定/
const decision = /就这么定|确定|决定|就用|就让|定为|设定为|保留|记住|敲定/
const idea = /我想|我觉得|我希望|不如|可以让|设定|主角|男主|女主|世界观|背景|结局|伏笔|性格|身世|情节|动机|相识|从小|人物|故事发生/
const uncertain = /[?？]|要不要|是不是|能不能|可不可以|怎么|为什么|或许|也许|考虑一下|没确定|不确定|没决定|未决定|还没定/

// Extract author wording only. A possible match is a review hint, never an instruction to replace a note.
export function discussionPoint(row: Speech, notes: NotebookEntry[] = []): DiscussionPoint | undefined {
  const { cursor, question, reviewed } = row
  const lines = question
    .split(/(?<=[。！？!?\n])/u)
    .map((line) => line.trim())
    .filter(Boolean)
  const line =
    lines.find((s) => correction.test(s)) ?? lines.find((s) => decision.test(s)) ?? lines.find((s) => idea.test(s)) ?? lines.find((s) => uncertain.test(s))
  if (!line || question.length < 5 || /不要记录|别记住|不用记|不要记住/.test(question)) return
  const label = uncertain.test(line) ? '待解问题' : correction.test(line) ? '修正' : decision.test(line) ? '决定' : '想法'
  const matches = notes.filter(({ data }) => data.kind !== '参考' && data.kind !== '临时试写' && question.includes(data.title))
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
  return { cursor, label, kind, title, excerpt, original: question, target: target?.id, reviewed }
}

export function visibleLibraryTurn(restrictedParam: string) {
  return (
    '(' + restrictedParam + " OR (NOT t.restricted AND NOT EXISTS (SELECT 1 FROM novels n WHERE n.id=ANY(t.dependencies) AND n.content_rating='restricted')))"
  )
}

export function olderPoints(rows: Speech[]) {
  const points = rows
    .filter((r) => !r.reviewed)
    .map((r) => discussionPoint(r))
    .filter((p) => !!p)
  const key = (p: DiscussionPoint) => p.label === '修正' || p.label === '决定'
  const selected = new Set([...points.filter(key), ...points.filter((p) => !key(p))].slice(0, 10))
  return points
    .filter((p) => selected.has(p))
    .reverse()
    .map(({ cursor, excerpt }) => ({ cursor, excerpt }))
}

export async function discussion(db: DbClient, session: string, restricted: boolean, entries: NotebookEntry[]) {
  const rows = await all<Speech>(
    db,
    `SELECT t.id::text AS cursor,t.question,t.review_state AS reviewed FROM ai_library_turns t
     WHERE t.session_id=$1 AND t.answer IS NOT NULL AND ${visibleLibraryTurn('$2')} ORDER BY t.id DESC LIMIT 120`,
    [session, restricted],
  )
  const points = rows.map((r) => discussionPoint(r, entries)).filter((p): p is DiscussionPoint => !!p)
  const earlier = new Set(olderPoints(rows.slice(10)).map((p) => p.cursor))
  return points.filter((p, i) => i < 20 || earlier.has(p.cursor))
}
