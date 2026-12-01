import { useEffect, useRef, useState, type PointerEvent } from 'react'
import type { CoverEditArea, CoverLettering, CoverLetteringPreview } from '@shared/cover-workspace'
import { aiApi, newOperationId, type AiCoverCandidate, type AiProviderPreset } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import FormField from '@/components/shared/FormField'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import styles from './cover-candidate-tools.module.css'

type Mode = 'lettering' | 'inspect' | 'edit'
const areaLabels = { x: '左边距', y: '上边距', width: '宽度', height: '高度' } as const

export default function CoverCandidateTools({ novelId, title, author, candidate, candidates, disabled, onSaved }: {
  novelId: string; title: string; author: string; candidate: AiCoverCandidate; candidates: AiCoverCandidate[]; disabled: boolean
  onSaved: (id: string) => void | Promise<void>
}) {
  const [mode, setMode] = useState<Mode>()
  const [lettering, setLettering] = useState<CoverLettering>(candidate.metadata?.lettering || { title: title.slice(0, 100), author: author.slice(0, 60), layout: 'bottom', style: 'bold', ink: 'light', size: 100 })
  const [preview, setPreview] = useState<CoverLetteringPreview>()
  const [comparison, setComparison] = useState('')
  const [presets, setPresets] = useState<AiProviderPreset[]>([])
  const [preset, setPreset] = useState('')
  const [question, setQuestion] = useState('')
  const [review, setReview] = useState('')
  const [area, setArea] = useState<CoverEditArea>({ x: .18, y: .18, width: .45, height: .35 })
  const [instruction, setInstruction] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const alive = useRef(true)
  const drag = useRef<{ x: number; y: number } | null>(null)
  const receipts = useRef<Record<string, string>>({})
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  useEffect(() => {
    if (mode !== 'inspect') return
    let current = true
    void aiApi.providerPresets().then(result => { if (current) setPresets(result.presets.filter(item => item.scope === 'text')) }).catch(() => {})
    return () => { current = false }
  }, [mode])
  const blocked = disabled || busy
  const validArea = area.width >= .04 && area.height >= .04 && area.x >= 0 && area.y >= 0 && area.x + area.width <= 1.00001 && area.y + area.height <= 1.00001
  const receipt = (key: string) => receipts.current[key] ||= newOperationId('cover-candidate')

  function update(fields: Partial<CoverLettering>) { setLettering({ ...lettering, ...fields }); setPreview(undefined) }
  async function run(work: () => Promise<void>) {
    if (blocked) return
    setBusy(true); setError('')
    try { await work() } catch (e) { if (alive.current) setError(e instanceof Error ? e.message : '封面操作失败') }
    finally { if (alive.current) setBusy(false) }
  }
  function point(event: PointerEvent<HTMLDivElement>) {
    const bounds = event.currentTarget.getBoundingClientRect()
    return { x: Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width)),
      y: Math.max(0, Math.min(1, (event.clientY - bounds.top) / bounds.height)) }
  }
  function move(event: PointerEvent<HTMLDivElement>) {
    const start = drag.current
    if (!start) return
    const end = point(event)
    setArea({ x: Math.min(start.x, end.x), y: Math.min(start.y, end.y), width: Math.abs(start.x - end.x), height: Math.abs(start.y - end.y) })
  }
  return <section className={styles.panel} aria-label="封面候选精修" aria-busy={busy}>
    <div className={styles.actions}>{([['lettering', '排版'], ['inspect', '看图比较'], ['edit', '局部改图']] as const).map(([key, label]) => <Button key={key} variant={mode === key ? 'secondary' : 'outline'} size="sm" disabled={blocked} aria-pressed={mode === key}
      onClick={() => { setMode(mode === key ? undefined : key); setError('') }}>{label}</Button>)}</div>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {busy && <p role="status" className="text-sm text-muted-foreground">正在处理…</p>}
    {mode === 'lettering' && <>
      <p className="text-xs text-muted-foreground">从无字底图排版。保存为新候选后，可再次调整书名与作者。</p>
      <FormField label="封面书名"><Textarea value={lettering.title} maxLength={100} rows={2} disabled={blocked} onChange={event => update({ title: event.target.value })} /></FormField>
      <FormField label="封面作者"><Input value={lettering.author} maxLength={60} disabled={blocked} onChange={event => update({ author: event.target.value })} /></FormField>
      <div className={styles.fields}>
        <FormField label="排版位置"><Select value={lettering.layout} disabled={blocked} onValueChange={value => update({ layout: value as CoverLettering['layout'] })}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent><SelectItem value="top">顶部横排</SelectItem><SelectItem value="bottom">底部横排</SelectItem><SelectItem value="vertical">右侧竖排</SelectItem></SelectContent></Select></FormField>
        <FormField label="字重"><Select value={lettering.style} disabled={blocked} onValueChange={value => update({ style: value as CoverLettering['style'] })}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent><SelectItem value="regular">宋体常规</SelectItem><SelectItem value="bold">宋体粗体</SelectItem></SelectContent></Select></FormField>
        <FormField label="字色"><Select value={lettering.ink} disabled={blocked} onValueChange={value => update({ ink: value as CoverLettering['ink'] })}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent><SelectItem value="light">暖白</SelectItem><SelectItem value="dark">深墨</SelectItem></SelectContent></Select></FormField>
        <FormField label={`字号 ${lettering.size}%`}><Input type="range" min={65} max={145} step={5} disabled={blocked} value={lettering.size} onChange={event => update({ size: Number(event.target.value) })} /></FormField>
      </div>
      {preview && <div className={styles.previews}>
        <figure><img src={preview.dataUrl} alt="封面排版预览" /><figcaption>封面预览</figcaption></figure>
        <figure><img src={preview.thumbnailUrl} alt="书架小尺寸的封面" /><figcaption>书架小图</figcaption></figure>
      </div>}
      <div className={styles.actions}>
        <Button variant="outline" size="sm" disabled={blocked || !lettering.title.trim()} onClick={() => void run(async () => { const result = await aiApi.previewCoverLettering(novelId, candidate.id, lettering); if (alive.current) setPreview(result) })}>预览排版</Button>
        <Button size="sm" disabled={blocked || !preview} onClick={() => void run(async () => { const { candidateId } = await aiApi.saveCoverLettering(novelId, candidate.id, lettering, receipt(`type:${JSON.stringify(lettering)}`)); if (alive.current) await onSaved(candidateId) })}>保存排版候选</Button>
      </div>
    </>}
    {mode === 'inspect' && <>
      <FormField label="对照候选"><Select value={comparison || 'none'} disabled={blocked} onValueChange={id => { setComparison(id === 'none' ? '' : id); setReview('') }}>
        <SelectTrigger><SelectValue /></SelectTrigger><SelectContent><SelectItem value="none">仅看当前候选</SelectItem>{candidates.map((item, index) => item.id === candidate.id ? null : <SelectItem key={item.id} value={item.id}>候选 {index + 1}</SelectItem>)}</SelectContent>
      </Select></FormField>
      <FormField label="支持视觉的文本模型"><Select value={preset || 'default'} disabled={blocked} onValueChange={value => { setPreset(value === 'default' ? '' : value); setReview('') }}>
        <SelectTrigger><SelectValue /></SelectTrigger><SelectContent><SelectItem value="default">默认文本模型</SelectItem>{presets.map(item => <SelectItem key={item.id} value={item.id}>{item.name} · {item.model}</SelectItem>)}</SelectContent>
      </Select></FormField>
      <FormField label="想请助手看什么（选填）"><Input maxLength={800} value={question} disabled={blocked} onChange={event => { setQuestion(event.target.value); setReview('') }} /></FormField>
      <Button variant="outline" size="sm" disabled={blocked} onClick={() => void run(async () => {
        const key = `inspect:${JSON.stringify([candidate.id, comparison, question, preset])}`
        const result = await aiApi.inspectCoverImages(novelId, [candidate.id, ...(comparison ? [comparison] : [])], question, preset, receipt(key))
        delete receipts.current[key]
        if (alive.current) setReview(result.review)
      })}>查看图片并给出建议</Button>
      {review && <p className={styles.review}>{review}</p>}
    </>}
    {mode === 'edit' && <>
      <p className="text-xs text-muted-foreground">拖出编辑范围，或用百分比调整。新候选只合成框内的编辑结果。</p>
      <div className={styles.editCanvas} onPointerDown={event => { if (!blocked) { drag.current = point(event); event.currentTarget.setPointerCapture(event.pointerId) } }}
        onPointerMove={move} onPointerUp={event => { move(event); drag.current = null }} onPointerCancel={() => { drag.current = null }}>
        <img src={candidate.dataUrl} alt="待局部编辑的封面" draggable={false} />
        <span aria-hidden="true" className={styles.region} style={{ left: `${area.x * 100}%`, top: `${area.y * 100}%`, width: `${area.width * 100}%`, height: `${area.height * 100}%` }} />
      </div>
      <div className={styles.fields}>{(Object.keys(areaLabels) as Array<keyof CoverEditArea>).map(key => <FormField key={key} label={`${areaLabels[key]}（%）`}>
        <Input type="number" value={Math.round(area[key] * 100)} min={0} max={100} disabled={blocked} onChange={event => setArea({ ...area, [key]: Math.max(0, Math.min(100, Number(event.target.value))) / 100 })} />
      </FormField>)}</div>
      <FormField label="框内要怎么改"><Textarea value={instruction} maxLength={1600} disabled={blocked} onChange={event => setInstruction(event.target.value)} rows={2} /></FormField>
      <Button variant="outline" size="sm" disabled={blocked || !validArea || !instruction.trim()} onClick={() => void run(async () => { const { candidateId } = await aiApi.editCoverRegion(novelId, candidate.id, area, instruction, receipt(`edit:${JSON.stringify([area, instruction])}`)); if (alive.current) await onSaved(candidateId) })}>生成局部编辑候选</Button>
    </>}
  </section>
}
