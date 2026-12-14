import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
const mocks = vi.hoisted(() => ({ chat: vi.fn(), chatStream: vi.fn(), baseUrl: 'https://fixture.example' }))
vi.mock('./client', async original => ({
  ...await original<typeof import('./client')>(), ...mocks,
  isTextAiConfigured: () => true,
  textProvider: () => ({ baseUrl: mocks.baseUrl, apiKey: 'test', model: 'deepseek-flash' }),
}))
vi.mock('./settings', async original => {
  const real = await original<typeof import('./settings')>()
  return { ...real, getAiSettings: async () => ({ ...real.DEFAULT_AI_SETTINGS, writingStreamEnabled: true, writingReasoningMode: 'disabled' }) }
})
import { createTestDb, type TestDb } from '../../test/db'
import { createAiTask, getAiTask, cancelAiTask } from './tasks'
import { generateContinuationChapters, generateWriting } from './writing'
import { WRITING_PROMPT_PIPELINE_VERSION } from './writing-prompt'
import { getGenerationDetail, updateGenerationResult } from './generations'
import { parseAiTextProgress } from '@shared/ai-text-progress'
let t: TestDb
beforeAll(async () => { t = await createTestDb(); await t.applyMigrations() })
afterAll(async () => { await t.close() })
beforeEach(() => { vi.clearAllMocks(); mocks.baseUrl = 'https://fixture.example' })
afterEach(() => { vi.restoreAllMocks() })
const result = { text: '完整大纲', model: 'deepseek-flash', promptTokens: 30, completionTokens: 20, reasoningTokens: 2, cost: 0, streamed: true }
it('streams a provisional preview, then saves one complete draft with latency metadata', async () => {
  const task = await createAiTask(t.db, { userId: 'test', kind: 'write_outline' })
  mocks.chatStream.mockImplementationOnce(async (request, delta) => {
    expect(request).toMatchObject({ reasoningMode: 'disabled' })
    await delta('未完成片段')
    expect(parseAiTextProgress((await getAiTask(t.db, task.id))?.result)).toMatchObject({ preview: '未完成片段' })
    expect((await t.db.query("SELECT * FROM ai_generations WHERE params_json LIKE $1", [`%${task.id}%`])).rows).toHaveLength(0)
    return result
  })
  const saved = await generateWriting(t.db, { taskId: task.id, userId: 'test', novelId: '', kind: 'write_outline', title: '书', instruction: '生成大纲', context: '', promptPipelineVersion: 1 })
  expect(saved.generation.result).toBe('完整大纲')
  const row = (await t.db.query<{ params_json: string }>('SELECT params_json FROM ai_generations WHERE id=$1', [saved.generation.id])).rows[0]!
  expect(JSON.parse(row.params_json)).toMatchObject({ reasoningMode: 'disabled', performance: { streamed: true, firstContentMs: expect.any(Number), reasoningTokens: 2 } })
  expect((await getAiTask(t.db, task.id))?.result).toBe('')
  expect(mocks.chat).not.toHaveBeenCalled()
})
it('does not save a preview after cancellation', async () => {
  const task = await createAiTask(t.db, { userId: 'test', kind: 'write_outline' })
  mocks.chatStream.mockImplementationOnce(async (_request, delta) => {
    await cancelAiTask(t.db, task.id)
    await delta('取消后的片段')
    return result
  })
  await expect(generateWriting(t.db, { taskId: task.id, userId: 'test', novelId: '', kind: 'write_outline', title: '书', instruction: '生成大纲', context: '', promptPipelineVersion: 1 })).rejects.toMatchObject({ code: 'cancelled' })
  expect((await t.db.query("SELECT * FROM ai_generations WHERE params_json LIKE $1", [`%${task.id}%`])).rows).toHaveLength(0)
  expect((await getAiTask(t.db, task.id))?.status).toBe('cancelled')
})

it.each(['continue', 'write_chapter'] as const)('%s saves message paragraphs intact with output and result lengths', async (kind) => {
  const body = '他掏出手机。\n\n【明天见】\n\n' + '后续剧情。'.repeat(200)
  const text = `标题：雨夜来信\n\n${body}`
  mocks.chatStream.mockResolvedValueOnce({ ...result, text })
  const saved = await generateWriting(t.db, { userId: 'test', novelId: '', kind, title: '书', instruction: '写一章', profileOverrides: {}, promptPipelineVersion: 1 })
  expect(saved.generation.result).toBe(body)
  const row = (await t.db.query<{ params_json: string; result: string }>('SELECT params_json, result FROM ai_generations WHERE id=$1', [saved.generation.id])).rows[0]!
  expect(row.result).toBe(body)
  expect(JSON.parse(row.params_json)).toMatchObject({ draftTitle: '雨夜来信', performance: { outputCharacters: text.length, resultCharacters: body.length } })
  expect(JSON.parse(row.params_json)).not.toHaveProperty('chapterBoundaryTruncation')
})

