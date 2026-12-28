import { manageIndex, runLibraryIndexBatch } from '../services/ai/library-index'
import { outputChecks, referenceWarnings, referenceChecks } from '../services/ai/agent-reference-review'
import { agentWritingMaterials,resolveAgentWritingContext } from '../services/ai/agent-writing'
import { withProviderSnapshot } from '../services/ai/provider-snapshot'
import { studioBlank, type StudioCard } from '@shared/ai-writing-studio'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { app } from '../app'
import { scopedEditableChapter } from '../services/ai/agent-retrieval'
import { loadConfig } from '../config'
import { setDbForTests } from '../db/pool'
import { all, first } from '../db/query'
import { createTestDb, type TestDb } from '../test/db'
import { createSession } from '../services/sessions'
import { createAgentSession, beginAgentTurn, finishAgentReply, readAgentEvents, trackAgentArtifact, appendAgentEvent } from '../services/ai/agent-store'
import { agentApiAdapter } from './ai-agent'
import { confirmAgentAction, prepareAgentAction, readAgentArtifact } from '../services/ai/agent-actions'
import { executeAgentTool, validateAgentCall } from '../services/ai/agent-tools'
import { runAgentTurn } from '../services/ai/agent'
import { buildRewriteTaskParams } from '../services/ai/rewrite'
import { cancelAiTask, createAiTask, failInterruptedAiTasks, getAiTask, updateAiTask } from '../services/ai/tasks'
import { setAgentPhase } from '../services/ai/agent-recovery'
import { generationContentRevision } from '../services/ai/generations'
import { replaceCoverForAdmin } from '../services/covers'
import { AiError, type AiToolCall } from '../services/ai/client'
import type { AgentAction, AgentChapterImpactReport, AgentChapterPlan, AgentContinuationPreview, AgentPlanInputs, AgentSession, AgentSessionDetail } from '@shared/ai-agent'
import { librarySnapshot, subscribeAiTask } from '../services/ai/task-events'
import { buildChapterEditParams, chapterRevision } from '../services/ai/chapter-edit'
import { activeAgentMemories, changeAgentMemory, createAgentMemory, getAgentSummary, listAgentMemories, saveAgentSummary } from '../services/ai/agent-memory'
import { loadAgentContext, parseAgentSummary } from '../services/ai/agent-context'
import { readConversationSources, isAuthorQuote } from '../services/ai/agent-conversation'

const presetMock = vi.hoisted(() => vi.fn())
vi.mock('../services/ai/provider-presets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/ai/provider-presets')>()),
  getProviderPreset: presetMock,
}))

let t: TestDb
let adminToken = ''
let otherToken = ''
let readerToken = ''
const fetchMock = vi.fn<typeof fetch>()
const originalEnv = new Map<string, string | undefined>()
const keys = ['DATABASE_URL', 'AI_TEXT_BASE_URL', 'AI_TEXT_API_KEY', 'AI_TEXT_MODEL', 'AI_IMAGE_BASE_URL', 'AI_IMAGE_API_KEY', 'AI_IMAGE_MODEL', 'COVER_FETCH_ENABLED']
const summaryContent = { goal: '继续讨论情节', decisions: ['#1 作者确认保留悬念'], rejected: ['#2 作者否定立即和解'], openQuestions: ['#3 助手建议尚未确认'], nextSteps: ['#4 待检查草稿'], references: ['#1'] }
const original = '他转身离开。她没有开口。'

describe('conversation provenance and literal memory proposals', () => {
  it('resolves distant sources only inside the account, book and session boundary', async () => {
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel' })
    const foreign = await createAgentSession(t.db, 'other', { novelId: 'novel' })
    await appendAgentEvent(t.db, session.id, 'user', '不要毁掉白瓷扣。')
    await appendAgentEvent(t.db, foreign.id, 'user', '另一个账号的私密原话')
    for (let i = 0; i < 30; i++) await appendAgentEvent(t.db, session.id, 'assistant', '仅为建议')
    await appendAgentEvent(t.db, session.id, 'user', '取消旧码头，改去潮汐站；其他限制不变。')
    const own = (await readAgentEvents(t.db, session.id, 0, 50)).events
    const foreignId = (await readAgentEvents(t.db, foreign.id)).events[0]!.id
    const ids = [own[0]!.id, own.at(-1)!.id, foreignId]
    const result = await readConversationSources(t.db, session, 'admin', ids)
    expect(result.messages.map(e => e.content)).toEqual(['不要毁掉白瓷扣。', '取消旧码头，改去潮汐站；其他限制不变。'])
    expect(result.unavailableEventIds).toEqual([foreignId])
    expect((await readConversationSources(t.db, session, 'other', ids)).messages).toEqual([])
    expect((await readConversationSources(t.db, { ...session, novelId: 'other-novel' }, 'admin', ids)).messages).toEqual([])
    await expect(readConversationSources(t.db, session, 'admin', Array.from({ length: 9 }, (_, i) => i + 1))).rejects.toMatchObject({ status: 422 })
  })
  it('includes actual cited originals with an explicitly incomplete excerpt instead of trusting a summary', async () => {
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel' })
    await appendAgentEvent(t.db, session.id, 'user', '仅为假设，尚未决定。' + '讨论材料'.repeat(900))
    const source = (await readAgentEvents(t.db, session.id)).events[0]!
    await saveAgentSummary(t.db, session, source.id, { ...summaryContent, decisions: [`#${source.id} 作者否定了假设`] })
    const turn = await beginAgentTurn(t.db, 'admin', session.id, '核对旧决定', 'verify-original')
    await runAgentTurn(t.db, session, turn.taskId, 'admin', internalApi())
    const input = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))
    const context = JSON.parse(input.messages[1].content.split('：').slice(1).join('：'))
    expect(context.summaryOriginalMessages.messages[0]).toMatchObject({ eventId: source.id, speaker: '作者', truncated: true })
    expect(context.summaryOriginalMessages.messages[0].content).toHaveLength(3000)
    expect(context.summaryOriginalMessages.messages[0].content).toContain('尚未决定')
  })
  it('refuses expanded or negation-stripped memory without persisting a proposal', async () => {
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel' })
    const turn = await beginAgentTurn(t.db, 'admin', session.id, '请记住：不要让两人立即和解，除非我另行确认。只用于本书。', 'literal-memory')
    for (const content of ['让两人立即和解', '不要让两人立即和解', '本书永远不允许和解。'])
      await expect(executeAgentTool(t.db, session, 'propose_memory', { title: '关系约定', content }, 'invalid-proposal', internalApi(), 'admin', turn.taskId)).rejects.toMatchObject({ status: 422 })
    expect((await listAgentMemories(t.db, 'admin', 'novel')).memories).toHaveLength(0)
    const result = await executeAgentTool(t.db, session, 'propose_memory', { title: '关系约定', content: '不要让两人立即和解，除非我另行确认。只用于本书。' }, 'valid-proposal', internalApi(), 'admin', turn.taskId)
    expect(result.memory).toMatchObject({ status: 'pending', content: '不要让两人立即和解，除非我另行确认。只用于本书。' })
  })
  it('accepts complete multiline quotes but not fragments of conditions', () => {
    expect(isAuthorQuote('请记住保留悬念', '保留悬念')).toBe(true)
    expect(isAuthorQuote('记住：第一章保留疑问。\n以后只记录明确决定。', '以后只记录明确决定。')).toBe(true)
    expect(isAuthorQuote('记住：如果作者确认，就去潮汐站。', '去潮汐站。')).toBe(false)
  })
})

describe('manual agent recovery', () => {
  async function interrupted(status: 'failed' | 'cancelled' = 'failed', preset = '') {
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel', afterChapterId: 'chapter' })
    const turn = await beginAgentTurn(t.db, 'admin', session.id, '继续讨论雨夜冲突', 'interrupted_request', { providerPresetId: preset, model: 'mock-agent' })
    await setAgentPhase(t.db, turn.taskId, 'retrieval', '正在查阅资料')
    if (status === 'cancelled') await cancelAiTask(t.db, turn.taskId)
    else await updateAiTask(t.db, turn.taskId, { status: 'failed', error: '模拟中断' })
    return { session, taskId: turn.taskId, path: `/api/ai/agent/sessions/${session.id}/tasks/${turn.taskId}/resume` }
  }
  it.each(['failed', 'cancelled'] as const)('requires confirmation and deduplicates concurrent retries of a %s turn', async status => {
    const { session, taskId, path } = await interrupted(status, 'text-preset')
    expect((await request(path, 'POST', {})).status).toBe(422)
    expect(fetchMock).not.toHaveBeenCalled()
    const responses = await Promise.all([request(path, 'POST', { confirmModelCall: true }), request(path, 'POST', { confirmModelCall: true })])
    expect(responses.map(r => r.status)).toEqual([202, 202])
    const turns = await Promise.all(responses.map(r => r.json() as Promise<{ taskId: string; created: boolean }>))
    expect(turns[0]!.taskId).toBe(turns[1]!.taskId)
    expect(turns.filter(turn => turn.created)).toHaveLength(1)
    expect((await waitTask(turns[0]!.taskId))?.status).toBe('completed')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const body = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))
    expect(body.model).toBe('selected-model')
    expect(body.tools.map((tool: { function: { name: string } }) => tool.function.name)).toContain('read_task')
    expect(body.tools.map((tool: { function: { name: string } }) => tool.function.name)).not.toContain('generate_cover')
    const replay = await (await request(path, 'POST', { confirmModelCall: true })).json()
    expect(replay).toEqual({ taskId: turns[0]!.taskId, created: false })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect((await getAiTask(t.db, taskId))?.status).toBe(status)
    expect((await readAgentEvents(t.db, session.id)).events.filter(e => e.metadata.recoveryFromTaskId === taskId)).toHaveLength(1)
  })
  it('rejects foreign sessions and superseded tasks without a model request', async () => {
    const { session, path } = await interrupted()
    expect((await request(path, 'POST', { confirmModelCall: true }, otherToken)).status).toBe(404)
    const another = await createAgentSession(t.db, 'admin', { novelId: 'other-novel' })
    expect((await request(path.replace(session.id, another.id), 'POST', { confirmModelCall: true })).status).toBe(404)
    await beginAgentTurn(t.db, 'admin', session.id, '新的请求', 'newer_request')
    expect((await request(path, 'POST', { confirmModelCall: true })).status).toBe(409)
    expect(fetchMock).not.toHaveBeenCalled()
  })
  it('explicitly retries the original planning request without enabling generation', async () => {
    const { path: readOnlyPath } = await interrupted()
    expect((await request(readOnlyPath, 'POST', { confirmModelCall: true, retryPlanning: true })).status).toBe(409)
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel' })
    const originalRequest = '确认改在营门外等候，信保持未拆。请更新计划，暂不写正文。'
    const failed = await beginAgentTurn(t.db, 'admin', session.id, originalRequest, 'failed_plan_request', undefined, '', undefined, undefined, true)
    fetchMock.mockResolvedValueOnce(completion('', [call('unavailable_during_planning')]))
    await runAgentTurn(t.db, session, failed.taskId, 'admin', internalApi())
    const detail = `/api/ai/agent/sessions/${session.id}`
    const path = `${detail}/tasks/${failed.taskId}/resume`
    expect(await (await request(detail)).json()).toMatchObject({ recovery: { canRetryPlanning: true } })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const plan = { title: '营门外', goal: '等候', beats: '营门外问人', characters: '', ending: '等回信', constraints: '信保持未拆', targetWords: 800 }
    fetchMock.mockResolvedValueOnce(completion('', [call('propose_chapter_plan', { ...plan, expectedRevision: 0 })]))
      .mockResolvedValueOnce(completion('本章计划已保存。'))
    const response = await request(path, 'POST', { confirmModelCall: true, retryPlanning: true })
    expect(response.status).toBe(202)
    const { taskId } = await response.json() as { taskId: string }
    expect((await waitTask(taskId))?.status).toBe('completed')
    expect(await (await request(path, 'POST', { confirmModelCall: true, retryPlanning: true })).json()).toMatchObject({ taskId, created: false })
    expect(await (await request(detail)).json()).toMatchObject({ chapterPlan: { ...plan, revision: 1 }, artifacts: [] })
    const retried = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))
    expect(retried.messages.at(-2).content).toBe(originalRequest)
    expect(retried.tools.map((tool: { function: { name: string } }) => tool.function.name)).not.toContain('generate_draft')
    expect(await all(t.db, 'SELECT id FROM ai_generations')).toEqual([])
  })
  it('recovers persisted state after lease expiry without automatically replaying work', async () => {
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel' })
    const turn = await beginAgentTurn(t.db, 'admin', session.id, '读一下资料', 'restart_request')
    const artifact = await createAiTask(t.db, { userId: 'admin', novelId: 'novel', kind: 'write_chapter' })
    const partial = JSON.stringify({ kind: 'text-progress', phase: 'writing', preview: '已保存的草稿片段', generatedCharacters: 8, reasoningCharacters: 0, startedAt: 1, updatedAt: 2 })
    await updateAiTask(t.db, artifact.id, { status: 'running', result: partial })
    await trackAgentArtifact(t.db, session.id, artifact.id)
    await setAgentPhase(t.db, turn.taskId, 'retrieval', '正在查阅')
    await appendAgentEvent(t.db, session.id, 'activity', '较早的失败', turn.taskId, { tool: 'read_chapter', error: true, failurePhase: 'model' })
    await t.db.query('UPDATE ai_tasks SET lease_expires_at=1 WHERE id=$1', [turn.taskId])
    await expect(setAgentPhase(t.db, turn.taskId, 'model', '过期执行')).rejects.toMatchObject({ code: 'cancelled' })
    await failInterruptedAiTasks(t.db)
    await runAgentTurn(t.db, session, turn.taskId, 'admin', internalApi())
    const result = await (await request(`/api/ai/agent/sessions/${session.id}`)).json() as AgentSessionDetail
    expect(result.activeTask?.status).toBe('failed')
    expect(result.recovery).toMatchObject({ taskId: turn.taskId, phase: 'retrieval', canResume: true })
    expect(result.artifacts[0]?.task).toMatchObject({ id: artifact.id, result: partial, updatedAt: expect.any(Number) })
    expect(fetchMock).not.toHaveBeenCalled()
  })
  it('rejects an entire injected write-tool batch and preserves existing outputs and actions', async () => {
    const { session, path } = await interrupted()
    await draft()
    const artifactId = await finishedRewrite(session.id)
    const action = await prepareAgentAction(t.db, session, 'apply_rewrite', artifactId)
    fetchMock.mockResolvedValueOnce(completion('', [call('read_overview', {}, 'read'), call('generate_cover', { instruction: '重复付费生成' }, 'write')]))
    const response = await request(path, 'POST', { confirmModelCall: true })
    expect(response.status).toBe(202)
    const { taskId } = await response.json() as { taskId: string }
    expect((await waitTask(taskId))?.status).toBe('failed')
    const result = await (await request(`/api/ai/agent/sessions/${session.id}`)).json() as AgentSessionDetail
    expect(result.recovery).toMatchObject({ taskId, phase: 'model' })
    expect(result.artifacts.map(item => item.task.id)).toContain(artifactId)
    expect(result.actions.find(item => item.id === action.id)?.status).toBe('pending')
    expect(result.events.some(event => event.taskId === taskId && event.metadata.tool)).toBe(false)
    expect(await all(t.db, "SELECT id FROM ai_tasks WHERE kind='cover'" )).toEqual([])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(await all(t.db, 'SELECT result FROM ai_generations')).toEqual([{ result: original }])
  })
  it('allows read tools in recovery and returns saved evidence before answering', async () => {
    const { session, path } = await interrupted()
    fetchMock.mockResolvedValueOnce(completion('', [call('read_chapter', { chapterId: 'chapter' })])).mockResolvedValueOnce(completion('根据已保存的资料，冲突仍未解决。'))
    const { taskId } = await (await request(path, 'POST', { confirmModelCall: true })).json() as { taskId: string }
    expect((await waitTask(taskId))?.status).toBe('completed')
    const events = (await readAgentEvents(t.db, session.id)).events
    expect(events.find(e => e.taskId === taskId && e.metadata.tool === 'read_chapter')?.metadata.sources?.length).toBeGreaterThan(0)
    expect(events.at(-1)?.content).toContain('根据已保存的资料')
  })
  it('finds an accepted request outside the current event page without starting another turn', async () => {
    const { session, taskId } = await interrupted()
    for (let i = 0; i < 65; i++) await appendAgentEvent(t.db, session.id, 'activity', `资料记录 ${i}`)
    const result = await (await request(`/api/ai/agent/sessions/${session.id}?requestId=interrupted_request`)).json() as AgentSessionDetail
    expect(result.messageReceipt).toEqual({ requestId: 'interrupted_request', taskId })
    expect(result.events.some(e => e.requestId === 'interrupted_request')).toBe(false)
    const missing = await (await request(`/api/ai/agent/sessions/${session.id}?requestId=not_received`)).json() as AgentSessionDetail
    expect(missing.messageReceipt).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })
  it.each(['assistant', 'activity'] as const)('classifies a failed %s save without making another model call', async role => {
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel' })
    const turn = await beginAgentTurn(t.db, 'admin', session.id, '先查阅资料', 'failed_save_request')
    fetchMock.mockResolvedValueOnce(role === 'assistant' ? completion('未保存的回复') : completion('', [call('read_overview')]))
    let rejectSave = true
    const injectFailure = (sql: string, params?: unknown[]) => {
      if (rejectSave && sql.includes('INSERT INTO ai_agent_events') && params?.[1] === role) {
        rejectSave = false
        throw new Error('模拟保存中断')
      }
    }
    const failingDb: typeof t.db = {
      ...t.db,
      query: async <T>(sql: string, params?: unknown[]) => {
        injectFailure(sql, params)
        return t.db.query<T>(sql, params)
      },
      async connect() {
        const client = await t.db.connect()
        return { ...client, query: async <T>(sql: string, params?: unknown[]) => {
          injectFailure(sql, params)
          return client.query<T>(sql, params)
        } }
      },
    }
    await runAgentTurn(failingDb, session, turn.taskId, 'admin', internalApi())
    expect((await getAiTask(t.db, turn.taskId))?.status).toBe('failed')
    const result = await (await request(`/api/ai/agent/sessions/${session.id}`)).json() as AgentSessionDetail
    expect(result.recovery?.phase).toBe('save')
    expect(result.events.some(e => e.content === '未保存的回复')).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
  it('saves exactly one final answer and never reports a completed turn as stopped', async () => {
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel' })
    const stop = `/api/ai/agent/sessions/${session.id}/stop`
    const first = await beginAgentTurn(t.db, 'admin', session.id, '讨论一下。', 'finish-first')
    await finishAgentReply(t.db, session.id, first.taskId, '完整回复。', 0)
    await expect(finishAgentReply(t.db, session.id, first.taskId, '重复回复。', 0)).rejects.toMatchObject({ code: 'cancelled' })
    expect(await (await request(stop, 'POST', { taskId: first.taskId })).json()).toMatchObject({ status: 'completed' })
    const second = await beginAgentTurn(t.db, 'admin', session.id, '继续讨论。', 'stop-first')
    expect(await (await request(stop, 'POST', { taskId: second.taskId })).json()).toMatchObject({ status: 'cancelled' })
    await expect(finishAgentReply(t.db, session.id, second.taskId, '迟到的回复。', 0)).rejects.toMatchObject({ code: 'cancelled' })
    const events = (await readAgentEvents(t.db, session.id)).events
    expect(events.filter(event => event.role === 'assistant').map(event => event.content)).toEqual(['完整回复。'])
    expect(events.filter(event => event.role === 'activity').map(event => event.taskId)).toEqual([second.taskId])
  })
})
function completion(text: string, calls?: AiToolCall[], reasoning?: string) {
  return Response.json({
    model: 'mock-agent',
    choices: [{ message: { content: text, ...(calls ? { tool_calls: calls } : {}), ...(reasoning ? { reasoning_content: reasoning } : {}) }, finish_reason: calls ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: 100, completion_tokens: 20 },
    cost: 0.0001,
  })
}
const call = (name: string, args: Record<string, unknown> = {}, id = 'tool_1'): AiToolCall => ({
  id,
  type: 'function',
  function: { name, arguments: JSON.stringify(args) },
})
function request(path: string, method = 'GET', body?: unknown, token = adminToken) {
  return app.request(path, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

it('shares an outline across own book conversations and snapshots an explicitly chosen chapter plan', async () => {
  const source = await createAgentSession(t.db, 'admin', { novelId: 'novel' })
  const next = await createAgentSession(t.db, 'admin', { novelId: 'novel' })
  const other = await createAgentSession(t.db, 'other', { novelId: 'novel' })
  const outlinePath = (session: AgentSession) => `/api/ai/agent/sessions/${session.id}/outline`
  const chapters = [
    { title: '雨夜', goal: '先埋下铜钥匙线索', beats: '她看见了挂在门上的钥匙。' },
    { title: '门后', goal: '让她认出钥匙的主人', beats: '她请师父指认钥匙。' },
    { title: '远行', goal: '决定出发', beats: '她把行囊收进柜子。' },
  ]
  const path = outlinePath(source)
  expect((await request(path, 'PATCH', { expectedRevision: 0, chapters: chapters.slice(0, 2) })).status).toBe(422)
  const saved = await (await request(path, 'PATCH', { expectedRevision: 0, chapters })).json()
  expect(saved).toMatchObject({ outline: { revision: 1, chapters: chapters.map(chapter => ({ ...chapter, id: expect.any(String), progress: { status: 'planned' } })) } })
  expect(await (await request(outlinePath(next))).json()).toEqual(saved)
  expect(await (await request(outlinePath(other), 'GET', undefined, otherToken)).json()).toEqual({ outline: null })
  expect((await request(path, 'GET', undefined, otherToken)).status).toBe(404)
  const apply = outlinePath(next) + '/apply'
  expect((await request(apply, 'POST', { index: 0, expectedOutlineRevision: 2, expectedPlanRevision: 0 })).status).toBe(409)
  const input = { index: 0, expectedOutlineRevision: 1, expectedPlanRevision: 0 }
  const response = await request(apply, 'POST', input)
  expect(response.status).toBe(200)
  const { plan } = await response.json() as { plan: AgentChapterPlan }
  expect(plan).toMatchObject({ ...chapters[0], revision: 1, targetWords: 2000,
    constraints: expect.stringContaining('《门后》：让她认出钥匙的主人') })
  expect((await request(apply, 'POST', { ...input, index: 1 })).status).toBe(409)
  expect((await request(path, 'PATCH', { expectedRevision: 0, chapters })).status).toBe(409)
  expect((await request(path, 'PATCH', { expectedRevision: 1, chapters: [...chapters, { title: '归来', goal: '回到城里', beats: '雨停了。' }] })).status).toBe(200)
  expect(fetchMock).not.toHaveBeenCalled()
  expect((await readAgentEvents(t.db, next.id)).events).toEqual([])

  const turn = await beginAgentTurn(t.db, 'admin', next.id, '确认按计划写作。', 'outline-plan-write', undefined, '', undefined, plan.revision)
  expect(JSON.parse((await getAiTask(t.db, turn.taskId))!.params || '{}').chapterPlan).toEqual(plan)
})

it('starts one follow-up from the saved publication and carries only the selected notes', async () => {
  const novelId = 'continuation-novel'
  await t.db.query('INSERT INTO novels(id,title,created_at,updated_at) VALUES($1,$1,1,1)', [novelId])
  await draft('continuation-draft', novelId, '她把信放回抽屉，走出了门。')
  const source = await createAgentSession(t.db, 'admin', { novelId })
  await appendAgentEvent(t.db, source.id, 'user', '下一章保留钥匙。')
  const author = (await readAgentEvents(t.db, source.id)).events[0]!
  await saveAgentSummary(t.db, source, author.id, {
    goal: '试写下一章', decisions: [], rejected: [`#${author.id} 直接揭开身份`],
    openQuestions: [`#${author.id} 门后是谁？`], nextSteps: [`#${author.id} 先让她去码头。`], references: [`#${author.id}`],
  })
  const action = await prepareAgentAction(t.db, source, 'publish_draft', 'continuation-draft', '信')
  const root = `/api/ai/agent/sessions/${source.id}/actions/${action.id}`
  const endpoint = `${root}/continuation`
  expect((await request(endpoint)).status).toBe(404)
  const confirmation = await request(`${root}/confirm`, 'POST', {})
  expect(confirmation.status).toBe(200)
  expect(await confirmation.json()).toMatchObject({ action: { status: 'completed', continuationAvailable: true } })
  const published = await first<{ chapter_id: string }>(t.db, "SELECT chapter_id FROM ai_generations WHERE id='continuation-draft'")
  await t.db.query("INSERT INTO chapters(id,novel_id,title,content,sort_order,created_at) VALUES ('newer-after-publish',$1,'更新的一章','后来又发生了别的事。',2,1)", [novelId])
  expect((await request(endpoint, 'GET', undefined, otherToken)).status).toBe(404)
  const preview = await (await request(endpoint)).json() as AgentContinuationPreview
  expect(preview.chapter).toEqual({ id: published!.chapter_id, title: '信' })
  expect(preview.candidates).toMatchObject([
    { id: 'question-0', kind: 'question', text: '门后是谁？' },
    { id: 'next-0', kind: 'next_step', text: '先让她去码头。' },
    { id: `author-${author.id}`, kind: 'author_message', text: '下一章保留钥匙。' },
  ])
  const input = { expectedRevision: preview.revision, selectedIds: ['question-0', `author-${author.id}`], note: '先问清楚走哪条线。' }
  expect((await request(endpoint, 'POST', { ...input, selectedIds: ['other-session'] })).status).toBe(422)
  await appendAgentEvent(t.db, source.id, 'user', '仍需讨论谁发现了信。')
  expect((await request(endpoint, 'POST', input)).status).toBe(409)
  const fresh = await (await request(endpoint)).json() as AgentContinuationPreview
  const responses = await Promise.all([request(endpoint, 'POST', { ...input, expectedRevision: fresh.revision }),
    request(endpoint, 'POST', { ...input, expectedRevision: fresh.revision })])
  expect(responses.map(response => response.status)).toEqual([200, 200])
  const [left, right] = await Promise.all(responses.map(response => response.json() as Promise<{ session: AgentSession }>))
  expect(left!.session.id).toBe(right!.session.id)
  expect(left!.session).toMatchObject({ afterChapterId: published!.chapter_id, anchorTitle: '信', activeTaskId: '', continuationNotes: [
    { kind: 'question', text: '门后是谁？' }, { kind: 'author_message', text: '下一章保留钥匙。' }, { kind: 'note', text: input.note },
  ] })
  expect(await (await request(endpoint)).json()).toMatchObject({ existingSession: { id: left!.session.id } })
  expect(fetchMock).not.toHaveBeenCalled()
  expect((await readAgentEvents(t.db, left!.session.id)).events).toEqual([])

  const next = left!.session
  const turn = await beginAgentTurn(t.db, 'admin', next.id, '我们先讨论。', 'continuation-first-turn')
  await runAgentTurn(t.db, next, turn.taskId, 'admin', internalApi())
  const payload = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))
  const context = JSON.parse(payload.messages[1].content.slice(payload.messages[1].content.indexOf('{')))
  expect(context.continuationNotes).toEqual(next.continuationNotes)
  expect(context.afterChapterId).toBe(published!.chapter_id)
  expect(JSON.stringify(context)).not.toContain('先让她去码头。')
})

it('checks only the changes saved for write-back and verifies later chapter evidence', async () => {
  const novel = 'impact-novel'
  const chapter = { id: 'impact-source', title: '雨夜来信', sort_order: 1, content: '她看见了信。\n门口的灯亮着。\n他佩着银扣。' }
  const later = '她说：“我那天亲眼看到了。”'
  await t.db.query('INSERT INTO novels(id,title,created_at,updated_at) VALUES($1,$1,1,1)', [novel])
  for (const [id, title, content, order] of [
    [chapter.id, chapter.title, chapter.content, 1], ['impact-later', '再访', later, 2], ['impact-beyond', '远行', '这章超出范围。', 3],
  ]) {
    await t.db.query('INSERT INTO chapters(id,novel_id,title,content,sort_order,created_at) VALUES($1,$2,$3,$4,$5,1)', [id, novel, title, content, order])
  }
  const session = await createAgentSession(t.db, 'admin', { novelId: novel, afterChapterId: chapter.id })
  const source = await scopedEditableChapter(t.db, session, chapter.id)
  const params = buildChapterEditParams(session, source, { baseRevision: chapterRevision(session, source),
    startUTF16: 0, endUTF16: chapter.content.length, selectedText: chapter.content, instruction: '调整两处设定' })
  const task = await createAiTask(t.db, { userId: 'admin', novelId: novel, kind: 'chapter_edit', params: JSON.stringify(params) })
  await updateAiTask(t.db, task.id, { status: 'completed', result: JSON.stringify({ version: 1, suggestion: '她没看见信。\n门口的灯亮着。\n他佩着铜扣。' }) })
  await trackAgentArtifact(t.db, session.id, task.id)
  const artifact = await readAgentArtifact(t.db, session, task.id)
  const selection = { version: 1, revision: artifact.chapterEdit!.selectionRevision, acceptedChanges: [0] }
  const action = await prepareAgentAction(t.db, session, 'apply_chapter_edit', task.id, '', selection)
  expect(action.chapterImpactAvailable).toBe(true)
  const path = `/api/ai/agent/sessions/${session.id}/actions/${action.id}/impact`
  const finding = { changeId: 1, chapterId: 'impact-later', beforeQuote: '她看见了信。', afterQuote: '她没看见信。',
    chapterQuote: '我那天亲眼看到了。', description: '后文依然写她亲眼看见信。' }
  expect((await request(path, 'POST', { chapterCount: 1 }, otherToken)).status).toBe(404)
  expect((await request(path, 'POST', { chapterCount: 11 })).status).toBe(422)
  expect(fetchMock).not.toHaveBeenCalled()

  fetchMock.mockImplementationOnce(async (_url, init) => {
    const body = JSON.parse(String(init?.body))
    const input = JSON.parse(body.messages[1].content)
    expect(input.changes).toEqual([{ id: 1, before: '她看见了信。\n', after: '她没看见信。\n' }])
    expect(input.chapters).toEqual([{ id: 'impact-later', title: '再访', content: later }])
    return completion(JSON.stringify({ findings: [finding, { ...finding, afterQuote: '他佩着铜扣。' }, { ...finding, chapterId: 'impact-beyond' }] }))
  })
  const checked = await request(path, 'POST', { chapterCount: 1 })
  expect(checked.status).toBe(200)
  const { report } = await checked.json() as { report: AgentChapterImpactReport }
  expect(report).toMatchObject({ checkedChapters: [{ id: 'impact-later', title: '再访' }], rejectedFindings: 2 })
  expect(report.findings).toEqual([{ chapterId: finding.chapterId, chapterTitle: '再访', description: finding.description,
    beforeQuote: finding.beforeQuote, afterQuote: finding.afterQuote, chapterQuote: finding.chapterQuote }])

  fetchMock.mockResolvedValueOnce(completion(JSON.stringify({ findings: [finding] })))
  expect((await request(path, 'POST', { chapterCount: 1 })).status).toBe(200)
  expect((await request(path, 'POST', { chapterCount: 1 })).status).toBe(200)
  expect(fetchMock).toHaveBeenCalledTimes(2)
  expect((await prepareAgentAction(t.db, session, 'apply_chapter_edit', task.id, '', selection)).id).toBe(action.id)
  expect((await first<{ content: string }>(t.db, 'SELECT content FROM chapters WHERE id=$1', [chapter.id]))?.content).toBe(chapter.content)

  const alternate = await prepareAgentAction(t.db, session, 'apply_chapter_edit', task.id, '', { ...selection, acceptedChanges: [1] })
  fetchMock.mockImplementationOnce(async (_url, init) => {
    const input = JSON.parse(JSON.parse(String(init?.body)).messages[1].content)
    expect(input.changes).toEqual([{ id: 1, before: '他佩着银扣。', after: '他佩着铜扣。' }])
    return completion(JSON.stringify({ findings: [finding] }))
  })
  const alternatePath = path.replace(action.id, alternate.id)
  expect(await (await request(alternatePath, 'POST', { chapterCount: 1 })).json()).toMatchObject({ report: { findings: [], rejectedFindings: 1 } })

  await t.db.query('UPDATE chapters SET content=$1 WHERE id=$2', ['她改口说没见到信。', 'impact-later'])
  fetchMock.mockResolvedValueOnce(completion('{"findings":[]}'))
  expect(await (await request(path, 'POST', { chapterCount: 1 })).json()).toMatchObject({ report: { findings: [] } })
  expect(fetchMock).toHaveBeenCalledTimes(4)

  fetchMock.mockImplementationOnce(async () => {
    await t.db.query('UPDATE chapters SET content=$1 WHERE id=$2', ['这章在等待响应时改动了。', 'impact-later'])
    return completion('{"findings":[]}')
  })
  expect((await request(alternatePath, 'POST', { chapterCount: 1 })).status).toBe(409)

  expect((await request(path.replace('/impact', '/confirm'), 'POST', {})).status).toBe(200)
  expect((await first<{ content: string }>(t.db, 'SELECT content FROM chapters WHERE id=$1', [chapter.id]))?.content)
    .toBe('她没看见信。\n门口的灯亮着。\n他佩着银扣。')
})
const internalApi = () =>
  agentApiAdapter(new Request('http://localhost/api/ai/agent/sessions', { headers: { Authorization: `Bearer ${adminToken}` } }), (r) => app.fetch(r))
async function draft(id = 'draft', novelId = 'novel', text = original) {
  await t.db.query(
    "INSERT INTO ai_generations(id,novel_id,chapter_id,kind,model,params_json,prompt,result,status,created_by,created_at) VALUES($1,$2,'','write_chapter','mock',$3,'',$4,'draft','admin',$5)",
    [id, novelId, JSON.stringify({ draftTitle: '雨后' }), text, Date.now()],
  )
}
async function finishedRewrite(sessionId: string) {
  const selectedText = '他转身离开。'
  const params = buildRewriteTaskParams('draft', original, {
    baseRevision: generationContentRevision(original),
    selectedText,
    startUTF16: 0,
    endUTF16: selectedText.length,
    mode: 'custom',
    instruction: '让他犹豫一下',
  })
  const task = await createAiTask(t.db, { userId: 'admin', novelId: 'novel', kind: 'rewrite_selection', params: JSON.stringify(params) })
  await updateAiTask(t.db, task.id, { status: 'completed', result: JSON.stringify({ version: 1, suggestion: '他在门边停住了。' }) })
  await trackAgentArtifact(t.db, sessionId, task.id)
  return task.id
}
async function waitTask(id: string) {
  for (let attempt = 0; attempt < 150; attempt++) {
    const task = await getAiTask(t.db, id)
    if (task && !['queued', 'running'].includes(task.status)) return task
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('mock task did not finish')
}

beforeAll(async () => {
  for (const key of keys) originalEnv.set(key, process.env[key])
  process.env.DATABASE_URL = 'postgres://test/test'
  process.env.AI_TEXT_BASE_URL = 'https://agent.test/v1'
  process.env.AI_TEXT_API_KEY = 'mock-key'
  process.env.AI_TEXT_MODEL = 'mock-agent'
  process.env.AI_IMAGE_BASE_URL = 'https://image.test/v1'
  process.env.AI_IMAGE_API_KEY = 'mock-image-key'
  process.env.AI_IMAGE_MODEL = 'mock-image'
  process.env.COVER_FETCH_ENABLED = '0'
  t = await createTestDb()
  await t.applyMigrations()
  setDbForTests(t.db)
  for (const [id, role] of [
    ['admin', 'super_admin'],
    ['other', 'admin'],
    ['reader', 'reader'],
  ])
    await t.db.query("INSERT INTO users(id,username,role,password_hash,password_salt,created_at,updated_at) VALUES($1,$1,$2,'test','test',1,1)", [id, role])
  adminToken = await createSession(t.db, 'admin', 'test', loadConfig().sessionHashSalt)
  otherToken = await createSession(t.db, 'other', 'test', loadConfig().sessionHashSalt)
  readerToken = await createSession(t.db, 'reader', 'test', loadConfig().sessionHashSalt)
  for (const id of ['novel', 'other-novel', 'empty-novel'])
    await t.db.query("INSERT INTO novels(id,title,description,created_at,updated_at) VALUES($1,$1,'一部关于雨夜与和解的小说',1,1)", [id])
  for (const [id, novelId, sort] of [
    ['chapter', 'novel', 1],
    ['future', 'novel', 2],
    ['foreign', 'other-novel', 1],
  ])
    await t.db.query('INSERT INTO chapters(id,novel_id,title,content,sort_order,created_at) VALUES($1,$2,$1,$3,$4,1)', [id, novelId, original, sort])
  vi.stubGlobal('fetch', fetchMock)
})
beforeEach(async () => {
  presetMock.mockReset()
  presetMock.mockImplementation((id: string) => {
    if (id !== 'text-preset' && id !== 'image-preset') throw new AiError('invalid', '端点预设不存在', 404)
    return {
      id,
      name: '测试预设',
      scope: id === 'text-preset' ? 'text' : 'image',
      baseUrl: 'https://selected.test/v1',
      apiKey: 'selected-key',
      model: 'selected-model',
    }
  })
  fetchMock.mockReset()
  fetchMock.mockImplementation(async () => completion('可以先保留分歧，让合作推动关系。'))
  await t.db.query('DELETE FROM ai_writing_cards')
  await t.db.query('DELETE FROM ai_agent_memories')
  await t.db.query('DELETE FROM ai_agent_sessions')
  await t.db.query('DELETE FROM ai_agent_book_settings')
  await t.db.query('DELETE FROM ai_generations')
  await t.db.query('DELETE FROM ai_tasks')
  await t.db.query('DELETE FROM ai_usage')
})
afterAll(async () => {
  vi.unstubAllGlobals()
  setDbForTests(null)
  for (const key of keys) {
    const value = originalEnv.get(key)
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await t.close()
})

describe('chapter plan branch routes', () => {
  const plan = { title: '来信', goal: '独自赴约', beats: '查验信件\n独自赴约', characters: '', ending: '留下悬念', constraints: '不揭露身份', targetWords: 2000 }
  it('exposes branch support and enforces ownership and admin access on every branch endpoint', async () => {
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel' })
    const url = '/api/ai/agent/sessions/' + session.id
    await request(url + '/chapter-plan', 'PATCH', { plan, expectedRevision: 0 })
    expect(await (await request(url)).json()).toMatchObject({ chapterPlanBranchesAvailable: true })
    const body = { name: '独自行动', expectedRevision: 1, operationId: 'branch-route-save' }
    const saved = await request(url + '/chapter-plan/branches', 'POST', body)
    expect(saved.status).toBe(200)
    const result = await saved.json() as import('@shared/ai-agent').AgentChapterPlanBranchState
    const id = result.branches[0]!.id
    for (const [suffix, method, payload] of [
      ['/chapter-plan/branches', 'GET', undefined],
      ['/chapter-plan/branches', 'POST', body],
      ['/chapter-plan/branches/' + id + '/select', 'POST', { expectedRevision: 1, operationId: 'branch-route-select' }],
      ['/chapter-plan/branches/' + id, 'DELETE', undefined],
    ] as const) {
      expect((await request(url + suffix, method, payload, otherToken)).status).toBe(404)
      expect((await request(url + suffix, method, payload, readerToken)).status).toBe(403)
    }
    expect(await (await request(url + '/chapter-plan/branches')).json()).toMatchObject({ branches: [{ id, plan }] })
    expect(fetchMock).not.toHaveBeenCalled()
  })
  it('round-trips a branch switch, rejects old confirmations and preserves drafts behind explicit author confirmation', async () => {
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel' })
    const url = '/api/ai/agent/sessions/' + session.id
    await request(url + '/chapter-plan', 'PATCH', { plan, expectedRevision: 0 })
    const saved = await (await request(url + '/chapter-plan/branches', 'POST', { name: '独自行动', expectedRevision: 1, operationId: 'branch-http-save' })).json() as import('@shared/ai-agent').AgentChapterPlanBranchState
    const id = saved.branches[0]!.id
    const alternative = { ...plan, goal: '先去求助' }
    await request(url + '/chapter-plan', 'PATCH', { plan: alternative, expectedRevision: 1 })
    const choose = { expectedRevision: 2, operationId: 'branch-http-select' }
    expect(await (await request(url + '/chapter-plan/branches/' + id + '/select', 'POST', choose)).json()).toMatchObject({ plan: { ...plan, revision: 3, sourceBranch: { id } } })
    expect(fetchMock).not.toHaveBeenCalled()
    expect((await request(url + '/messages', 'POST', { content: '旧版确认', requestId: 'branch-http-stale-confirm', chapterPlanRevision: 2 })).status).toBe(409)
    const response = await request(url + '/messages', 'POST', { content: '确认当前路线', requestId: 'branch-http-confirm', chapterPlanRevision: 3 })
    expect(response.status).toBe(202)
    const { taskId } = await response.json() as { taskId: string }
    await vi.waitFor(async () => expect((await getAiTask(t.db, taskId))?.status).toBe('completed'))
    expect(JSON.parse((await getAiTask(t.db, taskId))!.params)).toMatchObject({ chapterPlan: { ...plan, revision: 3, sourceBranch: { id } } })
    await request(url + '/chapter-plan', 'PATCH', { plan: alternative, expectedRevision: 3 })
    await request(url + '/chapter-plan/branches/' + id, 'DELETE')
    expect(await (await request(url + '/chapter-plan/branches/' + id + '/select', 'POST', choose)).json()).toMatchObject({ plan: { ...alternative, revision: 4 } })
  })
})

describe('chapter plan routes', () => {
  const plan = { title: '来信', goal: '发现线索', beats: '回家\n拆信', characters: '', ending: '留下悬念', constraints: '不揭露身份', targetWords: 2000 }
  it('persists chapter plan edits, checks ownership and confirms only a current revision', async () => {
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel' })
    const url = '/api/ai/agent/sessions/' + session.id
    expect((await request(url + '/chapter-plan', 'PATCH', { plan, expectedRevision: 0 }, otherToken)).status).toBe(404)
    expect((await request(url + '/chapter-plan', 'PATCH', { plan, expectedRevision: 0 }, readerToken)).status).toBe(403)
    expect((await request(url + '/chapter-plan', 'PATCH', { plan, expectedRevision: 0 })).status).toBe(200)
    expect(await (await request(url)).json()).toMatchObject({ chapterPlan: { ...plan, revision: 1 } })
    expect((await request(url + '/chapter-plan', 'PATCH', { plan, expectedRevision: 0 })).status).toBe(409)
    expect((await request(url + '/messages', 'POST', { content: '确认', requestId: 'plan-stale-http', chapterPlanRevision: 2 })).status).toBe(409)
    const response = await request(url + '/messages', 'POST', { content: '确认', requestId: 'plan-confirm-http', chapterPlanRevision: 1 })
    expect(response.status).toBe(202)
    const { taskId } = await response.json() as { taskId: string }
    await vi.waitFor(async () => expect((await getAiTask(t.db, taskId))?.status).toBe('completed'))
    expect(JSON.parse((await getAiTask(t.db, taskId))!.params).chapterPlan).toMatchObject({ ...plan, revision: 1 })
  })
  it('previews writing inputs without spending a model call and rejects a changed reference before writing', async () => {
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel', afterChapterId: 'chapter', brief: '用第三人称' })
    const url = '/api/ai/agent/sessions/' + session.id
    await request(url + '/chapter-plan', 'PATCH', { plan, expectedRevision: 0 })
    const { reference } = await (await request('/api/ai/agent/writing-references', 'POST', { title: '雨夜节奏', content: '短句', tags: [] })).json() as { reference: { id: string } }
    await createAgentMemory(t.db, 'admin', session, { title: '人物约定', content: '保留沉默' })
    await draft()
    const oldTask = await createAiTask(t.db, { userId: 'admin', novelId: 'novel', kind: 'continue' })
    await trackAgentArtifact(t.db, session.id, oldTask.id)
    await updateAiTask(t.db, oldTask.id, { status: 'completed' })
    const prior = await first<{ content: string; search_revision: number }>(t.db, "SELECT content,search_revision FROM chapters WHERE id='chapter'")
    const before = Number(prior!.search_revision)
    await t.db.query("UPDATE ai_generations SET params_json=$1 WHERE id='draft'", [JSON.stringify({ taskId: oldTask.id, writingInputReceipt:
      { version: 1, chapters: [{ id: 'chapter', title: '开头', revision: before, fingerprint: generationContentRevision(prior!.content) }], materials: [] } })])
    await t.db.query("UPDATE chapters SET content='作者改过开头。' WHERE id='chapter'")
    const selection = { revision: 1, referenceSelection: { ids: [reference.id], scope: 'turn' } }
    const inputs = () => request(url + '/chapter-plan/inputs', 'POST', selection)
    expect((await request(url + '/chapter-plan/inputs', 'POST', selection, otherToken)).status).toBe(404)
    const preview = await (await inputs()).json() as AgentPlanInputs
    expect(preview).toMatchObject({ revision: 1, brief: '用第三人称',
      anchor: { id: 'chapter' }, agreements: [{ title: '人物约定', revision: 1 }], references: [{ title: '雨夜节奏', revision: 1 }],
      changedChapters: [{ id: 'chapter', missing: false, comparison: { before, after: before + 1 } }] })
    expect(fetchMock).not.toHaveBeenCalled()
    await t.db.query("UPDATE ai_agent_writing_references SET content='新节奏',revision=revision+1 WHERE id=$1", [reference.id])
    const message = { content: '确认写作', requestId: 'plan-inputs-confirm', chapterPlanRevision: 1,
      referenceSelection: selection.referenceSelection, planInputsVersion: preview.version }
    expect((await request(url + '/messages', 'POST', message)).status).toBe(409)
    expect(fetchMock).not.toHaveBeenCalled()
    const next = await (await inputs()).json() as AgentPlanInputs
    expect(next.references[0]?.revision).toBe(2)
    const confirmed = { ...message, planInputsVersion: next.version }
    const response = await request(url + '/messages', 'POST', confirmed)
    expect(response.status).toBe(202)
    const turn = await response.json() as { taskId: string }
    const task = await waitTask(turn.taskId)
    expect(JSON.parse(task.params)).toMatchObject({ reviewedAgreements: [{ title: '人物约定', content: '保留沉默' }],
      writingReferences: [{ id: reference.id, revision: 2, content: '新节奏' }] })
    expect(await (await request(url + '/messages', 'POST', confirmed)).json()).toEqual({ taskId: turn.taskId, created: false })
    await t.db.query("UPDATE chapters SET content=$1 WHERE id='chapter'", [prior!.content])
  })
  it('generates a draft from the confirmed chapter plan snapshot without publishing or duplicating it', async () => {
    const session = await createAgentSession(t.db, 'admin', { novelId: 'empty-novel' })
    await request('/api/ai/agent/sessions/' + session.id + '/chapter-plan', 'PATCH', { plan, expectedRevision: 0 })
    const turn = await beginAgentTurn(t.db, 'admin', session.id, '确认计划并写作', 'plan-writing-integration', undefined, '', undefined, 1)
    fetchMock.mockImplementation(async () => completion('标题：来信\n\n' + '清晨的雨落在窗沿，屋里的人终于收起了信。'.repeat(50)))
    const args = { instruction: '按已确认计划写作', title: '模型起的标题', outline: '模型提纲' }
    const result = await executeAgentTool(t.db, session, 'generate_draft', args, 'plan-first-attempt', internalApi(), 'admin', turn.taskId)
    const task = await waitTask(String(result.taskId))
    expect(task.status).toBe('completed')
    expect(JSON.parse(task.params).agentContext.chapterPlan).toMatchObject({ ...plan, revision: 1 })
    expect(task.prompt).toContain(plan.ending)
    expect(task.prompt).toContain(plan.constraints)
    const again = await executeAgentTool(t.db, session, 'generate_draft', args, 'plan-second-attempt', internalApi(), 'admin', turn.taskId)
    expect(again.taskId).toBe(result.taskId)
    const artifact = await readAgentArtifact(t.db, session, task.id)
    expect(artifact.drafts).toHaveLength(1)
    const receipt = artifact.drafts[0]?.inputReceipt
    expect(receipt).toMatchObject({ version: 1, promptFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/), materials:
      expect.arrayContaining([expect.objectContaining({ id:'confirmed-chapter-plan',revision:'1' })]) })
    expect(await first(t.db, "SELECT id FROM chapters WHERE novel_id='empty-novel'")).toBeUndefined()
    await updateAiTask(t.db, turn.taskId, { status: 'completed' })
    expect((await request('/api/ai/agent/sessions/' + session.id + '/chapter-plan', 'PATCH', { plan: { ...plan, goal:'新的章节目标' }, expectedRevision:1 })).status).toBe(200)
    expect((await readAgentArtifact(t.db, session, task.id)).drafts[0]?.inputReceipt).toEqual(receipt)
  })
  it('returns an existing cutoff draft with a partial label and the original finish reason', async () => {
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel', afterChapterId: 'chapter' })
    await draft()
    const task = await createAiTask(t.db, { userId: 'admin', novelId: 'novel', kind: 'write_chapter' })
    await updateAiTask(t.db, task.id, { status: 'completed' })
    await trackAgentArtifact(t.db, session.id, task.id)
    await t.db.query("UPDATE ai_generations SET params_json=$1 WHERE id='draft'", [JSON.stringify({ taskId: task.id,
      writingQuality: { finishReason: 'length', originalRevision: generationContentRevision(original) }, targetWords: 800 })])
    const url = `/api/ai/agent/sessions/${session.id}/artifacts/${task.id}`
    expect(await (await request(url)).json()).toMatchObject({ drafts: [{ content: original, deliveryLabel: '部分草稿', quality: {
      finishReason: 'length', warnings: expect.arrayContaining([expect.objectContaining({ code: 'output_limit' })]),
    } }] })
    expect(fetchMock).not.toHaveBeenCalled()
  })
  it('keeps the chapter plan turn read-and-propose only even if the model requests generation', async () => {
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel' })
    fetchMock.mockResolvedValueOnce(completion('', [call('generate_draft', { instruction: '越过规划阶段' })]))
    const turn = await beginAgentTurn(t.db, 'admin', session.id, '先拟计划', 'plan-only-http', undefined, '', undefined, undefined, true)
    await runAgentTurn(t.db, session, turn.taskId, 'admin', internalApi())
    expect((await getAiTask(t.db, turn.taskId))?.status).toBe('failed')
    const sent = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))
    expect(sent.tools.some((tool: { function: { name: string } }) => tool.function.name === 'propose_chapter_plan')).toBe(true)
    expect(sent.tools.some((tool: { function: { name: string } }) => tool.function.name === 'generate_draft')).toBe(false)
    expect(await all(t.db, 'SELECT task_id FROM ai_agent_artifacts WHERE session_id=$1', [session.id])).toEqual([])
  })
  it('saves a model chapter plan as an unconfirmed proposal and exposes it to the next turn', async () => {
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel' })
    fetchMock.mockResolvedValueOnce(completion('', [call('propose_chapter_plan', { ...plan, expectedRevision: 0 })]))
    fetchMock.mockResolvedValueOnce(completion('计划已保存，请先核对。'))
    const turn = await beginAgentTurn(t.db, 'admin', session.id, '先拟计划', 'plan-propose-http', undefined, '', undefined, undefined, true)
    await runAgentTurn(t.db, session, turn.taskId, 'admin', internalApi())
    expect((await getAiTask(t.db, turn.taskId))?.status).toBe('completed')
    expect(await (await request('/api/ai/agent/sessions/' + session.id)).json()).toMatchObject({ chapterPlan: { ...plan, revision: 1 } })
    const next = await beginAgentTurn(t.db, 'admin', session.id, '再讨论', 'plan-next-http')
    await runAgentTurn(t.db, session, next.taskId, 'admin', internalApi())
    const sent = JSON.parse(String(fetchMock.mock.calls[2]![1]?.body))
    const context = JSON.parse(sent.messages.find((message: { content: string }) => message.content.startsWith('本轮会话资料')).content.split('：').slice(1).join('：'))
    expect(context.proposedChapterPlan).toMatchObject({ ...plan, revision: 1 })
    expect(context.confirmedChapterPlan).toBeUndefined()
    expect(await all(t.db, 'SELECT task_id FROM ai_agent_artifacts WHERE session_id=$1', [session.id])).toEqual([])
  })
})

