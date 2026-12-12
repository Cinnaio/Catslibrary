import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, expect, it, vi } from 'vitest'
const mocks = vi.hoisted(() => ({ editOrganization: vi.fn(), list: vi.fn(), replace: vi.fn(), shelf: vi.fn(), add: vi.fn(), remove: vi.fn(), recent: vi.fn(), removeProgress: vi.fn(), saveProgress: vi.fn(), toast: vi.fn(), safeMode: false, user: { id: 'a' } }))
vi.mock('../context/ContentPolicyContext', () => ({ useContentPolicy: () => ({ safeMode: mocks.safeMode }) }))
vi.mock('../lib/api', () => ({ url: (p: string) => p, getToken: () => sessionStorage.getItem('user_session_token') || '', bookmarksApi: { list: mocks.list, replace: mocks.replace }, bookshelfApi: { get: mocks.shelf, add: mocks.add, remove: mocks.remove }, shelfOrganizationApi: { groups: async () => ({ groups: [{ id: 'g', name: '睡前读', count: 1 }] }), edit: mocks.editOrganization }, progressApi: { recent: mocks.recent, remove: mocks.removeProgress, save: mocks.saveProgress } }))
vi.mock('../context/SessionContext', () => ({ useSession: () => ({ user: mocks.user, loading: false }) }))
vi.mock('../components/feedback', () => ({ useToast: () => ({ toast: mocks.toast }) }))
import Bookshelf from './Bookshelf'
import { addBookmark, addToBookshelf, getAllBookmarks, getBookshelf, getNovelHistory, saveHistory, setStorageUser } from '../lib/storage'
beforeEach(() => {
  vi.clearAllMocks(); localStorage.clear(); sessionStorage.clear()
  mocks.safeMode = false
  mocks.user = { id: 'a' }
  mocks.add.mockResolvedValue({ ok: true })
  mocks.editOrganization.mockResolvedValue({ success: true })
  mocks.remove.mockResolvedValue({ ok: true })
  sessionStorage.setItem('user_session_token', 'a'); setStorageUser('a')
  mocks.list.mockResolvedValue({ bookmarks: [] })
  mocks.shelf.mockResolvedValue({ favorites: [], thoughts: [] })
  mocks.recent.mockResolvedValue({ progress: [], tombstones: [] })
})
async function removeFromCard(label: string) {
  const [trigger] = screen.getAllByRole('button', { name: /更多操作/ })
  if (!trigger) throw new Error('书架操作按钮缺失')
  await userEvent.click(trigger)
  await userEvent.click(screen.getByRole('menuitem', { name: label }))
}
it('收藏读取第二个云端批次，翻页可以访问第 51 本及第 13 条书签/想法', async () => {
  const favorites = Array.from({ length: 51 }, (_, i) => ({ novelId: `n${i}`, title: `书${i}`, author: '', chapterCount: 1 }))
  const thoughts = Array.from({ length: 13 }, (_, i) => ({ id: `t${i}`, novelId: `n${i}`, chapterId: `c${i}`, thoughtText: `想法${i}`, paragraphIndex: i, createdAt: 1 }))
  mocks.shelf.mockImplementation(({ offset = 0 }) => Promise.resolve({ favorites: favorites.slice(offset, offset + 50), thoughts: thoughts.slice(offset, offset + 50), totals: { favorites: 51, thoughts: 13 } }))
  mocks.list.mockResolvedValue({ bookmarks: Array.from({ length: 13 }, (_, i) => ({ id: `b${i}`, novelId: `n${i}`, novelTitle: `签${i}`, chapterId: `c${i}` })) })
  render(<MemoryRouter><Bookshelf /></MemoryRouter>)
  await screen.findByText(/上次同步/)
  expect(mocks.shelf).toHaveBeenCalledWith({ limit: 50, offset: 50, contentMode: 'adult' })
  for (let i = 0; i < 4; i++) fireEvent.click(screen.getByRole('button', { name: '下一页' }))
  expect(screen.getByText('书50')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: /书签/ })); fireEvent.click(screen.getByRole('button', { name: '下一页' }))
  expect(screen.getByText('签12')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: /想法/ })); fireEvent.click(screen.getByRole('button', { name: '下一页' }))
  expect(screen.getByText('想法12').closest('a')).toHaveAttribute('href', '/read/n12/c12?thoughtParagraph=12&thoughtId=t12')
})
it('安全模式请求带筛选，并不展示设备残留的受限阅读记录', async () => {
  mocks.safeMode = true
  saveHistory('restricted', { novelTitle: '受限旧缓存', chapterId: 'c', timestamp: 100 })
  render(<MemoryRouter><Bookshelf /></MemoryRouter>)
  await screen.findByText(/上次同步/)
  expect(mocks.shelf).toHaveBeenCalledWith({ limit: 50, contentMode: 'safe' })
  expect(mocks.list).toHaveBeenCalledWith('safe')
  fireEvent.click(screen.getByRole('button', { name: /最近阅读/ }))
  expect(screen.queryByText('受限旧缓存')).not.toBeInTheDocument()
})
it('进度删除失败保留本机记录，不能提示删除成功', async () => {
  saveHistory('n', { novelTitle: '阅读中的书', chapterId: 'c', timestamp: 100 })
  mocks.recent.mockResolvedValue({ progress: [{ novelId: 'n', novelTitle: '阅读中的书', chapterId: 'c', updatedAt: 100 }], tombstones: [] })
  mocks.removeProgress.mockRejectedValueOnce(new Error('offline'))
  render(<MemoryRouter><Bookshelf /></MemoryRouter>)
  await screen.findByText(/上次同步/)
  fireEvent.click(screen.getByRole('button', { name: /最近阅读/ }))
  await removeFromCard('清除记录')
  await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('删除阅读记录失败：offline', 'error'))
  expect(getNovelHistory('n')?.chapterId).toBe('c')
})
it('旧删除请求被服务端跳过时接纳较新位置，保留阅读记录', async () => {
  saveHistory('n', { novelTitle: '阅读中的书', chapterId: 'old', timestamp: 100 })
  mocks.recent.mockResolvedValue({ progress: [{ novelId: 'n', novelTitle: '阅读中的书', chapterId: 'old', updatedAt: 100 }], tombstones: [] })
  mocks.removeProgress.mockResolvedValueOnce({ success: true, skipped: true, progress: { novelId: 'n', chapterId: 'new', scrollPercent: .8, updatedAt: 200 }, tombstone: null })
  render(<MemoryRouter><Bookshelf /></MemoryRouter>)
  await screen.findByText(/上次同步/)
  fireEvent.click(screen.getByRole('button', { name: /最近阅读/ }))
  await removeFromCard('清除记录')
  await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('阅读位置已更新，保留较新的记录', 'default'))
  expect(getNovelHistory('n')).toMatchObject({ chapterId: 'new', scrollPercent: .8 })
})
it('成人模式同步也不会把云端已不存在的书从本机缓存重新并入', async () => {
  saveHistory('deleted', { novelTitle: '已删除的书', chapterId: 'old', timestamp: 300 })
  saveHistory('n', { novelTitle: '仍在阅读的书', chapterId: 'new', timestamp: 200 })
  mocks.recent.mockResolvedValue({ progress: [{ novelId: 'n', novelTitle: '仍在阅读的书', chapterId: 'c', updatedAt: 100 }], tombstones: [] })
  render(<MemoryRouter><Bookshelf /></MemoryRouter>)
  await screen.findByText(/上次同步/)
  fireEvent.click(screen.getByRole('button', { name: /最近阅读/ }))
  expect(screen.queryByText('已删除的书')).not.toBeInTheDocument()
  expect(screen.getByText('仍在阅读的书').closest('a')).toHaveAttribute('href', '/read/n/new')
  mocks.recent.mockResolvedValue({ progress: [], tombstones: [] })
  fireEvent.click(screen.getByRole('button', { name: '立即同步' }))
  await screen.findByText('还没有阅读记录')
  expect(screen.queryByText('仍在阅读的书')).not.toBeInTheDocument()
})
it('不存在书籍的幂等删除成功即清除缓存，不带回其他本机残留记录', async () => {
  saveHistory('deleted', { novelTitle: '本机残留', chapterId: 'old', timestamp: 300 })
  mocks.recent.mockResolvedValue({ progress: [{ novelId: 'n', novelTitle: '待清除的书', chapterId: 'c', updatedAt: 100 }], tombstones: [] })
  mocks.removeProgress.mockResolvedValue({ success: true, progress: null, tombstone: null })
  render(<MemoryRouter><Bookshelf /></MemoryRouter>)
  await screen.findByText(/上次同步/)
  fireEvent.click(screen.getByRole('button', { name: /最近阅读/ }))
  await removeFromCard('清除记录')
  await screen.findByText('还没有阅读记录')
  expect(getNovelHistory('n')).toBeNull()
  expect(screen.queryByText('本机残留')).not.toBeInTheDocument()
  expect(mocks.toast).toHaveBeenCalledWith('阅读记录已删除', 'success')
})
it('清除记录后忽略此前发出的同步响应', async () => {
  const response = { progress: [{ novelId: 'n', novelTitle: '待清除的书', chapterId: 'c', updatedAt: 100 }], tombstones: [] }
  mocks.recent.mockResolvedValueOnce(response)
  mocks.removeProgress.mockResolvedValue({ success: true, progress: null, tombstone: null })
  render(<MemoryRouter><Bookshelf /></MemoryRouter>)
  await screen.findByText(/上次同步/)
  fireEvent.click(screen.getByRole('button', { name: /最近阅读/ }))
  let finishSync!: (value: typeof response) => void
  mocks.recent.mockImplementationOnce(() => new Promise(resolve => { finishSync = resolve }))
  fireEvent.click(screen.getByRole('button', { name: '立即同步' }))
  await removeFromCard('清除记录')
  await screen.findByText('还没有阅读记录')
  await act(async () => { finishSync(response) })
  await waitFor(() => expect(screen.getByRole('button', { name: '立即同步' })).toBeEnabled())
  expect(getNovelHistory('n')).toBeNull()
  expect(screen.queryByText('待清除的书')).not.toBeInTheDocument()
})
it('打开或手动同步书架只读云端，不回传旧设备收藏或复活书签', async () => {
  addBookmark('old', '旧书签', 'c', '', 1)
  addToBookshelf({ id: 'old', title: '旧收藏', author: '', chapterCount: 1 })
  render(<MemoryRouter><Bookshelf /></MemoryRouter>)
  await screen.findByText(/上次同步/)
  expect(getAllBookmarks()).toEqual([])
  expect(getBookshelf()).toEqual([])
  expect(mocks.replace).not.toHaveBeenCalled()
  expect(mocks.add).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: '立即同步' }))
  await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(2))
  expect(mocks.replace).not.toHaveBeenCalled()
  expect(mocks.add).not.toHaveBeenCalled()
})
it('云端删除失败时保留收藏并展示错误', async () => {
  mocks.shelf.mockResolvedValue({ favorites: [{ novelId: 'n', title: '云端书', author: '', chapterCount: 1 }], thoughts: [] })
  mocks.remove.mockRejectedValue(new Error('offline'))
  render(<MemoryRouter><Bookshelf /></MemoryRouter>)
  await screen.findByText('云端书')
  await removeFromCard('取消收藏')
  await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('offline', 'error'))
  expect(getBookshelf()).toHaveLength(1)
  expect(screen.getByText('云端书')).toBeInTheDocument()
})

