import { useState } from 'react'
import { CREATIVE_PROJECT_MAX_BYTES, type CreativeProjectImportResult, type CreativeProjectPreview } from '@shared/creative-project'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import FormField from '@/components/shared/FormField'
import { ReadingDialog, ReadingDialogText } from '@/components/shared/ReadingDialog'
import { newOperationId, novelsApi } from '@/lib/api'

const labels: Record<keyof CreativeProjectPreview['counts'], string> = {
  chapters: '正式章节', outline: '大纲安排', drafts: '草稿', branches: '计划分支',
  cards: '写作资料', agreements: '作者约定', covers: '封面与候选',
}

export default function CreativeProjectImportDialog({ onClose, onCompleted }: {
  onClose: () => void
  onCompleted: (result: CreativeProjectImportResult) => void
}) {
  const [file, setFile] = useState<File | null>(null)
  const [preview, setPreview] = useState<CreativeProjectPreview | null>(null)
  const [operationId, setOperationId] = useState('')
  const [stage, setStage] = useState<'preview' | 'import' | null>(null)
  const [error, setError] = useState('')

  async function inspect() {
    if (!file || stage) return
    if (file.size > CREATIVE_PROJECT_MAX_BYTES) { setError('项目包不能超过 48 MiB'); return }
    setStage('preview')
    setError('')
    try { setPreview(await novelsApi.previewCreativeProject(file)); setOperationId(newOperationId()) }
    catch (failure) { setError(failure instanceof Error ? failure.message : '读取项目包失败') }
    finally { setStage(null) }
  }

  async function restore() {
    if (!file || !preview || stage) return
    setStage('import')
    setError('')
    try { onCompleted(await novelsApi.importCreativeProject(file, preview.digest, operationId)) }
    catch (failure) { setError(failure instanceof Error ? failure.message : '导入项目包失败') }
    finally { setStage(null) }
  }

  return <Dialog open onOpenChange={open => { if (!open && !stage) onClose() }}>
    <ReadingDialog title="导入创作项目包" description="先查看包内内容，再恢复为一份仅管理员可见的创作副本。"
      bodyLabel="项目包预览" footer={<>
        <Button variant="outline" disabled={!!stage} onClick={onClose}>取消</Button>
        {preview
          ? <Button disabled={!!stage} onClick={() => void restore()}>{stage === 'import' ? '正在恢复…' : '恢复为新副本'}</Button>
          : <Button disabled={!file || !!stage} onClick={() => void inspect()}>{stage === 'preview' ? '正在预览…' : '预览项目包'}</Button>}
      </>}>
      <FormField label="选择创作项目包">
        <Input type="file" accept=".json,application/json" disabled={!!stage} onChange={event => {
          setFile(event.target.files?.[0] || null)
          setPreview(null)
          setError('')
        }} />
      </FormField>
      {error && <p role="alert">{error}</p>}
      {preview && <ReadingDialogText aria-live="polite">
        <h3>{preview.title}{preview.author ? ` · ${preview.author}` : ''}</h3>
        <ul>{Object.entries(preview.counts).map(([key, count]) =>
          <li key={key}>{labels[key as keyof typeof labels]} {count} 项</li>)}</ul>
      </ReadingDialogText>}
    </ReadingDialog>
  </Dialog>
}
