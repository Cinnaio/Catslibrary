import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, useNavigate } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentAction, AgentSessionDetail } from '@shared/ai-agent'
import type { BookImportPreview } from '@shared/types'
import AiAgentPanel from './AiAgentPanel'
import { setStorageUser } from '@/lib/storage'
import { pendingAgentKey, readPendingAgentMessage, savePendingAgentMessage } from './agent-task-state'

const streams = vi.hoisted(() => ({ watch: vi.fn() }))
vi.mock('@/lib/ai-task-stream', () => ({ watchAiTask: streams.watch }))
const mocks = vi.hoisted(() => ({ get: vi.fn(), sessions: vi.fn(), remove: vi.fn(), create: vi.fn(), message: vi.fn(), save: vi.fn(), confirm: vi.fn(), reject: vi.fn(), prepare: vi.fn(), resume: vi.fn(), stop: vi.fn(), memories: vi.fn(), changeMemory: vi.fn(), writingReferences: vi.fn(), referenceAction: vi.fn() }))
const books = vi.hoisted(() => ({ discover: vi.fn(), previewUrl: vi.fn(), commit: vi.fn(), chapters: vi.fn() }))
const providerMocks = vi.hoisted(() => ({
  providerPresets: vi.fn(), status: vi.fn(), writing: { getDraftReview: vi.fn(), reviewDraft: vi.fn(), rewriteDraftFinding: vi.fn() },
}))
vi.mock('@/lib/ai-agent-api', () => ({ agentApi: { ...mocks } }))
vi.mock('@/lib/api', () => ({
  aiApi: providerMocks,
  chaptersApi: { list: books.chapters },
  bookImportApi: books,
  newOperationId: () => `request_${Math.random().toString(36).slice(2)}`,
  url: (p: string) => p,
}))
vi.mock('@/lib/admin-novel-index', () => ({
  loadAdminNovelIndex: vi.fn().mockResolvedValue([
    { id: 'novel', title: '雨夜', author: '作者' },
    { id: 'other', title: '晨光', author: '作者' },
  ]),
}))
vi.mock('@/components/shared/SearchSelect', () => ({
  default: ({
    value,
    onChange,
    options,
    placeholder,
  }: {
    value: string
    onChange: (s: string) => void
    options: Array<{ value: string; label: string }>
    placeholder?: string
  }) => (
    <select aria-label={placeholder || '选项'} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">请选择</option>
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  ),
}))

function detail(id = 'session', novelId = 'novel'): AgentSessionDetail {
  return {
    session: {
      id,
      novelId,
      novelTitle: '雨夜',
      title: '讨论情节',
      afterChapterId: 'chapter',
      anchorTitle: '第一章',
      brief: '',
      contentPreferences: { version: 1, adultContentMode: 'off', intimacyWeight: 'none', adultCharactersConfirmed: false },
      activeTaskId: '',
      createdAt: 1,
      updatedAt: 1,
    },
    events: [{ id: 1, role: 'assistant', content: `${id} 的既有回复`, taskId: '', metadata: {}, createdAt: 1 }],
    hasEarlier: false,
    activeTask: null,
    artifacts: [],
    actions: [],
  }
}
function Navigation() {
  const navigate = useNavigate()
  return <button onClick={() => navigate('/admin/ai?sub=agent&novel=other&session=other-session')}>切到另一本书</button>
}
function open() {
  return render(
    <MemoryRouter initialEntries={['/admin/ai?sub=agent&novel=novel&session=session']}>
      <Navigation />
      <AiAgentPanel />
    </MemoryRouter>,
  )
}
beforeEach(() => {
  vi.clearAllMocks()
  sessionStorage.clear()
  localStorage.setItem('user_session_marker', 'test-session')
  setStorageUser('test-user')
  streams.watch.mockReturnValue(() => {})
  mocks.sessions.mockResolvedValue({ sessions: [], hasMore: false })
  mocks.get.mockResolvedValue(detail())
  mocks.message.mockResolvedValue({ taskId: 'turn', created: true })
  providerMocks.providerPresets.mockResolvedValue({
    presets: [
      { id: 'text-backup', scope: 'text', name: '备用文本', model: 'backup-model', hasApiKey: true, active: false },
      { id: 'image-backup', scope: 'image', name: '封面模型', model: 'image-model', hasApiKey: true, active: false },
    ],
  })
  providerMocks.status.mockResolvedValue({ model: 'default-model', configured: true })
  providerMocks.writing.getDraftReview.mockResolvedValue({ report: null })
  books.chapters.mockResolvedValue({ chapters: [] })
})

