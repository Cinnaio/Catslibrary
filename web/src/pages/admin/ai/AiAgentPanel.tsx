import { ConversationModePicker, useConversationMode } from './ConversationReasoning'
import LibraryChat from './LibraryChat'
import AiAgentWritingStudio from './AiAgentWritingStudio'
import { watchAiTask, type AiTaskConnection } from '@/lib/ai-task-stream'
import { parseAiTextProgress } from '@shared/ai-text-progress'
import type { AgentTask } from '@shared/ai-agent'
import AiStreamPreview from '@/components/shared/AiStreamPreview'
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { ArrowDown, BookOpen, History, Image as ImageIcon, Lightbulb, MessageSquare, PanelRight, PenLine, Plus, SlidersHorizontal } from 'lucide-react'
import type { AdminNovelIndexItem, ChapterMeta } from '@shared/types'
import {
  AGENT_CONTINUATION_LABELS,
  agentTaskRunning,
  type AgentAction,
  type AgentActionKind,
  type AgentArtifact,
  type AgentRewriteSelection,
  type AgentContentPreferences,
  type AgentEvent,
  type AgentSession,
  type AgentSessionDetail,
} from '@shared/ai-agent'
import { agentApi } from '@/lib/ai-agent-api'
import { aiApi, chaptersApi, newOperationId, url, type ApiError } from '@/lib/api'
import { loadAdminNovelIndex } from '@/lib/admin-novel-index'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogTrigger } from '@/components/ui/dialog'
import { MotionDetails } from '@/components/ui/motion'
import FormField from '@/components/shared/FormField'
import SearchSelect from '@/components/shared/SearchSelect'
import { ReadingDialog } from '@/components/shared/ReadingDialog'
import { taskStatusLabel, kindLabel } from './labels'
import AiAgentComposer from './AiAgentComposer'
import AiAgentMemory from './AiAgentMemory'
import AiAgentWritingReferences, { selectedReferenceInput, type WritingReferenceChoice } from './AiAgentWritingReferences'
import AiAgentRecovery from './AiAgentRecovery'
import AiAgentUsage from './AiAgentUsage'
import AiAgentTextReview from './AiAgentTextReview'
import { compareAgentText } from './agent-text-diff'
import AiAgentOutputHeader from './AiAgentOutputHeader'
import AiAgentChapterPlan from './AiAgentChapterPlan'
import AiAgentActionDialog from './AiAgentActionDialog'
import AiAgentHistory from './AiAgentHistory'
import AgentBookDiscovery from './AgentBookDiscovery'
import DraftReview from './DraftReview'
import { currentAgentTask, pendingAgentKey, readPendingAgentMessage, savePendingAgentMessage, type PendingAgentMessage } from './agent-task-state'
import AiAgentMessages, { AgentMarkdown } from './AiAgentMessages'
import styles from './agent-workspace.module.css'

const failure = (e: unknown) => (e instanceof Error ? e.message : '操作失败，请稍后重试')
const STARTERS = [
  { title: '聊聊情节', description: '一起找到下一章的方向', icon: Lightbulb, prompt: '先了解这本小说，和我讨论下一章的走向' },
  { title: '打磨草稿', description: '让冲突和人物更有张力', icon: PenLine, prompt: '帮我找出最近草稿中可以加强的冲突' },
  { title: '构思封面', description: '从故事氛围开始探索', icon: ImageIcon, prompt: '结合故事氛围，先给我几个封面构思' },
]

function artifactEditAction(artifact: AgentArtifact | null | undefined, actions: AgentAction[]) {
  const edit = artifact?.chapterEdit || artifact?.rewrite
  if (!edit || !artifact) return undefined
  return actions.filter(action => action.kind === (artifact.chapterEdit ? 'apply_chapter_edit' : 'apply_rewrite')
    && (artifact.chapterEdit ? action.preview.chapterId === artifact.chapterEdit.chapterId : action.preview.draftId === artifact.rewrite?.draftId)
    && action.preview.before === edit.before
    && (action.preview.sourceTaskId
      ? action.preview.sourceTaskId === artifact.task.id && action.preview.selection?.revision === edit.selectionRevision
      : action.preview.after === edit.after))
    .sort((a, b) => {
      const priority = (action: AgentAction) => action.status === 'completed' ? 2 : action.status === 'executing' ? 1 : 0
      return priority(b) - priority(a) || b.createdAt - a.createdAt
    })[0]
}

export default function AiAgentPanel() {
  const [params, setParams] = useSearchParams()
  if (params.has('libraryChat')) return <LibraryChat enter={(novel, session) => {
    const next = new URLSearchParams(params)
    for (const key of ['libraryChat', 'findBook', 'afterChapterId']) next.delete(key)
    next.set('novel', novel)
    next.set('session', session)
    setParams(next)
  }} close={() => {
    const next = new URLSearchParams(params)
    next.delete('libraryChat')
    setParams(next)
  }} />
  return <AiAgentWorkspace key={params.get('novel') || ''} />
}

