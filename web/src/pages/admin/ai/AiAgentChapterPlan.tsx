import AiAgentStoryThreads from './AiAgentStoryThreads'
import { useEffect, useRef, useState } from 'react'
import { AGENT_CHAPTER_PLAN_LIMITS, type AgentChapterPlan, type AgentChapterPlanInput, type AgentPlanInputs, type AgentReferenceSelection } from '@shared/ai-agent'
import { agentApi } from '@/lib/ai-agent-api'
import { request } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Dialog, DialogTrigger } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import FormField from '@/components/shared/FormField'
import { ReadingDialog } from '@/components/shared/ReadingDialog'
import { MotionDetails } from '@/components/ui/motion'
import styles from './agent-chapter-plan.module.css'
import AiAgentPlanBranches from './AiAgentPlanBranches'
import AiAgentOutline from './AiAgentOutline'
import AiAgentTextComparison, { AiAgentTextComparisonToolbar } from './AiAgentTextComparison'
import { useAgentTextComparisonControls } from './useAgentTextComparison'
import { chapterPlanLabels as labels, chapterPlanFields as fields } from './agent-chapter-plan-fields'

const empty: AgentChapterPlanInput = { title: '', goal: '', beats: '', characters: '', ending: '', constraints: '', targetWords: 2000 }