it('uses the outline to strip an exact bare title without a blank line before saving', async () => {
  mocks.chatStream.mockResolvedValueOnce({ ...result, text: '雨夜来信\n他收到一条消息。' })
  const saved = await generateWriting(t.db, { userId: 'test', novelId: '', kind: 'continue', title: '书', instruction: '写一章', outlineTitle: '雨夜来信', profileOverrides: {}, promptPipelineVersion: 1 })
  expect(saved.generation.result).toBe('他收到一条消息。')
  const row = (await t.db.query<{ params_json: string }>('SELECT params_json FROM ai_generations WHERE id=$1', [saved.generation.id])).rows[0]!
  expect(JSON.parse(row.params_json)).toMatchObject({ draftTitle: '雨夜来信' })
})

it('keeps a narrative opening when only the fallback title is available', async () => {
  const text = '他收到一条消息。\n\n【明天见】\n\n他合上手机。'
  mocks.chatStream.mockResolvedValueOnce({ ...result, text })
  const saved = await generateWriting(t.db, { userId: 'test', novelId: '', kind: 'continue', title: '书', instruction: '写一章', outlineTitle: '雨夜来信', profileOverrides: {}, promptPipelineVersion: 1 })
  expect(saved.generation.result).toBe(text)
})

it('persists finish reason and recomputes quality after edits without another model call', async () => {
  mocks.chatStream.mockResolvedValueOnce({ ...result, text: `标题：雨夜来信\n\n${'正文。'.repeat(100)}`, finishReason: 'length' })
  const saved = await generateWriting(t.db, { userId: 'test', novelId: '', kind: 'continue', title: '书', instruction: '写一章', targetWords: 2000, profileOverrides: {}, promptPipelineVersion: 1 })
  expect(saved.generation.quality?.warnings.map(warning => warning.code)).toEqual(['short_chapter', 'output_limit'])
  const row = (await t.db.query<{ params_json: string }>('SELECT params_json FROM ai_generations WHERE id=$1', [saved.generation.id])).rows[0]!
  expect(JSON.parse(row.params_json)).toMatchObject({ performance: { finishReason: 'length' }, writingQuality: { finishReason: 'length' } })
  await updateGenerationResult(t.db, saved.generation.id, '补全正文。'.repeat(400))
  const edited = await getGenerationDetail(t.db, saved.generation.id)
  expect(edited?.quality).toMatchObject({ editedSinceGeneration: true, finishReason: 'length' })
  expect(edited?.quality?.warnings.map(warning => warning.code)).toEqual(['output_limit'])
  expect(mocks.chatStream).toHaveBeenCalledTimes(1)
})

it('preserves a mismatched bare title and flags it until the body is corrected', async () => {
  const text = '一个一个词\n他收到一条消息。'
  mocks.chatStream.mockResolvedValueOnce({ ...result, text, finishReason: 'stop' })
  const saved = await generateWriting(t.db, { userId: 'test', novelId: '', kind: 'continue', title: '书', instruction: '写一章', outlineTitle: '一个词一个词', profileOverrides: {}, promptPipelineVersion: 1 })
  expect(saved.generation.result).toBe(text)
  expect(saved.generation.quality?.warnings.map(warning => warning.code)).toEqual(['title_format'])
  await updateGenerationResult(t.db, saved.generation.id, '他收到一条消息。')
  expect((await getGenerationDetail(t.db, saved.generation.id))?.quality?.warnings).toEqual([])
})

it('retains the whole mixed response and flags a cutoff without flagging first-person narrative', async () => {
  const text = '让我仔细分析任务要求。\n\n关键要求：保持第三人称。\n\n正文草稿：\n\n标题：雨夜来信\n\n他走了几步。\n\n第2章 次日\n\n我又重新写'
  mocks.chatStream.mockResolvedValueOnce({ ...result, text, finishReason: 'length' })
  const saved = await generateWriting(t.db, { userId: 'test', novelId: '', kind: 'continue', title: '书', instruction: '写一章', profileOverrides: {}, promptPipelineVersion: 1 })
  expect(saved.generation.result).toBe(text)
  expect(saved.generation.quality?.warnings.map(warning => warning.code)).toEqual(['output_limit', 'writing_process'])
  await updateGenerationResult(t.db, saved.generation.id, '我仔细看了看信。\n\n“让我重新读一遍。”我说。')
  expect((await getGenerationDetail(t.db, saved.generation.id))?.quality?.warnings.map(warning => warning.code)).toEqual(['output_limit'])
})

