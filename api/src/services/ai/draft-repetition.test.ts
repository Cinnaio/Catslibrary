import { expect, it } from 'vitest'
import { draftRepetitionWarning, replayedPassage } from './draft-repetition'
import { generationWritingQuality } from './generations'

const passage = '“明天开门以前，咱们还得把屋里的桌椅都搬回原位。”她把抹布拧干，搭回窗口那根竹竿上。' +
  '院子里的水已经退了，墙上留着一道浅黄的印子。小满拿指头比了一下，在那根红线下面画了个圈，写上今天的日子。'

it('locates non-overlapping replays across whitespace in Unicode character positions', () => {
  const length = Array.from(passage).length
  for (let i = 1; i <= 16; i++) {
    const text = '🌧'.repeat(i) + passage + '\r\n' + passage.replace('院子', '\n院 子')
    expect(replayedPassage(text)).toMatchObject({ first: i + 1, second: i + 1 + length, length })
    expect(draftRepetitionWarning(text)?.code).toBe('passage_replay')
  }
})

it('ignores short catchphrases, low-diversity refrains and dialogue alone', () => {
  expect(draftRepetitionWarning('“明天见。”\n'.repeat(80))).toBeUndefined()
  expect(draftRepetitionWarning('一直走。'.repeat(200))).toBeUndefined()
  expect(draftRepetitionWarning(('「' + passage.replace(/[“”]/gu, '') + '」\n').repeat(2))).toBeUndefined()
  expect(draftRepetitionWarning(passage)).toBeUndefined()
})

it('recognizes lightly edited paragraphs without treating the same setting as a replay', () => {
  const again = passage.replace('拧干', '绞干').replace('浅黄', '淡黄').replace('红线', '墨线')
  expect(draftRepetitionWarning(passage + '\n\n' + again)?.code).toBe('similar_narration')
  expect(draftRepetitionWarning(passage + '\n小满在院子里望着墙上那根红线。这回，她把所有的桌椅搬到了楼上。')).toBeUndefined()
})

it('requires three narrative reactions and multiple phrasings, and recomputes on edit', () => {
  const first = '她张了张嘴，最终什么也没说。'
  const second = '话到了嘴边，又被她咽了回去。'
  const third = '她嘴唇动了动，到底没说出别的。'
  for (const text of [first.repeat(3), first + second, first + second + '“' + third + '”'])
    expect(draftRepetitionWarning(text)).toBeUndefined()
  const quality = (text: string) => generationWritingQuality('continue', text, '{}')?.warnings
  expect(quality(first + second + third)).toMatchObject([{ code: 'similar_narration', source: 'current', message: expect.stringContaining('欲言又止') }])
  expect(quality(first + second)).toEqual([])
  expect(quality(passage.repeat(2))).toMatchObject([{ code: 'passage_replay' }])
  expect(quality(passage)).toEqual([])
})
