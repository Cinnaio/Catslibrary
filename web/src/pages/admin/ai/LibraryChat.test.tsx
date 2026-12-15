import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { it, expect, vi } from 'vitest'
import LibraryChat from './LibraryChat'
import LibraryNotebook from './LibraryNotebook'
const request = vi.hoisted(() => vi.fn())
it('shows conflicts and lets the author park a fact without deleting it', async () => {
  const data = { kind: '世界观', state: '已确定', title: '灯号', content: '两下开船' }
  const page = { workspaceId: 'w', workspaces: [{ id: 'w', title: '渡口' }], entries: [{ id: 'n', revision: 2, data, review: '灯号有两种说法' }] }
  request.mockReset().mockResolvedValue(page)
  const view = render(<LibraryNotebook session="s" disabled={false} clips={[]} sources={[]} refresh={() => {}} />)
  fireEvent.click(screen.getByText('创作项目与参考库'))
  expect(await screen.findByText(/灯号有两种说法/)).toBeTruthy()
  fireEvent.click(screen.getByText('编辑与历史'))
  fireEvent.change(screen.getByLabelText('资料状态'), { target: { value: '已搁置' } })
  expect(request).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByText('保存新版本'))
  await screen.findByText('新增项目资料')
  expect(request).toHaveBeenCalledWith(
    'POST',
    '/ai/agent/library/sessions/s/notebook',
    expect.objectContaining({ action: 'save', revision: 2, id: 'n', data: expect.objectContaining({ ...data, state: '已搁置' }) }),
    true,
  )
  view.unmount()
})
it('reviews an author correction against the existing version before committing the edited text', async () => {
  const point = {
    cursor: '8',
    label: '修正',
    title: '阿乔',
    kind: '人物',
    excerpt: '阿乔改在山里长大。',
    original: '阿乔改在山里长大。',
    target: 'n',
    reviewed: '',
  }
  const current = { kind: '人物', state: '已确定', title: '阿乔', content: '在海边长大，怕黑。' }
  const data = { workspaceId: 'w', workspaces: [{ id: 'w', title: '渡口' }], entries: [{ id: 'n', revision: 3, data: current }], discussion: [point] }
  request.mockReset().mockResolvedValue(data)
  const view = render(<LibraryNotebook session="s" disabled={false} clips={[]} sources={[]} refresh={() => {}} />)
  fireEvent.click(screen.getByText('创作项目与参考库'))
  fireEvent.click(await screen.findByText('讨论摘要 · 1 条待核对'))
  const revise = () => fireEvent.change(screen.getByLabelText('修订已有资料 #8'), { target: { value: 'n' } })
  revise()
  expect(screen.getByText(point.original)).toBeTruthy()
  expect((screen.getByLabelText('资料正文') as HTMLTextAreaElement).value).toBe(current.content)
  fireEvent.click(screen.getByText('取消'))
  expect(request).toHaveBeenCalledTimes(1)
  revise()
  fireEvent.change(screen.getByLabelText('资料正文'), { target: { value: '在山里长大，怕黑。' } })
  fireEvent.click(screen.getByText('确认保存'))
  await screen.findByText('新增项目资料')
  expect(request).toHaveBeenCalledWith(
    'POST',
    '/ai/agent/library/sessions/s/notebook',
    expect.objectContaining({
      action: 'save',
      workspaceId: 'w',
      id: 'n',
      origin: '8',
      revision: 3,
      data: expect.objectContaining({ content: '在山里长大，怕黑。' }),
    }),
    true,
  )
  view.unmount()
})
vi.mock('@/lib/api', () => ({ request }))
it('starts without a book and submits a chapter reference with a stable request ID after a lost response', async () => {
  let sent = 0
  request.mockImplementation(async (method: string, path: string) => {
    if (path.includes('/books?')) return { books: [{ id: 'one', title: '长街', author: '乔' }] }
    if (path.endsWith('/notebook')) return { workspaceId: 'w', workspaces: [{ id: 'w', title: '渡口' }], entries: [] }
    if (path.endsWith('/messages')) {
      if (!sent++) throw new Error('网络中断')
      return {}
    }
    if (path.endsWith('/sessions')) return method === 'GET' ? { sessions: [] } : { id: 'thread' }
    if (path.endsWith('/project'))
      return { project: { title: '潮声', author: '林', characters: '先聊人物', world: '', plot: '', preferences: '', revision: 1 } }
    if (method === 'PATCH') return { plan: { keep: '嘴硬', avoid: '', scope: '', days: 0, expiresAt: 0 } }
    return {
      session: { plan: null },
      turns: [
        {
          cursor: '1',
          taskId: 'task',
          status: 'completed',
          question: '讨论一下',
          answer: '先聊人物',
          tokens: '99',
          sources: [{ number: 1, book: '长街', title: '第一章', novelId: 'one', chapterId: 'c', excerpt: '片段' }],
        },
      ],
      more: false,
    }
  })
  render(<LibraryChat close={() => {}} />)
  const field = screen.getByPlaceholderText('聊聊你的想法…')
  fireEvent.change(field, { target: { value: '@' } })
  fireEvent.click(await screen.findByText('长街 · 乔'))
  fireEvent.change(screen.getByPlaceholderText('目录序号（可选）'), { target: { value: '1' } })
  fireEvent.change(field, { target: { value: '讨论一下' } })
  fireEvent.click(screen.getByText('发送'))
  await screen.findByText(/网络中断/)
  fireEvent.click(screen.getByText('发送'))
  await waitFor(() => expect(screen.getByText('先聊人物')).toBeTruthy())
  const messages = request.mock.calls.filter((c) => c[1].endsWith('/messages'))
  expect(messages[0]![2]).toMatchObject({ selection: [{ novelId: 'one', ordinal: 1 }] })
  expect(messages[1]![2]).toEqual(messages[0]![2])
  fireEvent.click(screen.getByText(/参考档案/))
  fireEvent.change(screen.getByLabelText('借鉴'), { target: { value: '嘴硬' } })
  fireEvent.click(screen.getByText('保存档案'))
  await screen.findByText(/参考档案 · 长期/)
  expect(request).toHaveBeenCalledWith('PATCH', '/ai/agent/library/sessions/thread', { plan: { keep: '嘴硬', avoid: '', scope: '', days: 0 } }, true)
  fireEvent.click(screen.getByText(/新书草案/))
  fireEvent.change(screen.getByLabelText('从对话摘录'), { target: { value: '先聊人物' } })
  fireEvent.click(screen.getByText('加入草案'))
  fireEvent.change(screen.getByLabelText('新书书名'), { target: { value: '潮声' } })
  fireEvent.change(screen.getByLabelText('新书作者'), { target: { value: '林' } })
  expect(screen.queryByText('确认建书')).toBeNull()
  fireEvent.click(screen.getByText('保存草案'))
  await screen.findByText('确认建书')
  expect(request).toHaveBeenCalledWith(
    'POST',
    '/ai/agent/library/sessions/thread/project',
    { action: 'save', revision: 0, draft: { title: '潮声', author: '林', characters: '先聊人物', world: '', plot: '', preferences: '' } },
    true,
  )
  expect(screen.getByText('阅读原章').getAttribute('href')).toBe('/read/one/c')
  fireEvent.click(screen.getByText('创作项目与参考库'))
  fireEvent.click(await screen.findByText('新增项目资料'))
  fireEvent.change(screen.getByLabelText('资料标题'), { target: { value: '相识' } })
  fireEvent.change(screen.getByLabelText('追加已有内容'), { target: { value: '先聊人物' } })
  fireEvent.change(screen.getByLabelText('资料状态'), { target: { value: '备选' } })
  fireEvent.click(screen.getByText('保存新版本'))
  await screen.findByText('新增项目资料')
  expect(request).toHaveBeenCalledWith(
    'POST',
    '/ai/agent/library/sessions/thread/notebook',
    expect.objectContaining({ action: 'save', workspaceId: 'w', data: expect.objectContaining({ state: '备选', content: '先聊人物', title: '相识' }) }),
    true,
  )
})