it('最近八本之外的收藏仍使用云端章节提供继续阅读，未读作品进入详情', async () => {
  mocks.shelf.mockResolvedValue({ favorites: [
    { novelId: 'older', title: '较早读过的书', author: '作者', chapterId: 'c-24', chapterTitle: '第二十四章', updatedAt: 100 },
    { novelId: 'new', title: '还未读的书', author: '作者' },
  ], thoughts: [] })
  render(<MemoryRouter><Bookshelf /></MemoryRouter>)
  expect(await screen.findByRole('link', { name: '继续阅读《较早读过的书》' })).toHaveAttribute('href', '/read/older/c-24')
  expect(screen.getByText('读至 第二十四章')).toBeVisible()
  expect(screen.getByRole('link', { name: '查看作品《还未读的书》' })).toHaveAttribute('href', '/novel/new')
  expect(screen.getByText('尚未开始阅读')).toBeVisible()
})

it('取消收藏可撤销并重新读取云端书目', async () => {
  const shelf = { favorites: [{ novelId: 'n', title: '可撤销的收藏', author: '作者', chapterCount: 1 }], thoughts: [] }
  mocks.shelf.mockResolvedValue(shelf)
  render(<MemoryRouter><Bookshelf /></MemoryRouter>)
  await screen.findByText('可撤销的收藏')
  await removeFromCard('取消收藏')
  await screen.findByText('还没有收藏小说')
  const options = mocks.toast.mock.calls.find(call => call[0] === '已移出书架')?.[2]
  expect(options.action.label).toBe('撤销')
  await act(async () => { options.action.onClick() })
  expect(mocks.add).toHaveBeenCalledWith('n')
  expect(await screen.findByText('可撤销的收藏')).toBeVisible()
})

