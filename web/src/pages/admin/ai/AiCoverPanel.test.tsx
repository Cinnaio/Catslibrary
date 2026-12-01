vi.mock('@/lib/ai-task-stream', () => ({ watchAiTask: () => () => {} }))
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  listNovels: vi.fn(),
  settings: vi.fn(),
  tasks: vi.fn(),
  coverCandidates: vi.fn(),
  previewCoverLettering: vi.fn(),
  saveCoverLettering: vi.fn(),
}))

vi.mock('@/lib/api', () => ({
  url: (path: string) => `/api${path}`,
  novelsApi: { list: api.listNovels },
  aiApi: {
    settings: api.settings,
    tasks: api.tasks,
    coverCandidates: api.coverCandidates,
    previewCoverLettering: api.previewCoverLettering,
    saveCoverLettering: api.saveCoverLettering,
  },
  newOperationId: (prefix: string) => `${prefix}-test`,
}))

vi.mock('@/components/feedback', () => ({
  useToast: () => ({ toast: vi.fn() }),
  useConfirm: () => ({ confirm: vi.fn().mockResolvedValue(true) }),
}))

vi.mock("@/components/shared/SearchSelect", () => ({
  default: (props: { options: Array<{ value: string; label: string }>; value: string; onChange: (value: string) => void }) => (
    <select aria-label="目标小说" value={props.value} onChange={(event) => props.onChange(event.target.value)}>
      <option value="">请选择小说</option>
      {props.options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  ),
}))

import AiCoverPanel from './AiCoverPanel'

describe('AiCoverPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    api.listNovels.mockResolvedValue({
      novels: [
        {
          id: 'novel_1',
          title: '测试小说',
          author: '作者',
          description: '',
          coverUrl: 'https://source.example/original-cover.jpg',
          categories: [],
          status: 'ongoing',
          contentRating: 'general',
          sourceUrl: '',
          chapterCount: 1,
          remoteChapterCount: 1,
          updateCheckedAt: 0,
          createdAt: 1,
          updatedAt: 42,
        },
      ],
      totalPages: 1,
    })
    api.settings.mockResolvedValue({ imageProvider: { configured: true }, settings: {} })
    api.tasks.mockResolvedValue({ items: [] })
    api.coverCandidates.mockResolvedValue({ items: [], total: 0 })
  })

  it('最近更新列表使用当前封面端点，而不是原始入库封面 URL', async () => {
    render(<AiCoverPanel />)

    const image = await waitFor(() => {
      const value = Array.from(document.querySelectorAll('img')).find((item) => item.getAttribute('src') === '/api/cover/novel_1?v=42&cover=5&size=320')
      if (!value) throw new Error('最近更新封面尚未渲染')
      return value as HTMLImageElement
    })

    expect(image.getAttribute('src')).toBe('/api/cover/novel_1?v=42&cover=5&size=320')
    expect(image.src).not.toBe('https://source.example/original-cover.jpg')
  })

  it('从小说操作进入时保留深链传入的目标小说', async () => {
    render(<AiCoverPanel initialNovelId="novel_1" />)

    await waitFor(() => {
      const target = screen.getAllByLabelText('目标小说').some((element) => (element as HTMLSelectElement).value === 'novel_1')
      expect(target).toBe(true)
    })
  })

  it('预览书架小图后才能保存排版候选，修改文字会使旧预览失效', async () => {
    const dataUrl = 'data:image/webp;base64,AA=='
    api.coverCandidates.mockResolvedValue({ items: [{ id: 'base', novelId: 'novel_1', dataUrl, metadata: {}, createdAt: 1 }], total: 1 })
    api.previewCoverLettering.mockResolvedValue({ dataUrl, thumbnailUrl: dataUrl })
    api.saveCoverLettering.mockResolvedValue({ candidateId: 'lettered' })
    render(<AiCoverPanel initialNovelId="novel_1" />)
    fireEvent.click(await screen.findByRole('button', { name: /^排版$/ }))
    const save = screen.getByRole('button', { name: '保存排版候选' })
    const preview = screen.getByRole('button', { name: '预览排版' })
    expect(save).toBeDisabled()
    fireEvent.click(preview)
    expect(await screen.findByRole('img', { name: '书架小尺寸的封面' })).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('封面书名'), { target: { value: '重排的书名' } })
    expect(save).toBeDisabled()
    fireEvent.click(preview)
    await waitFor(() => expect(save).toBeEnabled())
    fireEvent.click(save)
    await waitFor(() => expect(api.saveCoverLettering).toHaveBeenCalledWith('novel_1', 'base', expect.objectContaining({ title: '重排的书名' }), 'cover-candidate-test'))
  })
})
