/**
 * 章节管理 tab —— 选书下拉（全库索引）、章节 CRUD、批量删除、按源站映射融合章节名。
 * 由 Novel-KV js/admin-chapters.js 平移。
 */
import { AdminDialogContent, AdminDialogBody } from '@/components/admin/AdminDialog'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useToast, useConfirm } from '../../components/feedback'
import CustomSelect from '../../components/admin/CustomSelect'
import Pagination from '../../components/admin/Pagination'
import { ADMIN_DEFAULT_PAGE_SIZE, ADMIN_PAGE_SIZE_OPTIONS } from '@/lib/admin-pagination'
import { getAdminTableRowStaggerDelay } from '@/lib/admin-table-motion'
import { useDialogFocus, useDialogHotkeys } from '@/hooks/useDialogHotkeys'
import { adminApi, chaptersApi, novelsApi, newOperationId, scrapeApi, type SourceSyncPreview, type TitleSourceSearchResponse } from '../../lib/api'
import { timeAgo } from '../../lib/format'
import type { ChapterMeta, Chapter } from '@shared/types'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Textarea } from '@/components/ui/textarea'
import { Pencil, Trash2, BookOpen, ExternalLink, ArrowUpDown, Eye } from 'lucide-react'
import AdminPage from '@/components/admin/AdminPage'
import ChapterMergePreview from './ChapterMergePreview'
import SourceSyncHistoryDialog from './SourceSyncHistoryDialog'
import TitleSourceSearchResults from './TitleSourceSearchResults'
import ChapterMergeContentDialog from './ChapterMergeContentDialog'
import ChapterQuickReaderDialog from './ChapterQuickReaderDialog'
import { unchangedSourceSyncIds } from '@/lib/source-sync-selection'
import type { SourceSyncManualMapping } from '@/lib/api'
import ChapterIllustrations from '@/components/reader/ChapterIllustrations'
import { formatContent } from '@/lib/reader-utils'
import AdminRowActions from '@/components/admin/AdminRowActions'
import AdminSelectionBar from '@/components/admin/AdminSelectionBar'
import { AdminDataPanel, AdminCellText, AdminSearch, AdminToolbar, type AdminColumn } from '@/components/admin/AdminWorkspace'

const CHAPTER_COLUMNS: readonly AdminColumn[] = [
  { key: 'check', width: '8%' },
  { key: 'order', label: '序号', width: '11%' },
  { key: 'title', label: '章节标题', width: '38%', primary: true },
  { key: 'wordCount', label: '字数', width: '13%' },
  { key: 'createdAt', label: '创建时间', width: '17%' },
  { key: 'actions', label: '操作', width: '13%', actions: true },
]

interface IndexNovel {
  id: string
  title: string
  author: string
  chapterCount: number
}

interface ChapterDraft {
  order: number
  title: string
  content: string
}

function extractVolumeTag(title: string): string | null {
  const match = title.match(/^(第[一二三四五六七八九十百千0-9]+卷|[Vv]ol(?:ume)?\.?\s*\d+)/)
  return match ? match[1] : null
}

