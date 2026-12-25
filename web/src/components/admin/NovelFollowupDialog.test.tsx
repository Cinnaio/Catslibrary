import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import NovelFollowupDialog from './NovelFollowupDialog'
vi.mock('./NovelRelatedSources', () => ({ default: () => <div>附加文件更新 · 章节名与顺序</div> }))
vi.mock('@/lib/api', () => ({ authFetch: (value: string, init: RequestInit) => fetch(value, init) }))
vi.mock('@/components/shared/SearchSelect', () => ({
  default: ({ options, value, onChange, ...props }: any) => (
    <select aria-labelledby={props['aria-labelledby']} value={value} onChange={(event) => onChange(event.target.value)}>
      {options.map((option: any) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  ),
}))
const state = { enabled: false, intervalHours: 6, nextCheckAt: 0, checkedAt: 0, result: 'idle', message: '', addedCount: 0, hasConfig: true, ongoing: true }

it('按网页、备用源和书库显示同一次更新及其实际入库明细', async () => {
  const path = {
    jobId: 'update-1', startedAt: Date.now(), taskAvailable: true,
    primary: { label: 'site.example', status: 'completed', message: '', addedCount: 1, chapters: [{ order: 101, title: '第一百零一章 雨夜' }] },
    backup: { label: '蓝奏日更', status: 'added', addedCount: 1, chapters: [{ order: 102, title: '第一百零二章 家书' }] },
  }
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ...state, backupLabel: '蓝奏日更', paths: [path] }) })
  vi.stubGlobal('fetch', fetch)
  render(<NovelFollowupDialog novel={{ id: 'n', title: '测试书' }} onClose={() => {}} />)
  await screen.findByRole('button', { name: '检查更新' })
  await userEvent.click(screen.getByRole('tab', { name: '更新路径' }))
  expect(screen.getByRole('list', { name: '本次更新步骤' })).toBeVisible()
  expect(screen.getByText('本次入库 2 章')).toBeVisible()
  const details = screen.getAllByText('查看1章')
  await userEvent.click(details[0]!)
  expect(screen.getByText('第一百零一章 雨夜')).toBeVisible()
  await userEvent.click(details[1]!)
  expect(screen.getByText('第一百零二章 家书')).toBeVisible()
  expect(screen.queryByRole('button', { name: '保存网页追更设置' })).not.toBeInTheDocument()
})

