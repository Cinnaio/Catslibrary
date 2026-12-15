import { compareAgentText } from '@shared/ai-text-diff'
import { resolveRewriteSelection, rewriteSelectionRevision } from './rewrite-selection'
import { confirmChapterAction, parseChapterEdit, prepareChapterAction } from './chapter-edit'
import type { AgentActionKind, AgentArtifact, AgentSession } from '@shared/ai-agent'
import { ANALYSIS_KINDS, type AnalysisKind } from '@shared/novel-analysis'
import { assessWritingQuality, writingDeliveryLabel } from '@shared/ai-writing-quality'
import type { Db, DbClient } from '../../db/pool'
import { all, first, run, withTx } from '../../db/query'
import { newId } from '../auth'
import { getCurrentCoverState } from '../covers'
import { AiError } from './client'
import { readWritingInputReceipt } from './writing-input-receipt'
import { generationContentRevision, generationWritingQuality, getGeneration, latestPublishedChapter, listTaskGenerations, type GenerationRow } from './generations'
import { parseRewriteSuggestion, parseRewriteTaskParams } from './rewrite'
import { appendAgentEvent, publicAgentAction, requireAgentArtifact, type AgentActionRow } from './agent-store'

/** This adapter dispatches fixed, server-selected routes through the application's middleware. */
export type AgentApi = (path: string, method?: string, body?: unknown) => Promise<Record<string, unknown>>

export async function scopedAgentDraft(db: DbClient, session: AgentSession, id: string) {
  const draft = await getGeneration(db, id)
  if (!draft || draft.deleted_at || draft.novel_id !== session.novelId || !['continue', 'write_chapter', 'write_outline'].includes(draft.kind))
    throw new AiError('invalid', '该草稿不属于当前小说或已删除', 404)
  return draft
}

export function agentDraftTitle(draft: Pick<GenerationRow, 'params_json' | 'result'>): string {
  try {
    const p = JSON.parse(draft.params_json)
    if (typeof p.draftTitle === 'string' && p.draftTitle.trim()) return p.draftTitle
  } catch {
    /* Legacy drafts may not carry structured parameters. */
  }
  return draft.result.match(/^标题[：:]\s*(.+)/)?.[1]?.trim() || '未命名章节'
}

export async function publishedAgentDraftChapter(db: Db, draft: GenerationRow) {
  if (draft.status !== 'published' || !draft.chapter_id) return undefined
  const chapter = await first<{ id: string; title: string; order: number }>(db,
    'SELECT id,title,sort_order AS "order" FROM chapters WHERE id=$1 AND novel_id=$2', [draft.chapter_id, draft.novel_id])
  return chapter && { ...chapter, url: `/read/${encodeURIComponent(draft.novel_id)}/${encodeURIComponent(chapter.id)}` }
}

async function publishPosition(db: Db, draft: GenerationRow) {
  const latest = await latestPublishedChapter(db, draft.novel_id)
  let params: {
    agentAfterChapterId?: string
    agentPriorDraft?: { id: string; revision: string }
    continuationSnapshot?: { anchor?: { chapterId?: string } }
  } = {}
  try { params = JSON.parse(draft.params_json) || {} } catch { /* Older drafts may lack a saved starting point. */ }
  let anchorId = params.agentAfterChapterId ?? params.continuationSnapshot?.anchor?.chapterId
  let from = '草稿原始起点未记录。'
  let matches = false
  if (params.agentPriorDraft) {
    const prior = await getGeneration(db, params.agentPriorDraft.id)
    anchorId = prior?.novel_id === draft.novel_id && !prior.deleted_at && prior.status === 'published' &&
      generationContentRevision(prior.result) === params.agentPriorDraft.revision ? prior.chapter_id : undefined
    if (!anchorId) from = '草稿承接的上一份草稿尚未按原版本发布。'
  }
  if (anchorId !== undefined) {
    const anchor = anchorId ? await first<{ title: string }>(db, 'SELECT title FROM chapters WHERE id=$1 AND novel_id=$2', [anchorId, draft.novel_id]) : undefined
    from = anchorId ? (anchor ? `草稿承接「${anchor.title}」。` : '草稿承接的原章节已找不到。') : '草稿从空作品开始写作。'
    matches = anchorId === (latest?.id || '')
  }
  const destination = latest ? `追加到当前末章「${latest.title}」之后` : '发布为作品的第一章'
  return {
    expectedTailId: latest?.id || '',
    description: `${from} 本次将${destination}。${matches ? '' : '请确认该发布位置符合预期。'}`,
  }
}

