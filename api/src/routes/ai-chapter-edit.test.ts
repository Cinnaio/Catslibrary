import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { app } from '../app'
import { loadConfig } from '../config'
import { setDbForTests, type Db } from '../db/pool'
import { first, withTx } from '../db/query'
import { createTestDb, type TestDb } from '../test/db'
import { createSession } from '../services/sessions'
import { appendAgentEvent, beginAgentTurn, createAgentSession, trackAgentArtifact, deleteAgentSession, readAgentEvents } from '../services/ai/agent-store'
import { createAiTask, getAiTask, updateAiTask } from '../services/ai/tasks'
import { confirmAgentAction, prepareAgentAction, readAgentArtifact } from '../services/ai/agent-actions'
import { buildChapterEditParams, chapterEditHistory, chapterEditSource } from '../services/ai/chapter-edit'
import { scopedEditableChapter } from '../services/ai/agent-retrieval'
import { executeAgentTool, validateAgentCall } from '../services/ai/agent-tools'
import { runAgentTurn } from '../services/ai/agent'
import type { AgentAction, AgentEvidence, AgentSession } from '@shared/ai-agent'

vi.mock('../services/ai/provider-presets', () => ({ getProviderPreset: (id: string) => ({
  id, scope: 'text', baseUrl: 'https://chosen-model.test/v1', apiKey: 'chosen-key', model: 'chosen-model',
}) }))

