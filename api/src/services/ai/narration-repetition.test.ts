import { it, expect } from 'vitest'
import { repetitionHints, isNarrationExcerpt } from './narration-repetition'

const a = { id: 'a', chapterId: '1', text: '她张了张嘴，最终什么也没说。' }
const b = { id: 'b', chapterId: '2', text: '话到了嘴边，又被她咽了回去。' }
const draft = '她嘴唇动了动，到底没说出别的。'
it('matches distinct paraphrases in separate chapters with exact evidence', () => {
  expect(repetitionHints(draft, [a, b])).toEqual([{ pattern: '欲言又止', draftQuote: draft,
    evidence: [{ sourceId: a.id, quote: a.text }, { sourceId: b.id, quote: b.text }] }])
})
it('skips dialogue, ambiguous excerpts, reports and repeated retrieval of one chapter', () => {
  for (const other of [{ ...b, text: '“我记得。' + b.text + '”' }, { ...b, text: b.text.repeat(2) },
    { ...b, chapterId: a.chapterId }, { id: 'report', text: b.text }])
    expect(repetitionHints(draft, [a, other])).toEqual([])
  expect(repetitionHints('「' + draft + '」', [a, b])).toEqual([])
  expect(isNarrationExcerpt('老梁说：“慢慢来。”', '慢慢来。')).toBe(false)
})
it('bounds input hints and leaves the draft untouched', () => {
  const text = '他移开了视线。她捏着衣角，指节发白。他强撑着笑。她没有回答，只是转身离开。'
  const hints = repetitionHints(text, [{ ...a, text }, { ...b, text }])
  expect(hints).toHaveLength(3)
  expect(hints.every(h => h.evidence.length === 2 && text.includes(h.draftQuote))).toBe(true)
})
