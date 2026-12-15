import { expect, it } from 'vitest'
import { compileWritingPrompt } from './writing-prompt'
import { buildStyleProfile } from './writing-style'
import type { ContinuationSnapshotV1 } from './writing'
import type { WritingAnalysisReference } from '@shared/novel-analysis'

const context = '【旧日】\n截断处\n我问。\n“好。”\n“明天再来。”\n\n【今日】\n清早。\n他从南街一直走到北街。\n他从北街一直走到南街。\n他一整天都在城里转悠。'
const snapshot: ContinuationSnapshotV1 = {
  version: 2, contextPolicyVersion: 2, context, anchor: { chapterId: 'b', title: '今日', sortOrder: 2 },
  contextChapters: ['旧日', '今日'].map((title, i) => ({ id: i ? 'b' : 'a', title, revision: 4, fingerprint: 'hash' })),
  profiles: { style: '', plot: '', relationship: '' }, profileSources: {}, profileBaseRevisions: {}, profileRevisions: {}, excludedProfiles: [],
}
const options = { adaptStyle: true, title: '书', kind: 'continue' as const, context, continuationSnapshot: snapshot,
  instruction: '直接写感受', writingSystemPrompt: '写作', agentContext: { sessionId: 's', sources: [], authorMessages: [], brief: '' } }

it('distinguishes new prose, a new chapter in an established work and continuation', () => {
  const prose = compileWritingPrompt(options)
  expect(prose.chapterStyle?.mode).toBe('续写')
  expect(prose.system + prose.user).not.toMatch(/在改变人物选择的那一刻放慢|用人物可见的细节收住|用一两句完成/)
  expect(prose.user).toContain('直接写感受')
  expect(prose.system).toContain('先辨清谁在讲、谁在想、谁在说')
  expect(prose.system).toContain('人物可以各有打算，也可以坦率配合')
  expect(prose.system).toContain('意图、试探和猜测不能代替已经完成的事')
  expect(compileWritingPrompt({ ...options, adaptStyle: false }).system).not.toContain('人物可以各有打算')
  expect(compileWritingPrompt({ ...options, kind: 'write_chapter' }).chapterStyle?.mode).toBe('已有作品新章')
  const fresh = compileWritingPrompt({ ...options, kind: 'write_chapter', context: '', continuationSnapshot: undefined })
  expect(fresh.chapterStyle?.mode).toBe('新作')
  expect(fresh.chapterStyle?.profile).toBeUndefined()
  expect(fresh.system).not.toContain('先辨清谁在讲')
  expect(compileWritingPrompt({ ...options, kind: 'write_outline' }).chapterStyle).toBeUndefined()
})

it('preserves contrasting chapter samples with revisions and refreshes from the new snapshot only', () => {
  const profile = buildStyleProfile(snapshot)!
  expect(profile.samples).toMatchObject([
    { chapterId: 'a', paragraphs: 3, medianLength: 4, quotedParagraphs: 2, revision: 4 },
    { chapterId: 'b', paragraphs: 3, medianLength: 11, quotedParagraphs: 0, ending: '他一整天都在城里转悠。' },
  ])
  const other = { ...snapshot, context: context.replace('城里', '乡下') }
  expect(buildStyleProfile(other)?.samples[1]?.ending).toContain('乡下')
  const compiled = compileWritingPrompt({ ...options, batchDrafts: [{ index: 1, text: '未采纳的稿件。' }] })
  expect(JSON.parse(compiled.plan.style.find(b => b.id === 'chapter-style')!.text)).toEqual(profile)
  expect(compiled.chapterStyle?.profile).toEqual(profile)
  expect(compileWritingPrompt({ ...options, context: context + '临时文本' }).chapterStyle?.profile).toBeUndefined()
})

it('does not invent chapter attribution when samples are short or ambiguous', () => {
  for (const text of ['【旧日】\n短。\n\n【今日】\n一句。', context + '\n\n【今日】\n重复', context.slice(3)])
    expect(buildStyleProfile({ ...snapshot, context: text })).toBeUndefined()
})