describe('creative agent conversation', () => {
  it('freezes the chapter plan revision in an uncertain send and retries it unchanged', async () => {
    const state = detail()
    state.chapterPlan = { version: 1, revision: 3, updatedAt: 1, title: '雨夜来信', goal: '发现线索', beats: '拆信', characters: '', ending: '', constraints: '', targetWords: 2000 }
    mocks.get.mockResolvedValue(state)
    mocks.message.mockRejectedValueOnce(new Error('计划请求连接中断'))
    open()
    fireEvent.click(await screen.findByRole('button', { name: /章节计划/ }))
    fireEvent.click(screen.getByRole('button', { name: '确认计划并写作' }))
    await screen.findByText(/计划请求连接中断/)
    expect(mocks.message).toHaveBeenLastCalledWith('session', expect.stringContaining('章节计划第 3 版'), expect.any(String), '', undefined, 3)
    expect(readPendingAgentMessage(pendingAgentKey('novel', 'session'))?.chapterPlanRevision).toBe(3)
    const original = mocks.message.mock.calls[0]
    fireEvent.click(screen.getByRole('button', { name: '重试原消息' }))
    await waitFor(() => expect(mocks.message).toHaveBeenCalledTimes(2))
    expect(mocks.message.mock.calls[1]).toEqual(original)
  })
  it('requests chapter planning in a dedicated mode without sending a writing confirmation', async () => {
    mocks.get.mockResolvedValue({ ...detail(), chapterPlan: null })
    open()
    fireEvent.click(await screen.findByRole('button', { name: /章节计划/ }))
    fireEvent.click(screen.getByRole('button', { name: '请助手拟定计划' }))
    await waitFor(() => expect(mocks.message).toHaveBeenCalledOnce())
    expect(mocks.message).toHaveBeenCalledWith('session', expect.stringContaining('暂不生成正文'), expect.any(String), '', undefined, undefined, true)
  })
  it('sends only the chosen passage for review and reuses its exact version after a lost reply', async () => {
    mocks.get.mockResolvedValue({ ...detail(), crossBookAvailable: true, writingReferencesAvailable: true })
    mocks.writingReferences.mockResolvedValue({ references: [], hasMore: false })
    mocks.referenceAction.mockResolvedValueOnce({ targets: [{ id: 'draft-7', kind: 'draft', title: '雨后' }] })
      .mockResolvedValueOnce({ revision: 'v7', content: '进了门。她放下了伞。' })
    mocks.message.mockRejectedValueOnce(new Error('本轮连接中断'))
    open()
    const input = await screen.findByRole('textbox', { name: '发送给创作助手的消息' })
    const click = async (name: string) => fireEvent.click(await screen.findByRole('button', { name }))
    await click('写作参考')
    await click('跨书查阅与范围')
    fireEvent.click(screen.getByText('指定本书章节、草稿或选段'))
    await click('查找正文')
    await click('草稿 · 雨后')
    fireEvent.change(await screen.findByLabelText('指定选段'), { target: { value: '她放下了伞。' } })
    await click('只读审阅选段')
    await click('完成选择')
    expect(mocks.message).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: '她知道下雨了吗' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await screen.findByText(/本轮连接中断/)
    expect(mocks.message).toHaveBeenCalledWith('session', '她知道下雨了吗', expect.any(String), '', {
      ids: [], scope: 'passage', reviewOnly: true, target: { kind: 'draft', id: 'draft-7', revision: 'v7', quote: '她放下了伞。' },
    })
    await click('重试原消息')
    await waitFor(() => expect(mocks.message).toHaveBeenCalledTimes(2))
    expect(mocks.message.mock.calls[1]).toEqual(mocks.message.mock.calls[0])
  })

  it('attaches selected references to the saved request and retries the same selection', async () => {
    const reference = { id: 'writing-card', title: '雨夜参考', tags: ['氛围'], content: '雨声中逐步推进对话。', usage: '参考节奏。', revision: 1, createdAt: 1, updatedAt: 1 }
    mocks.writingReferences.mockResolvedValue({ references: [reference], hasMore: false })
    mocks.message.mockRejectedValueOnce(new Error('连接中断'))
    open()
    const input = await screen.findByRole('textbox', { name: '发送给创作助手的消息' })
    fireEvent.click(screen.getByRole('button', { name: '写作参考' }))
    fireEvent.click(await screen.findByRole('checkbox', { name: '选择参考 雨夜参考' }))
    fireEvent.click(screen.getByRole('button', { name: '完成选择' }))
    fireEvent.change(input, { target: { value: '按所选参考继续讨论' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await screen.findByText(/连接中断/)
    expect(mocks.message).toHaveBeenLastCalledWith('session', '按所选参考继续讨论', expect.any(String), '', { ids: [reference.id], scope: 'turn' })
    const original = mocks.message.mock.calls[0]
    fireEvent.click(screen.getByRole('button', { name: '重试原消息' }))
    await waitFor(() => expect(mocks.message).toHaveBeenCalledTimes(2))
    expect(mocks.message.mock.calls[1]).toEqual(original)
  })

  it('opens discovery separately and preserves the current unsent message when returning', async () => {
    books.discover.mockResolvedValue({ local: [{ id: 'novel', title: '雨夜', author: '作者', chapterCount: 4 }], sources: {} })
    open()
    const composer = await screen.findByRole('textbox', { name: '发送给创作助手的消息' })
    fireEvent.change(composer, { target: { value: '还没发送的想法' } })
    fireEvent.click(screen.getByRole('button', { name: '找书入库' }))
    expect(screen.queryByRole('textbox', { name: '发送给创作助手的消息' })).not.toBeInTheDocument()
    fireEvent.change(screen.getByRole('textbox', { name: '书名' }), { target: { value: '帮我找《雨夜》' } })
    fireEvent.click(screen.getByRole('button', { name: '找书' }))
    fireEvent.click(await screen.findByRole('button', { name: '打开作品' }))
    expect(books.discover).toHaveBeenCalledWith('雨夜', '')
    expect(books.previewUrl).not.toHaveBeenCalled()
    expect(mocks.create).not.toHaveBeenCalled()
    expect(screen.getByRole('textbox', { name: '发送给创作助手的消息' })).toHaveValue('还没发送的想法')
  })

  it('previews and confirms a source import before allowing a conversation for the new book', async () => {
    Element.prototype.scrollTo = vi.fn()
    const sourceUrl = 'https://source.example/books/1'
    books.discover.mockResolvedValue({ local: [], sources: {
      found: { ok: true, siteName: '测试书源', results: [{ title: '晨光', author: '作者', siteName: '测试书源', url: sourceUrl }] },
      unavailable: { ok: false, siteName: '暂时离线', results: [] },
    } })
    const preview: BookImportPreview = {
      runId: 'import-run', sourceType: 'url', sourceLabel: '测试书源', sourceUrl, revision: 0,
      book: { title: '晨光', author: '作者', chapters: [] }, candidates: [], targetNovelId: null, targetNovel: null,
      metadataDiff: [], warnings: [],
      chapters: [{ id: 'chapter-1', status: 'new', incomingOrder: 1, incomingTitle: '第一章', incomingContent: '章节正文', confidence: 'high', reason: '新增', selected: true }],
      summary: { newCount: 1, changedCount: 0, unchangedCount: 0, conflictCount: 0 },
    }
    books.previewUrl.mockResolvedValue(preview)
    books.commit.mockResolvedValue({ novelId: 'other', novelCreated: true, created: 1, updated: 0, skipped: 0, conflicts: [] })
    books.chapters.mockImplementation(async (id: string) => ({ chapters: id === 'other' ? [{ id: 'chapter', title: '第一章' }] : [] }))
    const newDetail = detail('new-session', 'other')
    mocks.create.mockResolvedValue({ session: newDetail.session })
    mocks.get.mockImplementation(async (id: string) => id === 'new-session' ? newDetail : detail())
    open()
    fireEvent.click(await screen.findByRole('button', { name: '找书入库' }))
    fireEvent.change(screen.getByRole('textbox', { name: '书名' }), { target: { value: '晨光' } })
    fireEvent.click(screen.getByRole('button', { name: '找书' }))
    expect(await screen.findByText(/暂未查完的书源：暂时离线/)).toBeVisible()
    expect(books.previewUrl).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '预览入库' }))
    const confirm = await screen.findByRole('button', { name: /确认导入/ })
    expect(books.previewUrl).toHaveBeenCalledWith(sourceUrl)
    expect(books.commit).not.toHaveBeenCalled()
    fireEvent.click(confirm)
    const start = await screen.findByRole('button', { name: '开始对话' })
    expect(books.commit).toHaveBeenCalledWith('import-run', expect.objectContaining({ requireNewBook: true, selectedChapterIds: ['chapter-1'] }), expect.any(String))
    expect(mocks.create).not.toHaveBeenCalled()
    fireEvent.click(start)
    expect(await screen.findByText('new-session 的既有回复')).toBeVisible()
    expect(mocks.create).toHaveBeenCalledWith('other', '')
  })

  it('offers a draft check and brings the selected finding into the composer without sending', async () => {
    const value = detail()
    value.artifacts = [{
      task: { id: 'write-task', status: 'completed', kind: 'continue', step: '', current: 1, total: 1, error: '' },
      drafts: [{ id: 'aigen_test', title: '雨后', content: '我推开门。', revision: 'rev', status: 'draft',
        lengthCheck: { actualWords: 5, minimumWords: 3 } }],
      covers: [],
    }]
    mocks.get.mockResolvedValue(value)
    providerMocks.writing.reviewDraft.mockResolvedValue({ report: {
      draftRevision: 'rev', inputHash: 'hash', updatedAt: 1,
      findings: [{ category: 'requirement', severity: 'warning', description: '本段变成了第一人称。', draftQuote: '我推开门。',
        evidence: [{ sourceId: 'task-instruction', quote: '请用第三人称。' }] },
      { category: 'consistency', continuity: 'check', severity: 'info', description: '还需确认门有没有锁。', draftQuote: '我推开门。',
        evidence: [{ sourceId: 'chapter-1', quote: '锁插过钥匙。' }] }],
      sources: [{ id: 'task-instruction', title: '提交时的写作指令' }],
    } })
    open()
    const composer = await screen.findByRole('textbox', { name: '发送给创作助手的消息' })
    fireEvent.change(composer, { target: { value: '现在的输入。' } })
    fireEvent.click(screen.getByRole('button', { name: '产出与采纳', expanded: false }))
    expect(screen.getByText('正文 5 字（要求至少 3 字）')).toBeInTheDocument()
    expect(providerMocks.writing.getDraftReview).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('核对草稿'))
    fireEvent.click(await screen.findByRole('button', { name: '检查草稿' }))
    expect(providerMocks.writing.reviewDraft).toHaveBeenCalledWith('aigen_test', 'rev', expect.any(Function))
    expect(await screen.findByText('一致性 · 待核对')).toBeVisible()
    expect(screen.getAllByRole('button', { name: '为这一段生成改写' })).toHaveLength(1)
    expect(screen.getByRole('button', { name: '带到对话中核对' })).toBeVisible()
    fireEvent.click(await screen.findByRole('button', { name: '带到对话中修改' }))
    expect((composer as HTMLTextAreaElement).value).toContain('现在的输入。\n\n请读取草稿 aigen_test')
    expect((composer as HTMLTextAreaElement).value).toContain('我推开门。')
    expect(mocks.message).not.toHaveBeenCalled()
  })

  it('shows chapter evidence together and submits only the chosen correction direction', async () => {
    const value = detail()
    value.artifacts = [{ task: { id: 'write-task', status: 'completed', kind: 'continue', step: '', current: 1, total: 1, error: '' },
      drafts: [{ id: 'draft', title: '院门', content: '我把钥匙给了他。我推开了门。', revision: 'rev', status: 'draft' }], covers: [] }]
    mocks.get.mockResolvedValue(value)
    providerMocks.writing.getDraftReview.mockResolvedValue({ report: { draftRevision: 'rev', inputHash: 'hash', updatedAt: 1, sources: [], findings: [
      { category: 'consistency', continuity: 'check', severity: 'info', description: '开门的人需要核对。', draftQuote: '我推开了门。', evidence: [], draftContinuity: {
        relatedQuotes: ['我把钥匙给了他。'], choices: [{ direction: '先归还钥匙', targetQuote: '我推开了门。' }, { direction: '由他开门', targetQuote: '我推开了门。' }],
      } },
      { category: 'consistency', continuity: 'check', severity: 'info', description: '两处出场安排需要一起核对。', draftQuote: '她已走出城。', evidence: [], draftContinuity: {
        relatedQuotes: ['她回到了院中。', '她在院中和同伴换了伞。'], choices: [],
      } },
    ] } })
    providerMocks.writing.rewriteDraftFinding.mockResolvedValue({ taskId: 'rewrite' })
    open()
    fireEvent.click(await screen.findByRole('button', { name: '产出与采纳', expanded: false }))
    fireEvent.click(screen.getByText('核对草稿'))
    expect(await screen.findByText('关联原句：“她在院中和同伴换了伞。”')).toBeVisible()
    fireEvent.click(screen.getAllByRole('button', { name: '带到对话中核对' })[1]!)
    expect((await screen.findByRole('textbox', { name: '发送给创作助手的消息' }) as HTMLTextAreaElement).value).toContain('关联原句：“她回到了院中。”')
    expect(providerMocks.writing.rewriteDraftFinding).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '生成修正 · 由他开门' }))
    expect(providerMocks.writing.rewriteDraftFinding).toHaveBeenCalledWith('draft', 'rev', 'hash', 0, 'session', 1)
    expect(mocks.message).not.toHaveBeenCalled()
  })

  it('labels a cutoff as a partial draft while keeping its saved text readable', async () => {
    const value = detail()
    value.artifacts = [{
      task: { id: 'partial-task', status: 'completed', kind: 'continue', step: '已完成', current: 1, total: 1, error: '' },
      covers: [], drafts: [{ id: 'partial', revision: 'rev', title: '营门', status: 'draft', content: '我正要开口，', deliveryLabel: '部分草稿',
        quality: { bodyCharacters: 6, targetWords: 800, finishReason: 'length', editedSinceGeneration: false,
          warnings: [{ code: 'output_limit', source: 'generation', message: '原始生成达到上游输出上限' }] } }],
    }]
    mocks.get.mockResolvedValue(value)
    open()
    fireEvent.click(await screen.findByRole('button', { name: '产出与采纳', expanded: false }))
    expect(screen.getByText('部分草稿')).toBeVisible()
    expect(screen.getByText('原始生成达到上游输出上限')).toBeVisible()
    expect(screen.getByRole('region', { name: '章节草稿正文' })).toHaveTextContent('我正要开口，')
  })

  it('asks for confirmation before sending a planning-only retry', async () => {
    const value = detail()
    value.activeTask = { id: 'failed-plan', status: 'failed', kind: 'agent_chat', step: '', current: 0, total: 1, error: '模型请求了未开放的工具' }
    value.recovery = { taskId: 'failed-plan', phase: 'model', canResume: true, canRetryPlanning: true, message: '这轮未能保存新计划。' }
    mocks.get.mockResolvedValue(value)
    mocks.resume.mockResolvedValue({ taskId: 'retried-plan', created: true })
    open()
    fireEvent.click(await screen.findByRole('button', { name: '重试拟计划' }))
    expect(mocks.resume).not.toHaveBeenCalled()
    fireEvent.click(await screen.findByRole('button', { name: '确认重试拟计划' }))
    expect(mocks.resume).toHaveBeenCalledWith('session', 'failed-plan', true)
  })

  it('opens a recent conversation directly from the unselected book workspace', async () => {
    const other = detail('other-session', 'other')
    mocks.sessions.mockImplementation(async (novelId: string) => ({ sessions: !novelId || novelId === 'other' ? [other.session] : [], hasMore: false }))
    mocks.get.mockResolvedValue(other)
    render(<MemoryRouter initialEntries={['/admin/ai?sub=agent']}><AiAgentPanel /></MemoryRouter>)

    fireEvent.click(screen.getByRole('button', { name: '历史对话' }))
    const history = await screen.findByRole('dialog', { name: '历史对话' })
    expect(within(history).getByRole('button', { name: '全部最近', pressed: true })).toBeInTheDocument()
    fireEvent.click(await within(history).findByRole('button', { name: '打开对话「讨论情节」' }))
    expect(await screen.findByText('other-session 的既有回复')).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: '选择一本小说' })).toHaveValue('other')
  })

  it('requires confirmation, retains the conversation on failure and removes it from both histories on success', async () => {
    mocks.sessions.mockResolvedValue({ sessions: [detail().session], hasMore: false })
    mocks.remove.mockRejectedValueOnce(new Error('请先停止当前回复')).mockImplementationOnce(async () => {
      mocks.sessions.mockResolvedValue({ sessions: [], hasMore: false })
      return { ok: true }
    })
    open()
    await screen.findByText('session 的既有回复')
    fireEvent.click(screen.getByRole('button', { name: '历史对话' }))
    const history = await screen.findByRole('dialog', { name: '历史对话' })
    const remove = await within(history).findByRole('button', { name: '删除对话「讨论情节」' })
    fireEvent.click(remove)
    fireEvent.click(within(await screen.findByRole('dialog', { name: '删除对话' })).getByRole('button', { name: '取消' }))
    expect(mocks.remove).not.toHaveBeenCalled()
    await waitFor(() => expect(remove).toHaveFocus())

    fireEvent.click(remove)
    const dialog = await screen.findByRole('dialog', { name: '删除对话' })
    fireEvent.click(within(dialog).getByRole('button', { name: '确认删除' }))
    expect(await within(dialog).findByText('请先停止当前回复')).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: '确认删除' }))

    await waitFor(() => expect(screen.queryByRole('dialog', { name: '删除对话' })).not.toBeInTheDocument())
    expect(mocks.remove).toHaveBeenCalledWith('session')
    expect(await within(history).findByText('这本书还没有历史对话。')).toBeVisible()
    await waitFor(() => expect(within(history).getByRole('searchbox', { name: '搜索历史对话' })).toHaveFocus())
    fireEvent.click(within(history).getByRole('button', { name: '全部最近' }))
    expect(await within(history).findByText('还没有最近的对话。')).toBeVisible()
    fireEvent.keyDown(history, { key: 'Escape' })
    expect(await screen.findByRole('heading', { name: '从一个想法开始' })).toBeInTheDocument()
  })


  it('searches both history scopes, loads earlier matches and keeps loaded rows after a pagination failure', async () => {
    const current = detail().session
    const older = { ...current, id: 'older', title: '雨后重逢', anchorTitle: '第二章' }
    const other = { ...detail('other-session', 'other').session, title: '晨光中的告别', novelTitle: '晨光' }
    let attempts = 0
    mocks.sessions.mockImplementation(async (novelId: string, offset: number) => {
      if (!novelId) return { sessions: [current, other], hasMore: false }
      if (!offset) return { sessions: [current], hasMore: true }
      if (++attempts === 1) throw new Error('历史对话暂时离线')
      return { sessions: [older], hasMore: false }
    })
    open()
    await screen.findByText('session 的既有回复')
    expect(screen.getAllByText('讨论情节')).toHaveLength(1)
    const trigger = screen.getByRole('button', { name: '历史对话' })
    fireEvent.click(trigger)
    const history = await screen.findByRole('dialog', { name: '历史对话' })
    expect(within(history).getByRole('button', { name: '本书', pressed: true })).toBeInTheDocument()
    const search = within(history).getByRole('searchbox', { name: '搜索历史对话' })
    fireEvent.change(search, { target: { value: '重逢' } })
    expect(await within(history).findByText('已载入的对话中没有匹配结果。')).toBeVisible()
    fireEvent.click(within(history).getByRole('button', { name: '加载更多对话' }))
    expect(await within(history).findByRole('alert')).toHaveTextContent('历史对话暂时离线')
    fireEvent.change(search, { target: { value: '' } })
    expect(await within(history).findByRole('button', { name: '打开对话「讨论情节」' })).toBeVisible()
    fireEvent.click(within(history).getByRole('button', { name: '重试' }))
    expect(await within(history).findByRole('button', { name: '打开对话「雨后重逢」' })).toBeVisible()
    expect(mocks.sessions).toHaveBeenLastCalledWith('novel', 1)
    fireEvent.click(within(history).getByRole('button', { name: '全部最近' }))
    fireEvent.change(search, { target: { value: '晨光' } })
    expect(await within(history).findByRole('button', { name: '打开对话「晨光中的告别」' })).toBeVisible()
    expect(within(history).queryByRole('button', { name: '打开对话「讨论情节」' })).not.toBeInTheDocument()
    fireEvent.change(search, { target: { value: '第一章' } })
    expect(await within(history).findByRole('button', { name: '打开对话「讨论情节」' })).toBeVisible()
    fireEvent.keyDown(history, { key: 'Escape' })
    await waitFor(() => expect(trigger).toHaveFocus())
  })

  it('opens pending memories from the composer without sending its draft when saving a memory', async () => {
    const memory = { id: 'memory', novelId: 'novel', sessionId: 'session', kind: 'agreement' as const, title: '保留悬念', content: '不要提前揭晓身份', status: 'pending' as const, sourceEventId: 1, supersedesId: null, revision: 1, createdAt: 1, updatedAt: 1 }
    mocks.get.mockResolvedValue({ ...detail(), memories: [memory] })
    mocks.memories.mockResolvedValue({ memories: [memory], hasMore: false, summary: null })
    mocks.changeMemory.mockResolvedValue({ memory: { ...memory, revision: 2 } })
    open()
    const composer = await screen.findByRole('form', { name: '创作消息输入' })
    const trigger = within(composer).getByRole('button', { name: '作品记忆 · 1 待确认' })
    fireEvent.change(within(composer).getByLabelText('发送给创作助手的消息'), { target: { value: '还没准备发送' } })
    fireEvent.click(trigger)
    const dialog = await screen.findByRole('dialog', { name: '作品记忆' })
    expect(await within(dialog).findByRole('button', { name: '确认记住' })).toBeEnabled()
    expect(mocks.message).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: '编辑' }))
    fireEvent.click(within(dialog).getByRole('button', { name: '保存提议' }))
    await waitFor(() => expect(mocks.changeMemory).toHaveBeenCalledWith('session', 'memory', 'edit', 1, '保留悬念', '不要提前揭晓身份'))
    await waitFor(() => expect(within(dialog).queryByRole('button', { name: '保存提议' })).not.toBeInTheDocument())
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(mocks.message).not.toHaveBeenCalled()
    expect(within(composer).getByLabelText('发送给创作助手的消息')).toHaveValue('还没准备发送')
    await waitFor(() => expect(trigger).toHaveFocus())
  })
  it('restores an uncertain send after remount without POST and retries only its saved request', async () => {
    mocks.message.mockRejectedValueOnce(new Error('连接中断'))
    const view = open()
    await screen.findByText('session 的既有回复')
    fireEvent.change(screen.getByLabelText('发送给创作助手的消息'), { target: { value: '保存我的发送线索' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await screen.findByRole('button', { name: '重试原消息' })
    const original = mocks.message.mock.calls[0]!
    expect(readPendingAgentMessage(pendingAgentKey('novel', 'session'))?.id).toBe(original[2])
    view.unmount()
    open()
    await screen.findByRole('button', { name: '重试原消息' })
    expect(mocks.get).toHaveBeenLastCalledWith('session', original[2])
    expect(mocks.message).toHaveBeenCalledTimes(1)
    expect(screen.getByLabelText('发送给创作助手的消息')).toHaveValue(original[1])
    fireEvent.change(screen.getByLabelText('发送给创作助手的消息'), { target: { value: '下一条还没发送' } })
    fireEvent.click(screen.getByRole('button', { name: '重试原消息' }))
    await waitFor(() => expect(mocks.message).toHaveBeenCalledTimes(2))
    expect(mocks.message.mock.calls[1]).toEqual(original)
    await waitFor(() => expect(readPendingAgentMessage(pendingAgentKey('novel', 'session'))).toBeNull())
    expect(screen.getByLabelText('发送给创作助手的消息')).toHaveValue('下一条还没发送')
  })
  it('reconciles a receipt outside the visible event page using GET only', async () => {
    const key = pendingAgentKey('novel', 'session')
    savePendingAgentMessage(key, { id: 'old_request_1', content: '旧消息', providerPresetId: '' })
    mocks.get.mockResolvedValue({ ...detail(), messageReceipt: { requestId: 'old_request_1', taskId: 'old-turn' } })
    open()
    await screen.findByText('session 的既有回复')
    expect(mocks.get).toHaveBeenCalledWith('session', 'old_request_1')
    expect(mocks.message).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: '重试原消息' })).not.toBeInTheDocument()
    expect(readPendingAgentMessage(key)).toBeNull()
  })
  it('lets a late successful response clear only its old account receipt after navigation', async () => {
    let finish!: () => void
    mocks.message.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ taskId: 'turn', created: true }) }))
    open()
    await screen.findByText('session 的既有回复')
    fireEvent.change(screen.getByLabelText('发送给创作助手的消息'), { target: { value: '旧对话请求' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    const oldKey = pendingAgentKey('novel', 'session')
    setStorageUser('another-user')
    const nextKey = pendingAgentKey('other', 'other-session')
    savePendingAgentMessage(nextKey, { id: 'another_request', content: '另一账号的请求', providerPresetId: '' })
    mocks.get.mockResolvedValue(detail('other-session', 'other'))
    fireEvent.click(screen.getByText('切到另一本书'))
    await screen.findByText('other-session 的既有回复')
    await act(async () => finish())
    expect(readPendingAgentMessage(oldKey)).toBeNull()
    expect(readPendingAgentMessage(nextKey)?.content).toBe('另一账号的请求')
    expect(screen.getByLabelText('发送给创作助手的消息')).toHaveValue('另一账号的请求')
  })
  it('shows reconnection without resubmitting and lets persisted failure supersede stale live progress', async () => {
    const initial = detail()
    initial.activeTask = { id: 'turn', kind: 'agent_chat', status: 'running', step: '正在查阅资料', current: 0, total: 1, error: '', updatedAt: 2 }
    mocks.get.mockResolvedValue(initial)
    open()
    await waitFor(() => expect(streams.watch).toHaveBeenCalled())
    const [id, emit, connection] = streams.watch.mock.calls[0]!
    expect(id).toBe('turn')
    act(() => { emit(initial.activeTask); connection('reconnecting') })
    expect(await screen.findByText(/连接中断，正在重新读取进度/)).toBeInTheDocument()
    const failed = { ...initial, activeTask: { ...initial.activeTask!, status: 'failed' as const, updatedAt: 3, error: '服务已重启' }, recovery: { taskId: 'turn', phase: 'retrieval', canResume: true, message: '保留已有结果' } }
    mocks.get.mockResolvedValue(failed)
    fireEvent(window, new Event('online'))
    await screen.findByRole('button', { name: '继续整理回复' })
    expect(screen.queryByRole('button', { name: '停止回复' })).not.toBeInTheDocument()
    expect(screen.getByText('session 的既有回复')).toBeInTheDocument()
    expect(mocks.message).not.toHaveBeenCalled()
    expect(mocks.resume).not.toHaveBeenCalled()
  })
  it('requires confirmation to resume, deduplicates rapid clicks and preserves the next input', async () => {
    const failed: AgentSessionDetail = { ...detail(), activeTask: { id: 'failed-turn', kind: 'agent_chat', status: 'failed', step: '', current: 0, total: 1, error: '模型断线' }, recovery: { taskId: 'failed-turn', phase: 'model', canResume: true, message: '已有产出保留' } }
    mocks.get.mockResolvedValue(failed)
    let finish!: () => void
    mocks.resume.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ taskId: 'resumed-turn', created: true }) }))
    open()
    await screen.findByRole('button', { name: '继续整理回复' })
    expect(mocks.resume).not.toHaveBeenCalled()
    fireEvent.change(screen.getByLabelText('发送给创作助手的消息'), { target: { value: '下一轮的要求' } })
    fireEvent.click(screen.getByRole('button', { name: '继续整理回复' }))
    const confirm = await screen.findByRole('button', { name: '确认继续整理' })
    expect(mocks.resume).not.toHaveBeenCalled()
    fireEvent.click(confirm)
    fireEvent.click(confirm)
    expect(mocks.resume).toHaveBeenCalledExactlyOnceWith('session', 'failed-turn')
    mocks.get.mockResolvedValue({ ...failed, activeTask: { ...failed.activeTask!, id: 'resumed-turn', status: 'running' }, recovery: null })
    await act(async () => finish())
    await screen.findByRole('button', { name: '停止回复' })
    expect(screen.getByLabelText('发送给创作助手的消息')).toHaveValue('下一轮的要求')
    expect(screen.getByText('session 的既有回复')).toBeInTheDocument()
  })
  it('keeps the original request and preset on retry even after the composer selection changes', async () => {
    mocks.message.mockRejectedValueOnce(new Error('连接中断'))
    open()
    const picker = await screen.findByRole('button', { name: '切换模型，当前default-model' })
    fireEvent.pointerDown(picker, { button: 0, ctrlKey: false })
    expect(await screen.findByRole('menuitemradio', { name: /备用文本/ })).toBeInTheDocument()
    expect(screen.queryByRole('menuitemradio', { name: /封面模型/ })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('menuitemradio', { name: /备用文本/ }))
    const input = screen.getByLabelText('发送给创作助手的消息')
    fireEvent.change(input, { target: { value: '继续讨论动机' } })
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true })
    await screen.findByText(/连接中断/)
    expect(mocks.message).toHaveBeenLastCalledWith('session', '继续讨论动机', expect.any(String), 'text-backup')
    const firstId = mocks.message.mock.calls[0]?.[2]
    fireEvent.pointerDown(screen.getByRole('button', { name: '切换模型，当前backup-model' }), { button: 0, ctrlKey: false })
    fireEvent.click(await screen.findByRole('menuitemradio', { name: /跟随默认/ }))
    fireEvent.keyDown(input, { key: 'Enter', metaKey: true })
    expect(mocks.message).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: '发送' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '重试原消息' }))
    await waitFor(() => expect(mocks.message).toHaveBeenCalledTimes(2))
    expect(mocks.message.mock.calls[1]?.[3]).toBe('text-backup')
    expect(mocks.message.mock.calls[1]?.[2]).toBe(firstId)
    await waitFor(() => expect(input).toHaveValue(''))
  })
  it('restores the latest conversation preset and locks its picker during an active turn', async () => {
    const data = detail()
    data.events.unshift({
      id: 0,
      role: 'user',
      content: '继续',
      taskId: 'turn',
      metadata: { providerPresetId: 'text-backup', model: 'backup-model' },
      createdAt: 0,
    })
    data.activeTask = { id: 'turn', kind: 'agent_chat', status: 'running', step: '正在整理', current: 0, total: 8, error: '' }
    mocks.get.mockResolvedValue(data)
    open()
    expect(await screen.findByRole('button', { name: '切换模型，当前backup-model' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '停止回复' })).toBeEnabled()
    expect(screen.getByLabelText('发送给创作助手的消息')).toBeEnabled()
    const input = screen.getByLabelText('发送给创作助手的消息')
    fireEvent.change(input, { target: { value: '下一轮再讨论' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(mocks.message).not.toHaveBeenCalled()
    expect(input).toHaveValue('下一轮再讨论')
  })
  it('renders assistant Markdown with headings, emphasis, lists, tables and literal code', async () => {
    const data = detail()
    data.events[0]!.content = [
      '## 后续情节',
      '',
      '**人物动机**与*情绪*，~~旧方案~~。',
      '',
      '- 第一条线索',
      '- 第二条线索',
      '',
      '1. 铺垫',
      '2. 转折',
      '',
      '> 保留悬念',
      '',
      '| 角色 | 目标 |',
      '| --- | --- |',
      '| 主角 | 寻找真相 |',
      '',
      '- [x] 完成构思',
      '- [ ] 补充对白',
      '',
      '[参考章节](/novel/novel) 和 `chapter_id`',
      '',
      '```html',
      '<b>**这里是代码**</b>',
      '```',
    ].join('\n')
    mocks.get.mockResolvedValue(data)
    open()
    expect(await screen.findByRole('heading', { name: '后续情节', level: 2 })).toBeInTheDocument()
    const log = screen.getByRole('log', { name: '对话记录' })
    expect(within(log).getByText('人物动机').tagName).toBe('STRONG')
    expect(within(log).getByText('情绪').tagName).toBe('EM')
    expect(within(log).getByText('旧方案').tagName).toBe('DEL')
    expect(within(log).getByText('第一条线索').closest('ul')).not.toBeNull()
    expect(within(log).getByText('转折').closest('ol')).not.toBeNull()
    expect(within(log).getByText('保留悬念').closest('blockquote')).not.toBeNull()
    expect(within(within(log).getByRole('table')).getByRole('cell', { name: '寻找真相' })).toBeInTheDocument()
    const checkboxes = within(log).getAllByRole('checkbox')
    expect(checkboxes[0]).toBeChecked()
    expect(checkboxes[1]).not.toBeChecked()
    checkboxes.forEach((checkbox) => expect(checkbox).toBeDisabled())
    expect(within(log).getByRole('link', { name: '参考章节' })).toHaveAttribute('href', '/novel/novel')
    expect(within(log).getByText('chapter_id').tagName).toBe('CODE')
    const code = within(log).getByText('<b>**这里是代码**</b>')
    expect(code.tagName).toBe('CODE')
    expect(code.closest('pre')).not.toBeNull()
    expect(code.querySelector('b')).toBeNull()
  })
  it('does not render raw HTML or unsafe Markdown links in assistant replies', async () => {
    const data = detail()
    data.events[0]!.content = [
      '安全回复',
      '',
      '<script>alert("unsafe")</script>',
      '',
      '<img src="x" onerror="alert(1)">',
      '',
      '[不安全链接](javascript:alert%281%29)',
      '',
      '[正常链接](https://example.com/story)',
    ].join('\n')
    mocks.get.mockResolvedValue(data)
    open()
    await screen.findByText('安全回复')
    const log = screen.getByRole('log', { name: '对话记录' })
    expect(log.querySelector('script, img, iframe')).toBeNull()
    expect(within(log).getByText('不安全链接').closest('a')).toBeNull()
    const link = within(log).getByRole('link', { name: '正常链接' })
    expect(link).toHaveAttribute('href', 'https://example.com/story')
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noopener noreferrer')
  })
  it('keeps user input, activity messages and errors as literal text', async () => {
    const data = detail()
    data.events = [
      { id: 1, role: 'user', content: '## 保留我的 **原文**', taskId: '', metadata: {}, createdAt: 1 },
      { id: 2, role: 'activity', content: '**任务状态**', taskId: '', metadata: {}, createdAt: 2 },
      { id: 3, role: 'assistant', content: '**错误详情**', taskId: '', metadata: { error: true }, createdAt: 3 },
      { id: 4, role: 'assistant', content: '**正常回复**', taskId: '', metadata: {}, createdAt: 4 },
    ]
    mocks.get.mockResolvedValue(data)
    open()
    expect(await screen.findByText('## 保留我的 **原文**')).toBeInTheDocument()
    expect(screen.getByText('**任务状态**')).toBeInTheDocument()
    expect(screen.getByText('**错误详情**')).toBeInTheDocument()
    expect(screen.getByText('正常回复').tagName).toBe('STRONG')
  })
  it('preserves text entered while an earlier message is being submitted', async () => {
    let finish!: () => void
    mocks.message.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ taskId: 'turn', created: true })
        }),
    )
    open()
    await screen.findByText('session 的既有回复')
    const input = screen.getByLabelText('发送给创作助手的消息')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(mocks.message).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: '先讨论方向' } })
    expect(fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })).toBe(true)
    expect(fireEvent.keyDown(input, { key: 'Enter', isComposing: true })).toBe(true)
    expect(fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })).toBe(true)
    fireEvent.keyDown(input, { key: 'Enter', repeat: true })
    expect(mocks.message).not.toHaveBeenCalled()
    expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(false)
    expect(mocks.message).toHaveBeenCalledTimes(1)
    expect(mocks.message).toHaveBeenLastCalledWith('session', '先讨论方向', expect.any(String), '')
    fireEvent.change(input, { target: { value: '还有人物的动机' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(mocks.message).toHaveBeenCalledTimes(1)
    await act(async () => finish())
    expect(input).toHaveValue('还有人物的动机')
  })
  it('preserves the edited settings version and allows discarding a conflicting draft', async () => {
    const initial = { ...detail().session, bookSettingsRevision: 0 }
    mocks.get.mockResolvedValue({ ...detail(), session: initial })
    mocks.save.mockRejectedValueOnce(new Error('本书的默认创作设置已更新，请刷新后再保存'))
    open()
    await screen.findByText('session 的既有回复')
    fireEvent.click(screen.getByRole('button', { name: /创作设置/ }))
    const brief = screen.getByLabelText('这段对话始终遵循的创作约定')
    fireEvent.change(brief, { target: { value: '保留第一人称' } })
    fireEvent.keyDown(screen.getByRole('dialog', { name: '创作约定与偏好' }), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    const settingsTrigger = screen.getByRole('button', { name: /创作设置/ })
    expect(settingsTrigger).toHaveTextContent('未保存')
    await waitFor(() => expect(settingsTrigger).toHaveFocus())
    mocks.get.mockResolvedValue({ ...detail(), session: { ...initial, brief: '另一个窗口的约定', updatedAt: 2, bookSettingsRevision: 1 } })
    fireEvent.change(screen.getByLabelText('发送给创作助手的消息'), { target: { value: '先聊一聊' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(2))
    fireEvent.click(settingsTrigger)
    const restoredBrief = screen.getByLabelText('这段对话始终遵循的创作约定')
    expect(restoredBrief).toHaveValue('保留第一人称')
    fireEvent.click(screen.getByRole('button', { name: '保存创作约定' }))
    await screen.findByText(/本书的默认创作设置已更新/)
    expect(mocks.save).toHaveBeenCalledWith('session', '保留第一人称', initial.contentPreferences, 1, 0)
    expect(restoredBrief).toHaveValue('保留第一人称')
    fireEvent.click(screen.getByRole('button', { name: '取消调整' }))
    expect(restoredBrief).toHaveValue('另一个窗口的约定')
  })
  it('shows automatic scale and preserves it when confirming adult characters', async () => {
    const contentPreferences = { ...detail().session.contentPreferences, automaticScale: true as const }
    const session = { ...detail().session, automaticScaleAvailable: true as const, contentPreferences }
    mocks.get.mockResolvedValue({ ...detail(), session })
    mocks.save.mockResolvedValueOnce({ session })
    open()
    await screen.findByText('session 的既有回复')
    expect(screen.getByRole('button', { name: /创作设置/ })).toHaveTextContent('创作尺度 · 自动')
    fireEvent.click(screen.getByRole('button', { name: /创作设置/ }))
    fireEvent.click(screen.getByRole('checkbox', { name: /允许按本轮要求/ }))
    fireEvent.click(screen.getByRole('button', { name: '保存创作约定' }))
    await waitFor(() => expect(mocks.save).toHaveBeenCalledWith('session', '', { ...contentPreferences, adultCharactersConfirmed: true }, 1, undefined))
  })
  it('lets the author save changes only for the open conversation', async () => {
    const session = { ...detail().session, bookSettingsRevision: 2 }
    mocks.get.mockResolvedValue({ ...detail(), session })
    mocks.save.mockResolvedValueOnce({ session: { ...session, brief: '这次换第三人称' } })
    open()
    await screen.findByText('session 的既有回复')
    fireEvent.click(screen.getByRole('button', { name: /创作设置/ }))
    const scope = screen.getByRole('checkbox', { name: '同时设为本书新对话的默认设置' })
    expect(scope).toBeChecked()
    fireEvent.click(scope)
    fireEvent.change(screen.getByLabelText('这段对话始终遵循的创作约定'), { target: { value: '这次换第三人称' } })
    fireEvent.click(screen.getByRole('button', { name: '保存创作约定' }))
    await waitFor(() => expect(mocks.save).toHaveBeenCalledWith('session', '这次换第三人称', session.contentPreferences, 1, undefined))
  })
  it('keeps a stable request ID when retrying a lost submission response', async () => {
    mocks.message.mockRejectedValueOnce(new Error('连接中断')).mockResolvedValueOnce({ taskId: 'turn', created: false })
    open()
    await screen.findByText('session 的既有回复')
    fireEvent.change(screen.getByLabelText('发送给创作助手的消息'), { target: { value: '帮我讨论后续情节' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await screen.findByText(/连接中断/)
    fireEvent.click(screen.getByRole('button', { name: '重试原消息' }))
    await waitFor(() => expect(mocks.message).toHaveBeenCalledTimes(2))
    expect(mocks.message.mock.calls[0]?.[2]).toBe(mocks.message.mock.calls[1]?.[2])
    await waitFor(() => expect(screen.getByLabelText('发送给创作助手的消息')).toHaveValue(''))
  })
  it('opens chapter comparison and preview without writing until the saved action is confirmed', async () => {
    const initial = detail()
    initial.artifacts = [{
      task: { id: 'edit-task', kind: 'chapter_edit', status: 'completed', step: '建议已生成', current: 1, total: 1, error: '' },
      drafts: [], covers: [],
      chapterEdit: { chapterId: 'chapter', chapterTitle: '第十二章 雨夜', before: '旧版章节段落。', after: '新版章节段落。', baseRevision: 'original-version' },
    }]
    const action: AgentAction = {
      id: 'chapter-action', kind: 'apply_chapter_edit', title: '保存改写到原章节「雨夜」', status: 'pending', error: '', createdAt: 2,
      preview: { description: '确认后更新章节正文', chapterId: 'chapter', before: '旧版章节段落。', after: '新版章节段落。' },
    }
    mocks.get.mockResolvedValue(initial)
    mocks.prepare.mockImplementation(async () => {
      mocks.get.mockResolvedValue({ ...initial, actions: [action] })
      return { action }
    })
    mocks.confirm.mockImplementation(async () => {
      const completed = { ...action, status: 'completed' as const }
      mocks.get.mockResolvedValue({ ...initial, actions: [completed] })
      return { action: completed }
    })
    open()
    await screen.findByText('新版章节段落。')
    expect(screen.queryByText('旧版章节段落。')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '查看差异' }))
    const comparison = await screen.findByRole('dialog', { name: '第十二章 雨夜 · 改写对比' })
    expect(within(comparison).getByText('旧版章节段落。')).toBeInTheDocument()
    expect(mocks.prepare).not.toHaveBeenCalled()
    expect(mocks.confirm).not.toHaveBeenCalled()
    fireEvent.click(within(comparison).getByRole('button', { name: '预览写回原章' }))
    const preview = await screen.findByRole('dialog', { name: '核对原章改写' })
    expect(mocks.prepare).toHaveBeenCalledWith('session', 'apply_chapter_edit', 'edit-task', '')
    expect(screen.queryByRole('dialog', { name: '第十二章 雨夜 · 改写对比' })).not.toBeInTheDocument()
    expect(mocks.confirm).not.toHaveBeenCalled()
    fireEvent.click(within(preview).getByRole('button', { name: '确认写回原章节' }))
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledWith('session', 'chapter-action'))
    await screen.findByText('建议已写回原章')
  })
  it('shows an existing completed chapter adoption as a record without preparing another write', async () => {
    const initial = detail()
    initial.artifacts = [{
      task: { id: 'edit-task', kind: 'chapter_edit', status: 'completed', step: '', current: 1, total: 1, error: '' },
      drafts: [], covers: [],
      chapterEdit: { chapterId: 'chapter', chapterTitle: '第十二章 雨夜', before: '旧版', after: '新版', baseRevision: 'version' },
    }]
    initial.actions = [{
      id: 'completed-edit', kind: 'apply_chapter_edit', title: '已保存雨夜改写', status: 'completed', error: '', createdAt: 2,
      preview: { chapterId: 'chapter', description: '写回记录', before: '旧版', after: '新版' },
    }]
    mocks.get.mockResolvedValue(initial)
    open()
    await screen.findByText('建议已写回原章')
    fireEvent.click(screen.getByRole('button', { name: '查看采纳记录' }))
    await screen.findByRole('dialog', { name: '查看原章改写记录' })
    expect(mocks.prepare).not.toHaveBeenCalled()
    expect(mocks.confirm).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: '确认写回原章节' })).not.toBeInTheDocument()
  })
  it('shows the saved proposal and performs no adoption until explicit confirmation', async () => {
    const action: AgentAction = {
      id: 'action',
      kind: 'apply_rewrite',
      title: '采纳改写到草稿',
      status: 'pending',
      preview: { description: '只修改已选段落', before: '原来的段落', after: '建议的新段落' },
      error: '',
      createdAt: 2,
    }
    mocks.get.mockResolvedValue({ ...detail(), actions: [action] })
    mocks.confirm.mockResolvedValue({ action: { ...action, status: 'completed' } })
    open()
    await screen.findByRole('button', { name: '1 项待确认' })
    expect(mocks.confirm).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '1 项待确认' }))
    expect(await screen.findByText('原来的段落')).toBeInTheDocument()
    expect(screen.getByText('建议的新段落')).toBeInTheDocument()
    expect(mocks.confirm).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '确认采纳' }))
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledWith('session', 'action'))
  })
  it('reuses the current saved chapter preview from the reader without preparing another write', async () => {
    const initial = detail()
    initial.artifacts = [{ task: { id: 'edit-task', kind: 'chapter_edit', status: 'completed', step: '', current: 1, total: 1, error: '' }, drafts: [], covers: [],
      chapterEdit: { chapterId: 'chapter', chapterTitle: '雨夜', before: '原文段落', after: '建议段落', baseRevision: 'version' } }]
    initial.actions = [{ id: 'saved-action', kind: 'apply_chapter_edit', title: '保存雨夜改写', status: 'pending', error: '', createdAt: 2,
      preview: { chapterId: 'chapter', description: '确认后更新本章，之前版本保留', before: '原文段落', after: '建议段落' } }]
    mocks.get.mockResolvedValue(initial)
    open()
    await screen.findByText('待确认 · 尚未写回')
    expect(screen.queryByText('确认后更新本章，之前版本保留')).not.toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: '核对并确认' })).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: '核对并确认' }))
    const preview = await screen.findByRole('dialog', { name: '核对原章改写' })
    expect(within(preview).getByText('原文段落')).toBeInTheDocument()
    expect(within(preview).getByText('建议段落')).toBeInTheDocument()
    expect(mocks.prepare).not.toHaveBeenCalled()
    expect(mocks.confirm).not.toHaveBeenCalled()
  })
  it('keeps a completed partial adoption ahead of a newer unconfirmed variant', async () => {
    const initial = detail()
    const before = '旧一。\n中间。\n旧二。'
    const after = '新一。\n中间。\n新二。'
    const selection = { version: 1 as const, revision: 'selection-version', acceptedChanges: [0] }
    initial.artifacts = [{ task: { id: 'edit-task', kind: 'chapter_edit', status: 'completed', step: '', current: 1, total: 1, error: '' }, drafts: [], covers: [],
      chapterEdit: { chapterId: 'chapter', chapterTitle: '雨夜', before, after, baseRevision: 'version', selectionRevision: selection.revision } }]
    const action: AgentAction = { id: 'done-partial', kind: 'apply_chapter_edit', title: '保存雨夜改写', status: 'completed', error: '', createdAt: 2,
      preview: { chapterId: 'chapter', description: '已采用一处改动', before, after: before.replace('旧一', '新一'), sourceTaskId: 'edit-task', selection } }
    initial.actions = [action, { ...action, id: 'other-preview', status: 'pending', createdAt: 3,
      preview: { ...action.preview, after, selection: { ...selection, acceptedChanges: [0, 1] } } }]
    mocks.get.mockResolvedValue(initial)
    open()
    await screen.findByText('建议已写回原章')
    expect(screen.getByRole('tabpanel', { name: '合并结果' })).toHaveTextContent('旧二。')
    fireEvent.click(screen.getByRole('button', { name: '查看采纳记录' }))
    expect(await screen.findByRole('dialog', { name: '查看原章改写记录' })).toBeInTheDocument()
    expect(mocks.prepare).not.toHaveBeenCalled()
  })
  it('reuses saved partial choices and prepares a new preview only when choices change', async () => {
    const initial = detail()
    const before = '旧一。\n中间。\n旧二。'
    const after = '新一。\n中间。\n新二。'
    const selection = { version: 1 as const, revision: 'selection-version', acceptedChanges: [0] }
    initial.artifacts = [{ task: { id: 'edit-task', kind: 'chapter_edit', status: 'completed', step: '', current: 1, total: 1, error: '' }, drafts: [], covers: [],
      chapterEdit: { chapterId: 'chapter', chapterTitle: '雨夜', before, after, baseRevision: 'version', selectionRevision: selection.revision } }]
    const action: AgentAction = { id: 'partial-action', kind: 'apply_chapter_edit', title: '保存雨夜改写', status: 'pending', error: '', createdAt: 2,
      preview: { chapterId: 'chapter', description: '采用一处改动', before, after: before.replace('旧一', '新一'), sourceTaskId: 'edit-task', selection } }
    initial.actions = [action]
    mocks.get.mockResolvedValue(initial)
    mocks.prepare.mockResolvedValue({ action: { ...action, id: 'new-preview', preview: { ...action.preview, after, selection: { ...selection, acceptedChanges: [0, 1] } } } })
    open()
    await screen.findByText('待确认 · 尚未写回')
    expect(screen.getByRole('tabpanel', { name: '合并结果' })).toHaveTextContent('旧二。')
    fireEvent.click(screen.getByRole('button', { name: '预览所选结果' }))
    let dialog = await screen.findByRole('dialog', { name: '核对原章改写' })
    expect(within(dialog).getByText('采用一处改动')).toBeInTheDocument()
    expect(mocks.prepare).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: '返回阅读' }))
    fireEvent.click(screen.getByRole('button', { name: '查看差异' }))
    dialog = await screen.findByRole('dialog', { name: '雨夜 · 改写对比' })
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /采用第 2 处改动/ }))
    fireEvent.click(within(dialog).getByRole('button', { name: '预览所选结果' }))
    await waitFor(() => expect(mocks.prepare).toHaveBeenCalledWith('session', 'apply_chapter_edit', 'edit-task', '', { ...selection, acceptedChanges: [0, 1] }))
    expect(mocks.confirm).not.toHaveBeenCalled()
    expect(await screen.findByRole('dialog', { name: '核对原章改写' })).toBeInTheDocument()
  })
  it('does not let a late response replace the newly selected book and conversation', async () => {
    let resolveOld!: (value: AgentSessionDetail) => void
    mocks.get.mockImplementation((id: string) =>
      id === 'session'
        ? new Promise<AgentSessionDetail>((resolve) => {
            resolveOld = resolve
          })
        : Promise.resolve(detail('other-session', 'other')),
    )
    open()
    await waitFor(() => expect(mocks.get).toHaveBeenCalledWith('session'))
    fireEvent.click(screen.getByRole('button', { name: '切到另一本书' }))
    await screen.findByText('other-session 的既有回复')
    await act(async () => {
      resolveOld(detail())
      await Promise.resolve()
    })
    expect(screen.queryByText('session 的既有回复')).not.toBeInTheDocument()
    expect(screen.getByText('other-session 的既有回复')).toBeInTheDocument()
  })
})

