import type { AgentChapterPlan, AgentPlanInputs, AgentWritingReferenceSnapshot } from '@shared/ai-agent'
import type { DbClient } from '../../db/pool'
import { all, first } from '../../db/query'
import { activeAgentMemories } from './agent-memory'
import { chapterEvidence } from './agent-retrieval'
import { AiError } from './client'
import { readWritingInputReceipt, writingInputHash } from './writing-input-receipt'
import { checkContinuityPoints } from './agent-continuity-evidence'

type Scope = { id: string; novelId: string; afterChapterId: string; brief: string }
type Chapter = { id: string; title: string; sort_order: number; content: string; search_revision: number }
const versions = (items: AgentPlanInputs['references']) => items.map(({ id, title, revision }) => ({ id, title, revision }))

export async function reviewAgentPlanInputs(db: DbClient, userId: string, session: Scope, plan: AgentChapterPlan, references: AgentWritingReferenceSnapshot[]) {
  const agreements = (await activeAgentMemories(db, userId, session.novelId))
    .map(({ id, title, content, revision }) => ({ id, title, content, revision }))
  const anchor = session.afterChapterId ? await first<Chapter>(db,
    'SELECT id,title,sort_order,content,search_revision FROM chapters WHERE id=$1 AND novel_id=$2',
    [session.afterChapterId, session.novelId]) : undefined
  if (session.afterChapterId && !anchor) throw new AiError('conflict', '此对话的续写起点已删除，请重新选择起点', 409)
  const previous = await all<{ task_id: string; params_json: string }>(db,
    `SELECT a.task_id,g.params_json FROM ai_agent_artifacts a
     JOIN ai_generations g ON position(a.task_id in g.params_json)>0
     WHERE a.session_id=$1 AND g.novel_id=$2 AND g.created_by=$3 AND g.deleted_at=0
       AND g.kind IN ('continue','write_chapter') AND position('writingInputReceipt' in g.params_json)>0
     ORDER BY g.created_at DESC,g.id DESC LIMIT 12`, [session.id, session.novelId, userId])
  const receipt = previous.find(item => {
    try { return JSON.parse(item.params_json).taskId === item.task_id && !!readWritingInputReceipt(item.params_json) }
    catch { return false }
  })
  const input = receipt && readWritingInputReceipt(receipt.params_json)
  const inputChapters = Array.isArray(input?.chapters) ? input.chapters.filter(item => typeof item?.id === 'string') : []
  const inputMaterials = Array.isArray(input?.materials) ? input.materials.filter(item => typeof item?.label === 'string') : []
  const chapterIds = new Set(inputChapters.map(item => item.id))
  for (const item of inputMaterials) if (item.chapterId && item.revision) chapterIds.add(item.chapterId)
  const chapters = chapterIds.size ? await all<Chapter>(db,
    'SELECT id,title,sort_order,content,search_revision FROM chapters WHERE novel_id=$1 AND id=ANY($2::text[])',
    [session.novelId, [...chapterIds]]) : []
  const byId = new Map(chapters.map(chapter => [chapter.id, chapter]))
  const changed = new Map<string, AgentPlanInputs['changedChapters'][number]>()
  for (const item of inputChapters) {
    const current = byId.get(item.id)
    if (!current || writingInputHash(current.content) !== item.fingerprint) {
      const after = Number(current?.search_revision)
      const comparison = Number.isSafeInteger(item.revision) && item.revision >= 0 && after > item.revision
        ? { before: item.revision, after } : undefined
      changed.set(item.id, { id: item.id, title: current?.title || item.title, missing: !current, comparison })
    }
  }
  for (const item of inputMaterials) {
    if (!item.chapterId || !item.revision || changed.has(item.chapterId)) continue
    const current = byId.get(item.chapterId)
    if (!current || chapterEvidence({ novelId: session.novelId }, current).revision !== item.revision)
      changed.set(item.chapterId, { id: item.chapterId, title: current?.title || item.label.replace(/^原文章节 · /, ''), missing: !current })
  }
  const publicAnchor = anchor ? { id: anchor.id, title: anchor.title, revision: Number(anchor.search_revision) + 1 } : undefined
  const continuityPoints = await checkContinuityPoints(db, session, plan.continuityPoints)
  const preview: AgentPlanInputs = {
    revision: plan.revision,
    version: writingInputHash(JSON.stringify([session.id, plan.revision, session.brief, versions(agreements), versions(references), publicAnchor,
      anchor && writingInputHash(anchor.content), [...chapterIds].map(id => {
        const chapter = byId.get(id)
        return chapter ? chapterEvidence({ novelId: session.novelId }, chapter).revision : null
      }), continuityPoints.map(point => point.stale)])),
    brief: session.brief,
    agreements: versions(agreements), references: versions(references), anchor: publicAnchor, changedChapters: [...changed.values()],
    ...(continuityPoints.length ? { continuityPoints } : {}),
  }
  return { preview, agreements }
}