it('keeps traceable report interpretations separate, including a contrary example', () => {
  const report: WritingAnalysisReference = {
    id: 'report', revision: 3, edited: true, kind: 'style', startChapter: { id: 'a', title: '旧日' }, endChapter: { id: 'b', title: '今日' },
    content: '旧日用对白推进[[S1]]\n今日对白极少[[S2]]\n虚构视角[[S8]]\n没有来源的议论',
    sources: ['a', 'b'].map((chapterId, i) => ({ id: 'S' + (i + 1), chapterId, chapterTitle: chapterId,
      chapterOrdinal: i + 1, part: 1, offset: 0, endOffset: 10, revision: 'rev' })),
  }
  const profile = buildStyleProfile({ ...snapshot, analysisReferences: [report] })!
  expect(profile.observations).toMatchObject([{ chapterId: 'a', revision: 3, aspect: '人物' }, { chapterId: 'b', part: 1 }])
  expect(buildStyleProfile({ ...snapshot, analysisReferences: [{ ...report, kind: 'plot' }] })?.observations).toEqual([])
})

it.each(['default', 'fictional_nonconsent'] as const)('only adds reference data for %s without overriding the original rules', consentRuleTier => {
  const contentPreferences = { version: 1 as const, adultContentMode: 'explicit' as const, adultCharactersConfirmed: true,
    intimacyWeight: 'high' as const, consentRuleTier }
  const scene = { chapterId: 'x', title: '往事', text: '故人重逢。', start: 0, end: 5, fingerprint: 'rev', matches: ['重逢'] }
  const opts = { ...options, contentPreferences }
  const before = compileWritingPrompt({ ...opts, continuationSnapshot: { ...snapshot, contextChapters: [] } })
  const next = compileWritingPrompt({ ...opts, continuationSnapshot: { ...snapshot, sceneReferences: [[scene], []] } })
  expect(next.system).toBe(before.system)
  expect(next.operatorPromptRemoved).toEqual(before.operatorPromptRemoved)
  expect(next.plan.chapterTask).toEqual(before.plan.chapterTask)
  expect(next.chapterStyle).toBeUndefined()
  expect(next.planningReferences?.map(b => b.id)).toEqual(['chapter-style', 'scene-sample-x'])
  expect(next.user).toContain('故人重逢。')
  expect(compileWritingPrompt({ ...opts, batchIndex: 2, continuationSnapshot: { ...snapshot, sceneReferences: [[scene], []] } }).user).not.toContain('故人重逢。')
  expect(compileWritingPrompt({ ...opts, context: '临时文本' }).planningReferences).toBeUndefined()
})

it.each([
  ['轻松日常', '“你裤子呢？”\n“穿着呢。”\n“我问你换的！”'],
  ['直白叙述', '她心里难受极了。她不想叫妹妹看出来，只好找了个借口先回家。'],
  ['心理独白', '我怎么就没问问她呢？当时只觉得她不会走，连她买的是哪一天的票也没问。'],
  ['古典叙事', '且说那店家送罢客人，回身见柜上多出一封书来，忙唤小二赶去。'],
  ['快节奏', '门开了。\n空的。\n楼下有人喊他的名字。'],
  ['克制白描', '桌上两副碗筷。她收起一副，把空椅子推回桌下。'],
  ['旁白议论', '说他小气，多少有点冤枉。我们这里的人过日子，谁家不把一分钱掰开了花呢？'],
  ['对白推进', '“几时回来的？”\n“昨儿。”\n“你娘知道？”\n“劳您先瞒着。”'],
])('keeps the %s sample distinct from recent generated prose and permits author changes', (_, excerpt) => {
  const baseline = {
    recent: snapshot.contextChapters!.map(c => ({ chapterId: c.id, origin: 'AI发布' as const })),
    examples: [{ chapterId: 'early', title: '起点', revision: 1, sortOrder: 0, origin: '外部来源' as const, fingerprint: 'hash', excerpt }],
    differences: ['近期段落偏短'],
  }
  const compiled = compileWritingPrompt({ ...options, instruction: '这章改由妹妹叙述',
    continuationSnapshot: { ...snapshot, styleBaseline: baseline } })
  expect(compiled.chapterStyle?.profile?.baseline?.examples[0]?.excerpt).toBe(excerpt)
  expect(compiled.chapterStyle?.profile?.samples).toEqual([])
  expect(compiled.plan.style.some(b => b.text.includes('北街'))).toBe(false)
  expect(compiled.user).toContain('北街')
  expect(compiled.user).toContain('这章改由妹妹叙述')
  expect(compiled.system).toContain('以作者最新指定的写法和有意变化为先')
  expect(compiled.system).not.toMatch(/用人物可见的细节收住|放慢处写清|两三个短段/)
})