export async function readAgentArtifact(db: Db, session: AgentSession, taskId: string): Promise<AgentArtifact> {
  const task = await requireAgentArtifact(db, session.id, taskId)
  if (task.novelId !== session.novelId) throw new AiError('invalid', '任务小说不匹配', 409)
  const result: AgentArtifact = {
    task: { id: task.id, kind: task.kind, status: task.status, step: task.step, current: task.current, total: task.total, error: task.error, updatedAt: task.updatedAt, result: task.result },
    drafts: [],
    covers: [],
  }
  if (['continue', 'write_chapter', 'write_outline'].includes(task.kind)) {
    const drafts = await listTaskGenerations(db, task.id, session.novelId)
    for (const item of drafts) {
      const draft = await scopedAgentDraft(db, session, item.id).catch(() => null)
      if (draft) {
        try {
          const check = JSON.parse(draft.params_json)?.referenceCheck
          if (Array.isArray(check?.warnings) && check.revision === generationContentRevision(draft.result))
            result.referenceWarnings = [...(result.referenceWarnings || []), ...check.warnings.map((msg: string) => agentDraftTitle(draft) + ' · ' + msg)]
        } catch { /* Older drafts can have unstructured parameters. */ }
        const quality = generationWritingQuality(draft.kind, draft.result, draft.params_json)
        const minimumLengthWarning = quality?.warnings.find(warning => warning.code === 'minimum_length')?.message
        const deliveryLabel = draft.status === 'draft' ? writingDeliveryLabel(quality) : undefined
        result.drafts.push({
          id: draft.id,
          title: agentDraftTitle(draft),
          content: draft.result,
          status: draft.status,
          revision: generationContentRevision(draft.result),
          ...(draft.created_by === task.userId ? { inputReceipt: readWritingInputReceipt(draft.params_json) } : {}),
          publishedChapter: await publishedAgentDraftChapter(db, draft),
          ...(minimumLengthWarning ? { minimumLengthWarning } : {}),
          ...(quality ? { quality } : {}),
          ...(deliveryLabel ? { deliveryLabel } : {}),
          ...(quality && (quality.minimumWords || quality.targetWords) ? {
            lengthCheck: { actualWords: quality.bodyCharacters, minimumWords: quality.minimumWords, targetWords: quality.targetWords || undefined },
          } : {}),
        })
      }
    }
  }
  if (task.kind === 'cover') {
    result.covers = (
      await all<{ id: string; prompt: string }>(db, 'SELECT id,prompt FROM ai_cover_candidates WHERE task_id=$1 AND novel_id=$2 ORDER BY created_at DESC', [
        taskId,
        session.novelId,
      ])
    ).map((row) => ({ ...row, imageUrl: `/api/ai/agent/sessions/${encodeURIComponent(session.id)}/covers/${encodeURIComponent(row.id)}` }))
  }
  if (task.kind === 'rewrite_selection' && task.status === 'completed') {
    const params = parseRewriteTaskParams(JSON.parse(task.params || '{}'))
    const suggestion = params ? parseRewriteSuggestion(task.result, params) : undefined
    if (params && suggestion) {
      const length = params.agentContext?.length
      const minimumLengthWarning = length?.kind === 'minimum'
        ? assessWritingQuality({ text: suggestion.suggestion, minimumWords: length.words }).warnings[0]?.message
        : undefined
      result.rewrite = {
        draftId: params.draftId, before: params.selectedText, after: suggestion.suggestion, baseRevision: params.baseRevision,
        selectionRevision: rewriteSelectionRevision(params.selectedText, suggestion.suggestion),
        differences: compareAgentText(params.selectedText, suggestion.suggestion),
        ...(minimumLengthWarning ? { minimumLengthWarning } : {}),
      }
    }
  }
  if (task.kind === 'chapter_edit' && task.status === 'completed') {
    const edit = parseChapterEdit(task.params || '{}', task.result)
    if (edit) result.chapterEdit = { chapterId: edit.params.chapterId, chapterTitle: edit.params.chapterTitle,
      before: edit.params.selectedText, after: edit.suggestion, baseRevision: edit.params.baseRevision,
      selectionRevision: rewriteSelectionRevision(edit.params.selectedText, edit.suggestion),
      differences: compareAgentText(edit.params.selectedText, edit.suggestion) }
  }
  if (result.rewrite || result.chapterEdit) {
    const stored = JSON.parse(task.result)
    if (Array.isArray(stored?.referenceWarnings)) result.referenceWarnings = stored.referenceWarnings
    const focus = stored?.focusedChange
    if (typeof focus?.before === 'string' && typeof focus.after === 'string')
      result.focusedChange = { before: focus.before, after: focus.after }
  }
  if (task.kind === 'novel_analysis') {
    const report = await first<{ id: string; kind: AnalysisKind }>(db,
      "SELECT id,request_json->>'kind' AS kind FROM novel_analysis_reports WHERE novel_id=$1 AND task_id=$2", [session.novelId, taskId])
    if (report) result.analysisReport = { id: report.id, title: ANALYSIS_KINDS[report.kind],
      url: `/admin/ai?sub=analysis&novel=${encodeURIComponent(session.novelId)}&report=${encodeURIComponent(report.id)}` }
  }
  return result
}

