import { expect, it, vi } from 'vitest'
import { AiError, type AiChatOptions, type AiChatResult } from './client'
import { chapterBudget, supportsStagedWriting, writeStagedChapter, type WritingStage } from './staged-writing'
import { normalizeAiSettings } from './settings'

const brief = '1. 交接：信未拆\n2. 视角：第一人称\n3. 知情：未见收信人\n4. 结尾：门外等候'
const body = '标题：候信\n\n我拿着那封信站在门外。天色渐渐暗了，似有微雨，远处灯影一晃，我终于听见有人在门里轻轻'
const anchor = body.slice(-24)
const base = {
  request: { messages: [{ role: 'user' as const, content: '写正文' }] },
  agent: { sessionId: 's', sources: [], authorMessages: [], brief: '' },
  total: 1800, words: 800, instruction: '门外候信', tail: '',
}
function reply(text: string, completionTokens: number, finishReason = 'stop'): AiChatResult {
  return { text, completionTokens, finishReason, promptTokens: 12, model: 'deepseek-flash', cost: 0, tokenUsageReported: true }
}
function runWith(...answers: Array<AiChatResult | Error>) {
  const call = vi.fn(async (_stage: WritingStage, _options: AiChatOptions) => {
    const result = answers.shift()
    if (!result || result instanceof Error) throw result || Error('unexpected extra call')
    return result
  })
  return { call, work: writeStagedChapter({ ...base, call }) }
}
it('restricts the default to the tested endpoint and model and honors opt-out', () => {
  expect(normalizeAiSettings({}).stagedChapterEnabled).toBe(true)
  expect(normalizeAiSettings({ stagedChapterEnabled: false }).stagedChapterEnabled).toBe(false)
  const model = 'deepseek-flash'
  expect(supportsStagedWriting({ baseUrl: 'https://api.deepseek.com/v1', model })).toBe(true)
  expect(supportsStagedWriting({ baseUrl: 'https://api.deepseek.com.invalid', model })).toBe(false)
  expect(supportsStagedWriting({ baseUrl: 'https://api.deepseek.com', model: 'other' })).toBe(false)
})
it('returns unused planning tokens and accounts for a single verified join', async () => {
  const { call, work } = runWith({ ...reply(brief, 500), reasoningTokens: 350 }, reply(body, 1040, 'length'), reply(anchor + '叩了一声。', 55))
  const answer = await work
  expect(call.mock.calls.map(([stage, o]) => [stage, o.maxTokens, o.reasoningMode, o.maxAttempts])).toEqual([
    ['plan', 504, 'high', 1], ['body', 1040, 'disabled', 1], ['resume', 260, 'disabled', 1],
  ])
  expect(JSON.stringify(call.mock.calls[1]?.[1].messages)).toContain('信未拆')
  expect(answer.result).toMatchObject({ text: body + '叩了一声。', completionTokens: 1595, promptTokens: 36, reasoningTokens: 350, finishReason: 'stop' })
  expect(answer.recovery).toBe('joined')
})
it('prioritizes the body for small budgets', async () => {
  expect(chapterBudget(1800, 2000).plan).toBe(0)
  const call = vi.fn(async (_stage: WritingStage, _options: AiChatOptions) => reply(body, 300, 'length'))
  await writeStagedChapter({ ...base, total: 300, call })
  expect(call.mock.calls.map(([stage, o]) => [stage, o.maxTokens])).toEqual([['body', 300]])
})
it.each([reply(body, 500), reply(brief, 504, 'length')])('discards prose or partial plans without replaying them', async plan => {
  const { call, work } = runWith(plan, reply(body, 500))
  expect((await work).stages[0]?.accepted).toBe(false)
  expect(call.mock.calls[1]?.[1].messages).toEqual(base.request.messages)
})
it.each([{ ...reply(brief, 320), tokenUsageReported: false }, reply(brief, 1500), reply(brief, 50, 'content_filter')])('stops on uncertain or blocked planning', async plan => {
  const { call, work } = runWith(plan)
  await expect(work).rejects.toThrow('章前构思')
  expect(call).toHaveBeenCalledTimes(1)
})
it.each([reply('不匹配', 32), reply(anchor + '标题：第二章', 42), reply(anchor + '下文', 260, 'length'),
  reply(anchor + '被拦截', 80, 'safety'), new AiError('timeout', 'timeout')])('keeps the original partial draft on an unsafe join or upstream error', async tail => {
  const { work } = runWith(reply(brief, 500), reply(body, 1040, 'length'), tail)
  expect((await work).result).toMatchObject({ text: body, finishReason: 'length' })
})
it.each([reply(body, 900, 'safety'), { ...reply(body, 900, 'length'), tokenUsageReported: false }, reply(body, 1200, 'length')])('never resumes a filtered or unmetered body', async draft => {
  const { call, work } = runWith(reply(brief, 500), draft)
  await work
  expect(call).toHaveBeenCalledTimes(2)
})
it('propagates a cancellation during recovery', async () => {
  const { work } = runWith(reply(brief, 500), reply(body, 1040, 'length'), new AiError('cancelled', '停止'))
  await expect(work).rejects.toMatchObject({ code: 'cancelled' })
})

it('preserves both the body and one recovery even when planning uses its full cap', async () => {
  const { call, work } = runWith(reply('', 504, 'length'), reply(body, 1040, 'length'), reply(anchor + '敲了一下。', 32))
  const answer = await work
  expect(answer.recovery).toBe('joined')
  expect(answer.stages[0]?.accepted).toBe(false)
  expect(call.mock.calls.map(([, o]) => o.maxTokens)).toEqual([504, 1040, 256])
  expect(answer.result.completionTokens).toBeLessThanOrEqual(1800)
})
it('skips planning before cannibalizing the body or its recovery', () => {
  expect(chapterBudget(1695, 800)).toEqual({ body: 1040, plan: 0 })
  expect(chapterBudget(1696, 800)).toEqual({ body: 1040, plan: 400 })
  expect(chapterBudget(1800, 0).body).toBe(1080)
  expect(chapterBudget(300, 800)).toEqual({ body: 300, plan: 0 })
})
it('separates the opening context from the confirmed ending through recovery', async () => {
  const chapterPlan = { version: 1 as const, revision: 1, updatedAt: 1, title: '候信', goal: '等候', characters: '我',
    beats: '去门外', ending: '听见敲门声', constraints: '不开门', targetWords: 800 }
  const answers = [reply(brief, 500), reply(body, 1040, 'length'), reply(anchor + '敲了一声。', 32)]
  const call = vi.fn(async (_stage: WritingStage, _options: AiChatOptions) => answers.shift()!)
  await writeStagedChapter({ ...base, agent: { ...base.agent, chapterPlan }, tail: '我拿着信。', call })
  expect(JSON.parse(String(call.mock.calls[0]?.[1].messages.at(-1)?.content))).toMatchObject({
    previousChapterTail: '我拿着信。', chapterEnding: chapterPlan.ending, constraints: chapterPlan.constraints })
  expect(call.mock.calls[1]?.[1].messages.at(-1)?.content).toContain('指定瞬间')
  expect(call.mock.calls[2]?.[1].messages.at(-1)?.content).toContain('只补全中断的句子')
})
