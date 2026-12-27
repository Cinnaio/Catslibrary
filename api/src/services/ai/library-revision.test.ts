import { expect, it } from 'vitest'
import { libraryRevision } from './library-revision'

const original = '门外传来脚步声。她站在窗边，攥着那封信。'.repeat(40)
const answer = { role: 'assistant' as const, content: original }
const question = (content: string) => ({ role: 'user' as const, content })
const check = (content: string) => libraryRevision([answer, question(content)], original)

it('recognizes brief feedback and removes older repeated drafts without dropping author input', () => {
  const latest = question('可以 更紧张嘛')
  const first = question('写一段')
  const feedback = question('再紧张一点')
  const revision = libraryRevision([first, { ...answer }, feedback, answer, latest], original)!
  expect(revision.history).toEqual([first, feedback, answer, latest])
  expect(revision.repeats(original)).toBe(true)
  expect(revision.repeats(original.replaceAll('。', '！'))).toBe(true)
  expect(revision.canPreview(original.slice(0, 200))).toBe(false)
  const fresh = '电梯停了。楼道里没有人。'.repeat(40)
  expect(revision.canPreview(fresh)).toBe(true)
  expect(revision.repeats(fresh)).toBe(false)
})

it('keeps targeted edits, verbatim requests and unavailable history outside broad checks', () => {
  const limited = check('只改第一句')!
  expect(limited.repeats(original)).toBe(true)
  expect(limited.repeats(original.replace('门外', '窗外'))).toBe(false)
  expect(check('不够清楚，原样再发一遍')).toBeUndefined()
  expect(check('接着写')?.guide).toBe('')
  expect(check('接着写')?.repeats(original)).toBe(true)
  expect(libraryRevision([answer, question('重写')], null)).toBeUndefined()
  expect(libraryRevision([answer, question('新话题'), question('重写')], original)).toBeUndefined()
})

it.each(['可以写得更生动嘛', '后面呢', '只分析，不用改', '不要原样重发', '还有别的思路吗'])(
  'checks long replies regardless of revision wording: %s', prompt => {
    const guard = check(prompt)!
    expect(guard.repeats(original)).toBe(true)
    expect(guard.repeats(original.replace('脚步', '敲门'))).toBe(true)
    expect(guard.canPreview(original)).toBe(false)
  },
)

it('does not turn ordinary follow-ups into edits or block short answers and requested copies', () => {
  expect(check('为什么她没有开门？')?.guide).toBe('')
  expect(check('宝宝 麻烦你可以写得更自然嘛')?.guide).toContain('待修改稿')
  expect(check('请把上一段原封不动发给我')).toBeUndefined()
  expect(check('逐字分析上一稿')?.repeats(original)).toBe(true)
  expect(libraryRevision([{ ...answer, content: '好的' }, question('在吗')], '好的')).toBeUndefined()
})