it.each([1, WRITING_PROMPT_PIPELINE_VERSION])('passes the plot after a message to the next chapter, excluding archived overflow (pipeline %s)', async (promptPipelineVersion) => {
  const body = `${'他等着回信。'.repeat(40)}\n\n【明天见】\n\n他已把钥匙交给沈月。`
  mocks.chatStream
    .mockResolvedValueOnce({ ...result, text: `标题：雨夜来信\n\n${body}\n\n第2章 越界\n\n越界哨兵不得进入上下文。` })
    .mockImplementationOnce(async (request) => {
      const messages = request.messages.map((message: { content: string }) => message.content).join('\n')
      expect(messages).toContain('他已把钥匙交给沈月。')
      expect(messages).not.toContain('越界哨兵不得进入上下文。')
      return { ...result, text: '标题：次日清晨\n\n第二章正常续写。' }
    })
  const batch = await generateContinuationChapters(t.db, {
    userId: 'test', novelId: '', title: '书', instruction: '继续写两章', context: '起点剧情。',
    chapterCount: 2, profileOverrides: {}, promptPipelineVersion,
  })
  expect(batch.generations.map((generation) => generation.result)).toEqual([body, '第二章正常续写。'])
  expect(mocks.chatStream).toHaveBeenCalledTimes(2)
})

it.each([
  { kept: 1500, next: 400, large: true },
  { kept: 10, next: 30, large: true },
  { kept: 1500, next: 30, large: false },
])('retains original output for boundary truncation, warning only when large ($kept/$next)', async ({ kept, next, large }) => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const body = '甲'.repeat(kept)
  const text = `标题：雨夜来信\n\n${body}\n\n第2章 次日\n\n${'乙'.repeat(next)}`
  mocks.chatStream.mockResolvedValueOnce({ ...result, text })
  const saved = await generateWriting(t.db, { userId: 'test', novelId: '', kind: 'continue', title: '书', instruction: '写一章', profileOverrides: {}, promptPipelineVersion: 1 })
  expect(saved.generation.result).toBe(body)
  const row = (await t.db.query<{ params_json: string; result: string }>('SELECT params_json, result FROM ai_generations WHERE id=$1', [saved.generation.id])).rows[0]!
  expect(row.result).toBe(body)
  const removedCharacters = '\n\n第2章 次日\n\n'.length + next
  expect(JSON.parse(row.params_json)).toMatchObject({
    chapterBoundaryTruncation: { originalText: text, originalBodyCharacters: kept + removedCharacters, removedCharacters, large },
    performance: { outputCharacters: text.length, resultCharacters: body.length },
  })
  if (large) {
    expect(warn).toHaveBeenCalledExactlyOnceWith('[ai-writing] large chapter boundary truncation; original output retained', {
      generationId: saved.generation.id, originalBodyCharacters: kept + removedCharacters, removedCharacters,
    })
    expect(JSON.stringify(warn.mock.calls)).not.toContain('雨夜来信')
    expect(JSON.stringify(warn.mock.calls)).not.toContain(body)
  } else expect(warn).not.toHaveBeenCalled()
})

it('records the paid plan but never starts the body after cancellation', async () => {
  mocks.baseUrl = 'https://api.deepseek.com'
  const task = await createAiTask(t.db, { userId: 'test', kind: 'continue' })
  mocks.chat.mockImplementationOnce(async options => {
    expect(options).toMatchObject({ reasoningMode: 'high', maxAttempts: 1, stream: false })
    await cancelAiTask(t.db, task.id)
    return { ...result, tokenUsageReported: true, finishReason: 'stop' }
  })
  await expect(generateWriting(t.db, {
    taskId: task.id, userId: 'test', novelId: '', kind: 'continue', title: '书', instruction: '写一章', targetWords: 800,
    agentContext: { sessionId: 'sample', brief: '', sources: [], authorMessages: [] },
  })).rejects.toMatchObject({ code: 'cancelled' })
  expect(mocks.chatStream).not.toHaveBeenCalled()
  expect((await t.db.query('SELECT generation_type FROM ai_usage WHERE task_id=$1', [task.id])).rows)
    .toEqual([{ generation_type: 'continue_plan' }])
  expect((await t.db.query('SELECT id FROM ai_generations WHERE params_json LIKE $1', ['%' + task.id + '%'])).rows).toHaveLength(0)
})

it.each(['general', 'restricted', 'unknown'])('selects prose guidance from the server rating %s', async rating => {
  await t.db.query('INSERT INTO novels (id,title,content_rating,created_at,updated_at) VALUES ($1,$1,$1,1,1)', [rating])
  mocks.chatStream.mockResolvedValueOnce({ ...result, text: '标题：故乡\n\n桥上站着个人。' })
  await generateWriting(t.db, { userId: 'test', novelId: rating, kind: 'write_chapter', title: '书', instruction: '写故乡' })
  expect(mocks.chatStream.mock.calls[0]![0].messages[0].content.includes('新作以作者')).toBe(rating === 'general')
})