it('会话失效保留追更开关并明确等待重新登录', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ ...state, enabled: true, result: 'failed', blockedReason: '请重新登录 PO18', message: '请重新登录 PO18' }),
    }),
  )
  render(<NovelFollowupDialog novel={{ id: 'n', title: '测试书' }} onClose={() => {}} />)
  expect(await screen.findByText('等待书源恢复')).toBeVisible()
  expect(screen.getByRole('switch', { name: '自动追更' })).toBeChecked()
})
afterEach(() => vi.unstubAllGlobals())
it('仅在设置改变后显示保存，保存成功后恢复检查更新动作', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce({ ok: true, json: async () => state })
    .mockResolvedValue({ ok: true, json: async () => ({ ...state, enabled: true, intervalHours: 3 }) })
  vi.stubGlobal('fetch', fetch)
  render(<NovelFollowupDialog novel={{ id: 'n', title: '测试书' }} onClose={() => {}} />)
  const toggle = await screen.findByRole('switch', { name: '自动追更' })
  expect(screen.queryByRole('button', { name: '保存网页追更设置' })).not.toBeInTheDocument()
  fireEvent.click(toggle)
  fireEvent.change(screen.getByRole('combobox', { name: '检查频率' }), { target: { value: '3' } })
  fireEvent.click(screen.getByRole('button', { name: '保存网页追更设置' }))
  await screen.findByText('追更设置已保存')
  expect(JSON.parse(fetch.mock.calls[1]![1].body)).toEqual({ novelId: 'n', action: 'followup-save', enabled: true, intervalHours: 3 })
  expect(screen.queryByRole('button', { name: '保存网页追更设置' })).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: '检查网页更新' })).toBeEnabled()
  await waitFor(() => expect(screen.getByRole('button', { name: '检查网页更新' })).toHaveFocus())
})
it('未配置爬虫时不能开启或手动更新', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ...state, hasConfig: false }) }))
  render(<NovelFollowupDialog novel={{ id: 'n', title: '测试书' }} onClose={() => {}} />)
  await screen.findByRole('button', { name: '绑定网页来源' })
  expect(screen.queryByRole('switch', { name: '自动追更' })).not.toBeInTheDocument()
  expect(screen.queryByRole('combobox', { name: '检查频率' })).not.toBeInTheDocument()
  expect(screen.queryByText(/请先在抓取中心/)).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: '检查网页更新' })).not.toBeInTheDocument()
})
it('完结作品默认关闭但允许手动开启并保存', async () => {
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ...state, ongoing: false }) })
  vi.stubGlobal('fetch', fetch)
  render(<NovelFollowupDialog novel={{ id: 'done', title: '完结作品' }} onClose={() => {}} />)
  const checkbox = await screen.findByRole('switch', { name: '自动追更' })
  expect(checkbox).toBeEnabled()
  expect(checkbox).not.toBeChecked()
  expect(screen.getByText('已完结作品默认不追更；如需继续检查，可手动开启。')).toBeInTheDocument()
  fireEvent.click(checkbox)
  fireEvent.click(screen.getByRole('button', { name: '保存网页追更设置' }))
  await screen.findByText('追更设置已保存')
  expect(JSON.parse(fetch.mock.calls[1]![1].body)).toMatchObject({ novelId: 'done', enabled: true })
})
it('手动更新出错时显示服务端原因并允许重试', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce({ ok: true, json: async () => state })
    .mockResolvedValueOnce({ ok: false, json: async () => ({ error: '源站不可达' }) })
  vi.stubGlobal('fetch', fetch)
  render(<NovelFollowupDialog novel={{ id: 'n', title: '测试书' }} onClose={() => {}} />)
  await screen.findByRole('switch', { name: '自动追更' })
  fireEvent.click(screen.getByRole('button', { name: '检查网页更新' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('源站不可达')
  await waitFor(() => expect(screen.getByRole('button', { name: '检查网页更新' })).toBeEnabled())
})

it('追更窗口显示待入库中的受保护数量，并说明访问权限', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ ...state, pendingChapterCount: 4, pendingProtectedChapterCount: 2, pendingPublicChapterCount: 2, pendingUnknownChapterCount: 0 }),
    }),
  )
  render(<NovelFollowupDialog novel={{ id: 'n', title: '测试书' }} onClose={() => {}} />)
  expect(await screen.findByText('待入库 4 章')).toBeInTheDocument()
  expect(screen.getByText('目录可抓取 2 章')).toBeInTheDocument()
  expect(screen.getByText('受保护 2 章')).toBeInTheDocument()
  expect(screen.getByText(/受保护不代表无法抓取/)).toBeInTheDocument()
})

it('TXT 书可绑定网页来源，但来源保存不会隐式开启追更', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce({ ok: true, json: async () => ({ ...state, hasConfig: false, chapterCount: 52, importSourceLabel: '测试书.txt' }) })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ ...state, enabled: false, sourceUrl: 'https://source.example/books/123' }) })
  vi.stubGlobal('fetch', fetch)
  render(<NovelFollowupDialog novel={{ id: 'txt', title: '测试书' }} onClose={() => {}} />)
  fireEvent.click(await screen.findByRole('button', { name: '绑定网页来源' }))
  expect(screen.getByText(/本地已入库 52 章/)).toBeVisible()
  expect(screen.getByText(/文件导入：测试书.txt/)).toBeVisible()
  fireEvent.change(screen.getByLabelText('作品目录链接'), { target: { value: 'https://source.example/books/123' } })
  fireEvent.click(screen.getByRole('button', { name: '保存网页来源' }))
  expect(await screen.findByRole('switch', { name: '自动追更' })).not.toBeChecked()
  expect(JSON.parse(fetch.mock.calls[1]![1].body)).toEqual({ novelId: 'txt', action: 'followup-source-save', sourceUrl: 'https://source.example/books/123' })
  expect(fetch).toHaveBeenCalledTimes(2)
})

it('网页配置失效后仍可明确暂停，保留已有频率', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce({ ok: true, json: async () => ({ ...state, enabled: true, hasConfig: false, intervalHours: 12 }) })
    .mockResolvedValue({ ok: true, json: async () => ({ ...state, enabled: false, hasConfig: false, intervalHours: 12 }) })
  vi.stubGlobal('fetch', fetch)
  render(<NovelFollowupDialog novel={{ id: 'stale', title: '失效来源' }} onClose={() => {}} />)
  const checkbox = await screen.findByRole('switch', { name: '自动追更' })
  expect(checkbox).toBeEnabled()
  fireEvent.click(checkbox)
  fireEvent.click(screen.getByRole('button', { name: '保存网页追更设置' }))
  await screen.findByText('追更设置已保存')
  expect(JSON.parse(fetch.mock.calls[1]![1].body)).toEqual({ novelId: 'stale', action: 'followup-save', enabled: false, intervalHours: 12 })
})

