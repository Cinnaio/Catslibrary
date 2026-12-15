import { studioBlank, type StudioCard } from '@shared/ai-writing-studio'
import { expect, it, vi } from 'vitest'
import { AiError, type AiChatOptions, type AiChatResult } from './client'
import { chapterBudget, sceneLengths, supportsStagedWriting, writeStagedChapter, type WritingStage } from './staged-writing'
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
const chapterPlan = { version: 1 as const, revision: 1, updatedAt: 1, title: '候信', goal: '等候', characters: '我',
  beats: '去门外', ending: '听见敲门声', constraints: '不开门', targetWords: 800 }
const scene = ['1. 交接：信未拆', '2. 视角：第一人称', '3. 知情：不知来人', '4. 事件：等信', '5. 行动：我先叫住她',
  '6. 情绪：紧张到释然', '7. 潜台词：借还伞道歉', '8. 结尾：响起敲门声', '9. 留白：打开房门'].join('\n')
it('separates the opening context from the confirmed ending through recovery', async () => {
  const answers = [reply(scene, 500), reply(body, 1040, 'length'), reply(anchor + '敲了一声。', 32)]
  const call = vi.fn(async (_stage: WritingStage, _options: AiChatOptions) => answers.shift()!)
  await writeStagedChapter({ ...base, agent: { ...base.agent, chapterPlan }, tail: '我拿着信。', call })
  expect(JSON.parse(String(call.mock.calls[0]?.[1].messages.at(-1)?.content))).toMatchObject({
    previousChapterTail: '我拿着信。', chapterEnding: chapterPlan.ending, constraints: chapterPlan.constraints })
  expect(call.mock.calls[1]?.[1].messages.at(-1)?.content).toContain('指定瞬间')
  expect(call.mock.calls[2]?.[1].messages.at(-1)?.content).toContain('只补全中断的句子')
  expect(call.mock.calls[2]?.[1].messages.at(-1)?.content).toContain('不回放已写过的尝试')
})

it.each([
  ['怕她走→她收起伞→我改口留饭', '情绪参考，仅在符合原文和视角时采用：{"在意":"怕她走","触发":"她收起伞","变化":"我改口留饭"}'],
  ['怕她走→ →改口', '节奏参考："怕她走→ →改口"'],
  ['无。', '顺着原有语气写，不强加情绪转折'],
])('handles the emotional beat %s without another call', async (beat, instruction) => {
  const call = vi.fn(async (stage: WritingStage, _options: AiChatOptions) =>
    stage === 'plan' ? reply(scene.replace('紧张到释然', beat), 200) : reply(body, 500))
  await writeStagedChapter({ ...base, agent: { ...base.agent, chapterPlan }, call })
  expect(call.mock.calls.map(([stage]) => stage)).toEqual(['plan', 'body'])
  expect(call.mock.calls[0]?.[1].messages[0]?.content).toContain('人物在意的事→眼前触发的细节→选择或感受的变化')
  expect(call.mock.calls[1]?.[1].messages.at(-1)?.content).toContain(instruction)
})