function AiAgentWorkspace() {
  const [params, setParams] = useSearchParams()
  const novelId = params.get('novel') || ''
  const sessionId = params.get('session') || ''
  const findingBook = params.get('findBook') === '1'
  const [novels, setNovels] = useState<AdminNovelIndexItem[]>([])
  const [sessions, setSessions] = useState<AgentSession[]>([])
  const [recent, setRecent] = useState<AgentSession[]>([])
  const [openedSession, setOpenedSession] = useState<AgentSession | null>(null)
  const [chapters, setChapters] = useState<ChapterMeta[]>([])
  const [anchor, setAnchor] = useState(params.get('afterChapterId') || '')
  const [loading, setLoading] = useState(!!novelId)
  const [loadingChapters, setLoadingChapters] = useState(!!novelId)
  const [creating, setCreating] = useState(false)
  const [hasMore, setHasMore] = useState(false)
  const [hasMoreRecent, setHasMoreRecent] = useState(false)
  const [loadingRecent, setLoadingRecent] = useState(true)
  const [recentError, setRecentError] = useState('')
  const [historyError, setHistoryError] = useState('')
  const [historyOpen, setHistoryOpen] = useState(false)
  const [error, setError] = useState('')
  const [indexError, setIndexError] = useState('')
  const [indexRefresh, setIndexRefresh] = useState(0)
  const [historyRevision, setHistoryRevision] = useState(0)
  const [deleteTarget, setDeleteTarget] = useState<AgentSession | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState('')
  const sessionOffset = useRef(0)
  const recentOffset = useRef(0)
  const historyRequest = useRef(0)
  const latestParams = useRef(params)
  const deleteButton = useRef<HTMLButtonElement>(null)
  const historyButton = useRef<HTMLButtonElement>(null)
  const historySearch = useRef<HTMLInputElement>(null)
  const newButton = useRef<HTMLButtonElement>(null)
  const findBookButton = useRef<HTMLButtonElement>(null)
  const wasFindingBook = useRef(findingBook)
  const mounted = useRef(true)
  const selectedSession = (openedSession?.id === sessionId ? openedSession : null)
    ?? sessions.find((s) => s.id === sessionId) ?? recent.find((s) => s.id === sessionId)
  const bookSessions = selectedSession?.novelId === novelId && !sessions.some((s) => s.id === sessionId) ? [selectedSession, ...sessions] : sessions
  useLayoutEffect(() => { latestParams.current = params }, [params])
  useLayoutEffect(() => {
    if (!findingBook && wasFindingBook.current) findBookButton.current?.focus()
    wasFindingBook.current = findingBook
  }, [findingBook])
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  useEffect(() => {
    let active = true
    void loadAdminNovelIndex('', () => active)
      .then((items) => {
        if (active) {
          setNovels(items)
          setIndexError('')
        }
      })
      .catch((e) => {
        if (active) setIndexError(failure(e))
      })
    return () => {
      active = false
    }
  }, [indexRefresh])
  useEffect(() => {
    let active = true
    if (novelId) void chaptersApi.list(novelId)
      .then((book) => { if (active) setChapters(book.chapters) })
      .catch((e) => {
        if (active) setError(failure(e))
      })
      .finally(() => { if (active) setLoadingChapters(false) })
    return () => {
      active = false
    }
  }, [novelId])
  const readHistory = useCallback(async (acrossBooks: boolean, more = false) => {
    const setList = acrossBooks ? setRecent : setSessions
    const setMore = acrossBooks ? setHasMoreRecent : setHasMore
    const setBusy = acrossBooks ? setLoadingRecent : setLoading
    const offsetRef = acrossBooks ? recentOffset : sessionOffset
    const revision = historyRequest.current
    const current = () => mounted.current && revision === historyRequest.current
    const offset = more ? offsetRef.current : 0
    try {
      const result = await agentApi.sessions(acrossBooks ? '' : novelId, offset)
      if (!current()) return
      setList((old) => more ? [...old, ...result.sessions.filter((s) => !old.some((o) => o.id === s.id))] : result.sessions)
      setMore(result.hasMore)
      offsetRef.current = offset + result.sessions.length
      if (acrossBooks) setRecentError('')
      else setHistoryError('')
    } catch (e) {
      if (current()) (acrossBooks ? setRecentError : setHistoryError)(failure(e))
    } finally {
      if (current()) setBusy(false)
    }
  }, [novelId])
  useEffect(() => {
    if (novelId) void readHistory(false)
    void readHistory(true)
    return () => { historyRequest.current += 1 }
  }, [novelId, historyRevision, readHistory])
  function loadHistory(acrossBooks: boolean, more = false) {
    if (acrossBooks ? loadingRecent : loading) return
    if (acrossBooks) setLoadingRecent(true)
    else setLoading(true)
    void readHistory(acrossBooks, more)
  }
  function refreshHistory() {
    if (novelId) setLoading(true)
    setLoadingRecent(true)
    setHistoryRevision(++historyRequest.current)
  }
  function navigateBook(value: string, newSessionId = '') {
    const next = new URLSearchParams(latestParams.current)
    next.set('novel', value)
    if (newSessionId) next.set('session', newSessionId)
    else next.delete('session')
    next.delete('afterChapterId')
    next.delete('findBook')
    setParams(next)
  }
  function showBookDiscovery(open: boolean) {
    const next = new URLSearchParams(latestParams.current)
    if (open) next.set('findBook', '1')
    else next.delete('findBook')
    setParams(next)
  }
  async function startImportedConversation(id: string) {
    const { chapters: imported } = await chaptersApi.list(id)
    if (!imported.length) throw new Error('这本书还没有可读章节，请稍后重试。')
    const current = () => mounted.current && latestParams.current.get('findBook') === '1'
    if (!current()) return
    const { session } = await agentApi.create(id, '')
    if (current()) navigateBook(id, session.id)
  }
  function navigateSession(value: string) {
    const next = new URLSearchParams(latestParams.current)
    if (value) next.set('session', value)
    else next.delete('session')
    setParams(next)
  }
  async function create() {
    if (!novelId || creating) return
    setCreating(true)
    setError('')
    try {
      const { session } = await agentApi.create(novelId, anchor)
      if (!mounted.current) return
      setSessions((current) => [session, ...current])
      setRecent((current) => [session, ...current])
      refreshHistory()
      navigateSession(session.id)
    } catch (e) {
      if (mounted.current) setError(failure(e))
    } finally {
      if (mounted.current) setCreating(false)
    }
  }
  function updateSession(session: AgentSession) {
    setOpenedSession(session)
    const update = (list: AgentSession[]) => list.some((item) => item.id === session.id && item.updatedAt < session.updatedAt)
      ? list.map((item) => item.id === session.id ? session : item).sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
      : list
    setSessions(update)
    setRecent(update)
  }
  function openContinuation(session: AgentSession) {
    if (!mounted.current || latestParams.current.get('session') !== sessionId || session.novelId !== novelId) return
    const include = (list: AgentSession[]) => [session, ...list.filter(item => item.id !== session.id)]
    setOpenedSession(session)
    setSessions(include)
    setRecent(include)
    refreshHistory()
    navigateSession(session.id)
  }
  async function remove() {
    if (!deleteTarget || deleting) return
    setDeleting(true)
    setDeleteError('')
    const target = deleteTarget
    const pendingKey = pendingAgentKey(target.novelId, target.id)
    try {
      await agentApi.remove(target.id)
      savePendingAgentMessage(pendingKey, null)
      if (!mounted.current) return
      setSessions((old) => old.filter((session) => session.id !== target.id))
      setRecent((old) => old.filter((session) => session.id !== target.id))
      setOpenedSession((old) => old?.id === target.id ? null : old)
      refreshHistory()
      setDeleteTarget(null)
      const next = new URLSearchParams(latestParams.current)
      if (next.get('session') === target.id) {
        next.delete('session')
        setParams(next, { replace: true })
      }
    } catch (e) {
      if (mounted.current) setDeleteError(failure(e))
    } finally {
      if (mounted.current) setDeleting(false)
    }
  }
  return (
    <>
      {findingBook && (
        <AgentBookDiscovery
          onClose={() => showBookDiscovery(false)}
          onOpen={(id) => {
            if (id === novelId) showBookDiscovery(false)
            else navigateBook(id)
          }}
          onStart={startImportedConversation}
        />
      )}
      <div className={styles.root} hidden={findingBook}>
        <header className={styles.workspaceHeader}>
          <div className={styles.workspaceIdentity}>
            <SearchSelect
              className={styles.bookPicker}
              aria-label="当前作品"
              leadingIcon={<BookOpen size={16} />}
              options={novels.map((n) => ({ value: n.id, label: n.title, sub: n.author }))}
              value={novelId}
              onChange={(id) => navigateBook(id)}
              placeholder="选择一本小说"
              searchable
              searchPlaceholder="搜索作品或作者…"
              filter={(option, query) => `${option.label} ${option.sub || ''}`.toLocaleLowerCase().includes(query)}
              matchTriggerWidth
            />
          </div>
          <div className={styles.workspaceActions} aria-label="创作工作区操作">
            <Button ref={historyButton} variant="ghost" onClick={() => setHistoryOpen(true)}>
              <History size={16} aria-hidden="true" />
              历史对话
            </Button>
            <Button variant="ghost" onClick={() => {
              const next = new URLSearchParams(params)
              next.set('libraryChat', '1')
              setParams(next)
            }}>书库对话</Button>
            <Button ref={findBookButton} variant="ghost" onClick={() => showBookDiscovery(true)}>
              找书入库
            </Button>
            <Button ref={newButton} disabled={!novelId || creating} onClick={() => navigateSession('')}>
              <Plus size={16} aria-hidden="true" />
              新对话
            </Button>
          </div>
        </header>
        {indexError && (
          <p className={styles.error} role="alert">
            {indexError}{' '}
            <Button size="sm" variant="ghost" onClick={() => setIndexRefresh((v) => v + 1)}>
              重新读取书目
            </Button>
          </p>
        )}
        {error && (
          <p className={styles.error} role="alert">
            {error}
          </p>
        )}
        {!sessionId ? (
          <section className={styles.welcome}>
            <MessageSquare size={30} aria-hidden="true" />
            <h2>从一个想法开始</h2>
            <p>一起讨论情节、打磨草稿，或构思新的封面。每次对话和产出都会保存在当前作品下。</p>
            {novelId && (
              <div className={styles.start}>
                <FormField label="本次续写起点" hint="对话会固定这个起点，只查阅它及之前的正式章节。">
                  <SearchSelect
                    options={[{ value: '', label: '创建时的最新章节' }, ...chapters.map((c) => ({ value: c.id, label: c.title }))]}
                    value={anchor}
                    onChange={setAnchor}
                    searchable
                    matchTriggerWidth
                  />
                </FormField>
                <Button disabled={creating || loadingChapters} onClick={() => void create()}>
                  {creating ? '正在建立对话…' : '开始创作对话'}
                </Button>
              </div>
            )}
            {!novelId && <p className={styles.muted}>无需选书也能聊创作，点击上方「书库对话」即可开始。</p>}
          </section>
        ) : (
          <AgentConversation key={`${novelId}:${sessionId}`} sessionId={sessionId} novelId={novelId}
            onSession={updateSession} onOpenContinuation={openContinuation} />
        )}
        <AiAgentHistory
          open={historyOpen}
          onOpenChange={setHistoryOpen}
          novelId={novelId}
          sessionId={sessionId}
          searchRef={historySearch}
          book={{ sessions: bookSessions, loading, hasMore, error: historyError, load: (more) => loadHistory(false, more) }}
          recent={{ sessions: recent, loading: loadingRecent, hasMore: hasMoreRecent, error: recentError, load: (more) => loadHistory(true, more) }}
          onSelect={(session) => {
            setHistoryOpen(false)
            if (session.novelId === novelId) navigateSession(session.id)
            else navigateBook(session.novelId, session.id)
          }}
          onDelete={(session, trigger) => {
            deleteButton.current = trigger
            setDeleteError('')
            setDeleteTarget(session)
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            if (!deleteTarget) historyButton.current?.focus({ preventScroll: true })
          }}
        />
        <Dialog
          open={!!deleteTarget}
          onOpenChange={(open) => {
            if (!open && !deleting) setDeleteTarget(null)
          }}
        >
          <ReadingDialog
            title="删除对话"
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              const trigger = deleteButton.current?.isConnected ? deleteButton.current : historyOpen ? historySearch.current : newButton.current
              trigger?.focus({ preventScroll: true })
            }}
            footer={
              <div className={styles.dialogActions}>
                <Button variant="ghost" disabled={deleting} onClick={() => setDeleteTarget(null)}>
                  取消
                </Button>
                <Button variant="destructive" disabled={deleting} onClick={() => void remove()}>
                  {deleting ? '正在删除…' : '确认删除'}
                </Button>
              </div>
            }
          >
            <p>将永久删除「{deleteTarget?.title}」的消息和摘要。已生成的产出和作品记忆会保留。</p>
            {deleteError && (
              <p className={styles.error} role="alert">
                {deleteError}
              </p>
            )}
          </ReadingDialog>
        </Dialog>
      </div>
    </>
  )
}