export default function AiAgentChapterPlan({ sessionId, novelId = '', afterChapterId = '', storyThreadsAvailable = false, outlineWorkflowAvailable = false, plan, branchesAvailable = false, outlineAvailable = false, planInputsAvailable = false, referenceSelection, disabled, onChanged, onStart, onDiscuss }: {
  sessionId: string
  novelId?: string
  afterChapterId?: string
  storyThreadsAvailable?: boolean
  outlineWorkflowAvailable?: boolean
  plan: AgentChapterPlan | null
  branchesAvailable?: boolean
  outlineAvailable?: boolean
  planInputsAvailable?: boolean
  referenceSelection?: AgentReferenceSelection
  disabled: boolean
  onChanged: () => void
  onStart: (plan: AgentChapterPlan, inputsVersion?: string) => Promise<void>
  onDiscuss: (prompt: string) => Promise<void>
}) {
  const [open, setOpen] = useState(false)
  const [showBranches, setShowBranches] = useState(false)
  const [showThreads, setShowThreads] = useState(false)
  const [showOutline, setShowOutline] = useState(false)
  const [editing, setEditing] = useState<{ input: AgentChapterPlanInput; revision: number } | null>(null)
  const [saved, setSaved] = useState<AgentChapterPlan | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [check, setCheck] = useState(0)
  const [basis, setBasis] = useState<{ key: string; preview?: AgentPlanInputs; error?: string } | null>(null)
  const locked = useRef(false)
  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  const current = saved && (!plan || saved.revision > plan.revision) ? saved : plan
  const input = editing?.input ?? current ?? empty
  const showEditor = !!editing || !current
  const valid = input.title.trim() && input.goal.trim() && input.beats.trim() && Number.isSafeInteger(input.targetWords) && input.targetWords >= 300 && input.targetWords <= 30000
  const blocked = disabled || busy
  const revision = current?.revision
  const refs = JSON.stringify(referenceSelection ?? null)
  const checkKey = JSON.stringify([sessionId, revision, refs, check])
  const loaded = basis?.key === checkKey ? basis : null
  useEffect(() => {
    if (!planInputsAvailable || !open || !revision || showEditor || showThreads || showOutline || showBranches) return
    let active = true
    const selected = JSON.parse(refs) as AgentReferenceSelection | null
    void agentApi.planInputs(sessionId, revision, selected ?? undefined).then(preview => {
      if (active) setBasis({ key: checkKey, preview })
    }, error => {
      if (active) setBasis({ key: checkKey, error: error instanceof Error ? error.message : '未能读取写作依据' })
    })
    return () => { active = false }
  }, [checkKey, open, planInputsAvailable, refs, revision, sessionId, showBranches, showEditor, showOutline, showThreads])
  function change<K extends keyof AgentChapterPlanInput>(key: K, value: AgentChapterPlanInput[K]) {
    setEditing({ input: { ...input, [key]: value }, revision: editing?.revision ?? current?.revision ?? 0 })
  }
  async function save() {
    if (locked.current || blocked || !valid) return
    locked.current = true
    setBusy(true)
    setError('')
    try {
      const result = await agentApi.saveChapterPlan(sessionId, input, editing?.revision ?? current?.revision ?? 0)
      if (!alive.current) return
      setSaved(result.plan)
      setEditing(null)
      onChanged()
    } catch (e) {
      if (alive.current) setError(e instanceof Error ? e.message : '计划保存失败，请重试')
    } finally {
      locked.current = false
      if (alive.current) setBusy(false)
    }
  }
  async function discuss() {
    if (locked.current || blocked || editing) return
    locked.current = true
    setBusy(true)
    setError('')
    try {
      await onDiscuss(current ? '请查阅当前章节计划，结合已有讨论进一步完善，保存新的计划卡，暂不生成正文。' : '请结合当前作品和我们的讨论，整理一张章节计划卡，包含章节目标、情节步骤、人物变化、结尾悬念和约束。先规划，暂不生成正文。')
      if (alive.current) setOpen(false)
    } catch (e) {
      if (alive.current) setError(e instanceof Error ? e.message : '未能提交计划请求，请重试')
    } finally {
      locked.current = false
      if (alive.current) setBusy(false)
    }
  }
  async function start() {
    if (!current || showEditor || locked.current || blocked || (planInputsAvailable && !loaded?.preview)) return
    locked.current = true
    setBusy(true)
    setError('')
    try {
      if (loaded?.preview) await onStart(current, loaded.preview.version)
      else await onStart(current)
      if (alive.current) setOpen(false)
    } catch (e) {
      if (alive.current) {
        setError(e instanceof Error ? e.message : '未能提交写作，请重试')
        setCheck(value => value + 1)
      }
    } finally {
      locked.current = false
      if (alive.current) setBusy(false)
    }
  }
  return <Dialog open={open} onOpenChange={value => { if (!busy) { if (value) setCheck(count => count + 1); setOpen(value) } }}>
    <DialogTrigger asChild><Button type="button" size="sm" variant="ghost">章节计划{current ? ' · 第 ' + current.revision + ' 版' : ''}</Button></DialogTrigger>
    {open && showThreads ? <AiAgentStoryThreads sessionId={sessionId} novelId={novelId} afterChapterId={afterChapterId} plan={current} disabled={disabled} onBusyChange={setBusy} onBack={() => setShowThreads(false)}
      onApplied={next => { setSaved(next); setShowThreads(false); onChanged() }} onDiscuss={async prompt => { await onDiscuss(prompt); if (alive.current) setOpen(false) }} /> : open && showOutline ? <AiAgentOutline novelId={novelId} workflowAvailable={outlineWorkflowAvailable} onDiscuss={async prompt => { await onDiscuss(prompt); if (alive.current) setOpen(false) }} sessionId={sessionId} currentPlan={current} disabled={disabled} onBack={() => setShowOutline(false)}
      onBusyChange={setBusy} onApplied={next => { setSaved(next); setShowOutline(false); setError(''); onChanged() }} />
      : open && showBranches ? <AiAgentPlanBranches sessionId={sessionId} disabled={disabled} onBusyChange={setBusy}
      onBack={() => setShowBranches(false)} onChanged={next => { setSaved(next); onChanged() }}
      onSelected={() => { setEditing(null); setError(''); setShowBranches(false) }} /> : open && <ReadingDialog title="章节计划" description="每段对话保留一张当前计划。请助手拟定或完善计划会调用文本模型；确认计划并写作会生成一章草稿，正文仍需另行采纳。"
      footer={<div className={styles.actions}>
        <Button variant="ghost" disabled={busy} onClick={() => setOpen(false)}>关闭</Button>
        {showEditor ? <>
          {editing && <Button variant="ghost" disabled={busy} onClick={() => { setEditing(null); setError('') }}>放弃编辑</Button>}
          <Button disabled={blocked || !valid} onClick={() => void save()}>{busy ? '正在保存…' : '保存计划'}</Button>
        </> : <>
          {branchesAvailable && <Button variant="outline" disabled={blocked} onClick={() => setShowBranches(true)}>分支对比</Button>}
          <Button variant="ghost" disabled={blocked} onClick={() => setEditing({ input: current!, revision: current!.revision })}>编辑计划</Button>
          <Button disabled={blocked || current?.handoffStale || (planInputsAvailable && !loaded?.preview)} onClick={() => void start()}>确认计划并写作</Button>
        </>}
      </div>}>
      <div className={styles.content}>
        <div className={styles.discussion}>
          <p>{current ? '第 ' + current.revision + ' 版 · 可继续讨论，修改不会影响已提交任务。' : '先和助手讨论计划，也可以直接填写。'}</p>
          <Button variant="outline" size="sm" disabled={blocked || !!editing} onClick={() => void discuss()}>{current ? '请助手完善计划' : '请助手拟定计划'}</Button>
          {storyThreadsAvailable && !editing && <Button variant="outline" size="sm" disabled={busy} onClick={() => setShowThreads(true)}>线索安排</Button>}
          {outlineAvailable && !editing && <Button variant="outline" size="sm" disabled={busy} onClick={() => setShowOutline(true)}>多章大纲</Button>}
        </div>
        {!!current?.storyThreads?.length && <p className={styles.note}>本章已带入：{current.storyThreads.map(item => item.thread.title).join("、")}。修改线索安排后需重新保存本章选择。</p>}
        {current?.sourceBranch && <p className={styles.note}>当前走向来自分支「{current.sourceBranch.name}」。核对后仍需确认写作。</p>}
        {current?.handoffStale && <p role="status" className={styles.note}>交接所用的正文或大纲已更新。请核对并重新保存本章计划。</p>}
        {!showEditor && planInputsAvailable && (!loaded ? <p role="status" className={styles.note}>正在核对写作依据…</p> : loaded.error ?
          <div role="alert"><p>{loaded.error}</p><Button variant="ghost" size="sm" onClick={() => setCheck(value => value + 1)}>重新核对写作依据</Button></div> : loaded.preview && <>
            {!!loaded.preview.changedChapters.length && <ul className={styles.note} aria-label="上份草稿的章节来源变化">
              {loaded.preview.changedChapters.map(item => <PlanChapterChange key={`${item.id}:${item.comparison?.before}:${item.comparison?.after}`} novelId={novelId} item={item} />)}
            </ul>}
            <MotionDetails>
              <summary>本次写作依据</summary>
              <dl className={styles.reading}>
                <div><dt>章节计划</dt><dd>第 {loaded.preview.revision} 版</dd></div>
                <div><dt>续写起点</dt><dd>{loaded.preview.anchor ? <a href={`/read/${encodeURIComponent(novelId)}/${encodeURIComponent(loaded.preview.anchor.id)}`} target="_blank" rel="noreferrer">{loaded.preview.anchor.title} · 正文第 {loaded.preview.anchor.revision} 版</a> : '从本书开篇写起'}</dd></div>
                {loaded.preview.brief && <div><dt>创作约定</dt><dd>{loaded.preview.brief}</dd></div>}
                <div><dt>已确认的作者约定</dt><dd>{loaded.preview.agreements.map(item => `${item.title}（第 ${item.revision} 版）`).join('、') || '暂无'}</dd></div>
                <div><dt>本次选用的写作参考</dt><dd>{loaded.preview.references.map(item => `${item.title}（第 ${item.revision} 版）`).join('、') || '未选择'}</dd></div>
                {loaded.preview.continuityPoints?.map((point, index) => <div key={`${point.sourceId}:${point.offset}:${index}`}>
                  <dt>{point.stale ? '续写要点 · 来源已变化，本轮略过' : '续写要点'}</dt>
                  <dd>{point.statement}</dd>
                  {!point.stale && <dd>原文：“{point.quote}”</dd>}
                  <dd><a href={`/read/${encodeURIComponent(novelId)}/${encodeURIComponent(point.chapterId)}`} target="_blank" rel="noreferrer">{point.title}</a></dd>
                </div>)}
              </dl>
            </MotionDetails>
          </>)}
        {error && <div role="alert"><p>{error}</p><Button variant="ghost" size="sm" disabled={busy} onClick={() => { setEditing(null); setSaved(null); setError(''); onChanged() }}>放弃编辑并刷新计划</Button></div>}
        {showEditor ? <div className={styles.fields}>
          {fields.map(key => <FormField key={key} label={labels[key] + (['title', 'goal', 'beats'].includes(key) ? '（必填）' : '')}>
            {key === 'title' ? <Input value={input[key]} maxLength={AGENT_CHAPTER_PLAN_LIMITS[key]} disabled={blocked} onChange={e => change(key, e.target.value)} />
              : <Textarea value={input[key]} rows={key === 'beats' ? 6 : 3} maxLength={AGENT_CHAPTER_PLAN_LIMITS[key]} disabled={blocked} onChange={e => change(key, e.target.value)} />}
          </FormField>)}
          <FormField label="目标字数" hint="300–30000 字，作为约数要求传给生成任务。"><Input type="number" min={300} max={30000} step={100} value={input.targetWords} disabled={blocked} onChange={e => change('targetWords', Number(e.target.value))} /></FormField>
          <p className={styles.note}>先保存这版计划，再核对并确认写作。</p>
        </div> : <dl className={styles.reading}>
          {fields.map(key => <div key={key}><dt>{labels[key]}</dt><dd>{current![key] || '尚未决定'}</dd></div>)}
          <div><dt>目标篇幅</dt><dd>约 {current!.targetWords} 字</dd></div>
        </dl>}
      </div>
    </ReadingDialog>}
  </Dialog>
}

