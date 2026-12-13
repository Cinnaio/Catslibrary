import { expect, it } from 'vitest'
import { sceneContinuityHints } from './scene-continuity'
import { detachedPartHint, validateContinuityCheck } from './rewrite-continuity'
import { parseReview } from './writing-review'

it.each([
  ['物件', '乔宁站在那儿，白饭盒抱在手里，忽然说：', '乔宁接过白饭盒。'],
  ['物件', '她当面拆开了那封信。', '她第一次拆开那封信。'],
  ['时间', '晚上七点整，钟响了。', '她要赶今晚六点五十发车的那趟车。'],
  ['时间', '车站大钟显示19:10。', '她要赶18：50的车。'],
  ['位置', '林舟离开了厨房。', '林舟仍坐在厨房里。'],
])('suggests ordered %s excerpts without creating a finding', (kind, before, after) => {
  const draft = [before, '风吹过树梢。', after].join('\n')
  expect(sceneContinuityHints(draft)).toContainEqual({ kind, before, after })
  expect(parseReview('{"findings":[]}', draft, [], true).findings).toEqual([])
})
it('limits scene hints, respects time jumps and never stitches or invents quotes', () => {
  expect(sceneContinuityHints('她离开院子。次日清晨，她又坐在院子里。')).toEqual([])
  expect(sceneContinuityHints('她离开院子。' + '风停了。'.repeat(40) + '她仍坐在院子里。')).toEqual([])
  const draft = Array.from({ length: 100 }, (_, n) => '林舟离开院子。她坐在门口。她递给他第' + n + '封信。她接过第' + n + '封信。').join('')
  const hints = sceneContinuityHints(draft)
  expect(hints.length).toBeLessThanOrEqual(12)
  expect(hints.some(h => h.after.includes('99封信'))).toBe(true)
  expect(hints.every(h => draft.includes(h.before) && draft.includes(h.after))).toBe(true)
  expect(hints.reduce((total, h) => total + h.before.length + h.after.length, 0)).toBeLessThanOrEqual(900)
})

it('does not flag the other side of a handoff as a repeated receipt', () => {
  const draft = '乔宁接过白饭盒，试过盖子，又把白饭盒递还给乔安。乔安重新递给她。乔宁双手接过白饭盒。'
  expect(sceneContinuityHints(draft).some(h => h.after === '乔宁双手接过白饭盒。')).toBe(false)
})

it.each(['乔宁站在那儿，手里捧着白饭盒。', '乔宁把白饭盒搁在旅行袋旁边。', '乔宁把白饭盒夹在胳膊下。'])(
  'prioritizes the named recipient and whole object before a planned receipt: %s', before => {
    const ending = '乔宁接过白饭盒'
    const draft = before + '乔安拿起白饭盒。乔宁接过蓝饭盒。乔安递给她钥匙。' + ending + '。'
    expect(sceneContinuityHints(draft, ending)[0]).toEqual({ kind: '物件', before, after: ending + '。' })
  })
it.each(['乔宁把白饭盒归还给乔安。', '乔安取回白饭盒。', '次日清晨，厨房里又冒起白汽。'])('respects a state reset before the ending: %s', reset => {
  const ending = '乔宁接过白饭盒'
  const before = '乔宁手里捧着白饭盒。'
  expect(sceneContinuityHints(before + reset + ending + '。', ending)).not.toContainEqual({ kind: '物件', before, after: ending + '。' })
})

it.each([
  ['new_conflict', '拿起盖子', 'stop', '新矛盾'],
  ['unclear', '拿起盖子', 'stop', '依据不足'],
  ['pass', '来自选段外的原句', 'stop', '未完整'],
  ['pass', '拿起盖子', 'length', '未完整'],
  ['unknown', '拿起盖子', 'stop', '未完整'],
])('rejects unverified repairs (%s, %s, %s)', (status, quote, finishReason, error) => {
  const text = JSON.stringify({ status, quote, reason: '核对部件状态' })
  expect(() => validateContinuityCheck({ text, finishReason, model: 'test', promptTokens: 1, completionTokens: 1, cost: 0 },
    '她拿起盖子。')).toThrow(error)
})

it('checks a detached part only when the revision explicitly holds it separately', () => {
  const before = '乔宁接过盖子，自己扣了一次，严丝合缝。她没立刻说话。'
  const revision = '乔宁站在那儿，手里只拿着盖子，白饭盒仍在乔安手边。'
  expect(detachedPartHint(before, revision)).toBe('盖子')
  expect(detachedPartHint('他把后盖装好了。', '他只拿着后盖。')).toBe('后盖')
  expect(detachedPartHint(before, '她站在那儿，像是在等什么。')).toBeUndefined()
  expect(detachedPartHint(before, '她又掀开了它。' + revision)).toBeUndefined()
  expect(detachedPartHint(before + '她又把它取了下来。', revision)).toBeUndefined()
  expect(detachedPartHint('她接过盖子，没扣好。', revision)).toBeUndefined()
  expect(detachedPartHint('她把盖子扣上了。次日早晨。', revision)).toBeUndefined()
})