function AgentConversation({ sessionId, novelId, onSession, onOpenContinuation }: {
  sessionId: string; novelId: string; onSession: (s: AgentSession) => void; onOpenContinuation: (s: AgentSession) => void
}) {
  const [pendingKey] = useState(() => pendingAgentKey(novelId, sessionId))
  const [pending, setPending] = useState(() => readPendingAgentMessage(pendingKey))
  const pendingRequest = useRef<PendingAgentMessage | null>(pending)
  const [data, setData] = useState<AgentSessionDetail | null>(null)
  const [earlier, setEarlier] = useState<AgentEvent[]>([])
  const [liveTasks, setLiveTasks] = useState<Record<string, AgentTask>>({})
  const [connections, setConnections] = useState<Record<string, AiTaskConnection>>({})
  const observedEvents = useRef(new Map<number, AgentEvent>())
  const [hasEarlier, setHasEarlier] = useState<boolean | null>(null)
  const [input, setInput] = useState(pending?.content || '')
  const reasoning = useConversationMode()
  const [providerPresetId, setProviderPresetId] = useState(pending?.providerPresetId || '')
  const [writingReferences, setWritingReferences] = useState<WritingReferenceChoice | null>(null)
  const providerInitialized = useRef(!!pending)
  const [error, setError] = useState('')
  const [loadError, setLoadError] = useState('')
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const [refresh, setRefresh] = useState(0)
  const [selectedTask, setSelectedTask] = useState('')
  const [olderArtifact, setOlderArtifact] = useState<AgentArtifact | null>(null)
  const [preview, setPreview] = useState<AgentAction | null>(null)
  const [mobileView, setMobileView] = useState<'chat' | 'outputs'>('chat')
  const [outputsOpen, setOutputsOpen] = useState(false)
  const [showLatest, setShowLatest] = useState(false)
  const [focusRequest, setFocusRequest] = useState(0)
  const outputsId = useId()
  const outputToggle = useRef<HTMLButtonElement>(null)
  const chatTab = useRef<HTMLButtonElement>(null)
  const outputHeading = useRef<HTMLHeadingElement>(null)
  const focusOutput = useRef(false)
  const prependedScroll = useRef<{ height: number; top: number } | null>(null)
  const mounted = useRef(true)
  const onSessionRef = useRef(onSession)
  useEffect(() => {
    onSessionRef.current = onSession
  }, [onSession])
  const feed = useRef<HTMLDivElement>(null)
  const followBottom = useRef(true)
  const activeTask = data?.activeTask ? currentAgentTask(data.activeTask, liveTasks[data.activeTask.id]) : null
  const running = agentTaskRunning(activeTask)
  const referenceSelection = writingReferences ? selectedReferenceInput(writingReferences, !!data?.session.writingReferenceIds?.length) : undefined
  const reload = useCallback(() => setRefresh((v) => v + 1), [])
  const clearPending = useCallback((request: PendingAgentMessage) => {
    // A late response may only remove its own receipt, including after navigation.
    if (readPendingAgentMessage(pendingKey)?.id === request.id) savePendingAgentMessage(pendingKey, null)
    if (pendingRequest.current?.id !== request.id) return
    pendingRequest.current = null
    if (mounted.current) {
      setPending(null)
      setWritingReferences(null)
      setError('')
      setInput(current => current === request.content ? '' : current)
    }
  }, [pendingKey])
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    let inFlight = false
    async function load() {
      if (inFlight || !active) return
      inFlight = true
      try {
        const receipt = pendingRequest.current
        const next = await (receipt ? agentApi.get(sessionId, receipt.id) : agentApi.get(sessionId))
        if (next.session.novelId !== novelId) throw new Error('此对话不属于当前作品，请重新选择对话')
        if (!active) return
        if (receipt && (next.messageReceipt?.requestId === receipt.id || next.events.some(event => event.requestId === receipt.id))) {
          clearPending(receipt)
        }
        if (!providerInitialized.current) {
          setProviderPresetId([...next.events].reverse().find((event) => event.role === 'user')?.metadata.providerPresetId || '')
          providerInitialized.current = true
        }
        for (const event of next.events) observedEvents.current.set(event.id, event)
        setEarlier([...observedEvents.current.values()].filter((event) => !next.events.some((e) => e.id === event.id)).sort((a, b) => a.id - b.id))
        setData(next)
        setWritingReferences(current => current ?? { references: next.writingReferences || [], scope: (next.session.writingReferenceIds?.length || 0) > 0 ? 'session' : 'turn' })
        onSessionRef.current(next.session)
        setLoadError('')
        timer = setTimeout(() => void load(), 12000)
      } catch (e) {
        if (active) {
          setLoadError(failure(e))
          timer = setTimeout(() => void load(), 10000)
        }
      } finally {
        inFlight = false
      }
    }
    function visible() {
      if (document.visibilityState === 'visible') {
        if (timer) clearTimeout(timer)
        void load()
      }
    }
    void load()
    document.addEventListener('visibilitychange', visible)
    window.addEventListener('online', visible)
    return () => {
      active = false
      if (timer) clearTimeout(timer)
      document.removeEventListener('visibilitychange', visible)
      window.removeEventListener('online', visible)
    }
  }, [sessionId, novelId, refresh, clearPending])
  const watchedIds = [data?.activeTask, ...(data?.artifacts.map((a) => a.task) || [])].filter(agentTaskRunning).map((task) => task!.id).sort().join(',')
  useEffect(() => {
    const stops = watchedIds.split(',').filter(Boolean).map((id) => {
      let previousStep = ''
      return watchAiTask(id, (task) => {
        setLiveTasks((current) => ({ ...current, [id]: { ...task, status: task.status as AgentTask['status'] } }))
        // Saved messages and artifacts become available at stage transitions.
        const step = `${task.status}:${task.current}:${parseAiTextProgress(task.result)?.round ?? ''}:${task.step.replace(/\d+/g, '#')}`
        if (previousStep && step !== previousStep || !['queued', 'running'].includes(task.status)) reload()
        previousStep = step
      }, (state) => setConnections(current => ({ ...current, [id]: state })))
    })
    return () => stops.forEach((stop) => stop())
  }, [watchedIds, reload])
  function openOutputs() {
    focusOutput.current = !outputsOpen || mobileView !== 'outputs'
    setOutputsOpen(true)
    setMobileView('outputs')
    // Also handles selecting another artifact while the panel is already open.
    outputHeading.current?.focus({ preventScroll: true })
  }
  function closeOutputs() {
    setOutputsOpen(false)
    setMobileView('chat')
    const trigger = outputToggle.current?.getClientRects().length ? outputToggle.current : chatTab.current
    trigger?.focus({ preventScroll: true })
  }
  function jumpToLatest() {
    followBottom.current = true
    setShowLatest(false)
    if (feed.current) feed.current.scrollTop = feed.current.scrollHeight
  }
  async function perform(action: () => Promise<unknown>): Promise<boolean> {
    if (busyRef.current) return false
    busyRef.current = true
    setBusy(true)
    setError('')
    try {
      await action()
      if (mounted.current) reload()
      return true
    } catch (e) {
      if (mounted.current) setError(failure(e))
      return false
    } finally {
      busyRef.current = false
      if (mounted.current) setBusy(false)
    }
  }
  async function send(content = input, chapterPlanRevision?: number, planningOnly?: true, planInputsVersion?: string) {
    if (!content.trim() || busyRef.current || running || pendingRequest.current) return
    if (referenceSelection?.target && (planningOnly || chapterPlanRevision !== undefined)) {
      setError('已指定正文，请先在写作参考中切换范围，再规划新章。')
      return
    }
    await submitMessage({ content, id: newOperationId('agent-message'), reasoningMode: reasoning.mode === 'inherit' ? undefined : reasoning.mode, providerPresetId, planningOnly, chapterPlanRevision, planInputsVersion, referenceSelection }, !!planInputsVersion)
  }
  async function submitMessage(request: PendingAgentMessage, showPlanRejection = false) {
    if (busyRef.current) return
    pendingRequest.current = request
    setPending(request)
    savePendingAgentMessage(pendingKey, request)
    let rejection: unknown
    await perform(async () => {
      try {
        if (request.reasoningMode) await agentApi.message(sessionId, request.content, request.id, request.providerPresetId,
          request.referenceSelection, request.chapterPlanRevision, request.planningOnly, request.planInputsVersion, request.reasoningMode)
        else if (request.planInputsVersion) await agentApi.message(sessionId, request.content, request.id, request.providerPresetId, request.referenceSelection, request.chapterPlanRevision, undefined, request.planInputsVersion)
        else if (request.planningOnly) await agentApi.message(sessionId, request.content, request.id, request.providerPresetId, request.referenceSelection, undefined, true)
        else if (request.chapterPlanRevision !== undefined) await agentApi.message(sessionId, request.content, request.id, request.providerPresetId, request.referenceSelection, request.chapterPlanRevision)
        else if (request.referenceSelection) await agentApi.message(sessionId, request.content, request.id, request.providerPresetId, request.referenceSelection)
        else await agentApi.message(sessionId, request.content, request.id, request.providerPresetId)
      } catch (error) {
        const status = (error as ApiError).status
        if (showPlanRejection && status && status >= 400 && status < 500 && status !== 408 && status !== 429) {
          if (readPendingAgentMessage(pendingKey)?.id === request.id) savePendingAgentMessage(pendingKey, null)
          pendingRequest.current = null
          if (mounted.current) { setPending(null); reload() }
          rejection = error
        }
        throw error
      }
      clearPending(request)
      if (mounted.current) {
        followBottom.current = true
        setMobileView('chat')
      }
    })
    if (rejection) throw rejection
  }
  async function resume(retryPlanning?: true) {
    if (!activeTask || pendingRequest.current) return false
    return perform(async () => {
      const result = retryPlanning ? await agentApi.resume(sessionId, activeTask.id, true) : await agentApi.resume(sessionId, activeTask.id)
      if (mounted.current) setData(current => current ? {
        ...current,
        session: { ...current.session, activeTaskId: result.taskId },
        activeTask: { id: result.taskId, kind: 'agent_chat', status: 'queued', step: retryPlanning ? '正在重新拟定计划' : '正在继续整理回复', current: 0, total: 1, error: '' },
        recovery: null,
      } : current)
    })
  }
  async function prepare(kind: AgentActionKind, targetId: string, title = '', selection?: AgentRewriteSelection) {
    await perform(async () => {
      const result = selection ? await agentApi.prepare(sessionId, kind, targetId, title, selection)
        : await agentApi.prepare(sessionId, kind, targetId, title)
      if (mounted.current) setPreview(result.action)
    })
  }
  async function showArtifact(taskId: string) {
    setSelectedTask(taskId)
    openOutputs()
    if (data?.artifacts.some((a) => a.task.id === taskId)) return
    await perform(async () => {
      const item = await agentApi.artifact(sessionId, taskId)
      if (mounted.current) setOlderArtifact(item)
    })
  }
  async function showAction(actionId: string) {
    const existing = data?.actions.find((item) => item.id === actionId)
    if (existing) {
      setPreview(existing)
      return
    }
    await perform(async () => {
      const result = await agentApi.action(sessionId, actionId)
      if (mounted.current) setPreview(result.action)
    })
  }
  async function loadEarlier() {
    const before = allEvents[0]?.id
    if (!before) return
    await perform(async () => {
      const page = await agentApi.events(sessionId, before)
      if (mounted.current) {
        followBottom.current = false
        setShowLatest(true)
        if (feed.current) prependedScroll.current = { height: feed.current.scrollHeight, top: feed.current.scrollTop }
        for (const e of page.events) observedEvents.current.set(e.id, e)
        setEarlier((old) => [...page.events, ...old])
        setHasEarlier(page.hasEarlier)
      }
    })
  }
  const allEvents = [...earlier, ...(data?.events || [])]
    .filter((e, index, all) => all.findIndex((item) => item.id === e.id) === index)
    .sort((a, b) => a.id - b.id)
  const savedArtifact = selectedTask
    ? data?.artifacts.find((a) => a.task.id === selectedTask) || (olderArtifact?.task.id === selectedTask ? olderArtifact : null)
    : data?.artifacts[0]
  const artifact = savedArtifact ? { ...savedArtifact, task: currentAgentTask(savedArtifact.task, liveTasks[savedArtifact.task.id]) } : null
  const partial = parseAiTextProgress(activeTask?.result)
  const previewVisible = partial && !allEvents.some((event) => event.role === 'assistant' && event.taskId === activeTask?.id && event.metadata.round === partial.round)
  const action = preview ? data?.actions.find((a) => a.id === preview.id) || preview : null
  const pendingActions = data?.actions.filter((item) => item.status === 'pending').length || 0
  useLayoutEffect(() => {
    const element = feed.current
    if (!element || !element.clientHeight) return
    if (prependedScroll.current) {
      element.scrollTop = prependedScroll.current.top + element.scrollHeight - prependedScroll.current.height
      prependedScroll.current = null
    } else if (followBottom.current) {
      element.scrollTop = element.scrollHeight
    }
  }, [allEvents.length, activeTask?.result, running, mobileView, outputsOpen, input])
  useLayoutEffect(() => {
    if (focusOutput.current) {
      outputHeading.current?.focus({ preventScroll: true })
      focusOutput.current = false
    }
  }, [mobileView, outputsOpen])
  if (!data)
    return (
      <div className={styles.empty} role="status">
        {loadError || '正在读取创作对话…'}
        {loadError && (
          <Button variant="outline" onClick={reload}>
            重试
          </Button>
        )}
      </div>
    )
  return (
    <>
      <div className={styles.sessionHeader}>
        <div className={styles.identity}>
          <MessageSquare size={16} aria-hidden="true" />
          <span className={styles.conversationTitle} title={data.session.title}>{data.session.title || '创作对话'}</span>
          <span className={styles.muted}>{data.session.anchorTitle ? `续写自 ${data.session.anchorTitle}` : '新章节创作'}</span>
        </div>
        <div className={styles.sessionOptions} role="group" aria-label="对话工具">
          <AgentSettings
            key={data.session.id}
            session={data.session}
            disabled={busy || running}
            onSave={async (brief, preferences, expectedUpdatedAt, expectedBookSettingsRevision) => {
              const result = await agentApi.save(sessionId, brief, preferences, expectedUpdatedAt, expectedBookSettingsRevision)
              if (mounted.current) {
                setData((current) => (current ? { ...current, session: result.session } : current))
                onSessionRef.current(result.session)
                reload()
              }
            }}
          />
          {!!data.turnUsage?.length && <AiAgentUsage turns={data.turnUsage} />}
          <Button ref={outputToggle} className={styles.outputToggle} size="sm" variant={outputsOpen ? 'secondary' : 'ghost'} aria-controls={outputsId} aria-expanded={outputsOpen} onClick={() => outputsOpen ? closeOutputs() : openOutputs()}>
            <PanelRight size={16} aria-hidden="true" />
            产出与采纳
            {pendingActions > 0 && <span className={styles.outputCount}>{pendingActions} 待确认</span>}
          </Button>
        </div>
      </div>
      <div className={styles.mobileTabs} aria-label="切换工作区">
        <Button ref={chatTab} aria-pressed={mobileView === 'chat'} variant={mobileView === 'chat' ? 'secondary' : 'ghost'} onClick={() => setMobileView('chat')}>
          对话
        </Button>
        <Button aria-pressed={mobileView === 'outputs'} variant={mobileView === 'outputs' ? 'secondary' : 'ghost'} onClick={openOutputs}>
          产出与采纳
          {pendingActions > 0 && <span className={styles.outputCount}>{pendingActions} 待确认</span>}
        </Button>
      </div>
      {error && (
        <p className={styles.error} role="alert">
          {error}{' '}
          <Button size="sm" variant="ghost" onClick={reload}>
            刷新状态
          </Button>
        </p>
      )}
      {loadError && (
        <p className={styles.error} role="alert">
          读取状态失败：{loadError}。当前显示的是上次读取的内容。
          <Button size="sm" variant="ghost" onClick={reload}>
            重新读取
          </Button>
        </p>
      )}
      {pending && !busy && (
        <div className={styles.recovery} role="status">
          <p>上一条消息尚未确认送达。核对状态或重试原消息后，再发送新内容。</p>
          <p className={styles.muted}>重试沿用原消息与模型。放弃重试只清除本页记录，不会停止服务器已接收的任务。</p>
          <div className={styles.recoveryActions}>
            <Button variant="ghost" size="sm" onClick={reload}>核对发送状态</Button>
            <Button variant="outline" size="sm" onClick={() => void submitMessage(pending)}>重试原消息</Button>
            <Button variant="ghost" size="sm" onClick={() => {
              savePendingAgentMessage(pendingKey, null)
              pendingRequest.current = null
              setPending(null)
              setError('')
            }}>放弃重试</Button>
          </div>
        </div>
      )}
      <div className={styles.workspace} data-mobile-view={mobileView} data-outputs-open={outputsOpen}>
        <section className={styles.chat} aria-label="创作对话">
          <div className={styles.chatBody} data-running={running}>
            <div className={styles.chatHeading}>
              <div className={styles.chatHeadingText}>
                <span className={styles.chatIndicator} aria-hidden="true" />
                <span className={styles.chatState}>{running ? activeTask?.step || '正在处理' : activeTask?.status === 'failed' ? '本轮未完成' : activeTask?.status === 'cancelled' ? '本轮已停止' : pendingActions ? '有待确认的操作' : data.actions.some(item => item.status === 'executing') ? '正在采纳产出' : '随时接着聊'}</span>
              </div>
            </div>
            <div
              ref={feed}
              className={styles.feed}
              role="log"
              aria-label="对话记录"
              tabIndex={0}
              aria-live="polite"
              aria-relevant="additions"
              onScroll={() => {
                if (!feed.current) return
                const atBottom = feed.current.scrollHeight - feed.current.scrollTop - feed.current.clientHeight < 48
                followBottom.current = atBottom
                setShowLatest(!atBottom)
              }}
              onClickCapture={(event) => {
                if (event.target instanceof Element && event.target.closest('summary')) {
                  followBottom.current = false
                  setShowLatest(true)
                }
              }}
            >
              {(hasEarlier ?? data.hasEarlier) && (
                <Button variant="ghost" size="sm" disabled={busy} onClick={() => void loadEarlier()}>
                  读取更早的对话
                </Button>
              )}
              {data.session.continuationNotesStale && <p role="status" className={styles.muted}>起点正文已更新，旧的正文交接事项暂不带入写作。</p>}
              {!!data.session.continuationNotes?.length && <MotionDetails className={styles.continuationNotes}>
                <summary>承接的创作事项</summary>
                <ul>{data.session.continuationNotes.map((note, index) => <li key={index}>
                  <small>{AGENT_CONTINUATION_LABELS[note.kind]}</small>{note.text}
                </li>)}</ul>
              </MotionDetails>}
              {!allEvents.length && (
                <div className={styles.empty}>
                  <span className={styles.emptyEyebrow}>写作，从对话开始</span>
                  <h3>这次想一起完成什么？</h3>
                  <p>{data.session.afterChapterId ? '可以直接说「在第一章开头补一点环境描写」。' : '一个情节、一段草稿，或还没成形的灵感。'}</p>
                  <div className={styles.suggestions}>
                    {STARTERS.map(({ title, description, icon: Icon, prompt }) => (
                      <Button key={title} variant="outline" onClick={() => {
                        setInput((current) => (current.trim() ? `${current}\n${prompt}` : prompt).slice(0, 8000))
                        setFocusRequest((value) => value + 1)
                      }}>
                        <Icon size={18} aria-hidden="true" />
                        <span><strong>{title}</strong><small>{description}</small></span>
                      </Button>
                    ))}
                  </div>
                </div>
              )}
              <AiAgentMessages events={allEvents} busy={busy} actions={data.actions} onArtifact={(id) => void showArtifact(id)} onAction={(id) => void showAction(id)} />
              {previewVisible && partial.preview && (
                <article className={styles.message} data-role="assistant" aria-label="助手回复预览">
                  <span className={styles.speaker}>创作助手{running ? ' · 正在回复' : ' · 未完成'}</span>
                  <AgentMarkdown content={partial.preview} />
                </article>
              )}
              {running && (
                <div className={styles.progress} role="status">
                  <span className={styles.dot} aria-hidden="true" />
                  <span className={styles.progressText}>{activeTask?.step || '正在处理…'}</span>
                </div>
              )}
              {running && activeTask && ['reconnecting', 'unavailable'].includes(connections[activeTask.id] || '') && (
                <p className={styles.muted} role="status">{connections[activeTask.id] === 'unavailable' ? '实时进度暂不可用，正在定期核对保存状态。' : '连接中断，正在重新读取进度。已显示的内容保留。'}</p>
              )}
              {activeTask && ['failed', 'cancelled'].includes(activeTask.status) && (
                <AiAgentRecovery key={activeTask.id} task={activeTask} recovery={data.recovery?.taskId === activeTask.id ? data.recovery : null}
                  busy={busy || !!pending} error={error} onResume={resume} onRefresh={reload}
                  hasOutputs={!!data.artifacts.length || !!data.actions.length} onOutputs={openOutputs} />
              )}
            </div>
            {showLatest && <div className={styles.latestPosition}><Button className={styles.latestButton} variant="outline" size="sm" onClick={jumpToLatest}><ArrowDown size={14} aria-hidden="true" />回到最新</Button></div>}
          </div>
          <AiAgentComposer
            value={input}
            onChange={setInput}
            onSend={() => void send()}
            onStop={() => void perform(() => agentApi.stop(sessionId, data.activeTask!.id))}
            busy={busy}
            running={running}
            sendDisabled={!!pending}
            reasoningPicker={<ConversationModePicker {...reasoning} />}
            providerPresetId={providerPresetId}
            onProviderChange={setProviderPresetId}
            focusRequest={focusRequest}
            tools={<>{data.chapterPlan !== undefined && <AiAgentChapterPlan key={sessionId} sessionId={sessionId} plan={data.chapterPlan || null} branchesAvailable={data.chapterPlanBranchesAvailable === true}
              novelId={novelId} afterChapterId={data.session.afterChapterId} storyThreadsAvailable={data.storyThreadPlansAvailable === true} outlineWorkflowAvailable={data.outlineWorkflowAvailable === true}
              outlineAvailable={data.outlineAvailable === true}
              planInputsAvailable={data.planInputsAvailable === true} referenceSelection={referenceSelection}
              disabled={busy || running || !!pending} onChanged={reload}
              onDiscuss={prompt => send(prompt, undefined, true)}
              onStart={(plan, version) => send('我已确认章节计划第 ' + plan.revision + ' 版《' + plan.title + '》，请按这版计划生成一章草稿，暂不发布。', plan.revision, undefined, version)} />}
              {data.writingStudioAvailable && <AiAgentWritingStudio key={'studio-' + sessionId} sessionId={sessionId} disabled={busy || running || !!pending} onChanged={reload} onDiscuss={prompt => {
                setInput(current => current.trim() ? `${current}\n\n${prompt}` : prompt)
                setMobileView('chat'); setFocusRequest(value => value + 1)
              }} />}
              <AiAgentMemory sessionId={sessionId} disabled={busy || running} pendingCount={data.memories?.filter((memory) => memory.status === 'pending').length || 0} onChanged={reload} />
              <AiAgentWritingReferences session={data.crossBookAvailable ? data.session : undefined} projectReferences={data.projectReferences}
                value={writingReferences || { references: [], scope: 'turn' }} onChange={setWritingReferences} disabled={busy || running || !!pending || !writingReferences} /></>}
          />
        </section>
        <aside id={outputsId} className={styles.outputs} aria-label="产出与采纳">
          <AiAgentOutputHeader key={sessionId} artifacts={data.artifacts} artifact={artifact} actions={data.actions}
            currentActionId={artifactEditAction(artifact, data.actions)?.id} titleRef={outputHeading}
            workspaceHref={`/admin/ai?sub=writing&novel=${encodeURIComponent(novelId)}&view=review`} busy={busy}
            onSelect={setSelectedTask} onClose={closeOutputs} onAction={setPreview}
            onRestore={action => void prepare(action.preview.chapterId ? 'restore_chapter' : 'restore_draft', action.id)} />
          <div className={styles.outputViewport} data-text-review={!!(artifact?.chapterEdit || artifact?.rewrite)}>
            {artifact ? (
              <AgentArtifactView
                key={artifact.task.id}
                artifact={artifact}
                actions={data.actions}
                onViewAction={(id) => void showAction(id)}
                busy={busy}
                onStop={() => void perform(() => agentApi.stop(sessionId, artifact.task.id))}
                onPrepare={prepare}
                onRefine={data.focusedRewriteAvailable ? async (selection, changeIndex, instruction, clientRequestId) => {
                  const { taskId } = await agentApi.focusRewrite(sessionId, artifact.task.id,
                    { selection, changeIndex, instruction, clientRequestId, providerPresetId })
                  if (mounted.current) await showArtifact(taskId)
                } : undefined}
                onRewriteFinding={async (draftId, revision, hash, index, choiceIndex) => {
                  const { taskId } = await aiApi.writing.rewriteDraftFinding(draftId, revision, hash, index, sessionId, choiceIndex)
                  if (mounted.current) await showArtifact(taskId)
                }}
                onReviewFinding={(prompt) => {
                  setInput(current => current.trim() ? `${current}\n\n${prompt}` : prompt)
                  setMobileView('chat')
                  setFocusRequest((value) => value + 1)
                }}
                onDiscuss={() => {
                  if (artifact.chapterEdit) {
                    const prompt = `请继续调整「${artifact.chapterEdit.chapterTitle}」的这版建议（任务 ${artifact.task.id}）：`
                    setInput(current => `${prompt}\n${current}`.slice(0, 8000))
                  } else {
                    setInput(`请读取任务 ${artifact.task.id} 的结果，我们继续讨论这一版。`)
                  }
                  setMobileView('chat')
                  setFocusRequest((value) => value + 1)
                }}
              />
            ) : (
              <div className={styles.empty}>
                <ImageIcon size={25} />
                <p>{selectedTask ? (busy ? '正在读取所选产出…' : '未能读取所选产出，请重新选择。') : '草稿、改写对比和封面候选会显示在这里。'}</p>
                <span className={styles.muted}>讨论中的想法会留在会话中，采纳后才影响作品。</span>
              </div>
            )}
          </div>
        </aside>
      </div>
      <AiAgentActionDialog key={action?.id || 'no-action'} action={action} novelTitle={data.session.novelTitle} busy={busy} error={error}
        continuation={{ sessionId, onOpenSession: onOpenContinuation }}
        impact={{ novelId,
          onCheck: async (saved, count) => (await agentApi.chapterImpact(sessionId, saved.id, count)).report,
          onDiscuss: (saved, finding) => {
            const prompt = [
              `请核对「${saved.preview.chapterTitle || saved.title}」的待采纳改动与后文「${finding.chapterTitle}」（章节 ID：${finding.chapterId}）。`,
              finding.description,
              finding.beforeQuote && `改动前：${finding.beforeQuote}`,
              finding.afterQuote && `改动后：${finding.afterQuote}`,
              `后文原句：${finding.chapterQuote}`,
              '如果疑点成立，请只对这一处提出后文修改建议。若后文章节超出本对话的可编辑范围，请根据引文给出建议，提示我从该章开始新对话写回。',
            ].filter(Boolean).join('\n')
            setInput(current => current.trim() ? `${current}\n\n${prompt}` : prompt)
            setPreview(null)
            setMobileView('chat')
            setFocusRequest(value => value + 1)
          },
        }}
        coverUrl={action?.preview.candidateId && action.status === 'pending' ? url(`/ai/agent/sessions/${encodeURIComponent(sessionId)}/covers/${encodeURIComponent(action.preview.candidateId)}`) : undefined}
        onClose={() => setPreview(null)}
        onReject={saved => void perform(async () => {
          await agentApi.reject(sessionId, saved.id)
          if (mounted.current) setPreview(null)
        })}
        onConfirm={saved => void perform(async () => {
          const result = await agentApi.confirm(sessionId, saved.id)
          if (mounted.current) {
            setPreview(result.action)
            setData(current => current ? { ...current, actions: current.actions.map(item => item.id === result.action.id ? result.action : item) } : current)
          }
        })} />
    </>
  )
}

