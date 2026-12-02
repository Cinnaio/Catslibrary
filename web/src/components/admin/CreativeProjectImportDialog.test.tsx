import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import CreativeProjectImportDialog from './CreativeProjectImportDialog'

const api = vi.hoisted(() => ({ preview: vi.fn(), restore: vi.fn() }))
vi.mock('@/lib/api', () => ({
  newOperationId: () => 'confirmed-copy',
  novelsApi: { previewCreativeProject: api.preview, importCreativeProject: api.restore },
}))

it('confirms the previewed file and resets the confirmation when the file changes', async () => {
  api.preview.mockResolvedValue({ title: '河岸的信', author: '林舟', digest: 'preview-digest',
    counts: { chapters: 2, outline: 3, drafts: 1, branches: 1, cards: 2, agreements: 0, covers: 2 } })
  api.restore.mockResolvedValue({ novelId: 'copy', title: '河岸的信（创作副本）' })
  const onCompleted = vi.fn()
  render(<CreativeProjectImportDialog onClose={() => {}} onCompleted={onCompleted} />)
  const upload = screen.getByLabelText('选择创作项目包')
  const first = new File(['{}'], 'first.catproject.json')
  const second = new File(['{}'], 'second.catproject.json')
  fireEvent.change(upload, { target: { files: [first] } })
  fireEvent.click(screen.getByRole('button', { name: '预览项目包' }))
  expect(await screen.findByText('草稿 1 项')).toBeInTheDocument()
  expect(api.restore).not.toHaveBeenCalled()
  fireEvent.change(upload, { target: { files: [second] } })
  expect(screen.queryByRole('button', { name: '恢复为新副本' })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: '预览项目包' }))
  fireEvent.click(await screen.findByRole('button', { name: '恢复为新副本' }))
  await waitFor(() => expect(onCompleted).toHaveBeenCalledWith({ novelId: 'copy', title: '河岸的信（创作副本）' }))
  expect(api.restore).toHaveBeenCalledWith(second, 'preview-digest', 'confirmed-copy')
})