describe('writing reference routes', () => {
  it('isolates library management and sends only the selected snapshot to the coordinator', async () => {
    const response = await app.request('/api/ai/agent/writing-references', {
      method: 'POST', headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '雨夜氛围', tags: ['节奏'], content: '先写环境，再推进对话。', usage: '仅借鉴节奏，遵循原书人物。' }),
    })
    expect(response.status).toBe(201)
    const { reference } = await response.json() as { reference: { id: string; revision: number; content: string } }
    const foreign = await app.request('/api/ai/agent/writing-references', { headers: { Authorization: `Bearer ${otherToken}` } })
    expect(await foreign.json()).toMatchObject({ references: [] })
    const denied = await app.request(`/api/ai/agent/writing-references/${reference.id}`, {
      method: 'DELETE', headers: { Authorization: `Bearer ${otherToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedRevision: reference.revision }),
    })
    expect(denied.status).toBe(404)
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel', afterChapterId: 'chapter' })
    const turn = await beginAgentTurn(t.db, 'admin', session.id, '使用所选参考讨论下一章', 'selected-reference', undefined, '', { ids: [reference.id], scope: 'turn' })
    await runAgentTurn(t.db, session, turn.taskId, 'admin', internalApi())
    const input = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))
    const context = JSON.parse(input.messages.find((message: { content: string }) => message.content.startsWith('本轮会话资料')).content.split('：').slice(1).join('：'))
    expect(context.writingReferences).toMatchObject([{ id: reference.id, revision: reference.revision, content: reference.content }])
    expect(input.messages[0].content).toContain('保留原书人物性格')
    const detail = await app.request(`/api/ai/agent/sessions/${session.id}`, { headers: { Authorization: `Bearer ${adminToken}` } })
    expect(detail.status).toBe(200)
    expect(await detail.json()).toMatchObject({ writingReferences: [] })
  })
})

describe('cross-book references', () => {
  const prose = '学徒抱着那只缺口的白瓷碗站了许久。闻笙忙着替他把账簿翻到空白页，没说是谁打碎的。'
  async function start() {
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel', afterChapterId: 'chapter' })
    const path = '/api/ai/agent/sessions/' + session.id + '/references'
    const post = (body: object, token = adminToken) => request(path, 'POST', body, token)
    await t.db.query("INSERT INTO novels(id,title,created_at,updated_at) VALUES('sample-six','纸灯',1,1) ON CONFLICT DO NOTHING")
    await t.db.query(
      "INSERT INTO chapters(id,novel_id,title,content,sort_order,created_at) VALUES('sample-six-chapter','sample-six','缺口',$1,1,1) ON CONFLICT(id) DO UPDATE SET content=$1",
      [prose],
    )
    const preview = { action: 'preview', novelId: 'sample-six', mode: 'scenes', query: '闻笙', related: '学徒' }
    const read = await post(preview)
    expect(read.status).toBe(200)
    const hit = ((await read.json()) as any).sources[0]
    expect(hit.excerpt).toBe(prose)
    const save = { action: 'save', source: { ...hit, keep: '第一人称，替人留台阶', avoid: '打碎的，第三人称', excerpt: '伪造正文' } }
    const result = await post(save)
    expect(result.status).toBe(201)
    const { reference } = (await result.json()) as { reference: import('@shared/ai-agent').AgentWritingReference }
    expect(reference.content).toBe(prose)
    return { session, post, preview, save, reference }
  }
  it('blocks recovery of stale chapter excerpts without changing the interrupted receipt', async () => {
    const { session, reference } = await start()
    const turn = await beginAgentTurn(t.db, 'admin', session.id, '核对手法', 'recover-source', undefined, '', { ids: [reference.id], scope: 'turn' })
    await updateAiTask(t.db, turn.taskId, { status: 'failed', error: '模拟中断' })
    const receipt = await getAiTask(t.db, turn.taskId)
    await t.db.query("UPDATE chapters SET content='改稿' WHERE id='sample-six-chapter'")
    try {
      const path = `/api/ai/agent/sessions/${session.id}/tasks/${turn.taskId}/resume`
      const response = await request(path, 'POST', { confirmModelCall: true })
      expect(response.status).toBe(409)
      expect(await response.text()).toContain('重新选择')
      expect(await all(t.db, 'SELECT id FROM ai_tasks')).toEqual([{ id: turn.taskId }])
      expect((await getAiTask(t.db, turn.taskId))?.params).toBe(receipt?.params)
      expect(fetchMock).not.toHaveBeenCalled()
    } finally {
      await t.db.query("UPDATE chapters SET content=$1 WHERE id='sample-six-chapter'", [prose])
    }
  })
  it('binds real passages, validates book defaults and invalidates edited external sources', async () => {
    const { session, post, preview, save, reference } = await start()
    expect((await post(preview, otherToken)).status).toBe(404)
    expect((await post(preview, readerToken)).status).toBe(403)
    expect((await post({ ...preview, novelId: 'novel' })).status).toBe(422)
    expect((await post({ ...save, source: { ...save.source, chapterId: 'future', novelId: 'novel' } })).status).toBe(422)
    for (const args of [
      { mode: 'plot', related: '账簿' },
      { mode: 'style', ordinal: 1 },
      { mode: 'lookup', ordinal: 1 },
    ]) {
      expect(await (await post({ ...preview, ...args })).json()).toMatchObject({ sources: [{ excerpt: prose }] })
    }
    const selection = { ids: [reference.id], scope: 'book' as const, bookRevision: 0 }
    const turn = await beginAgentTurn(t.db, 'admin', session.id, '借鉴', 'save-default', undefined, '', selection)
    await finishAgentReply(t.db, session.id, turn.taskId, '已核对', 0)
    const next = await createAgentSession(t.db, 'admin', { novelId: 'novel' })
    expect(next.writingReferenceIds).toEqual([reference.id])
    expect((await createAgentSession(t.db, 'other', { novelId: 'novel' })).writingReferenceIds).toEqual([])
    expect((await createAgentSession(t.db, 'admin', { novelId: 'other-novel' })).writingReferenceIds).toEqual([])
    await expect(beginAgentTurn(t.db, 'admin', next.id, '清空', 'book-stale', undefined, '', { ...selection, ids: [] })).rejects.toMatchObject({ status: 409 })
    const context = await resolveAgentWritingContext(t.db, { userId: 'admin', novelId: 'novel' }, { sessionId: session.id, authorTaskId: turn.taskId })
    const blocks = agentWritingMaterials(context!)
    expect(blocks.references[0]?.text).toContain(prose)
    expect(blocks.evidence).toEqual([])
    expect(blocks.continuity).toEqual([])
    expect(referenceWarnings([], '第三人称，第一人称')).toEqual([])
    expect(referenceWarnings([reference], '不用第三人称')).toEqual([])
    expect(referenceChecks(prose, [], undefined, prose).concerns.join('')).toContain('本书前一章末尾')
    expect(referenceWarnings([reference], '第三人称').join('')).toContain('冲突')
    expect(referenceWarnings([reference, { ...reference, source: { ...reference.source!, keep: '第三人称' } }], '').join('')).toContain('重合')
    const studio = { cards: [{ kind: 'knowledge', values: { character: '闻笙', information: '白瓷碗', state: '未知' } }], omitted: [] } as any
    expect(outputChecks(prose, { brief: '', writingStudio: studio })?.join('')).toContain('知情记录')
    expect(outputChecks('闻笙走了。', { brief: '', writingStudio: studio })).toBeUndefined()
    expect(referenceChecks(prose, [reference], studio).concerns.join('')).toMatch(/连续 28 字.*排除词.*知情记录/)
    studio.cards[0].values.state = '已知'
    expect(outputChecks(prose, { brief: '', writingStudio: studio })).toBeUndefined()
    await t.db.query("UPDATE chapters SET content='已经改稿' WHERE id='sample-six-chapter'")
    expect((await post(save)).status).toBe(409)
    const library = (await (await request('/api/ai/agent/writing-references')).json()) as any
    expect(library.references.find((item: any) => item.id === reference.id)).toMatchObject({ sourceUnavailable: true })
    await expect(beginAgentTurn(t.db, 'admin', next.id, '续写', 'ref-changed', undefined, '', { ids: [reference.id], scope: 'turn' })).rejects.toMatchObject({
      status: 409,
    })
    expect(await (await request('/api/ai/agent/sessions/' + next.id)).json()).toMatchObject({ writingReferences: [] })
    await beginAgentTurn(t.db, 'admin', next.id, '清空', 'book-reset', undefined, '', { ...selection, ids: [], bookRevision: 1 })
    expect((await createAgentSession(t.db, 'admin', { novelId: 'novel' })).writingReferenceIds).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
  })
  it('reviews only selected text and prevents model writes, unrelated edits and stale replays', async () => {
    const { session, post, reference } = await start()
    await draft('sample-six-draft', 'novel', prose + '雨停。雨停。')
    const targets = ((await (await post({ action: 'targets' })).json()) as any).targets
    expect(targets.map((v: any) => v.id)).toEqual(['chapter', 'sample-six-draft'])
    expect((await post({ action: 'text', kind: 'chapter', id: 'future' })).status).toBe(404)
    expect((await post({ action: 'text', kind: 'chapter', id: 'foreign' })).status).toBe(404)
    const target = { kind: 'draft' as const, id: 'sample-six-draft', revision: generationContentRevision(prose + '雨停。雨停。'), quote: prose }
    expect(await (await post({ action: 'text', ...target })).json()).toMatchObject({ revision: target.revision })
    const selection = { ids: [reference.id], scope: 'passage' as const, target }
    const begin = (key: string, opts: import('@shared/ai-agent').AgentReferenceSelection) =>
      beginAgentTurn(t.db, 'admin', session.id, '核对并指出问题', key, undefined, '', opts)
    await expect(begin('bad-quote', { ...selection, target: { ...target, quote: '雨停。' } })).rejects.toMatchObject({ status: 422 })
    await expect(begin('bad-version', { ...selection, target: { ...target, revision: 'old' } })).rejects.toMatchObject({ status: 409 })
    const review = await begin('only-review', { ...selection, reviewOnly: true })
    fetchMock.mockImplementationOnce(async () => completion('', [call('generate_draft', { instruction: '不许执行' })]))
    await runAgentTurn(t.db, session, review.taskId, 'admin', internalApi())
    await expect(executeAgentTool(t.db, session, 'propose_writing_card', {}, 'read-only', internalApi(), 'admin', review.taskId)).rejects.toThrow('只读审阅')
    const body = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))
    expect(body.tools.map((tool: any) => tool.function.name)).not.toContain('rewrite_draft')
    expect(JSON.stringify(body.messages)).toContain('连续 28 字')
    expect((await getAiTask(t.db, review.taskId))?.error).toContain('只读审阅')
    expect(await all(t.db, 'SELECT * FROM ai_agent_artifacts WHERE session_id=$1', [session.id])).toHaveLength(0)
    const edit = await begin('edit-quote', selection)
    expect((await begin('edit-quote', selection)).created).toBe(false)
    await expect(begin('edit-quote', { ...selection, target: { ...target, quote: '学徒' } })).rejects.toMatchObject({ status: 409 })
    const scope = { userId: 'admin', novelId: 'novel', rewrite: true, draftEditId: target.id, baseRevision: target.revision, selectedText: prose }
    const input = { sessionId: session.id, authorTaskId: edit.taskId }
    expect((await resolveAgentWritingContext(t.db, scope, input))?.writingReferences?.[0]?.id).toBe(reference.id)
    await expect(resolveAgentWritingContext(t.db, { ...scope, selectedText: '雨停。' }, input)).rejects.toMatchObject({ status: 409 })
    await expect(resolveAgentWritingContext(t.db, { ...scope, draftEditId: 'elsewhere' }, input)).rejects.toMatchObject({ status: 409 })
    await expect(resolveAgentWritingContext(t.db, { ...scope, rewrite: false }, input)).rejects.toMatchObject({ status: 409 })
    const dispatch = vi.fn(async () => ({ taskId: 'should-not-run' }))
    await expect(
      executeAgentTool(
        t.db,
        session,
        'rewrite_draft',
        { draftId: target.id, baseRevision: target.revision, selectedText: '学徒', instruction: '换字' },
        'sample-edit',
        dispatch,
        'admin',
        edit.taskId,
      ),
    ).rejects.toMatchObject({ status: 409 })
    expect(dispatch).not.toHaveBeenCalled()
  })
  it('checks a frozen chapter, sends external material only as reference, and writes a local suggestion only on confirmation', async () => {
    const { session, post, reference } = await start()
    const { content, revision } = (await (await post({ action: 'text', kind: 'chapter', id: 'chapter' })).json()) as any
    const target = { kind: 'chapter' as const, id: 'chapter', revision }
    const choice = { ids: [reference.id], scope: 'chapter' as const, target, reviewOnly: true }
    const review = await beginAgentTurn(t.db, 'admin', session.id, '审阅本章的人物知情和相处方式', 'chapter-review', undefined, '', choice)
    await runAgentTurn(t.db, session, review.taskId, 'admin', internalApi())
    expect((await getAiTask(t.db, review.taskId))?.status).toBe('completed')
    const requestBody = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))
    expect(requestBody.messages[0].content).toContain('只读审阅')
    expect(requestBody.messages[1].content).toContain(content)
    const quote = content.slice(0, 6)
    const edit = await beginAgentTurn(t.db, 'admin', session.id, '改写选段', 'chapter-revise', undefined, '', {
      ids: choice.ids,
      scope: 'passage',
      target: { ...target, quote },
    })
    fetchMock.mockImplementation(async () => completion(prose))
    const execute = (selectedText: string) =>
      executeAgentTool(
        t.db,
        session,
        'rewrite_chapter',
        { chapterId: 'chapter', selectedText, baseRevision: revision, instruction: '只改这一段' },
        'cross-book-rewrite',
        internalApi(),
        'admin',
        edit.taskId,
      )
    await expect(execute(content)).rejects.toMatchObject({ status: 409 })
    const task = await execute(quote)
    expect((await waitTask(String(task.taskId))).status).toBe('completed')
    const artifact = await readAgentArtifact(t.db, session, String(task.taskId))
    expect(artifact.referenceWarnings?.join('')).toContain('连续 28 字')
    expect(artifact.chapterEdit).toMatchObject({ before: quote, after: prose })
    const sent = String(fetchMock.mock.calls[1]![1]?.body)
    expect(sent).toContain('WRITING_REFERENCES')
    expect(sent).toContain('替人留台阶')
    const action = await prepareAgentAction(t.db, session, 'apply_chapter_edit', String(task.taskId))
    expect((await scopedEditableChapter(t.db, session, 'chapter')).content).toBe(content)
    await finishAgentReply(t.db, session.id, edit.taskId, '请核对建议', 0)
    expect((await confirmAgentAction(t.db, session, action.id, internalApi())).status).toBe('completed')
    expect((await scopedEditableChapter(t.db, session, 'chapter')).content).toBe(prose + content.slice(6))
    await expect(beginAgentTurn(t.db, 'admin', session.id, '再审', 'stale-chapter', undefined, '', choice)).rejects.toMatchObject({ status: 409 })
    const restore = await prepareAgentAction(t.db, session, 'restore_chapter', action.id)
    await confirmAgentAction(t.db, session, restore.id, internalApi())
    expect((await scopedEditableChapter(t.db, session, 'chapter')).content).toBe(content)
  })
  it('reports character knowledge on a generated draft without any writing references', async () => {
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel', afterChapterId: 'chapter' })
    const blank = studioBlank('knowledge')
    const card = { ...blank, title: '归期', values: { ...blank.values, character: '迟墨', information: '周五复航', state: '怀疑' } }
    const saved = await request('/api/ai/agent/sessions/' + session.id + '/writing-studio/cards', 'POST', { card })
    expect(saved.status).toBe(200)
    const turn = await beginAgentTurn(t.db, 'admin', session.id, '写港口等船', 'knowledge-only')
    fetchMock.mockResolvedValueOnce(completion('标题：问津\n\n迟墨听说周五复航。' + '风从窗口吹进来，打翻了墨水瓶。'.repeat(70)))
    const result = await executeAgentTool(t.db, session, 'generate_draft', { instruction: '写港口等船' }, 'knowledge-gen', internalApi(), 'admin', turn.taskId)
    const task = await waitTask(String(result.taskId))
    expect(task.status, task.error).toBe('completed')
    const artifact = await readAgentArtifact(t.db, session, task.id)
    expect(artifact.referenceWarnings?.join('')).toContain('迟墨的知情记录为「怀疑」')
  })
  it('keeps reference checks on the exact generated version and out of future prompts', async () => {
    const { session, reference } = await start()
    const turn = await beginAgentTurn(t.db, 'admin', session.id, '写琉璃铺', 'draft-references', undefined, '', { ids: [reference.id], scope: 'turn' })
    fetchMock.mockImplementationOnce(async () => completion('标题：雨声\n\n' + prose + '街上行人渐稀，黄昏将尽。'.repeat(90)))
    const result = await executeAgentTool(
      t.db,
      session,
      'generate_draft',
      { instruction: '写琉璃铺' },
      'draft-reference-gen',
      internalApi(),
      'admin',
      turn.taskId,
    )
    const task = await waitTask(String(result.taskId))
    expect(task.status).toBe('completed')
    const artifact = await readAgentArtifact(t.db, session, task.id)
    expect(artifact.referenceWarnings?.join('')).toContain('连续 28 字')
    await t.db.query("UPDATE ai_generations SET result='新稿。' WHERE id=$1", [artifact.drafts[0]!.id])
    expect((await readAgentArtifact(t.db, session, task.id)).referenceWarnings).toBeUndefined()
    await appendAgentEvent(t.db, session.id, 'activity', '参考待核对 · ' + prose, turn.taskId, { tool: 'reference_check' })
    await finishAgentReply(t.db, session.id, turn.taskId, '请核对', 0)
    const next = await beginAgentTurn(t.db, 'admin', session.id, '再聊聊', 'draft-references-next')
    await runAgentTurn(t.db, session, next.taskId, 'admin', internalApi())
    expect(String(fetchMock.mock.calls.at(-1)![1]?.body)).not.toContain(prose)
    expect((await readAgentEvents(t.db, session.id)).events.some((e) => e.content.includes(prose))).toBe(true)
  })
  it('keeps similarity search outside the current novel and never replays external evidence without opt-in', async () => {
    const { session } = await start()
    await manageIndex(t.db, 'start')
    try {
      await t.db.query("UPDATE chapters SET title=title||'。' WHERE id='sample-six-chapter'")
      await runLibraryIndexBatch(t.db)
      const begin = await beginAgentTurn(t.db, 'admin', session.id, '找相似的原文', 'cross-seven', undefined, '', { ids: [], scope: 'turn', browse: true })
      fetchMock.mockImplementationOnce(async () => completion('', [call('search_library', { query: '缺口的白瓷碗', facet: 'exact' })]))
        .mockImplementationOnce(async () => completion('只作参考。'))
      await runAgentTurn(t.db, session, begin.taskId, 'admin', internalApi())
      const messages = JSON.parse(String(fetchMock.mock.calls[1]![1]?.body)).messages
      expect(messages.find((m: any) => m.role === 'tool').content).toContain(prose)
      const events = (await readAgentEvents(t.db, session.id)).events
      expect(events.flatMap(e => e.metadata.externalSources ?? [])).toMatchObject([{ excerpt: prose }])
      expect(events.flatMap(e => e.metadata.sources ?? [])).toEqual([])
      const follow = await beginAgentTurn(t.db, 'admin', session.id, '继续本书', 'cross-seven-next')
      await runAgentTurn(t.db, session, follow.taskId, 'admin', internalApi())
      const body = String(fetchMock.mock.calls.at(-1)![1]?.body)
      expect(body).not.toContain(prose)
      // History records the operation name. Neither the tool schema nor the source snapshot may carry over.
      expect(JSON.parse(body).tools.map((tool: any) => tool.function.name)).not.toContain('search_library')
      expect(body).not.toContain('externalSources')
      expect(body).not.toContain('sample-six-chapter')
    } finally {
      await t.db.query("UPDATE chapters SET title='缺口' WHERE id='sample-six-chapter'")
      await manageIndex(t.db, 'clear', undefined, true)
    }
  })
  it('limits opt-in lookups to other books and keeps their evidence out of the story ledger', async () => {
    const { session } = await start()
    const begin = await beginAgentTurn(t.db, 'admin', session.id, '查《纸灯》', 'cross-lookup', undefined, '', { ids: [], scope: 'turn', browse: true })
    fetchMock
      .mockImplementationOnce(async () => completion('', [call('find_books', { query: '纸灯' })]))
      .mockImplementationOnce(async () =>
        completion('', [
          call('read_book', { novelId: 'sample-six', mode: 'scenes', query: '闻笙' }, 'lookup2'),
          call('read_book', { novelId: 'novel', ordinal: 2 }, 'lookup3'),
        ]),
      )
      .mockImplementationOnce(async () => completion('只取留台阶的方式。'))
    await runAgentTurn(t.db, session, begin.taskId, 'admin', internalApi())
    const tools = JSON.parse(String(fetchMock.mock.calls[2]![1]?.body)).messages.filter((m: any) => m.role === 'tool')
    expect(tools[1].content).toContain(prose)
    expect(tools[1].content).toContain('/read/sample-six/sample-six-chapter')
    expect(tools[2].content).toContain('error')
    const events = await readAgentEvents(t.db, session.id)
    expect(events.events.some((e) => e.metadata.sources?.length)).toBe(false)
    expect(events.events.flatMap((e) => e.metadata.externalSources || [])).toMatchObject([{ title: '《纸灯》 · 缺口', excerpt: prose }])
    const history = await executeAgentTool(t.db, session, 'read_conversation', { beforeId: 0, limit: 20 }, 'history', internalApi(), 'admin')
    expect(JSON.stringify(history)).not.toContain(prose)
    const follow = await beginAgentTurn(t.db, 'admin', session.id, '本书后续', 'cross-next')
    await runAgentTurn(t.db, session, follow.taskId, 'admin', internalApi())
    const body = String(fetchMock.mock.calls[3]![1]?.body)
    expect(body).not.toContain(prose)
    expect(body).not.toContain('"name":"read_book"')
  })
})

describe('book defaults for new agent conversations', () => {
  const root = '/api/ai/agent/sessions'
  const off = { version: 1, adultContentMode: 'off', intimacyWeight: 'none', adultCharactersConfirmed: false, consentRuleTier: 'default' }
  const explicit = { ...off, adultContentMode: 'explicit', intimacyWeight: 'low', adultCharactersConfirmed: true }

  async function create(body: Record<string, unknown> = {}, token = adminToken) {
    const response = await request(root, 'POST', { novelId: 'novel', ...body }, token)
    expect(response.status).toBe(201)
    return ((await response.json()) as { session: AgentSession }).session
  }

  it('applies safe mode for a turn without overwriting the saved automatic choice', async () => {
    const auto = { ...off, automaticScale: true, adultCharactersConfirmed: true }
    const session = await create({ fallbackPreferences: auto })
    const url = root + '/' + session.id
    fetchMock.mockResolvedValueOnce(completion('好'))
    const turn = await request(url + '/messages', 'POST', { contentMode: 'safe', content: '聊聊节奏', requestId: 'scale-safe-turn' })
    expect(turn.status).toBe(202)
    const { taskId } = await turn.json() as { taskId: string }
    expect((await waitTask(taskId))?.status).toBe('completed')
    const messages = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)).messages
    expect(messages[0].content).toContain('本轮按常规尺度创作')
    expect(messages[1].content).toContain('"adultCharactersConfirmed":false')
    expect(await (await request(url)).json()).toMatchObject({ session: { contentPreferences: auto } })
  })

  it('uses automatic defaults only for new conversations and respects book overrides', async () => {
    const auto = { ...off, automaticScale: true, adultCharactersConfirmed: true }
    const current = await create({ fallbackPreferences: auto })
    expect(current).toMatchObject({ automaticScaleAvailable: true, contentPreferences: auto })
    const saved = await request(root + '/' + current.id, 'PATCH', {
      brief: '保留设定', contentPreferences: off, expectedUpdatedAt: current.updatedAt, expectedBookSettingsRevision: 0,
    })
    expect(saved.status).toBe(200)
    expect((await create({ fallbackPreferences: auto })).contentPreferences).toEqual(off)
    expect(await create({ fallbackPreferences: auto, inheritBookScale: false })).toMatchObject({ brief: '保留设定', contentPreferences: auto })
    expect((await create({ fallbackPreferences: auto, inheritBookScale: false, contentPreferences: off })).contentPreferences).toEqual(off)
  })

  it('inherits saved settings within the same book and account, even after deleting the source session', async () => {
    const earlierSession = await create()
    const source = await create()
    const sourcePath = `${root}/${source.id}`
    const save = await request(sourcePath, 'PATCH', {
      brief: '保持第一人称。', contentPreferences: explicit,
      expectedUpdatedAt: source.updatedAt, expectedBookSettingsRevision: 0,
    })
    expect(save.status).toBe(200)
    expect(await save.json()).toMatchObject({ session: { brief: '保持第一人称。', contentPreferences: explicit, bookSettingsRevision: 1 } })
    expect((await request(sourcePath, 'DELETE')).status).toBe(200)
    expect(await create()).toMatchObject({ brief: '保持第一人称。', contentPreferences: explicit, afterChapterId: 'future' })
    expect(await create({ brief: '', contentPreferences: off })).toMatchObject({ brief: '', contentPreferences: off })
    expect(await create({ novelId: 'other-novel' })).toMatchObject({ brief: '', contentPreferences: off, bookSettingsRevision: 0 })
    expect(await create({}, otherToken)).toMatchObject({ brief: '', contentPreferences: off, bookSettingsRevision: 0 })
    const earlier = await request(`${root}/${earlierSession.id}`)
    expect(await earlier.json()).toMatchObject({ session: { brief: '', contentPreferences: off, bookSettingsRevision: 1 } })
    const local = await create()
    expect((await request(`${root}/${local.id}`, 'PATCH', { brief: '仅这轮改用第三人称。', expectedUpdatedAt: local.updatedAt })).status).toBe(200)
    expect(await create()).toMatchObject({ brief: '保持第一人称。', contentPreferences: explicit })
  })

  it('checks the book revision, keeps both settings unchanged on conflict, and can clear the defaults', async () => {
    const firstSession = await create({ brief: '旧约定' })
    const stale = await create({ brief: '另一条旧约定' })
    const firstPath = `${root}/${firstSession.id}`
    const current = await request(firstPath, 'PATCH', {
      brief: '新默认', expectedUpdatedAt: firstSession.updatedAt, expectedBookSettingsRevision: 0,
    })
    expect(current.status).toBe(200)
    const { session: saved } = (await current.json()) as { session: AgentSession }
    const stalePath = `${root}/${stale.id}`
    const failed = await request(stalePath, 'PATCH', {
      brief: '覆盖', expectedUpdatedAt: stale.updatedAt, expectedBookSettingsRevision: 0,
    })
    expect(failed.status).toBe(409)
    expect(await failed.json()).toMatchObject({ error: expect.stringContaining('本书的默认创作设置已更新') })
    expect(await (await request(stalePath)).json()).toMatchObject({ session: { brief: stale.brief, updatedAt: stale.updatedAt } })
    const inherited = await create()
    expect(inherited.brief).toBe('新默认')
    const turn = await request(`${root}/${inherited.id}/messages`, 'POST', { content: '先聊下一章的方向', requestId: 'inherit-settings' })
    expect(turn.status).toBe(202)
    const { taskId } = (await turn.json()) as { taskId: string }
    expect((await waitTask(taskId))?.status).toBe('completed')
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)).messages[1].content).toContain('"authorBrief":"新默认"')
    const cleared = await request(firstPath, 'PATCH', {
      brief: '', contentPreferences: off, expectedUpdatedAt: saved.updatedAt, expectedBookSettingsRevision: saved.bookSettingsRevision,
    })
    expect(cleared.status).toBe(200)
    expect((await request(stalePath, 'PATCH', {
      brief: '迟到的更新', expectedUpdatedAt: stale.updatedAt, expectedBookSettingsRevision: 1,
    })).status).toBe(409)
    expect(await create()).toMatchObject({ brief: '', contentPreferences: off, bookSettingsRevision: 2 })
  })
})

describe('agent session history and deletion', () => {
  const root = '/api/ai/agent/sessions'

  it('lists only the current account’s sessions across books in updated order and keeps the book filter', async () => {
    const older = await createAgentSession(t.db, 'admin', { novelId: 'novel' })
    const newer = await createAgentSession(t.db, 'admin', { novelId: 'other-novel' })
    await createAgentSession(t.db, 'other', { novelId: 'other-novel' })
    await t.db.query('UPDATE ai_agent_sessions SET updated_at=1 WHERE id=$1', [older.id])
    const recent = await (await request(root)).json() as { sessions: AgentSession[] }
    expect(recent.sessions.map(s => s.id)).toEqual([newer.id, older.id])
    expect(recent.sessions[0]).toMatchObject({ novelId: 'other-novel', novelTitle: 'other-novel' })
    const filtered = await (await request(`${root}?novelId=novel`)).json() as { sessions: AgentSession[] }
    expect(filtered.sessions.map(s => s.id)).toEqual([older.id])
    const later = await (await request(`${root}?offset=1`)).json() as { sessions: AgentSession[] }
    expect(later.sessions.map(s => s.id)).toEqual([older.id])
    expect((await request(root, 'GET', undefined, readerToken)).status).toBe(403)
  })

  it('blocks concurrent work and deletes only the owned conversation and its chat records', async () => {
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel' })
    const otherSession = await createAgentSession(t.db, 'other', { novelId: 'novel' })
    const path = `${root}/${session.id}`
    const memory = await createAgentMemory(t.db, 'admin', session, { title: '文风', content: '保持克制' })
    const turn = await beginAgentTurn(t.db, 'admin', session.id, '聊聊情节', 'delete_test_turn')
    const event = (await readAgentEvents(t.db, session.id)).events[0]!
    await saveAgentSummary(t.db, session, event.id, summaryContent)
    await draft()
    const artifactId = await finishedRewrite(session.id)
    const action = await prepareAgentAction(t.db, session, 'apply_rewrite', artifactId)

    expect((await request(path, 'DELETE', undefined, otherToken)).status).toBe(404)
    expect((await request(path, 'DELETE')).status).toBe(409)
    await cancelAiTask(t.db, turn.taskId)

    let entered!: () => void
    let release!: (value: Record<string, unknown>) => void
    const executing = new Promise<void>((resolve) => { entered = resolve })
    const response = new Promise<Record<string, unknown>>((resolve) => { release = resolve })
    const adopting = confirmAgentAction(t.db, session, action.id, async () => {
      entered()
      return response
    })
    try {
      await Promise.race([executing, adopting])
      expect((await request(path, 'DELETE')).status).toBe(409)
    } finally {
      release({})
      await adopting
    }

    expect((await request(path, 'DELETE')).status).toBe(200)
    expect((await request(path)).status).toBe(404)
    expect((await readAgentEvents(t.db, session.id)).events).toEqual([])
    expect(await getAgentSummary(t.db, session.id)).toBeNull()
    expect(await getAiTask(t.db, turn.taskId)).toBeFalsy()
    expect(await getAiTask(t.db, artifactId)).toMatchObject({ status: 'completed' })
    expect(await first(t.db, 'SELECT result FROM ai_generations WHERE id=$1', ['draft'])).toEqual({ result: original })
    expect((await listAgentMemories(t.db, 'admin', 'novel')).memories).toContainEqual(expect.objectContaining({ id: memory.id, sessionId: '', status: 'active' }))
    expect((await request(`${root}/${otherSession.id}`, 'GET', undefined, otherToken)).status).toBe(200)
  })
})

describe('creative memory and context regressions', () => {
  const setup = () => createAgentSession(t.db, 'admin', { novelId: 'novel' })
  const manual = (session: AgentSession, title = '文风', content = '保持克制') => createAgentMemory(t.db, 'admin', session, { title, content })
  const context = (session: AgentSession, assertActive = async () => {}) => loadAgentContext(t.db, session, 'admin', new AbortController().signal, assertActive)
  async function longHistory(session: AgentSession, count = 65) {
    for (let i = 0; i < count; i++) await appendAgentEvent(t.db, session.id, i % 2 ? 'assistant' : 'user', `消息 ${i}：保留这条来源`)
  }
  async function proposal(session: AgentSession, supersedesId?: string) {
    await appendAgentEvent(t.db, session.id, 'user', '请记住：保留悬念')
    const source = (await readAgentEvents(t.db, session.id)).events.at(-1)!
    return createAgentMemory(t.db, 'admin', session, { title: '悬念', content: '保留悬念', sourceEventId: source.id, supersedesId }, true)
  }
  it('inherits confirmed agreements in new chats and isolates users and books', async () => {
    const session = await setup()
    const memory = await manual(session)
    const another = await setup()
    const detail = await (await request(`/api/ai/agent/sessions/${another.id}`)).json() as AgentSessionDetail
    expect(detail.memories?.map((item) => item.id)).toEqual([memory.id])
    expect(await activeAgentMemories(t.db, 'other', 'novel')).toEqual([])
    expect(await activeAgentMemories(t.db, 'admin', 'other-novel')).toEqual([])
    const turn = await beginAgentTurn(t.db, 'admin', another.id, '继续讨论', 'memory-inherited')
    await runAgentTurn(t.db, another, turn.taskId, 'admin', internalApi())
    expect(String(fetchMock.mock.calls[0]?.[1]?.body)).toContain('保持克制')
  })
  it('keeps tool proposals pending and anchors them to this turn after many activities', async () => {
    const session = await setup()
    const turn = await beginAgentTurn(t.db, 'admin', session.id, '请记住保留悬念', 'proposal-turn')
    for (let i = 0; i < 35; i++) await appendAgentEvent(t.db, session.id, 'activity', '查阅章节', turn.taskId)
    const result = await executeAgentTool(t.db, session, 'propose_memory', { title: '悬念', content: '保留悬念' }, 'proposal-tool', internalApi(), 'admin', turn.taskId)
    expect(result.memory).toMatchObject({ status: 'pending' })
    expect(await activeAgentMemories(t.db, 'admin', 'novel')).toEqual([])
    const page = await listAgentMemories(t.db, 'admin', 'novel')
    const source = await (await request(`/api/ai/agent/sessions/${session.id}/memories/${page.memories[0]!.id}/source`)).json() as { source: { id: number; content: string } }
    expect(source.source.content).toBe('请记住保留悬念')
    expect(typeof source.source.id).toBe('number')
    await cancelAiTask(t.db, turn.taskId)
    const confirmed = await changeAgentMemory(t.db, 'admin', session, page.memories[0]!.id, { operation: 'confirm', expectedRevision: 1 })
    expect(confirmed.status).toBe('active')
  })
  it('keeps an active agreement out of other account and other book model requests', async () => {
    const owner = await setup()
    await manual(owner, '仅本人使用', '只以银杏为本书章节的末句意象')
    for (const [userId, novelId] of [['other', 'novel'], ['admin', 'other-novel']] as const) {
      const isolated = await createAgentSession(t.db, userId, { novelId })
      const turn = await beginAgentTurn(t.db, userId, isolated.id, '我的长期约定是什么？', `isolated-${userId}-${novelId}`)
      await runAgentTurn(t.db, isolated, turn.taskId, userId, async () => ({}))
      expect((await getAiTask(t.db, turn.taskId))?.status).toBe('completed')
    }
    expect(await activeAgentMemories(t.db, 'admin', 'novel')).toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    for (const [, init] of fetchMock.mock.calls) {
      expect(String(init?.body)).not.toContain('只以银杏')
      expect(JSON.parse(String(init?.body)).messages[1].content).toContain('"creativeAgreements":[]')
    }
  })
  it('retains an old summary as history while presenting an empty current agreement list', async () => {
    const session = await setup()
    const memory = await manual(session, '旧约定', '只以银杏收尾')
    await appendAgentEvent(t.db, session.id, 'user', '请记住只以银杏收尾')
    const source = (await readAgentEvents(t.db, session.id)).events[0]!
    const oldSummary = { ...summaryContent, decisions: [`#${source.id} 作者确认长期保持只以银杏收尾`] }
    await saveAgentSummary(t.db, session, source.id, oldSummary)
    await changeAgentMemory(t.db, 'admin', session, memory.id, { operation: 'archive', expectedRevision: memory.revision })
    const turn = await beginAgentTurn(t.db, 'admin', session.id, '当前的长期约定有哪些？', 'archived-with-summary')
    await runAgentTurn(t.db, session, turn.taskId, 'admin', internalApi())
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))
    const data = JSON.parse(body.messages[1].content.slice(body.messages[1].content.indexOf('{')))
    expect(data.creativeAgreements).toEqual([])
    expect(data.sessionSummary.content).toEqual(oldSummary)
    expect(await activeAgentMemories(t.db, 'admin', 'novel')).toEqual([])
    expect((await listAgentMemories(t.db, 'admin', 'novel')).memories[0]?.status).toBe('archived')
  })
  it('does not inject pending or archived memories into another chat', async () => {
    const session = await setup()
    await proposal(session)
    const old = await manual(session, '旧文风', '已经失效的特殊约定')
    await changeAgentMemory(t.db, 'admin', session, old.id, { operation: 'archive', expectedRevision: old.revision })
    const another = await setup()
    const turn = await beginAgentTurn(t.db, 'admin', another.id, '继续', 'no-retired-memory')
    await runAgentTurn(t.db, another, turn.taskId, 'admin', internalApi())
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))
    expect(body.messages[1].content).toContain('"creativeAgreements":[]')
    expect(body.messages[1].content).not.toContain('已经失效的特殊约定')
  })
  it('confirms replacements atomically and replays confirmation safely', async () => {
    const session = await setup()
    const old = await manual(session)
    const pending = await proposal(session, old.id)
    expect((await activeAgentMemories(t.db, 'admin', 'novel'))[0]!.id).toBe(old.id)
    const confirmed = await changeAgentMemory(t.db, 'admin', session, pending.id, { operation: 'confirm', expectedRevision: 1 })
    expect((await activeAgentMemories(t.db, 'admin', 'novel')).map((item) => item.id)).toEqual([pending.id])
    expect(await changeAgentMemory(t.db, 'admin', session, pending.id, { operation: 'confirm', expectedRevision: 1 })).toEqual(confirmed)
    expect((await listAgentMemories(t.db, 'admin', 'novel')).memories.find((item) => item.id === old.id)?.status).toBe('superseded')
  })
  it('rejects replacement after its target changed without losing the new active version', async () => {
    const session = await setup()
    const old = await manual(session)
    const pending = await proposal(session, old.id)
    const edited = await changeAgentMemory(t.db, 'admin', session, old.id, { operation: 'edit', expectedRevision: 1, title: '新文风', content: '简洁清楚' })
    await expect(changeAgentMemory(t.db, 'admin', session, pending.id, { operation: 'confirm', expectedRevision: 1 })).rejects.toMatchObject({ status: 409 })
    expect((await activeAgentMemories(t.db, 'admin', 'novel')).map((item) => item.id)).toEqual([edited.id])
  })
  it('checks pending revisions and preserves draft status when edited', async () => {
    const session = await setup()
    const pending = await proposal(session)
    const edited = await changeAgentMemory(t.db, 'admin', session, pending.id, { operation: 'edit', expectedRevision: 1, title: '调整', content: '修改后的提议' })
    expect(edited).toMatchObject({ status: 'pending', revision: 2 })
    await expect(changeAgentMemory(t.db, 'admin', session, pending.id, { operation: 'confirm', expectedRevision: 1 })).rejects.toMatchObject({ status: 409 })
  })
  it('keeps manual creation idempotent even at capacity and does not truncate active context', async () => {
    const session = await setup()
    for (let i = 0; i < 24; i++) await manual(session, `约定 ${i}`)
    await expect(manual(session, '约定 0')).resolves.toMatchObject({ title: '约定 0' })
    await expect(manual(session, '第25条')).rejects.toMatchObject({ status: 409 })
    expect(await activeAgentMemories(t.db, 'admin', 'novel')).toHaveLength(24)
    const old = (await activeAgentMemories(t.db, 'admin', 'novel'))[0]!
    const pending = await proposal(session, old.id)
    await changeAgentMemory(t.db, 'admin', session, pending.id, { operation: 'confirm', expectedRevision: 1 })
    expect(await activeAgentMemories(t.db, 'admin', 'novel')).toHaveLength(24)
  })
  it('blocks mutations while another conversation for this book is running', async () => {
    const session = await setup()
    const old = await manual(session)
    const another = await setup()
    await beginAgentTurn(t.db, 'admin', another.id, '继续写作', 'memory-lock-turn')
    await expect(manual(session, '新的约定')).rejects.toMatchObject({ status: 409 })
    await expect(changeAgentMemory(t.db, 'admin', session, old.id, { operation: 'archive', expectedRevision: 1 })).rejects.toMatchObject({ status: 409 })
  })
  it('checks ownership for management, source access and forged proposal sources', async () => {
    const session = await setup()
    const pending = await proposal(session)
    const base = `/api/ai/agent/sessions/${session.id}/memories`
    expect((await request(base, 'GET', undefined, otherToken)).status).toBe(404)
    expect((await request(`${base}/${pending.id}/source`, 'GET', undefined, otherToken)).status).toBe(404)
    expect((await request(base, 'GET', undefined, readerToken)).status).toBe(403)
    const another = await createAgentSession(t.db, 'admin', { novelId: 'other-novel' })
    expect((await request(`/api/ai/agent/sessions/${another.id}/memories/${pending.id}/source`)).status).toBe(404)
    await appendAgentEvent(t.db, another.id, 'user', '别的作品')
    const message = (await readAgentEvents(t.db, another.id)).events.at(-1)!
    await expect(createAgentMemory(t.db, 'admin', session, { title: '伪造', content: '来源', sourceEventId: message.id }, true)).rejects.toMatchObject({ status: 422 })
  })
  it.each([0, -1, 1.5, null, 'bad'])('rejects invalid revision %s at the route', async (expectedRevision) => {
    const session = await setup()
    const memory = await manual(session)
    const response = await request(`/api/ai/agent/sessions/${session.id}/memories/${memory.id}`, 'PATCH', { operation: 'archive', expectedRevision })
    expect(response.status).toBe(422)
    expect(await activeAgentMemories(t.db, 'admin', 'novel')).toHaveLength(1)
  })
  it('validates length and prevents public proposal flags bypassing running locks', async () => {
    const session = await setup()
    const path = `/api/ai/agent/sessions/${session.id}/memories`
    expect((await request(path, 'POST', { title: 'x'.repeat(101), content: '正文' })).status).toBe(422)
    expect((await request(path, 'POST', { title: '标题', content: 'x'.repeat(1001) })).status).toBe(422)
    await beginAgentTurn(t.db, 'admin', session.id, '继续', 'cannot-bypass-lock')
    expect((await request(path, 'POST', { title: '标题', content: '正文', proposed: true })).status).toBe(409)
  })
  it('paginates retained history and keeps agreements when the source session is removed', async () => {
    const session = await setup()
    let memory = await manual(session)
    for (let i = 0; i < 51; i++) memory = await changeAgentMemory(t.db, 'admin', session, memory.id, { operation: 'edit', expectedRevision: memory.revision, title: `版本 ${i}`, content: '约定' })
    const firstPage = await listAgentMemories(t.db, 'admin', 'novel')
    expect(firstPage.memories).toHaveLength(50)
    expect(firstPage.hasMore).toBe(true)
    expect((await listAgentMemories(t.db, 'admin', 'novel', 50)).memories).toHaveLength(2)
    await t.db.query('DELETE FROM ai_agent_sessions WHERE id=$1', [session.id])
    expect((await activeAgentMemories(t.db, 'admin', 'novel'))[0]).toMatchObject({ id: memory.id, sessionId: '' })
  })
  it('summarizes the full omitted prefix and keeps raw events without repeated compaction', async () => {
    const session = await setup()
    await longHistory(session)
    fetchMock.mockImplementation(async () => completion(JSON.stringify(summaryContent)))
    const result = await context(session)
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))
    const input = JSON.parse(body.messages[1].content)
    const raw = await all<{ id: number }>(t.db, 'SELECT id FROM ai_agent_events WHERE session_id=$1 ORDER BY id', [session.id])
    expect(input.events.map((event: { id: number }) => Number(event.id))).toEqual(raw.slice(0, 45).map((event) => Number(event.id)))
    expect(result.history.events).toHaveLength(20)
    expect(result.summary?.throughEventId).toBe(Number(raw[44]!.id))
    expect(raw).toHaveLength(65)
    await appendAgentEvent(t.db, session.id, 'user', '下一步')
    expect((await context(session)).history.events).toHaveLength(21)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
  it('merges incrementally with no gaps, session leakage or repeated source coverage', async () => {
    const session = await setup()
    await longHistory(session)
    fetchMock.mockImplementation(async () => completion(JSON.stringify(summaryContent)))
    const initial = await context(session)
    await longHistory(session, 45)
    const next = await context(session)
    const body = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))
    const input = JSON.parse(body.messages[1].content)
    expect(input.previousSummary).toEqual(summaryContent)
    const unread = await all<{ id: number }>(t.db, 'SELECT id FROM ai_agent_events WHERE session_id=$1 AND id>$2 AND id<=$3 ORDER BY id', [session.id, initial.summary!.throughEventId, next.summary!.throughEventId])
    expect(input.events.map((event: { id: number }) => Number(event.id))).toEqual(unread.map((event) => Number(event.id)))
    expect(await getAgentSummary(t.db, (await setup()).id)).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
  it('does not skip unread records in multi-batch historical catch-up', async () => {
    const session = await setup()
    await longHistory(session, 150)
    fetchMock.mockImplementation(async () => completion(JSON.stringify(summaryContent)))
    const result = await context(session)
    const sentIDs = fetchMock.mock.calls.flatMap(([, init]) => JSON.parse(JSON.parse(String(init?.body)).messages[1].content).events.map((event: { id: number }) => Number(event.id)))
    const raw = await all<{ id: number }>(t.db, 'SELECT id FROM ai_agent_events WHERE session_id=$1 ORDER BY id', [session.id])
    expect([...sentIDs, ...result.history.events.map((event) => event.id)]).toEqual(raw.map((event) => Number(event.id)))
    expect(result.summary?.revision).toBe(3)
  })
  it('refreshes referenced task states across summaries without exposing foreign tasks or task content', async () => {
    const session = await setup()
    const turn = await beginAgentTurn(t.db, 'admin', session.id, '仅核对讨论', 'summary_status')
    await updateAiTask(t.db, turn.taskId, { status: 'completed', result: '私密任务正文' })
    const child = await createAiTask(t.db, { userId: 'admin', novelId: 'novel', kind: 'write_chapter', prompt: '私密创作参数' })
    await trackAgentArtifact(t.db, session.id, child.id)
    await appendAgentEvent(t.db, session.id, 'activity', '已提交生成', turn.taskId, { artifactTaskId: child.id })
    const another = await setup()
    const unrelated = await beginAgentTurn(t.db, 'admin', another.id, '别的聊天', 'other_summary_status')
    await updateAiTask(t.db, unrelated.taskId, { status: 'completed' })
    const foreign = await createAiTask(t.db, { userId: 'other', novelId: 'novel', kind: 'write_chapter' })
    const wrongBook = await createAiTask(t.db, { userId: 'admin', novelId: 'other-novel', kind: 'write_chapter' })
    // Even inconsistent linkage must still respect account/book ownership.
    await trackAgentArtifact(t.db, session.id, foreign.id)
    await trackAgentArtifact(t.db, session.id, wrongBook.id)
    const content = { ...summaryContent, references: [turn.taskId, child.id, unrelated.taskId, foreign.id, wrongBook.id, 'aitask_missing'] }
    const last = (await readAgentEvents(t.db, session.id)).events.at(-1)!
    await saveAgentSummary(t.db, session, last.id, content)
    await longHistory(session)
    fetchMock.mockImplementation(async () => completion(JSON.stringify(content)))
    await context(session)
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))
    const input = JSON.parse(body.messages[1].content)
    expect(input.taskStates.map((task: { id: string }) => task.id).sort()).toEqual([turn.taskId, child.id].sort())
    expect(input.taskStates).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: turn.taskId, status: 'completed' }),
      expect.objectContaining({ id: child.id, status: 'queued' }),
    ]))
    expect(JSON.stringify(input.taskStates)).not.toContain('私密')
    expect(Object.keys(input.taskStates[0]).sort()).toEqual(['id', 'kind', 'status', 'updatedAt'])

    await updateAiTask(t.db, child.id, { status: 'failed', error: '私密上游错误' })
    await longHistory(session, 45)
    await context(session)
    const nextInput = JSON.parse(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)).messages[1].content)
    expect(nextInput.taskStates.find((task: { id: string }) => task.id === child.id)).toMatchObject({ status: 'failed' })
    expect(JSON.stringify(nextInput.taskStates)).not.toContain('私密')
  })
  it('preserves the summary cursor on malformed responses and retries the same prefix explicitly', async () => {
    const session = await setup()
    await longHistory(session)
    fetchMock.mockResolvedValueOnce(completion('这不是结构化摘要'))
    await expect(context(session)).rejects.toMatchObject({ status: 422 })
    expect(await getAgentSummary(t.db, session.id)).toBeNull()
    fetchMock.mockResolvedValueOnce(completion(JSON.stringify(summaryContent)))
    await context(session)
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)).messages).toEqual(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)).messages)
  })
  it('resumes the failed batch after a saved checkpoint without resummarizing or losing earlier records', async () => {
    const session = await setup()
    await longHistory(session, 150)
    fetchMock.mockResolvedValueOnce(completion(JSON.stringify(summaryContent)))
    fetchMock.mockResolvedValueOnce(completion('{"goal":'))
    await expect(context(session)).rejects.toMatchObject({ diagnostic: { stage: 'validate', reason: 'invalid_json', usageRecorded: true } })
    const checkpoint = await getAgentSummary(t.db, session.id)
    expect(checkpoint?.revision).toBe(1)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const input = (index: number) => JSON.parse(JSON.parse(String(fetchMock.mock.calls[index]?.[1]?.body)).messages[1].content)
    expect(input(1).events[0].id).toBeGreaterThan(checkpoint!.throughEventId)
    expect(input(1).previousSummary).toEqual(checkpoint!.content)

    fetchMock.mockImplementation(async () => completion(JSON.stringify(summaryContent)))
    const resumed = await context(session)
    expect(input(2)).toEqual(input(1))
    expect(resumed.summary?.revision).toBe(3)
    const original = await all<{ id: number }>(t.db, 'SELECT id FROM ai_agent_events WHERE session_id=$1 ORDER BY id', [session.id])
    const persistedBatches = [0, 2, 3].flatMap(index => input(index).events.map((event: { id: number }) => Number(event.id)))
    expect([...persistedBatches, ...resumed.history.events.map(event => event.id)]).toEqual(original.map(event => Number(event.id)))
    expect(original).toHaveLength(150)
    expect(await all(t.db, "SELECT generation_type FROM ai_usage WHERE generation_type='agent_summary'")).toHaveLength(4)
  })
  it('leaves cursor unchanged when cancelled after receiving the summary', async () => {
    const session = await setup()
    await longHistory(session)
    let cancelled = false
    fetchMock.mockImplementation(async () => { cancelled = true; return completion(JSON.stringify(summaryContent)) })
    await expect(context(session, async () => { if (cancelled) throw new AiError('cancelled', '已停止', 409) })).rejects.toMatchObject({ code: 'cancelled' })
    expect(await getAgentSummary(t.db, session.id)).toBeNull()
  })
  it('diagnoses an oversized history record without sending or discarding it', async () => {
    const session = await setup()
    await appendAgentEvent(t.db, session.id, 'user', '密'.repeat(90001) + '最后一条限定')
    await longHistory(session)
    await expect(context(session)).rejects.toMatchObject({ diagnostic: { stage: 'prepare', reason: 'input_too_long', eventCount: 1, limit: 90000, usageRecorded: false } })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(await getAgentSummary(t.db, session.id)).toBeNull()
    const oldest = (await readAgentEvents(t.db, session.id, 0, 200)).events[0]!
    expect(oldest.content.length).toBeGreaterThan(90001)
    const original = await executeAgentTool(t.db, session, 'read_conversation_sources', { eventIds: String(oldest.id), offset: 90001 },
      'read-uncompacted-tail', internalApi(), 'admin')
    expect(original.messages).toEqual([expect.objectContaining({ content: '最后一条限定', nextOffset: null, offset: 90001 })])
    const turn = await beginAgentTurn(t.db, 'admin', session.id, '继续', 'oversized_history')
    await runAgentTurn(t.db, session, turn.taskId, 'admin', internalApi())
    const detail = await (await request(`/api/ai/agent/sessions/${session.id}`)).json() as AgentSessionDetail
    expect(detail.activeTask?.status).toBe('completed')
    expect(detail.events.find(event => event.metadata.summaryDiagnostic)?.metadata.summaryDiagnostic?.reason).toBe('input_too_long')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0]?.[1]?.body)).not.toContain('密'.repeat(10))
  })
  it.each(['usage', 'persist'] as const)('diagnoses %s storage failure and preserves raw history', async (stage) => {
    const session = await setup()
    await longHistory(session)
    fetchMock.mockResolvedValueOnce(completion(JSON.stringify(summaryContent)))
    const failingDb: typeof t.db = {
      ...t.db,
      query: async <T>(sql: string, params?: unknown[]) => {
        if (sql.includes(`INSERT INTO ${stage === 'usage' ? 'ai_usage ' : 'ai_agent_summaries('}`)) throw new Error('私密数据库连接错误')
        return t.db.query<T>(sql, params)
      },
    }
    let failure: unknown
    try { await loadAgentContext(failingDb, session, 'admin', new AbortController().signal, async () => {}) } catch (error) { failure = error }
    expect(failure).toMatchObject({ diagnostic: { stage, reason: `${stage}_failed`, usageRecorded: stage === 'persist', previousThroughEventId: 0 } })
    expect(JSON.stringify(failure)).not.toContain('私密')
    expect((failure as Error).message).not.toContain('私密')
    expect(await getAgentSummary(t.db, session.id)).toBeNull()
    expect((await readAgentEvents(t.db, session.id, 0, 200)).events).toHaveLength(65)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
  it.each([
    ['invalid_json', '私密原文不是JSON', undefined, undefined, undefined],
    ['invalid_structure', '[]', undefined, undefined, undefined],
    ['invalid_goal', JSON.stringify({ ...summaryContent, goal: '密'.repeat(801) }), 'goal', 801, 800],
    ['invalid_structure', JSON.stringify({ ...summaryContent, unexpected: 123 }), undefined, undefined, undefined],
    ['invalid_items', JSON.stringify({ ...summaryContent, decisions: undefined }), 'decisions', undefined, undefined],
    ['invalid_items', JSON.stringify({ ...summaryContent, decisions: Array(17).fill('私密决定') }), 'decisions', 17, 16],
    ['invalid_items', JSON.stringify({ ...summaryContent, rejected: ['密'.repeat(601)] }), 'rejected', 601, 600],
    ['output_too_long', '密'.repeat(14001), undefined, 14001, 14000],
  ] as const)('persists safe summary diagnostics for %s without advancing the cursor', async (reason, output, field, observed, limit) => {
    const session = await setup()
    await longHistory(session)
    const originalEvents = (await readAgentEvents(t.db, session.id, 0, 200)).events
    const turn = await beginAgentTurn(t.db, 'admin', session.id, '继续', `diagnostic-${reason}`)
    fetchMock.mockResolvedValueOnce(completion(output))
    await runAgentTurn(t.db, session, turn.taskId, 'admin', internalApi())
    expect((await getAiTask(t.db, turn.taskId))?.status).toBe('completed')
    const failure = (await readAgentEvents(t.db, session.id)).events.find(event => event.metadata.summaryDiagnostic)!
    expect(failure.content).toContain('早前消息尚未整理')
    expect(failure.metadata.summaryDiagnostic).toMatchObject({ stage: 'validate', reason, previousThroughEventId: 0, eventCount: 46, usageRecorded: true, finishReason: 'stop', responseCharacters: output.length })
    expect(failure.metadata.summaryDiagnostic?.field).toBe(field)
    expect(failure.metadata.summaryDiagnostic?.observed).toBe(observed)
    expect(failure.metadata.summaryDiagnostic?.limit).toBe(limit)
    expect(failure.metadata.summaryDiagnostic?.failureArchived).toBe(true)
    expect(await all(t.db, 'SELECT task_id,response_received,response_text FROM ai_agent_summary_failures WHERE session_id=$1', [session.id])).toEqual([{ task_id: turn.taskId, response_received: true, response_text: output }])
    expect(JSON.stringify(failure)).not.toContain('私密')
    expect(JSON.stringify(failure)).not.toContain('密密')
    expect(await getAgentSummary(t.db, session.id)).toBeNull()
    expect((await readAgentEvents(t.db, session.id, 0, 200)).events.filter(event => event.id <= originalEvents.at(-1)!.id)).toEqual(originalEvents)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect((await all(t.db, 'SELECT generation_type FROM ai_usage'))).toEqual([{ generation_type: 'agent_summary' }, { generation_type: 'agent_chat' }])
    const detail = await (await request(`/api/ai/agent/sessions/${session.id}`)).json() as AgentSessionDetail
    expect(detail.events.find(event => event.metadata.summaryDiagnostic)?.metadata.summaryDiagnostic).toEqual(failure.metadata.summaryDiagnostic)
    expect(detail.recovery).toBeNull()
    if (reason === 'invalid_json') {
      const next = await beginAgentTurn(t.db, 'admin', session.id, '这轮只回答眼前的问题。', 'summary-cooldown')
      await runAgentTurn(t.db, session, next.taskId, 'admin', internalApi())
      expect((await getAiTask(t.db, next.taskId))?.status).toBe('completed')
      expect(fetchMock).toHaveBeenCalledTimes(3)
      expect(String(fetchMock.mock.calls[2]?.[1]?.body)).toContain('有未整理原文')
    }
  })
  it.each(['length', 'refusal', 'tool_calls'] as const)('diagnoses incomplete summary %s instead of saving partial content', async (kind) => {
    const session = await setup()
    await longHistory(session)
    const turn = await beginAgentTurn(t.db, 'admin', session.id, '继续', `incomplete-${kind}`)
    fetchMock.mockResolvedValueOnce(Response.json({
      model: 'mock-agent',
      choices: [{ message: { content: JSON.stringify(summaryContent), ...(kind === 'refusal' ? { refusal: '私密上游拒绝详情' } : {}), ...(kind === 'tool_calls' ? { tool_calls: [call('read_overview')] } : {}) }, finish_reason: kind === 'refusal' ? 'content_filter' : kind }],
      usage: { prompt_tokens: 100, completion_tokens: 20 }, cost: 0.0001,
    }))
    await runAgentTurn(t.db, session, turn.taskId, 'admin', internalApi())
    const failure = (await readAgentEvents(t.db, session.id)).events.find(event => event.metadata.summaryDiagnostic)!
    expect(failure.metadata.summaryDiagnostic).toMatchObject({ stage: 'validate', reason: kind === 'length' ? 'incomplete' : kind === 'refusal' ? 'refusal' : 'unexpected_tools' })
    expect(JSON.stringify(failure)).not.toContain('私密')
    expect(await getAgentSummary(t.db, session.id)).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
  it('accounts interrupted summary usage once without misclassifying it as chat', async () => {
    const session = await setup()
    await longHistory(session)
    const turn = await beginAgentTurn(t.db, 'admin', session.id, '继续', 'partial-summary-usage')
    const frame = { model: 'mock-agent', choices: [{ delta: { content: '{"goal":' } }], usage: { prompt_tokens: 100, completion_tokens: 2 }, cost: 0.0001 }
    fetchMock.mockResolvedValueOnce(new Response(`data: ${JSON.stringify(frame)}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } }))
    await runAgentTurn(t.db, session, turn.taskId, 'admin', internalApi())
    expect((await getAiTask(t.db, turn.taskId))?.status).toBe('completed')
    expect(await getAgentSummary(t.db, session.id)).toBeNull()
    expect(await all(t.db, 'SELECT task_id,generation_type,completion_tokens,token_usage_reported FROM ai_usage')).toEqual([
      { task_id: turn.taskId, generation_type: 'agent_summary', completion_tokens: 2, token_usage_reported: true },
      { task_id: turn.taskId, generation_type: 'agent_chat', completion_tokens: 20, token_usage_reported: true },
    ])
    expect((await readAgentEvents(t.db, session.id)).events.find(event => event.metadata.summaryDiagnostic)?.metadata.summaryDiagnostic)
      .toMatchObject({ stage: 'request', reason: 'request_failed', usageRecorded: true, finishReason: 'missing' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
  it('never overwrites a newer persisted summary with a stale checkpoint', async () => {
    const session = await setup()
    const newer = await saveAgentSummary(t.db, session, 20, summaryContent)
    expect(await saveAgentSummary(t.db, session, 10, { ...summaryContent, goal: '过时' })).toEqual(newer)
    expect(await all(t.db, 'SELECT revision,content,backfilled FROM ai_agent_summary_versions WHERE session_id=$1', [session.id])).toEqual([{ revision: 1, content: summaryContent, backfilled: false }])
  })
  it('archives each accepted summary and atomically preserves the cursor if archival fails', async () => {
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel' })
    await saveAgentSummary(t.db, session, 20, summaryContent)
    await saveAgentSummary(t.db, session, 40, { ...summaryContent, goal: '最新地点' })
    expect((await all<{ revision: number }>(t.db, 'SELECT revision FROM ai_agent_summary_versions WHERE session_id=$1 ORDER BY revision', [session.id])).map(row => row.revision)).toEqual([1, 2])
    await t.db.query("CREATE FUNCTION reject_agent_summary_version() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'simulated storage failure'; END $$")
    await t.db.query('CREATE TRIGGER reject_agent_summary_version BEFORE INSERT ON ai_agent_summary_versions FOR EACH ROW EXECUTE FUNCTION reject_agent_summary_version()')
    try {
      await expect(saveAgentSummary(t.db, session, 60, { ...summaryContent, goal: '不应保存' })).rejects.toThrow()
      expect(await getAgentSummary(t.db, session.id)).toMatchObject({ revision: 2, throughEventId: 40, content: { goal: '最新地点' } })
      expect(await all(t.db, 'SELECT revision FROM ai_agent_summary_versions WHERE session_id=$1', [session.id])).toHaveLength(2)
    } finally {
      await t.db.query('DROP TRIGGER reject_agent_summary_version ON ai_agent_summary_versions')
      await t.db.query('DROP FUNCTION reject_agent_summary_version()')
    }
  })
  it('rejects missing categories and oversized summary items', () => {
    expect(() => parseAgentSummary('{"goal":"不完整"}')).toThrow()
    expect(() => parseAgentSummary(JSON.stringify({ ...summaryContent, decisions: ['x'.repeat(601)] }))).toThrow()
    expect(parseAgentSummary('```json\n' + JSON.stringify(summaryContent) + '\n```')).toEqual(summaryContent)
  })
})

describe('novel-scoped creative agent', () => {
  it('attributes received stream usage to the stopped turn without saving its partial answer', async () => {
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel' })
    const turn = await beginAgentTurn(t.db, 'admin', session.id, '讨论线索', 'cancel-stream-usage')
    let output!: ReadableStreamDefaultController<Uint8Array>
    const encoder = new TextEncoder()
    fetchMock.mockResolvedValueOnce(new Response(new ReadableStream({ start(c) { output = c } }), { headers: { 'Content-Type': 'text/event-stream' } }))
    const running = runAgentTurn(t.db, session, turn.taskId, 'admin', internalApi())
    output.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"未完成"}}],"usage":{"prompt_tokens":9,"completion_tokens":2}}\n\n'))
    await vi.waitFor(async () => expect((await getAiTask(t.db, turn.taskId))?.result).toContain('未完成'))
    await cancelAiTask(t.db, turn.taskId)
    output.close()
    await running
    expect((await getAiTask(t.db, turn.taskId))?.status).toBe('cancelled')
    expect(await all(t.db, 'SELECT task_id,generation_type,prompt_tokens,completion_tokens,token_usage_reported FROM ai_usage')).toEqual([{ task_id: turn.taskId, generation_type: 'agent_chat', prompt_tokens: 9, completion_tokens: 2, token_usage_reported: true }])
    expect((await readAgentEvents(t.db, session.id)).events.filter(e => e.role === 'assistant')).toEqual([])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
  it('searches literal task input and prioritizes active tasks before pagination', async () => {
    const seed = { userId: 'admin', kind: 'cover', prompt: '夜雨%_封面' }
    const active = await createAiTask(t.db, seed)
    const done = await createAiTask(t.db, seed)
    await updateAiTask(t.db, done.id, { status: 'completed' })
    const path = '/api/ai/tasks?activeFirst=1&limit=1&q=' + encodeURIComponent('夜雨%_')
    expect(await (await request(path)).json()).toMatchObject({
      supportsSearch: true, total: 2, items: [{ id: active.id }], counts: { queued: 1, completed: 1 },
    })
    expect(await (await request(path + '&offset=1')).json()).toMatchObject({ items: [{ id: done.id }] })
    await cancelAiTask(t.db, active.id)
  })

  it('streams a preview, waits for complete tool arguments, executes once and isolates task recovery', async () => {
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel' })
    const turn = await beginAgentTurn(t.db, 'admin', session.id, '生成雨夜封面', 'streamed-turn')
    let output!: ReadableStreamDefaultController<Uint8Array>
    const encoder = new TextEncoder()
    const frame = (value: unknown) => output.enqueue(encoder.encode(`data: ${JSON.stringify(value)}\n\n`))
    fetchMock.mockResolvedValueOnce(new Response(new ReadableStream({ start(c) { output = c } }), { headers: { 'Content-Type': 'text/event-stream' } })).mockResolvedValueOnce(completion('封面任务已提交。'))
    const api = vi.fn().mockResolvedValue({ taskId: 'stream-cover-task' })
    const changes: string[] = []
    const unsubscribe = subscribeAiTask(turn.taskId, (patch) => { if (patch.result) changes.push(patch.result) })
    const running = runAgentTurn(t.db, session, turn.taskId, 'admin', api)
    frame({ choices: [{ delta: { content: '【进度】我会以雨夜为主题准备封面。\n' } }] })
    await vi.waitFor(async () => {
      const task = await getAiTask(t.db, turn.taskId)
      expect(task && librarySnapshot(task).activity?.commentary?.[0]?.text).toBe('我会以雨夜为主题准备封面。')
    })
    expect(changes.join()).not.toContain('以雨夜为主题')
    frame({ choices: [{ delta: { content: '正在准备封面。', tool_calls: [{ index: 0, id: 'tool-stream', type: 'function', function: { name: 'generate_cover', arguments: '{"instruction":' } }] } }] })
    await vi.waitFor(() => expect(changes.some((value) => value.includes('正在准备封面'))).toBe(true))
    expect(api).not.toHaveBeenCalled()
    expect((await readAgentEvents(t.db, session.id)).events.some((event) => event.role === 'assistant')).toBe(false)
    const hidden = await request('/api/ai/tasks?q=chat&matchingKinds=agent_chat', 'GET', undefined, otherToken)
    expect(await hidden.json()).toMatchObject({ items: [], total: 0, counts: { all: 0 } })
    expect((await request(`/api/ai/tasks/${turn.taskId}/stream`, 'GET', undefined, otherToken)).status).toBe(404)
    expect((await request(`/api/ai/tasks/${turn.taskId}`, 'GET', undefined, otherToken)).status).toBe(404)
    frame({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"雨夜"}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 20 } })
    output.enqueue(encoder.encode('data: [DONE]\n\n'))
    output.close()
    await running
    unsubscribe()
    expect(api).toHaveBeenCalledTimes(1)
    expect((await getAiTask(t.db, turn.taskId))?.status).toBe('completed')
    const events = (await readAgentEvents(t.db, session.id)).events
    expect(events.filter((event) => event.content === '正在准备封面。')).toHaveLength(1)
    expect(events.at(-1)?.metadata.round).toBe(1)
    const detail = `/api/ai/tasks/${turn.taskId}?includeReply=1`
    expect(await (await request(detail, 'GET')).json()).toMatchObject({ task: { reply: events.at(-1)?.content } })
    expect((await request(detail, 'GET', undefined, otherToken)).status).toBe(404)
  })
  it('requires an administrator and isolates conversations by account and book', async () => {
    expect((await request('/api/ai/agent/sessions?novelId=novel', 'GET', undefined, '')).status).toBe(401)
    expect((await request('/api/ai/agent/sessions?novelId=novel', 'GET', undefined, readerToken)).status).toBe(403)
    const created = await request('/api/ai/agent/sessions', 'POST', { novelId: 'novel', afterChapterId: 'chapter' })
    expect(created.status).toBe(201)
    const { session } = (await created.json()) as { session: AgentSession }
    expect((await request(`/api/ai/agent/sessions/${session.id}`, 'GET', undefined, otherToken)).status).toBe(404)
    expect((await request('/api/ai/agent/sessions', 'POST', { novelId: 'novel', afterChapterId: 'foreign' })).status).toBe(422)
    const detail = (await (await request(`/api/ai/agent/sessions/${session.id}`)).json()) as AgentSessionDetail
    expect(detail.session.afterChapterId).toBe('chapter')
    expect(detail.events).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
  })
  it('replays the same message receipt, rejects changed payloads and serializes turns', async () => {
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel' })
    const firstTurn = await beginAgentTurn(t.db, 'admin', session.id, '先讨论方向', 'request_123456')
    expect(await beginAgentTurn(t.db, 'admin', session.id, '先讨论方向', 'request_123456')).toEqual({ taskId: firstTurn.taskId, created: false })
    await expect(beginAgentTurn(t.db, 'admin', session.id, '不同的消息', 'request_123456')).rejects.toMatchObject({ status: 409 })
    await expect(beginAgentTurn(t.db, 'admin', session.id, '另一条消息', 'request_123457')).rejects.toMatchObject({ status: 409 })
    expect((await readAgentEvents(t.db, session.id)).events).toHaveLength(1)
  })
  it('uses the selected preset for the coordinator and its generated draft without changing the default', async () => {
    const session = await createAgentSession(t.db, 'admin', { novelId: 'empty-novel' })
    fetchMock.mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      if (!body.tools) return completion(`标题：晨雨\n\n${'清晨的雨落在窗沿，屋里的人终于收起了信。'.repeat(50)}`)
      return completion(
        '已开始准备。',
        body.messages.some((message: { role: string }) => message.role === 'tool') ? undefined : [call('generate_draft', { instruction: '写一个雨夜开场' })],
      )
    })
    const response = await request(`/api/ai/agent/sessions/${session.id}/messages`, 'POST', {
      content: '写一个雨夜开场',
      requestId: 'selected_request',
      providerPresetId: 'text-preset',
    })
    expect(response.status).toBe(202)
    const receipt = (await response.json()) as { taskId: string }
    expect((await waitTask(receipt.taskId)).status).toBe('completed')
    const child = await first<{ task_id: string }>(t.db, 'SELECT task_id FROM ai_agent_artifacts WHERE session_id=$1', [session.id])
    expect(child).toBeDefined()
    expect((await waitTask(child!.task_id)).status).toBe('completed')
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(3)
    for (const [url, init] of fetchMock.mock.calls) {
      expect(String(url)).toContain('https://selected.test/v1/')
      expect(JSON.parse(String(init?.body)).model).toBe('selected-model')
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer selected-key')
    }
    expect(process.env.AI_TEXT_MODEL).toBe('mock-agent')
    expect(process.env.AI_TEXT_BASE_URL).toBe('https://agent.test/v1')
    const history = await readAgentEvents(t.db, session.id)
    expect(history.events[0]?.metadata).toEqual({ providerPresetId: 'text-preset', model: 'selected-model' })
    expect(JSON.stringify(history)).not.toContain('selected-key')
    const repeat = await request(`/api/ai/agent/sessions/${session.id}/messages`, 'POST', {
      content: '写一个雨夜开场',
      requestId: 'selected_request',
      providerPresetId: 'text-preset',
    })
    expect(await repeat.json()).toEqual({ taskId: receipt.taskId, created: false })
    expect((await request(`/api/ai/agent/sessions/${session.id}/messages`, 'POST', { content: '写一个雨夜开场', requestId: 'selected_request' })).status).toBe(
      409,
    )
  })
  it('rejects missing, malformed or image presets before creating a turn', async () => {
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel' })
    for (const [providerPresetId, status] of [
      ['missing', 404],
      ['image-preset', 422],
      [42, 422],
    ] as const) {
      const response = await request(`/api/ai/agent/sessions/${session.id}/messages`, 'POST', {
        content: '讨论一下',
        requestId: 'invalid_preset_request',
        providerPresetId,
      })
      expect(response.status).toBe(status)
    }
    expect((await readAgentEvents(t.db, session.id)).events).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
  })
  it('rejects cross-book/future sources and unregistered or malformed tool calls', async () => {
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel', afterChapterId: 'chapter' })
    const api = vi.fn()
    for (const chapterId of ['foreign', 'future'])
      await expect(executeAgentTool(t.db, session, 'read_chapter', { chapterId }, 'op', api)).rejects.toMatchObject({ status: 404 })
    await draft('foreign-draft', 'other-novel')
    await expect(executeAgentTool(t.db, session, 'read_draft', { draftId: 'foreign-draft' }, 'op', api)).rejects.toMatchObject({ status: 404 })
    expect(() => validateAgentCall(call('exec_sql', { sql: 'DELETE FROM novels' }))).toThrow('未开放')
    expect(() => validateAgentCall(call('read_chapter', { chapterId: 'chapter', novelId: 'other-novel' }))).toThrow('不接受')
    expect(() => validateAgentCall({ ...call('read_overview'), function: { name: 'read_overview', arguments: '{"__proto__":{}}' } })).toThrow('不接受')
    const result = await executeAgentTool(t.db, session, 'search_chapters', { query: '离开' }, 'op', api)
    expect(result.matches).toHaveLength(1)
    const emptySession = await createAgentSession(t.db, 'admin', { novelId: 'empty-novel' })
    await expect(executeAgentTool(t.db, emptySession, 'analyze_novel', { kind: 'plot' }, 'op', api)).rejects.toMatchObject({ status: 422 })
    expect(api).not.toHaveBeenCalled()
  })
  it('submits agreed cover instructions through the real route without regenerating the prompt', async () => {
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel' })
    const instruction = '竖版封面，右下方一只手托着冰蓝色玻璃球，球内有一朵金色莲花；冷蓝背景，左上留白，不出现文字。'
    const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
    fetchMock.mockResolvedValueOnce(Response.json({ model: 'mock-image', data: [{ b64_json: pngB64 }] }))

    const receipt = await executeAgentTool(t.db, session, 'generate_cover', { instruction }, 'cover_prompt_request', internalApi())
    expect(receipt.status).toBe('submitted')
    const taskId = String(receipt.taskId)
    const task = await waitTask(taskId)
    expect(task.status).toBe('completed')
    expect(JSON.parse(task.params)).toMatchObject({ prompt: instruction, promptMode: 'exact' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('https://image.test/v1/images/generations')
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)).prompt).toBe(instruction)
    expect(await first(t.db, 'SELECT novel_id,prompt FROM ai_cover_candidates WHERE task_id=$1', [taskId])).toEqual({ novel_id: 'novel', prompt: instruction })
    expect(await first(t.db, 'SELECT task_id FROM ai_agent_artifacts WHERE session_id=$1 AND task_id=$2', [session.id, taskId])).toEqual({ task_id: taskId })
  })
  it('reuses one submitted task for identical generation calls with different model call IDs', async () => {
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel' })
    const turn = await beginAgentTurn(t.db, 'admin', session.id, '生成雨夜封面', 'dedup_generation')
    fetchMock
      .mockResolvedValueOnce(completion('', [call('generate_cover', { instruction: '雨夜窗边' }, 'first')]))
      .mockResolvedValueOnce(completion('', [call('generate_cover', { instruction: '雨夜窗边' }, 'repeated')]))
      .mockResolvedValueOnce(completion('已提交封面任务，可以在产出区查看。'))
    const api = vi.fn().mockResolvedValue({ taskId: 'one-cover-task' })
    await runAgentTurn(t.db, session, turn.taskId, 'admin', api)
    expect(api).toHaveBeenCalledTimes(1)
    expect((await getAiTask(t.db, turn.taskId))?.status).toBe('completed')
    expect((await readAgentEvents(t.db, session.id)).events.filter((event) => event.metadata.artifactTaskId === 'one-cover-task')).toHaveLength(2)
  })
  it('keeps child operation IDs independent of the original request headers', async () => {
    const dispatch = vi.fn(async (_request: Request) => Response.json({ ok: true }))
    const adapter = agentApiAdapter(
      new Request('http://localhost/api/ai/agent/sessions', { headers: { 'X-Operation-Id': 'parent', 'Idempotency-Key': 'parent' } }),
      dispatch,
    )
    await adapter('/api/ai/cover/generate', 'POST', { operationId: 'child' })
    const forwarded = dispatch.mock.calls[0]![0]
    expect(forwarded.headers.has('X-Operation-Id')).toBe(false)
    expect(forwarded.headers.has('Idempotency-Key')).toBe(false)
    expect(await forwarded.json()).toEqual({ operationId: 'child' })
  })
  it('executes a real tool roundtrip, retains messages, and records each upstream call once', async () => {
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel', afterChapterId: 'chapter' })
    for (let i = 0; i < 25; i++) await appendAgentEvent(t.db, session.id, 'assistant', '此前的讨论。'.repeat(1600))
    const turn = await beginAgentTurn(t.db, 'admin', session.id, '了解故事后给我建议', 'roundtrip_request')
    let chatCalls = 0
    fetchMock.mockImplementation(async (_, init) => {
      const body = JSON.parse(String(init?.body))
      if (body.messages[0].content.startsWith('整理当前创作对话')) return completion(JSON.stringify(summaryContent))
      return ++chatCalls === 1 ? completion('', [call('read_overview')]) : completion('依据第一章，可以先让冲突继续。')
    })
    await runAgentTurn(t.db, session, turn.taskId, 'admin', internalApi())
    expect((await getAiTask(t.db, turn.taskId))?.status).toBe('completed')
    const sent = JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body))
    expect(sent.messages).toContainEqual(expect.objectContaining({ role: 'tool', tool_call_id: 'tool_1' }))
    expect(sent.parallel_tool_calls).toBe(false)
    expect(JSON.stringify(sent.messages).length).toBeLessThan(180000)
    expect(sent.messages[1].content).toContain('"hasEarlier":true')
    expect(sent.messages).toContainEqual({ role: 'user', content: '了解故事后给我建议' })
    expect((await readAgentEvents(t.db, session.id)).events.at(-1)?.content).toContain('依据第一章')
    const evidence = (await readAgentEvents(t.db, session.id)).events.find(event => event.metadata.tool === 'read_overview')?.metadata.sources
    expect(evidence).toEqual([expect.objectContaining({ kind: 'chapter', origin: 'published', excerpt: original })])
    const restored = await (await request(`/api/ai/agent/sessions/${session.id}`)).json() as AgentSessionDetail
    expect(restored.events.find(event => event.metadata.tool === 'read_overview')?.metadata.sources).toEqual(evidence)
    const usage = await first<{ calls: number; cost: string }>(
      t.db,
      "SELECT COUNT(*)::int AS calls,SUM(cost_millicents) AS cost FROM ai_usage WHERE generation_type='agent_chat'",
    )
    expect(usage?.calls).toBe(2)
    expect(Number(usage?.cost)).toBe(20)
    expect(await getAgentSummary(t.db, session.id)).not.toBeNull()
    const summaryUsage = await first<{ calls: number }>(t.db, "SELECT COUNT(*)::int AS calls FROM ai_usage WHERE generation_type='agent_summary'")
    expect(Number(summaryUsage?.calls)).toBeGreaterThan(0)
    expect(restored.turnUsage?.[0]).toMatchObject({ taskId: turn.taskId, tracked: true, chatCalls: 2, summaryCalls: Number(summaryUsage?.calls), unknownTokenCalls: 0 })
    expect(await all(t.db, 'SELECT DISTINCT task_id FROM ai_usage')).toEqual([{ task_id: turn.taskId }])
    const bytes = fetchMock.mock.calls.map(([, init]) => Buffer.byteLength(String(init?.body), 'utf8'))
    const audit = await request(`/api/ai/audit/calls?taskId=${turn.taskId}`)
    expect(audit.status).toBe(200)
    expect(await audit.json()).toMatchObject({
      total: bytes.length,
      requestTraffic: { requestCount: bytes.length, totalRequestBodyBytes: bytes.reduce((sum, size) => sum + size, 0), maxRequestBodyBytes: Math.max(...bytes) },
    })
  })
  it('continues beyond eight tool rounds with full context until the model answers', async () => {
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel', afterChapterId: 'chapter' })
    const turn = await beginAgentTurn(t.db, 'admin', session.id, '了解故事后给我建议', 'extended_reading')
    expect(await getAiTask(t.db, turn.taskId)).toMatchObject({ status: 'queued', current: 0, total: 1 })
    for (let round = 0; round < 12; round++)
      fetchMock.mockResolvedValueOnce(completion('', [call('read_chapter', { chapterId: 'chapter' }, `read_${round}`)], `取材推理 ${round}`))
    const answer = '根据 chapter 中他转身离开、她没有开口的片段，可以让下一次合作先打破沉默。目前只读取了这一章，尚不能判断全书走向。'
    let beforeReply: Awaited<ReturnType<typeof getAiTask>>
    fetchMock.mockImplementationOnce(async () => {
      beforeReply = await getAiTask(t.db, turn.taskId)
      return completion(answer)
    })
    const api = vi.fn()
    await runAgentTurn(t.db, session, turn.taskId, 'admin', api)

    expect(fetchMock).toHaveBeenCalledTimes(13)
    const requests = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))
    expect(requests.every((body) => body.tools?.length > 0 && body.tool_choice === 'auto')).toBe(true)
    const finalRequest = requests.at(-1)
    expect(finalRequest.messages).toContainEqual({ role: 'user', content: '了解故事后给我建议' })
    for (let round = 0; round < 12; round++) {
      expect(finalRequest.messages).toContainEqual({
        role: 'assistant',
        content: '',
        tool_calls: [call('read_chapter', { chapterId: 'chapter' }, `read_${round}`)],
        reasoning_content: `取材推理 ${round}`,
      })
      expect(finalRequest.messages).toContainEqual(expect.objectContaining({ role: 'tool', tool_call_id: `read_${round}`, content: expect.stringContaining(original) }))
    }
    expect(api).not.toHaveBeenCalled()
    expect(await first(t.db, 'SELECT task_id FROM ai_agent_artifacts WHERE session_id=$1', [session.id])).toBeUndefined()
    expect(beforeReply!).toMatchObject({ status: 'running', current: 12, total: 13 })
    expect(await getAiTask(t.db, turn.taskId)).toMatchObject({ status: 'completed', current: 13, total: 13, result: '' })
    const replies = (await readAgentEvents(t.db, session.id)).events.filter((event) => event.role === 'assistant')
    expect(replies).toHaveLength(1)
    expect(replies[0]).toMatchObject({ content: answer, metadata: { round: 12, execution: { steps: Array(12).fill('阅读章节原文') } } })
    const usage = await first<{ calls: number; cost: string }>(
      t.db,
      "SELECT COUNT(*)::int AS calls,SUM(cost_millicents) AS cost FROM ai_usage WHERE generation_type='agent_chat'",
    )
    expect(usage?.calls).toBe(13)
    expect(Number(usage?.cost)).toBe(130)
  })
  it.each([
    { name: 'empty text', response: () => completion('') },
    {
      name: 'truncated text',
      response: () => Response.json({ choices: [{ message: { content: '尚未整理完的答复' }, finish_reason: 'length' }], usage: { prompt_tokens: 100, completion_tokens: 20 } }),
    },
    {
      name: 'refusal',
      response: () => Response.json({ choices: [{ message: { content: '', refusal: '无法完成本轮答复' }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 20 } }),
    },
  ])('retains prior work without claiming success when an extended turn returns $name', async ({ response }) => {
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel' })
    const turn = await beginAgentTurn(t.db, 'admin', session.id, '先了解一下故事', 'unfinished_extended_turn')
    for (let round = 0; round < 10; round++)
      fetchMock.mockResolvedValueOnce(completion('', [call('read_overview', {}, `read_${round}`)]))
    fetchMock.mockResolvedValueOnce(response())
    const api = vi.fn()
    await runAgentTurn(t.db, session, turn.taskId, 'admin', api)

    expect(fetchMock).toHaveBeenCalledTimes(11)
    expect(api).not.toHaveBeenCalled()
    expect(await getAiTask(t.db, turn.taskId)).toMatchObject({ status: 'failed', step: '本轮处理未完成' })
    const events = (await readAgentEvents(t.db, session.id)).events
    expect(events.filter((event) => event.role === 'assistant')).toHaveLength(0)
    expect(events.filter((event) => event.metadata.tool === 'read_overview')).toHaveLength(10)
    expect(events.at(-1)?.metadata.error).toBe(true)
    expect(events.at(-1)?.metadata.failurePhase).toBe('model')
    expect(await first(t.db, "SELECT COUNT(*)::int AS calls FROM ai_usage WHERE generation_type='agent_chat'")).toEqual({ calls: 11 })
  })
  it('submits a chapter through existing middleware and exposes a saved draft without publishing', async () => {
    fetchMock.mockImplementation(async () => completion(`标题：晨雨\n\n${'清晨的雨落在窗沿，屋里的人终于收起了信。'.repeat(50)}`))
    const session = await createAgentSession(t.db, 'admin', { novelId: 'empty-novel' })
    const result = await executeAgentTool(t.db, session, 'generate_draft', { instruction: '写一个雨夜开场' }, 'agent_generation_request', internalApi())
    const task = await waitTask(String(result.taskId))
    expect(task.status).toBe('completed')
    expect(task.prompt).toContain('正文约 2000 字')
    const artifact = await readAgentArtifact(t.db, session, task.id)
    expect(artifact.drafts).toHaveLength(1)
    expect(artifact.drafts[0]?.status).toBe('draft')
    expect(await first(t.db, "SELECT id FROM chapters WHERE novel_id='empty-novel'")).toBeUndefined()
  })
  it('carries verified character passages, author corrections and a selected draft into the next chapter', async () => {
    const evidence = '林秋一向不善拒绝。她明明想走，最后只是轻轻点头。'
    const prior = '雇来的马车夫把车停在钟楼下，林秋看见燕子穿过牌楼。'
    const correction = '马车夫赶车，林秋只在心里抱怨，嘴上小声应一声。每章至少2500字。'
    await t.db.query("INSERT INTO novels(id,title,created_at,updated_at) VALUES('handoff-novel','钟楼下',1,1)")
    for (const [index, text] of [evidence, '路上有雾。', '小雨渐停。', '暮色到了城里。'].entries()) {
      await t.db.query('INSERT INTO chapters(id,novel_id,title,content,sort_order,created_at) VALUES($1,$2,$1,$3,$4,1)',
        [`handoff-${index}`, 'handoff-novel', text, index])
    }
    await draft('prior-chapter', 'handoff-novel', prior)
    const earlierSession = await createAgentSession(t.db, 'admin', { novelId: 'handoff-novel' })
    const agreement = await createAgentMemory(t.db, 'admin', earlierSession, { title: '视角', content: '全书使用第三人称限制视角。' })
    const session = await createAgentSession(t.db, 'admin', { novelId: 'handoff-novel', afterChapterId: 'handoff-3' })
    await appendAgentEvent(t.db, session.id, 'user', correction)
    const [author] = (await readAgentEvents(t.db, session.id)).events
    const turn = await beginAgentTurn(t.db, 'admin', session.id, '接刚刚那篇草稿写下一章。', 'handoff-turn')
    let sourceId = ''
    fetchMock.mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      if (!body.tools) return completion('标题：雨后\n\n林秋小声应了一声。')
      const tools = body.messages.filter((m: { role: string }) => m.role === 'tool')
      if (!tools.length) return completion('', [
        call('read_chapter', { chapterId: 'handoff-0' }, 'evidence'),
        call('read_draft', { draftId: 'prior-chapter' }, 'previous'),
      ])
      if (tools.length > 2) return completion('已提交下一章。')
      sourceId = JSON.parse(tools[0].content).sources[0].id
      const priorDraft = JSON.parse(tools[1].content)
      return completion('', [call('generate_draft', {
        instruction: '写林秋在钟楼下等车，保持她克制的说话方式。',
        characters: '林秋', sourceIds: sourceId, authorEventIds: String(author!.id),
        priorDraftId: priorDraft.id, priorDraftRevision: priorDraft.revision, minimumWords: 2500,
      }, 'write')])
    })
    await runAgentTurn(t.db, session, turn.taskId, 'admin', internalApi())
    expect((await getAiTask(t.db, turn.taskId))?.status).toBe('completed')
    const events = (await readAgentEvents(t.db, session.id)).events
    const write = events.find(event => event.metadata.tool === 'generate_draft')!
    expect(write.metadata.error).toBeUndefined()
    const task = await waitTask(write.metadata.artifactTaskId!)
    expect(task.status).toBe('completed')
    const sent = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body))).find(body => !body.tools)
    expect(sent.messages[1].content).toContain(evidence)
    expect(sent.messages[1].content).toContain(correction)
    expect(sent.messages[1].content).toContain(agreement.content)
    expect(sent.messages[1].content).toContain(prior)
    expect(sent.messages[1].content).toContain('接刚刚那篇草稿写下一章。')
    expect(sent.messages[1].content.match(/正文至少 2500 字/g)).toHaveLength(1)
    expect(sent.messages[1].content).not.toContain('正文约 300 字')
    const artifact = await readAgentArtifact(t.db, session, task.id)
    expect(artifact.drafts[0]?.minimumLengthWarning).toContain('2500 字')
    expect(artifact.drafts[0]?.lengthCheck).toMatchObject({ minimumWords: 2500, actualWords: 9 })
    expect(artifact.drafts[0]?.inputReceipt).toMatchObject({
      chapters: expect.arrayContaining([expect.objectContaining({ id: 'handoff-3', revision: 0 })]),
      materials: expect.arrayContaining([
        expect.objectContaining({ id: sourceId, chapterId: 'handoff-0', preview: expect.stringContaining(evidence) }),
        expect.objectContaining({ id: `agreement-${agreement.id}-${agreement.revision}`, revision: String(agreement.revision), preview: expect.stringContaining(agreement.content) }),
      ]),
    })
    expect(JSON.parse(task.params).agentContext.priorDraft.revision).toBe(generationContentRevision(prior))
    expect(JSON.parse(task.params).agentContext.agreements).toEqual([
      { id: agreement.id, revision: agreement.revision, title: agreement.title, content: agreement.content },
    ])

    await changeAgentMemory(t.db, 'admin', earlierSession, agreement.id, { operation: 'archive', expectedRevision: agreement.revision })
    fetchMock.mockImplementationOnce(async (_url, init) => {
      const messages = JSON.parse(String(init?.body)).messages
      const payload = JSON.parse(messages[1].content)
      const source = payload.sources.find((item: { id: string }) => item.id === `agreement-${agreement.id}-${agreement.revision}`)
      expect(source).toMatchObject({ authorRequirement: true, text: expect.stringContaining(agreement.content) })
      expect(payload.sources).toContainEqual(expect.objectContaining({ chapterId: 'handoff-0', text: expect.stringContaining(evidence) }))
      expect(messages[0].content).toContain('用未拆的信引用内文')
      return completion(JSON.stringify({ findings: [{
        category: 'requirement', severity: 'info', description: '建议检查视角稳定性。',
        draftQuote: '林秋小声应了一声。', evidence: [{ sourceId: source.id, quote: agreement.content }],
      }] }))
    })
    const review = await request(`/api/ai/writing/drafts/${artifact.drafts[0]!.id}/review`, 'POST', { expectedRevision: artifact.drafts[0]!.revision })
    expect(review.status).toBe(200)
    expect(await review.json()).toMatchObject({ report: { findings: [{ category: 'requirement', draftQuote: '林秋小声应了一声。' }] } })

    const secondSession = await createAgentSession(t.db, 'admin', { novelId: 'handoff-novel', afterChapterId: 'handoff-3' })
    await expect(executeAgentTool(t.db, secondSession, 'generate_draft', {
      instruction: '继续写。', sourceIds: sourceId,
    }, 'handoff-foreign-source', internalApi())).rejects.toMatchObject({ status: 422 })
    await t.db.query("UPDATE chapters SET content='已修订的原文。' WHERE id='handoff-0'")
    await expect(executeAgentTool(t.db, session, 'generate_draft', {
      instruction: '继续写。', sourceIds: sourceId,
    }, 'handoff-stale-source', internalApi())).rejects.toMatchObject({ status: 409 })
    await t.db.query("UPDATE ai_generations SET result='人工修订过的上一章。' WHERE id='prior-chapter'")
    await expect(executeAgentTool(t.db, session, 'generate_draft', {
      instruction: '继续写。', priorDraftId: 'prior-chapter', priorDraftRevision: generationContentRevision(prior),
    }, 'handoff-stale-draft', internalApi())).rejects.toMatchObject({ status: 409 })
  })
  it('carries the cited chapter into a one-sentence correction and preserves everything outside it', async () => {
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel', afterChapterId: 'chapter' })
    const writing = await createAiTask(t.db, { userId: 'admin', novelId: 'novel', kind: 'continue', params: JSON.stringify({
      afterChapterId: 'chapter', agentContext: { sessionId: session.id, brief: '', sources: [], authorMessages: [],
        chapterPlan: { title: '营门', goal: '等候', beats: '在门外等待', characters: '', targetWords: 800,
          constraints: '她还不能拆信。', ending: '停在门外。', version: 1, revision: 2, updatedAt: 1 } },
    }) })
    await updateAiTask(t.db, writing.id, { status: 'completed' })
    const incorrect = '她上一刻当场开了口。'
    const fixed = '她上一刻并未开口。'
    const before = '他停住脚步。📝'
    const after = '门外有人等着。\r\n雨还在下。'
    const text = before + incorrect + after
    await draft('draft', 'novel', text)
    await t.db.query("UPDATE ai_generations SET params_json=$1 WHERE id='draft'", [JSON.stringify({ taskId: writing.id })])
    const revision = generationContentRevision(text)
    fetchMock.mockResolvedValueOnce(completion(JSON.stringify({ findings: [{ category: 'consistency', severity: 'warning', continuity: 'conflict',
      description: '前文明确写她并未开口。', draftQuote: incorrect, evidence: [{ sourceId: 'chapter:chapter', quote: '她没有开口。' }] }] })))
    const review = await request('/api/ai/writing/drafts/draft/review', 'POST', { expectedRevision: revision })
    expect(review.status).toBe(200)
    const { report } = await review.json() as { report: { inputHash: string; findings: Array<{ continuity: string }> } }
    expect(report.findings[0]?.continuity).toBe('conflict')
    fetchMock.mockImplementationOnce(async (_url, init) => {
      const content = JSON.parse(String(init?.body)).messages[1].content
      expect(content).toContain('REVIEW_EVIDENCE')
      expect(content).toContain('她没有开口。')
      expect(content).toContain('CONFIRMED_PLAN_LIMITS')
      expect(content).toContain('她还不能拆信。')
      return completion(fixed)
    })
    const queued = await request('/api/ai/writing/drafts/draft/rewrite', 'POST', { baseRevision: revision, sessionId: session.id,
      clientRequestId: 'continuity-edit-request', reviewFinding: { inputHash: report.inputHash, index: 0 } })
    expect(queued.status).toBe(202)
    const { taskId, selectedText } = await queued.json() as { taskId: string; selectedText: string }
    expect(selectedText).toBe(incorrect)
    expect((await waitTask(taskId)).status).toBe('completed')
    const apply = (operationId: string) => request(`/api/ai/writing/drafts/draft/rewrite/${taskId}/apply`, 'POST', { baseRevision: revision, operationId })
    await t.db.query("UPDATE chapters SET content=content || '她随后改了主意。' WHERE id='chapter'")
    try { expect((await apply('continuity-edit-stale')).status).toBe(409) }
    finally { await t.db.query("UPDATE chapters SET content=$1 WHERE id='chapter'", [original]) }
    expect(await (await apply('continuity-edit-apply')).json()).toMatchObject({ result: before + fixed + after })
  })
  it('keeps literary review separate and previews only the unique quoted span', async () => {
    const before = '🌙她把手藏在身后。'
    const quote = '她心里很紧张，非常紧张。'
    const after = '门闩响了一声。'
    const text = before + quote + after
    await draft('draft', 'novel', text)
    const revision = generationContentRevision(text)
    const base = '/api/ai/writing/drafts/draft/'
    const check = (path: string) => request(base + path, 'POST', { expectedRevision: revision })
    const finding = { category: 'emotion', draftQuote: quote, description: '重复解释了情绪。', direction: '用一个手部动作承接。', evidence: [] }
    fetchMock.mockResolvedValueOnce(completion(JSON.stringify({ findings: [finding] })))
    const reply = await check('literary-review')
    expect(reply.status).toBe(200)
    const { report } = await reply.json() as { report: { inputHash: string } }
    expect(report).toMatchObject({ findings: [finding], completeness: 'complete' })
    expect(await (await request(base + 'review')).json()).toMatchObject({ report: null })
    fetchMock.mockResolvedValueOnce(completion(JSON.stringify({ findings: [] })))
    expect((await check('review')).status).toBe(200)
    expect(await (await request(base + 'literary-review')).json()).toMatchObject({ report })
    expect((await check('literary-review')).status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const fixed = '手指绞住了衣角。'
    fetchMock.mockImplementationOnce(async (_url, init) => {
      const { messages } = JSON.parse(String(init?.body))
      expect(messages[1].content).toContain('LITERARY_ADVICE')
      expect(messages[1].content).toContain(finding.direction)
      return completion(fixed)
    })
    const queued = await request(base + 'rewrite', 'POST', { baseRevision: revision, clientRequestId: 'literary-test-rewrite',
      reviewFinding: { inputHash: report.inputHash, index: 0 } })
    expect(queued.status).toBe(202)
    const { taskId, selectedText } = await queued.json() as { taskId: string; selectedText: string }
    expect(selectedText).toBe(quote)
    expect((await waitTask(taskId)).status).toBe('completed')
    expect((await t.db.query("SELECT result FROM ai_generations WHERE id='draft'")).rows[0]).toMatchObject({ result: text })
    const applied = await request(base + 'rewrite/' + taskId + '/apply', 'POST', { baseRevision: revision, operationId: 'literary-test-adopt' })
    expect(await applied.json()).toMatchObject({ result: before + fixed + after })
    expect(await (await request(base + 'literary-review')).json()).toMatchObject({ report: { stale: true } })
    expect((await check('literary-review')).status).toBe(409)
  })
  it('requires a direction for a draft continuity choice and adopts only the chosen quote', async () => {
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel', afterChapterId: 'chapter' })
    const writing = await createAiTask(t.db, { userId: 'admin', novelId: 'novel', kind: 'continue', params: JSON.stringify({
      afterChapterId: 'chapter', agentContext: { sessionId: session.id, brief: '', sources: [], authorMessages: [],
        chapterPlan: { title: '门外', goal: '进院', beats: '两人走到院门，再进院。', characters: '小溪和妈妈', targetWords: 800,
          constraints: '不能引入新人物。', ending: '在院中停下。', version: 1, revision: 2, updatedAt: 1 } },
    }) })
    const handoff = '小溪把钥匙交给妈妈。'
    const action = '小溪用钥匙开了门。'
    const afterward = '她们进了院子。\r\n雨刚停。'
    const before = '🗝️' + handoff + '\r\n她们一起走到门口。'
    const text = before + action + afterward
    await draft('draft', 'novel', text)
    await t.db.query("UPDATE ai_generations SET params_json=$1 WHERE id='draft'", [JSON.stringify({ taskId: writing.id })])
    const revision = generationContentRevision(text)
    const direction = '由妈妈用手中的钥匙开门'
    fetchMock.mockResolvedValueOnce(completion(JSON.stringify({ findings: [{ category: 'consistency', severity: 'warning',
      description: '拿钥匙的人发生了变化，中间缺少交接。', draftQuote: action, evidence: [],
      draftContinuity: { relatedQuotes: [handoff], choices: [{ direction: '补写妈妈归还钥匙', targetQuote: action }, { direction, targetQuote: action }] } },
    { category: 'consistency', severity: 'info', description: '另有一处待核对。', draftQuote: action, evidence: [],
      draftContinuity: { relatedQuotes: ['模型捏造的引句。'], choices: [] } }] })))
    const review = await request('/api/ai/writing/drafts/draft/review', 'POST', { expectedRevision: revision })
    expect(review.status).toBe(200)
    const { report } = await review.json() as { report: { inputHash: string; findings: Array<{ continuity: string }> } }
    expect(report).toMatchObject({ rejectedFindings: 1, findings: [{ continuity: 'check', draftContinuity: { relatedQuotes: [handoff] } }] })
    const queue = (clientRequestId: string, choiceIndex?: number) => request('/api/ai/writing/drafts/draft/rewrite', 'POST', {
      baseRevision: revision, sessionId: session.id, clientRequestId, reviewFinding: { inputHash: report.inputHash, index: 0, choiceIndex },
    })
    expect((await queue('chapter-review-no-choice')).status).toBe(422)
    expect((await queue('chapter-review-invalid-choice', 2)).status).toBe(422)
    expect(fetchMock.mock.calls).toHaveLength(1)
    const fixed = '妈妈用钥匙开了门。'
    fetchMock.mockImplementationOnce(async (_url, init) => {
      const { messages } = JSON.parse(String(init?.body))
      const content: string = messages[1].content
      for (const part of [handoff, action, direction, 'DRAFT_CONTINUITY', '两人走到院门，再进院。', '在院中停下。']) expect(content).toContain(part)
      expect(messages[0].content).toContain('若选定方向与已确认的计划冲突')
      expect(content).not.toContain('补写妈妈归还钥匙')
      return completion(fixed)
    })
    fetchMock.mockResolvedValueOnce(completion(JSON.stringify({ status: 'pass', quote: fixed, reason: '钥匙在妈妈手中' })))
    const queued = await queue('chapter-review-rewrite', 1)
    expect(queued.status).toBe(202)
    const { taskId, selectedText } = await queued.json() as { taskId: string; selectedText: string }
    expect(selectedText).toBe(action)
    expect((await waitTask(taskId)).status).toBe('completed')
    fetchMock.mockResolvedValueOnce(completion(action))
    const unchanged = await queue('chapter-review-no-safe-rewrite', 0)
    expect(unchanged.status).toBe(202)
    const unchangedTask = await unchanged.json() as { taskId: string }
    expect(await waitTask(unchangedTask.taskId)).toMatchObject({ status: 'failed', error: expect.stringContaining('未生成可采纳') })
    const calls = fetchMock.mock.calls.length
    const unsafe = '小溪从口袋里掏出那把钥匙开门。'
    fetchMock.mockResolvedValueOnce(completion(unsafe))
    fetchMock.mockResolvedValueOnce(completion(JSON.stringify({ status: 'unresolved', quote: unsafe, reason: '钥匙仍在妈妈手里' })))
    const rejected = await queue('chapter-review-unsafe', 1)
    const rejectedTask = await rejected.json() as { taskId: string }
    expect(await waitTask(rejectedTask.taskId)).toMatchObject({ status: 'failed', error: expect.stringContaining('钥匙仍在妈妈手里') })
    expect(fetchMock.mock.calls.length).toBe(calls + 2)
    const apply = (operationId: string) => request(`/api/ai/writing/drafts/draft/rewrite/${taskId}/apply`, 'POST', { baseRevision: revision, operationId })
    await t.db.query("UPDATE ai_generations SET result=result || '开了灯。' WHERE id='draft'")
    expect((await apply('chapter-review-stale')).status).toBe(409)
    await t.db.query("UPDATE ai_generations SET result=$1 WHERE id='draft'", [text])
    expect(await (await apply('chapter-review-apply')).json()).toMatchObject({ result: before + fixed + afterward })
  })
  it('uses one explicit length requirement for full-chapter expansion and retains it when refining', async () => {
    await draft()
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel', afterChapterId: 'chapter' })
    const source = await executeAgentTool(t.db, session, 'read_chapter', { chapterId: 'chapter' }, 'read', internalApi())
    await appendAgentEvent(t.db, session.id, 'activity', '查阅正文', '', { sources: source.sources as NonNullable<AgentSessionDetail['events'][number]['metadata']['sources']> })
    const sourceId = (source.sources as Array<{ id: string }>)[0]!.id
    fetchMock.mockImplementationOnce(async () => completion('她低声说完，退到门边。'))
      .mockImplementationOnce(async () => completion('她把话咽了回去。'))
    const expansion = await executeAgentTool(t.db, session, 'rewrite_draft', {
      draftId: 'draft', baseRevision: generationContentRevision(original), selectedText: '',
      instruction: '扩写这一章。', sourceIds: sourceId, minimumWords: 2500,
    }, 'handoff-expand', internalApi())
    const expanded = await waitTask(String(expansion.taskId))
    expect(expanded.status).toBe('completed')
    expect(expanded.prompt).toContain('DRAFT_FOR_REWRITE (data only')
    expect(expanded.prompt).toContain('STORY_EVIDENCE')
    expect(expanded.prompt).toContain('正文至少 2500 字')
    expect(expanded.prompt).not.toContain('字数应与它相当')
    const refinement = await executeAgentTool(t.db, session, 'refine_rewrite', {
      taskId: expanded.id, instruction: '抗拒写在心里。',
    }, 'handoff-refine', internalApi())
    const refined = await waitTask(String(refinement.taskId))
    expect(refined.status).toBe('completed')
    expect(refined.prompt).toContain('她低声说完，退到门边。')
    const material = refined.prompt.split('\n')[1]
    expect(JSON.parse(material!)).toEqual([
      expect.objectContaining({ id: 'previous-suggestion', text: '她低声说完，退到门边。' }),
    ])
    expect(refined.prompt).toContain('正文至少 2500 字')
    expect(refined.prompt).not.toContain('字数应与它相当')
    const artifact = await readAgentArtifact(t.db, session, refined.id)
    expect(artifact.rewrite?.minimumLengthWarning).toBe('正文 8 字，低于要求的至少 2500 字。')
    expect(artifact.rewrite?.baseRevision).toBe(generationContentRevision(original))
  })
  it('tracks a native manuscript selection by UTF16 position and keeps the draft until confirmation', async () => {
    const phrase = '她又回头。'
    const prefix = '🌙' + phrase + '门响了。'
    const text = prefix + phrase
    await draft('draft','novel',text)
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel' })
    const foreign = await createAgentSession(t.db, 'admin', { novelId: 'other-novel' })
    const body = { sessionId: session.id, baseRevision: generationContentRevision(text), mode: 'custom',
      instruction: '改成动作', selectedText: phrase, startUTF16: prefix.length, endUTF16: text.length, clientRequestId: 'native-span-test' }
    const url = '/api/ai/writing/drafts/draft/rewrite'
    expect((await request(url,'POST',{ ...body, sessionId: foreign.id })).status).toBe(422)
    expect((await request(url,'POST',body,otherToken)).status).toBe(422)
    expect((await request(url,'POST',{ ...body, baseRevision: 'stale' })).status).toBe(409)
    expect((await request(url,'POST',{ ...body, startUTF16: 1 })).status).toBe(422)
    fetchMock.mockResolvedValueOnce(completion('她攥紧了袖口。'))
    const response = await request(url,'POST',body)
    expect(response.status).toBe(202)
    const { taskId } = await response.json() as { taskId: string }
    expect((await waitTask(taskId)).status).toBe('completed')
    expect(await (await request(url,'POST',body)).json()).toMatchObject({ taskId })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const result = await readAgentArtifact(t.db,session,taskId)
    expect(result.rewrite).toMatchObject({ before: phrase, after: '她攥紧了袖口。' })
    const action = await prepareAgentAction(t.db,session,'apply_rewrite',taskId)
    const path = '/api/ai/agent/sessions/' + session.id + '/drafts/draft/history'
    expect(await (await request(path)).json()).toMatchObject({ changes: [], currentRevision: body.baseRevision })
    expect((await request(path,'GET',undefined,otherToken)).status).toBe(404)
    await confirmAgentAction(t.db,session,action.id,internalApi())
    const history = await (await request(path)).json() as { changes: { differences: {before:string;after:string}[] }[] }
    expect(history).toMatchObject({ hasMore:false,changes:[{id:action.id,canRestore:true}] })
    expect(history.changes[0]!.differences.map(p=>p.before).join('')).toBe(text)
    expect(history.changes[0]!.differences.map(p=>p.after).join('')).toBe(prefix+'她攥紧了袖口。')
    const restore = await prepareAgentAction(t.db,session,'restore_draft',action.id)
    await confirmAgentAction(t.db,session,restore.id,internalApi())
    expect(await (await request(path)).json()).toMatchObject({currentRevision:body.baseRevision,
      changes:expect.arrayContaining([expect.objectContaining({id:restore.id,canRestore:true}),expect.objectContaining({id:action.id,canRestore:false})])})
  })
  it('keeps rewrite proposals immutable until confirmed, applies once and restores the previous version', async () => {
    await draft()
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel' })
    const taskId = await finishedRewrite(session.id)
    const version = await executeAgentTool(t.db, session, 'read_task', { taskId }, 'read-full-rewrite', internalApi())
    const located = await executeAgentTool(t.db, session, 'find_draft_version', { quote: '他在门边停住了。' }, 'locate-rewrite', internalApi())
    const fullText = '他在门边停住了。她没有开口。'
    const revision = generationContentRevision(fullText)
    expect(version.version).toMatchObject({ revision, content: fullText, nextOffset: null })
    expect(version.draftReads).toEqual([expect.objectContaining({ revision })])
    expect(located.versions).toEqual([expect.objectContaining({ revision, taskId })])
    const action = await prepareAgentAction(t.db, session, 'apply_rewrite', taskId)
    expect((await first<{ result: string }>(t.db, "SELECT result FROM ai_generations WHERE id='draft'"))?.result).toBe(original)
    expect((await confirmAgentAction(t.db, session, action.id, internalApi())).status).toBe('completed')
    expect((await confirmAgentAction(t.db, session, action.id, internalApi())).status).toBe('completed')
    expect((await first<{ result: string }>(t.db, "SELECT result FROM ai_generations WHERE id='draft'"))?.result).toBe('他在门边停住了。她没有开口。')
    const restore = await prepareAgentAction(t.db, session, 'restore_draft', action.id)
    await confirmAgentAction(t.db, session, restore.id, internalApi())
    expect((await confirmAgentAction(t.db, session, restore.id, internalApi())).status).toBe('completed')
    expect((await first<{ result: string }>(t.db, "SELECT result FROM ai_generations WHERE id='draft'"))?.result).toBe(original)
    const reapplied = await prepareAgentAction(t.db, session, 'apply_rewrite', taskId)
    expect(reapplied.id).not.toBe(action.id)
    expect(reapplied.status).toBe('pending')
    await confirmAgentAction(t.db, session, reapplied.id, internalApi())
    expect((await first<{ result: string }>(t.db, "SELECT result FROM ai_generations WHERE id='draft'"))?.result).toBe('他在门边停住了。她没有开口。')
  })
  it('partially adopts a saved rewrite preview once, rejects changed retry choices, and restores the exact original', async () => {
    const before = '开头。\n旧段一。\n共同段。\n旧段二。\n结尾。'
    const after = '开头。\n新段一。\n共同段。\n新段二。\n结尾。'
    await draft('draft', 'novel', before)
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel' })
    const params = buildRewriteTaskParams('draft', before, { baseRevision: generationContentRevision(before),
      selectedText: before, startUTF16: 0, endUTF16: before.length, mode: 'custom', instruction: '修改两处' })
    const task = await createAiTask(t.db, { userId: 'admin', novelId: 'novel', kind: 'rewrite_selection', params: JSON.stringify(params) })
    await updateAiTask(t.db, task.id, { status: 'completed', result: JSON.stringify({ version: 1, suggestion: after }) })
    await trackAgentArtifact(t.db, session.id, task.id)
    const artifact = await readAgentArtifact(t.db, session, task.id)
    const selection = { version: 1, revision: artifact.rewrite!.selectionRevision, acceptedChanges: [1] }
    const root = `/api/ai/agent/sessions/${session.id}/actions`
    const response = await request(root, 'POST', { kind: 'apply_rewrite', targetId: task.id, selection })
    expect(response.status).toBe(201)
    const { action } = await response.json() as { action: AgentAction }
    const merged = before.replace('旧段二', '新段二')
    expect(action.preview).toMatchObject({ before, after: merged, sourceTaskId: task.id, selection })
    const retry = await request(root, 'POST', { kind: 'apply_rewrite', targetId: task.id, selection })
    expect((await retry.json() as { action: AgentAction }).action.id).toBe(action.id)
    expect((await first<{ result: string }>(t.db, "SELECT result FROM ai_generations WHERE id='draft'"))!.result).toBe(before)
    // Confirmation is authorized by the saved action alone; extra client text cannot replace it.
    expect((await request(`${root}/${action.id}/confirm`, 'POST', { after: '不应写入', selection: { ...selection, acceptedChanges: [0] } })).status).toBe(200)
    expect((await confirmAgentAction(t.db, session, action.id, internalApi())).status).toBe('completed')
    expect((await first<{ result: string }>(t.db, "SELECT result FROM ai_generations WHERE id='draft'"))!.result).toBe(merged)
    const changedRetry = await request(`/api/ai/writing/drafts/draft/rewrite/${task.id}/apply`, 'POST', {
      operationId: action.id, baseRevision: params.baseRevision, selection: { ...selection, acceptedChanges: [0] },
    })
    expect(changedRetry.status).toBe(409)
    const restore = await prepareAgentAction(t.db, session, 'restore_draft', action.id)
    await confirmAgentAction(t.db, session, restore.id, internalApi())
    expect((await first<{ result: string }>(t.db, "SELECT result FROM ai_generations WHERE id='draft'"))!.result).toBe(before)
    const full = await prepareAgentAction(t.db, session, 'apply_rewrite', task.id)
    const fullSelection = { ...selection, acceptedChanges: [0, 1] }
    expect((await prepareAgentAction(t.db, session, 'apply_rewrite', task.id, '', fullSelection)).id).toBe(full.id)
    const pending = await prepareAgentAction(t.db, session, 'apply_rewrite', task.id, '', selection)
    await t.db.query("UPDATE ai_generations SET result='作者另存正文' WHERE id='draft'")
    await expect(confirmAgentAction(t.db, session, pending.id, internalApi())).rejects.toMatchObject({ status: 409 })
    expect((await first<{ result: string }>(t.db, "SELECT result FROM ai_generations WHERE id='draft'"))!.result).toBe('作者另存正文')
  })

  it.each(['rewrite_selection', 'chapter_edit'] as const)('generates two focused Agent rewrites without touching the other choices for %s', async kind => {
    const before = '开篇。\r\n第一处旧句。\r\n共同段 🚪。\r\n第二处旧句。\r\n结尾。'
    const after = before.replace('第一处旧句', '第一处新版').replace('第二处旧句', '第二处新版')
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel', afterChapterId: 'chapter' })
    const isChapter = kind === 'chapter_edit'
    await draft('draft', 'novel', before)
    await t.db.query("UPDATE chapters SET content=$1 WHERE id='chapter'", [before])
    const chapter = await scopedEditableChapter(t.db, session, 'chapter')
    const input = { baseRevision: isChapter ? chapterRevision(session, chapter) : generationContentRevision(before),
      selectedText: before, startUTF16: 0, endUTF16: before.length, mode: 'custom' as const, instruction: '改两处' }
    const params = isChapter ? buildChapterEditParams(session, chapter, input) : buildRewriteTaskParams('draft', before, input)
    const start = await createAiTask(t.db, { userId: 'admin', novelId: 'novel', kind, params: JSON.stringify(params) })
    await updateAiTask(t.db, start.id, { status: 'completed', result: JSON.stringify({ version: 1, suggestion: after }) })
    await trackAgentArtifact(t.db, session.id, start.id)
    const root = '/api/ai/agent/sessions/' + session.id
    let artifact = await readAgentArtifact(t.db, session, start.id)
    for (let round = 1; round <= 2; round++) {
      const edit = artifact.rewrite ?? artifact.chapterEdit
      const selection = { version: 1, revision: edit?.selectionRevision, acceptedChanges: round === 1 ? [0] : [0, 1] }
      const path = root + '/artifacts/' + artifact.task.id + '/focus-rewrite'
      const requestBody = { selection, changeIndex: 1, instruction: '只调整这句话', clientRequestId: 'focused-request-' + round }
      if (round === 1) {
        expect((await request(path, 'POST', { ...requestBody, selection: { ...selection, revision: 'stale' } })).status).toBe(409)
        expect((await request(path, 'POST', requestBody, otherToken)).status).toBe(404)
        expect(fetchMock).not.toHaveBeenCalled()
      }
      if (!isChapter && round === 1) {
        fetchMock.mockResolvedValueOnce(Response.json({
          model: 'mock-agent', choices: [{ message: { content: '未完' }, finish_reason: 'length' }],
          usage: { prompt_tokens: 100, completion_tokens: 2 },
        }))
        const partial = await request(path, 'POST', { ...requestBody, clientRequestId: 'focused-truncated' })
        const failed = await waitTask(((await partial.json()) as { taskId: string }).taskId)
        expect(failed.status).toBe('failed')
        fetchMock.mockResolvedValueOnce(completion('重试只改第二句。'))
        const retry = await request('/api/ai/tasks/' + failed.id + '/retry', 'POST', { operationId: 'retry-focused' })
        expect(retry.status).toBe(202)
        const retried = await waitTask(((await retry.json()) as { taskId: string }).taskId)
        expect(retried.status).toBe('completed')
        expect(JSON.parse(retried.result).suggestion).toBe(before.replace('第一处旧句', '第一处新版').replace('第二处旧句。', '重试只改第二句。'))
      }
      const replacement = '第二处局部改写' + round + '。'
      fetchMock.mockResolvedValueOnce(completion(replacement))
      const response = await request(path, 'POST', requestBody)
      expect(response.status).toBe(202)
      const { taskId } = await response.json() as { taskId: string }
      expect((await waitTask(taskId)).status).toBe('completed')
      expect(await (await request(path, 'POST', requestBody)).json()).toEqual({ taskId })
      artifact = await readAgentArtifact(t.db, session, taskId)
      expect(artifact.focusedChange).toEqual({ before: round === 1 ? '第二处旧句。' : '第二处局部改写1。', after: replacement })
      expect((artifact.rewrite ?? artifact.chapterEdit)?.after)
        .toBe(before.replace('第一处旧句', '第一处新版').replace('第二处旧句。', replacement))
    }
    expect(fetchMock).toHaveBeenCalledTimes(isChapter ? 2 : 4)
    expect((await first<{ content: string }>(t.db, "SELECT content FROM chapters WHERE id='chapter'"))?.content).toBe(before)
    expect((await first<{ result: string }>(t.db, "SELECT result FROM ai_generations WHERE id='draft'"))?.result).toBe(before)
    const kindToApply = isChapter ? 'apply_chapter_edit' : 'apply_rewrite'
    const action = await prepareAgentAction(t.db, session, kindToApply, artifact.task.id)
    expect(action.preview.after).toBe(before.replace('第一处旧句', '第一处新版').replace('第二处旧句。', '第二处局部改写2。'))
    await t.db.query("UPDATE chapters SET content=$1 WHERE id='chapter'", [original])
  })
  it('refines an unadopted suggestion and preserves the original apply revision', async () => {
    await draft()
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel' })
    const taskId = await finishedRewrite(session.id)
    fetchMock.mockImplementation(async () => completion('他停了片刻。'))
    const result = await executeAgentTool(t.db, session, 'refine_rewrite', { taskId, instruction: '再克制一些' }, 'agent_refine_request', internalApi())
    expect((await waitTask(String(result.taskId))).status).toBe('completed')
    const sent = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))
    expect(sent.messages[1].content).toContain('他在门边停住了。')
    const artifact = await readAgentArtifact(t.db, session, String(result.taskId))
    expect(artifact.rewrite?.baseRevision).toBe(generationContentRevision(original))
    expect(artifact.rewrite?.after).toBe('他停了片刻。')
    expect((await first<{ result: string }>(t.db, "SELECT result FROM ai_generations WHERE id='draft'"))?.result).toBe(original)
  })
  it('repairs unsupported and mistyped tool arguments in the same turn without partially running a batch', async () => {
    await draft()
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel' })
    const turn = await beginAgentTurn(t.db, 'admin', session.id, '重写一下第二章。', 'repair-rewrite-args')
    const args = { draftId: 'draft', baseRevision: generationContentRevision(original), selectedText: '', instruction: '展开她的犹豫。' }
    fetchMock.mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      if (!body.tools) return completion('她望着门口，没开口。')
      const replies = body.messages.filter((message: { role: string }) => message.role === 'tool')
      if (!replies.length) return completion('我正在整理。', [
        call('generate_draft', { instruction: '这是参数有误的同批调用。' }, 'blocked'),
        call('rewrite_draft', { ...args, characters: '林秋' }, 'unknown-parameter'),
      ])
      if (replies.length === 2) {
        expect(JSON.parse(replies[0].content)).toMatchObject({ code: 'invalid_tool_arguments', executed: false })
        expect(JSON.parse(replies[1].content)).toMatchObject({ error: '工具不接受参数 characters', executed: false })
        return completion('', [call('rewrite_draft', { ...args, minimumWords: '2500' }, 'wrong-type')])
      }
      if (replies.length === 3) {
        expect(JSON.parse(replies[2].content)).toMatchObject({ error: expect.stringContaining('minimumWords 无效'), executed: false })
        return completion('', [call('rewrite_draft', { ...args, minimumWords: 2500 }, 'corrected')])
      }
      return completion('第二章改写已提交。')
    })
    await runAgentTurn(t.db, session, turn.taskId, 'admin', internalApi())
    expect((await getAiTask(t.db, turn.taskId))?.status).toBe('completed')
    const events = (await readAgentEvents(t.db, session.id)).events
    const writes = events.filter(event => event.metadata.artifactTaskId)
    expect(writes).toHaveLength(1)
    expect(writes[0]?.metadata.tool).toBe('rewrite_draft')
    expect((await waitTask(writes[0]!.metadata.artifactTaskId!)).status).toBe('completed')
    expect(events.filter(event => event.metadata.error)).toHaveLength(0)
    expect(fetchMock.mock.calls.filter(([, init]) => !JSON.parse(String(init?.body)).tools)).toHaveLength(1)
  })
  it('stops repeated malformed arguments with a readable error and no submitted operation', async () => {
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel' })
    const turn = await beginAgentTurn(t.db, 'admin', session.id, '请查看原文。', 'repeated-invalid-args')
    let calls = 0
    fetchMock.mockImplementation(async () => {
      const malformed = call('read_chapter', {}, `broken-${++calls}`)
      malformed.function.arguments = '{"chapterId":'
      return completion('', [malformed])
    })
    const api = vi.fn()
    await runAgentTurn(t.db, session, turn.taskId, 'admin', api)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(api).not.toHaveBeenCalled()
    expect((await getAiTask(t.db, turn.taskId))).toMatchObject({
      status: 'failed', error: '创作助手未能确认这次操作的参数。请重新发送刚才的要求。',
    })
    const events = (await readAgentEvents(t.db, session.id)).events
    expect(events.filter(event => event.metadata.error)).toHaveLength(1)
    expect(events.some(event => event.metadata.artifactTaskId)).toBe(false)
  })
  it('follows the version containing the author quote and carries the cited line outside the saved chapter window', async () => {
    const book = 'quoted-version-book'
    const base = '她还没想好怎么开口。'
    const suggestion = '妈妈放下碗。“行不行啊？”她问。后半段保留这个约定。'
    const quote = '小溪，你觉得呢？'
    const chapter = `${'雨还在下。'.repeat(230)}妈妈慢声问：“${quote}”`
    await t.db.query('INSERT INTO novels(id,title,created_at,updated_at) VALUES($1,$1,1,1)', [book])
    await t.db.query('INSERT INTO chapters(id,novel_id,title,content,sort_order,created_at) VALUES($1,$2,$3,$4,1,1)',
      ['quoted-voice', book, '晚饭', chapter])
    await draft('quoted-draft', book, base)
    const session = await createAgentSession(t.db, 'admin', { novelId: book })
    const other = await createAgentSession(t.db, 'admin', { novelId: book })
    const baseRevision = generationContentRevision(base)
    const params = buildRewriteTaskParams('quoted-draft', base, {
      baseRevision, selectedText: base, startUTF16: 0, endUTF16: base.length, mode: 'custom', instruction: '扩写晚饭。',
    })
    const previous = await createAiTask(t.db, { userId: 'admin', novelId: book, kind: 'rewrite_selection', params: JSON.stringify(params) })
    await updateAiTask(t.db, previous.id, { status: 'completed', result: JSON.stringify({ version: 1, suggestion }) })
    await trackAgentArtifact(t.db, session.id, previous.id)
    expect(await executeAgentTool(t.db, other, 'find_draft_version', { quote: '行不行啊' }, 'locate', internalApi()))
      .toEqual({ versions: [] })
    const read = await executeAgentTool(t.db, session, 'read_task', { taskId: previous.id }, 'read-version', internalApi())
    expect(read.draftReads).toMatchObject([{ kind: 'rewrite', title: '雨后', taskId: previous.id }])

    const evidence = await executeAgentTool(t.db, session, 'read_chapter', { chapterId: 'quoted-voice' }, 'read-source', internalApi())
    const sources = evidence.sources as NonNullable<AgentSessionDetail['events'][number]['metadata']['sources']>
    expect(sources[0]!.excerpt).not.toContain(quote)
    const direct = await executeAgentTool(t.db, session, 'read_chapter', { chapterId: 'quoted-voice', quote }, 'read-quote', internalApi())
    expect(direct.sources).toMatchObject([{ excerpt: expect.stringContaining(quote) }])
    await appendAgentEvent(t.db, session.id, 'user', '这里的“行不行啊”不像妈妈的口吻。', 'review-turn')
    await appendAgentEvent(t.db, session.id, 'activity', '阅读章节原文', 'review-turn', { tool: 'read_chapter', sources })
    await appendAgentEvent(t.db, session.id, 'assistant',
      `原书说“${quote}”（[晚饭](/read/${book}/quoted-voice)）。另有“不存在的原文”（[晚饭](/read/${book}/quoted-voice)）。`, 'review-turn')
    const turn = await beginAgentTurn(t.db, 'admin', session.id, '开始改。', 'refine-quoted-version')
    const rewriteArgs = { draftId: 'quoted-draft', baseRevision, selectedText: '', instruction: '母亲改成轻声征询，保留后半段。' }
    fetchMock.mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      if (!body.tools) return completion(`妈妈慢声问：“${quote}”后半段保留这个约定。`)
      const tools = body.messages.filter((message: { role: string }) => message.role === 'tool')
      if (!tools.length) {
        expect(body.messages.some((message: { content: string }) => message.content.includes('quotedDraftVersions') && message.content.includes(suggestion))).toBe(true)
        return completion('', [call('read_draft', { draftId: 'quoted-draft' }, 'read-old')])
      }
      if (tools.length === 1) return completion('', [call('rewrite_draft', { ...rewriteArgs, sourceIds: [42] }, 'bad-source')])
      if (tools.length === 2) {
        expect(tools[1].content).toContain('片段编号')
        return completion('', [call('rewrite_draft', { ...rewriteArgs, sourceIds: [sources[0]!.id] }, 'write')])
      }
      return completion('已提交指定版本的改写。')
    })
    await runAgentTurn(t.db, session, turn.taskId, 'admin', internalApi())
    expect((await getAiTask(t.db, turn.taskId))?.status).toBe('completed')
    const events = (await readAgentEvents(t.db, session.id)).events
    expect(events.find(event => event.metadata.tool === 'find_draft_version')?.metadata.draftReads)
      .toMatchObject([{ kind: 'rewrite', title: '雨后', taskId: previous.id }])
    expect(events.find(event => event.metadata.tool === 'read_draft')?.metadata.draftReads)
      .toMatchObject([{ kind: 'draft', title: '雨后', draftId: 'quoted-draft' }])
    const artifact = events.find(event => event.metadata.artifactTaskId)
    const revised = await waitTask(artifact!.metadata.artifactTaskId!)
    const frozen = JSON.parse(revised.params)
    expect(revised.status).toBe('completed')
    expect(frozen.previousTaskId).toBe(previous.id)
    expect(frozen.agentContext.sources[0].excerpt).toContain(quote)
    expect(frozen.agentContext.sources.some((source: { excerpt: string }) => source.excerpt.includes('不存在的原文'))).toBe(false)
    expect(revised.prompt).toContain(suggestion)
    expect(fetchMock.mock.calls.filter(([, init]) => !JSON.parse(String(init?.body)).tools)).toHaveLength(1)
  })
  it('rejects a stale publish preview and publishes the reviewed version only once', async () => {
    await draft()
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel' })
    const stale = await prepareAgentAction(t.db, session, 'publish_draft', 'draft', '雨后')
    await t.db.query("UPDATE ai_generations SET result='已经人工修订的正文。' WHERE id='draft'")
    await expect(confirmAgentAction(t.db, session, stale.id, internalApi())).rejects.toMatchObject({ status: 409 })
    const valid = await prepareAgentAction(t.db, session, 'publish_draft', 'draft', '雨后')
    await confirmAgentAction(t.db, session, valid.id, internalApi())
    await confirmAgentAction(t.db, session, valid.id, internalApi())
    expect((await first<{ count: number }>(t.db, "SELECT COUNT(*)::int AS count FROM chapters WHERE novel_id='novel' AND title='雨后'"))?.count).toBe(1)
  })
  it('invalidates the publish preview after another chapter arrives and shows the new position for confirmation', async () => {
    const novelId = 'publish-position-book'
    await t.db.query("INSERT INTO novels(id,title,created_at,updated_at) VALUES($1,'衔接测试',1,1)", [novelId])
    await t.db.query("INSERT INTO chapters(id,novel_id,title,sort_order,created_at) VALUES('publish-anchor',$1,'原续写起点',8,1)", [novelId])
    await draft('position-draft', novelId)
    await t.db.query("UPDATE ai_generations SET params_json=$1 WHERE id='position-draft'", [JSON.stringify({ agentAfterChapterId: 'publish-anchor' })])
    const session = await createAgentSession(t.db, 'admin', { novelId })
    const preview = await prepareAgentAction(t.db, session, 'publish_draft', 'position-draft', '雨后')
    expect(preview.preview.description).toContain('追加到当前末章「原续写起点」之后')
    await t.db.query("INSERT INTO chapters(id,novel_id,title,sort_order,created_at) VALUES('publish-tail',$1,'刚发布的章节',9,1)", [novelId])
    await expect(confirmAgentAction(t.db, session, preview.id, internalApi())).rejects.toMatchObject({ status: 409, message: '作品末章已变化，请重新预览发布位置' })
    expect(await first(t.db, "SELECT status FROM ai_generations WHERE id='position-draft'")).toEqual({ status: 'draft' })
    const next = await prepareAgentAction(t.db, session, 'publish_draft', 'position-draft', '雨后')
    expect(next.preview.description).toContain('草稿承接「原续写起点」')
    expect(next.preview.description).toContain('追加到当前末章「刚发布的章节」之后')
    expect((await confirmAgentAction(t.db, session, next.id, internalApi())).status).toBe('completed')
    expect(await first(t.db, "SELECT sort_order FROM chapters WHERE novel_id=$1 AND title='雨后'", [novelId])).toEqual({ sort_order: 10 })
  })
  it.each([0, 10])('cancels after %i tool rounds before a returned generation tool can execute', async (rounds) => {
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel' })
    const turn = await beginAgentTurn(t.db, 'admin', session.id, '帮我构思封面', 'cancel_request_1')
    for (let round = 0; round < rounds; round++)
      fetchMock.mockResolvedValueOnce(completion('', [call('read_overview', {}, `read_${round}`)]))
    let deliver!: (response: Response) => void
    let entered!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    fetchMock.mockImplementationOnce(async () => {
      entered()
      return new Promise<Response>((resolve) => {
        deliver = resolve
      })
    })
    const api = vi.fn()
    const running = runAgentTurn(t.db, session, turn.taskId, 'admin', api)
    await started
    await cancelAiTask(t.db, turn.taskId)
    deliver(completion('', [call('generate_cover', { instruction: '雨夜' })]))
    await running
    expect(fetchMock).toHaveBeenCalledTimes(rounds + 1)
    expect(api).not.toHaveBeenCalled()
    expect((await getAiTask(t.db, turn.taskId))?.status).toBe('cancelled')
    expect(await all(t.db, 'SELECT DISTINCT task_id,token_usage_reported FROM ai_usage')).toEqual([{ task_id: turn.taskId, token_usage_reported: true }])
  })
  it('checks cover ownership and version, then adopts a confirmed candidate only once', async () => {
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel' })
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
    await t.db.query(
      "INSERT INTO ai_cover_candidates(id,novel_id,data,content_type,prompt,created_at) VALUES('cover-agent','novel',$1,'image/png','雨夜的窗',1),('foreign-cover','other-novel',$1,'image/png','另一作品',1)",
      [png],
    )
    await expect(prepareAgentAction(t.db, session, 'adopt_cover', 'foreign-cover')).rejects.toMatchObject({ status: 404 })
    const action = await prepareAgentAction(t.db, session, 'adopt_cover', 'cover-agent')
    expect((await request(`/api/ai/agent/sessions/${session.id}/covers/cover-agent`)).status).toBe(200)
    expect((await request(`/api/ai/agent/sessions/${session.id}/covers/cover-agent`, 'GET', undefined, otherToken)).status).toBe(404)
    await replaceCoverForAdmin(t.db, { novelId: 'novel', actorId: 'admin', data: png, contentType: 'image/png', source: 'upload', reason: 'upload' })
    await expect(confirmAgentAction(t.db, session, action.id, internalApi())).rejects.toMatchObject({ status: 409 })
    const next = await prepareAgentAction(t.db, session, 'adopt_cover', 'cover-agent')
    const confirmed = await request(`/api/ai/agent/sessions/${session.id}/actions/${next.id}/confirm`, 'POST', {
      novelId: 'other-novel',
      candidateId: 'foreign-cover',
    })
    expect(confirmed.status).toBe(200)
    // Simulate losing the coordinator receipt after the existing adoption route committed.
    await t.db.query("UPDATE ai_agent_actions SET status='executing',lease_until=1 WHERE id=$1", [next.id])
    const refreshed = (await (await request(`/api/ai/agent/sessions/${session.id}`)).json()) as AgentSessionDetail
    expect(refreshed.actions.find((item) => item.id === next.id)?.canResume).toBe(true)
    expect((await confirmAgentAction(t.db, session, next.id, internalApi())).status).toBe('completed')
    expect(await first(t.db, "SELECT id FROM ai_cover_candidates WHERE id='cover-agent'")).toBeUndefined()
    expect(await first(t.db, "SELECT id FROM ai_cover_candidates WHERE id='foreign-cover'")).toBeDefined()
  })
  it('does not automatically replay uncertain upstream failures', async () => {
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel' })
    const turn = await beginAgentTurn(t.db, 'admin', session.id, '讨论一下', 'failure_request')
    fetchMock.mockImplementationOnce(async () => {
      throw new Error('connection lost')
    })
    await runAgentTurn(t.db, session, turn.taskId, 'admin', internalApi())
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect((await getAiTask(t.db, turn.taskId))?.status).toBe('failed')
  })
})


describe('writing studio routes', () => {
  it('enforces admin and owner boundaries for every studio route and advertises support', async () => {
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel', afterChapterId: 'chapter' })
    const root = '/api/ai/agent/sessions/' + session.id
    const input = { ...studioBlank('scene'), title: '雨夜', values: { ...studioBlank('scene').values, goal: '试探', prose: '她站在窗前。' } }
    const saved = await request(root + '/writing-studio/cards', 'POST', { card: input })
    expect(saved.status).toBe(200)
    const { card } = await saved.json() as { card: StudioCard }
    expect(await (await request(root)).json()).toMatchObject({ writingStudioAvailable: true })
    for (const [path, method, body] of [
      ['/writing-studio', 'GET', undefined],
      ['/writing-studio/cards', 'POST', { card: input }],
      ['/writing-studio/cards/' + card.id, 'PATCH', { card: input, expectedRevision: 1 }],
      ['/writing-studio/cards/' + card.id + '/change', 'POST', { operation: 'lock', expectedRevision: 1 }],
      ['/writing-studio/cards/' + card.id + '/versions', 'GET', undefined],
      ['/writing-studio/assemble', 'POST', { title: '章名', scenes: [{ id: card.id, revision: 1 }] }],
      ['/writing-studio/source?kind=chapter&sourceId=chapter', 'GET', undefined],
    ] as const) {
      expect((await request(root + path, method, body, readerToken)).status).toBe(403)
      expect((await request(root + path, method, body, otherToken)).status).toBe(404)
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })
  it('lets an agent persist a scene proposal and receive an author decision without publishing', async () => {
    const session = await createAgentSession(t.db, 'admin', { novelId: 'novel' })
    const input = { ...studioBlank('scene'), title: '窗前', values: { ...studioBlank('scene').values, goal: '迟疑片刻', prose: '他在窗前停住了。' } }
    fetchMock.mockResolvedValueOnce(completion('', [call('propose_writing_card', { proposal: JSON.stringify({ card: input }) }, 'studio-proposal')]))
      .mockResolvedValueOnce(completion('场景建议已保存，请在工坊中核对。'))
    const turn = await beginAgentTurn(t.db, 'admin', session.id, '写一场窗前的迟疑并保存建议', 'studio-agent-request')
    await runAgentTurn(t.db, session, turn.taskId, 'admin', internalApi())
    const root = '/api/ai/agent/sessions/' + session.id + '/writing-studio'
    const result = await (await request(root)).json() as { cards: StudioCard[] }
    expect(result.cards).toHaveLength(1)
    const card = result.cards[0]!
    expect(card.status).toBe('proposed')
    const accepted = await request(root + '/cards/' + card.id + '/change', 'POST', { operation: 'accept', expectedRevision: card.revision })
    expect(accepted.status).toBe(200)
    expect(await accepted.json()).toMatchObject({ card: { status: 'active' } })
    expect(await first(t.db, "SELECT COUNT(*)::int AS n FROM ai_generations WHERE status='published'")).toEqual({ n: 0 })
  })
})

it('resumes a full manuscript once, retaining the source and isolating owners and revisions', async () => {
  const { generateWriting } = await import('../services/ai/writing')
  const session = await createAgentSession(t.db, 'admin', { novelId: 'empty-novel' })
  const path = '/api/ai/agent/sessions/' + session.id + '/artifacts/'
  const params = {
    novelId: 'empty-novel', title: '雨夜', instruction: '写完雨夜这一章', analysisContextVersion: 2,
    chapterCount: 1, afterChapterId: null, agentContext: { sessionId: session.id, brief: '', sources: [], authorMessages: [] },
  }
  const task = await createAiTask(t.db, { kind: 'write_chapter', novelId: 'empty-novel', userId: 'admin', params: JSON.stringify(params) })
  await trackAgentArtifact(t.db, session.id, task.id)
  const prefix = '标题：雨夜\n\n开头要保留。' + '她听着窗外的雨。'.repeat(610)
  const frames = [prefix, '她推开'].map(content => ({ choices: [{ delta: { content } }] }))
  const stream = [...frames, { error: { message: 'interrupted' } }].map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('')
  fetchMock.mockResolvedValueOnce(new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } }))
  await expect(generateWriting(t.db, { ...params, taskId: task.id, userId: 'admin', kind: 'write_chapter', promptPipelineVersion: 1 })).rejects.toThrow()
  expect(fetchMock).toHaveBeenCalledTimes(1)
  fetchMock.mockClear()
  const link = path + task.id + '/manuscript'
  expect((await request(link,'GET',undefined,otherToken)).status).toBe(404)
  const { manuscript } = await (await request(link)).json() as { manuscript: { content: string; revision: number } }
  expect(manuscript.content).toBe(prefix + '她推开')
  const input = { revision: manuscript.revision, confirmModelCall: true, providerPresetId: '', contentMode: 'safe' }
  expect((await request(link + '/resume','POST',input)).status).toBe(409)
  await cancelAiTask(t.db, task.id)
  expect((await request(link + '/resume','POST',{ ...input, confirmModelCall: false })).status).toBe(422)
  expect((await request(link + '/resume','POST',{ ...input, revision: 0 })).status).toBe(409)
  expect((await request(link + '/resume','POST',input,otherToken)).status).toBe(404)
  fetchMock.mockResolvedValueOnce(completion('了门。'))
  const result = await request(link + '/resume','POST',input)
  const receipt = await result.json() as { taskId: string }
  expect(result.status, JSON.stringify(receipt)).toBe(202)
  expect(await waitTask(receipt.taskId)).toMatchObject({ status: 'completed' })
  expect(await (await request(link + '/resume','POST',input)).json()).toEqual(receipt)
  expect(fetchMock).toHaveBeenCalledTimes(1)
  expect(await (await request(link)).json()).toMatchObject({ manuscript: { content: manuscript.content, nextTaskId: receipt.taskId } })
  expect(await (await request(path + receipt.taskId + '/manuscript')).json()).toEqual({ manuscript: null })
  const artifact = await (await request(path + receipt.taskId)).json() as { drafts: {content:string;status:string}[] }
  expect(artifact.drafts[0]?.content).toContain('开头要保留。')
  expect(artifact.drafts[0]?.content.endsWith('她推开了门。')).toBe(true)
  expect(artifact.drafts[0]?.status).toBe('draft')
})

describe('library chat', () => {
  const root = '/api/ai/agent/library/sessions'
  async function create() {
    const r = await request(root, 'POST', {})
    expect(r.status).toBe(201)
    return root + '/' + ((await r.json()) as { id: string }).id
  }
  it.each(['library', 'writing'])('records %s conversation strength and safe execution details', async kind => {
    const session = kind === 'writing' ? await createAgentSession(t.db, 'admin', { novelId: 'novel', afterChapterId: 'chapter' }) : undefined
    const path = session ? '/api/ai/agent/sessions/' + session.id : await create()
    const text = { ...loadConfig().aiText, model: 'deepseek-flash', apiKey: 'mock-key' }
    const send = (reasoningMode: string) => withProviderSnapshot(() => request(path + '/messages', 'POST', {
      requestId: 'mode-test', content: '我想聊聊人物', reasoningMode,
    }), { text })
    expect((await send('invalid')).status).toBe(422)
    fetchMock.mockResolvedValueOnce(completion('【进度】我先核对人物关系。\n好的', undefined, '不应保留的推理'))
    const sent = await send('high')
    expect(sent.status).toBe(202)
    const { taskId } = await sent.json() as { taskId: string }
    expect(await waitTask(taskId)).toMatchObject({ status: 'completed' })
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({ thinking: { type: 'enabled' }, reasoning_effort: 'high' })
    const trace = { requested: 'high', modes: ['high'], durationMs: expect.any(Number), steps: [],
      commentary: [{ afterStep: 0, text: '我先核对人物关系。' }] }
    const saved = session ? (await readAgentEvents(t.db, session.id)).events : await (await request(path)).json()
    expect(JSON.stringify(saved)).not.toContain('不应保留的推理')
    expect(JSON.stringify(saved)).not.toContain('【进度】')
    if (session) expect(saved).toContainEqual(expect.objectContaining({ metadata: expect.objectContaining({ execution: trace }) }))
    else expect(saved).toMatchObject({ turns: [{ execution: trace }] })
    expect(await (await send('high')).json()).toMatchObject({ taskId, created: false })
    expect((await send('low')).status).toBe(409)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
  it.each([
    { prompt: '感觉还是不够紧张诶', changed: true, editing: true },
    { prompt: '宝宝 麻烦你可以写得更紧张嘛', changed: false, editing: true },
    { prompt: '然后呢？', changed: true, editing: false },
    { prompt: '你怎么看？', changed: false, editing: false },
  ])('checks revisions before preview and allows one answer-only retry ($prompt)', async ({ prompt, changed, editing }) => {
    const path = await create()
    const original = Array.from({ length: 65 }, (_, i) => '雨落在第' + i + '扇窗前。她低头看了一眼手中的信。').join('\n')
    const almost = original.replace('低头', '垂眸')
    const revised = '她把信扔进炉火。门外的脚步声突然停了。'
    const send = async (content: string, requestId: string) => {
      const response = await request(path + '/messages', 'POST', { content, requestId })
      expect(response.status).toBe(202)
      return (await response.json() as { taskId: string }).taskId
    }
    fetchMock.mockResolvedValueOnce(completion(original))
      .mockResolvedValueOnce(completion(editing ? almost : original))
      .mockResolvedValueOnce(completion(changed ? revised : original))
    await waitTask(await send('试写一段雨夜', 'rain-first'))
    const id = await send(prompt, 'rain-revise')
    const previews: string[] = []
    const updates: string[][] = []
    const stop = subscribeAiTask(id, patch => {
      if (patch.result) previews.push(patch.result)
      if (patch.activity) updates.push([...patch.activity.steps])
    })
    try {
      const task = await waitTask(id)
      expect(task?.status).toBe(changed ? 'completed' : 'failed')
      if (!changed) expect(task?.error).toContain('重复')
      expect(previews.join()).not.toContain('雨落在第')
      expect(updates).toContainEqual(['检测到重复，重新回复'])
      const requests = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))
      expect(requests).toHaveLength(3)
      expect(requests[1].messages[0].content.includes('待修改稿')).toBe(editing)
      expect(requests[2].messages[0].content).toContain('上次尝试与原稿重复')
      expect(requests[2].tools).toBeUndefined()
      expect(requests[2].messages.at(-1).content).toBe(prompt)
      const saved = await (await request(path)).json()
      expect(saved).toMatchObject({ turns: [{ answer: original }, { answer: changed ? revised : null }] })
      if (changed) expect(saved).toMatchObject({ turns: [{}, { execution: {
        contextSummary: editing ? '以上一版回复为底稿，按这次反馈修改。' : '本轮带入了之前的对话。',
        steps: ['检测到重复，重新回复'],
      } }] })
      expect(await first(t.db, 'SELECT count(*)::int AS n FROM ai_usage WHERE task_id=$1', [id])).toMatchObject({ n: 2 })
    } finally { stop() }
  })
  it('streams visible library text before completion, reconnects and clears the transient preview', async () => {
    const path = await create()
    let output!: ReadableStreamDefaultController<Uint8Array>
    const encoder = new TextEncoder()
    const frame = (delta: object, finish_reason?: string) =>
      output.enqueue(encoder.encode('data: ' + JSON.stringify({ choices: [{ delta, finish_reason }] }) + '\n\n'))
    fetchMock.mockResolvedValueOnce(new Response(new ReadableStream({ start(c) { output = c } }),
      { headers: { 'Content-Type': 'text/event-stream' } }))
    const { taskId } = await (await request(path + '/messages', 'POST', {
      content: '写一小段', requestId: 'live-library-reply',
    })).json() as { taskId: string }
    const previews: string[] = []
    const unsubscribe = subscribeAiTask(taskId, patch => { if (patch.result) previews.push(patch.result) })
    try {
      frame({ reasoning_content: '不可展示的内部推理' })
      const url = '/api/ai/tasks/' + taskId + '/stream'
      await vi.waitFor(async () => {
        const task = await getAiTask(t.db, taskId)
        expect(task && librarySnapshot(task).activity?.reasoningCharacters).toBeGreaterThan(0)
      })
      const beforeText = (await request(url)).body!.getReader()
      const firstFrame = new TextDecoder().decode((await beforeText.read()).value)
      await beforeText.cancel()
      expect(firstFrame).toContain('"reasoningCharacters":9')
      expect(firstFrame).not.toContain('不可展示的内部推理')
      frame({ content: '【进' })
      frame({ content: '度】我会把重逢写得含蓄一点。\n' })
      await vi.waitFor(async () => {
        const task = await getAiTask(t.db, taskId)
        expect(task && librarySnapshot(task).activity?.commentary).toEqual([{ afterStep: 0, text: '我会把重逢写得含蓄一点。' }])
      })
      expect(previews).toHaveLength(0)
      frame({ content: '雨落在窗前。' })
      await vi.waitFor(() => expect(previews.join()).toContain('雨落在窗前。'))
      expect(previews.join()).not.toContain('不可展示的内部推理')
      expect(previews.join()).not.toContain('含蓄一点')
      expect((await getAiTask(t.db, taskId))?.result).toBe('')
      frame({ content: '窗外风起。' })
      await vi.waitFor(() => expect(previews.join()).toContain('雨落在窗前。窗外风起。'))
      expect((await request(url, 'GET', undefined, otherToken)).status).toBe(404)
      const stream = (await request(url)).body!.getReader()
      expect(new TextDecoder().decode((await stream.read()).value)).toContain('雨落在窗前。')
      await stream.cancel()
      frame({ content: '她合上书。' }, 'stop')
      output.enqueue(encoder.encode('data: [DONE]\n\n'))
      output.close()
      await waitTask(taskId)
      expect(librarySnapshot({ ...(await getAiTask(t.db, taskId))!, status: 'running' }).activity).toBeUndefined()
      expect(await (await request(path)).json()).toMatchObject({ turns: [{ answer: '雨落在窗前。窗外风起。她合上书。' }] })
      expect((await getAiTask(t.db, taskId))?.result).toBe('')
      expect(fetchMock).toHaveBeenCalledTimes(1)
    } finally { unsubscribe() }
  })
  it('reconciles the first greeting by request ID without duplicating a turn on retry', async () => {
    const path = await create()
    const body = { content: '宝宝', requestId: 'first-greeting' }
    fetchMock.mockResolvedValueOnce(completion('在呢～'))
    const first = await (await request(path + '/messages', 'POST', body)).json() as { taskId: string }
    await waitTask(first.taskId)
    const prompt = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)).messages[0].content
    expect(prompt).toContain('不列举功能')
    expect(await (await request(path + '/messages', 'POST', body)).json()).toMatchObject({ taskId: first.taskId, created: false })
    const page = await (await request(path)).json() as { turns: unknown[] }
    expect(page.turns).toMatchObject([{ requestId: body.requestId, taskId: first.taskId, question: '宝宝', answer: '在呢～' }])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
  it('keeps personal drafts versioned without a project or automatic prompt inclusion', async () => {
    const path = await create()
    const url = path + '/notebook'
    const data = { kind: '临时试写', state: '已确定', title: '试写', content: '独立草稿内容' }
    const saved = await request(url, 'POST', { action: 'save', revision: 0, data })
    expect(saved.status).toBe(200)
    const { id } = await saved.json() as { id: string }
    expect(await (await request(url)).json()).toMatchObject({ entries: [{ id, data, usage: '停用' }] })
    expect((await request(url, 'POST', { action: 'history', id }, otherToken)).status).toBe(404)
    expect(await (await request(url, 'POST', { action: 'history', id })).json()).toMatchObject({ versions: [{ data }] })
    fetchMock.mockResolvedValueOnce(completion('好'))
    const res = await request(path + '/messages', 'POST', { content: '试写', requestId: 'draft-private' })
    await waitTask(((await res.json()) as { taskId: string }).taskId)
    expect(String(fetchMock.mock.calls.at(-1)?.[1]?.body)).not.toContain(data.content)
    expect((await request(url, 'POST', { action: 'delete', id, revision: 1 })).status).toBe(200)
  })
  it('shares dialog settings across ordinary chat and writing with revision and ownership checks', async () => {
    const path = await create()
    const contentPreferences = { version: 1, adultContentMode: 'off', intimacyWeight: 'none', automaticScale: true, adultCharactersConfirmed: true }
    const body = { expectedRevision: 0, dialogSettings: { contentPreferences, providerPresetId: 'text-preset', brief: '短句优先', overrideScale: true } }
    expect((await request(path, 'PATCH', body, otherToken)).status).toBe(404)
    expect((await request(path, 'PATCH', { ...body, dialogSettings: {
      ...body.dialogSettings, providerPresetId: 'image-preset',
    } })).status).toBe(422)
    expect(await (await request(path, 'PATCH', body)).json()).toMatchObject({ settingsRevision: 1, dialogSettings: body.dialogSettings })
    expect((await request(path, 'PATCH', body)).status).toBe(409)
    const send = (settingsRevision: number, contentMode: string) => request(path + '/messages', 'POST', {
      content: '写一小段', requestId: 'ordinary-' + contentMode, useLibrary: false, settingsRevision, contentMode,
    })
    expect((await send(0, 'safe')).status).toBe(409)
    for (const mode of ['safe', 'adult']) {
      fetchMock.mockResolvedValueOnce(completion('好'))
      const response = await send(1, mode)
      expect(response.status).toBe(202)
      await waitTask(((await response.json()) as {taskId:string}).taskId)
      const { model, messages } = JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body))
      expect(model).toBe('selected-model')
      expect(messages[0].content).toContain(mode === 'adult' ? '对话尺度为自动' : '常规尺度')
      expect(JSON.stringify(messages)).toContain('短句优先')
    }
    expect(await (await request(path)).json()).toMatchObject({ session: { dialogSettings: body.dialogSettings } })
  })
  it('keeps personal inspirations private and copies a pending project note exactly once', async () => {
    const url = '/api/ai/agent/library/inspirations'
    const idea = { action: 'save', id: 'inspiration-01', revision: 0, title: '尾巴', content: '嘴硬的小猫妖', category: '人物', origin: '我的摘录' }
    const post = (data: object, token = adminToken) => request(url, 'POST', data, token)
    expect((await post(idea, readerToken)).status).toBe(403)
    expect((await post({ ...idea, content: 'a'.repeat(4001) })).status).toBe(422)
    expect((await post(idea)).status).toBe(200)
    expect(await (await post(idea)).json()).toMatchObject({ revision: 1 })
    expect(await (await request(url,'GET',undefined,otherToken)).json()).toMatchObject({ items: [] })
    expect(await (await request(url)).json()).toMatchObject({ items: [{ title: idea.title, origin: idea.origin }] })
    const path = await create()
    const notebook = path + '/notebook'
    const { id: workspaceId } = await (await request(notebook,'POST',{ action:'attach', title:'灵感项目' })).json() as {id:string}
    expect(await (await request(notebook)).json()).toMatchObject({ entries: [] })
    const copy = { action:'copy', id:idea.id, workspaceId, revision:1, kind:'人物' }
    expect((await post(copy,otherToken)).status).toBe(404)
    expect((await post(idea,otherToken)).status).toBe(200)
    expect((await post(copy,otherToken)).status).toBe(404)
    expect((await post({ ...copy, kind:'参考' })).status).toBe(422)
    const saved = await (await post(copy)).json() as {id:string}
    expect(await (await post(copy)).json()).toMatchObject({ id: saved.id, existing:true })
    expect(await (await post({ ...idea, revision:1, content:'修改个人收藏' })).json()).toMatchObject({revision:2})
    expect((await post(copy)).status).toBe(409)
    expect((await post({ ...copy, action:'delete' })).status).toBe(409)
    expect((await post({ ...copy, action:'delete', revision:2 })).status).toBe(200)
    expect(await (await request(notebook)).json()).toMatchObject({ entries: [{ id:saved.id, data:{ state:'待讨论', content:idea.content } }] })
    expect(await (await request(notebook,'POST',{ action:'history',workspaceId,id:saved.id })).json()).toMatchObject({
      versions:[{ revision:1,data:{ content:idea.content } }],
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })
  it('links once, isolates owners and revalidates the selected library discussion', async () => {
    const path = await create()
    const id = path.split('/').at(-1)!
    const post = (novelId = 'novel', afterChapterId = 'chapter', token = adminToken) =>
      request(path + '/connect', 'POST', { novelId, afterChapterId, includeDiscussion: true }, token)
    const add = async (key: string) => {
      await t.db.query("INSERT INTO ai_library_turns(session_id,request_id,task_id,question,answer,selection) VALUES($1,$2,$2,$2,'作者尚未决定','{}')", [id,key])
    }
    await add('original-discussion')
    expect((await post('novel','chapter',otherToken)).status).toBe(404)
    expect((await post('novel','foreign')).status).toBe(422)
    const response = await post()
    expect(response.status).toBe(200)
    const { session } = await response.json() as { session: AgentSession }
    expect(session).toMatchObject({ librarySessionId: id, novelId: 'novel', afterChapterId: 'chapter' })
    expect(await (await post()).json()).toMatchObject({ session: { id: session.id } })
    expect((await post('other-novel','foreign')).status).toBe(409)
    expect(await (await request(root)).json()).toMatchObject({ linkingAvailable: true, sessions: expect.arrayContaining([
      expect.objectContaining({ id, linkedSessionId: session.id }),
    ]) })
    const { linkedDiscussion } = await import('../services/ai/library-conversation')
    await add('later-discussion')
    const read = () => linkedDiscussion(t.db, 'admin', session)
    expect(await read()).toMatchObject([{ question: 'original-discussion', answer: '作者尚未决定' }])
    expect(await linkedDiscussion(t.db, 'other', session)).toEqual([])
    await t.db.query("UPDATE ai_library_turns SET restricted=true WHERE session_id=$1",[id])
    expect(await read()).toEqual([])
    await t.db.query("UPDATE ai_library_turns SET restricted=false,reference_versions=jsonb_build_object('chapter:missing',1) WHERE session_id=$1",[id])
    expect(await read()).toEqual([])
    expect((await request(path, 'DELETE')).status).toBe(200)
    expect(await read()).toEqual([])
    expect((await request('/api/ai/agent/sessions/' + session.id)).status).toBe(200)
    expect(fetchMock).not.toHaveBeenCalled()
  })
  it('sends only the linked window as background and never as agent events', async () => {
    const path = await create()
    const id = path.split('/').at(-1)!
    const add = async (key: string) => {
      await t.db.query("INSERT INTO ai_library_turns(session_id,request_id,task_id,question,answer,selection) VALUES($1,$2,$2,$2,'待讨论的设想','{}')", [id,key])
    }
    for (const key of ['omit-early','idea-one','idea-two','idea-three']) await add(key)
    const response = await request(path + '/connect','POST',{ novelId: 'novel', includeDiscussion: true })
    const { session } = await response.json() as { session: AgentSession }
    await add('omit-later')
    const detail = await (await request('/api/ai/agent/sessions/' + session.id)).json()
    expect(detail).toMatchObject({ session: { libraryDiscussion: [
      { question: 'idea-one' }, { question: 'idea-two' }, { question: 'idea-three' },
    ] } })
    expect((await request(path + '/connect','POST',{ novelId: 'novel', includeDiscussion: false })).status).toBe(409)
    expect((await readAgentEvents(t.db,session.id)).events).toHaveLength(0)
    fetchMock.mockResolvedValueOnce(completion('继续聊聊'))
    const sent = await request('/api/ai/agent/sessions/' + session.id + '/messages','POST',{ content: '继续讨论', requestId: 'linked-first-turn' })
    expect(sent.status).toBe(202)
    const { taskId } = await sent.json() as { taskId: string }
    expect((await waitTask(taskId)).status).toBe('completed')
    const prompt = String(fetchMock.mock.calls[0]![1]?.body)
    expect(prompt).toContain('idea-one')
    expect(prompt).toContain('idea-three')
    expect(prompt).not.toContain('omit-early')
    expect(prompt).not.toContain('omit-later')
  })
  it('links without importing prior turns when discussion is off', async () => {
    const path = await create()
    const body = { novelId: 'empty-novel', includeDiscussion: false }
    const contentPreferences = { version: 1, adultContentMode: 'off', intimacyWeight: 'none', automaticScale: true, adultCharactersConfirmed: true }
    expect((await request(path, 'PATCH', { expectedRevision: 0, dialogSettings: {
      contentPreferences, brief: '用第一人称', overrideScale: true,
    } })).status).toBe(200)
    const { beginLibrary } = await import('../services/ai/library-chat')
    const pending = await beginLibrary(t.db, 'admin', path.split('/').at(-1)!, '不带入', 'no-import', [], false)
    expect((await request(path + '/connect', 'POST', body)).status).toBe(409)
    await request(path + '/cancel', 'POST', { taskId: pending.taskId })
    await t.db.query("UPDATE ai_library_turns SET answer='旧建议' WHERE task_id=$1", [pending.taskId])
    const { session } = await (await request(path + '/connect', 'POST', body)).json() as { session: AgentSession }
    const { linkedDiscussion } = await import('../services/ai/library-conversation')
    expect(await linkedDiscussion(t.db, 'admin', session)).toEqual([])
    expect(session).toMatchObject({ brief: '用第一人称', contentPreferences })
    const unlink = path + '/disconnect'
    expect((await request(unlink, 'POST', { sessionId: session.id }, otherToken)).status).toBe(404)
    expect((await request(unlink, 'POST', { sessionId: 'wrong' })).status).toBe(409)
    expect((await request(unlink, 'POST', { sessionId: session.id })).status).toBe(200)
    expect(await (await request(path)).json()).toMatchObject({ turns: [{ answer: '旧建议' }] })
    const { getAgentSession } = await import('../services/ai/agent-store')
    const separate = await getAgentSession(t.db, 'admin', session.id)
    expect(separate.librarySessionId).toBeFalsy()
    expect(separate.brief).toBe('用第一人称')
  })
  it('returns numeric update times for merging library and writing history', async () => {
    const path = await create()
    const id = path.split('/').pop()
    const history = await (await request(root)).json()
    expect(history).toMatchObject({ sessions: expect.arrayContaining([
      expect.objectContaining({ id, updatedAt: expect.any(Number) }),
    ]) })
  })
  it('searches by description without model cost, locks index controls and saves verified tool evidence', async () => {
    const api = '/api/ai/agent/library'
    const index = api + '/index'
    const query = '屋檐下一盏青灯'
    const body = { query, facet: 'exact' }
    expect(await (await request(root)).json()).toMatchObject({ librarySearchAvailable: true })
    expect((await request(index, 'GET', undefined, readerToken)).status).toBe(403)
    expect(await (await request(index, 'GET', undefined, otherToken)).json()).toMatchObject({ canManage: false })
    expect((await request(index, 'POST', { action: 'budget', budgetMiB: 2 })).status).toBe(422)
    expect(await (await request(index, 'POST', { action: 'budget', budgetMiB: 256 })).json()).toMatchObject({ budgetMiB: 256 })
    expect((await request(index, 'POST', { action: 'start' }, otherToken)).status).toBe(403)
    expect((await request(api + '/search', 'POST', body, readerToken)).status).toBe(403)
    expect((await request(index, 'POST', { action: 'clear' })).status).toBe(422)
    expect(await (await request(index, 'POST', { action: 'start' })).json()).toMatchObject({ enabled: true, canManage: true })
    try {
      await t.db.query("INSERT INTO novels(id,title,created_at,updated_at) VALUES('seven-book','雨檐',1,1)")
      await t.db.query("INSERT INTO chapters(id,novel_id,title,content,sort_order,created_at) VALUES('seven-scene','seven-book','夜归',$1,1,1)", ['雨停了。' + query])
      await runLibraryIndexBatch(t.db)
      const result = await (await request(api + '/search', 'POST', body)).json() as any
      const hit = result.hits[0]
      expect(hit).toMatchObject({ chapterId: 'seven-scene', excerpt: '雨停了。' + query })
      expect(fetchMock).not.toHaveBeenCalled()
      const path = await create()
      fetchMock.mockResolvedValueOnce(completion('', [call('search_library', body)]))
        .mockResolvedValueOnce(completion('原文[1]「屋檐下一盏青灯」。'))
      const post = async (key: string, selection: unknown[] = [], useLibrary = true) => {
        const receipt = await request(path + '/messages', 'POST', { content: '找那盏灯', requestId: key, selection, useLibrary })
        expect(receipt.status).toBe(202)
        return waitTask((await receipt.json() as any).taskId)
      }
      expect((await post('find-seven')).status).toBe('completed')
      const detail = await (await request(path)).json() as any
      expect(detail.turns[0].sources).toMatchObject([{ number: 1, chapterId: 'seven-scene', excerpt: '雨停了。' + query }])
      expect((await post('no-search-seven', [], false)).status).toBe('completed')
      const disabled = String(fetchMock.mock.calls.at(-1)?.[1]?.body)
      expect(disabled).not.toContain('search_library')
      expect(disabled).not.toContain(query)
      const selected = [{ novelId: hit.novelId, ordinal: 0, pin: { chapterId: hit.chapterId, offset: hit.offset, revision: hit.revision } }]
      expect((await post('pick-seven', selected)).status).toBe('completed')
      expect(String(fetchMock.mock.calls.at(-1)?.[1]?.body)).toContain('雨停了。' + query)
      const before = fetchMock.mock.calls.length
      await t.db.query("UPDATE chapters SET content='屋檐下空了。' WHERE id='seven-scene'")
      expect((await post('pick-stale-seven', selected)).status).toBe('failed')
      expect(fetchMock).toHaveBeenCalledTimes(before)
    } finally {
      await request(index, 'POST', { action: 'clear', confirm: true })
      await t.db.query("DELETE FROM novels WHERE id='seven-book'")
    }
  })
  const pair = [{ novelId: 'novel', ordinal: 1 }, { novelId: 'other-novel', ordinal: 1 }]
  const writing = '给我试写一场夜班洗衣店里的领错衣物。只借人物担责的方式和叙述口吻。不要写成反转。只交正文。'
  async function draft(path: string, content: string, selection = pair, previews?: string[], activity?: string[][]) {
    expect(vi.isMockFunction(globalThis.fetch)).toBe(true)
    const text = { ...loadConfig().aiText, baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash', apiKey: 'mock-key' }
    const sent = await withProviderSnapshot(() => request(path + '/messages', 'POST', { requestId: 'staged-test', content, selection }), { text })
    expect(sent.status).toBe(202)
    const { taskId } = (await sent.json()) as { taskId: string }
    const unsubscribe = subscribeAiTask(taskId, patch => {
      if (patch.result) previews?.push(patch.result)
      if (patch.activity) activity?.push(patch.activity.steps)
    })
    try { return await waitTask(taskId) } finally { unsubscribe() }
  }
  const inputs = () => fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))
  it('recovers an empty fourth reply once without replaying library tools', async () => {
    for (let i = 0; i < 3; i++) {
      fetchMock.mockResolvedValueOnce(completion('', [call('find_books', { query: 'novel' }, 'find_' + i)]))
    }
    fetchMock.mockResolvedValueOnce(completion('', undefined, '内部推理')).mockResolvedValueOnce(completion('已回复'))
    const path = await create()
    expect(await draft(path, '聊聊这一章', [])).toMatchObject({ status: 'completed' })
    const requests = inputs()
    expect(requests).toHaveLength(5)
    expect(requests.map(r => r.stream)).toEqual([true, true, true, true, false])
    expect(requests[3].messages[0].content).toContain('查阅已结束')
    expect(requests[3].tools).toBeUndefined()
    expect(requests[4].tools).toBeUndefined()
    expect(requests[4].thinking).toEqual({ type: 'disabled' })
    expect(requests[4].messages).toEqual(requests[3].messages)
    expect(await (await request(path)).json()).toMatchObject({ turns: [{ answer: '已回复', tokens: '600' }] })
  })
  it('stops after a second empty answer and accounts for both attempts', async () => {
    const path = await create()
    fetchMock.mockResolvedValueOnce(completion('')).mockResolvedValueOnce(completion(' '))
    expect(await draft(path, '聊聊这一章', [])).toMatchObject({ status: 'failed' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(await (await request(path)).json()).toMatchObject({ turns: [{ answer: null, tokens: '240' }] })
  })
  it.each(['stop', 'length'])('keeps a %s outline private and reserves the body budget', async (finish_reason) => {
    const path = await create()
    const plan = '内部提纲：让当班人主动认领差错。'
    const body = '她把自己的名字填进了那一格。'
    const response = (await completion(plan).json()) as { choices: [{ finish_reason: string }] }
    response.choices[0].finish_reason = finish_reason
    fetchMock.mockResolvedValueOnce(Response.json(response)).mockResolvedValueOnce(completion(body))
    const previews: string[] = []
    expect(await draft(path, writing, pair, previews)).toMatchObject({ status: 'completed' })
    expect(previews.join()).not.toContain(plan)
    expect(previews.join()).toContain(body)
    const requests = inputs()
    expect(requests).toMatchObject([
      { max_tokens: 768, thinking: { type: 'disabled' } },
      { max_tokens: 3328, thinking: { type: 'disabled' } },
    ])
    expect(requests[0].tools).toBeUndefined()
    expect(requests[0].messages[0].content).toContain('场景提纲')
    expect(requests[1].messages.at(-1)).toEqual({ role: 'user', content: writing })
    expect(JSON.stringify(requests[1].messages).includes(plan)).toBe(finish_reason === 'stop')
    const detail = await (await request(path)).json()
    expect(detail).toMatchObject({ turns: [{ answer: body, tokens: '240' }] })
    expect(JSON.stringify(detail)).not.toContain(plan)
  })
  it('never substitutes a successful plan for an incomplete final draft', async () => {
    const path = await create()
    fetchMock.mockResolvedValueOnce(completion('未公开的提纲')).mockResolvedValueOnce(Response.json({
      choices: [{ message: { content: '只写了一半' }, finish_reason: 'length' }],
      usage: { prompt_tokens: 100, completion_tokens: 20 },
    }))
    expect(await draft(path, writing)).toMatchObject({ status: 'failed' })
    expect(await (await request(path)).json()).toMatchObject({ turns: [{ answer: null, tokens: '240' }] })
  })
  it('can plan after reading a second book without separating a tool call from its result', async () => {
    fetchMock
      .mockResolvedValueOnce(completion('', [call('find_books', { query: 'other-novel' })]))
      .mockResolvedValueOnce(completion('', [call('read_book', { novelId: 'other-novel', ordinal: 1 })]))
      .mockResolvedValueOnce(completion('让人物主动担责。')).mockResolvedValueOnce(completion('【进度】我会用动作表现她的选择。\n她签了字。'))
    const activity: string[][] = []
    const path = await create()
    expect(await draft(path, writing, pair.slice(0, 1), undefined, activity)).toMatchObject({ status: 'completed' })
    expect(await (await request(path)).json()).toMatchObject({ turns: [{ answer: '她签了字。', execution: {
      commentary: [{ afterStep: 3, text: '我会用动作表现她的选择。' }],
    } }] })
    expect(activity).toContainEqual([expect.stringContaining('找到'), expect.stringContaining('新增'), '整理试写提纲'])
    expect(JSON.stringify(activity)).not.toContain('让人物主动担责')
    expect(inputs().map((r) => r.max_tokens)).toEqual([4096, 4096, 768, 3328])
    expect(inputs()[3].messages.slice(-5)).toMatchObject([
      { role: 'user', content: writing }, { role: 'assistant' }, { role: 'tool' }, { role: 'assistant' }, { role: 'tool' },
    ])
  })
  it.each(['先别试写，分析两人的性格。', '请点评试写稿。', '只讨论怎么写一场离别。'])('avoids planning for %s', async (content) => {
    expect(await draft(await create(), content)).toMatchObject({ status: 'completed' })
    expect(inputs()).toMatchObject([{ max_tokens: 4096 }])
    expect(inputs()[0].thinking).toBeUndefined()
  })
  it('keeps single-book drafts and unsupported providers on their normal request path', async () => {
    expect(await draft(await create(), writing, [pair[0]!, { novelId: 'novel', ordinal: 2 }])).toMatchObject({ status: 'completed' })
    const path = await create()
    const sent = await request(path + '/messages', 'POST', { requestId: 'other-provider', content: writing, selection: pair })
    expect(await waitTask(((await sent.json()) as { taskId: string }).taskId)).toMatchObject({ status: 'completed' })
    expect(inputs().map((r) => r.max_tokens)).toEqual([4096, 4096])
    expect(inputs().every((r) => !r.thinking)).toBe(true)
  })
  it('carries three distinct creative constraints across chats and surfaces conflicts before outlining', async ({ onTestFinished }) => {
    const path = await create()
    const url = path + '/notebook'
    const { id: workspaceId } = (await (await request(url, 'POST', { action: 'attach', title: '夜班洗衣店' })).json()) as { id: string }
    const created: string[] = []
    onTestFinished(async () => {
      await t.db.query('DELETE FROM ai_library_notes WHERE id=ANY($1::text[])', [created])
    })
    const cards = [
      { title: '借印人', content: '先担责，再给对方自己说明的机会', avoid: '工牌' },
      { title: '戏园的雨', content: '事后揭示放弃的代价', avoid: '戏票' },
      { title: '寄存处', content: '听众能纠正讲述者', avoid: '盐罐' },
    ]
    for (const card of cards) {
      const data = { kind: '参考', state: '已确定', ...card, scope: '领错衣服' }
      const saved = await request(url, 'POST', { action: 'save', usage: '项目', workspaceId, revision: 0, data })
      expect(saved.status).toBe(200)
      created.push(((await saved.json()) as { id: string }).id)
    }
    const next = async () => root + '/' + ((await (await request(root, 'POST', { workspaceId })).json()) as { id: string }).id
    const writing = '借印人、戏园的雨、寄存处各取卡片指定的特点，试写领错衣服，再逐项说明。'
    const body = '您说我没开口？我开口了，您把送洗簿推到我面前。'
    const first = await next()
    fetchMock.mockResolvedValueOnce(completion('用当事人的反问串起领错与更正。'))
      .mockResolvedValueOnce(completion(body + '\n寄存处：正文「您说我没开口」\n戏园的雨：正文「她错过了上场」'))
    expect(await draft(first, writing, [])).toMatchObject({ status: 'completed' })
    expect(inputs().map((r) => r.max_tokens)).toEqual([768, 3328])
    for (const r of inputs()) for (const card of cards) {
      expect(JSON.stringify(r.messages)).toContain(card.content)
      expect(JSON.stringify(r.messages)).toContain(card.avoid)
    }
    const result = (await (await request(first)).json()) as { turns: { materials: string[] }[] }
    expect(result.turns[0]!.materials).toContain('借鉴说明待核对 · 正文中未匹配「她错过了上场」')
    const last = await next()
    expect((await request(last, 'PATCH', { plan: { keep: '工牌', avoid: '', scope: '领错衣服', days: 1 } })).status).toBe(200)
    expect(await draft(last, writing, [])).toMatchObject({ status: 'completed' })
    expect(inputs()).toHaveLength(3)
    expect(JSON.stringify(inputs()[2].messages)).toContain('排除项重合')
    expect(JSON.stringify(inputs()[2].messages)).not.toContain(body)
    expect((await (await request(url)).json() as { entries: unknown[] }).entries).toHaveLength(3)
  })
  it('links separated setup and payoff, samples the narrator without a profile and reuses evidence numbers', async () => {
    const { libraryReader } = await import('../services/ai/library-reading')
    const scenes = [
      '您说谁会给空座留饭？\n我那天也笑话她。',
      '小满把空座旁的饭盒收起来，嘱咐我别忘了夜班。',
      ...Array.from({ length: 7 }, (_, i) => '空座边贴着第' + i + '张纸。'),
      '最后一班车到了。夜班司机拧开饭盒，里头还有热气。',
    ]
    const ids = scenes.map((_, i) => 'night-' + i)
    try {
      for (const [i, content] of scenes.entries())
        await t.db.query('INSERT INTO chapters(id,novel_id,title,content,sort_order,created_at) VALUES($1,$2,$3,$4,$5,1)', [ids[i], 'empty-novel', '站台' + i, content, i + 1])
      const reader = libraryReader(t.db, { userId: 'admin', restricted: true }, [{ novelId: 'empty-novel', ordinal: 0 }])
      const read = (args: object) => reader.execute('read_book', JSON.stringify({ novelId: 'empty-novel', ...args }))
      expect(await read({ mode: 'plot', query: '空座', related: '夜班' })).toMatchObject({ evidence: [
        { number: 1, chapterId: ids[0], setupHits: ['空座'], relatedHits: [] },
        { number: 2, chapterId: ids[1], setupHits: ['空座'], relatedHits: ['夜班'] },
        { number: 3, chapterId: ids.at(-1), setupHits: [], relatedHits: ['夜班'] },
      ] })
      expect(await read({ mode: 'style', ordinal: 1 })).toMatchObject({
        reused: [1], sampled: [{ number: 1, rhythm: { addresses: ['您'], questions: 1 } }], profileNote: expect.stringContaining('无可用'),
      })
      const { loadProfileSample } = await import('../services/ai/profile-source')
      const sample = await loadProfileSample(t.db, { novelId: 'empty-novel', afterChapterId: ids[1], sampleCount: 2, clean: (s) => s })
      await t.db.query("INSERT INTO novel_style_profiles(novel_id,profile,model,source_json,created_at,updated_at) VALUES('empty-novel','讲述者向人追问','mock',$1,1,1)",
        [JSON.stringify(sample!.source)])
      expect(await read({ mode: 'style', ordinal: 4 })).toMatchObject({
        style: '讲述者向人追问', earlierSample: true, sampleThrough: '站台1', sampleCount: 2, evidence: [{ number: 4, rhythm: { paragraphs: 1 } }],
      })
      await t.db.query("UPDATE chapters SET content='新版改为旁观叙述。' WHERE id=$1", [ids[0]])
      const changed = await read({ mode: 'style', ordinal: 4 })
      expect(changed).not.toHaveProperty('style')
      expect(changed).toHaveProperty('profileNote')
      expect(await read({ mode: 'plot', query: '无端的暗示', related: '没有这句话' })).toMatchObject({ evidence: [] })
      expect(await reader.execute('read_book', JSON.stringify({ novelId: 'novel', mode: 'plot', query: '转身' }))).toHaveProperty('error')
      expect(reader.sources).toHaveLength(4)
    } finally {
      await t.db.query("DELETE FROM novel_style_profiles WHERE novel_id='empty-novel'")
      await t.db.query('DELETE FROM chapters WHERE id=ANY($1::text[])', [ids])
    }
  })
  it('honours explicit comparisons across sessions and retires parked, superseded and comparison-only text', async () => {
    const path = await create()
    const url = path + '/notebook'
    const { id: workspaceId } = (await (await request(url, 'POST', { action: 'attach', title: '灯下' })).json()) as { id: string }
    const other = root + '/' + ((await (await request(root, 'POST', { workspaceId })).json()) as { id: string }).id
    const data = { title: '归途', state: '待讨论', kind: '临时试写', content: '她把车票给了弟弟。' }
    const save = { workspaceId, action: 'save', data, revision: 0 }
    const { id } = (await (await request(url, 'POST', save)).json()) as { id: string }
    const second = { ...data, content: '她独自走过长桥。' }
    const edit = async (revision: number, state: string) =>
      expect((await request(url, 'POST', { ...save, id, revision, data: { ...second, state } })).status).toBe(200)
    const ask = async (requestId: string, content: string, answer = '可以。') => {
      fetchMock.mockResolvedValueOnce(completion(answer))
      const sent = await request(other + '/messages', 'POST', { requestId, content, useLibrary: false })
      expect(await waitTask(((await sent.json()) as { taskId: string }).taskId)).toMatchObject({ status: 'completed' })
      return JSON.stringify(inputs().at(-1).messages)
    }
    await edit(1, '已确定')
    expect(await ask('only-new', '续写《归途》')).not.toContain(data.content)
    const prompt = await ask('comparison', '对比《归途》第一版和第二版的结尾', '旧版出现了弟弟。')
    expect(prompt).toContain(data.content)
    expect(prompt).toContain(second.content)
    const next = await ask('not-history', '继续写', '过桥以后天亮了。')
    expect(next).not.toContain('弟弟')
    expect(next).toContain(second.content)
    await edit(2, '已搁置')
    const parked = await ask('after-parking', '继续写')
    expect(parked).not.toContain('长桥')
    expect(parked).not.toContain('过桥以后天亮了')
    await edit(3, '已确定')
    expect(await ask('after-restoring', '接着《归途》写')).toContain(second.content)
    expect(await ask('previous-only', '对比《归途》上一版和现在')).not.toContain(data.content)
    expect(await ask('no-old-reading', '不要看《归途》第一版，只比较现稿的首尾')).not.toContain(data.content)
    expect(await ask('hidden-revision', '对比《归途》第三版和第四版')).toContain('不可用')
    const history = await request(url, 'POST', { workspaceId, action: 'history', id })
    expect(await history.json()).toMatchObject({ versions: [4, 3, 2, 1].map((revision) => ({ revision })) })
  })
  it('retires direct chapter interpretations and follow-ups after source edits without removing the transcript', async () => {
    const path = await create()
    await t.db.query("INSERT INTO chapters(id,novel_id,title,content,sort_order,created_at) VALUES('winter','empty-novel','冬至','她把旧历倒过来挂。',1,1)")
    const ask = async (requestId: string, answer: string, first = false) => {
      fetchMock.mockResolvedValueOnce(completion(answer))
      const body = { content: '看看叙述口吻', requestId, selection: first ? [{ novelId: 'empty-novel', ordinal: 1 }] : [] }
      const sent = await request(path + '/messages', 'POST', body)
      expect(await waitTask(((await sent.json()) as { taskId: string }).taskId)).toMatchObject({ status: 'completed' })
      return JSON.stringify(inputs().at(-1).messages)
    }
    try {
      await ask('direct-reading', '她在倒挂旧历。', true)
      expect(await ask('direct-follow', '这段有反讽。')).toContain('倒挂旧历')
      await t.db.query("UPDATE chapters SET content='她把旧历收好。' WHERE id='winter'")
      const refreshed = await ask('direct-recheck', '要再查一次。')
      expect(refreshed).not.toMatch(/倒挂旧历|这段有反讽/)
      expect(JSON.stringify(await (await request(path)).json())).toContain('这段有反讽')
    } finally {
      await t.db.query("DELETE FROM chapters WHERE id='winter'")
    }
  })
  it('does not replay reading-derived replies after the author disables book access', async () => {
    const path = await create()
    fetchMock.mockResolvedValueOnce(completion('上次从原文借来的独特口气。'))
    for (const useLibrary of [true, false]) {
      const body = { content: '讨论一下', requestId: 'read-toggle-' + useLibrary, selection: pair, useLibrary }
      const sent = await request(path + '/messages', 'POST', body)
      expect(await waitTask(((await sent.json()) as { taskId: string }).taskId)).toMatchObject({ status: 'completed' })
    }
    expect(JSON.stringify(inputs()[1].messages)).not.toContain('上次从原文借来的独特口气')
    expect(inputs()[1].tools).toBeUndefined()
  })
  it('flags wrong quote numbers and fabricated actions in materials without changing the answer', async () => {
    const path = await create()
    const response = '原文[1]「看都没看」。原文[1]「捏着工牌」。原文[2]「推回信封」。试写里她说「你走吧」。'
    const ids = ['letter-first', 'letter-later']
    try {
      for (const [i, line] of ['陆苇看都没看，拉开领班的门。', '她捏着工牌站了很久。'].entries())
        await t.db.query('INSERT INTO chapters(id,novel_id,title,content,sort_order,created_at) VALUES($1,$2,$3,$4,$5,1)', [ids[i], 'empty-novel', '信' + i, line, i + 1])
      fetchMock.mockResolvedValueOnce(completion(response))
      const selection = [1, 2].map((ordinal) => ({ novelId: 'empty-novel', ordinal }))
      const sent = await request(path + '/messages', 'POST', { requestId: 'check-quote', content: '分析陆苇为什么这样做。', selection })
      expect(await waitTask(((await sent.json()) as { taskId: string }).taskId)).toMatchObject({ status: 'completed' })
      expect(await (await request(path)).json()).toMatchObject({
        turns: [{ answer: response, materials: ['引文待核对 · [1] 中未匹配「捏着工牌」，可对照 [2]', '引文待核对 · [2] 中未匹配「推回信封」'] }],
      })
      expect(fetchMock).toHaveBeenCalledTimes(1)
    } finally {
      await t.db.query('DELETE FROM chapters WHERE id=ANY($1::text[])', [ids])
    }
  })
  it('finds a contrasting choice even when the first and most relevant chapters all show the same pair', async () => {
    const { libraryReader } = await import('../services/ai/library-reading')
    const scenes = Array.from({ length: 9 }, (_, i) => i === 2 ? '闻笙也替陌生学徒留了台阶。' : '闻笙没揭穿桑宁，给她留了台阶。')
    const ids = scenes.map((_, i) => 'porch-' + i)
    try {
      for (const [i, content] of scenes.entries())
        await t.db.query('INSERT INTO chapters(id,novel_id,title,content,sort_order,created_at) VALUES($1,$2,$3,$4,$5,1)', [ids[i], 'novel', '廊下' + i, content, 330 + i])
      const reader = libraryReader(t.db, { userId: 'admin', restricted: true }, pair)
      const result = await reader.execute('read_book', JSON.stringify({ novelId: 'novel', mode: 'scenes', query: '闻笙', related: '桑宁' }))
      expect(result).toMatchObject({ evidence: [
        { chapterId: ids[0], relatedHits: ['桑宁'] }, { chapterId: ids[2], relatedHits: [] }, { chapterId: ids[8], relatedHits: ['桑宁'] },
      ] })
      expect(reader.sources).toHaveLength(3)
    } finally {
      await t.db.query('DELETE FROM chapters WHERE id=ANY($1::text[])', [ids])
    }
  })
  it('orders character evidence by chapter and excludes scenes about only the other person', async () => {
    const { libraryReader } = await import('../services/ai/library-reading')
    const scenes = ['时青替叶弦交了伞，没留名字。', '叶弦独自在店里等雨停。', '时青没替店主解释。', '叶弦递来收条，时青这回签了名。']
    try {
      for (const [i, content] of scenes.entries())
        await t.db.query('INSERT INTO chapters(id,novel_id,title,content,sort_order,created_at) VALUES($1,$2,$3,$4,$5,1)', ['rain-' + i, 'novel', '雨' + i, content, 310 + i])
      const reader = libraryReader(t.db, { userId: 'admin', restricted: true }, pair)
      const result = await reader.execute('read_book', JSON.stringify({ novelId: 'novel', mode: 'scenes', query: '时青', related: '叶弦' }))
      expect(result).toMatchObject({ evidence: [
        { excerpt: scenes[0], relatedHits: ['叶弦'] }, { excerpt: scenes[2], relatedHits: [] }, { excerpt: scenes[3], relatedHits: ['叶弦'] },
      ] })
      expect(reader.sources.map((s) => s.chapterId)).toEqual(['rain-0', 'rain-2', 'rain-3'])
    } finally {
      await t.db.query("DELETE FROM chapters WHERE id=ANY($1::text[])", [scenes.map((_, i) => 'rain-' + i)])
    }
  })
  it('quotes author corrections and only resolves them alongside a successful revision', async () => {
    const path = await create()
    const url = path + '/notebook'
    const send = async (origin: string, question: string) => {
      const sent = await request(path + '/messages', 'POST', { requestId: origin, content: question })
      const { taskId } = (await sent.json()) as { taskId: string }
      expect((await waitTask(taskId)).status).toBe('completed')
    }
    const { id: workspaceId } = (await (await request(url, 'POST', { action: 'attach', title: '候船室' })).json()) as { id: string }
    const data = { kind: '人物', title: '阿乔', content: '阿乔在海边长大。', state: '已确定' }
    const save = { action: 'save', workspaceId, revision: 0, data }
    const note = (await (await request(url, 'POST', save)).json()) as { id: string; revision: number }
    const original = '先聊人物。阿乔改成在山里长大。'
    fetchMock.mockResolvedValueOnce(completion('我觉得阿乔应该有个妹妹。'))
    await send('review-first', original)
    const page = async () => (await (await request(url)).json()) as import('@shared/library-notebook').Notebook
    const pending = await page()
    expect(pending.discussion).toMatchObject([{ original, label: '修正', excerpt: '阿乔改成在山里长大。', target: note.id, reviewed: '' }])
    expect(pending.entries[0]?.data.content).toBe(data.content)
    const origin = pending.discussion![0]!.cursor
    const proposal = { ...save, ...note, origin, data: { ...data, content: '阿乔在山里长大。' } }
    expect((await request(url, 'POST', { ...proposal, revision: 0 })).status).toBe(409)
    expect((await page()).discussion?.[0]?.reviewed).toBe('')
    expect((await request((await create()) + '/notebook', 'POST', { action: 'ignore', origin })).status).toBe(409)
    expect((await request(url, 'POST', proposal)).status).toBe(200)
    expect((await request(url, 'POST', { ...save, origin })).status).toBe(409)
    expect(await page()).toMatchObject({ discussion: [{ reviewed: 'saved' }], entries: [{ revision: 2, data: { content: proposal.data.content } }] })
    await send('review-second', '她要不要去看海？')
    const question = (await page()).discussion![0]!
    expect(question.label).toBe('待解问题')
    expect((await request(url, 'POST', { workspaceId, action: 'ignore', origin: question.cursor })).status).toBe(200)
    expect((await page()).discussion?.[0]?.reviewed).toBe('ignored')
    const turns = (await (await request(path)).json()) as { turns: { materials: string[] }[] }
    expect(turns.turns.map((turn) => turn.materials)).toEqual([['阿乔 · 第 1 版 · 全文'], ['阿乔 · 第 2 版 · 全文']])
  })
  it('reviews two edits in one message independently and rejects stale or invented origins', async () => {
    const path = await create()
    const url = path + '/notebook'
    const { id: workspaceId } = (await (await request(url, 'POST', { action: 'attach', title: '夜航' })).json()) as { id: string }
    const question = '阿乔改成在山里长大，怕黑仍保留。白灯也改成两下停航，三下开船。'
    const sent = await request(path + '/messages', 'POST', { requestId: 'two-edits', content: question })
    expect((await waitTask(((await sent.json()) as { taskId: string }).taskId)).status).toBe('completed')
    const page = async () => (await (await request(url)).json()) as import('@shared/library-notebook').Notebook
    const points = (await page()).discussion!
    expect(points).toHaveLength(2)
    const origin = points[0]!.cursor
    const save = { workspaceId, action: 'save', revision: 0, origin, data: { kind: '人物', title: '阿乔', state: '已确定', content: points[0]!.original } }
    const ignore = { workspaceId, action: 'ignore', origin: points[1]!.cursor }
    for (const bad of [origin.split('.')[0], origin + '9']) expect((await request(url, 'POST', { ...ignore, origin: bad })).status).toBe(409)
    expect((await request(url, 'POST', { ...save, revision: 2 })).status).toBe(409)
    expect((await request(url, 'POST', save)).status).toBe(200)
    expect((await request(url, 'POST', save)).status).toBe(409)
    expect(await page()).toMatchObject({ discussion: [{ reviewed: 'saved' }, { reviewed: '', original: '白灯也改成两下停航，三下开船。' }] })
    const turns = async () => (await (await request(path)).json()) as { turns: { hint?: string }[] }
    expect((await turns()).turns[0]?.hint).toBe('修正')
    expect((await request(url, 'POST', ignore)).status).toBe(200)
    expect((await turns()).turns[0]?.hint).toBeUndefined()
    expect(await page()).toMatchObject({ discussion: [{ reviewed: 'saved' }, { reviewed: 'ignored' }] })
  })
  it('keeps project memory across conversations, protects revisions and separates accounts', async () => {
    const path = await create(),
      url = path + '/notebook'
    const attach = (await (await request(url, 'POST', { action: 'attach', title: '渡口' })).json()) as any
    const workspaceId = attach.id
    expect(workspaceId).toBeTruthy()
    expect((await request(root, 'POST', { workspaceId }, otherToken)).status).toBe(404)
    const data = { kind: '人物', title: '阿乔', content: '青梅竹马', state: '备选' }
    const save = { action: 'save', workspaceId, revision: 0, data }
    const note = (await (await request(url, 'POST', save)).json()) as any
    expect(note.revision).toBe(1)
    const update = { ...save, ...note, data: { ...data, state: '已否决' } }
    expect((await request(url, 'POST', update)).status).toBe(200)
    expect((await request(url, 'POST', update)).status).toBe(409)
    const trial = { ...save, data: { ...data, kind: '临时试写', content: '雨落在船头' } }
    const v = (await (await request(url, 'POST', trial)).json()) as any
    expect((await request(url, 'POST', { ...trial, ...v, data: { ...trial.data, content: '雾起了' } })).status).toBe(200)
    const next = root + '/' + ((await (await request(root, 'POST', { workspaceId })).json()) as any).id
    expect((await request(path, 'DELETE')).status).toBe(200)
    const history = await (await request(next + '/notebook', 'POST', { action: 'history', workspaceId, id: v.id })).json()
    expect(history).toMatchObject({
      versions: [
        { revision: 2, data: { content: '雾起了' } },
        { revision: 1, data: { content: '雨落在船头' } },
      ],
    })
    const task = (await (await request(next + '/messages', 'POST', { requestId: 'next-workspace', content: '继续聊' })).json()) as any
    expect((await waitTask(task.taskId)).status).toBe('completed')
    const prompt = String(fetchMock.mock.calls.at(-1)?.[1]?.body)
    expect(prompt).toContain('青梅竹马')
    expect(prompt).toContain('已否决')
    expect(prompt).toContain('雾起了')
    expect(prompt).not.toContain('雨落在船头')
    const other = await create()
    expect((await request(other + '/notebook', 'POST', { action: 'history', id: v.id })).status).toBe(404)
    expect(await (await request(other + '/notebook')).json()).toMatchObject({ entries: [] })
  })
  it('continues a long draft across sessions and reads the full project revision with book lookup off', async () => {
    const url = (await create()) + '/notebook'
    const { id: workspaceId } = (await (await request(url, 'POST', { action: 'attach', title: '雨季' })).json()) as { id: string }
    const middle = '船家已经把钱退给她。'
    const content = ('她买了票。' + '雨'.repeat(7500) + middle).padEnd(15994, '风') + '她撕了船票。'
    expect(content.length).toBe(16000)
    const data = { kind: '临时试写', title: '渡口', state: '待讨论', content }
    const save = { action: 'save', workspaceId, revision: 0, data }
    const note = (await (await request(url, 'POST', save)).json()) as { id: string; revision: number }
    const next = root + '/' + ((await (await request(root, 'POST', { workspaceId })).json()) as { id: string }).id
    const ask = async (requestId: string, question: string) => {
      const body = { content: question, requestId, useLibrary: false }
      const { taskId } = (await (await request(next + '/messages', 'POST', body)).json()) as { taskId: string }
      expect((await waitTask(taskId)).status).toBe('completed')
      return JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body))
    }
    fetchMock.mockResolvedValueOnce(completion('', [call('read_project', { title: '渡口' })])).mockResolvedValueOnce(completion('旧稿中她拿回了钱。'))
    const full = await ask('full-draft', '通读《渡口》再接着写')
    const initial = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))
    expect(initial.tools.map((t: { function: { name: string } }) => t.function.name)).toEqual(['read_project'])
    expect(JSON.stringify(initial.messages)).toContain('她撕了船票。')
    expect(JSON.stringify(initial.messages)).not.toContain(middle)
    expect(JSON.parse(full.messages.at(-1).content)).toMatchObject({ ...note, content, remaining: 0 })
    expect(await (await request(next)).json()).toMatchObject({ turns: [{ materials: ['渡口 · 第 1 版 · 全文'] }] })
    expect((await request(url, 'POST', { ...save, ...note, data: { ...data, content: '她把票交给了妹妹。' } })).status).toBe(200)
    const updated = JSON.stringify((await ask('edited-draft', '继续写')).messages)
    expect(updated).toContain('她把票交给了妹妹。')
    expect(updated).not.toContain('旧稿中她拿回了钱。')
    expect(updated).not.toContain('她撕了船票。')
  })
  it('keeps tool-only facts during follow-ups and retires derived answers when the note changes', async () => {
    const path = await create()
    const url = path + '/notebook'
    const { id: workspaceId } = (await (await request(url, 'POST', { action: 'attach', title: '候船室' })).json()) as { id: string }
    const save = { action: 'save', workspaceId, revision: 0 }
    const data = { kind: '情节', title: '暗号', state: '待讨论', content: '蓝纸船' + '水'.repeat(400) }
    const note = (await (await request(url, 'POST', { ...save, data })).json()) as { id: string; revision: number }
    for (let i = 0; i < 5; i++) {
      const fact = { kind: '人物', title: '乘客' + i, state: '已确定', content: '雾'.repeat(1400) }
      expect((await request(url, 'POST', { ...save, data: fact })).status).toBe(200)
    }
    const ask = async (requestId: string) => {
      const body = { content: '继续讨论', requestId }
      const { taskId } = (await (await request(path + '/messages', 'POST', body)).json()) as { taskId: string }
      expect((await waitTask(taskId)).status).toBe('completed')
      return String(fetchMock.mock.calls.at(-1)?.[1]?.body)
    }
    fetchMock.mockResolvedValueOnce(completion('', [call('read_project', { id: note.id })])).mockResolvedValueOnce(completion('第一轮推断'))
    expect(await ask('read-hidden')).toContain('蓝纸船')
    expect(String(fetchMock.mock.calls[0]?.[1]?.body)).not.toContain('蓝纸船')
    fetchMock.mockResolvedValueOnce(completion('沿用上轮推断'))
    expect(await ask('recall-note')).toContain('第一轮推断')
    expect((await request(url, 'POST', { ...save, ...note, data: { ...data, content: '红色信封' } })).status).toBe(200)
    const next = await ask('after-revision')
    expect(next).not.toContain('第一轮推断')
    expect(next).not.toContain('沿用上轮推断')
  })
  it('reuses references by opt-in and stops replaying dependent replies after chapter changes', async () => {
    const path = await create()
    async function ask(base: string, requestId: string, selection: any[] = []) {
      const task = (await (await request(base + '/messages', 'POST', { requestId, content: '聊一聊', selection })).json()) as any
      expect((await waitTask(task.taskId)).status).toBe('completed')
      return String(fetchMock.mock.calls.at(-1)?.[1]?.body)
    }
    await ask(path, 'find-evidence', [{ novelId: 'novel', ordinal: 1 }])
    const source = ((await (await request(path)).json()) as any).turns[0].sources[0]
    const data = { kind: '参考', state: '已确定', title: '船夫', content: '不肯低头', avoid: '借钱', scope: '离别', evidence: source.id }
    const ref = (await (await request(path + '/notebook', 'POST', { action: 'save', data, revision: 0, usage: '对话' })).json()) as any
    expect(ref.revision).toBe(1)
    const previousCalls = fetchMock.mock.calls.length
    expect(await draft(path, writing, pair.slice(0, 1))).toMatchObject({ status: 'completed' })
    expect(inputs().slice(previousCalls)).toMatchObject([{ max_tokens: 4096 }])
    expect(JSON.stringify(inputs().at(-1).messages)).toContain('不肯低头')
    const other = await create()
    expect(await ask(other, 'before-use')).not.toContain('不肯低头')
    expect((await request(other + '/notebook', 'POST', { action: 'use', ...ref, previous: '停用', usage: '对话' })).status).toBe(200)
    expect((await request(other + '/notebook', 'POST', { action: 'use', ...ref, previous: '停用', usage: '停用' })).status).toBe(409)
    const access = vi.spyOn(await import('../services/content-access'), 'resolveContentAccess')
    await t.db.query("UPDATE novels SET content_rating='restricted' WHERE id=$1", [source.novelId])
    access.mockResolvedValueOnce({ canViewRestricted: false, reason: 'not_unlocked' })
    expect(await (await request(other + '/notebook')).json()).toMatchObject({
      entries: [{ warning: '来源已移除或无权查看', data: { source: { label: '不可用的原章' } } }],
    })
    access.mockRestore()
    await t.db.query("UPDATE novels SET content_rating='unknown' WHERE id=$1", [source.novelId])
    fetchMock.mockResolvedValueOnce(completion('过往参考回复'))
    expect(await ask(other, 'after-use')).toContain('不肯低头')
    await t.db.query("UPDATE chapters SET content=content||'改' WHERE id=$1", [source.chapterId])
    expect(await (await request(other + '/notebook')).json()).toMatchObject({ entries: [{ warning: '原章已变更，请重新核对' }] })
    const prompt = await ask(other, 'after-edit')
    expect(prompt).not.toContain('不肯低头')
    expect(prompt).not.toContain('过往参考回复')
    expect((await request(path + '/notebook', 'POST', { action: 'save', data, ...ref })).status).toBe(409)
  })
  it('creates an admin book only from the confirmed revision and replays its writing session', async () => {
    const path = (await create()) + '/project'
    const draft = { title: '潮声未至', author: '林', characters: '阿乔怕水', world: '山城', plot: '第一次登船', preferences: '' }
    const body = { action: 'save', revision: 0, draft }
    expect((await request(path, 'POST', body, otherToken)).status).toBe(404)
    expect((await request(path, 'POST', { action: 'confirm', revision: 0 })).status).toBe(422)
    expect((await request(path, 'POST', { ...body, draft: { ...draft, plot: '字'.repeat(4000) } })).status).toBe(422)
    expect(await (await request(path, 'POST', body)).json()).toMatchObject({ project: { revision: 1 } })
    expect(await (await request(path.slice(0, -8))).json()).toMatchObject({ session: { project: { ...draft, revision: 1 } } })
    expect((await request(path, 'POST', body)).status).toBe(409)
    expect(await first(t.db, 'SELECT id FROM novels WHERE title=$1', [draft.title])).toBeFalsy()
    expect((await request(path, 'POST', { action: 'confirm', revision: 0 })).status).toBe(409)
    const confirm = { action: 'confirm', revision: 1, draft: { ...draft, title: '不应生效' } }
    const result = (await (await request(path, 'POST', confirm)).json()) as any
    expect(result.session).toMatchObject({ novelTitle: draft.title, brief: '【人物】\n阿乔怕水\n\n【世界观】\n山城\n\n【情节】\n第一次登船' })
    expect(await (await request(path, 'POST', confirm)).json()).toEqual(result)
    expect(await first(t.db, 'SELECT visibility,chapter_count FROM novels WHERE id=$1', [result.session.novelId])).toEqual({
      visibility: 'admin',
      chapter_count: 0,
    })
    expect((await request(path, 'POST', { ...body, revision: 1 })).status).toBe(409)
  })
  it('limits author references to their session and lifetime, and reads distinct chapters', async () => {
    const path = await create()
    const plan = { keep: '嘴硬心软', avoid: '控制欲', scope: '男主', days: 7 }
    expect((await request(path, 'PATCH', { plan }, otherToken)).status).toBe(404)
    expect((await request(path, 'PATCH', { plan: { ...plan, days: -1 } })).status).toBe(422)
    expect((await request(path, 'PATCH', { plan })).status).toBe(200)
    expect(await (await request(path)).json()).toMatchObject({ session: { plan: { keep: plan.keep } } })
    await t.db.query(
      "INSERT INTO chapters(id,novel_id,title,content,sort_order,created_at) VALUES ('contrast1','novel','见面','乔安笑了',91,1),('contrast2','novel','分别','乔安哭了',92,1)",
    )
    fetchMock
      .mockResolvedValueOnce(completion('', [call('read_book', { novelId: 'novel', mode: 'scenes', query: '乔安' })]))
      .mockResolvedValueOnce(completion('按旧档案对照结果'))
    async function ask(requestId: string) {
      const turn = (await (
        await request(path + '/messages', 'POST', { requestId, content: '比较人物', selection: [{ novelId: 'novel', ordinal: 0 }] })
      ).json()) as any
      expect((await waitTask(turn.taskId)).status).toBe('completed')
      return String(fetchMock.mock.calls.at(-1)?.[1]?.body)
    }
    const prompt = await ask('contrast-1')
    for (const word of [plan.keep, plan.avoid, '乔安笑了', '乔安哭了']) expect(prompt).toContain(word)
    await t.db.query("UPDATE ai_library_sessions SET reference_plan=jsonb_set(reference_plan,'{expiresAt}','1') WHERE id=$1", [path.split('/').at(-1)])
    const expired = await ask('contrast-2')
    expect(expired).not.toContain(plan.keep)
    expect(expired).not.toContain('按旧档案对照结果')
    expect((await request(path, 'PATCH', { plan: null })).status).toBe(200)
    expect(await (await request(path)).json()).toMatchObject({ session: { plan: null } })
  })
  it('isolates standalone history, enforces read-only tools and counts two books', async () => {
    const path = await create()
    expect((await request(path, 'GET', undefined, otherToken)).status).toBe(404)
    expect((await request(root, 'GET', undefined, readerToken)).status).toBe(403)
    fetchMock
      .mockResolvedValueOnce(completion('', [call('find_books', { query: 'other-novel' })]))
      .mockResolvedValueOnce(completion('', [call('read_book', { novelId: 'other-novel', query: '转身' })]))
      .mockResolvedValueOnce(completion('两段都写到转身。'))
    const body = { content: '比较两本书', requestId: 'compare-books', selection: [{ novelId: 'novel', ordinal: 1 }] }
    const turn = (await (await request(path + '/messages', 'POST', body)).json()) as { taskId: string }
    expect(await waitTask(turn.taskId)).toMatchObject({ status: 'completed', novelId: '' })
    expect(await (await request(path + '/messages', 'POST', body)).json()).toMatchObject({ created: false })
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body)).tools.map((t: any) => t.function.name)).toEqual(['find_books', 'read_book', 'search_library'])
    const detail = (await (await request(path)).json()) as any
    expect(detail.turns[0]).toMatchObject({ tokens: '360', answer: '两段都写到转身。' })
    expect(detail.turns[0].sources.map((s: any) => s.novelId)).toEqual(['novel', 'other-novel'])
    expect((await request(path, 'PATCH', { title: '新灵感' })).status).toBe(200)
    await t.db.query('UPDATE ai_library_turns SET restricted=true WHERE task_id=$1', [turn.taskId])
    const access = vi.spyOn(await import('../services/content-access'), 'resolveContentAccess')
    access
      .mockResolvedValueOnce({ canViewRestricted: false, reason: 'not_unlocked' })
      .mockResolvedValueOnce({ canViewRestricted: false, reason: 'not_unlocked' })
    const locked = (await (await request(path)).json()) as any
    expect(locked.turns[0].sources).toEqual([])
    expect(locked.turns[0].answer).not.toContain('转身')
    const next = (await (await request(path + '/messages', 'POST', { content: '新的问题', requestId: 'next-question' })).json()) as any
    expect((await waitTask(next.taskId)).status).toBe('completed')
    access.mockRestore()
    expect(String(fetchMock.mock.calls.at(-1)?.[1]?.body)).not.toContain('两段都写到转身')
    expect((await request(path, 'DELETE')).status).toBe(200)
    expect((await request(path)).status).toBe(404)
  })
  it('keeps a conversation after its reference disappears and cancels exactly one running task', async () => {
    const path = await create()
    await t.db.query("INSERT INTO novels(id,title,created_at,updated_at) VALUES('library-example','参考样本',1,1)")
    const body = { content: '看这本书', requestId: 'library-example', selection: [{ novelId: 'library-example', ordinal: 0 }] }
    const turn = (await (await request(path + '/messages', 'POST', body)).json()) as { taskId: string }
    expect((await waitTask(turn.taskId)).status).toBe('completed')
    await t.db.query("DELETE FROM novels WHERE id='library-example'")
    expect(await (await request(path)).json()).toMatchObject({ turns: [{ question: body.content }] })
    const { beginLibrary } = await import('../services/ai/library-chat')
    const pending = await beginLibrary(t.db, 'admin', path.split('/').at(-1)!, '测试停止', 'library-cancel', [], true)
    expect((await request(path, 'DELETE')).status).toBe(409)
    expect((await request(path + '/messages', 'POST', { ...body, requestId: 'library-second' })).status).toBe(409)
    await request(path + '/cancel', 'POST', { taskId: turn.taskId })
    expect((await getAiTask(t.db, pending.taskId))?.status).toBe('queued')
    await request(path + '/cancel', 'POST', { taskId: pending.taskId })
    expect((await waitTask(pending.taskId)).status).toBe('cancelled')
    expect((await request(path, 'DELETE')).status).toBe(200)
  })
  it('can disable library access and rejects a forged write call', async () => {
    const path = await create()
    fetchMock.mockResolvedValueOnce(completion('', [call('rewrite_chapter', {})]))
    const turn = (await (await request(path + '/messages', 'POST', { content: '随便聊聊', requestId: 'no-library', useLibrary: false })).json()) as any
    expect(await waitTask(turn.taskId)).toMatchObject({ status: 'failed' })
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body)).tools).toBeUndefined()
    expect((await request(path + '/messages', 'POST', { content: '再试', requestId: 'no-library' })).status).toBe(409)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
  it('carries an author decision through all seven stages without importing outside facts or publishing', async () => {
    const path = await create()
    const ask = async (requestId: string, content: string, answer: string, selection: object[] = []) => {
      fetchMock.mockResolvedValueOnce(completion(answer))
      const receipt = await request(path + '/messages', 'POST', { content, requestId, selection, useLibrary: !!selection.length })
      expect(receipt.status).toBe(202)
      expect((await waitTask(((await receipt.json()) as { taskId: string }).taskId)).status).toBe('completed')
      const { turns } = (await (await request(path)).json()) as any
      return turns.at(-1)
    }
    expect((await ask('free-chat', '先聊聊两人重逢', '可以从犹豫写起。')).sources).toEqual([])
    await manageIndex(t.db, 'start')
    const query = '驿卒折起青铜路引'
    const original = '暮色漫过荒原。'.repeat(200) + query + '，把告别的话咽了回去。'
    const title = '听潮修表铺'
    try {
      await t.db.query("INSERT INTO novels(id,title,created_at,updated_at) VALUES('flow-source','关山',1,1)")
      await t.db.query("INSERT INTO chapters(id,novel_id,title,content,sort_order,created_at) VALUES('flow-scene','flow-source','日暮',$1,1,1)", [original])
      await runLibraryIndexBatch(t.db)
      const search = await request('/api/ai/agent/library/search', 'POST', { query, facet: 'exact' })
      const [hit] = ((await search.json()) as any).hits
      expect(hit.offset).toBeGreaterThan(0)
      const pin = { chapterId: hit.chapterId, revision: hit.revision, offset: hit.offset }
      const reading = await ask('pick-source', '这里如何停顿？', '先写动作，省去对白。', [{ novelId: hit.novelId, ordinal: 0, pin }])
      const [source] = reading.sources
      expect(source.excerpt).toContain(query)
      const notebook = path + '/notebook'
      const { id: workspaceId } = (await (await request(notebook, 'POST', { action: 'attach', title })).json()) as { id: string }
      const save = async (kind: string, content: string, extra = {}) => {
        const response = await request(notebook, 'POST', {
          action: 'save',
          workspaceId,
          revision: 0,
          usage: '项目',
          data: { kind, title: kind, state: '已确定', content, ...extra },
        })
        expect(response.status).toBe(200)
        return (await response.json()) as { id: string; revision: number }
      }
      const keep = '用停顿代替解释'
      const ref = await save('参考', keep, { scope: '重逢时', avoid: '古代官职', evidence: source.id, source: { offset: 1, endOffset: 2, label: '伪造' } })
      const { entries } = (await (await request(notebook)).json()) as import('@shared/library-notebook').Notebook
      const saved = entries.find((e) => e.id === ref.id)!.data.source!
      expect(saved).toMatchObject({ ...pin, endOffset: source.endOffset, label: expect.stringContaining(`位置 ${hit.offset + 1}–${source.endOffset}`) })
      expect(JSON.stringify(saved)).not.toContain(query)
      const fact = await save('人物', '阿遥修钟表。')
      const sample = await ask('trial-scene', '试写一句修表铺的开门声。', '铃响时，阿遥还捏着游丝。')
      const trial = await save('临时试写', sample.answer, { state: '待讨论' })
      const launch = (action: string, data: object) => request(path + '/launch', 'POST', { action, workspaceId, ...data })
      const preview = (await (await launch('preview', { title, author: '禾禾', picks: [ref, fact, trial] })).json()) as any
      expect(preview.items[0].usage).toContain(saved.label)
      expect(preview.brief).toContain('阿遥修钟表')
      expect(preview.brief).not.toContain(keep)
      expect(await first(t.db, 'SELECT id FROM novels WHERE title=$1', [title])).toBeFalsy()
      const { session } = (await (await launch('confirm', { token: preview.token })).json()) as { session: AgentSession }
      const drafts = () =>
        all<{ id: string; result: string; status: string }>(t.db, 'SELECT id,result,status FROM ai_generations WHERE novel_id=$1 ORDER BY created_at', [
          session.novelId,
        ])
      const [prior] = await drafts()
      expect(prior).toMatchObject({ result: sample.answer, status: 'draft' })
      const turn = await beginAgentTurn(t.db, 'admin', session.id, '接上试写', 'flow-write')
      const context = await resolveAgentWritingContext(
        t.db,
        { userId: 'admin', novelId: session.novelId },
        { sessionId: session.id, authorTaskId: turn.taskId },
      )
      expect(context?.writingReferences).toMatchObject([{ content: keep, usage: expect.stringContaining('古代官职') }])
      expect(context?.sources).toEqual([])
      expect(JSON.stringify(context)).not.toContain(query)
      const quote = '她抬头看了一眼。'
      fetchMock.mockResolvedValueOnce(completion('标题：齿轮\n\n窗外起了雾。' + quote + '他摘下了帽子，袖口带着雨。'.repeat(80)))
      const generated = await executeAgentTool(
        t.db,
        session,
        'generate_draft',
        {
          instruction: '写重逢',
          priorDraftId: prior!.id,
          priorDraftRevision: generationContentRevision(prior!.result),
        },
        'flow-generate',
        internalApi(),
        'admin',
        turn.taskId,
      )
      const task = await waitTask(String(generated.taskId))
      expect(task.status, task.error).toBe('completed')
      const prompt = String(fetchMock.mock.calls.at(-1)?.[1]?.body)
      expect(prompt).toContain(sample.answer)
      expect(prompt).toContain(keep)
      expect(prompt).not.toContain(query)
      await finishAgentReply(t.db, session.id, turn.taskId, '续写已保存。', 0)
      const draft = (await drafts())[1]!
      const target = { kind: 'draft' as const, id: draft.id, revision: generationContentRevision(draft.result), quote }
      const selection = { scope: 'passage' as const, ids: [], target }
      const review = await beginAgentTurn(t.db, 'admin', session.id, '只审这一句', 'flow-review', undefined, '', { ...selection, reviewOnly: true })
      fetchMock.mockResolvedValueOnce(completion('可写手里的动作。'))
      await runAgentTurn(t.db, session, review.taskId, 'admin', internalApi())
      expect((await getAiTask(t.db, review.taskId))?.status).toBe('completed')
      expect((await drafts())[1]).toEqual(draft)
      const blank = studioBlank('knowledge')
      const card = { ...blank, title: '阿遥的知情', values: { ...blank.values, character: '阿遥', information: '钥匙在柜底', state: '未知' } }
      expect((await request('/api/ai/agent/sessions/' + session.id + '/writing-studio/cards', 'POST', { card })).status).toBe(200)
      const edit = await beginAgentTurn(t.db, 'admin', session.id, '改这一句', 'flow-edit', undefined, '', selection)
      const replacement = '阿遥收起镊子，仍不知道钥匙在柜底。'
      fetchMock.mockResolvedValueOnce(completion(replacement))
      const change = await executeAgentTool(
        t.db,
        session,
        'rewrite_draft',
        {
          draftId: draft.id,
          baseRevision: target.revision,
          selectedText: quote,
          instruction: '补动作',
        },
        'flow-rewrite',
        internalApi(),
        'admin',
        edit.taskId,
      )
      const suggestion = await waitTask(String(change.taskId))
      expect(suggestion.status, suggestion.error).toBe('completed')
      expect((await readAgentArtifact(t.db, session, suggestion.id)).referenceWarnings?.join('')).toContain('知情记录')
      const action = await prepareAgentAction(t.db, session, 'apply_rewrite', suggestion.id)
      expect((await drafts())[1]).toEqual(draft)
      await finishAgentReply(t.db, session.id, edit.taskId, '请核对改动。', 0)
      expect((await confirmAgentAction(t.db, session, action.id, internalApi())).status).toBe('completed')
      expect(await drafts()).toEqual([prior, { ...draft, result: draft.result.replace(quote, replacement) }])
      expect(await all(t.db, 'SELECT id FROM chapters WHERE novel_id=$1', [session.novelId])).toEqual([])
      expect(await first(t.db, "SELECT content FROM chapters WHERE id='flow-scene'")).toEqual({ content: original })
    } finally {
      await manageIndex(t.db, 'clear', undefined, true)
      await t.db.query("DELETE FROM novels WHERE id='flow-source' OR title=$1", [title])
    }
  })
  it('launches a project from a fixed preview, rolls back failures and reopens across conversations', async () => {
    const path = await create()
    const url = path + '/notebook'
    const { id: workspaceId } = await (await request(url, 'POST', { action: 'attach', title: '渡船' })).json() as any
    async function save(kind: string, content: string, state = '已确定', old = {}) {
      const r = await request(url, 'POST', { action: 'save', workspaceId, revision: 0, ...old, usage: '项目', data: { kind, title: kind, content, state } })
      expect(r.status).toBe(200)
      return await r.json() as { id: string; revision: number }
    }
    const fact = await save('人物', '乔是船长')
    const rejected = await save('情节', '沉船', '已否决')
    const draft = await save('临时试写', '风起。', '待讨论')
    const later = await save('临时试写', '落雨。', '待讨论', draft)
    const ref = await save('参考', '短句留白')
    const launch = (action: string, input = {}, from = path) => request(from + '/launch', 'POST', { workspaceId, action, ...input })
    const catalog = await (await launch('list')).json() as any
    expect(catalog.options).toHaveLength(3)
    expect(catalog.options.find((o: any) => o.id === draft.id).versions).toEqual([2, 1])
    const long = await save('临时试写', '浪'.repeat(12001), '待讨论')
    const longPreview = await (await launch('preview', { title: '海边', author: '乔', picks: [long] })).json() as any
    expect(longPreview.warnings.join('')).toContain('12000')
    expect(longPreview.items[0].content).toHaveLength(12001)
    const input = { title: '渡船初稿', author: '阿乔', description: '河岸', picks: [fact, { ...later, version: 1 }, ref] }
    expect((await launch('preview', { ...input, picks: [rejected] })).status).toBe(409)
    const expired = await (await launch('preview', input)).json() as any
    await t.db.query('UPDATE ai_library_launches SET created_at=1 WHERE id=$1', [expired.token])
    expect((await launch('confirm', { token: expired.token })).status).toBe(409)
    const stale = await (await launch('preview', input)).json() as any
    expect(stale.brief).toContain('乔是船长')
    const updated = await save('人物', '乔是大副', '已确定', fact)
    expect((await launch('confirm', { token: stale.token })).status).toBe(409)
    input.picks[0] = updated
    const preview = await (await launch('preview', { ...input, brief: '长'.repeat(4000) })).json() as any
    expect(preview.items.map((i: any) => i.content)).toEqual(['乔是大副', '风起。', '短句留白'])
    const receipt = { token: preview.token }
    expect((await request(path + '/launch', 'POST', { workspaceId, action: 'confirm', ...receipt }, otherToken)).status).toBe(404)
    await t.db.query('ALTER TABLE ai_agent_artifacts ADD CONSTRAINT simulate_launch_failure CHECK (false) NOT VALID')
    try {
      expect((await launch('confirm', receipt)).status).toBe(500)
      expect((await t.db.query('SELECT id FROM novels WHERE title=$1', [input.title])).rows).toHaveLength(0)
    } finally {
      await t.db.query('ALTER TABLE ai_agent_artifacts DROP CONSTRAINT simulate_launch_failure')
    }
    const result = await launch('confirm', receipt)
    expect(result.status).toBe(200)
    const { session } = await result.json() as any
    const book = '/api/ai/agent/sessions/' + session.id
    expect(await (await request(book)).json()).toMatchObject({ writingReferences: [{ content: '短句留白' }], artifacts: [expect.anything()] })
    expect((await t.db.query('SELECT description,visibility,chapter_count FROM novels WHERE id=$1', [session.novelId])).rows).toEqual([
      { description: '河岸', visibility: 'admin', chapter_count: 0 },
    ])
    expect((await t.db.query('SELECT content FROM ai_agent_memories WHERE novel_id=$1', [session.novelId])).rows).toEqual([{ content: '乔是大副' }])
    expect((await t.db.query('SELECT status,result FROM ai_generations WHERE novel_id=$1', [session.novelId])).rows).toEqual([{ status: 'draft', result: '风起。' }])
    const next = root + '/' + ((await (await request(root, 'POST', { workspaceId })).json()) as any).id
    expect((await request(path, 'DELETE')).status).toBe(200)
    expect(await (await launch('confirm', receipt, next)).json()).toMatchObject({ session: { id: session.id } })
    expect((await launch('preview', input, next)).status).toBe(409)
    const setting = '春'.repeat(1000) + '夏'.repeat(1000) + '秋'.repeat(1000) + '冬'
    const extra = async (kind: string, content: string) =>
      (
        await request(next + '/notebook', 'POST', {
          action: 'save',
          workspaceId,
          revision: 0,
          usage: '项目',
          data: { kind, title: '四时' + kind, content, state: '已确定' },
        })
      ).json() as Promise<{ id: string; revision: number }>
    const seasons = await extra('世界观', setting)
    const winter = await extra('临时试写', '雪停。')
    const second = (await (
      await launch('preview', { ...input, title: '另一个渡口', brief: '岸'.repeat(4000), picks: [...input.picks, seasons, winter] }, next)
    ).json()) as any
    const another = await launch('confirm', { token: second.token }, next)
    expect(another.status).toBe(200)
    const { session: otherBook } = (await another.json()) as any
    expect((await activeAgentMemories(t.db, 'admin', otherBook.novelId)).map((entry) => entry.content).join('')).toBe('乔是大副' + setting)
    expect((await readAgentEvents(t.db, otherBook.id)).events.filter((e) => e.metadata.artifactTaskId).map((e) => e.content)).toEqual([
      expect.stringContaining('临时试写》第 1 版'),
      expect.stringContaining('四时临时试写》'),
    ])
    const fresh = await createAgentSession(t.db, 'admin', { novelId: session.novelId })
    expect(fresh.writingReferenceIds).toEqual(session.writingReferenceIds)
    const clear = await beginAgentTurn(t.db, 'admin', session.id, '暂停', 'pause-linked-card', undefined, '', { ids: [], scope: 'session' })
    await updateAiTask(t.db, clear.taskId, { status: 'completed' })
    expect(await (await request(book)).json()).toMatchObject({ writingReferences: [], projectReferences: [{ content: '短句留白' }] })
    expect(await (await request(book, 'GET', undefined, otherToken)).status).toBe(404)
    const selection = { ids: session.writingReferenceIds, scope: 'session' as const }
    const foreign = await createAgentSession(t.db, 'admin', { novelId: 'novel' })
    await expect(beginAgentTurn(t.db, 'admin', foreign.id, '跨书', 'wrong-book', undefined, '', selection)).rejects.toThrow('不可用')
    const turn = await beginAgentTurn(t.db, 'admin', fresh.id, '接着写', 'launch-writing', undefined, '', selection)
    const task = await t.db.query('SELECT params FROM ai_tasks WHERE id=$1', [turn.taskId])
    expect(JSON.parse((task.rows[0] as { params: string }).params).writingReferences).toMatchObject([{ content: '短句留白' }])
    await updateAiTask(t.db, turn.taskId, { status: 'failed', error: '中断' })
    await t.db.query('DELETE FROM ai_library_uses WHERE note_id=$1', [ref.id])
    const retry = `/api/ai/agent/sessions/${fresh.id}/tasks/${turn.taskId}/resume`
    expect((await request(retry, 'POST', { confirmModelCall: true })).status).toBe(409)
    expect(await (await request(book)).json()).toMatchObject({ writingReferences: [], projectReferences: [] })
    expect(await (await request('/api/ai/agent/sessions/' + fresh.id)).json()).toMatchObject({ writingReferences: [], projectReferences: [] })
    expect((await launch('preview', { ...input, title: ' 渡 船 初 稿 ' }, next)).status).toBe(409)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
