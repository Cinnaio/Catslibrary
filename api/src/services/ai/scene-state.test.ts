import { expect, it } from 'vitest'
import { createSceneState } from './scene-state'
import { sceneContinuityHints } from './scene-continuity'

const gap = '他们又核了一笔账。'.repeat(50)
const storage = '她拧了一把，擦干手，从柜里把白饭盒拿出来，搁进最下面一格。'
const shelf = '架子最上层放着两只旧饭盒，蓝的，白的，并排搁着，像一直搁在那儿似的。'

it('keeps the last evidenced placement over a long omission and a passing recollection', () => {
  const draft = storage + gap + '这神情她见过，小时候乔宁非要自己系鞋带。' + shelf
  expect(sceneContinuityHints(draft)).toContainEqual({ kind: '物件', before: storage, after: shelf })
  expect(sceneContinuityHints(draft.replace(storage, ''))).toEqual([])
  expect(sceneContinuityHints(storage + gap + '第二天清早。' + shelf)).toEqual([])
})

it('separates condition, possession, location and objects without treating a mention as a move', () => {
  const state = createSceneState('乔安、乔宁')
  state.observe(storage)
  state.observe('乔安把白饭盒扣紧。')
  state.observe('乔宁把蓝饭盒放在架子上。')
  state.observe('乔安站在后厨门口。')
  const initial = state.entries()
  expect(initial.map(x => x.action)).toEqual(['搁进', '扣紧', '放在', '站在'])
  for (const text of ['“乔宁把白饭盒拿走。”', '乔安打算把白饭盒放在桌上。', '她没把蓝饭盒拿走。', shelf]) state.observe(text)
  expect(state.entries()).toEqual(initial)
  state.observe('乔宁接过白饭盒。')
  expect(state.entries().map(x => x.action)).toEqual(['扣紧', '放在', '站在', '接过'])
  expect(state.entries().at(-1)?.quote).toBe('乔宁接过白饭盒。')
})

it('updates a moved object before checking later claims and never reuses old draft evidence', () => {
  const move = '乔宁把白饭盒放回架子上。'
  const after = '白饭盒仍在柜子里。'
  const hints = sceneContinuityHints(storage + move + gap + after)
  expect(hints).toContainEqual({ kind: '物件', before: move, after })
  expect(hints.some(h => h.before === storage && h.after === after)).toBe(false)
  expect(sceneContinuityHints(after)).toEqual([])
})

it('links named departures across a long gap and respects an explicit return', () => {
  const before = '陈冬离开了店铺。', after = '陈冬仍坐在柜台边。'
  const hints = (middle: string) => sceneContinuityHints(before + gap + middle + after, undefined, '陈冬、沈棠')
  expect(hints('沈棠坐在柜台边。')).toContainEqual({ kind: '位置', before, after })
  expect(hints('陈冬回到了店里。')).toEqual([])
  expect(sceneContinuityHints('风铃响了一声，门在他身后合上。陈冬走到门口又转回来。')).toHaveLength(1)
})

it('keeps explicit returns and handoffs from becoming duplicate receipts', () => {
  const state = createSceneState('林舟、沈月')
  state.observe('林舟把钥匙交给沈月。')
  expect(state.observe('沈月接过钥匙。')).toEqual([])
  expect(state.entries().at(-1)?.subject).toBe('钥匙')
  state.reset()
  expect(state.entries()).toEqual([])
})

it('bounds memory and shares the original excerpt budget', () => {
  const state = createSceneState()
  let draft = ''
  for (let i = 0; i < 80; i++) {
    const subject = '信封' + String.fromCharCode(0x4e00 + i)
    const quote = '她把' + subject + '放在桌上。'
    state.observe(quote)
    draft += quote + gap + subject + '还在书包里。'
  }
  expect(state.entries()).toHaveLength(64)
  const hints = sceneContinuityHints(draft)
  expect(hints.length).toBeGreaterThan(0)
  expect(hints.length).toBeLessThanOrEqual(12)
  expect(hints.reduce((n,h) => n + h.before.length + h.after.length, 0)).toBeLessThanOrEqual(900)
})

it('compares explicit object locations even if no subject performs the action on screen', () => {
  const before = '红账本锁在抽屉里。', after = '红账本放在柜台上。'
  expect(sceneContinuityHints(before + gap + after)).toContainEqual({ kind: '物件', before, after })
})
