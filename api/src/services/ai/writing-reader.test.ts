import { studioBlank, type StudioCard } from '@shared/ai-writing-studio'
import { expect, it } from 'vitest'
import { DEFAULT_AI_SETTINGS } from './settings'
import { compileWritingPrompt } from './writing-prompt'
import { writeStagedChapter } from './staged-writing'

const cases = [
  ['直叙', '她心里难受极了。她不想叫妹妹看出来，只好找了个借口先回家。', '直说她舍不得妹妹，停在电话接通时。'],
  ['白描', '桌上两副碗筷。她收起一副，把空椅子推回桌下。', '只写吃饭，保留剔鱼刺的步骤，不解释。'],
  ['旁白', '说他小气，多少有点冤枉。我们这里的人过日子，谁家不把一分钱掰开了花呢？', '让乡亲们接着议论搭车的价钱，可以偏心。'],
  ['对白', '“几时回来的？”\n“昨儿。”\n“你娘知道？”\n“劳您先瞒着。”', '只用对白，长辈已经告诉母亲，不添旧伤。'],
  ['转场', '门开了。\n空的。\n楼下有人喊他的名字。', '下一段直接转到三天后的车站，暂不揭示喊话者。'],
  ['独白', '我怎么就没问问她呢？当时只觉得她不会走，连她买的是哪一天的票也没问。', '保留独白里的反复和迟疑，只想起问过价钱。'],
  ['日常', '“你裤子呢？”\n“穿着呢。”\n“我问你换的！”', '孩子一五一十地答，别加包袱。'],
  ['古典', '且说那店家送罢客人，回身见柜上多出一封书来，忙唤小二赶去。', '小二带书回来，店家先骂他。收信人仍不明。'],
] as const

function fixture(title: string, excerpt: string, instruction: string) {
  const context = '【前章】\n' + excerpt
  const chapterPlan = { version: 1 as const, revision: 1, updatedAt: 1, title, goal: instruction,
    characters: '', beats: instruction, ending: '', constraints: '', targetWords: 800 }
  return {
    title, kind: 'continue' as const, instruction, adaptStyle: true, context, targetWords: 800,
    writingSystemPrompt: DEFAULT_AI_SETTINGS.writingSystemPrompt,
    agentContext: { sessionId: 's', sources: [], authorMessages: [], brief: '', chapterPlan },
    continuationSnapshot: {
      version: 2 as const, contextPolicyVersion: 2 as const, context, anchorEnding: excerpt,
      anchor: { chapterId: 'c', title: '前章', sortOrder: 1 },
      profiles: { style: '', relationship: '', plot: '' }, profileSources: {}, profileRevisions: {}, profileBaseRevisions: {}, excludedProfiles: [],
      styleBaseline: { recent: [], differences: [], examples: [{ chapterId: 'c', title: '前章', revision: 1, sortOrder: 1,
        origin: '外部来源' as const, fingerprint: 'h', excerpt }] },
    },
  }
}

it.each(cases)('retains author intent through planning and body for %s', async (title, excerpt, instruction) => {
  const options = fixture(title, excerpt, instruction)
  const compiled = compileWritingPrompt(options)
  expect(compiled.plan.currentState.map(block => block.id)).toEqual(['continuation-context'])
  expect(compiled.plan.currentState[0]?.text).toBe(options.context)
  expect(compiled.plan.style.map(block => block.id)).toEqual(['chapter-style'])
  expect(compiled.system).toContain('可直接转场')
  expect(compiled.system).not.toContain('从该动作的下一步起笔')
  const lengths: number[] = []
  await writeStagedChapter({
    total: 3600, words: 800, instruction, agent: options.agentContext, style: compiled.chapterStyle, tail: options.context,
    request: { messages: [{ role: 'system', content: compiled.system }, { role: 'user', content: compiled.user }] },
    call: async (stage, { messages }) => {
      const prompt = messages.map(m => String(m.content)).join('')
      lengths.push(Array.from(prompt).length)
      expect(prompt).toContain(instruction)
      const text = stage === 'plan'
        ? '交接：承前\n视角：依原文\n知情：未变\n事件：按计划\n行动：依原文\n情绪：无\n潜台词：无\n结尾：按计划\n留白：无\n篇幅：开头=1；经过=3'
        : '标题：试读\n\n正文占位。'
      return { text, completionTokens: 180, finishReason: 'stop', promptTokens: 1, model: 'local', cost: 0, tokenUsageReported: true }
    },
  })
  expect(lengths).toHaveLength(2)
  if (process.env.PRINT_READER_AUDIT) console.log(title, ...lengths, compiled.plan.style.map(b => b.id))
})

it('keeps the growth card without making the character initiate or imposing a paragraph break', () => {
  const opts = fixture('送别', '妹妹蹲在箱子旁。', '妹妹先开口。最后保留一个长段。')
  const card: StudioCard = { ...studioBlank('voice'), id: 'v', title: '乔安', status: 'active', revision: 1,
    locked: false, origin: 'author', createdAt: 1, updatedAt: 1, values: { character: '乔安', audience: '妹妹', growth: '愿意听妹妹把话说完' } }
  const agentContext = { ...opts.agentContext, writingStudio: { cards: [card], omitted: [] },
    chapterPlan: { ...opts.agentContext.chapterPlan, characters: '乔安、妹妹', ending: '停在乔安关上抽屉的一刻。' } }
  const { user } = compileWritingPrompt({ ...opts, agentContext })
  expect(user).toContain('愿意听妹妹把话说完')
  expect(user).toContain('妹妹先开口')
  expect(user).toContain('本章停在"乔安关上抽屉"')
  expect(user).not.toMatch(/第一句相关提议|单独成段|倒数第二段/)
  const legacy = compileWritingPrompt({ ...opts, agentContext, adaptStyle: false })
  expect(legacy.user).toContain('单独成段')
  expect(legacy.user).toContain('第一句相关提议')
  expect(legacy.user).toContain('continuation-anchor-ending')
})

it('retains a distinct anchor and skips deduplication for reference-only work', () => {
  const opts = fixture(...cases[0])
  const anchorEnding = '新到的信压在桌上。'
  const compiled = compileWritingPrompt({ ...opts, continuationSnapshot: { ...opts.continuationSnapshot, anchorEnding } })
  expect(compiled.plan.currentState.find(b => b.id === 'continuation-anchor-ending')?.text).toBe(anchorEnding)
  const protectedBook = compileWritingPrompt({ ...opts, referenceOnly: true })
  expect(protectedBook.user).toContain('continuation-anchor-ending')
  expect(protectedBook.chapterStyle).toBeUndefined()
})
