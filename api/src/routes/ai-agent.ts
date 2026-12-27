import { conversationMode } from '../services/ai/agent-execution'
import { draftChangeHistory } from '../services/ai/agent-draft-versions'
import { linkedDiscussion } from '../services/ai/library-conversation'
import libraryRoutes from './library-chat'
import { assembleWritingScenes, changeWritingCard, readWritingStudio, readStudioSource, saveWritingCard, writingCardVersions, previewWritingSeam } from '../services/ai/agent-writing-studio'
import type { StudioEvidence } from '@shared/ai-writing-studio'
import { readStoryThreadPlans, changeStoryThreadPlan, removeStoryThreadPlan, applyStoryThreadPlans } from '../services/ai/agent-story-threads'
import { chapterEditSource, chapterEditHistory } from '../services/ai/chapter-edit'
import { queueAgentFocusedRewrite } from '../services/ai/agent-focused-rewrite'
import { runRewriteTask } from '../services/ai/rewrite'
import { idempotencyKeyFromRequest, withIdempotency } from '../services/idempotency'
import { reviewChapterImpact } from '../services/ai/chapter-impact'
import { continuePublishedChapter, currentContinuationNotes, readAgentContinuation, reviewAgentContinuation } from '../services/ai/agent-continuation'
import { Hono } from 'hono'
import { readCoverCandidate } from '../services/covers'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import type { AgentActionKind } from '@shared/ai-agent'
import { getDb } from '../db/pool'
import { all, first, run } from '../db/query'
import { requireAdmin, type AuthEnv } from '../middlewares/auth'
import { AiError, isTextAiConfigured, textProvider } from '../services/ai/client'
import { parseContinuationSnapshot, startWritingJob } from './ai'
import { readManuscript } from '../services/ai/agent-manuscript'
import { listTaskGenerations } from '../services/ai/generations'
import { clientIpFromContext } from '../services/ai/audit-context'
import { withProviderSnapshot } from '../services/ai/provider-snapshot'
import { getProviderPreset } from '../services/ai/provider-presets'
import { cancelAiTask, getAiTask, updateAiTask } from '../services/ai/tasks'
import { effectiveAgentPreferences } from '../services/ai/agent-scale'
import { runAgentTurn } from '../services/ai/agent'
import { confirmAgentAction, prepareAgentAction, readAgentArtifact, type AgentApi } from '../services/ai/agent-actions'
import {
  appendAgentEvent,
  beginAgentTurn,
  createAgentSession,
  deleteAgentSession,
  getAgentSession,
  listAgentActions,
  listAgentSessions,
  publicAgentAction,
  readAgentEvents,
  requireAgentArtifact,
  saveAgentSessionSettings,
  type AgentActionRow,
} from '../services/ai/agent-store'
import { agentMemorySource, changeAgentMemory, createAgentMemory, getAgentSummary, listAgentMemories } from '../services/ai/agent-memory'
import { agentTaskParams, getAgentRecovery, requireRecoveryTask } from '../services/ai/agent-recovery'
import { readAgentTurnUsage } from '../services/ai/agent-usage'
import { readChapterPlan, saveChapterPlan, snapshotChapterPlan } from '../services/ai/agent-chapter-plan'
import { reviewAgentPlanInputs } from '../services/ai/agent-plan-inputs'
import { applyAgentOutlineChapter, readAgentOutline, saveAgentOutline } from '../services/ai/agent-outline'
import { changePlanBranch, readPlanBranches, removePlanBranch } from '../services/ai/agent-plan-branches'

import { resolveContentAccess } from '../services/content-access'
import { referencePreview, sourceMaterial, referenceTargets, targetText } from '../services/ai/agent-reference-sources'
import { changeWritingReference, createWritingReference, listWritingReferences, referenceSelection, snapshotWritingReferences } from '../services/ai/agent-writing-references'

type Dispatch = (request: Request) => Response | Promise<Response>
function numberParam(value: string | undefined, max = 10000) {
  const n = Number(value || 0)
  return Number.isSafeInteger(n) && n >= 0 ? Math.min(max, n) : 0
}

