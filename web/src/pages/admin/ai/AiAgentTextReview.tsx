import { useMemo, useRef, useState } from 'react'
import type { AgentRewriteSelection } from '@shared/ai-agent'
import { compareAgentText, mergeAgentText } from './agent-text-diff'
import { ArrowLeftRight } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogTrigger } from '@/components/ui/dialog'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { ReadingDialog } from '@/components/shared/ReadingDialog'
import FormField from '@/components/shared/FormField'
import { Textarea } from '@/components/ui/textarea'
import { newOperationId } from '@/lib/api'
import AiAgentTextComparison, { AiAgentTextComparisonToolbar } from './AiAgentTextComparison'
import { useAgentTextComparisonControls } from './useAgentTextComparison'
import styles from './agent-text-review.module.css'

interface Props {
  title: string
  before: string
  after: string
  status: string
  actionLabel: string
  busy: boolean
  warning?: string
  onDiscuss: () => void
  selectionRevision?: string
  savedSelection?: AgentRewriteSelection
  selectionLocked?: boolean
  onAdopt: (selection?: AgentRewriteSelection) => void
  focusedChange?: { before: string; after: string }
  onRefine?: (selection: AgentRewriteSelection, index: number, instruction: string, requestId: string) => Promise<void>
}

export default function AiAgentTextReview({ title, before, after, status, actionLabel, busy, warning, selectionRevision, savedSelection, selectionLocked = false, onDiscuss, onAdopt, onRefine, focusedChange }: Props) {
  const [compareOpen, setCompareOpen] = useState(false)
  const [side, setSide] = useState(focusedChange ? 'focus' : 'after')
  const comparison = useAgentTextComparisonControls()
  const differences = useMemo(() => compareAgentText(before, after), [before, after])
  const allChanges = useMemo(() => differences.filter(part => part.kind !== 'equal').map((_, index) => index), [differences])
  const [choice, setChoice] = useState<AgentRewriteSelection | null>(null)
  const [target, setTarget] = useState<number | null>(null)
  const [instruction, setInstruction] = useState('')
  const [refining, setRefining] = useState(false)
  const [refineError, setRefineError] = useState('')
  const receipt = useRef<{ key: string; id: string; running: boolean } | null>(null)
  const saved = savedSelection?.revision === selectionRevision ? savedSelection : undefined
  const acceptedChanges = (selectionLocked ? saved : choice?.revision === selectionRevision ? choice : saved)?.acceptedChanges ?? allChanges
  const selection = selectionRevision ? {
    total: allChanges.length, acceptedChanges, disabled: busy || refining || selectionLocked,
    onChange: (indexes: number[]) => setChoice({ version: 1, revision: selectionRevision, acceptedChanges: indexes }),
  } : undefined
  const merged = useMemo(() => selectionRevision ? mergeAgentText(differences, acceptedChanges) : after, [selectionRevision, differences, acceptedChanges, after])
  const partial = !!selection && acceptedChanges.length < allChanges.length
  const adoptDisabled = busy || refining || (!selectionLocked && !!selection && merged === before)
  const adoptLabel = selection && !selectionLocked ? '预览所选结果' : actionLabel
  function adoptFromComparison() {
    if (adoptDisabled) return
    setCompareOpen(false)
    if (selectionRevision && !selectionLocked) onAdopt({ version: 1, revision: selectionRevision, acceptedChanges })
    else onAdopt()
  }
  async function refine(index: number) {
    if (!onRefine || !selectionRevision || !instruction.trim() || busy || selectionLocked || receipt.current?.running) return
    const choice: AgentRewriteSelection = { version: 1, revision: selectionRevision, acceptedChanges }
    const key = JSON.stringify([choice, index, instruction.trim()])
    const request = { key, id: receipt.current?.key === key ? receipt.current.id : newOperationId('agent-focus'), running: true }
    receipt.current = request
    setRefining(true)
    setRefineError('')
    try {
      await onRefine(choice, index, instruction.trim(), request.id)
      receipt.current = null
      setTarget(null)
      setInstruction('')
      setCompareOpen(false)
    } catch (error) {
      setRefineError(error instanceof Error ? error.message : '未能提交调整，请重试。')
    } finally {
      request.running = false
      setRefining(false)
    }
  }
  return (
    <section className={styles.review} aria-label="改写建议阅读">
      <header className={styles.heading}>
        <h4>{title}</h4>
        <p role="status">{status}</p>
        {selection && <p role="status">采用 {acceptedChanges.length} / {allChanges.length} 处改动{partial ? ' · 未选处保留原文' : ''}</p>}
        {warning && <p className={styles.warning}>{warning}</p>}
      </header>
      <Tabs className={styles.readingTabs} value={side} onValueChange={setSide}>
        <div className={styles.toolbar}>
          <TabsList aria-label="选择阅读版本">
            {focusedChange && <TabsTrigger value="focus">本轮改动</TabsTrigger>}
            <TabsTrigger value="after">{partial ? '合并结果' : '改写后'}</TabsTrigger>
            <TabsTrigger value="before">原文</TabsTrigger>
          </TabsList>
          <Dialog open={compareOpen} onOpenChange={open => { if (!refining) setCompareOpen(open) }}>
            <DialogTrigger asChild>
              <Button variant="ghost" size="sm"><ArrowLeftRight size={14} aria-hidden="true" />查看差异</Button>
            </DialogTrigger>
            <ReadingDialog
              className={styles.comparisonDialog}
              title={title + ' · 改写对比'}
              description={selection ? "勾选采用的改动，未选处保留原文。无法逐段对应的改动会合并显示；先预览合并结果，再确认保存。" : "按段落对照原文与新版，改动处以底色和文字标记。确认采纳后才更新对应正文。"}
              bodyLabel="原文与改写后正文对比"
              toolbar={<AiAgentTextComparisonToolbar controls={comparison} selection={selection} hasChanges={before !== after} />}
              footer={<div className={styles.actions}>
                <Button variant="ghost" disabled={refining} onClick={() => setCompareOpen(false)}>返回阅读</Button>
                <Button disabled={adoptDisabled} onClick={adoptFromComparison}>{adoptLabel}</Button>
              </div>}
            >
              <AiAgentTextComparison before={before} after={after} controls={comparison} selection={selection}
                renderChangeTools={onRefine && !selectionLocked ? (index, text) => {
                  const canRefine = !!text.trim() && Array.from(text.trim()).length <= 6000
                  if (!canRefine && target !== index) return null
                  return <div className={styles.refine}>
                    {target !== index ? <Button variant="ghost" size="sm" disabled={busy || refining}
                      onClick={() => { setTarget(index); setRefineError('') }}>只调整这一处<span className="sr-only">（第 {index + 1} 处）</span></Button>
                      : <>
                        <FormField label="这一处想怎么改"><Textarea autoFocus value={instruction} maxLength={2000} rows={3}
                          disabled={refining} onChange={event => setInstruction(event.target.value)} /></FormField>
                        {refineError && <p role="alert">{refineError}</p>}
                        <div className={styles.actions}>
                          <Button variant="ghost" disabled={refining} onClick={() => setTarget(null)}>取消调整</Button>
                          <Button disabled={busy || refining || !canRefine || !instruction.trim()} onClick={() => void refine(index)}>
                            {refining ? '正在提交…' : '生成局部建议'}
                          </Button>
                        </div>
                      </>}
                  </div>
                } : undefined} />
            </ReadingDialog>
          </Dialog>
        </div>
        {focusedChange && <TabsContent value="focus" className={styles.reader} tabIndex={0}>
          <div className={styles.prose}>
            <p>这轮调整前</p><blockquote>{focusedChange.before}</blockquote>
            <p>这轮调整后</p><blockquote>{focusedChange.after}</blockquote>
          </div>
        </TabsContent>}
        <TabsContent value="after" className={styles.reader} tabIndex={0}><div className={styles.prose}>{merged || '新版内容为空。'}</div></TabsContent>
        <TabsContent value="before" className={styles.reader} tabIndex={0}><div className={styles.prose}>{before || '原文内容为空。'}</div></TabsContent>
      </Tabs>
      <footer className={styles.actions}>
        <Button variant="ghost" size="sm" onClick={onDiscuss}>继续调整</Button>
        <Button size="sm" disabled={adoptDisabled} onClick={adoptFromComparison}>{adoptLabel}</Button>
      </footer>
    </section>
  )
}