it('uses accepted changes and separates future events from the current scene within the same call budget', async () => {
  const card: StudioCard = { ...studioBlank('voice'), id: 'v', title: '我', status: 'active', revision: 1,
    locked: false, origin: 'author', createdAt: 1, updatedAt: 1, values: { character: '我', audience: '妹妹', growth: '主动开口' } }
  const agent = { ...base.agent, chapterPlan, writingStudio: { cards: [card, { ...card, stale: true },
    { ...card, status: 'proposed' as const }], omitted: [] } }
  const call = vi.fn(async (stage: WritingStage, _options: AiChatOptions) => stage === 'plan' ? reply(scene, 160) : reply(body, 800))
  const answer = await writeStagedChapter({ ...base, agent, call })
  expect(answer.stages.map(s => s.accepted)).toEqual([true, true])
  expect(call.mock.calls.map(([stage, o]) => [stage, o.reasoningMode])).toEqual([['plan', 'disabled'], ['body', 'disabled']])
  expect(JSON.parse(String(call.mock.calls[0]?.[1].messages[1]?.content))).toMatchObject({
    changes: [{ person: '我', audience: '妹妹', change: '主动开口' }], characters: '我', goal: '等候' })
  const guidance = call.mock.calls[1]?.[1].messages.at(-1)?.content
  expect(guidance).toContain('节奏参考："紧张到释然"')
  expect(guidance).toContain('潜台词仅供把握分寸，不是已知事实："借还伞道歉"')
  expect(guidance).toContain('先后顺序："我先叫住她"')
  expect(String(guidance).indexOf('本场已发生的变化')).toBeGreaterThan(String(guidance).indexOf('先后顺序：'))
  expect(String(guidance).lastIndexOf(chapterPlan.ending)).toBeGreaterThan(String(guidance).indexOf('本场已发生的变化'))
  expect(guidance).toContain('整章不写："打开房门"')
  expect(guidance).not.toContain('"留白":')
  expect(answer.result.text).toBe(body)
})
it.each([brief, scene.replace('7. 潜台词：借还伞道歉\n', ''), scene.replace('5. 行动', '5. 事件'), scene.replace('6. 情绪', '7. 情绪'), scene + '\n额外说明',
  scene.replace('我先叫住她', '')])('drops malformed scene plans without losing the original prompt', async invalid => {
  const call = vi.fn(async (stage: WritingStage, _options: AiChatOptions) => stage === 'plan' ? reply(invalid, 200) : reply(body, 500))
  const result = await writeStagedChapter({ ...base, total: 3000, agent: { ...base.agent, chapterPlan }, call })
  expect(result.stages[0]?.accepted).toBe(false)
  expect(call.mock.calls[0]?.[1].reasoningMode).toBe('high')
  expect(call.mock.calls[1]?.[1].messages).toEqual(base.request.messages)
})

it('keeps explicit speech and interiority when no subtext is appropriate and bounds voice hints', async () => {
  const card: StudioCard = { ...studioBlank('voice'), id: 'v', title: '姐姐', status: 'active', revision: 1,
    locked: false, origin: 'author', createdAt: 1, updatedAt: 1,
    values: { character: '姐姐', audience: '妹妹', motivation: '留她吃饭', emotion: '直接说' } }
  const agent = { ...base.agent, chapterPlan: { ...chapterPlan, characters: '姐姐、妹妹', constraints: '直说，保留内心独白' },
    writingStudio: { cards: [{ ...card, stale: true }, { ...card, status: 'proposed' as const },
      { ...card, values: { ...card.values, audience: '同事' } },
      { ...card, values: { ...card.values, character: '路人' } }, card,
      { ...card, values: { character: '妹妹', motivation: '字'.repeat(121), emotion: '坦率' } },
      { ...card, values: { character: '妹妹', emotion: '另一个档案' } }], omitted: [] } }
  const call = vi.fn(async (stage: WritingStage, _options: AiChatOptions) =>
    stage === 'plan' ? reply(scene.replace('借还伞道歉', '无。'), 200) : reply(body, 500))
  await writeStagedChapter({ ...base, agent, call })
  const material = JSON.parse(String(call.mock.calls[0]?.[1].messages[1]?.content))
  expect(material.voices).toEqual([card.values, { character: '妹妹', emotion: '坦率' }])
  expect(material.constraints).toBe('直说，保留内心独白')
  const guidance = call.mock.calls[1]?.[1].messages.at(-1)?.content
  expect(guidance).not.toContain('潜台词')
  expect(guidance).toContain('保留作者指定的直说、心理描写')
  expect(call).toHaveBeenCalledTimes(2)
})

it('keeps the final gesture out of the emotional setup when the author specifies the exact moment', async () => {
  const call = vi.fn(async (stage: WritingStage, _options: AiChatOptions) => stage === 'plan' ? reply(scene, 210) : reply(body, 500))
  await writeStagedChapter({ ...base, agent: { ...base.agent, chapterPlan: { ...chapterPlan, ending: '停在妹妹接过饭盒的一刻。' } }, call })
  expect(call.mock.calls[0]?.[1].messages[0]?.content).toContain('只能在结尾一项写出')
  const guidance = call.mock.calls[1]?.[1].messages.at(-1)?.content
  expect(guidance).toContain('最后一句才第一次写出"妹妹接过饭盒"')
  expect(guidance).not.toContain('响起敲门声')
})

