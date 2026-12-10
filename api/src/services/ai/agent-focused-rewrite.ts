import type { Db } from '../../db/pool'
import { first, withTx } from '../../db/query'
import { scopedAgentDraft } from './agent-actions'
import { appendAgentEvent, getAgentSession, requireAgentArtifact, trackAgentArtifact } from './agent-store'
import { buildChapterEditParams, parseChapterEdit } from './chapter-edit'
import { AiError } from './client'
import { generationContentRevision } from './generations'
import { scopedEditableChapter } from './agent-retrieval'
import { buildRewriteTaskParams, parseRewriteSuggestion, parseRewriteTaskParams, validateRewriteSelection } from './rewrite'
import { focusRewriteSelection } from './rewrite-selection'
import { getAiSettings } from './settings'
import { countActiveWritingTasks, createAiTask } from './tasks'

export async function queueAgentFocusedRewrite(db: Db, userId: string, sessionId: string, taskId: string, body: Record<string, unknown>) {
  if (typeof body.instruction !== 'string' || !body.instruction.trim() || body.instruction.includes('\0') || Array.from(body.instruction.trim()).length > 2000)
    throw new AiError('invalid', '请填写 1–2000 字的局部调整要求', 422)
  const instruction = body.instruction.trim()
  const settings = await getAiSettings(db)
  return withTx(db, async query => {
    const scoped = { query }
    if (!(await first(scoped, 'SELECT id FROM ai_agent_sessions WHERE id=$1 AND user_id=$2 FOR UPDATE', [sessionId, userId])))
      throw new AiError('invalid', '创作对话不存在', 404)
    const session = await getAgentSession(scoped, userId, sessionId)
    const previous = await requireAgentArtifact(scoped, sessionId, taskId)
    if (previous.userId !== userId || previous.novelId !== session.novelId || previous.status !== 'completed' ||
      (previous.kind !== 'rewrite_selection' && previous.kind !== 'chapter_edit'))
      throw new AiError('invalid', '这份改写建议暂不可调整', 409)
    const kind: 'rewrite_selection' | 'chapter_edit' = previous.kind
    const { params, suggestion } = await (async () => {
      if (kind === 'chapter_edit') {
        const edit = parseChapterEdit(previous.params, previous.result)
        if (!edit) throw new AiError('invalid', '无法读取上次章节建议', 409)
        const chapter = await scopedEditableChapter(scoped, session, edit.params.chapterId, true)
        const params = buildChapterEditParams(session, chapter, { ...edit.params, instruction })
        return { params: { ...params, agentContext: edit.params.agentContext }, suggestion: edit.suggestion }
      }
      let old
      try { old = parseRewriteTaskParams(JSON.parse(previous.params || '{}')) }
      catch { throw new AiError('invalid', '无法读取上次草稿建议', 409) }
      const suggestion = old && parseRewriteSuggestion(previous.result, old)
      if (!old || !suggestion) throw new AiError('invalid', '无法读取上次草稿建议', 409)
      const draft = await scopedAgentDraft(scoped, session, old.draftId)
      if (draft.status !== 'draft' || generationContentRevision(draft.result) !== old.baseRevision)
        throw new AiError('conflict', '草稿已发布或变化，请重新读取正文', 409)
      const validated = validateRewriteSelection(draft.result, { ...old, mode: 'custom', instruction })
      if (!validated.value) throw new AiError('conflict', '草稿选段已变化，请重新读取正文', 409)
      return { params: { ...buildRewriteTaskParams(draft.id, draft.result, validated.value), agentContext: old.agentContext,
        reviewEvidence: old.reviewEvidence, reviewPlan: old.reviewPlan, reviewDraft: old.reviewDraft }, suggestion: suggestion.suggestion }
    })()
    const focus = focusRewriteSelection(params.selectedText, suggestion, body.selection, body.changeIndex)
    if ((await countActiveWritingTasks(scoped)) >= settings.maxConcurrentWritingTasks)
      throw new AiError('invalid', '已有过多创作任务在运行，请稍后重试', 429)
    const scopedParams = { ...params, previousTaskId: taskId }
    const task = await createAiTask(scoped, { userId, novelId: session.novelId, kind, total: 1,
      prompt: '从合并结果调整一处', params: JSON.stringify(scopedParams) })
    await trackAgentArtifact(scoped, sessionId, task.id)
    await appendAgentEvent(scoped, sessionId, 'user', '从所选结果只调整这一处。\n' + instruction, task.id)
    await appendAgentEvent(scoped, sessionId, 'activity', '正在根据所选结果调整一处改动', '', { artifactTaskId: task.id })
    return { taskId: task.id, kind, params: scopedParams, focus } as const
  })
}