it('切换来源页签保留未保存的追更设置，文件页不显示网页动作', async () => {
  const user = userEvent.setup()
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => state })
  vi.stubGlobal('fetch', fetch)
  render(<NovelFollowupDialog novel={{ id: 'n', title: '测试书' }} onClose={() => {}} />)
  await user.click(await screen.findByRole('switch', { name: '自动追更' }))
  await user.selectOptions(screen.getByRole('combobox', { name: '检查频率' }), '3')
  await user.click(screen.getByRole('tab', { name: '附加文件' }))
  expect(screen.queryByRole('switch', { name: '自动追更' })).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: '保存网页追更设置' })).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: '检查网页更新' })).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: /^关闭$/ })).toBeVisible()
  await user.click(screen.getByRole('tab', { name: /网页追更/ }))
  expect(screen.getByRole('switch', { name: '自动追更' })).toBeChecked()
  expect(screen.getByRole('combobox', { name: '检查频率' })).toHaveValue('3')
  await user.click(screen.getByRole('button', { name: '保存网页追更设置' }))
  await screen.findByText('追更设置已保存')
  expect(JSON.parse(fetch.mock.calls[1]![1].body)).toEqual({ novelId: 'n', action: 'followup-save', enabled: true, intervalHours: 3 })
})

it('切换页签保留网页来源输入，不因导航请求保存', async () => {
  const user = userEvent.setup()
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ...state, hasConfig: false }) })
  vi.stubGlobal('fetch', fetch)
  render(<NovelFollowupDialog novel={{ id: 'n', title: '测试书' }} onClose={() => {}} />)
  await user.click(await screen.findByRole('button', { name: '绑定网页来源' }))
  await user.type(screen.getByLabelText('作品目录链接'), 'https://example.com/book')
  await user.click(screen.getByRole('tab', { name: '章节目录' }))
  await user.click(screen.getByRole('tab', { name: /网页追更/ }))
  expect(screen.getByLabelText('作品目录链接')).toHaveValue('https://example.com/book')
  expect(fetch).toHaveBeenCalledTimes(1)
  await user.click(screen.getByRole('button', { name: '取消来源调整' }))
  await waitFor(() => expect(screen.getByRole('button', { name: '绑定网页来源' })).toHaveFocus())
})

it('事件详情保持直接查看和取消设置调整的流程', async () => {
  const user = userEvent.setup()
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => state }))
  render(
    <MemoryRouter>
      <NovelFollowupDialog novel={{ id: 'n', title: '测试书' }} variant="event" onClose={() => {}} />
    </MemoryRouter>,
  )
  await screen.findByText('最新检查结果')
  expect(screen.queryByRole('tablist')).not.toBeInTheDocument()
  expect(screen.queryByRole('tabpanel')).not.toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: '调整追更设置' }))
  await user.click(screen.getByRole('switch', { name: '自动追更' }))
  await user.click(screen.getByRole('button', { name: '取消调整' }))
  await user.click(screen.getByRole('button', { name: '调整追更设置' }))
  expect(screen.getByRole('switch', { name: '自动追更' })).not.toBeChecked()
})

it('没有主备任务也能按章名查询当前正文来源', async () => {
  const fetch = vi.fn(async (url: string) => ({ ok: true, json: async () => url.includes('chapter-origins')
    ? { items: [{ id: 'a', order: 42, title: '夜航', origin: '蓝奏备用源 · 更新.txt', savedAt: null }], hasMore: false }
    : { ...state, hasChapterOrigins: true, paths: [] } }))
  vi.stubGlobal('fetch', fetch)
  render(<NovelFollowupDialog novel={{ id: 'n', title: '测试书' }} onClose={() => {}} />)
  await userEvent.click(await screen.findByRole('tab', { name: '更新路径' }))
  expect(await screen.findByText('蓝奏备用源 · 更新.txt')).toBeVisible()
  await userEvent.type(screen.getByRole('searchbox', { name: '查找章节来源' }), '夜航')
  await waitFor(() => expect(fetch.mock.calls.some(([url]) => url.includes('q=' + encodeURIComponent('夜航')))).toBe(true))
})