it('normalizes relative scene weights without rounding drift', () => {
  expect(sceneLengths('交接=2；遇阻=5；决定=1', 800, false)).toEqual([
    { beat: '交接', count: 200 }, { beat: '遇阻', count: 500 }, { beat: '决定', count: 100 },
  ])
  for (const words of [301, 801, 3001, 29999]) {
    const steps = sceneLengths('进门=1;找人=2;争论=7;让步=3;告别=2', words, false)!
    expect(steps.reduce((n, step) => n + step.count, 0)).toBe(words)
  }
  expect(sceneLengths('开场=1；决定=2', 800, true)?.reduce((n, step) => n + step.count, 0)).toBe(880)
  expect(sceneLengths('开场=1；决定=2', 0, false)).toBeUndefined()
})
it.each(['告别=1', '开场=0；告别=1', '开场=2；开场=3', '开场=2；不要写正文', '开场=1；告别=Infinity',
  '出门=1；找人=2；看见=3；争吵=4；试探=3；尾声=1'])('drops invalid weights but preserves valid scene checks', async line => {
  const call = vi.fn(async (stage: WritingStage, _options: AiChatOptions) =>
    stage === 'plan' ? reply(scene + '\n10. 篇幅：' + line, 200) : reply(body, 500))
  const result = await writeStagedChapter({ ...base, agent: { ...base.agent, chapterPlan }, call })
  expect(result.stages[0]?.accepted).toBe(true)
  const prompt = call.mock.calls[1]?.[1].messages.at(-1)?.content
  expect(prompt).not.toContain('篇幅参考')
  expect(prompt).not.toContain(line)
  expect(prompt).toContain('响起敲门声')
})
it('keeps a minimum distinct from a target, uses actual task length and shares the existing budget', async () => {
  const call = vi.fn(async (stage: WritingStage, _options: AiChatOptions) =>
    stage === 'plan' ? reply(scene + '\n10. 篇幅：交接=1；敲门=3', 210) : reply(body, 500))
  await writeStagedChapter({ ...base, words: 600, agent: { ...base.agent, chapterPlan, length: { kind: 'minimum', words: 600 } }, call })
  expect(call).toHaveBeenCalledTimes(2)
  expect(JSON.parse(String(call.mock.calls[0]?.[1].messages[1]?.content)).length).toEqual({ kind: 'minimum', words: 600 })
  const prompt = call.mock.calls[1]?.[1].messages.at(-1)?.content
  expect(prompt).toContain('正文至少600字')
  expect(prompt).toContain('交接约165字、敲门约495字')
  expect(prompt).toContain('可超过参考分配')
  expect(call.mock.calls[1]?.[1].maxTokens).toBeLessThanOrEqual(1800 - 210 - 256)
})
it('counts only nonblank body code points when resuming and never asks for a second full chapter', async () => {
  const text = '标题：门外\n\n' + '甲 乙😀。'.repeat(190)
  const { call, work } = runWith(reply(brief, 500), reply(text, 1040, 'length'), reply('不匹配', 32))
  expect((await work).result.text).toBe(text)
  expect(call.mock.calls[2]?.[1].messages.at(-1)?.content).toContain('距目标还差约40字')
  const full = runWith(reply(brief, 500), reply(text + '字'.repeat(40), 1040, 'length'), reply('不匹配', 32))
  await full.work
  expect(full.call.mock.calls[2]?.[1].messages.at(-1)?.content).toContain('已达到篇幅要求')
})

it('applies weights with terminal punctuation before the specified last action', async () => {
  const call = vi.fn(async (stage: WritingStage, _options: AiChatOptions) =>
    stage === 'plan' ? reply(scene + '\n10. 篇幅：答问=2；试盖=4；接下=2。', 210) : reply(body, 500))
  await writeStagedChapter({ ...base, agent: { ...base.agent, chapterPlan: { ...chapterPlan, ending: '停在妹妹接过饭盒的一刻。' } }, call })
  expect(call.mock.calls[0]?.[1].messages[0]?.content).toContain('末句动作不列入篇幅')
  const prompt = call.mock.calls[1]?.[1].messages.at(-1)?.content
  expect(prompt).toContain('答问约200字、试盖约400字、末句前的铺垫约200字')
  expect(prompt).not.toContain('接下约')
  expect(prompt).toContain('以上篇幅全部用在末句动作之前')
})

