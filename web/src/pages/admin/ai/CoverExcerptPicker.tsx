import { useEffect, useState } from 'react'
import type { ChapterMeta } from '@shared/types'
import type { CoverExcerpt } from '@shared/cover-workspace'
import { chaptersApi } from '@/lib/api'
import FormField from '@/components/shared/FormField'
import SearchSelect from '@/components/shared/SearchSelect'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { MotionDetails } from '@/components/ui/motion'

export default function CoverExcerptPicker({ novelId, value, disabled, onChange }: {
  novelId: string; value?: CoverExcerpt; disabled: boolean; onChange: (value?: CoverExcerpt) => void
}) {
  const [open, setOpen] = useState(false)
  const [retry, setRetry] = useState(0)
  const [chapters, setChapters] = useState<ChapterMeta[]>([])
  const [chapterId, setChapterId] = useState(value?.chapterId || '')
  const [content, setContent] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!open) return
    let active = true
    setLoading(true)
    setError('')
    void (chapterId ? Promise.all([chaptersApi.list(novelId), chaptersApi.get(chapterId)]) : Promise.all([chaptersApi.list(novelId), null]))
      .then(([list, chapter]) => {
        if (active) { setChapters(list.chapters); setContent(chapter?.chapter.novelId === novelId ? chapter.chapter.content : '') }
      }).catch(cause => { if (active) setError((cause as Error).message) }).finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [open, novelId, chapterId, retry])
  return <MotionDetails className="grid gap-3" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer text-sm font-medium">引用章节原文{value?.quote ? ' · 已选原文' : '（选填）'}</summary>
    {open && <div className="mt-3 grid gap-3">
      <p className="text-xs text-muted-foreground">挑一段适合公开封面的连续原文。生成描述词时会参考这里选中的人物、物件或场景。</p>
      <FormField label="取材章节"><SearchSelect value={chapterId} disabled={disabled || !chapters.length} onChange={id => { setChapterId(id); setContent(''); onChange(undefined) }}
        options={chapters.map(chapter => ({ value: chapter.id, label: `${chapter.order} · ${chapter.title}` }))} placeholder="搜索并选择本书章节" /></FormField>
      {loading && <p role="status" className="text-sm text-muted-foreground">正在读取章节…</p>}
      {error && <div className="flex flex-wrap gap-2"><p role="alert">{error}</p><Button variant="outline" size="sm" onClick={() => setRetry(count => count + 1)}>重试</Button></div>}
      {content && <FormField label="章内原文，可拖选"><Textarea readOnly rows={5} value={content} onSelect={event => {
        if (disabled) return
        const field = event.currentTarget
        const quote = field.value.slice(field.selectionStart, field.selectionEnd).trim()
        if (quote.length >= 4 && quote.length <= 600) onChange({ chapterId, quote })
      }} /></FormField>}
      {chapterId && <FormField label="选中的连续原文（4 至 600 字）"><Textarea maxLength={600} rows={2} disabled={disabled} value={value?.quote || ''} onChange={event => onChange({ chapterId, quote: event.target.value })} /></FormField>}
      {value && <Button variant="ghost" size="sm" disabled={disabled} onClick={() => onChange(undefined)}>清除选段</Button>}
    </div>}
  </MotionDetails>
}