export async function prepareAgentAction(db: Db, session: AgentSession, kind: AgentActionKind, targetId: string, title = '', selection?: unknown) {
  if (selection !== undefined && kind !== 'apply_rewrite' && kind !== 'apply_chapter_edit')
    throw new AiError('invalid', '此操作不支持选择改动', 422)
  let payload: Record<string, unknown>
  let preview: AgentActionRow['preview']
  let label: string
  if (kind === 'apply_chapter_edit' || kind === 'restore_chapter') {
    const proposal = await prepareChapterAction(db, session, kind, targetId, selection)
    payload = proposal.payload
    preview = proposal.preview
    label = proposal.label
  } else if (kind === 'apply_rewrite') {
    const task = await requireAgentArtifact(db, session.id, targetId)
    if (task.novelId !== session.novelId || task.kind !== 'rewrite_selection' || task.status !== 'completed')
      throw new AiError('invalid', '改写建议尚未完成', 409)
    const params = parseRewriteTaskParams(JSON.parse(task.params || '{}'))
    const suggestion = params ? parseRewriteSuggestion(task.result, params) : undefined
    if (!params || !suggestion) throw new AiError('invalid', '改写结果无效', 422)
    const draft = await scopedAgentDraft(db, session, params.draftId)
    if (draft.status !== 'draft' || generationContentRevision(draft.result) !== params.baseRevision)
      throw new AiError('conflict', '草稿已经变化，请基于当前版本重新改写', 409)
    const selected = resolveRewriteSelection(params.selectedText, suggestion.suggestion, selection)
    const after = draft.result.slice(0, params.startUTF16) + selected.text + draft.result.slice(params.endUTF16)
    if (!after.trim() || Array.from(after).length > 12000) throw new AiError('invalid', '应用后的正文超出允许范围', 422)
    payload = { draftId: draft.id, taskId: task.id, baseRevision: params.baseRevision, before: draft.result, after,
      selection: selected.selection }
    label = '采纳改写到草稿'
    preview = {
      description: `采用 ${selected.selection.acceptedChanges.length} / ${selected.total} 处改动，未选处保留原文。原版本保留在本次记录中。`,
      sourceTaskId: task.id, selection: selected.selection,
      draftId: draft.id,
      before: params.selectedText,
      after: selected.text,
    }
  } else if (kind === 'publish_draft') {
    const draft = await scopedAgentDraft(db, session, targetId)
    if (draft.status !== 'draft' || !['continue', 'write_chapter'].includes(draft.kind)) throw new AiError('conflict', '该内容不是可发布的章节草稿', 409)
    const chapterTitle = title.trim() || agentDraftTitle(draft)
    if (!chapterTitle || chapterTitle === '未命名章节' || chapterTitle.length > 200) throw new AiError('invalid', '发布前请提供有效章节标题', 422)
    const position = await publishPosition(db, draft)
    payload = { draftId: draft.id, baseRevision: generationContentRevision(draft.result), title: chapterTitle, after: draft.result, expectedTailId: position.expectedTailId }
    label = `发布「${chapterTitle}」`
    preview = { description: `发布到「${session.novelTitle}」。${position.description}`, draftId: draft.id, after: draft.result }
  } else if (kind === 'adopt_cover') {
    const candidate = await first<{ id: string; prompt: string }>(db, 'SELECT id,prompt FROM ai_cover_candidates WHERE id=$1 AND novel_id=$2', [
      targetId,
      session.novelId,
    ])
    if (!candidate) throw new AiError('invalid', '封面候选不存在或不属于当前小说', 404)
    const state = await getCurrentCoverState(db, session.novelId)
    if (!state) throw new AiError('invalid', '无法读取当前封面版本', 409)
    payload = { candidateId: candidate.id, expectedCoverVersion: state.version }
    label = '设为当前封面'
    preview = { description: `替换「${session.novelTitle}」的当前封面，旧封面按现有机制保留历史。`, candidateId: candidate.id }
  } else if (kind === 'restore_draft') {
    const previous = await first<AgentActionRow>(
      db,
      "SELECT * FROM ai_agent_actions WHERE id=$1 AND session_id=$2 AND status='completed' AND kind IN ('apply_rewrite','restore_draft')",
      [targetId, session.id],
    )
    if (!previous || typeof previous.payload.before !== 'string' || typeof previous.payload.after !== 'string')
      throw new AiError('invalid', '没有可恢复的草稿版本', 404)
    const draft = await scopedAgentDraft(db, session, String(previous.payload.draftId))
    if (draft.status !== 'draft' || generationContentRevision(draft.result) !== generationContentRevision(previous.payload.after))
      throw new AiError('conflict', '草稿已经再次修改或发布，不能覆盖当前版本', 409)
    payload = { draftId: draft.id, baseRevision: generationContentRevision(draft.result), before: draft.result, after: previous.payload.before }
    label = '恢复上一次草稿版本'
    preview = { description: '恢复到这次修改之前；如果草稿已经变化，操作会停止。', draftId: draft.id, before: draft.result, after: previous.payload.before }
  } else throw new AiError('invalid', '不支持的采纳操作', 422)
  const same = await first<AgentActionRow>(
    db,
    "SELECT * FROM ai_agent_actions WHERE session_id=$1 AND kind=$2 AND (payload-'impactReview'-'impactReviewLock')=$3::jsonb AND status IN ('pending','executing') ORDER BY created_at DESC LIMIT 1",
    [session.id, kind, JSON.stringify(payload)],
  )
  if (same) return publicAgentAction(same)
  const id = newId('agentaction')
  const now = Date.now()
  await run(db, 'INSERT INTO ai_agent_actions(id,session_id,kind,title,payload,preview,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$7)', [
    id,
    session.id,
    kind,
    label,
    JSON.stringify(payload),
    JSON.stringify(preview),
    now,
  ])
  await appendAgentEvent(db, session.id, 'activity', `待确认：${label}`, '', { actionId: id })
  return publicAgentAction((await first<AgentActionRow>(db, 'SELECT * FROM ai_agent_actions WHERE id=$1', [id]))!)
}

