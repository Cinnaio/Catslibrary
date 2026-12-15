import { describe, expect, it } from 'vitest'
import type { NotebookData, NotebookEntry } from '@shared/library-notebook'
import { notebookContext } from './library-notebook'
import { libraryHistory } from './library-chat'
import { discussionPoint, discussionPoints, olderPoints } from './library-discussion'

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
  it('keeps the attraction and the limit in the author’s words without promoting them to canon', () => {
    const like = '我喜欢他替人留台阶，又装作没看见的样子。'
    const avoid = '不想借他替别人撒谎这一点。'
    const row = { cursor: '41', question: like + avoid, reviewed: '' as const }
    expect(discussionPoints(row)).toMatchObject([{ label: '想法', original: like }, { label: '想法', original: avoid }])
    const filler = Array.from({ length: 22 }, (_, i) => ({ cursor: String(70 - i), question: '我觉得今晚会下雨。', answer: '他一定爱她。', reviewed: '' as const }))
    const summary = libraryHistory([...filler, { ...row, answer: '他一定爱她。' }])[0]!.content
    expect(olderPoints([...filler, row])).toHaveLength(10)
    const premise = '男主在车站工作。'
    expect(olderPoints([{ ...row, question: premise + like }]).map((p) => p.excerpt)).toEqual([premise, like])
    expect(summary).toContain(like)
    expect(summary).toContain(avoid)
    expect(summary).not.toContain('他一定爱她')
    expect(olderPoints([{ ...row, question: '不要记录。' + like }])).toEqual([])
    expect(discussionPoint({ ...row, question: '我喜欢的是这种反差吗？' })?.label).toBe('待解问题')
  })
  it('does not move a reviewed pause or correction when a preference is newly extracted', () => {
    const question = '我喜欢她给人留余地。先搁置旧桥。阿乔改成住在城里。只借她的分寸感。'
    const points = discussionPoints({ cursor: '42', question, reviewed: '', point_reviews: { '42.1': 'ignored', '42.2': 'saved' } })
    expect(points.map((p) => [p.original, p.reviewed])).toEqual([
      ['我喜欢她给人留余地。', ''], ['先搁置旧桥。', 'ignored'], ['阿乔改成住在城里。', 'saved'], ['只借她的分寸感。', ''],
    ])
    expect(new Set(points.map((p) => p.cursor)).size).toBe(4)
  })
  it('keeps a pause and a later revival in order without reassigning earlier review IDs', () => {
    const question = '先搁置夜航。阿乔改成住在山里。白灯改成停航。'
    const earlier = { cursor: '7', question, reviewed: '' as const, point_reviews: { '7.1': 'saved' as const } }
    const later = { cursor: '8', question: '重新启用夜航。灯塔线暂时搁置。', reviewed: '' as const }
    expect(discussionPoints(earlier).find((p) => p.cursor === '7.1')).toMatchObject({ original: '阿乔改成住在山里。', reviewed: 'saved' })
    expect(olderPoints([later, earlier]).map((p) => p.excerpt)).toEqual(['先搁置夜航。', '白灯改成停航。', '重新启用夜航。', '灯塔线暂时搁置。'])
    expect(discussionPoint({ ...later, question: '要不要恢复原案？' })?.label).toBe('待解问题')
    expect(olderPoints([{ ...later, reviewed: 'ignored' }])).toEqual([])
  })
  it('reserves complete named references alongside a long draft, character and setting', async () => {
    const cards = ['夜班', '旧桥', '失物'].map((title) => {
      const card = note(title, '只借叙述距离。'.repeat(60), '参考', '已确定')
      card.data.avoid = '不要移植' + title + '的结局'
      card.data.scope = '限本次对话'
      return card
    })
    const entries = [note('渡口', '风'.repeat(8000) + '她收起了伞。'), note('阿乔', '怕黑'.repeat(900), '人物', '已确定'),
      note('灯号', '白灯停航'.repeat(500), '世界观', '已确定'), ...cards]
    const result = await context(entries, '参考夜班、旧桥和失物，接着《渡口》写。')
    const text = result.materials.join('\n')
    expect(text.length).toBeLessThanOrEqual(5600)
    for (const card of cards) expect(text).toContain(card.data.avoid)
    for (const word of ['她收起了伞。', '怕黑', '白灯停航']) expect(text).toContain(word)
    expect(result.omitted).toBe(0)
  })
  it('reports omitted named cards without exposing partial exclusions or disabled material', async () => {
    const cards = ['抄表人', '河埠', '夏至', '回信'].map((title) => {
      const card = note(title, title.repeat(400), '参考', '已确定')
      card.data.avoid = '禁用'.repeat(300)
      return card
    })
    const question = '按抄表人、河埠、夏至、回信的参考卡试写一场。'
    const result = await context(cards, question)
    expect(result.missingReferences).toBeGreaterThan(0)
    expect(result.missingReferences + result.materials.length).toBe(cards.length)
    for (const line of result.materials) expect(JSON.parse(line).avoid).toBe('禁用'.repeat(300))
    const db = { query: async <T>() => ({ rows: cards as T[], rowCount: cards.length }) }
    const off = await notebookContext(db, { userId: 'author', restricted: false }, 'session', 'workspace', false, question)
    expect(off).toMatchObject({ materials: [], missingReferences: 0 })
  })
  it('keeps both changes in order and skips only the reviewed sentence in long chats', () => {
    const person = '阿乔改成在山里长大，怕黑仍保留。'
    const rule = '白灯也改成两下停航，三下开船。'
    const change = { cursor: '2', question: person + rule, reviewed: '' as const }
    const first = { cursor: '1', question: '先确定白灯两下开船，三下停航。', reviewed: '' as const }
    const notes = [note('阿乔', '海边', '人物'), note('白灯', '开船', '世界观')]
    expect(discussionPoints(change, notes)).toMatchObject([
      { cursor: '2.1', original: person, target: 'note-阿乔', kind: '人物' },
      { cursor: '2.2', original: rule, target: 'note-白灯', kind: '世界观' },
    ])
    expect(olderPoints([change, first]).map((p) => p.excerpt)).toEqual([first.question, person, rule])
    const partial = { ...change, point_reviews: { '2.1': 'saved' as const } }
    expect(olderPoints([partial])).toEqual([{ cursor: '2.2', excerpt: rule }])
    expect(discussionPoint(partial)?.cursor).toBe('2.2')
    expect(olderPoints([{ ...change, reviewed: 'ignored' }])).toEqual([])
    const log = new Map<string, string>()
    const filler = Array.from({ length: 11 }, () => ({ ...first, question: '接着说。', answer: '嗯。' }))
    const messages = libraryHistory([...filler, { ...change, answer: '嗯。' }, { ...first, answer: '嗯。' }], {}, log)
    expect(messages[0]?.content).toContain(rule)
    expect(Array.from(log.keys())).toEqual(['turn:1', 'turn:2.1', 'turn:2.2'])
  })
  it('recalls older author decisions past 22 exchanges without reviving ignored ideas or old assistant inventions', () => {
    const recent = Array.from({ length: 35 }, (_, i) => ({ cursor: String(40 - i), reviewed: '' as const, question: '怎么继续呢？', answer: '再想想' }))
    const messages = libraryHistory([
      ...recent,
      { cursor: '3', reviewed: 'ignored', question: '我想把妹妹改成邻居。', answer: '旧建议' },
      { cursor: '2', reviewed: '', question: '阿乔改成在山里长大。', answer: '她有一个弟弟' },
      { cursor: '1', reviewed: '', question: '决定保留轮渡。', answer: '旧推测' },
    ])
    const text = JSON.stringify(messages)
    expect(text).toContain('决定保留轮渡。')
    expect(text.indexOf('决定保留轮渡。')).toBeLessThan(text.indexOf('阿乔改成在山里长大。'))
    expect(text).not.toMatch(/邻居|弟弟|旧推测|旧建议/)
  })
  it('keeps uncertain suggestions provisional and does not guess between duplicate titles', () => {
    const speech = { cursor: '1', reviewed: '' as const, question: '阿乔要不要改成在山里长大？' }
    const entry = note('阿乔', '海边长大', '人物', '已确定')
    const point = discussionPoint(speech, [entry, { ...entry, id: 'second' }])
    expect(point?.label).toBe('待解问题')
    expect(point?.target).toBeUndefined()
    expect(discussionPoint({ ...speech, question: '不要记录这条人物设定。' })).toBeUndefined()
  })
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