function AgentArtifactView({
  artifact,
  actions,
  onViewAction,
  busy,
  onStop,
  onPrepare,
  onDiscuss,
  onRefine,
  onReviewFinding,
  onRewriteFinding,
}: {
  artifact: AgentArtifact
  actions: AgentAction[]
  onViewAction: (id: string) => void
  busy: boolean
  onStop: () => void
  onPrepare: (kind: AgentActionKind, targetId: string, title?: string, selection?: AgentRewriteSelection) => Promise<void>
  onDiscuss: () => void
  onRefine?: (selection: AgentRewriteSelection, index: number, instruction: string, requestId: string) => Promise<void>
  onReviewFinding: (prompt: string) => void
  onRewriteFinding: (draftId: string, revision: string, hash: string, index: number, choiceIndex?: number) => Promise<void>
}) {
  const [editedTitle, setChapterTitle] = useState<string | null>(null)
  const [openedReviews, setOpenedReviews] = useState<string[]>([])
  const chapterTitle = editedTitle ?? artifact.drafts[0]?.title ?? ''
  const edit = artifact.chapterEdit || artifact.rewrite
  const editAction = artifactEditAction(artifact, actions)
  const saved = editAction?.status === 'completed'
  const reusableAction = editAction && ['pending', 'executing', 'completed'].includes(editAction.status)
  const editStatus = editAction?.status === 'executing' ? '正在执行写回'
    : editAction?.status === 'pending' ? '待确认 · ' + (artifact.chapterEdit ? '尚未写回' : '尚未采纳')
    : saved ? artifact.chapterEdit ? '建议已写回原章' : '建议已采纳到草稿'
    : editAction?.status === 'failed' ? '写回未完成 · 请核对后重试'
    : '建议已生成 · ' + (artifact.chapterEdit ? '尚未写回' : '尚未采纳')
  const editActionLabel = saved ? '查看采纳记录'
    : editAction?.status === 'executing' ? '查看写回状态'
    : editAction?.status === 'pending' ? '核对并确认'
    : artifact.chapterEdit ? '预览写回原章' : '预览采纳'
  const deliveryLabel = artifact.task.status === 'completed' ? artifact.drafts.find(draft => draft.deliveryLabel)?.deliveryLabel : undefined
  return (
    <div className={styles.artifact} data-text-review={!!edit}>
      {!edit && <><div className={styles.taskStatus}>
        <strong>{kindLabel(artifact.task.kind)}</strong>
        <span>{deliveryLabel || taskStatusLabel(artifact.task.status)}</span>
      </div>
      {!deliveryLabel && <p className={styles.muted}>{artifact.task.step}</p>}</>}
      {agentTaskRunning(artifact.task) && (
        <div className={styles.taskProgress}>
          <div className={styles.taskProgressTrack}>
            <progress value={artifact.task.current} max={artifact.task.total} aria-label="生成任务进度" />
          </div>
          <Button size="sm" variant="ghost" disabled={busy} onClick={onStop}>
            停止任务
          </Button>
        </div>
      )}
      {artifact.task.status !== 'completed' && <AiStreamPreview progress={parseAiTextProgress(artifact.task.result)} stopped={!agentTaskRunning(artifact.task)} structured={['plot_state', 'relationship_profile', 'cover_prompt'].includes(artifact.task.kind)} />}
      {!!artifact.referenceWarnings?.length && <div role="status" className={styles.muted}><strong>参考待核对</strong>
        {artifact.referenceWarnings.map((hint, i) => <p key={i}>{hint}</p>)}</div>}
      {artifact.task.error && <p className={styles.error}>{artifact.task.error}</p>}
      {artifact.drafts.map((draft) => (
        <section key={draft.id} className={styles.draft}>
          <FormField label="章节标题">
            <Input value={chapterTitle} onChange={(e) => setChapterTitle(e.target.value)} maxLength={200} />
          </FormField>
          {!!draft.quality?.warnings.length && <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground" aria-label="生成质量提示">
            {draft.quality.warnings.map(warning => <li key={warning.code}>{warning.message}</li>)}
          </ul>}
          {!draft.quality && draft.minimumLengthWarning ? <p className={styles.muted} role="status">{draft.minimumLengthWarning}</p>
            : draft.lengthCheck && !draft.quality?.warnings.some(warning => ['minimum_length', 'short_chapter', 'long_chapter'].includes(warning.code)) && <p className={styles.muted}>
              正文 {draft.lengthCheck.actualWords} 字（{draft.lengthCheck.minimumWords ? `要求至少 ${draft.lengthCheck.minimumWords}` : `目标约 ${draft.lengthCheck.targetWords}`} 字）
            </p>}
          <div className={styles.prose} tabIndex={0} role="region" aria-label="章节草稿正文">
            {draft.content}
          </div>
          {draft.inputReceipt && <MotionDetails className={styles.history}>
            <summary>查看生成时的创作依据</summary>
            <p className={styles.muted}>{draft.inputReceipt.model} · 提示词指纹 {draft.inputReceipt.promptFingerprint.slice(0, 12)}</p>
            {draft.inputReceipt.chapters.map(item => <p key={item.id}>{item.title} · 正文修订 {item.revision}</p>)}
            {draft.inputReceipt.cards.map(item => <p key={item.id}>{item.title} · 资料第 {item.revision} 版</p>)}
            {draft.inputReceipt.materials.map((item, index) => <section key={`${item.id}-${index}`} className={styles.outputActionEntry}>
              <h4>{item.label}</h4>
              <p className={styles.muted}>{item.revision ? `版本 ${item.revision.length > 16 ? item.revision.slice(0, 12) : item.revision}` : `内容指纹 ${item.fingerprint.slice(0, 12)}`}</p>
              <p>{item.preview}</p>
            </section>)}
          </MotionDetails>}
          {draft.status === 'draft' && (
            <MotionDetails className={styles.history} onToggle={(event) => {
              if (event.currentTarget.open) setOpenedReviews(current => current.includes(draft.id) ? current : [...current, draft.id])
            }}>
              <summary>核对草稿</summary>
              {openedReviews.includes(draft.id) && <DraftReview draftId={draft.id} contentRevision={draft.revision} disabled={busy}
                onRewriteFinding={(review, index, choiceIndex) => onRewriteFinding(draft.id, draft.revision, review.inputHash, index, choiceIndex)}
                onDiscussFinding={(finding) => onReviewFinding(
                  [`请读取草稿 ${draft.id}。质量检查指出：${finding.description}`, `对应原文：“${finding.draftQuote}”`,
                    ...(finding.direction ? [`润色方向：${finding.direction}`] : []),
                    ...(finding.draftContinuity?.relatedQuotes.map(quote => `关联原句：“${quote}”`) || []),
                    finding.draftContinuity ? '请结合已确认计划核对这些位置，并列出需要一起调整的片段及可选方向，等我确认。'
                      : finding.continuity === 'check' ? '先核对原文与作者要求，说明依据和不确定的地方，暂时只查证。' : '请核对原文与作者要求。若问题确实存在，请只针对这一点提出改写建议。'].join('\n'),
                )} />}
            </MotionDetails>
          )}
          <div className={styles.artifactActions}>
            <Button variant="outline" size="sm" onClick={onDiscuss}>
              继续讨论这一版
            </Button>
            {draft.status === 'draft' && (
              <Button size="sm" disabled={busy} onClick={() => void onPrepare('publish_draft', draft.id, chapterTitle)}>
                预览发布
              </Button>
            )}
            {draft.status === 'published' && <span className={styles.muted}>已发布</span>}
          </div>
        </section>
      ))}
      {edit && <AiAgentTextReview
        key={artifact.task.id}
        title={artifact.chapterEdit?.chapterTitle || '草稿改写建议'}
        before={edit.before}
        after={edit.after}
        status={editStatus}
        actionLabel={editActionLabel}
        busy={busy}
        warning={artifact.rewrite?.minimumLengthWarning}
        selectionRevision={edit.selectionRevision}
        savedSelection={editAction?.preview.selection}
        selectionLocked={saved || editAction?.status === 'executing'}
        onDiscuss={onDiscuss}
        onRefine={onRefine}
        focusedChange={artifact.focusedChange}
        onAdopt={selection => {
          const sameSelection = !selection || (editAction?.preview.selection
            ? JSON.stringify(editAction.preview.selection) === JSON.stringify(selection)
            : selection.acceptedChanges.length === compareAgentText(edit.before, edit.after).filter(part => part.kind !== 'equal').length)
          if (reusableAction && sameSelection) onViewAction(editAction.id)
          else void onPrepare(artifact.chapterEdit ? 'apply_chapter_edit' : 'apply_rewrite', artifact.task.id, '', selection)
        }}
      />}
      {artifact.covers.map((cover) => (
        <section key={cover.id}>
          <img className={styles.cover} src={url(cover.imageUrl)} alt="本次生成的封面候选" />
          <MotionDetails className={styles.history}>
            <summary>查看封面描述词</summary>
            <p className={styles.prose}>{cover.prompt}</p>
          </MotionDetails>
          <div className={styles.artifactActions}>
            <Button size="sm" variant="outline" onClick={onDiscuss}>
              继续构思
            </Button>
            <Button size="sm" disabled={busy} onClick={() => void onPrepare('adopt_cover', cover.id)}>
              预览采纳
            </Button>
          </div>
        </section>
      ))}
      {artifact.analysisReport && <Link to={artifact.analysisReport.url}>查看{artifact.analysisReport.title}</Link>}
      {artifact.task.status === 'completed' && !artifact.drafts.length && !artifact.rewrite && !artifact.chapterEdit && !artifact.covers.length && !artifact.analysisReport && (
        <p className={styles.muted}>任务已完成。结果仍可在对应作品中查看。</p>
      )}
    </div>
  )
}