function PlanChapterChange({ item, novelId }: { item: AgentPlanInputs['changedChapters'][number]; novelId: string }) {
  const controls = useAgentTextComparisonControls(true)
  const [loading, setLoading] = useState(false)
  const [comparison, setComparison] = useState<{ before: string; after: string } | null>(null)
  const [error, setError] = useState('')
  async function compare() {
    if (!item.comparison || loading) return
    setLoading(true)
    setError('')
    const path = '/chapters/' + encodeURIComponent(item.id) + '/history/'
    try {
      const [before, after] = await Promise.all([
        request<{ content: string }>('GET', path + item.comparison.before, null, true),
        request<{ content: string }>('GET', path + item.comparison.after, null, true),
      ])
      setComparison({ before: before.content, after: after.content })
    } catch {
      setError('未能读取这两版正文，可以重试或打开当前章节。')
    } finally { setLoading(false) }
  }
  return <li>{item.missing ? <>上份草稿依据的「{item.title}」已移除</> : <>
    上份草稿依据的 <a href={`/read/${encodeURIComponent(novelId)}/${encodeURIComponent(item.id)}`} target="_blank" rel="noreferrer">「{item.title}」</a> 正文已更新
    {item.comparison && <div>
      <Button variant="ghost" size="sm" disabled={loading} onClick={() => comparison ? setComparison(null) : void compare()}>
        {loading ? '正在读取正文…' : comparison ? '收起正文差异' : '查看正文差异'}
      </Button>
      {error && <p role="alert">{error}</p>}
      {comparison && <>
        <AiAgentTextComparisonToolbar controls={controls} hasChanges={comparison.before !== comparison.after} beforeLabel="上份草稿所用正文" afterLabel="更新后正文" />
        <AiAgentTextComparison {...comparison} controls={controls} beforeLabel="上份草稿所用正文" afterLabel="更新后正文" />
      </>}
    </div>}
  </>}</li>
}
