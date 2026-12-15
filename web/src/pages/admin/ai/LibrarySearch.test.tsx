import { fireEvent, render, screen, waitFor, cleanup } from '@testing-library/react'
import { it, expect, vi, afterEach } from 'vitest'
import LibraryChat from './LibraryChat'
import LibrarySearch from './LibrarySearch'
const request = vi.hoisted(() => vi.fn())
vi.mock('@/lib/api', () => ({ request }))
afterEach(() => {
  cleanup()
  request.mockReset()
})
const status = {
  enabled: true,
  canManage: false,
  indexed: 4,
  total: 6,
  queued: 1,
  budgetMiB: 1024,
  bytes: 1024,
  passages: 7,
  batchSize: 4,
  skipped: 1,
  scanning: true,
}
const pin = { chapterId: 'ch2', revision: 'e'.repeat(64), offset: 700 }
const hit = { ...pin, novelId: 'river', book: '小河边', title: '归来', excerpt: '屋檐下的石阶还留着微光。', people: [], reasons: ['写景'] }
it('lets the author verify and pin a passage without sending or accepting stale search criteria', async () => {
  request.mockImplementation(async (method: string, path: string) => {
    if (path.endsWith('/index')) return status
    if (path.endsWith('/search')) return { hits: [hit], notice: '请核对上下文' }
    if (path.endsWith('/sessions')) return method === 'GET' ? { sessions: [], librarySearchAvailable: true } : { id: 's' }
    return { turns: [] }
  })
  render(<LibraryChat close={() => {}} />)
  await screen.findByText('全库检索')
  fireEvent.click(screen.getByText('允许查书'))
  expect((screen.getByText('全库检索') as HTMLButtonElement).disabled).toBe(true)
  fireEvent.click(screen.getByText('允许查书'))
  fireEvent.click(screen.getByText('全库检索'))
  const input = await screen.findByLabelText('检索描述')
  expect(screen.queryByText('重建')).toBeNull()
  fireEvent.change(input, { target: { value: '  微光 ' } })
  fireEvent.change(screen.getByLabelText('检索侧重'), { target: { value: 'exact' } })
  fireEvent.click(screen.getByText('查找片段'))
  expect(await screen.findByText(hit.excerpt)).toBeTruthy()
  expect(request).toHaveBeenCalledWith('POST', '/ai/agent/library/search', { query: '微光', facet: 'exact' }, true)
  expect(screen.getByText(/归来/).getAttribute('href')).toBe('/read/river/ch2')
  fireEvent.change(input, { target: { value: '新词' } })
  expect((screen.getByText('引用这段原文') as HTMLButtonElement).disabled).toBe(true)
  fireEvent.change(input, { target: { value: '微光' } })
  fireEvent.click(screen.getByText('引用这段原文'))
  await screen.findByText('已固定原文')
  expect(request.mock.calls.some((c) => c[1].endsWith('/messages'))).toBe(false)
  fireEvent.change(screen.getByPlaceholderText('聊聊你的想法…'), { target: { value: '谈谈风景' } })
  fireEvent.click(screen.getByText('发送'))
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      'POST',
      '/ai/agent/library/sessions/s/messages',
      expect.objectContaining({ selection: [{ novelId: 'river', ordinal: 0, pin }] }),
      true,
    ),
  )
})
it('does not expose an unavailable search endpoint on an older API', async () => {
  request.mockResolvedValue({ sessions: [{ id: 'older', title: '旧对话' }] })
  render(<LibraryChat close={() => {}} />)
  await screen.findByText('旧对话')
  expect(screen.queryByText('全库检索')).toBeNull()
})
it('recovers a failed status read and requires explicit confirmation before clearing', async () => {
  request.mockRejectedValueOnce(Error('中断')).mockResolvedValue({ ...status, canManage: true })
  render(<LibrarySearch disabled={false} selected={[]} choose={() => {}} />)
  fireEvent.click(screen.getByText('全库检索'))
  fireEvent.click(await screen.findByText('刷新状态'))
  fireEvent.click(await screen.findByText('索引与资源'))
  fireEvent.click(screen.getByText('停用并清理'))
  fireEvent.click(screen.getByText('取消'))
  expect(request).toHaveBeenCalledTimes(2)
  fireEvent.click(screen.getByText('停用并清理'))
  fireEvent.click(screen.getByText('确认停用并清理'))
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith('POST', '/ai/agent/library/index', expect.objectContaining({ action: 'clear', confirm: true }), true),
  )
})