function AgentSettings({
  session,
  disabled,
  onSave,
}: {
  session: AgentSession
  disabled: boolean
  onSave: (brief: string, preferences: AgentContentPreferences, expectedUpdatedAt: number, expectedBookSettingsRevision?: number) => Promise<void>
}) {
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState<{
    brief: string
    preferences: AgentContentPreferences
    expectedUpdatedAt: number
    expectedBookSettingsRevision?: number
  } | null>(null)
  const [useForNewConversations, setUseForNewConversations] = useState(true)
  const brief = draft?.brief ?? session.brief
  const preferences = draft?.preferences ?? session.contentPreferences
  const dirty = draft !== null
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  function change(nextBrief: string, nextPreferences: AgentContentPreferences) {
    setDraft({
      brief: nextBrief,
      preferences: nextPreferences,
      expectedUpdatedAt: draft?.expectedUpdatedAt ?? session.updatedAt,
      expectedBookSettingsRevision: draft ? draft.expectedBookSettingsRevision : session.bookSettingsRevision,
    })
  }
  async function save() {
    if (!draft || saving) return
    setSaving(true)
    setError('')
    try {
      await onSave(brief, preferences, draft.expectedUpdatedAt, useForNewConversations ? draft.expectedBookSettingsRevision : undefined)
      setDraft(null)
      setOpen(false)
    } catch (e) {
      setError(failure(e))
    } finally {
      setSaving(false)
    }
  }
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="ghost" size="sm" className={styles.sessionTool}>
          <SlidersHorizontal size={15} className={styles.settingsIcon} aria-hidden="true" />
          <span className={styles.settingsTitle}>创作设置</span>
          <span className={styles.settingsState} data-active={session.contentPreferences.adultContentMode === 'explicit'}>
            {session.contentPreferences.automaticScale ? '创作尺度 · 自动' : session.contentPreferences.adultContentMode === 'explicit' ? 'R18 已开启' : '成人内容关闭'}
          </span>
          {dirty && <span className={styles.settingsUnsaved}>{saving ? '正在保存…' : '未保存'}</span>}
        </Button>
      </DialogTrigger>
      <ReadingDialog
        title="创作约定与偏好"
        description="调整这段对话的创作约定，也可保存为本书新对话的默认设置。关闭窗口会保留未保存的调整。"
        bodyLabel="创作设置内容"
        className={styles.settingsDialog}
        footer={
          <div className={styles.settingsFooter}>
            {session.bookSettingsRevision !== undefined && (
              <label className={styles.settingsToggle}>
                <Checkbox
                  checked={useForNewConversations}
                  disabled={disabled || saving}
                  onCheckedChange={(checked) => setUseForNewConversations(checked === true)}
                />
                <span>同时设为本书新对话的默认设置</span>
              </label>
            )}
            <div className={styles.settingsActions}>
              {dirty && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={disabled || saving}
                  onClick={() => {
                    setDraft(null)
                    setError('')
                  }}
                >
                  取消调整
                </Button>
              )}
              <Button
                variant={dirty ? 'default' : 'outline'}
                size="sm"
                disabled={!dirty || disabled || saving || (preferences.adultContentMode === 'explicit' && !preferences.adultCharactersConfirmed)}
                onClick={() => void save()}
              >
                {saving ? '正在保存…' : '保存创作约定'}
              </Button>
            </div>
          </div>
        }
      >
        <div className={styles.settingsBody}>
          {disabled && (
            <p role="status" className={`${styles.muted} ${styles.settingsHint}`}>
              当前对话正在处理请求，请等待完成或停止回复后再修改。
            </p>
          )}
          <FormField className={styles.settingsBrief} label="这段对话始终遵循的创作约定">
            <Textarea
              rows={5}
              placeholder="写下人物性格、叙事视角，或希望保留的情节…"
              value={brief}
              onChange={(e) => change(e.target.value, preferences)}
              maxLength={4000}
              disabled={disabled || saving}
            />
          </FormField>
          <div className={styles.settingsPreferences}>
            <FormField label="成人内容偏好">
              <SearchSelect
                value={preferences.automaticScale ? 'auto' : preferences.adultContentMode}
                options={[
                  { value: 'off', label: '关闭' },
                  ...(session.automaticScaleAvailable ? [{ value: 'auto', label: '自动' }] : []),
                  { value: 'explicit', label: 'R18 创作' },
                ]}
                onChange={(value) =>
                  change(brief, {
                    version: 1,
                    ...(value === 'auto' ? { automaticScale: true as const } : {}),
                    adultContentMode: value === 'explicit' ? 'explicit' : 'off',
                    intimacyWeight: value === 'explicit' ? 'high' : 'none',
                    adultCharactersConfirmed: false,
                  })
                }
                disabled={disabled || saving}
              />
            </FormField>
            {preferences.adultContentMode === 'explicit' && (
              <FormField label="亲密内容权重">
                <SearchSelect
                  value={preferences.intimacyWeight}
                  options={[
                    { value: 'low', label: '低' },
                    { value: 'medium', label: '中' },
                    { value: 'high', label: '高' },
                  ]}
                  onChange={(value) => change(brief, { ...preferences, intimacyWeight: value as AgentContentPreferences['intimacyWeight'] })}
                  disabled={disabled || saving}
                />
              </FormField>
            )}
            {(preferences.automaticScale || preferences.adultContentMode === 'explicit') && (
              <label className={styles.confirmAdults}>
                <Checkbox
                  checked={preferences.adultCharactersConfirmed}
                  disabled={disabled || saving}
                  onCheckedChange={(checked) => change(brief, { ...preferences, adultCharactersConfirmed: checked === true })}
                />
                <span>{preferences.automaticScale ? '我确认相关角色均为成年人，允许按本轮要求生成成人向草稿' : '我确认相关角色均为成年人'}</span>
              </label>
            )}
          </div>
          {error && (
            <p role="alert" className={`${styles.error} ${styles.settingsError}`}>
              {error}
            </p>
          )}
        </div>
      </ReadingDialog>
    </Dialog>
  )
}