it('carries paired voices into planning and anchors the exchange without extra calls', async () => {
  const cards: StudioCard[] = ['乔安', '乔宁'].map((character, i) => ({
    ...studioBlank('voice'), id: character, title: character, status: 'active', revision: 1,
    locked: false, origin: 'author', createdAt: 1, updatedAt: 1,
    values: { character, rhythm: i ? '先说办法' : '先犹豫再问', behavior: i ? '看对方神色' : '检查是否牢靠' },
  }))
  const agent = { ...base.agent, chapterPlan: { ...chapterPlan, characters: '乔安、乔宁' }, writingStudio: { cards, omitted: [] } }
  const call = vi.fn(async (stage: WritingStage, _options: AiChatOptions) =>
    stage === 'plan' ? reply(scene, 210) : reply(body, 500))
  await writeStagedChapter({ ...base, agent, call })
  expect(call).toHaveBeenCalledTimes(2)
  expect(JSON.parse(String(call.mock.calls[0]![1].messages[1]?.content)).voices).toEqual(cards.map(card => card.values))
  expect(call.mock.calls[1]![1].messages.at(-1)?.content).toContain('不要为表现口吻强加对白')
})

it.each(['*', '＊'])('keeps a single emphasis %s inside the chapter length budget', mark => {
  const steps = sceneLengths('遇阻=2；改变主意=5' + mark + '；回应=1。', 800, false)
  expect(steps).toEqual([
    { beat: '遇阻', count: 200 }, { beat: '改变主意', count: 500, focus: true }, { beat: '回应', count: 100 },
  ])
  expect(sceneLengths('遇阻=2*；回应=1＊', 600, false)).toEqual(sceneLengths('遇阻=2；回应=1', 600, false))
})

it('connects the focus to a choice without extending the chapter or replaying the ending', async () => {
  const call = vi.fn(async (stage: WritingStage, _options: AiChatOptions) =>
    stage === 'plan' ? reply(scene + '\n10. 篇幅：试探=2；换盒=5*；接过=1', 210) : reply(body, 500))
  const agent = { ...base.agent, chapterPlan: { ...chapterPlan, ending: '停在妹妹接过饭盒的一刻。' } }
  await writeStagedChapter({ ...base, agent, call })
  expect(call).toHaveBeenCalledTimes(2)
  const guidance = call.mock.calls[1]?.[1].messages.at(-1)?.content
  expect(guidance).toContain('换盒约500字（细写人物取舍）')
  expect(guidance).toContain('保留作者指定的反复和留白')
  expect(guidance).not.toContain('接过约')
  expect(guidance).not.toContain('5*')
  expect(guidance).toContain('最后一句才第一次写出"妹妹接过饭盒"，写完即停。')
})

it('keeps a deliberate pause in the author brief ahead of generic pacing advice', async () => {
  const pace = '收信前放慢，敲门声有意重复三次。'
  const call = vi.fn(async (stage: WritingStage, _options: AiChatOptions) =>
    stage === 'plan' ? reply(scene + '\n10. 篇幅：开口=2*；等候=3', 210) : reply(body, 500))
  await writeStagedChapter({ ...base, pace, agent: { ...base.agent, chapterPlan }, call })
  expect(JSON.parse(String(call.mock.calls[0]![1].messages[1]?.content)).pace).toBe(pace)
  const guidance = String(call.mock.calls[1]![1].messages.at(-1)?.content)
  expect(guidance).toContain(pace)
  expect(guidance).not.toContain('细写人物取舍')
  expect(guidance.indexOf(pace)).toBeLessThan(guidance.lastIndexOf(chapterPlan.ending))
})

it('passes the writing instruction alongside confirmed beats and keeps pacing optional', async () => {
  const style = { mode: '续写' as const, guidance: '按原作写法' }
  const call = vi.fn(async (stage: WritingStage, _: AiChatOptions) =>
    stage === 'plan' ? reply(scene + '\n10. 篇幅：等待=2；犹豫=4*', 200) : reply(body, 500))
  await writeStagedChapter({ ...base, agent: { ...base.agent, chapterPlan }, style, instruction: '保留长段议论', call })
  const material = JSON.parse(String(call.mock.calls[0]![1].messages[1]?.content))
  expect(material).toMatchObject({ task: '保留长段议论', style })
  const prompts = JSON.stringify(call.mock.calls)
  expect(prompts).not.toMatch(/两三个短段|同一轮问答|细写人物取舍|眼前触发的细节|在放慢处写清/)
  expect(prompts).toContain('篇幅参考')
  expect(prompts).toContain('留到后文')
  expect(call).toHaveBeenCalledTimes(2)
})

