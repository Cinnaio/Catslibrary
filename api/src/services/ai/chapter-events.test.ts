import { expect, it } from 'vitest'
import { chapterEventWarnings } from './chapter-events'
import { generationContentRevision, generationWritingQuality } from './generations'

const plan = { version: 1, characters: '乔安、乔宁', beats: '乔宁拿出自己已买的车票。乔安把抽屉锁上。', ending: '停在乔宁接过白饭盒的一刻。' }
const body = '乔宁从口袋里摸出个信封，放在桌上，推过去。信封没封口，露出车票的一角。乔安把抽屉锁上。乔宁接过白饭盒。'
const check = (text: string, beats = '', ending = plan.ending) => chapterEventWarnings(text, { ...plan, beats, ending })

it('checks the current draft against the original plan without changing delivery status', () => {
  const params = JSON.stringify({ agentChapterPlan: plan, writingQuality: { originalRevision: generationContentRevision(body) } })
  expect(generationWritingQuality('continue', body, params)?.warnings).toEqual([])
  const edited = generationWritingQuality('write_chapter', '乔安把抽屉锁上。乔宁接过白饭盒。她出了门。', params)!
  expect(edited.editedSinceGeneration).toBe(true)
  expect(edited.warnings.map(w => w.code)).toEqual(['ending_overrun', 'event_unconfirmed'])
  expect(edited.warnings[1]?.message).toContain('乔宁拿出自己已买的车票')
  expect(edited.warnings.every(w => w.source === 'current')).toBe(true)
  expect(generationWritingQuality('continue', body, params)?.warnings).toEqual([])
  expect(generationWritingQuality('continue', '旧稿。', '{}')?.warnings).toEqual([])
  expect(generationWritingQuality('summary', '未写。', params)).toBeUndefined()
})

it.each(['乔宁打算接过白饭盒。', '乔宁没接过白饭盒。', '“乔宁接过白饭盒。”她念道。', '乔安接过白饭盒。', '乔宁接过蓝饭盒。'])(
  'does not mark a proposed, negated, quoted or different handoff complete: %s', text => {
    expect(check(text)).toMatchObject([{ code: 'event_unconfirmed' }])
  })

it.each(['乔宁接过白饭盒，她抬起头。', '乔宁接过白饭盒后转身出门。', '乔宁接过白饭盒。\n“谢谢。”',
  '乔宁伸手接过去。白盒到了她手里，她翻过来看了看。', '乔宁接过白饭盒。她回过头。乔宁接过白饭盒。'])(
  'checks material after the first handoff: %s', text => {
    expect(check(text)).toMatchObject([{ code: 'ending_overrun' }])
  })

it('keeps alternative wording, quoted mentions and final punctuation out of overrun checks', () => {
  expect(check('“乔宁接过白饭盒。”她念道。乔宁终于接过了那只白饭盒。')).toEqual([])
  expect(check('乔宁接过白饭盒……\n')).toEqual([])
  expect(check('乔宁没有接过白饭盒。乔宁接过白饭盒。')).toEqual([])
  expect(check('乔宁看着盒子。', '如果赶不上车，乔宁拿出车票。乔安不打开信封。下章乔安把抽屉锁上。', '保持留白。')).toEqual([])
})

it('distinguishes a final agreement from subsequent execution and allows attribution', () => {
  const beats = '最后停在同意的那句话。'
  expect(check('“那就这么办。”沈棠说。', beats, '窗仍卡着。')).toEqual([])
  expect(check('“那就这么办。”沈棠说。她开始搬凳子。', beats, '窗仍卡着。')).toMatchObject([{ code: 'ending_overrun' }])
  expect(check('“那就这么办。”沈棠说。她开始搬凳子。', '', '商量如何关窗。')).toEqual([])
})

it('does not treat an unrelated action on a nearby object as a required event', () => {
  expect(check('乔安打开门。信封还摆在桌上。', '乔安打开信封。', '')).toMatchObject([{ code: 'event_unconfirmed' }])
  expect(check('乔安把信封撕开了。', '乔安拆开信封。', '')).toEqual([])
  expect(check('乔安收好信。', '乔安打开门锁。乔宁拿出车票。乔安拆开信封。', '')).toHaveLength(1)
  expect(chapterEventWarnings('正文。', { ...plan, ending: 1 })).toEqual([])
})

it('catches a pickup immediately before the same receipt but keeps different objects and actors separate', () => {
  const end = '乔宁接过白饭盒。'
  expect(check('乔宁伸手，把白饭盒从案板上拿起来。' + end)[0]?.message).toContain('重复交接')
  for (const prior of ['乔宁拿起蓝饭盒。', '乔安拿起白饭盒。', '乔宁拿起白饭盒的盖子。', '乔宁想把白饭盒拿起来。'])
    expect(check(prior + end)).toEqual([])
  expect(check('“那就这么办。”她又说了几句。', '不要停在同意的那句话。', '')).toEqual([])
})