it('renders a live Markdown reply once, deduplicates its saved round and detaches on book switch', async () => {
  const initial = detail()
  initial.activeTask = { id: 'turn', kind: 'agent_chat', status: 'running', current: 0, total: 8, step: '正在回复', error: '', result: '' }
  mocks.get.mockResolvedValue(initial)
  const stopped = vi.fn()
  streams.watch.mockReturnValue(stopped)
  open()
  await waitFor(() => expect(streams.watch).toHaveBeenCalledWith('turn', expect.any(Function), expect.any(Function)))
  const emit = streams.watch.mock.calls[0]![1]
  const result = JSON.stringify({ kind: 'text-progress', phase: 'writing', preview: '**正在生成的回复**', generatedCharacters: 11, reasoningCharacters: 0, startedAt: 1, updatedAt: 2, round: 0 })
  act(() => emit({ ...initial.activeTask, result }))
  expect(await screen.findByText('正在生成的回复')).toHaveProperty('tagName', 'STRONG')
  const saved = { ...initial, events: [...initial.events, { id: 2, role: 'assistant' as const, content: '**正在生成的回复**', taskId: 'turn', metadata: { round: 0 }, createdAt: 2 }], activeTask: { ...initial.activeTask!, status: 'completed' as const, result: '' } }
  mocks.get.mockResolvedValue(saved)
  act(() => emit({ ...saved.activeTask }))
  await waitFor(() => expect(screen.getAllByText('正在生成的回复')).toHaveLength(1))
  mocks.get.mockResolvedValue(detail('other-session', 'other'))
  fireEvent.click(screen.getByText('切到另一本书'))
  await screen.findByText('other-session 的既有回复')
  expect(stopped).toHaveBeenCalled()
  expect(screen.queryByText('正在生成的回复')).not.toBeInTheDocument()
})