/** No network loopback and no privileged bypass: every business operation re-enters auth/CSRF/maintenance middleware. */
export function agentApiAdapter(request: Request, dispatch: Dispatch): AgentApi {
  return async (path, method = 'GET', body) => {
    if (!path.startsWith('/api/ai/') || path.startsWith('/api/ai/agent/')) throw new AiError('invalid', '不支持的内部操作', 422)
    const headers = new Headers(request.headers)
    for (const name of ['content-length', 'content-type', 'idempotency-key', 'x-idempotency-key', 'x-operation-id']) headers.delete(name)
    if (body !== undefined) headers.set('Content-Type', 'application/json')
    const response = await dispatch(new Request(new URL(path, request.url), { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }))
    const data = (await response.json()) as Record<string, unknown>
    if (!response.ok) throw new AiError(response.status === 409 ? 'conflict' : 'invalid', String(data.error || '操作失败'), response.status)
    return data
  }
}

export function createAgentRoutes(dispatch: Dispatch) {
  const routes = new Hono<AuthEnv>()
  routes.use('*', requireAdmin())
  routes.use('*', async (c, next) => {
    c.header('Cache-Control', 'private, no-store')
    return withProviderSnapshot(next)
  })
  routes.onError((err, c) => {
    if (err instanceof AiError)
      return c.json({ error: err.message, code: err.code }, (err.status >= 400 && err.status <= 599 ? err.status : 500) as ContentfulStatusCode)
    console.error('[ai-agent]', err)
    return c.json({ error: '创作助手暂时不可用，请稍后重试' }, 500)
  })
  routes.route('/library', libraryRoutes)
  routes.get('/writing-references', async c => c.json(await listWritingReferences(getDb(), c.get('user').id, c.req.query('q') || '', numberParam(c.req.query('offset')))))
  routes.post('/writing-references', async c => c.json({ reference: await createWritingReference(getDb(), c.get('user').id, await c.req.json().catch(() => ({}))) }, 201))
  routes.patch('/writing-references/:id', async c => c.json({ reference: await changeWritingReference(getDb(), c.get('user').id, c.req.param('id'), await c.req.json().catch(() => ({}))) }))
  routes.delete('/writing-references/:id', async c => {
    await changeWritingReference(getDb(), c.get('user').id, c.req.param('id'), await c.req.json().catch(() => ({})), true)
    return c.json({ ok: true })
  })
  routes.post('/sessions/:id/references', async (c) => {
    const db = getDb(),
      userId = c.get('user').id
    const session = await getAgentSession(db, userId, c.req.param('id'))
    const body = await c.req.json().catch(() => null)
    if (body?.action === 'preview')
      return c.json(await referencePreview(db, { userId, restricted: (await resolveContentAccess(c)).canViewRestricted }, session, body))
    if (body?.action === 'save') {
      const { novelId, chapterId, offset, revision, keep, avoid } = body.source || {}
      const source = { novelId, chapterId, offset, revision, keep, avoid }
      const data = await sourceMaterial(db, userId, session.novelId, source)
      return c.json({ reference: await createWritingReference(db, userId, data, source) }, 201)
    }
    if (body?.action === 'targets') return c.json({ targets: await referenceTargets(db, userId, session, String(body.query || '')) })
    if (body?.action === 'text' && typeof body.id === 'string') return c.json(await targetText(db, userId, session, body))
    throw new AiError('invalid', '请选择查阅操作', 422)
  })
  routes.get('/sessions', async (c) => {
    const novelId = String(c.req.query('novelId') || '')
    return c.json(await listAgentSessions(getDb(), c.get('user').id, novelId, numberParam(c.req.query('offset'))))
  })
  routes.post('/sessions', async (c) => {
    const body = await c.req.json().catch(() => ({}))
    const session = await createAgentSession(getDb(), c.get('user').id, {
      novelId: String(body.novelId || ''),
      afterChapterId: String(body.afterChapterId || ''),
      brief: body.brief === undefined ? undefined : String(body.brief || ''),
      contentPreferences: body.contentPreferences,
      fallbackPreferences: body.fallbackPreferences, inheritBookScale: body.inheritBookScale,
    })
    return c.json({ session }, 201)
  })
  routes.delete('/sessions/:id', async (c) => {
    await deleteAgentSession(getDb(), c.get('user').id, c.req.param('id'))
    return c.json({ ok: true })
  })
  routes.get('/sessions/:id/chapters/:chapterId', async c => {
    const db = getDb()
    const session = await getAgentSession(db, c.get('user').id, c.req.param('id'))
    return c.json({ chapter: await chapterEditSource(db, session, c.req.param('chapterId')) })
  })
  routes.get('/sessions/:id/drafts/:draftId/history', async c => {
    const db = getDb()
    const session = await getAgentSession(db, c.get('user').id, c.req.param('id'))
    return c.json(await draftChangeHistory(db, session, c.req.param('draftId'), numberParam(c.req.query('offset'))))
  })
  routes.get('/sessions/:id/chapters/:chapterId/history', async c => {
    const db = getDb()
    const session = await getAgentSession(db, c.get('user').id, c.req.param('id'))
    return c.json(await chapterEditHistory(db, session, c.req.param('chapterId'), numberParam(c.req.query('offset'))))
  })
  routes.get('/sessions/:id', async (c) => {
    const db = getDb()
    const session = await getAgentSession(db, c.get('user').id, c.req.param('id'))
    const history = await readAgentEvents(db, session.id)
    const tasks = await all<{ task_id: string }>(db, 'SELECT task_id FROM ai_agent_artifacts WHERE session_id=$1 ORDER BY created_at DESC LIMIT 12', [
      session.id,
    ])
    const artifacts = []
    for (const task of tasks) {
      try {
        artifacts.push(await readAgentArtifact(db, session, task.task_id))
      } catch (error) {
        if (!(error instanceof AiError && error.status === 404)) throw error
      }
    }
    const activeTask = session.activeTaskId ? (await getAiTask(db, session.activeTaskId)) || null : null
    const requestId = c.req.query('requestId') || ''
    if (requestId && !/^[a-zA-Z0-9_-]{8,160}$/.test(requestId)) throw new AiError('invalid', '消息标识无效', 422)
    const messageReceipt = requestId ? await first<{ requestId: string; taskId: string }>(db,
      'SELECT request_id AS "requestId",task_id AS "taskId" FROM ai_agent_events WHERE session_id=$1 AND request_id=$2', [session.id, requestId]) : null
    const currentNotes = await currentContinuationNotes(db, session)
    return c.json({
      session: {
        ...session,
        libraryDiscussion: await linkedDiscussion(db, c.get('user').id, session),
        continuationNotes: currentNotes,
        ...(session.continuationNotes?.length !== currentNotes?.length ? { continuationNotesStale: true } : {}),
      },
      chapterPlan: await readChapterPlan(db, c.get('user').id, session.id),
      chapterPlanBranchesAvailable: true,
      planInputsAvailable: true,
      focusedRewriteAvailable: true,
      manuscriptAvailable: true,
      inspirationsAvailable: true,
      outlineAvailable: true,
      outlineWorkflowAvailable: true,
      storyThreadPlansAvailable: true,
      crossBookAvailable: true,
      writingReferencesAvailable: true,
      projectReferences: await snapshotWritingReferences(
        db,
        c.get('user').id,
        (
          await all<{ id: string }>(db, 'SELECT id FROM ai_library_book_references WHERE user_id=$1 AND novel_id=$2 ORDER BY position', [
            c.get('user').id,
            session.novelId,
          ])
        ).map((row) => row.id),
        false,
        false,
        session.novelId,
      ),
      writingStudioAvailable: true,
      writingReferences: await snapshotWritingReferences(db, c.get('user').id, session.writingReferenceIds || [], false, false, session.novelId),
      messageReceipt: messageReceipt || null,
      ...history,
      activeTask,
      turnUsage: await readAgentTurnUsage(db, c.get('user').id, session),
      recovery: await getAgentRecovery(db, session, activeTask),
      artifacts,
      actions: await listAgentActions(db, session.id),
      memories: (await listAgentMemories(db, c.get('user').id, session.novelId)).memories.filter(
        (memory) => memory.status === 'active' || memory.status === 'pending',
      ),
      summary: await getAgentSummary(db, session.id),
    })
  })
  routes.get('/sessions/:id/writing-studio', async c => c.json(await readWritingStudio(getDb(), c.get('user').id, c.req.param('id'))))
  routes.post('/sessions/:id/writing-studio/cards', async c => c.json({ card: await saveWritingCard(getDb(), c.get('user').id, c.req.param('id'), await c.req.json().catch(() => null)) }))
  routes.patch('/sessions/:id/writing-studio/cards/:cardId', async c => c.json({ card: await saveWritingCard(getDb(), c.get('user').id, c.req.param('id'), { ...await c.req.json().catch(() => null), id: c.req.param('cardId') }) }))
  routes.post('/sessions/:id/writing-studio/cards/:cardId/change', async c => c.json({ card: await changeWritingCard(getDb(), c.get('user').id, c.req.param('id'), c.req.param('cardId'), await c.req.json().catch(() => null)) }))
  routes.get('/sessions/:id/writing-studio/cards/:cardId/versions', async c => c.json(await writingCardVersions(getDb(), c.get('user').id, c.req.param('id'), c.req.param('cardId'))))
  routes.post('/sessions/:id/writing-studio/assemble', async c => c.json(await assembleWritingScenes(getDb(), c.get('user').id, c.req.param('id'), await c.req.json().catch(() => null))))
  routes.post('/sessions/:id/writing-studio/seam', async c => c.json(await previewWritingSeam(getDb(), c.get('user').id, c.req.param('id'), await c.req.json().catch(() => null), c.req.raw.signal)))
  routes.get('/sessions/:id/writing-studio/source', async c => c.json(await readStudioSource(getDb(), c.get('user').id, c.req.param('id'), c.req.query('kind') as StudioEvidence['kind'], c.req.query('sourceId') || '', numberParam(c.req.query('offset'), 1000000))))
  routes.patch('/sessions/:id/chapter-plan', async c => {
    const body = await c.req.json().catch(() => ({}))
    return c.json({ plan: await saveChapterPlan(getDb(), c.get('user').id, c.req.param('id'), body.plan, body.expectedRevision) })
  })
  routes.post('/sessions/:id/chapter-plan/inputs', async c => {
    const db = getDb()
    const userId = c.get('user').id
    const session = await getAgentSession(db, userId, c.req.param('id'))
    const body = await c.req.json().catch(() => ({})) || {}
    const plan = snapshotChapterPlan(await readChapterPlan(db, userId, session.id), body.revision)
    if (!plan) throw new AiError('invalid', '请先保存本章计划', 422)
    const selection = referenceSelection(body.referenceSelection)
    if (selection?.target) throw new AiError('invalid','请切换到本轮或长期参考后规划新章',422)
    const references = await snapshotWritingReferences(db, userId, selection?.ids ?? session.writingReferenceIds ?? [], !!selection, true, session.novelId)
    return c.json((await reviewAgentPlanInputs(db, userId, session, plan, references)).preview)
  })
  routes.post('/sessions/:id/artifacts/:taskId/focus-rewrite', async c => {
    const db = getDb()
    const userId = c.get('user').id
    const sessionId = c.req.param('id')
    const taskId = c.req.param('taskId')
    const body = await c.req.json().catch(() => ({})) || {}
    const operationKey = idempotencyKeyFromRequest(c, body, ['clientRequestId'])
    if (!operationKey) throw new AiError('invalid', '请提供调整请求标识', 422)
    const presetId = body.providerPresetId ?? ''
    if (typeof presetId !== 'string' || presetId.length > 160) throw new AiError('invalid', '模型预设标识无效', 422)
    const preset = presetId ? getProviderPreset(presetId) : undefined
    if (preset && preset.scope !== 'text') throw new AiError('invalid', '请选择文本模型预设', 422)
    return withProviderSnapshot(() => withIdempotency(db, {
      scope: `ai.agent.focus-rewrite.${userId}.${sessionId}`, operationKey, payload: { taskId, body },
      audit: { actorUserId: userId, action: 'ai.agent.focus-rewrite', targetCount: 1 },
    }, async () => {
      if (!isTextAiConfigured()) throw new AiError('disabled', 'AI 文本服务未配置', 503)
      const task = await queueAgentFocusedRewrite(db, userId, sessionId, taskId, body)
      void runRewriteTask(db, { ...task, userId, generationType: task.kind,
        ipAddress: clientIpFromContext(c), userAgent: c.req.header('User-Agent') }).catch(async error => {
        await updateAiTask(db, task.taskId, { status: 'failed', error: error instanceof AiError ? error.message : '局部调整失败' }).catch(() => {})
      })
      return c.json({ taskId: task.taskId }, 202)
    }), preset ? { text: { baseUrl: preset.baseUrl, apiKey: preset.apiKey, model: preset.model } } : undefined)
  })
  routes.get('/sessions/:id/chapter-plan/branches', async c => c.json(await readPlanBranches(getDb(), c.get('user').id, c.req.param('id'))))
  routes.get('/sessions/:id/story-threads', async c => c.json(await readStoryThreadPlans(getDb(), c.get('user').id, c.req.param('id'))))
  routes.post('/sessions/:id/story-threads', async c => c.json(await changeStoryThreadPlan(getDb(), c.get('user').id, c.req.param('id'), await c.req.json().catch(() => ({})))))
  routes.post('/sessions/:id/story-threads/apply', async c => c.json({ plan: await applyStoryThreadPlans(getDb(), c.get('user').id, c.req.param('id'), await c.req.json().catch(() => ({}))) }))
  routes.delete('/sessions/:id/story-threads/:threadId', async c => {
    const body = await c.req.json().catch(() => ({}))
    await removeStoryThreadPlan(getDb(), c.get('user').id, c.req.param('id'), c.req.param('threadId'), body.expectedRevision)
    return c.json({ ok: true })
  })
  routes.get('/sessions/:id/outline', async c => c.json({ outline: await readAgentOutline(getDb(), c.get('user').id, c.req.param('id')) }))
  routes.patch('/sessions/:id/outline', async c => c.json({ outline: await saveAgentOutline(getDb(), c.get('user').id, c.req.param('id'), await c.req.json().catch(() => null) || {}) }))
  routes.post('/sessions/:id/outline/apply', async c => c.json({ plan: await applyAgentOutlineChapter(getDb(), c.get('user').id, c.req.param('id'), await c.req.json().catch(() => null) || {}) }))
  routes.post('/sessions/:id/chapter-plan/branches', async c => c.json(await changePlanBranch(getDb(), c.get('user').id, c.req.param('id'), await c.req.json().catch(() => null))))
  routes.post('/sessions/:id/chapter-plan/branches/:branchId/select', async c => c.json(await changePlanBranch(getDb(), c.get('user').id, c.req.param('id'), await c.req.json().catch(() => null), c.req.param('branchId'))))
  routes.delete('/sessions/:id/chapter-plan/branches/:branchId', async c => c.json(await removePlanBranch(getDb(), c.get('user').id, c.req.param('id'), c.req.param('branchId'))))
  routes.get('/sessions/:id/events', async (c) => {
    const session = await getAgentSession(getDb(), c.get('user').id, c.req.param('id'))
    return c.json(await readAgentEvents(getDb(), session.id, numberParam(c.req.query('before'), Number.MAX_SAFE_INTEGER)))
  })
  routes.patch('/sessions/:id', async (c) => {
    const body = await c.req.json().catch(() => ({}))
    const session = await saveAgentSessionSettings(getDb(), c.get('user').id, c.req.param('id'), {
      brief: body.brief === undefined ? undefined : String(body.brief),
      contentPreferences: body.contentPreferences,
      expectedUpdatedAt: Number(body.expectedUpdatedAt),
      expectedBookSettingsRevision: body.expectedBookSettingsRevision,
    })
    return c.json({ session })
  })
  routes.get('/sessions/:id/memories', async (c) => {
    const db = getDb()
    const session = await getAgentSession(db, c.get('user').id, c.req.param('id'))
    return c.json({ ...(await listAgentMemories(db, c.get('user').id, session.novelId, numberParam(c.req.query('offset'), Number.MAX_SAFE_INTEGER))), summary: await getAgentSummary(db, session.id) })
  })
  routes.get('/sessions/:id/memories/:memoryId/source', async (c) => {
    const db = getDb()
    const session = await getAgentSession(db, c.get('user').id, c.req.param('id'))
    return c.json({ source: await agentMemorySource(db, c.get('user').id, session, c.req.param('memoryId')) })
  })
  routes.post('/sessions/:id/memories', async (c) => {
    const db = getDb()
    const session = await getAgentSession(db, c.get('user').id, c.req.param('id'))
    const body = await c.req.json().catch(() => ({}))
    return c.json({ memory: await createAgentMemory(db, c.get('user').id, session, {
      title: body.title,
      content: body.content,
    }) }, 201)
  })
  routes.patch('/sessions/:id/memories/:memoryId', async (c) => {
    const db = getDb()
    const session = await getAgentSession(db, c.get('user').id, c.req.param('id'))
    const body = await c.req.json().catch(() => ({}))
    if (!['edit', 'confirm', 'archive'].includes(body.operation)) throw new AiError('invalid', '记忆操作无效', 422)
    return c.json({ memory: await changeAgentMemory(db, c.get('user').id, session, c.req.param('memoryId'), {
      operation: body.operation,
      expectedRevision: body.expectedRevision,
      title: body.title,
      content: body.content,
    }) })
  })
  routes.post('/sessions/:id/messages', async (c) => {
    const db = getDb()
    const session = await getAgentSession(db, c.get('user').id, c.req.param('id'))
    const body = await c.req.json().catch(() => ({}))
    if (body.providerPresetId !== undefined && (typeof body.providerPresetId !== 'string' || body.providerPresetId.length > 160))
      throw new AiError('invalid', '模型预设标识无效', 422)
    const allowed = body.contentMode !== 'safe' && (await resolveContentAccess(c)).canViewRestricted
    const providerPresetId = body.providerPresetId || ''
    const preset = providerPresetId ? getProviderPreset(providerPresetId) : undefined
    if (preset && preset.scope !== 'text') throw new AiError('invalid', '对话请选择文本模型预设', 422)
    return withProviderSnapshot(
      async () => {
        if (!isTextAiConfigured()) throw new AiError('disabled', '请先在模型与服务中配置支持工具调用的文本模型', 503)
        const turn = await beginAgentTurn(db, c.get('user').id, session.id, String(body.content || ''), String(body.requestId || ''), {
          providerPresetId,
          model: textProvider().model,
          reasoningMode: conversationMode(body.reasoningMode),
        }, '', referenceSelection(body.referenceSelection), body.chapterPlanRevision, body.planningOnly, body.planInputsVersion)
        if (turn.created) {
          const current = await getAgentSession(db, c.get('user').id, session.id)
          current.contentPreferences = effectiveAgentPreferences(current.contentPreferences, allowed)
          void runAgentTurn(db, current, turn.taskId, c.get('user').id, agentApiAdapter(c.req.raw, dispatch), {
            ipAddress: clientIpFromContext(c),
            userAgent: c.req.header('User-Agent'),
          }).catch((err) => console.error('[ai-agent] turn failed', err))
        }
        return c.json(turn, 202)
      },
      preset ? { text: { baseUrl: preset.baseUrl, apiKey: preset.apiKey, model: preset.model } } : undefined,
    )
  })
  routes.post('/sessions/:id/tasks/:taskId/resume', async (c) => {
    const db = getDb()
    const userId = c.get('user').id
    const session = await getAgentSession(db, userId, c.req.param('id'))
    const body = await c.req.json().catch(() => ({}))
    if (body.confirmModelCall !== true) throw new AiError('invalid', '请确认继续整理将再次调用文本模型', 422)
    const allowed = body.contentMode !== 'safe' && (await resolveContentAccess(c)).canViewRestricted
    const source = await requireRecoveryTask(db, session, userId, c.req.param('taskId'))
    const params = agentTaskParams(source)
    const retryPlanning = body.retryPlanning === true
    if (retryPlanning && (source.status !== 'failed' || !params.planningOnly || params.chapterPlanProposed))
      throw new AiError('conflict', '这轮没有可重试的拟计划任务，请刷新后查看当前计划', 409)
    const providerPresetId = params.providerPresetId || ''
    const preset = providerPresetId ? getProviderPreset(providerPresetId) : undefined
    if (preset && preset.scope !== 'text') throw new AiError('invalid', '原文本预设不可用，请调整要求后重新发送', 422)
    return withProviderSnapshot(async () => {
      if (!isTextAiConfigured()) throw new AiError('disabled', '请先配置文本模型', 503)
      const turn = await beginAgentTurn(db, userId, session.id,
        retryPlanning ? source.prompt : '请基于已保存的对话、资料与产出继续整理上轮未完成的回复。仅查阅和答复，不重新生成草稿、封面、档案或采纳操作。',
        `${retryPlanning ? 'agent_retry_plan' : 'agent_resume'}_${source.id}`, { providerPresetId, model: textProvider().model, reasoningMode: params.reasoningMode }, source.id,
        undefined, undefined, retryPlanning ? true : undefined)
      if (turn.created) {
        const current = await getAgentSession(db, userId, session.id)
        current.contentPreferences = effectiveAgentPreferences(current.contentPreferences, allowed)
        void runAgentTurn(db, current, turn.taskId, userId, agentApiAdapter(c.req.raw, dispatch), {
          ipAddress: clientIpFromContext(c), userAgent: c.req.header('User-Agent'),
        }).catch((err) => console.error('[ai-agent] recovery failed', err))
      }
      return c.json(turn, 202)
    }, preset ? { text: { baseUrl: preset.baseUrl, apiKey: preset.apiKey, model: preset.model } } : undefined)
  })
  routes.post('/sessions/:id/stop', async (c) => {
    const db = getDb()
    const session = await getAgentSession(db, c.get('user').id, c.req.param('id'))
    const body = await c.req.json().catch(() => ({}))
    const taskId = String(body.taskId || session.activeTaskId)
    if (taskId !== session.activeTaskId) await requireAgentArtifact(db, session.id, taskId)
    const task = await getAiTask(db, taskId)
    if (!task) throw new AiError('invalid', '任务已移除', 404)
    if (task.kind === 'agent_chat' && !(await cancelAiTask(db, task.id))) {
      return c.json({ ok: true, status: (await getAiTask(db, task.id))?.status })
    }
    if (task.kind !== 'agent_chat')
      await agentApiAdapter(c.req.raw, dispatch)(`/api/ai/tasks/${encodeURIComponent(task.id)}/cancel`, 'POST', { operationId: `agent_cancel_${task.id}` })
    await appendAgentEvent(
      db,
      session.id,
      'activity',
      task.kind === 'agent_chat' ? '已停止本轮回复；已提交的生成任务可在产出区单独停止' : '已请求停止生成任务',
      taskId,
    )
    return c.json({ ok: true, ...(task.kind === 'agent_chat' ? { status: 'cancelled' } : {}) })
  })
  const manuscriptPath = '/sessions/:sessionId/artifacts/:taskId/manuscript'

  routes.get(manuscriptPath, async c => {
    const db = getDb()
    const session = await getAgentSession(db, c.get('user').id, c.req.param('sessionId'))
    const source = await requireAgentArtifact(db, session.id, c.req.param('taskId'))
    if (source.userId !== c.get('user').id || source.novelId !== session.novelId)
      throw new AiError('invalid', '稿件不存在', 404)
    const saved = await readManuscript(db, session.id, source.id)
    return c.json({ manuscript: saved ?? null }, 200, { 'Cache-Control': 'private, no-store' })
  })

  routes.post('/sessions/:sessionId/artifacts/:taskId/manuscript/resume', async c => {
    const db = getDb(), user = c.get('user')
    const session = await getAgentSession(db, user.id, c.req.param('sessionId'))
    const source = await requireAgentArtifact(db, session.id, c.req.param('taskId'))
    const kind = source.kind
    if (source.userId !== user.id || source.novelId !== session.novelId || (kind !== 'continue' && kind !== 'write_chapter'))
      throw new AiError('invalid', '找不到本会话的章节任务', 404)
    const input = await c.req.json().catch(() => null)
    if (input?.confirmModelCall !== true) throw new AiError('invalid', '请确认接续稿件将再次调用文本模型', 422)
    const saved = await readManuscript(db, session.id, source.id)
    if (!saved || !saved.content.trim() || saved.revision !== input?.revision ||
        !['failed','cancelled'].includes(source.status) || (await listTaskGenerations(db, source.id, session.novelId)).length)
      throw new AiError('conflict', '未完成稿已变化，请重新打开核对', 409)
    if (saved.nextTaskId) return c.json({ taskId: saved.nextTaskId })
    const params = JSON.parse(source.params || '{}')
    const snapshot = parseContinuationSnapshot(params.continuationSnapshot)
    if (params.agentContext?.sessionId !== session.id || params.novelId !== session.novelId ||
        (params.afterChapterId || '') !== (session.afterChapterId || '') || (kind === 'continue' && !snapshot) ||
        Number(params.chapterCount ?? 1) !== 1 || params.analysisContextVersion !== 2)
      throw new AiError('conflict', '原任务的作品或章节起点已变化，请重新创作', 409)
    if ((params.contentPreferences?.adultContentMode === 'explicit' || snapshot?.contentPreferences?.adultContentMode === 'explicit') &&
        (input.contentMode !== 'adult' || !(await resolveContentAccess(c)).canViewRestricted))
      throw new AiError('invalid', '请核对当前内容模式后再继续生成', 403)
    if (typeof input.providerPresetId !== 'string') throw new AiError('invalid', '模型预设无效', 422)
    const preset = input.providerPresetId ? getProviderPreset(input.providerPresetId) : undefined
    if (preset && preset.scope !== 'text') throw new AiError('invalid', '请选择文本模型', 422)
    return withProviderSnapshot(async () => {
      if (!isTextAiConfigured()) throw new AiError('disabled', '请先配置文本模型', 503)
      const result = await startWritingJob(db, user, kind, params, { ipAddress: clientIpFromContext(c), userAgent: c.req.header('User-Agent') },
        undefined, snapshot, params.promptPipelineVersion, params.agentContext,
        { sessionId: session.id, sourceId: source.id, revision: saved.revision, content: saved.content })
      if (!result.ok) return c.json({ error: result.error }, result.status)
      return c.json({ taskId: result.task.id }, 202)
    }, preset ? { text: { baseUrl: preset.baseUrl, apiKey: preset.apiKey, model: preset.model } } : undefined)
  })

  routes.get('/sessions/:id/artifacts/:taskId', async (c) => {
    const session = await getAgentSession(getDb(), c.get('user').id, c.req.param('id'))
    return c.json(await readAgentArtifact(getDb(), session, c.req.param('taskId')))
  })
  routes.post('/sessions/:id/actions', async (c) => {
    const session = await getAgentSession(getDb(), c.get('user').id, c.req.param('id'))
    const body = await c.req.json().catch(() => ({}))
    return c.json(
      { action: await prepareAgentAction(getDb(), session, body.kind as AgentActionKind, String(body.targetId || ''), String(body.title || ''), body.selection) },
      201,
    )
  })
  routes.get('/sessions/:id/actions/:actionId', async (c) => {
    const session = await getAgentSession(getDb(), c.get('user').id, c.req.param('id'))
    const action = await first<AgentActionRow>(getDb(), 'SELECT * FROM ai_agent_actions WHERE id=$1 AND session_id=$2', [c.req.param('actionId'), session.id])
    if (!action) throw new AiError('invalid', '操作记录不存在', 404)
    return c.json({ action: publicAgentAction(action) })
  })
  routes.post('/sessions/:id/actions/:actionId/impact', async (c) => {
    const db = getDb()
    const userId = c.get('user').id
    const session = await getAgentSession(db, userId, c.req.param('id'))
    const body = await c.req.json().catch(() => null)
    return c.json({ report: await reviewChapterImpact(db, session, c.req.param('actionId'), body?.chapterCount, {
      userId, ipAddress: clientIpFromContext(c), userAgent: c.req.header('User-Agent'),
    }) })
  })
  routes.get('/sessions/:id/actions/:actionId/continuation', async c => c.json(
    await readAgentContinuation(getDb(), c.get('user').id, c.req.param('id'), c.req.param('actionId')),
  ))
  routes.post('/sessions/:id/actions/:actionId/continuation/review', async c => {
    const body = await c.req.json().catch(() => null)
    return c.json(await reviewAgentContinuation(getDb(), c.get('user').id, c.req.param('id'), c.req.param('actionId'), body?.expectedRevision, c.req.raw.signal))
  })
  routes.post('/sessions/:id/actions/:actionId/continuation', async c => {
    const body = await c.req.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new AiError('invalid', '续写请求无效', 422)
    return c.json({ session: await continuePublishedChapter(getDb(), c.get('user').id, c.req.param('id'), c.req.param('actionId'), body) })
  })
  routes.post('/sessions/:id/actions/:actionId/confirm', async (c) => {
    const session = await getAgentSession(getDb(), c.get('user').id, c.req.param('id'))
    return c.json({ action: await confirmAgentAction(getDb(), session, c.req.param('actionId'), agentApiAdapter(c.req.raw, dispatch)) })
  })
  routes.post('/sessions/:id/actions/:actionId/reject', async (c) => {
    const session = await getAgentSession(getDb(), c.get('user').id, c.req.param('id'))
    const count = await run(getDb(), "UPDATE ai_agent_actions SET status='rejected',updated_at=$1 WHERE id=$2 AND session_id=$3 AND status='pending'", [
      Date.now(),
      c.req.param('actionId'),
      session.id,
    ])
    if (!count) throw new AiError('conflict', '操作已被处理', 409)
    await appendAgentEvent(getDb(), session.id, 'activity', '已放弃这次采纳操作', '', { actionId: c.req.param('actionId') })
    return c.json({ ok: true })
  })
  routes.get('/sessions/:id/covers/:candidateId', async (c) => {
    const session = await getAgentSession(getDb(), c.get('user').id, c.req.param('id'))
    const image = await readCoverCandidate(getDb(), session.novelId, c.req.param('candidateId'))
    if (!image) throw new AiError('invalid', '封面候选已被采纳或移除', 404)
    return new Response(new Uint8Array(image.data), {
      headers: { 'Content-Type': image.content_type, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' },
    })
  })
  return routes
}