it('撤销收藏的旧提示在切换账户后不能写入新账户', async () => {
  mocks.shelf.mockResolvedValue({ favorites: [{ novelId: 'n', title: '甲的收藏' }], thoughts: [] })
  const view = render(<MemoryRouter><Bookshelf /></MemoryRouter>)
  await screen.findByText('甲的收藏')
  await removeFromCard('取消收藏')
  await screen.findByText('还没有收藏小说')
  const options = mocks.toast.mock.calls.find(call => call[0] === '已移出书架')?.[2]
  sessionStorage.setItem('user_session_token', 'b'); setStorageUser('b'); mocks.user = { id: 'b' }
  mocks.shelf.mockResolvedValue({ favorites: [], thoughts: [] })
  view.rerender(<MemoryRouter><Bookshelf /></MemoryRouter>)
  await act(async () => { options.action.onClick() })
  expect(mocks.add).not.toHaveBeenCalled()
  expect(getBookshelf()).toEqual([])
})

it('撤销阅读记录采用删除版本之后的时间戳，接纳其他设备较新的位置', async () => {
  mocks.recent.mockResolvedValue({ progress: [{ novelId: 'n', novelTitle: '跨设备阅读', chapterId: 'old', chapterTitle: '旧章节', scrollPercent: .4, updatedAt: 100 }], tombstones: [] })
  mocks.removeProgress.mockResolvedValue({ success: true, skipped: false, progress: null, tombstone: { deletedAt: 200, updatedAt: 200 } })
  render(<MemoryRouter initialEntries={['/bookshelf?view=recent']}><Bookshelf /></MemoryRouter>)
  await screen.findByText('跨设备阅读')
  await removeFromCard('清除记录')
  await screen.findByText('还没有阅读记录')
  const options = mocks.toast.mock.calls.find(call => call[0] === '阅读记录已删除')?.[2]
  mocks.saveProgress.mockResolvedValue({ success: true, skipped: true, progress: { chapterId: 'new', scrollPercent: .8, updatedAt: 300 }, tombstone: null })
  mocks.recent.mockResolvedValue({ progress: [{ novelId: 'n', novelTitle: '跨设备阅读', chapterId: 'new', chapterTitle: '新章节', scrollPercent: .8, updatedAt: 300 }], tombstones: [] })
  await act(async () => { options.action.onClick() })
  expect(mocks.saveProgress).toHaveBeenCalledWith({ novelId: 'n', chapterId: 'old', scrollPercent: .4, clientUpdatedAt: 201 })
  expect(getNovelHistory('n')).toMatchObject({ chapterId: 'new', chapterTitle: '新章节', scrollPercent: .8 })
  expect(screen.getByRole('link', { name: '继续阅读《跨设备阅读》' })).toHaveAttribute('href', '/read/n/new')
  expect(mocks.toast).toHaveBeenCalledWith('阅读记录已变化，保留较新的状态', 'default')
})

