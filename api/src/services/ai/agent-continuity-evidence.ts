import type { AgentChapterPlan, AgentContinuityPoint, AgentEvidence, AgentSession } from '@shared/ai-agent'
import type { DbClient } from '../../db/pool'
import { all } from '../../db/query'
import { chapterEvidence } from './agent-retrieval'
import { AiError } from './client'
import { createMaterialBlock } from './prompt-material'

type Scope = Pick<AgentSession, 'id' | 'novelId' | 'afterChapterId'>
type PointInput = Pick<AgentContinuityPoint, 'kind' | 'statement' | 'person' | 'access' | 'sourceId' | 'quote'>
const kinds = { opening: '开场承接', timeline: '时间与地点', state: '人物或物件状态', knowledge: '人物知情' } as const
const accesses = { seen: '亲见', heard: '听到或转述', read: '读到', uncertain: '尚未得知或仅能推测' } as const
const LIMIT = 5
const invalid = (message: string) => new AiError('invalid', message, 422)

export function parseContinuityPoints(value: unknown): PointInput[] | undefined {
  if (value === undefined) return undefined
  let list: unknown
  try { list = typeof value === 'string' ? JSON.parse(value) : value } catch { throw invalid('续写要点须为有效 JSON') }
  if (!Array.isArray(list) || list.length > LIMIT) throw invalid('续写要点最多五条')
  return list.map((item: Partial<PointInput> | null) => {
    if (!item || typeof item.kind !== 'string' || !Object.hasOwn(kinds, item.kind) || typeof item.statement !== 'string' ||
      !item.statement.trim() || item.statement.length > 180 || typeof item.sourceId !== 'string' || !/^[a-f0-9]{24}$/u.test(item.sourceId) ||
      typeof item.quote !== 'string' || item.quote.trim().length < 4 || item.quote.length > 240)
      throw invalid('续写要点须包含类型、简短说明、片段编号和逐字原句')
    if (item.kind === 'knowledge' && (typeof item.person !== 'string' || !item.person.trim() || item.person.length > 60 ||
      typeof item.access !== 'string' || !Object.hasOwn(accesses, item.access))) throw invalid('人物知情要点须填写人物和知情来源')
    return { kind: item.kind, statement: item.statement.trim(), sourceId: item.sourceId, quote: item.quote,
      ...(item.kind === 'knowledge' ? { person: item.person!.trim(), access: item.access } : {}) }
  })
}

export async function readSessionChapterEvidence(db: DbClient, sessionId: string, ids: string[]) {
  if (!ids.length) return []
  return (await all<{ source: AgentEvidence }>(db, `
    SELECT DISTINCT ON (source->>'id') source FROM ai_agent_events e
    CROSS JOIN LATERAL jsonb_array_elements(COALESCE(e.metadata->'sources','[]')) AS material(source)
    WHERE e.session_id=$1 AND e.role='activity' AND source->>'kind'='chapter' AND source->>'id'=ANY($2::text[])
    ORDER BY source->>'id',e.id DESC`, [sessionId, ids])).map(row => row.source)
}

/** Resolve only exact quotations in the current session’s recorded chapter excerpts. */
export async function resolveContinuityPoints(db: DbClient, session: Scope, input: PointInput[]): Promise<AgentContinuityPoint[]> {
  const sources = await readSessionChapterEvidence(db, session.id, input.map(point => point.sourceId))
  const points = input.map(point => {
    const source = sources.find(item => item.id === point.sourceId)
    const index = source?.excerpt.indexOf(point.quote) ?? -1
    if (!source?.chapterId || source.novelId !== session.novelId || index < 0 || source.excerpt.indexOf(point.quote, index + 1) >= 0)
      throw invalid('续写要点须逐字引用本会话查阅过的原文。重复句请用更长的原句定位')
    return { ...point, chapterId: source.chapterId, title: source.title, revision: source.revision, offset: source.offset + index }
  })
  if ((await checkContinuityPoints(db, session, points)).some(point => point.stale))
    throw new AiError('conflict', '续写原文已变化或超出起点，请重新查阅', 409)
  return points
}

export async function checkContinuityPoints(db: DbClient, session: Scope, points: AgentContinuityPoint[] = []) {
  if (!points.length) return []
  const chapters = await all<{ id: string; title: string; sort_order: number; content: string }>(db, `
    SELECT c.id,c.title,c.sort_order,c.content FROM chapters c JOIN chapters anchor ON anchor.id=$2 AND anchor.novel_id=c.novel_id
    WHERE c.novel_id=$1 AND c.id=ANY($3::text[]) AND (c.sort_order,c.id)<=(anchor.sort_order,anchor.id)`,
    [session.novelId, session.afterChapterId, points.map(point => point.chapterId)])
  const current = new Map(chapters.map(chapter => [chapter.id, { content: chapter.content, revision: chapterEvidence(session, chapter).revision }]))
  return points.map(point => {
    const chapter = current.get(point.chapterId)
    return { ...point, stale: !chapter || chapter.revision !== point.revision || chapter.content.slice(point.offset, point.offset + point.quote.length) !== point.quote }
  })
}

export async function visibleContinuityPlan(db: DbClient, session: Scope, plan?: AgentChapterPlan | null) {
  if (!plan?.continuityPoints?.length) return plan
  const continuityPoints = (await checkContinuityPoints(db, session, plan.continuityPoints))
    .filter(point => !point.stale).map(({ stale: _stale, ...point }) => point)
  return { ...plan, continuityPoints }
}

export function continuityPointMaterial(point: AgentContinuityPoint, index: number) {
  const label = point.kind === 'knowledge' && point.person && point.access
    ? `${kinds.knowledge} · ${point.person}（${accesses[point.access]}）` : kinds[point.kind]
  return createMaterialBlock({ id: `continuity-point-${index + 1}`, kind: 'published_context',
    text: `${label}：${point.statement}\n《${point.title}》原文：${point.quote}`,
    source: { field: 'continuity_point', chapterId: point.chapterId, revision: point.revision }, required: true })
}