export default function ChaptersTab({ mergeNovel, onMergeClose, onMergeApplied }: { highlightNovelId?: string; onHighlightConsumed?: () => void; mergeNovel?: IndexNovel; onMergeClose?: () => void; onMergeApplied?: () => void | Promise<void> }) {
  const { toast } = useToast()
  const { confirm } = useConfirm()

  const [novelOptions, setNovelOptions] = useState<IndexNovel[]>(mergeNovel ? [mergeNovel] : [])
  const [selectedNovel, setSelectedNovel] = useState(mergeNovel?.id || '')
  const [chapters, setChapters] = useState<ChapterMeta[]>([])
  const [search, setSearch] = useState('')
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('asc')
  const [quickReaderChapter, setQuickReaderChapter] = useState<Chapter | null>(null)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(ADMIN_DEFAULT_PAGE_SIZE)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [modal, setModal] = useState<{ open: boolean; chapter: ChapterMeta | null; loading: boolean }>({ open: false, chapter: null, loading: false })
  // 提交中标志：与 Ctrl+Enter 快捷键共用，防止正文较长时重复提交。
  const [chapterSaving, setChapterSaving] = useState(false)
  const [chapterLoadError, setChapterLoadError] = useState('')
  const [showIllustrations, setShowIllustrations] = useState(false)
  const illustrationBodyRef = useRef<HTMLDivElement>(null)
  const chapterRequest = useRef(0)
  const chapterSaveLock = useRef(false)
  const [draft, setDraft] = useState<ChapterDraft>({ order: 1, title: '', content: '' })
  const [renameModal, setRenameModal] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [sourceUrl, setSourceUrl] = useState('')
  const [sourcePreview, setSourcePreview] = useState<SourceSyncPreview | null>(null)
  const [sourceSearch, setSourceSearch] = useState<TitleSourceSearchResponse | null>(null)
  const [sourceSearchTitle, setSourceSearchTitle] = useState('')
  const [sourceSearchAuthor, setSourceSearchAuthor] = useState('')
  const [sourceSearching, setSourceSearching] = useState(false)
  const [sourceMetadataFields, setSourceMetadataFields] = useState<string[]>([])
  const [confirmedManualIds, setConfirmedManualIds] = useState<Set<string>>(new Set())
  const [selectedOrderIds, setSelectedOrderIds] = useState<Set<string>>(new Set())
  const [selectedMappingIds, setSelectedMappingIds] = useState<Set<string>>(new Set())
  const [renaming, setRenaming] = useState(false)
  const [sourceError, setSourceError] = useState('')
  const [sourceExpanded, setSourceExpanded] = useState(true)
  const [pendingMappings, setPendingMappings] = useState(0)
  const [pendingDeletion, setPendingDeletion] = useState(0)
  const [previewStale, setPreviewStale] = useState(false)
  const [mergeInspection, setMergeInspection] = useState<string | null>(null)
  const mergeRequest = useRef(0)
  const mergeBusy = useRef(false)
  const mergeSearchRequest = useRef(0)
  const eligibleCount = sourcePreview?.changes.filter((change) => change.eligible).length || 0
  const manualConfirmedCount = sourcePreview?.changes.filter((change) => !change.eligible && confirmedManualIds.has(change.localChapterId)).length || 0
  const updateCount = eligibleCount + manualConfirmedCount
  const orderUpdateCount = sourcePreview?.orderChanges?.filter(change => selectedOrderIds.has(change.localChapterId)).length || 0
  const missingOrderDependencies = new Set((sourcePreview?.orderChanges || []).filter(change => selectedOrderIds.has(change.localChapterId)).flatMap(change => change.requiredChapterIds || []).filter(id => !selectedOrderIds.has(id)))
  function selectMappings(ids: Set<string>) {
    const removed = [...selectedMappingIds].filter(id => !ids.has(id))
    setConfirmedManualIds(previous => {
      const next = new Set(previous)
      removed.forEach(id => next.delete(id))
      sourcePreview?.changes.filter(change => !change.eligible && ids.has(change.localChapterId)).forEach(change => next.add(change.localChapterId))
      return next
    })
    setSelectedOrderIds(previous => {
      const next = new Set(previous)
      removed.forEach(id => next.delete(id))
      sourcePreview?.orderChanges?.filter(change => ids.has(change.localChapterId)).forEach(change => next.add(change.localChapterId))
      return next
    })
    setSelectedMappingIds(ids)
  }
  const availableMetadataFields = sourcePreview ? sourceMetadataFields.filter((field) => {
    const value = sourcePreview.metadata[field as keyof SourceSyncPreview['metadata']]
    return Array.isArray(value) ? value.length > 0 : Boolean(value)
  }) : []

  function closeRenameModal() {
    if (mergeBusy.current) return
    mergeRequest.current++
    mergeSearchRequest.current++
    setRenameModal(false)
    setSourcePreview(null)
    setSelectedOrderIds(new Set()); setSelectedMappingIds(new Set())
    setConfirmedManualIds(new Set())
    setSourceSearch(null)
    setSourceSearching(false)
    setPendingMappings(0); setPendingDeletion(0); setPreviewStale(false); setMergeInspection(null)
    onMergeClose?.()
  }
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  // 小说下拉：全库紧凑索引 + 服务端补搜
  useEffect(() => {
    if (mergeNovel) return
    let alive = true
    adminApi
      .novelIndex({ limit: '2000' })
      .then((data) => {
        if (!alive) return
        const list = (data as { novels?: IndexNovel[] }).novels || []
        setNovelOptions(list)
      })
      .catch(() => {
        /* 索引失败：下拉留空，走服务端补搜 */
      })
    return () => {
      alive = false
    }
  }, [mergeNovel])

  const novelSelectOptions = useMemo(
    () => novelOptions.map((n) => ({ value: n.id, label: n.title, sub: `${n.author || '未知作者'} · ${n.chapterCount}章` })),
    [novelOptions],
  )

  const novelById = useMemo(() => new Map(novelOptions.map((novel) => [novel.id, novel])), [novelOptions])

  const novelFilter = useCallback(
    (o: { value: string; label: string }, q: string) => {
      const item = novelById.get(o.value)
      return item ? item.title.toLowerCase().includes(q) || item.author.toLowerCase().includes(q) : o.label.toLowerCase().includes(q)
    },
    [novelById],
  )

  const selectedNovelInfo = useMemo(() => novelOptions.find((novel) => novel.id === selectedNovel) || null, [novelOptions, selectedNovel])

  const loadChapters = useCallback(
    async (novelId: string) => {
      try {
        const data = await chaptersApi.list(novelId)
        setChapters(data.chapters || [])
        setSelectedIds(new Set())
      } catch {
        setChapters([])
        toast('章节列表加载失败，请检查网络', 'error')
      }
    },
    [toast],
  )

  async function refreshAfterRollback() {
    const novelId = selectedNovel
    const [data] = await Promise.all([novelsApi.get(novelId), loadChapters(novelId)])
    setNovelOptions(previous => previous.map(novel => novel.id === novelId ? {
      ...novel, title: data.novel.title, author: data.novel.author || '', chapterCount: data.novel.chapterCount || 0,
    } : novel))
  }

  function pickNovel(id: string) {
    setSelectedNovel(id)
    setPage(1)
    setSearch('')
    if (id) void loadChapters(id)
  }

  // 服务端补搜：本地索引无命中时
  const handleNovelServerSearch = useCallback(
    async (q: string) => {
      try {
        const data = await adminApi.novelIndex({ q, limit: '50' })
        const list = ((data as { novels?: IndexNovel[] }).novels || []).filter((n) => !novelOptions.some((x) => x.id === n.id))
        if (list.length) setNovelOptions((prev) => [...prev, ...list])
      } catch {
        /* ignore */
      }
    },
    [novelOptions],
  )

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    let list = chapters
    if (q) {
      list = chapters.filter((c) => c.title.toLowerCase().includes(q) || String(c.order).startsWith(q))
    }
    if (sortOrder === 'desc') {
      return [...list].sort((a, b) => (b.order ?? 0) - (a.order ?? 0))
    }
    return list
  }, [chapters, search, sortOrder])

  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize))
  const currentPage = Math.min(page, totalPages)
  const pageRows = filtered.slice((currentPage - 1) * pageSize, currentPage * pageSize)

  // 搜索防抖
  useEffect(() => {
    if (searchTimer.current) clearTimeout(searchTimer.current)
    searchTimer.current = setTimeout(() => setPage(1), 250)
    return () => {
      if (searchTimer.current) clearTimeout(searchTimer.current)
    }
  }, [search])

  function toggleSelect(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function toggleAll() {
    const pageIds = pageRows.map((c) => c.id)
    const allSelected = pageIds.length > 0 && pageIds.every((id) => selectedIds.has(id))
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (allSelected) pageIds.forEach((id) => next.delete(id))
      else pageIds.forEach((id) => next.add(id))
      return next
    })
  }

  /**
   * 关闭章节编辑弹窗。
   * 三处调用点（保存成功、Esc/遮罩关闭、取消按钮）此前各写一遍 setModal，
   * 且都没有复位 chapterSaving——用户若在请求飞行中关掉弹窗，残留的
   * 提交态会让下次打开直接是禁用的「保存中…」。收成一个入口后，
   * 复位只可能漏一次。
   */
  function closeChapterModal() {
    if (chapterSaveLock.current) return
    chapterRequest.current++
    setChapterLoadError('')
    setModal({ open: false, chapter: null, loading: false })
    setChapterSaving(false)
    setShowIllustrations(false)
  }

  async function openChapterModal(chapter: ChapterMeta | null) {
    setShowIllustrations(false)
    const requestId = ++chapterRequest.current
    setChapterLoadError('')
    setModal({ open: true, chapter, loading: false })
    if (chapter) {
      setDraft({ order: chapter.order, title: chapter.title, content: '' })
      setModal({ open: true, chapter, loading: true })
      try {
        const data = await chaptersApi.get(chapter.id)
        const full = (data as { chapter?: { content?: string } }).chapter || (data as { content?: string })
        if (requestId !== chapterRequest.current) return
        if (typeof full.content !== 'string') throw new Error('章节正文返回异常')
        setDraft({ order: chapter.order, title: chapter.title, content: full.content })
      } catch {
        if (requestId === chapterRequest.current) setChapterLoadError('正文加载失败，请重试后再保存。')
      } finally {
        if (requestId === chapterRequest.current) setModal((m) => (m.open ? { ...m, loading: false } : m))
      }
    } else {
      setDraft({ order: chapters.length + 1, title: '', content: '' })
    }
  }

  async function saveChapter() {
    if (!modal.open || modal.loading || chapterLoadError || chapterSaveLock.current) return
    if (!selectedNovel) {
      toast('请先选择小说', 'error')
      return
    }
    if (!draft.title.trim()) {
      toast('请选择小说并填写标题', 'error')
      return
    }
    chapterSaveLock.current = true
    setChapterSaving(true)
    try {
      if (modal.chapter) {
        await chaptersApi.update(modal.chapter.id, { novelId: modal.chapter.novelId, title: draft.title.trim(), content: draft.content, order: draft.order })
        toast('章节已更新', 'success')
      } else {
        await chaptersApi.create({ novelId: selectedNovel, title: draft.title.trim(), content: draft.content, order: draft.order })
        toast('章节已创建', 'success')
      }
      chapterSaveLock.current = false
      closeChapterModal()
      void loadChapters(selectedNovel)
    } catch (err) {
      toast((err as Error).message || '保存失败', 'error')
    } finally {
      chapterSaveLock.current = false
      setChapterSaving(false)
    }
  }

  // 章节弹窗键盘路径：Ctrl/Cmd + Enter 提交（正文换行仍走裸 Enter，不冲突）；
  // 正文加载中时关闭，避免把未取回的内容写回覆盖源文。
  useDialogHotkeys({ open: modal.open, onSubmit: saveChapter, submitting: chapterSaving, enabled: !modal.loading && !chapterLoadError })
  useDialogFocus(modal.open, '.chapter-editor-dialog__fields [data-slot="input"]')

  async function deleteChapter(chapter: ChapterMeta) {
    const ok = await confirm({
      title: '删除章节',
      message: '确定删除该章节？此操作不可恢复。',
      okText: '删除',
      danger: true,
      items: [chapter.title ? `第${chapter.order}章 ${chapter.title}` : chapter.id.slice(0, 8)],
    })
    if (!ok) return
    try {
      await chaptersApi.remove(chapter.id)
      toast('章节已删除', 'success')
      void loadChapters(selectedNovel)
    } catch (err) {
      toast((err as Error).message || '删除失败', 'error')
    }
  }

  async function batchDelete() {
    if (selectedIds.size === 0) {
      toast('请先勾选要删除的章节', 'error')
      return
    }
    const chapterIds = chapters
      .filter((c) => selectedIds.has(c.id))
      .map((c) => c.id)
      .filter(Boolean)
      .sort()
    if (!chapterIds.length) {
      toast('确认时目标章节已不在当前列表，请刷新后重试', 'error')
      return
    }
    const items = chapters.filter((c) => chapterIds.includes(c.id)).map((c) => `第${c.order}章 ${c.title}`)
    const ok = await confirm({
      title: '批量删除章节',
      message: `确定删除以下 ${selectedIds.size} 个章节？此操作不可撤销。`,
      okText: '确认删除',
      danger: true,
      items: items.slice(0, 50),
    })
    if (!ok) return
    try {
      await chaptersApi.batchDelete(selectedNovel, chapterIds, newOperationId('batch-delete-chapters'))
      toast(`成功删除 ${chapterIds.length} 个章节`, 'success')
      void loadChapters(selectedNovel)
    } catch (err) {
      toast((err as Error).message || '批量删除失败', 'error')
    }
  }

  async function openRenameModal() {
    const requestId = ++mergeRequest.current
    setSourceError('')
    setSourceExpanded(true)
    setSourceMetadataFields([])
    setPendingMappings(0); setPendingDeletion(0); setPreviewStale(false)
    setRenameModal(true)
    setSourcePreview(null)
    setSelectedOrderIds(new Set()); setSelectedMappingIds(new Set())
    setConfirmedManualIds(new Set())
    setSourceSearch(null)
    setSourceUrl('')
    setSourceSearchTitle(selectedNovelInfo?.title || '')
    setSourceSearchAuthor(selectedNovelInfo?.author || '')
    if (!selectedNovel) return
    try {
      const result = await scrapeApi.sourceBindings(selectedNovel)
      const primary = result.bindings.find((binding) => binding.isPrimary === true) || result.bindings[0]
      if (requestId !== mergeRequest.current) return
      if (primary?.sourceUrl) setSourceUrl(String(primary.sourceUrl))
    } catch {
      /* 没有绑定源站时保持空输入，允许手动粘贴 */
    }
  }

  async function searchSourceSites() {
    if (sourceSearching || mergeBusy.current) return
    const requestId = ++mergeSearchRequest.current
    const title = sourceSearchTitle.trim()
    const author = sourceSearchAuthor.trim()
    if (!title && !author) {
      toast('请填写书名或作者后再搜索', 'error')
      return
    }
    setSourceSearching(true)
    setSourceSearch(null)
    try {
      const result = await scrapeApi.titleSourceSearch(title, author)
      if (requestId === mergeSearchRequest.current) setSourceSearch(result)
    } catch (err) {
      if (requestId === mergeSearchRequest.current) toast((err as Error).message || '源站搜索失败', 'error')
    } finally {
      if (requestId === mergeSearchRequest.current) setSourceSearching(false)
    }
  }

  async function previewSourceSync(selectedSourceUrl = sourceUrl) {
    if (mergeBusy.current) return
    if (!selectedNovel) {
      toast('请先选择小说', 'error')
      return
    }
    const url = selectedSourceUrl.trim()
    if (!url) {
      toast('请填写原作者源站 URL', 'error')
      return
    }
    ++mergeRequest.current
    mergeBusy.current = true
    setSourceError('')
    setSourcePreview(null)
    setSelectedOrderIds(new Set()); setSelectedMappingIds(new Set())
    setConfirmedManualIds(new Set())
    setSourceUrl(url)
    setRenaming(true)
    try {
      const result = await scrapeApi.sourceSyncPreview({ novelId: selectedNovel, sourceUrl: url, onlyWeakTitles: true })
      setSourcePreview(result)
      setPendingMappings(0); setPendingDeletion(0); setPreviewStale(false)
      setSourceExpanded(false)
    } catch (err) {
      setSourceError((err as Error).message || '源站读取失败，请检查链接后重试。')
    } finally {
      mergeBusy.current = false
      setRenaming(false)
    }
  }

  function replaceSourcePreview(next: SourceSyncPreview, preserve = true) {
    const unchanged = preserve && sourcePreview ? unchangedSourceSyncIds(sourcePreview, next) : new Set<string>()
    const retain = (ids: Set<string>) => new Set([...ids].filter(id => unchanged.has(id)))
    setConfirmedManualIds(retain); setSelectedOrderIds(retain); setSelectedMappingIds(retain)
    setSourcePreview(next); setPendingMappings(0); setPreviewStale(false)
    setNovelOptions(previous => previous.map(novel => novel.id === selectedNovel ? { ...novel, chapterCount: next.localChapterCount } : novel))
  }

  async function remapSource(manualMappings: SourceSyncManualMapping[]): Promise<boolean> {
    if (mergeBusy.current || !sourcePreview || previewStale) return false
    mergeBusy.current = true; setRenaming(true); setSourceError('')
    try {
      const next = await scrapeApi.sourceSyncRemap({ runId: sourcePreview.runId, revision: sourcePreview.revision || 0, manualMappings })
      replaceSourcePreview(next)
      toast('映射已更新，未变化的选择已保留；调整过的对应关系请重新确认。', 'success')
      return true
    } catch (err) { setSourceError((err as Error).message || '映射更新失败，请重新读取源站'); return false }
    finally { mergeBusy.current = false; setRenaming(false) }
  }

  async function refreshLocalPreview() {
    if (mergeBusy.current || !sourcePreview || pendingMappings || (pendingDeletion && !previewStale)) return
    mergeBusy.current = true; setRenaming(true); setSourceError('')
    try {
      replaceSourcePreview(await scrapeApi.sourceSyncRefresh({ runId: sourcePreview.runId, revision: sourcePreview.revision || 0 }))
      setPendingDeletion(0)
      toast('已按最新本地目录重新匹配，源站目录无需再次读取。', 'success')
    } catch (err) { setPreviewStale(true); setSourceError((err as Error).message || '重新匹配失败，请重试') }
    finally { mergeBusy.current = false; setRenaming(false) }
  }

  async function deleteMergeChapters(ids: string[]) {
    if (mergeBusy.current || !sourcePreview || pendingMappings || previewStale) return
    const targets = (sourcePreview.localChapters || []).filter(chapter => ids.includes(chapter.id))
    if (!targets.length) return
    mergeBusy.current = true
    let deleted = false
    try {
      if (!await confirm({ title: `删除 ${targets.length} 个杂章？`, message: '将永久删除所选本地章节及正文。请先预览确认；删除后复用源站目录重新匹配，其他章节保持不变。融合历史不能恢复此次删除。', danger: true, okText: '确认删除并重新匹配', items: targets.map(chapter => `本地 ${chapter.order} · ${chapter.title}`) })) return
      setRenaming(true); setSourceError('')
      await chaptersApi.batchDelete(selectedNovel, targets.map(chapter => chapter.id), newOperationId('merge-delete-chapters'))
      deleted = true
      setPreviewStale(true)
      if (mergeNovel) await onMergeApplied?.()
      else void loadChapters(selectedNovel)
      const next = await scrapeApi.sourceSyncRefresh({ runId: sourcePreview.runId, revision: sourcePreview.revision || 0 })
      replaceSourcePreview(next)
      setPendingDeletion(0)
      toast(`已删除 ${targets.length} 个杂章并重新匹配，请继续核对。`, 'success')
    } catch (err) {
      const message = (err as Error).message || '请重试'
      setSourceError(deleted ? `杂章已删除，重新匹配失败：${message}。请点击重新匹配后继续。` : `删除未完成：${message}`)
    }
    finally { mergeBusy.current = false; setRenaming(false) }
  }

  async function applyRename(continueReview = false) {
    if (mergeBusy.current || pendingMappings || pendingDeletion || previewStale) return
    if (missingOrderDependencies.size) {
      toast('请先补选需要同时让位的关联映射，再应用序号同步', 'error')
      return
    }
    if (!sourcePreview) {
      toast('请先读取源站', 'error')
      return
    }
    const confirmedChangeIds = sourcePreview.changes
      .filter((change) => change.eligible || confirmedManualIds.has(change.localChapterId))
      .map((change) => change.localChapterId)
      .filter(Boolean)
      .sort()
    mergeBusy.current = true
    const ok = await confirm({
      title: '确认应用源站同步？',
      message: `将更新确认快照中的 ${confirmedChangeIds.length} 个章节标题${orderUpdateCount ? `，修复 ${orderUpdateCount} 个章节序号` : ''}${availableMetadataFields.length ? `，并覆盖 ${availableMetadataFields.length} 项已选小说信息` : ''}。`,
      items: [
        `目标快照：${confirmedChangeIds.length} 个章节`,
        orderUpdateCount ? `按源站修复 ${orderUpdateCount} 个序号，保留章节 ID 和正文` : '保持章节序号不变',
        availableMetadataFields.length ? '已勾选的小说信息将用源站值更新，未勾选字段保留' : '不修改小说信息',
        `包含 ${eligibleCount} 个自动更新、${manualConfirmedCount} 个人工确认；其余待确认标题保持不变`,
      ],
      okText: '确认更新',
      cancelText: '取消',
      danger: availableMetadataFields.length > 0,
    })
    if (!ok) {
      mergeBusy.current = false
      return
    }
    setRenaming(true)
    try {
      const result = await scrapeApi.sourceSyncApply({
        runId: sourcePreview.runId,
        revision: sourcePreview.revision || 0,
        applyMetadata: availableMetadataFields.length > 0,
        metadataFields: availableMetadataFields,
        metadataMode: 'replace',
        confirmedChangeIds,
        repairOrder: orderUpdateCount > 0,
        confirmedOrderIds: [...selectedOrderIds].sort(),
        operationId: newOperationId('source-sync-apply'),
      })
      const parts = [`已更新 ${result.updated} 个章节名`]
      if (result.orderUpdated) parts.push(`修复 ${result.orderUpdated} 个章节序号`)
      if (result.metadataUpdated.length) parts.push(`更新 ${result.metadataUpdated.length} 项小说信息`)
      setNovelOptions(previous => previous.map(novel => novel.id === selectedNovel ? { ...novel,
        title: result.metadataUpdated.includes('title') ? sourcePreview.metadata.title : novel.title,
        author: result.metadataUpdated.includes('author') ? sourcePreview.metadata.author : novel.author,
      } : novel))
      // 嵌入小说管理时，等列表读取完成再报告成功并关闭，避免回到旧列表。
      if (mergeNovel) await onMergeApplied?.()
      if (continueReview) {
        // 应用后旧预览不可再次提交；即使重新匹配失败也保持旧预览禁用。
        setPreviewStale(true)
        setSourceMetadataFields([])
        setConfirmedManualIds(new Set()); setSelectedOrderIds(new Set()); setSelectedMappingIds(new Set())
        try {
          replaceSourcePreview(await scrapeApi.sourceSyncRefresh({ runId: sourcePreview.runId, revision: sourcePreview.revision || 0 }), false)
          toast(`${parts.join('，')}，可继续核对。`, 'success')
        } catch (err) { setSourceError(`更新已应用，重新匹配失败：${(err as Error).message}。请点击重新匹配后继续。`) }
        return
      }
      toast(parts.join('，'), 'success')
      setRenameModal(false)
      setSourcePreview(null)
      setConfirmedManualIds(new Set())
      if (mergeNovel) onMergeClose?.()
      else void loadChapters(selectedNovel)
    } catch (err) {
      toast((err as Error).message || '同步应用失败', 'error')
    } finally {
      mergeBusy.current = false
      setRenaming(false)
    }
  }

  // 小说管理入口仅挂载同一融合弹窗，不展示章节管理页面或加载全库索引。
  useEffect(() => {
    if (mergeNovel) void openRenameModal()
    // 打开时使用当前作品快照；更换作品由调用方的 key 重新挂载。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const renameDialog = (
    <Dialog
      open={renameModal}
      onOpenChange={(open) => { if (!open) closeRenameModal() }}
    >
      <AdminDialogContent variant="editor" className="chapter-merge-dialog chapter-merge-dialog--review" onInteractOutside={(event) => { if (mergeBusy.current) event.preventDefault() }} onEscapeKeyDown={(event) => { if (mergeBusy.current) event.preventDefault() }}>
        <DialogHeader>
          <DialogTitle className="editor-modal__title">融合章节名</DialogTitle>
          <DialogDescription>从原作者源站补全章节名，先核对变化，再应用更新。</DialogDescription>
        </DialogHeader>
        <AdminDialogBody className="chapter-merge-dialog__body">
          <div className="chapter-merge-dialog__context">
            <strong>{selectedNovelInfo?.title || '未选择小说'}</strong>
            <span>{selectedNovelInfo?.author || '未知作者'} · {selectedNovelInfo?.chapterCount || chapters.length} 章</span>
            <p>弱标题可自动补全，其他标题需确认。序号修复需另行勾选，章节正文保持不变。</p>
          </div>
          <details className="chapter-merge-dialog__source" open={sourceExpanded} onToggle={(event) => setSourceExpanded(event.currentTarget.open)}>
            <summary>原作者源站<span>{sourcePreview ? '已读取 · 更换来源' : '搜索作品或粘贴链接'}</span></summary>
            <p className="admin-dialog-hint">支持晋江与 source.example.invalid。选择搜索结果后会直接读取并生成预览。</p>
            <div className="chapter-merge-dialog__source-grid grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,0.72fr)_auto]">
              <Input aria-label="搜索书名" placeholder="书名" disabled={renaming || sourceSearching} onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) void searchSourceSites() }} value={sourceSearchTitle} onChange={(e) => setSourceSearchTitle(e.target.value)} />
              <Input aria-label="搜索作者" placeholder="作者（可选）" disabled={renaming || sourceSearching} onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) void searchSourceSites() }} value={sourceSearchAuthor} onChange={(e) => setSourceSearchAuthor(e.target.value)} />
              <Button variant="secondary" disabled={renaming || sourceSearching} onClick={() => void searchSourceSites()}>
                {sourceSearching ? '搜索中…' : '搜索两处源站'}
              </Button>
            </div>
            {sourceSearch && <TitleSourceSearchResults search={sourceSearch} disabled={renaming} onSelect={(url) => void previewSourceSync(url)} />}
            <div className="chapter-merge-dialog__url-field chapter-dialog-field">
              <Label htmlFor="chapter-source-url">已有作品链接</Label>
              <div className="chapter-merge-dialog__url-row flex gap-2">
                <Input
                  id="chapter-source-url"
                  disabled={renaming}
                  onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) void previewSourceSync() }}
                  value={sourceUrl}
                  placeholder="https://www.jjwxc.net/onebook.php?novelid=… 或 https://source.example.invalid"
                  onChange={(e) => {
                    ++mergeRequest.current
                    setSourceError('')
                    setSourceUrl(e.target.value)
                    setSourcePreview(null)
                    setConfirmedManualIds(new Set())
                  }}
                />
                <Button variant="secondary" disabled={renaming || !sourceUrl.trim()} onClick={() => void previewSourceSync()}>
                  {renaming ? '读取中…' : '读取源站'}
                </Button>
              </div>
            </div>
          </details>
          {sourceError && <p role="alert" className="chapter-merge-dialog__error">{sourceError}</p>}
          {renaming && !sourcePreview && <p role="status" className="admin-dialog-hint">正在读取源站并匹配本地章节，请稍候…</p>}
          {sourcePreview && <>
            <Button variant="secondary" disabled={renaming || !!pendingMappings || (!!pendingDeletion && !previewStale)} onClick={() => void refreshLocalPreview()}>按本地最新目录重新匹配</Button>
            {!!pendingMappings && <p className="admin-dialog-hint">请先保存或放弃暂存的映射调整，再应用更新或重新匹配。</p>}
            {!!pendingDeletion && <p className="admin-dialog-hint">请先确认删除或清空删除选择，再应用标题及序号更新。</p>}
            <ChapterMergePreview preview={sourcePreview} fields={sourceMetadataFields} onFieldsChange={setSourceMetadataFields} confirmedManualIds={confirmedManualIds} onConfirmedManualIdsChange={setConfirmedManualIds} onRemap={remapSource} onSelectedMappingsChange={selectMappings} selectedMappingIds={selectedMappingIds} onPendingMappingsChange={setPendingMappings} onInspect={setMergeInspection} onDelete={ids => void deleteMergeChapters(ids)} onPendingDeletionChange={setPendingDeletion} disabled={renaming || previewStale} />
          </>}
        </AdminDialogBody>
        <DialogFooter className="chapter-merge-dialog__footer">
          <span className="chapter-merge-dialog__footer-note">{sourcePreview ? `${updateCount} 个标题待更新 · ${orderUpdateCount} 个序号修复 · ${availableMetadataFields.length} 项信息同步${missingOrderDependencies.size ? ` · 尚缺 ${missingOrderDependencies.size} 项关联映射` : ''}` : '读取后可预览全部变化'}</span>
          <Button variant="secondary" disabled={renaming} onClick={closeRenameModal}>
            取消
          </Button>
          {sourcePreview && (
            <Button disabled={renaming || previewStale || !!pendingMappings || !!pendingDeletion || !!missingOrderDependencies.size || (!updateCount && !orderUpdateCount && !availableMetadataFields.length)} onClick={() => void applyRename()}>
              {renaming ? '更新中…' : orderUpdateCount ? '应用已选更新' : updateCount ? `更新 ${updateCount} 个标题` : '同步小说信息'}
            </Button>
          )}
          {sourcePreview && <Button className="chapter-merge-dialog__continue" variant="secondary" disabled={renaming || previewStale || !!pendingMappings || !!pendingDeletion || !!missingOrderDependencies.size || (!updateCount && !orderUpdateCount && !availableMetadataFields.length)} onClick={() => void applyRename(true)}>应用后继续核对</Button>}
        </DialogFooter>
      </AdminDialogContent>
    </Dialog>
  )
  const inspectedChapter = sourcePreview?.localChapters?.find(chapter => chapter.id === mergeInspection)
  const contentDialog = inspectedChapter && <ChapterMergeContentDialog key={inspectedChapter.id} chapter={inspectedChapter} onClose={() => setMergeInspection(null)} />
  if (mergeNovel) return <>{renameDialog}{contentDialog}</>

  const pageAllSelected = pageRows.length > 0 && pageRows.every((c) => selectedIds.has(c.id))
  const pageSomeSelected = pageRows.some((c) => selectedIds.has(c.id))

  return (
    <AdminPage
      className="admin-redesign-page admin-redesign-page--chapters"
      title="章节管理"
      description="按作品维护目录与正文，搜索和批量操作只作用于当前作品。"
      actions={
        <Button
          onClick={() => void openChapterModal(null)}
          disabled={!selectedNovel}
          className="rounded-full"
        >
          <span aria-hidden="true">＋</span>
          添加章节
        </Button>
      }
    >
      {/* 沉浸式小说上下文看板轨 (Novel Context Rail) */}
      {!selectedNovel ? (
        <div className="chapter-novel-hero-rail chapter-novel-hero-rail--empty">
          <div className="chapter-novel-hero-rail__icon">
            <BookOpen className="size-6" />
          </div>
          <div className="chapter-novel-hero-rail__info">
            <h3 className="chapter-novel-hero-rail__title">请选择需要维护的小说</h3>
            <p className="chapter-novel-hero-rail__author">选择小说后可查看目录、调整序号、批量重命名或预览章节正文。</p>
            <div className="mt-3 w-full max-w-[320px]">
              <CustomSelect
                className="chapter-novel-select"
                searchable
                searchPlaceholder="搜索书名 / 拼音…"
                placeholder="请选择小说"
                options={novelSelectOptions}
                value={selectedNovel}
                onChange={pickNovel}
                filter={novelFilter}
                onServerSearch={handleNovelServerSearch}
              />
            </div>
          </div>
        </div>
      ) : (
        <div className="chapter-novel-hero-rail">
          <div className="chapter-novel-hero-rail__left">
            <div className="chapter-novel-hero-rail__icon">
              <BookOpen className="size-5" />
            </div>
            <div className="chapter-novel-hero-rail__info">
              <div className="chapter-novel-hero-rail__title-row">
                <h3 className="chapter-novel-hero-rail__title">{selectedNovelInfo?.title || '未命名作品'}</h3>
                <span className="chapter-novel-hero-rail__author">
                  {selectedNovelInfo?.author ? `作者：${selectedNovelInfo.author}` : '未知作者'}
                </span>
              </div>
              <div className="chapter-novel-hero-rail__stats">
                <span className="chapter-novel-hero-rail__stat-pill">共 {chapters.length} 章</span>
                <span className="chapter-novel-hero-rail__stat-pill">
                  {chapters.reduce((sum, c) => sum + (c.wordCount || 0), 0).toLocaleString()} 字
                </span>
              </div>
            </div>
          </div>
          <div className="chapter-novel-hero-rail__right">
            <div className="w-[180px] sm:w-[220px]">
              <CustomSelect
                className="chapter-novel-select"
                searchable
                searchPlaceholder="切换小说…"
                placeholder="切换小说"
                options={novelSelectOptions}
                value={selectedNovel}
                onChange={pickNovel}
                filter={novelFilter}
                onServerSearch={handleNovelServerSearch}
              />
            </div>
            <Button
              variant="outline"
              size="sm"
              className="rounded-full gap-1.5"
              asChild
            >
              <a href={`/book/${encodeURIComponent(selectedNovel)}`} target="_blank" rel="noreferrer">
                <ExternalLink className="size-3.5" />
                读者视图
              </a>
            </Button>
          </div>
        </div>
      )}

      {selectedNovel && (
        <AdminToolbar layout="inline" className="chapter-toolbar" ariaLive="polite">
          <div className="chapter-toolbar__search">
            <AdminSearch
              id="chapter-search"
              label="搜索章节"
              type="text"
              placeholder="搜索章节标题…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <div className="chapter-toolbar__actions flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              className="chapter-sort-pill gap-1"
              onClick={() => setSortOrder((prev) => (prev === 'asc' ? 'desc' : 'asc'))}
              title={sortOrder === 'asc' ? '切换为倒序显示' : '切换为正序显示'}
            >
              <ArrowUpDown className="size-3.5" />
              <span>{sortOrder === 'asc' ? '正序 (1→N)' : '倒序 (N→1)'}</span>
            </Button>
            {selectedIds.size === 0 && (
              <Button variant="secondary" size="sm" className="rounded-full" onClick={() => void openRenameModal()}>
                融合章节名
              </Button>
            )}
            <Button variant="ghost" size="sm" className="rounded-full" onClick={() => setHistoryOpen(true)}>
              融合历史
            </Button>
          </div>
        </AdminToolbar>
      )}

      {selectedNovel && selectedIds.size > 0 && (
        <AdminSelectionBar count={selectedIds.size} label={`已选 ${selectedIds.size} 章`} onClear={() => setSelectedIds(new Set())}>
          <Button
            variant="secondary"
            size="sm"
            className="rounded-full"
            onClick={() =>
              setSelectedIds((prev) => {
                const pageIds = pageRows.map((c) => c.id)
                const next = new Set(prev)
                pageIds.forEach((id) => (next.has(id) ? next.delete(id) : next.add(id)))
                return next
              })
            }
          >
            反选本页
          </Button>
          <Button variant="destructive" size="sm" className="rounded-full" onClick={() => void batchDelete()}>
            批量删除 ({selectedIds.size})
          </Button>
        </AdminSelectionBar>
      )}

      <AdminDataPanel className="chapter-directory-panel" ariaLabel="章节目录数据" columns={CHAPTER_COLUMNS} density="comfortable">
        <Table>
          <TableCaption className="sr-only">章节目录列表，包含序号、章节标题、字数、创建时间和操作</TableCaption>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">
                <Checkbox
                  aria-label="选择当前页全部章节"
                  disabled={!selectedNovel || pageRows.length === 0}
                  checked={pageAllSelected ? true : pageSomeSelected ? 'indeterminate' : false}
                  onCheckedChange={toggleAll}
                />
              </TableHead>
              <TableHead scope="col">序号</TableHead>
              <TableHead scope="col">章节标题</TableHead>
              <TableHead scope="col">字数</TableHead>
              <TableHead scope="col">创建时间</TableHead>
              <TableHead scope="col">操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody key={pageSize}>
            {!selectedNovel ? (
              <TableRow>
                <TableCell colSpan={CHAPTER_COLUMNS.length} className="table-empty">
                  先选择一本小说以查看章节目录。
                </TableCell>
              </TableRow>
            ) : pageRows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={CHAPTER_COLUMNS.length} className="table-empty">
                  {search ? '没有匹配的章节，换一个标题或序号试试。' : '当前小说还没有章节，可以选择“添加章节”创建第一章。'}
                </TableCell>
              </TableRow>
            ) : (
              pageRows.map((c, index) => (
                <TableRow key={c.id} style={{ animationDelay: `${getAdminTableRowStaggerDelay(index, pageRows.length)}ms` }}>
                  <TableCell data-check="">
                    <Checkbox aria-label={`选择章节：第${c.order}章 ${c.title}`} checked={selectedIds.has(c.id)} onCheckedChange={() => toggleSelect(c.id)} />
                  </TableCell>
                  <TableCell data-label="序号">
                    <span className="chapter-order-pill">
                      {c.order != null ? String(c.order).padStart(2, '0') : '—'}
                    </span>
                  </TableCell>
                  <TableCell data-primary="" data-label="章节标题">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      {extractVolumeTag(c.title) && (
                        <span className="chapter-volume-tag">{extractVolumeTag(c.title)}</span>
                      )}
                      <AdminCellText strong>
                        <button
                          type="button"
                          className="text-left hover:text-primary transition-colors cursor-pointer"
                          onClick={() => setQuickReaderChapter(c as unknown as Chapter)}
                          title="点击速读章节内容"
                        >
                          {c.title || '—'}
                        </button>
                      </AdminCellText>
                    </div>
                  </TableCell>
                  <TableCell data-label="字数">
                    <span className="tabular-nums text-muted-foreground font-medium">
                      {c.wordCount ? `${c.wordCount.toLocaleString('zh-CN')} 字` : <span className="admin-empty-value">—</span>}
                    </span>
                  </TableCell>
                  <TableCell data-label="创建时间" className="text-sm text-muted-foreground">
                    {timeAgo(c.createdAt)}
                  </TableCell>
                  <TableCell data-actions="">
                    <AdminRowActions
                      label={`第${c.order}章`}
                      items={[
                        // 编辑是高频主操作，常驻；删除不可逆且低频，收进菜单。
                        { label: '删除章节', icon: Trash2, onSelect: () => void deleteChapter(c), danger: true },
                      ]}
                    >
                      <Button
                        variant="ghost"
                        size="icon"
                        className="admin-icon-button"
                        aria-label={`速读：第${c.order}章 ${c.title}`}
                        title="速读"
                        onClick={() => setQuickReaderChapter(c as unknown as Chapter)}
                      >
                        <Eye className="size-4" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="admin-icon-button"
                        aria-label={`编辑：第${c.order}章 ${c.title}`}
                        title="编辑"
                        onClick={() => void openChapterModal(c)}
                      >
                        <Pencil className="size-4" />
                      </Button>
                    </AdminRowActions>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </AdminDataPanel>

      {selectedNovel && pageRows.length > 0 && (
        <Pagination
          variant="detached"
          className="chapters-pagination"
          page={currentPage}
          totalPages={totalPages}
          onPage={setPage}
          summary={
            <>
              共 {filtered.length} 章，显示 {filtered.length === 0 ? 0 : (currentPage - 1) * pageSize + 1}-{Math.min(currentPage * pageSize, filtered.length)}
            </>
          }
          pageSize={{
            value: pageSize,
            // 本地切片分页：改页大小后回第 1 页，避免落在越界区间。
            onChange: (size) => {
              setPageSize(size)
              setPage(1)
            },
            options: ADMIN_PAGE_SIZE_OPTIONS,
          }}
        />
      )}

      <Dialog
        open={modal.open}
        onOpenChange={(open) => {
          if (!open) closeChapterModal()
        }}
      >
        <AdminDialogContent variant="editor" className="chapter-editor-dialog sm:max-w-[620px]">
          <DialogHeader>
            <DialogTitle>{modal.chapter ? '编辑章节' : '添加章节'}</DialogTitle>
            <DialogDescription>
              {modal.chapter ? '修改章节标题或正文，保存后会保留原有顺序与阅读进度。' : '填写新章节内容，保存后会追加到当前小说。'}
            </DialogDescription>
          </DialogHeader>
          <AdminDialogBody className="chapter-editor-dialog__body flex flex-col gap-3 overflow-y-auto max-h-[70vh]">
            <div className="chapter-dialog-context">
              <span>当前小说</span>
              <strong>{selectedNovelInfo?.title || '未选择小说'}</strong>
            </div>
            <div className="chapter-editor-dialog__fields">
              <div className="chapter-dialog-field">
                <Label>序号</Label>
                <Input type="number" min={1} value={draft.order} onChange={(e) => setDraft({ ...draft, order: Number.parseInt(e.target.value, 10) || 1 })} />
              </div>
              <div className="chapter-dialog-field">
                <Label>章节标题</Label>
                <Input value={draft.title} placeholder="章节标题" onChange={(e) => setDraft({ ...draft, title: e.target.value })} />
              </div>
            </div>
            <section className="chapter-dialog-section">
              <div className="chapter-dialog-section__heading">
                <Label>正文</Label>
                <span>支持直接粘贴排版后的内容</span>
              </div>
              {chapterLoadError ? (
                <div role="alert">
                  <p>{chapterLoadError}</p>
                  <Button variant="secondary" onClick={() => void openChapterModal(modal.chapter)}>重新加载正文</Button>
                </div>
              ) : modal.loading ? (
                <div className="loading-center">
                  <div className="spinner"></div>
                </div>
              ) : (
                <Textarea
                  rows={14}
                  className="chapter-editor-dialog__textarea min-h-[300px]"
                  value={draft.content}
                  placeholder="章节正文…"
                  onChange={(e) => setDraft({ ...draft, content: e.target.value })}
                />
              )}
            </section>
            {!modal.loading && !chapterLoadError && <section className="chapter-dialog-section">
              <div className="chapter-dialog-section__heading"><Label>章节插图</Label>
                {modal.chapter && <Button type="button" variant="secondary" onClick={() => setShowIllustrations(value => !value)}>{showIllustrations ? '收起预览' : '预览与管理插图'}</Button>}
              </div>
              {!modal.chapter && <span className="admin-dialog-hint">创建章节并保存正文后，即可添加共享插图。</span>}
              {modal.chapter && showIllustrations && <IllustrationAdminPreview chapterId={modal.chapter.id} content={draft.content} bodyRef={illustrationBodyRef} />}
            </section>}
          </AdminDialogBody>
          <DialogFooter>
            <Button variant="secondary" onClick={closeChapterModal} disabled={chapterSaving}>
              取消
            </Button>
            <Button disabled={modal.loading || !!chapterLoadError || chapterSaving} onClick={() => void saveChapter()}>
              {chapterSaving ? '保存中…' : '保存'}
            </Button>
          </DialogFooter>
        </AdminDialogContent>
      </Dialog>

      {renameDialog}
      {contentDialog}
      {historyOpen && <SourceSyncHistoryDialog key={selectedNovel} open novelId={selectedNovel} onOpenChange={setHistoryOpen} onCompleted={refreshAfterRollback} />}

      <ChapterQuickReaderDialog
        open={Boolean(quickReaderChapter)}
        onClose={() => setQuickReaderChapter(null)}
        chapter={quickReaderChapter}
        novelTitle={selectedNovelInfo?.title}
        chapters={chapters as unknown as Chapter[]}
        onEdit={(ch) => {
          setQuickReaderChapter(null)
          void openChapterModal(ch as unknown as ChapterMeta)
        }}
      />
    </AdminPage>
  )
}

function IllustrationAdminPreview({ chapterId, content, bodyRef }: { chapterId: string; content: string; bodyRef: React.RefObject<HTMLDivElement | null> }) {
  const html = useMemo(() => ({ __html: formatContent(content) }), [content])
  const [managing, setManaging] = useState(true)
  return <>
    {!managing && <Button type="button" variant="secondary" onClick={() => setManaging(true)}>管理插图</Button>}
    <ChapterIllustrations key={chapterId} chapterId={chapterId} content={content} bodyRef={bodyRef} canManage managing={managing} onExit={() => setManaging(false)} />
    <div ref={bodyRef} className="chapter-illustration-preview" dangerouslySetInnerHTML={html} />
    <span className="admin-dialog-hint">插图单独保存，保存后所有读者可见。</span>
  </>
}