/** Confirmation consumes only the saved proposal; client/model payloads cannot replace it. */
export async function confirmAgentAction(db: Db, session: AgentSession, id: string, call: AgentApi) {
  const action = await withTx(db, async (query) => {
    const scoped = { query }
    await query('SELECT id FROM ai_agent_sessions WHERE id=$1 FOR UPDATE', [session.id])
    const action = await first<AgentActionRow>(scoped, 'SELECT * FROM ai_agent_actions WHERE id=$1 AND session_id=$2', [id, session.id])
    if (!action) throw new AiError('invalid', '操作不存在', 404)
    if (action.status === 'completed') return action
    const now = Date.now()
    const claimed = await run(scoped,
      `UPDATE ai_agent_actions SET status='executing',lease_until=$1,updated_at=$2 WHERE id=$3 AND
      (status='pending' OR (status='executing' AND lease_until<$2))`,
      [now + 120_000, now, id],
    )
    if (!claimed) throw new AiError('conflict', '操作已处理或正在执行，请刷新查看', 409)
    return action
  })
  if (action.status === 'completed') return publicAgentAction(action)
  const p = action.payload
  try {
    let result: Record<string, unknown> = {}
    if (action.kind === 'apply_chapter_edit' || action.kind === 'restore_chapter') {
      await confirmChapterAction(db, session, action)
      return { ...publicAgentAction(action), status: 'completed' as const, error: '' }
    } else if (action.kind === 'apply_rewrite') {
      result = await call(`/api/ai/writing/drafts/${encodeURIComponent(String(p.draftId))}/rewrite/${encodeURIComponent(String(p.taskId))}/apply`, 'POST', {
        baseRevision: p.baseRevision,
        ...(p.selection === undefined ? {} : { selection: p.selection }),
        operationId: id,
      })
    } else if (action.kind === 'publish_draft') {
      const draft = await scopedAgentDraft(db, session, String(p.draftId))
      // A lost response can be reconciled without publishing a second chapter.
      if (draft.status === 'published' && draft.chapter_id && generationContentRevision(draft.result) === p.baseRevision)
        result = { chapterId: draft.chapter_id, alreadyPublished: true }
      else {
        if (typeof p.expectedTailId !== 'string') throw new AiError('conflict', '这张发布预览没有记录发布位置，请重新预览后确认', 409)
        result = await call(`/api/ai/writing/drafts/${encodeURIComponent(draft.id)}/publish`, 'POST', {
          novelId: session.novelId,
          title: p.title,
          expectedContentRevision: p.baseRevision,
          expectedTailId: p.expectedTailId,
        })
      }
    } else if (action.kind === 'adopt_cover') {
      result = await call(`/api/ai/cover/candidates/${encodeURIComponent(String(p.candidateId))}/adopt`, 'POST', {
        expectedCoverVersion: p.expectedCoverVersion,
        operationId: id,
      })
    } else if (action.kind === 'restore_draft') {
      await withTx(db, async (query) => {
        await query('SELECT id FROM ai_agent_sessions WHERE id=$1 FOR UPDATE', [session.id])
        const row = (await query<GenerationRow>('SELECT * FROM ai_generations WHERE id=$1 AND novel_id=$2 FOR UPDATE', [p.draftId, session.novelId])).rows[0]
        if (!row || row.deleted_at || row.status !== 'draft' || generationContentRevision(row.result) !== p.baseRevision)
          throw new AiError('conflict', '草稿已变化，请重新检查恢复范围', 409)
        await query("UPDATE ai_generations SET result=$1 WHERE id=$2 AND status='draft'", [p.after, row.id])
        const restored = { draftId: row.id, revision: generationContentRevision(String(p.after)) }
        await query("UPDATE ai_agent_actions SET status='completed',result=$1,error='',updated_at=$2 WHERE id=$3", [JSON.stringify(restored), Date.now(), id])
        await appendAgentEvent({ query }, session.id, 'activity', `已完成：${action.title}`, '', { actionId: id })
      })
      return { ...publicAgentAction(action), status: 'completed' as const, error: '' }
    }
    if (!['apply_rewrite', 'publish_draft', 'adopt_cover'].includes(action.kind)) throw new AiError('invalid', '不支持的采纳操作', 422)
    await withTx(db, async (query) => {
      await query('SELECT id FROM ai_agent_sessions WHERE id=$1 FOR UPDATE', [session.id])
      await query("UPDATE ai_agent_actions SET status='completed',result=$1,error='',updated_at=$2 WHERE id=$3", [JSON.stringify(result), Date.now(), id])
      await appendAgentEvent({ query }, session.id, 'activity', `已完成：${action.title}`, '', { actionId: id })
    })
    return publicAgentAction({ ...action, status: 'completed', result, error: '' })
  } catch (error) {
    const message = error instanceof AiError ? error.message : '操作失败，请核对当前内容后重新预览'
    await run(db, "UPDATE ai_agent_actions SET status='failed',error=$1,updated_at=$2 WHERE id=$3", [message, Date.now(), id])
    throw error
  }
}
