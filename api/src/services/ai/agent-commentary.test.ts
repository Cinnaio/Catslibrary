import { expect, it } from 'vitest'
import { trackExecution } from './agent-execution'
import { clearActivity } from './task-events'
import { commentaryStream } from './agent-commentary'

it('omits repeated public commentary across tool rounds without hiding new findings', () => {
  const id = 'commentary-repeat'
  const execution = trackExecution(id)
  try {
    execution.announce('我先核对称呼。')
    execution.step('阅读相关章节')
    execution.announce('前一章里两人已经改口。')
    execution.announce('我先核对 称呼！')
    expect(execution.finish().commentary).toEqual([
      { afterStep: 0, text: '我先核对称呼。' },
      { afterStep: 1, text: '前一章里两人已经改口。' },
    ])
  } finally { clearActivity(id) }
})

it.each([
  ['【进度】我先对照上一版。\r\n\n她回来了。', '她回来了。', ['我先对照上一版。']],
  ['【第一章】雨\n【进度】这是原文', '【第一章】雨\n【进度】这是原文', []],
  ['【进度】我先查书。', '', ['我先查书。']],
  ['【进度】' + '词'.repeat(250) + '\n正文', '正文', []],
  ['【进度】<private>\n正文', '正文', []],
  ['【进度】说明\n【进度】重复\n正文', '正文', ['说明']],
  ['【进', '【进', []],
] as const)('separates public progress at any chunk boundary (%#)', (input, expected, notes) => {
  for (let i = 0; i <= input.length; i++) {
    const seen: string[] = []
    const parse = commentaryStream(note => seen.push(note))
    expect(parse(input.slice(0, i)) + parse(input.slice(i)) + parse('', true)).toBe(expected)
    expect(seen).toEqual(notes)
  }
})
