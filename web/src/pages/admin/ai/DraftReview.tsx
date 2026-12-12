import AiStreamPreview from '@/components/shared/AiStreamPreview'
import type { AiTextProgress } from '@shared/ai-text-progress'
import { useEffect, useRef, useState } from 'react'
import { aiApi, type AiWritingReview, type AiWritingReviewAttempt } from '@/lib/api'
import { Button } from '@/components/ui/button'

export default function DraftReview(props: {
  draftId: string
  contentRevision: string
  disabled?: boolean
  onDiscussFinding?: (finding: AiWritingReview['findings'][number]) => void
  onRewriteFinding?: (report: AiWritingReview, index: number, choiceIndex?: number) => Promise<void>
}) {
  const [literary, setLiterary] = useState(false)
  const read = literary ? aiApi.writing.getLiteraryReview : aiApi.writing.getDraftReview
  const run = literary ? aiApi.writing.reviewLiterary : aiApi.writing.reviewDraft
  const [report, setReport] = useState<AiWritingReview | null>(null)
  const [attempt, setAttempt] = useState<AiWritingReviewAttempt | null>(null)
  const [busy, setBusy] = useState(false)
  const [rewriting, setRewriting] = useState<number | null>(null)
  const [error, setError] = useState('')
  const [progress, setProgress] = useState<AiTextProgress | null>(null)
  const version = useRef(0)
  useEffect(() => {
    const current = ++version.current
    setBusy(false)
    setRewriting(null)
    setProgress(null)
    setReport(null)
    setAttempt(null)
    setError('')
    let cancelled = false
    void read(props.draftId)
      .then(({ report, attempt }) => {
        if (!cancelled && current === version.current) { setReport(report); setAttempt(attempt || null) }
      })
      .catch(() => { if (!cancelled && current === version.current) setError('读取检查记录失败，可以重试。') })
    return () => {
      cancelled = true
      version.current++
    }
  }, [props.draftId, props.contentRevision, read])
  const stale = report && (report.stale || report.draftRevision !== props.contentRevision)
  const partial = report?.completeness === 'partial'
  const failedAttempt = attempt?.status === 'failed' && attempt.draftRevision === props.contentRevision
  async function check() {
    const current = ++version.current
    setProgress(null)
    setBusy(true)
    setError('')
    try {
      const result = await run(props.draftId, props.contentRevision, (next) => { if (current === version.current) setProgress(next) })
      if (current === version.current) { setReport(result.report); setAttempt(null) }
    } catch (err) {
      if (current === version.current) setError((err as Error).message)
      try {
        const saved = await read(props.draftId)
        if (current === version.current) { setReport(saved.report); setAttempt(saved.attempt || null) }
      } catch { /* Keep the visible failure and any already verified findings. */ }
    } finally {
      if (current === version.current) setBusy(false)
    }
  }
  async function rewrite(input: AiWritingReview, index: number, choiceIndex?: number) {
    if (!props.onRewriteFinding || rewriting !== null || busy) return
    const current = version.current
    setRewriting(index)
    setError('')
    try { await props.onRewriteFinding(input, index, choiceIndex) }
    catch (err) { if (current === version.current) setError((err as Error).message) }
    finally { if (current === version.current) setRewriting(null) }
  }
  return (
    <section className="grid gap-3 pt-4" aria-label="草稿质量检查">
      <div role="group" aria-label="审阅类型" className="flex flex-wrap gap-2">
        {['事实核对', '文学审阅'].map((label, index) => {
          const active = literary === (index === 1)
          return <Button key={label} type="button" size="sm" variant={active ? 'default' : 'outline'} aria-pressed={active}
            disabled={busy || rewriting !== null} onClick={() => { if (!active) { setReport(null); setError(''); setAttempt(null); setLiterary(!literary) } }}>
            {label}
          </Button>
        })}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          {!props.onDiscussFinding && <h3 className="text-sm font-medium">草稿质量检查</h3>}
          <p className="mt-1 text-xs text-muted-foreground">
            {literary ? '看人物口吻、情绪、重复描写、景物和节奏。单独调用文本模型，完整结果可复用。润色只生成预览，由你决定是否采纳。' : props.onDiscussFinding ? '核对任务保存的作者要求，以及正文与已有材料是否一致。检查会调用文本模型，完整结果可复用。'
              : '检查连续性、未解伏笔与关系发展。完整结果按正文与材料版本复用；重试失败或不完整的检查会再次调用模型。'}
          </p>
        </div>
        <Button type="button" size="sm" variant="outline" disabled={props.disabled || busy || rewriting !== null} onClick={() => void check()}>
          {busy ? '检查中…' : error || failedAttempt || partial ? '重试检查' : literary ? report ? '重新审阅' : '开始文学审阅' : report ? '重新检查' : '检查草稿'}
        </Button>
      </div>
      {busy && <AiStreamPreview progress={progress} structured />}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {failedAttempt && !error && <p role="alert" className="text-sm text-destructive">{attempt.message || '上次检查未完成，可以重试。'}</p>}
      {stale && (
        <p role="status" className="text-sm text-muted-foreground">
          草稿或来源已变化，下面是旧版本检查，请重新检查。
        </p>
      )}
      {report && (
        <>
          <p className="text-xs text-muted-foreground">
            检查时间：{new Date(report.updatedAt).toLocaleString('zh-CN')} · 结果供作者审阅，不自动改写正文或决定发布。
          </p>
          {partial && <p role="status" className="text-sm text-muted-foreground">检查不完整：{report.rejectedFindings || 0} 项未通过引句或格式校验，未予展示。下面仅保留可核验的 {report.findings.length} 项；这不表示其余内容没有问题，可重试检查。</p>}
          {!partial && !report.findings.length && <p className="text-sm">{literary ? '本次没有可定位的润色建议。' : '在本次提供的材料范围内未发现有证据支持的问题，仍需人工审阅。'}</p>}
          {report.findings.map((finding, i) => (
            <div key={i} className={props.onDiscussFinding ? 'grid gap-2 pb-3' : 'grid gap-2 border-b border-border pb-3'}>
              <p className="text-sm font-medium">
                {finding.draftContinuity ? '章内衔接' : finding.continuity === 'conflict' ? '前文冲突 · 有原文可核对' : finding.continuity === 'check' ? '一致性 · 待核对' :
                  `${{ consistency: '一致性', foreshadow: '伏笔提醒', relationship: '关系发展', requirement: '作者要求', voice: '人物口吻', emotion: '情绪表达', repetition: '重复描写', setting: '场景描写', pacing: '叙事节奏' }[finding.category]} · ${finding.severity === 'warning' ? '建议核对' : '供参考'}`}
              </p>
              <p className="whitespace-pre-wrap break-words text-sm">{finding.description}</p>
              {finding.draftQuote && (
                <blockquote className="whitespace-pre-wrap break-words text-sm text-muted-foreground">草稿：“{finding.draftQuote}”</blockquote>
              )}
              {finding.direction && <p className="text-sm leading-6"><strong>润色方向</strong>　{finding.direction}</p>}
              {finding.draftContinuity?.relatedQuotes.map((quote, j) => (
                <blockquote key={j} className="whitespace-pre-wrap break-words text-xs leading-5 text-muted-foreground">关联原句：“{quote}”</blockquote>
              ))}
              {finding.evidence.map((e, j) => (
                <p key={j} className="break-words text-xs leading-5 text-muted-foreground">
                  来源 {report.sources.find((s) => s.id === e.sourceId)?.title || e.sourceId}：“{e.quote}”
                </p>
              ))}
              {!stale && finding.draftQuote && (
                <div className="flex flex-wrap gap-2">
                  {props.onRewriteFinding && finding.draftContinuity?.choices.map((choice, j) => (
                    <Button key={j} size="sm" variant="outline" className="h-auto min-h-9 whitespace-normal text-left" disabled={props.disabled || busy || rewriting !== null} onClick={() => void rewrite(report, i, j)}>
                      {rewriting === i ? '正在提交…' : `生成修正 · ${choice.direction}`}
                    </Button>
                  ))}
                  {props.onRewriteFinding && !finding.draftContinuity && finding.continuity !== 'check' && <Button size="sm" variant="outline" disabled={props.disabled || busy || rewriting !== null} onClick={() => void rewrite(report, i)}>
                    {rewriting === i ? '正在提交…' : literary ? '生成选段润色预览' : finding.continuity === 'conflict' ? '为这一处生成修正' : '为这一段生成改写'}
                  </Button>}
                  {props.onDiscussFinding && <Button size="sm" variant="ghost" disabled={props.disabled || busy || rewriting !== null} onClick={() => props.onDiscussFinding?.(finding)}>
                    {finding.draftContinuity || finding.continuity === 'check' ? '带到对话中核对' : '带到对话中修改'}
                  </Button>}
                </div>
              )}
            </div>
          ))}
        </>
      )}
    </section>
  )
}
