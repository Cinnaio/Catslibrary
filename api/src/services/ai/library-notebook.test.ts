import { describe, expect, it } from 'vitest'
import type { NotebookData, NotebookEntry } from '@shared/library-notebook'
import { notebookContext } from './library-notebook'

function note(title: string, content: string, kind: NotebookData['kind'] = '临时试写', state: NotebookData['state'] = '待讨论'): NotebookEntry {
  return {
    id: 'note-' + title,
    data: { kind, state, title, content, avoid: '', scope: '', expiresAt: 0 },
    revision: 2,
    updatedAt: 1,
    usage: '项目',
    warning: '',
  }
}

function context(entries: NotebookEntry[], question: string) {
  const db = { query: async <T>() => ({ rows: entries as T[], rowCount: entries.length }) }
  return notebookContext(db, { userId: 'author', restricted: false }, 'session', 'workspace', true, question)
}

describe('library chat project context', () => {
  const draft = note('渡口', '她买了票。' + '雨'.repeat(4800) + '她撕了船票。')

  it.each(['继续写', '接着《渡口》写', '看看结尾怎么改'])('includes the last action for %s', async (question) => {
    const result = await context([draft], question)
    expect(result.materials.join('').includes('她撕了船票。')).toBe(true)
  })

  it.each(['帮我改改《渡口》的开头', '继续修改第一段'])('keeps the opening for %s', async (question) => {
    const result = await context([draft], question)
    expect(result.materials.join('').includes('她买了票。')).toBe(true)
  })

  it('identifies the gap when comparing the opening and ending', async () => {
    const { materials } = await context([draft], '对比开头和结尾')
    const text = JSON.parse(materials[0]!).content
    expect(text).toMatch(/^她买了票。.*中间省略.*她撕了船票。$/)
  })

  it('disambiguates identical titles, keeps references separate and bounds full reads per turn', async () => {
    const second = { ...note('渡口', '灯'.repeat(16000)), id: 'other' }
    const ref = note('远山', '只学叙述口吻', '参考', '已确定')
    const { project } = await context([draft, second, ref], '读全文')
    expect(project?.('{"title":"渡口"}')).toMatchObject({ items: [{ id: draft.id }, { id: second.id }] })
    expect(project?.('{"query":"渡"}')).toMatchObject({ items: [{ id: draft.id }, { id: second.id }] })
    expect(project?.('{"title":"远山"}')).toHaveProperty('error')
    expect(project?.('{"id":"unknown"}')).toHaveProperty('error')
    expect(project?.('{"id":"other"}')).toMatchObject({ content: second.data.content, remaining: 0 })
    expect(project?.(JSON.stringify({ id: draft.id }))).toHaveProperty('error')
    expect((await context([ref], '看看参考')).project).toBeUndefined()
  })

  it('protects settled facts and the requested ending from long discarded alternatives', async () => {
    const rejected = Array.from({ length: 5 }, (_, i) => note('旧方案' + i, '青梅竹马' + '旧'.repeat(1396), '情节', '已否决'))
    const character = note('阿乔', '两人今天初见'.repeat(220), '人物', '已确定')
    const setting = note('渡轮', '灯灭后不再发船。' + '雾'.repeat(1290), '世界观', '已确定')
    const newer = note('别处', '雪'.repeat(4700) + '她从没见过海。')
    const result = await context([...rejected, newer, character, setting, draft], '接着《渡口》写')
    const prompt = result.materials.join('\n')
    expect(prompt.length).toBeLessThanOrEqual(5600)
    for (const phrase of ['两人今天初见', '灯灭后不再发船。', '她撕了船票。', '已否决', '青梅竹马']) expect(prompt.includes(phrase), phrase).toBe(true)
    expect(prompt.includes('旧'.repeat(200))).toBe(false)
  })
})