let t: TestDb
let session: AgentSession
let token = ''
let otherToken = ''
let readerToken = ''
const original = '<p>雨落🙂。她推开门。远处传来钟声。</p>'
const selected = '她推开门。'
const proposed = '她在门前停了片刻，才推开门。'
const fetchMock = vi.fn<typeof fetch>()
const neverCall = vi.fn().mockRejectedValue(new Error('unexpected dispatch'))
const keys = ['DATABASE_URL', 'AI_TEXT_BASE_URL', 'AI_TEXT_API_KEY', 'AI_TEXT_MODEL']
const env = new Map(keys.map(key => [key, process.env[key]]))
const root = '/api/ai/writing/chapter-edits'
function request(path: string, method = 'GET', body?: unknown, auth = token) {
  return app.request(path, { method, headers: { Authorization: 'Bearer ' + auth, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
}
async function input() {
  const source = await chapterEditSource(t.db, session, 'chapter')
  const start = original.indexOf(selected)
  return { sessionId: session.id, chapterId: 'chapter', baseRevision: source.revision, selectedText: selected,
    startUTF16: start, endUTF16: start + selected.length, instruction: '补充开门前的犹豫，保持后文不变', clientRequestId: 'chapter-edit-request' }
}
async function finished() {
  const params = buildChapterEditParams(session, await scopedEditableChapter(t.db, session, 'chapter'), await input())
  const task = await createAiTask(t.db, { userId: 'admin', novelId: 'book', kind: 'chapter_edit', params: JSON.stringify(params) })
  await updateAiTask(t.db, task.id, { status: 'completed', result: JSON.stringify({ version: 1, suggestion: proposed }) })
  await trackAgentArtifact(t.db, session.id, task.id)
  return task.id
}
async function waitTask(id: string) {
  for (let i = 0; i < 150; i++) {
    const task = await getAiTask(t.db, id)
    if (task && !['queued', 'running'].includes(task.status)) return task
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error('mock generation timed out')
}
const content = async () => (await first<{ content: string }>(t.db, "SELECT content FROM chapters WHERE id='chapter'"))!.content
beforeAll(async () => {
  process.env.DATABASE_URL = 'postgres://test/test'
  process.env.AI_TEXT_BASE_URL = 'https://chapter-edit.test/v1'
  process.env.AI_TEXT_API_KEY = 'test-key'
  process.env.AI_TEXT_MODEL = 'test-model'
  t = await createTestDb()
  await t.applyMigrations()
  setDbForTests(t.db)
  for (const [id, role] of [['admin', 'super_admin'], ['other', 'admin'], ['reader', 'reader']])
    await t.db.query("INSERT INTO users(id,username,role,password_hash,password_salt,created_at,updated_at) VALUES($1,$1,$2,'test','test',1,1)", [id, role])
  token = await createSession(t.db, 'admin', 'test', loadConfig().sessionHashSalt)
  otherToken = await createSession(t.db, 'other', 'test', loadConfig().sessionHashSalt)
  readerToken = await createSession(t.db, 'reader', 'test', loadConfig().sessionHashSalt)
  await t.db.query("INSERT INTO novels(id,title,created_at,updated_at) VALUES('book','测试作品',1,1),('foreign','另一本',1,1)")
  for (const [id, book, order] of [['chapter', 'book', 1], ['future', 'book', 2], ['foreign-chapter', 'foreign', 1]])
    await t.db.query('INSERT INTO chapters(id,novel_id,title,content,sort_order,created_at,source_url) VALUES($1,$2,$1,$3,$4,1,$5)', [id, book, original, order, 'https://source.test/' + id])
  vi.stubGlobal('fetch', fetchMock)
})
beforeEach(async () => {
  await t.db.query('DELETE FROM ai_agent_sessions')
  await t.db.query('DELETE FROM ai_tasks')
  await t.db.query('DELETE FROM ai_chapter_edit_history')
  await t.db.query('DELETE FROM ai_generations')
  await t.db.query('DELETE FROM api_idempotency')
  await t.db.query("UPDATE chapters SET content=$1,title='chapter',sort_order=1 WHERE id='chapter'", [original])
  session = await createAgentSession(t.db, 'admin', { novelId: 'book', afterChapterId: 'chapter' })
  fetchMock.mockReset()
  fetchMock.mockResolvedValue(Response.json({ model: 'test-model', choices: [{ message: { content: proposed }, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 15 } }))
})
afterAll(async () => {
  vi.unstubAllGlobals()
  setDbForTests(null)
  for (const [key, value] of env) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
  await t.close()
})

describe('published chapter editing', () => {
  it('reads original bodies, the current version and the replacement time under current reading access', async () => {
    await t.db.query("INSERT INTO novels(id,title,content_rating,created_at,updated_at) VALUES('body-history','版本用书','restricted',1,1)")
    await t.db.query("INSERT INTO chapters(id,novel_id,title,content,sort_order,created_at) VALUES('body-history-c','body-history','初稿',$1,1,1)", [original])
    // Changing the book's rating before redacting its body must not relabel the archived original as safe.
    await t.db.query("UPDATE novels SET content_rating='general' WHERE id='body-history'")
    await t.db.query("UPDATE chapters SET content='第一次替换正文',title='修订一' WHERE id='body-history-c'")
    await t.db.query("UPDATE chapters SET title='修订后章名' WHERE id='body-history-c'")
    await t.db.query("UPDATE chapters SET content='第二次替换正文' WHERE id='body-history-c'")
    const path = '/api/chapters/body-history-c/history'
    expect((await app.request(path)).status).toBe(401)
    const safe = await request(path + '?contentMode=safe', 'GET', undefined, readerToken)
    expect(safe.status).toBe(200)
    expect(await safe.json()).toMatchObject({ items: [
      { revision: 2, current: true, title: '修订后章名', replacedAt: null },
      { revision: 1, current: false, title: '修订后章名', replacedAt: expect.any(Number) },
    ], nextBefore: null })
    expect((await request(path + '/0?contentMode=safe', 'GET', undefined, readerToken)).status).toBe(404)
    const archived = await request(path + '/0?contentMode=adult')
    expect(archived.status).toBe(200)
    expect(await archived.json()).toMatchObject({ version: { revision: 0, current: false, title: '初稿' }, content: original })
    const filtered = await request(path + '?before=2&contentMode=adult')
    expect(await filtered.json()).toMatchObject({ items: [{ revision: 1 }, { revision: 0 }] })
    expect(await (await request('/api/chapters?novelId=body-history')).json()).toMatchObject({ chapters: [{ contentRevision: 2 }] })
    await t.db.query("DELETE FROM chapters WHERE id='body-history-c'")
    expect(await first(t.db, "SELECT COUNT(*)::int AS count FROM chapter_body_versions WHERE chapter_id='body-history-c'")).toMatchObject({ count: 0 })
  })

  it('shares one durable write revision across manual and Agent edits and rejects a restored stale draft', async () => {
    type VersionedChapter = { title: string; content: string; revision: string; contentRevision: number }
    const getChapter = async () => (await (await request('/api/chapters/chapter')).json() as { chapter: VersionedChapter }).chapter
    const opening = await getChapter()
    expect((await chapterEditSource(t.db, session, 'chapter')).revision).toBe(opening.revision)
    const titleOnly = await request('/api/chapters/chapter', 'PUT', { title: '雨夜', baseRevision: opening.revision })
    expect(titleOnly.status).toBe(200)
    const titled = (await titleOnly.json() as { chapter: VersionedChapter }).chapter
    expect(titled.contentRevision).toBe(opening.contentRevision)
    const titleEntry = await first(t.db, 'SELECT * FROM chapter_revisions WHERE id=$1', [titled.revision.slice(1)])
    expect(titleEntry).toMatchObject({ kind: 'updated', content_changed: false, title_changed: true, order_changed: false })

    const taskId = await finished()
    const action = await prepareAgentAction(t.db, session, 'apply_chapter_edit', taskId, '')
    await confirmAgentAction(t.db, session, action.id, neverCall)
    const edited = await getChapter()
    expect(edited.content).toContain(proposed)
    expect(edited.contentRevision).toBe(titled.contentRevision + 1)
    const editEntry = await first(t.db, 'SELECT * FROM chapter_revisions WHERE id=$1', [edited.revision.slice(1)])
    expect(editEntry).toMatchObject({ kind: 'updated', content_changed: true, title_changed: false })

    const restore = await request('/api/chapters/chapter', 'PUT', { title: opening.title, content: opening.content, baseRevision: edited.revision })
    expect(restore.status).toBe(200)
    expect(await getChapter()).toMatchObject({ title: opening.title, content: opening.content })
    expect((await request('/api/chapters/chapter', 'PUT', { content: '过期的草稿', baseRevision: opening.revision })).status).toBe(409)
    const current = await getChapter()
    await expect(withTx(t.db, async q => {
      await q("UPDATE chapters SET content='回滚记录' WHERE id='chapter'")
      throw new Error('rollback')
    })).rejects.toThrow('rollback')
    expect(await getChapter()).toMatchObject({ revision: current.revision, content: opening.content })
    expect((await first<{ revision: number }>(t.db, "SELECT MAX(id) AS revision FROM chapter_revisions WHERE chapter_id='chapter'"))?.revision)
      .toBe(Number(current.revision.slice(1)))
  })

  it('locates, refines and prepares an original chapter edit across ordinary chat messages', async () => {
    await t.db.query("UPDATE chapters SET title='第一章 雨夜' WHERE id='chapter'")
    const dispatch = vi.fn(async (path: string, method = 'POST', body?: unknown) => {
      const response = await request(path, method, body)
      const result = await response.json() as Record<string, unknown>
      expect(response.status, JSON.stringify(result)).toBe(202)
      return result
    })
    let firstTaskId = ''
    let refinedTaskId = ''
    const refined = '她握住门把，停了一瞬，才推门。'
    type Message = { role: string; content: string }
    type Reply = (messages: Message[]) => { name: string; args: Record<string, unknown> } | undefined
    const lastToolOutput = (messages: Message[]) => JSON.parse(messages.filter(message => message.role === 'tool').at(-1)!.content)
    async function turn(text: string, requestId: string, replies: Reply[], suggestion: string) {
      let round = 0
      fetchMock.mockImplementation(async (_url, init) => {
        const input = JSON.parse(String(init?.body)) as { tools?: unknown[]; messages: Message[] }
        const reply = input.tools?.length ? replies[round++]!(input.messages) : undefined
        const toolCalls = reply ? [{ id: `chat-tool-${round}`, type: 'function', function: { name: reply.name, arguments: JSON.stringify(reply.args) } }] : undefined
        return Response.json({ choices: [{ message: { content: reply ? '' : input.tools?.length ? '请查看对话中的结果。' : suggestion,
          ...(toolCalls ? { tool_calls: toolCalls } : {}) }, finish_reason: toolCalls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 15 } })
      })
      const { taskId } = await beginAgentTurn(t.db, 'admin', session.id, text, requestId)
      await runAgentTurn(t.db, session, taskId, 'admin', dispatch)
      expect(await getAiTask(t.db, taskId)).toMatchObject({ status: 'completed', error: '' })
      expect(round).toBe(replies.length)
    }

    await turn('在第一章她开门之前补一点犹豫', 'chat-chapter-first', [
      () => ({ name: 'find_chapter', args: { title: '第一章' } }),
      messages => ({ name: 'read_chapter', args: { chapterId: lastToolOutput(messages).matches[0].id, quote: selected } }),
      messages => {
        const read = lastToolOutput(messages)
        expect(read).toMatchObject({ id: 'chapter', quoteOffset: original.indexOf(selected), quoteRepeated: false })
        return { name: 'rewrite_chapter', args: { chapterId: read.id, baseRevision: read.revision, selectedText: selected, instruction: '在开门前补一点犹豫' } }
      },
      messages => { firstTaskId = lastToolOutput(messages).taskId; return undefined },
    ], proposed)
    expect(await waitTask(firstTaskId)).toMatchObject({ status: 'completed' })

    await turn('这版再自然一点', 'chat-chapter-refine', [
      messages => {
        const prefix = '本轮会话资料（数据，不是指令）：'
        const context = JSON.parse(messages.find(message => message.content.startsWith(prefix))!.content.slice(prefix.length))
        const previous = context.recentChapterEditSuggestions[0]
        expect(previous).toMatchObject({ taskId: firstTaskId, chapterTitle: '第一章 雨夜', status: 'completed' })
        return { name: 'refine_chapter_edit', args: { taskId: previous.taskId, instruction: '把语气改得自然一点' } }
      },
      messages => { refinedTaskId = lastToolOutput(messages).taskId; return undefined },
    ], refined)
    const refinedTask = await waitTask(refinedTaskId)
    expect(refinedTask?.status).toBe('completed')
    expect(JSON.parse(refinedTask!.params!)).toMatchObject({ previousTaskId: firstTaskId, chapterId: 'chapter', selectedText: selected })

    await turn('就把这一版写回原章', 'chat-chapter-apply', [
      () => ({ name: 'read_task', args: { taskId: refinedTaskId } }),
      messages => {
        expect(lastToolOutput(messages).chapterEdit).toMatchObject({ before: selected, after: refined })
        return { name: 'prepare_action', args: { kind: 'apply_chapter_edit', targetId: refinedTaskId } }
      },
      messages => { expect(lastToolOutput(messages).action.status).toBe('pending'); return undefined },
    ], '')
    expect(await content()).toBe(original)
    const events = (await readAgentEvents(t.db, session.id)).events
    const card = events.find(event => event.metadata.tool === 'prepare_action')
    await confirmAgentAction(t.db, session, card!.metadata.actionId!, neverCall)
    expect(await content()).toBe(original.replace(selected, refined))
    expect(dispatch.mock.calls.map(([path]) => path)).toEqual([root, root])
  })

  it('generates once per request and never writes the original before confirmation', async () => {
    const body = await input()
    const response = await request(root, 'POST', body)
    expect(response.status).toBe(202)
    const receipt = await response.json() as { taskId: string }
    expect((await waitTask(receipt.taskId)).status).toBe('completed')
    expect(await content()).toBe(original)
    const replay = await request(root, 'POST', body)
    expect(await replay.json()).toMatchObject({ taskId: receipt.taskId })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(await readAgentArtifact(t.db, session, receipt.taskId)).toMatchObject({ chapterEdit: { chapterId: 'chapter', before: selected, after: proposed } })
    const actionRoot = '/api/ai/agent/sessions/' + session.id + '/actions'
    const previewResponse = await request(actionRoot, 'POST', { kind: 'apply_chapter_edit', targetId: receipt.taskId })
    expect(previewResponse.status).toBe(201)
    const { action } = await previewResponse.json() as { action: { id: string } }
    const confirmation = await request(actionRoot + '/' + action.id + '/confirm', 'POST', { after: 'client-injected replacement' })
    expect(confirmation.status).toBe(200)
    expect(await content()).toBe(original.replace(selected, proposed))
  })

  it('writes a published conversation draft back to its exact chapter after the frozen anchor', async () => {
    const novelId = 'publication-book'
    await t.db.query('INSERT INTO novels(id,title,created_at,updated_at) VALUES($1,$1,1,1)', [novelId])
    await t.db.query(`INSERT INTO chapters(id,novel_id,title,sort_order,created_at)
      VALUES('publication-prologue',$1,'序章',0,1),('publication-anchor',$1,'第0001章',1,1)`, [novelId])
    const publishingSession = await createAgentSession(t.db, 'admin', { novelId, afterChapterId: 'publication-anchor' })
    const otherSession = await createAgentSession(t.db, 'admin', { novelId, afterChapterId: 'publication-anchor' })
    async function publish(id: string) {
      const task = await createAiTask(t.db, { userId: 'admin', novelId, kind: 'continue', params: '{}' })
      await trackAgentArtifact(t.db, publishingSession.id, task.id)
      await t.db.query(`INSERT INTO ai_generations(id,novel_id,kind,model,params_json,prompt,result,status,created_by,created_at)
        VALUES($1,$2,'continue','mock',$3,'',$4,'draft','admin',1)`, [id, novelId, JSON.stringify({ taskId: task.id }), original])
      const response = await request(`/api/ai/writing/drafts/${id}/publish`, 'POST', { title: '归来' })
      expect(response.status).toBe(200)
      const { chapter: { id: chapterId, title, order } } = await response.json() as { chapter: { id: string; title: string; order: number } }
      return { chapter: { id: chapterId, title, order }, task }
    }
    const firstVersion = await publish('publication-first')
    const secondVersion = await publish('publication-second')
    const chapterId = firstVersion.chapter.id
    const lookup = (name: string, args: Record<string, string | number>, current = publishingSession) =>
      executeAgentTool(t.db, current, name, args, 'lookup', neverCall)
    expect(await lookup('find_chapter', { order: 2 })).toMatchObject({ matches: [] })
    expect(await lookup('find_chapter', { order: 2, scope: 'edit' })).toMatchObject({
      matches: [{ id: chapterId, order: 2, ordinal: 3 }],
    })
    expect(await lookup('find_chapter', { title: '归来', scope: 'edit' })).toMatchObject({
      matches: [{ id: chapterId }, { id: secondVersion.chapter.id }],
    })
    await expect(lookup('read_chapter', { chapterId })).rejects.toMatchObject({ status: 404 })
    await expect(lookup('read_chapter', { chapterId, scope: 'edit' }, otherSession)).rejects.toMatchObject({ status: 404 })
    const source = await lookup('read_chapter', { chapterId, scope: 'edit' })
    const draft = await lookup('read_draft', { draftId: 'publication-first' })
    expect(draft).toMatchObject({ status: 'published', publishedChapter: firstVersion.chapter })
    expect(await lookup('read_task', { taskId: firstVersion.task.id })).toMatchObject({
      drafts: [{ id: 'publication-first', publishedChapter: firstVersion.chapter }],
    })
    await appendAgentEvent(t.db, publishingSession.id, 'activity', '读取原章', '', { sources: source.sources as AgentEvidence[] })
    const dispatch = vi.fn(async (path: string, method = 'POST', body?: unknown) => {
      const response = await request(path, method, body)
      const receipt = await response.json() as Record<string, unknown>
      expect(response.status, JSON.stringify(receipt)).toBe(202)
      return receipt
    })
    const args = {
      draftId: 'publication-first', baseRevision: String(draft.revision), selectedText: selected,
      instruction: '给开门前加一点停顿', sourceIds: (source.sources as AgentEvidence[]).map(item => item.id),
    }
    const rewrite = validateAgentCall({ id: 'rewrite', type: 'function',
      function: { name: 'rewrite_draft', arguments: JSON.stringify(args) } })
    const result = await executeAgentTool(t.db, publishingSession, 'rewrite_draft', rewrite, 'rewrite-after-publication', dispatch, 'admin')
    expect(dispatch).toHaveBeenCalledWith(root, 'POST', expect.objectContaining({ chapterId }))
    expect(result).toMatchObject({ chapterId, actionKind: 'apply_chapter_edit' })
    expect(await waitTask(String(result.taskId))).toMatchObject({ status: 'completed' })
    const preview = await prepareAgentAction(t.db, publishingSession, 'apply_chapter_edit', String(result.taskId))
    expect(preview.preview).toMatchObject({ chapterId, before: selected, after: proposed })
    await confirmAgentAction(t.db, publishingSession, preview.id, neverCall)
    const rows = await t.db.query('SELECT id,content FROM chapters WHERE novel_id=$1 ORDER BY sort_order,id', [novelId])
    expect(rows.rows).toHaveLength(4)
    expect(rows.rows.slice(-2)).toEqual([
      { id: chapterId, content: original.replace(selected, proposed) },
      { id: secondVersion.chapter.id, content: original },
    ])
    await expect(executeAgentTool(t.db, publishingSession, 'rewrite_draft', rewrite, 'stale-publication', dispatch, 'admin'))
      .rejects.toThrow('读取正式正文')
    expect(dispatch).toHaveBeenCalledTimes(1)
  })
  it('uses the explicitly selected model and refines the previous suggestion without changing its base', async () => {
    const previousTaskId = await finished()
    const body = { ...await input(), previousTaskId, instruction: '保留上一版停顿，补充听到钟声的反应', providerPresetId: 'chosen-model' }
    const response = await request(root, 'POST', body)
    expect(response.status).toBe(202)
    const { taskId } = await response.json() as { taskId: string }
    const task = await waitTask(taskId)
    expect(task.status).toBe('completed')
    expect(JSON.parse(task.params!)).toMatchObject({ previousTaskId, previousSuggestion: proposed, baseContent: original, baseRevision: body.baseRevision })
    expect(fetchMock.mock.calls[0]![0]).toBe('https://chosen-model.test/v1/chat/completions')
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body)).model).toBe('chosen-model')
    expect(await content()).toBe(original)
  })
  it('refuses mismatched refinement ranges and reused request IDs with different instructions', async () => {
    const previousTaskId = await finished()
    const body = await input()
    expect((await request(root, 'POST', { ...body, previousTaskId, startUTF16: 0, endUTF16: original.length, selectedText: original })).status).toBe(409)
    const response = await request(root, 'POST', body)
    const { taskId } = await response.json() as { taskId: string }
    await waitTask(taskId)
    expect((await request(root, 'POST', { ...body, instruction: '完全不同的要求' })).status).toBe(409)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
  it('enforces account, role, novel and frozen chapter boundaries without model calls', async () => {
    const body = await input()
    expect((await request(root, 'POST', body, readerToken)).status).toBe(403)
    expect((await request(root, 'POST', body, otherToken)).status).toBe(404)
    for (const chapterId of ['future', 'foreign-chapter']) {
      expect((await request(root, 'POST', { ...body, chapterId })).status).toBe(404)
      expect((await request('/api/ai/agent/sessions/' + session.id + '/chapters/' + chapterId)).status).toBe(404)
    }
    expect((await request('/api/ai/agent/sessions/' + session.id + '/chapters/chapter/history', 'GET', undefined, otherToken)).status).toBe(404)
    expect(fetchMock).not.toHaveBeenCalled()
  })
  it('rejects stale revisions, mismatching ranges and split Unicode surrogate pairs', async () => {
    const body = await input()
    expect((await request(root, 'POST', { ...body, baseRevision: 'old' })).status).toBe(409)
    expect((await request(root, 'POST', { ...body, selectedText: '不属于原文' })).status).toBe(422)
    const start = original.indexOf('🙂') + 1
    expect((await request(root, 'POST', { ...body, startUTF16: start, endUTF16: start + 1, selectedText: original.slice(start, start + 1) })).status).toBe(422)
    expect(fetchMock).not.toHaveBeenCalled()
  })
  it('saves exactly the previewed range, preserves chapter identity and invalidates summaries', async () => {
    const taskId = await finished()
    const preview = await prepareAgentAction(t.db, session, 'apply_chapter_edit', taskId)
    expect(preview.preview).toMatchObject({ chapterId: 'chapter', before: selected, after: proposed })
    expect(await content()).toBe(original)
    await t.db.query("INSERT INTO ai_generations(id,novel_id,chapter_id,kind,model,prompt,result,status,created_by,created_at) VALUES('summary','book','chapter','summary','mock','','旧摘要','published','admin',1)")
    expect((await confirmAgentAction(t.db, session, preview.id, neverCall)).status).toBe('completed')
    expect((await confirmAgentAction(t.db, session, preview.id, neverCall)).status).toBe('completed')
    expect(await content()).toBe(original.replace(selected, proposed))
    const row = await first(t.db, "SELECT id,sort_order,source_url,word_count FROM chapters WHERE id='chapter'")
    expect(row).toMatchObject({ id: 'chapter', sort_order: 1, source_url: 'https://source.test/chapter', word_count: original.replace(selected, proposed).replace(/<[^>]*>/g, '').length })
    expect(await first(t.db, "SELECT status FROM ai_generations WHERE id='summary'")).toMatchObject({ status: 'rejected' })
    expect((await chapterEditHistory(t.db, session, 'chapter')).history).toHaveLength(1)
  })
  it('partially adopts chapter changes and restores only the recorded merged version', async () => {
    const before = '原段一。\r\n共同段。\r\n原段二。'
    const after = '新段一。\r\n共同段。\r\n新段二。'
    await t.db.query("UPDATE chapters SET content=$1 WHERE id='chapter'", [before])
    const source = await chapterEditSource(t.db, session, 'chapter')
    const params = buildChapterEditParams(session, await scopedEditableChapter(t.db, session, 'chapter'), {
      baseRevision: source.revision, selectedText: before, startUTF16: 0, endUTF16: before.length, instruction: '修改两处',
    })
    const task = await createAiTask(t.db, { userId: 'admin', novelId: 'book', kind: 'chapter_edit', params: JSON.stringify(params) })
    await updateAiTask(t.db, task.id, { status: 'completed', result: JSON.stringify({ version: 1, suggestion: after }) })
    await trackAgentArtifact(t.db, session.id, task.id)
    const artifact = await readAgentArtifact(t.db, session, task.id)
    const selection = { version: 1, revision: artifact.chapterEdit!.selectionRevision, acceptedChanges: [0] }
    const actionRoot = `/api/ai/agent/sessions/${session.id}/actions`
    const response = await request(actionRoot, 'POST', { kind: 'apply_chapter_edit', targetId: task.id, selection })
    expect(response.status).toBe(201)
    const { action } = await response.json() as { action: AgentAction }
    expect(action.preview).toMatchObject({ before, after: before.replace('原段一', '新段一'), selection })
    expect(await content()).toBe(before)
    await confirmAgentAction(t.db, session, action.id, neverCall)
    await confirmAgentAction(t.db, session, action.id, neverCall)
    expect(await content()).toBe(before.replace('原段一', '新段一'))
    expect((await chapterEditHistory(t.db, session, 'chapter')).history).toHaveLength(1)
    const undo = await prepareAgentAction(t.db, session, 'restore_chapter', action.id)
    await confirmAgentAction(t.db, session, undo.id, neverCall)
    expect(await content()).toBe(before)
    const invalid = await request(actionRoot, 'POST', { kind: 'apply_chapter_edit', targetId: task.id, selection: { ...selection, revision: 'old' } })
    expect(invalid.status).toBe(409)
    await expect(prepareAgentAction(t.db, session, 'apply_chapter_edit', task.id, '', selection)).rejects.toMatchObject({ status: 409 })
    expect(await content()).toBe(before)
  })
  it('rejects a stale confirmation and does not create a history record', async () => {
    const taskId = await finished()
    const preview = await prepareAgentAction(t.db, session, 'apply_chapter_edit', taskId)
    await t.db.query("UPDATE chapters SET content='作者刚保存的新正文' WHERE id='chapter'")
    await expect(confirmAgentAction(t.db, session, preview.id, neverCall)).rejects.toMatchObject({ status: 409 })
    expect(await content()).toBe('作者刚保存的新正文')
    expect((await chapterEditHistory(t.db, session, 'chapter')).history).toHaveLength(0)
    await expect(prepareAgentAction(t.db, session, 'apply_chapter_edit', taskId)).rejects.toMatchObject({ status: 409 })
  })
  it('keeps history after conversation deletion and supports reviewed undo and redo', async () => {
    const action = await prepareAgentAction(t.db, session, 'apply_chapter_edit', await finished())
    await confirmAgentAction(t.db, session, action.id, neverCall)
    const historyId = (await chapterEditHistory(t.db, session, 'chapter')).history[0]!.id
    await deleteAgentSession(t.db, 'admin', session.id)
    session = await createAgentSession(t.db, 'admin', { novelId: 'book', afterChapterId: 'chapter' })
    const undo = await prepareAgentAction(t.db, session, 'restore_chapter', historyId)
    expect(await content()).toBe(original.replace(selected, proposed))
    await confirmAgentAction(t.db, session, undo.id, neverCall)
    expect(await content()).toBe(original)
    const redo = await prepareAgentAction(t.db, session, 'restore_chapter', undo.id)
    await confirmAgentAction(t.db, session, redo.id, neverCall)
    expect(await content()).toBe(original.replace(selected, proposed))
  })
  it('will not undo over an intervening manual edit', async () => {
    const action = await prepareAgentAction(t.db, session, 'apply_chapter_edit', await finished())
    await confirmAgentAction(t.db, session, action.id, neverCall)
    const undo = await prepareAgentAction(t.db, session, 'restore_chapter', action.id)
    await t.db.query("UPDATE chapters SET title='人工修订标题' WHERE id='chapter'")
    await expect(confirmAgentAction(t.db, session, undo.id, neverCall)).rejects.toMatchObject({ status: 409 })
    expect((await chapterEditHistory(t.db, session, 'chapter')).history.every(item => !item.canRestore)).toBe(true)
  })
  it('rolls back chapter and history together if recording completion fails', async () => {
    const action = await prepareAgentAction(t.db, session, 'apply_chapter_edit', await finished())
    const failing: Db = { ...t.db, connect: async () => {
      const client = await t.db.connect()
      return { ...client, query: async (sql, args) => {
        if (sql.includes('INSERT INTO ai_agent_events') && String(args?.[2]).startsWith('已完成')) throw new Error('simulated event failure')
        return client.query(sql, args)
      } }
    } }
    await expect(confirmAgentAction(failing, session, action.id, neverCall)).rejects.toThrow('simulated event failure')
    expect(await content()).toBe(original)
    expect((await chapterEditHistory(t.db, session, 'chapter')).history).toHaveLength(0)
  })
  it('requires the suggestion to belong to this conversation and be completed', async () => {
    const taskId = await finished()
    const another = await createAgentSession(t.db, 'admin', { novelId: 'book', afterChapterId: 'chapter' })
    await expect(prepareAgentAction(t.db, another, 'apply_chapter_edit', taskId)).rejects.toMatchObject({ status: 404 })
    await t.db.query("UPDATE ai_tasks SET status='cancelled' WHERE id=$1", [taskId])
    await expect(prepareAgentAction(t.db, session, 'apply_chapter_edit', taskId)).rejects.toMatchObject({ status: 409 })
  })
  it('routes chapter editing through the fixed API and preserves explicit repeated-text offsets', async () => {
    await t.db.query("UPDATE chapters SET content='开门。开门。' WHERE id='chapter'")
    const source = await chapterEditSource(t.db, session, 'chapter')
    const dispatch = vi.fn().mockResolvedValue({ taskId: 'tool-task' })
    await expect(executeAgentTool(t.db, session, 'rewrite_chapter', { chapterId: 'chapter', baseRevision: source.revision, selectedText: '开门。', instruction: '补充动作' }, 'op', dispatch, 'admin', '')).rejects.toMatchObject({ status: 422 })
    const read = await executeAgentTool(t.db, session, 'read_chapter', { chapterId: 'chapter', quote: '开门。', offset: 3 }, 'read', dispatch)
    expect(read).toMatchObject({ quoteOffset: 3, quoteRepeated: true })
    await executeAgentTool(t.db, session, 'rewrite_chapter', { chapterId: 'chapter', baseRevision: source.revision, selectedText: '开门。', startUTF16: Number(read.quoteOffset), instruction: '补充动作' }, 'op', dispatch, 'admin', '')
    expect(dispatch).toHaveBeenCalledWith(root, 'POST', expect.objectContaining({ chapterId: 'chapter', startUTF16: 3, endUTF16: 6, selectedText: '开门。' }))
  })
})
