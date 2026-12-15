import { originalPassage } from './AgentCrossBook'
import { useState } from 'react'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import type { AgentWritingReference } from '@shared/ai-agent'
import AiAgentWritingReferences, { selectedReferenceInput, type WritingReferenceChoice } from './AiAgentWritingReferences'
const mocks = vi.hoisted(() => ({
  referenceAction: vi.fn(),
  referenceBooks: vi.fn(),
  writingReferences: vi.fn(),
  createWritingReference: vi.fn(),
  editWritingReference: vi.fn(),
  removeWritingReference: vi.fn(),
}))
vi.mock('@/lib/ai-agent-api', () => ({ agentApi: mocks }))
const card: AgentWritingReference = {
  id: 'card',
  title: '雨夜氛围',
  tags: ['氛围'],
  content: '雨声中逐步推进对话。',
  usage: '只参考节奏。',
  revision: 1,
  createdAt: 1,
  updatedAt: 1,
}
beforeEach(() => {
  vi.resetAllMocks()
  mocks.writingReferences.mockResolvedValue({ references: [card], hasMore: false })
})
function setup() {
  function Wrapper() {
    const [value, onChange] = useState<WritingReferenceChoice>({ references: [], scope: 'turn' })
    return <AiAgentWritingReferences value={value} onChange={onChange} disabled={false} />
  }
  render(<Wrapper />)
  fireEvent.click(screen.getByRole('button', { name: '写作参考' }))
}
it('resolves textarea line breaks without changing the original quote or accepting duplicates', () => {
  expect(originalPassage('序\r\n🐈她\r\n回头。', '🐈她\n回头。')).toBe('🐈她\r\n回头。')
  expect(originalPassage('她\r\n回头。她\n回头。', '她\n回头。')).toBeUndefined()
})
it('blocks stale sources and keeps an explicit clear separate from an empty turn', async () => {
  mocks.writingReferences.mockResolvedValue({ references: [{ ...card, sourceUnavailable: true }], hasMore: false })
  setup()
  expect(await screen.findByRole('checkbox', { name: '选择参考 雨夜氛围' })).toBeDisabled()
  expect(screen.getByText(/原章已变化/)).toBeInTheDocument()
  expect(selectedReferenceInput({ scope: 'turn', references: [] }, false)).toBeUndefined()
  expect(selectedReferenceInput({ scope: 'book', references: [], bookRevision: 2 }, false)).toMatchObject({ scope: 'book', ids: [], bookRevision: 2 })
  expect(selectedReferenceInput({ scope: 'turn', references: [], browse: true }, false)).toMatchObject({ browse: true })
})
it('selects reference material, changes scope and retains the selection when closing', async () => {
  setup()
  fireEvent.click(await screen.findByRole('checkbox', { name: '选择参考 雨夜氛围' }))
  expect(screen.getByRole('checkbox', { name: '选择参考 雨夜氛围' })).toBeChecked()
  fireEvent.click(screen.getByRole('checkbox', { name: '持续用于当前对话' }))
  fireEvent.click(screen.getByRole('button', { name: '完成选择' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  expect(screen.getByText('雨夜氛围 · 当前对话')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: '写作参考 · 1' }))
  fireEvent.click(screen.getByRole('button', { name: '清空选择' }))
  expect(screen.getByText('未选择参考，按原书与本轮要求写作。')).toBeInTheDocument()
})
it('preserves a failed edit and saves only after an explicit submit', async () => {
  setup()
  await screen.findByRole('checkbox', { name: '选择参考 雨夜氛围' })
  fireEvent.click(screen.getByRole('button', { name: '查看与编辑' }))
  fireEvent.change(screen.getByRole('textbox', { name: '参考正文' }), { target: { value: '作者自己的新参考素材。' } })
  expect(mocks.editWritingReference).not.toHaveBeenCalled()
  mocks.editWritingReference.mockRejectedValueOnce(new Error('参考版本冲突'))
  fireEvent.click(screen.getByRole('button', { name: '保存参考' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('参考版本冲突')
  expect(screen.getByRole('textbox', { name: '参考正文' })).toHaveValue('作者自己的新参考素材。')
  mocks.editWritingReference.mockResolvedValueOnce({ reference: { ...card, revision: 2 } })
  fireEvent.click(screen.getByRole('button', { name: '保存参考' }))
  await waitFor(() => expect(screen.queryByRole('textbox', { name: '参考正文' })).not.toBeInTheDocument())
  expect(mocks.editWritingReference).toHaveBeenLastCalledWith(
    card.id,
    { title: card.title, tags: card.tags, content: '作者自己的新参考素材。', usage: card.usage },
    1,
  )
})
it('requires confirmation before removing a card and stops selecting it afterwards', async () => {
  setup()
  fireEvent.click(await screen.findByRole('checkbox', { name: '选择参考 雨夜氛围' }))
  fireEvent.click(screen.getByRole('button', { name: '移除' }))
  expect(mocks.removeWritingReference).not.toHaveBeenCalled()
  mocks.removeWritingReference.mockResolvedValueOnce({ ok: true })
  mocks.writingReferences.mockResolvedValueOnce({ references: [], hasMore: false })
  fireEvent.click(screen.getByRole('button', { name: '确认移除' }))
  await waitFor(() => expect(mocks.removeWritingReference).toHaveBeenCalledWith(card.id, 1))
  expect(within(screen.getByRole('region', { name: '已选参考' })).queryByText(card.title)).not.toBeInTheDocument()
})

it('previews complete references without selecting them and can select from the preview', async () => {
  const other = { ...card, id: 'other', title: '叙事节奏', content: '先写短促的对白，再用一段环境描写放缓节奏。' }
  mocks.writingReferences.mockResolvedValue({ references: [card, other], hasMore: false })
  setup()
  await screen.findByRole('button', { name: `查看参考 ${card.title}` })
  const preview = screen.getByRole('region', { name: '参考编辑区' })
  expect(within(preview).getByText(card.content)).toBeInTheDocument()
  expect(screen.getByRole('checkbox', { name: `选择参考 ${card.title}` })).not.toBeChecked()
  fireEvent.click(screen.getByRole('button', { name: `查看参考 ${other.title}` }))
  expect(within(preview).getByText(other.content)).toBeInTheDocument()
  expect(within(preview).queryByText(card.content)).not.toBeInTheDocument()
  expect(screen.getByRole('checkbox', { name: `选择参考 ${other.title}` })).not.toBeChecked()
  fireEvent.click(within(preview).getByRole('button', { name: '选入本次参考' }))
  expect(screen.getByRole('checkbox', { name: `选择参考 ${other.title}` })).toBeChecked()
  expect(within(screen.getByRole('region', { name: '已选参考' })).getByText(other.title)).toBeInTheDocument()
  fireEvent.click(within(preview).getByRole('button', { name: '已选入本次参考 · 取消选择' }))
  expect(screen.getByRole('checkbox', { name: `选择参考 ${other.title}` })).not.toBeChecked()
})
it('shows a newly saved reference in the preview without automatically selecting it', async () => {
  const created = { ...card, id: 'new-card', title: '清晨光线', content: '晨光落在窗边的书页上。' }
  setup()
  await screen.findByRole('button', { name: `查看参考 ${card.title}` })
  fireEvent.click(screen.getByRole('button', { name: '新建参考' }))
  fireEvent.change(screen.getByRole('textbox', { name: '名称' }), { target: { value: created.title } })
  fireEvent.change(screen.getByRole('textbox', { name: '参考正文' }), { target: { value: created.content } })
  mocks.createWritingReference.mockResolvedValueOnce({ reference: created })
  mocks.writingReferences.mockResolvedValueOnce({ references: [created, card], hasMore: false })
  fireEvent.click(screen.getByRole('button', { name: '保存参考' }))
  const preview = screen.getByRole('region', { name: '参考编辑区' })
  await waitFor(() => expect(screen.queryByRole('textbox', { name: '参考正文' })).not.toBeInTheDocument())
  expect(within(preview).getByText(created.content)).toBeInTheDocument()
  expect(screen.getByRole('checkbox', { name: `选择参考 ${created.title}` })).not.toBeChecked()
})

it('previews external text, keeps selections when narrowing the target and requires a separate send', async () => {
  let choice: WritingReferenceChoice = { references: [], scope: 'turn' }
  const hit = { id: 'src', book: '白塔', novelId: 'other', title: '潮汐', chapterId: 'tide', revision: 'abc', offset: 0, excerpt: '他把伞斜了过去。' }
  const linked = { ...card, id: 'lref_1', title: '长夜' }
  function Wrapper() {
    const [value, set] = useState<WritingReferenceChoice>(choice)
    return (
      <AiAgentWritingReferences
        session={{ id: 's', novelId: 'own', bookReferenceRevision: 3 } as any}
        projectReferences={[linked]}
        value={value}
        onChange={(next) => {
          choice = next
          set(next)
        }}
        disabled={false}
      />
    )
  }
  mocks.referenceBooks.mockResolvedValue({
    books: [
      { id: 'other', title: '白塔', author: '迟夏' },
      { id: 'own', title: '当前书' },
    ],
  })
  mocks.referenceAction
    .mockResolvedValueOnce({ sources: [hit] })
    .mockResolvedValueOnce({ reference: card })
    .mockResolvedValueOnce({ targets: [{ id: 'd', kind: 'draft', title: '初稿' }] })
    .mockResolvedValueOnce({ revision: 'v2', content: '乔把雨衣挂起。她没回头。' })
  render(<Wrapper />)
  const click = async (name: string) => fireEvent.click(await screen.findByRole('button', { name }))
  await click('写作参考')
  fireEvent.click(await screen.findByRole('checkbox', { name: '选择项目参考 长夜' }))
  await click('跨书查阅与范围')
  await click('本书长期')
  expect(choice).toMatchObject({ scope: 'book', bookRevision: 3 })
  await click('查找作品')
  await click('《白塔》 · 迟夏')
  expect(screen.queryByText(/当前书/)).toBeNull()
  fireEvent.change(screen.getByLabelText('人物或铺垫'), { target: { value: '迟夏' } })
  await click('查阅片段')
  expect(await screen.findByText(hit.excerpt)).toBeInTheDocument()
  fireEvent.change(screen.getByLabelText('想借鉴的特点'), { target: { value: '让人先走' } })
  await click('保存并选用这段')
  await waitFor(() => expect(choice.references.map((r) => r.id)).toEqual(['lref_1', 'card']))
  fireEvent.click(screen.getByText('指定本书章节、草稿或选段'))
  await click('查找正文')
  await click('草稿 · 初稿')
  fireEvent.change(await screen.findByLabelText('指定选段'), { target: { value: '她没回头。' } })
  await click('只读审阅选段')
  expect(choice).toMatchObject({ scope: 'passage', target: { id: 'd', kind: 'draft', quote: '她没回头。', revision: 'v2' }, reviewOnly: true })
  expect(choice.bookRevision).toBeUndefined()
  expect(JSON.parse(JSON.stringify(selectedReferenceInput(choice, false)))).toEqual({
    ids: ['lref_1', 'card'],
    scope: 'passage',
    target: choice.target,
    reviewOnly: true,
  })
  await click('完成选择')
  expect(mocks.referenceAction).toHaveBeenCalledTimes(4)
})