it('carries a situational motive separately from established facts without requiring a plan', async () => {
  const style = { mode: '续写' as const, guidance: '沿用直叙' }
  const instruction = '乔安提议五点叫妹妹，妹妹已定闹钟，不安排妹妹改口。'
  const action = '乔安想帮忙，问车次'
  const call = vi.fn(async (stage: WritingStage, _: AiChatOptions) => stage === 'plan'
    ? reply('交接：妹妹已买票\n视角：乔安\n知情：尚不知车次\n行动：' + action + '\n结尾：闹钟拨到四点五十', 120)
    : reply('标题：早车\n\n乔安把闹钟拨到四点五十。', 40))
  await writeStagedChapter({ ...base, style, instruction, tail: '车票我买好了。', call })
  const plan = call.mock.calls[0]![1].messages
  expect(plan[0]?.content).toContain('依据不足只记行动')
  expect(JSON.parse(String(plan[1]?.content))).toMatchObject({ task: instruction, previousChapterTail: '车票我买好了。' })
  const guidance = String(call.mock.calls[1]![1].messages.at(-1)?.content)
  expect(guidance).toContain(JSON.stringify({ 人物参考: { 行动: action } }).slice(1, -1))
  expect(guidance).toContain('不能据此补写前史')
  expect(call).toHaveBeenCalledTimes(2)
})

it.each([
  ['说他小气，多少有点冤枉。', '她心里难受极了。', true, true],
  ['你怎么不早说', '她心里难受极了。', false, true],
  ['说他小气，多少有点冤枉。', '她从此恨透了他。', true, false],
  ['编造的旁白', '分析报告中的句子', false, false],
] as const)('checks narrator and emotion excerpts independently: %s / %s', async (narration, emotion, keepVoice, keepEmotion) => {
  const style = { mode: '续写' as const, guidance: '按原作写法', profile: {
    version: 1 as const, anchor: 'b', samples: [], observations: [], baseline: { recent: [], differences: [],
      examples: [{ chapterId: 'a', title: '前文', revision: 1, sortOrder: 1, origin: '外部来源' as const,
        fingerprint: 'h', excerpt: '她心里难受极了。' }] },
  } }
  const references = [
    { id: 'scene-sample-b', kind: 'published_context' as const, source: { field: 'scene_reference', chapterId: 'b' },
      text: '说他小气，多少有点冤枉。\n“你怎么不早说？”' },
    { id: 'analysis', kind: 'analysis_report' as const, text: '分析报告中的句子' },
  ]
  const call = vi.fn(async (stage: WritingStage, _: AiChatOptions) => stage === 'plan'
    ? reply(scene + '\n10. 篇幅：等待=2；犹豫=4\n叙述原句：' + narration + '\n情感原句：' + emotion, 230) : reply(body, 500))
  await writeStagedChapter({ ...base, total: 3200, agent: { ...base.agent, chapterPlan }, style, references, call })
  expect(call.mock.calls[0]![1].messages[0]?.content).toContain('视角不合或无依据就省略')
  const guidance = String(call.mock.calls[1]![1].messages.at(-1)?.content)
  expect(guidance.includes(narration)).toBe(keepVoice)
  expect(guidance.includes(emotion)).toBe(keepEmotion)
  if (keepVoice) expect(guidance).toContain('"chapterId":"b"')
  if (keepEmotion) expect(guidance).toContain('"chapterId":"a"')
  expect(guidance).toContain('篇幅参考')
  expect(call).toHaveBeenCalledTimes(2)
})

it('keeps planning and prose instructions identical when supplying only style evidence', async () => {
  const run = async (text?: string) => {
    const call = vi.fn(async (stage: WritingStage, _: AiChatOptions) => stage === 'plan' ? reply(scene, 200) : reply(body, 500))
    await writeStagedChapter({ ...base, agent: { ...base.agent, chapterPlan }, call,
      references: text ? [{ id: 'sample', kind: 'published_context', text }] : undefined })
    return call.mock.calls.map(([, opts]) => opts.messages)
  }
  const old = await run(), current = await run('故人重逢。')
  expect(current[0]![0]).toEqual(old[0]![0])
  expect(JSON.parse(String(current[0]![1]?.content)).文风参考资料[0].text).toBe('故人重逢。')
  expect(current[1]).toEqual(old[1])
})