it('最近阅读加入收藏后显示云端确认的收藏状态', async () => {
  mocks.recent.mockResolvedValue({ progress: [{ novelId: 'n', novelTitle: '想收藏的书', chapterId: 'c', updatedAt: 100 }], tombstones: [] })
  render(<MemoryRouter initialEntries={['/bookshelf?view=recent']}><Bookshelf /></MemoryRouter>)
  await screen.findByText('想收藏的书')
  mocks.shelf.mockResolvedValue({ favorites: [{ novelId: 'n', title: '想收藏的书' }], thoughts: [] })
  await userEvent.click(screen.getByRole('button', { name: '加入收藏' }))
  expect(mocks.add).toHaveBeenCalledWith('n')
  expect(await screen.findByText('已收藏')).toBeVisible()
})

it('撤销移出收藏时恢复私人备注、多重归类和置顶', async () => {
  mocks.shelf.mockResolvedValue({ favorites: [{ novelId: 'n', title: '留在书架的书', note: '想二刷', groupIds: ['g'], pinned: true, organizationVersion: 2 }], thoughts: [] })
  render(<MemoryRouter><Bookshelf /></MemoryRouter>)
  await screen.findByText('留在书架的书')
  await removeFromCard('取消收藏')
  await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('已移出书架', 'success', expect.anything()))
  const options = mocks.toast.mock.calls.find(call => call[0] === '已移出书架')![2]
  await act(async () => { options.action.onClick() })
  await waitFor(() => expect(mocks.editOrganization).toHaveBeenCalledWith({ novelIds: ['n'], note: '想二刷', pinned: true, groupIds: ['g'], expectedVersion: 0 }, 'adult'))
})

it.each([true, false])('清除期间另一标签页继续阅读，保留本机新位置（有墓碑 %s）', async hasTombstone => {
  mocks.recent.mockResolvedValue({ progress: [{ novelId: 'n', novelTitle: '跨页阅读', chapterId: 'old', updatedAt: 100 }], tombstones: [] })
  let finish!: () => void
  mocks.removeProgress.mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ success: true, progress: null, tombstone: hasTombstone ? { deletedAt: 200 } : null })
  }))
  render(<MemoryRouter initialEntries={['/bookshelf?view=recent']}><Bookshelf /></MemoryRouter>)
  await screen.findByText('跨页阅读')
  await removeFromCard('清除记录')
  saveHistory('n', { novelTitle: '跨页阅读', chapterId: 'later', timestamp: Date.now() + 1 })
  await act(async () => finish())
  await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('阅读位置已更新，保留较新的记录', 'default'))
  expect(getNovelHistory('n')?.chapterId).toBe('later')
  expect(screen.getByRole('link', { name: '继续阅读《跨页阅读》' })).toHaveAttribute('href', '/read/n/later')
})
