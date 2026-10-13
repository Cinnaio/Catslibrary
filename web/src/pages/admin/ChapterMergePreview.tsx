import { useMemo, useState } from 'react'
import type { SourceSyncChange, SourceSyncManualMapping, SourceSyncPreview } from '@/lib/api'
import ChapterMappingReview from './ChapterMappingReview'
import { MATCH_REASON_LABELS } from './source-sync-labels'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { ArrowRight, ChevronDown } from 'lucide-react'

interface Props {
  preview: SourceSyncPreview
  fields: string[]
  onFieldsChange: (fields: string[]) => void
  confirmedManualIds: Set<string>
  onConfirmedManualIdsChange: (ids: Set<string>) => void
  disabled: boolean
  onSelectedMappingsChange: (ids: Set<string>) => void
  onRemap: (mappings: SourceSyncManualMapping[]) => void | Promise<boolean>
  selectedMappingIds?: Set<string>
  onPendingMappingsChange?: (count: number) => void
  onInspect?: (id: string) => void
  onDelete?: (ids: string[]) => void
  onPendingDeletionChange?: (count: number) => void
}

const PAGE_SIZE = 20

// 章节名尾部/中段的分级标记（H/微H/高h）与源站推广水印：后端 normalizedTitle 已剥离，
// 前端据此解释「为什么这条无需人工确认」，不再新增后端字段依赖。
const H_MARKER = /[（(]\s*(?:微|高|小|重|轻|肉|无|超)?\s*[hH]\s*[)）]/g
const PROMO_SUFFIX = /[「"'“”]?(?:po\s*1[0-9０-９]{0,2}\s*[.．。]?\s*(?:home|homes|com|net|tw|cc|xyz|top|vip|me|info|site|org)|[a-z]{2,10}\s*[.．。]\s*(?:com|net|tw|cc|xyz|top|vip|me|info|site|org))\s*(?:[」"'“”]|[0-9０-９]*)?\s*$/i
// 导入器留下的裸序号前缀（「84.」「12、」「7：」）。
const IMPORT_ORDER_PREFIX = /^\s*\d{1,4}(?:\.\d+)?\s*[.、:：]\s*/

/**
 * 推导「这条标题修正为何可自动完成」，只依据 oldTitle/newTitle/matchReason。
 *
 * 与后端 isNoiseOnlyDiff 同口径：exact-title + 高置信度 ⇒ 差异全部来自被剥离的
 * 噪声成分。此处只做呈现用归类，不参与任何写入判定——不可提交的项自然不会走到这里。
 */
function autoUpdateReason(change: SourceSyncChange): string {
  if (!change.eligible) return ''
  const oldTitle = change.oldTitle.normalize('NFKC')
  const newTitle = change.newTitle.normalize('NFKC')
  const strip = (text: string) => {
    let value = text
    for (let round = 0; round < 4; round++) {
      const next = value.replace(PROMO_SUFFIX, '').replace(H_MARKER, '').trim()
      if (next === value) break
      value = next
    }
    return value.replace(/[\s\p{P}]/gu, '')
  }
  const parts: string[] = []
  if (IMPORT_ORDER_PREFIX.test(oldTitle) && !IMPORT_ORDER_PREFIX.test(newTitle)) parts.push('剥离导入编号')
  if (H_MARKER.test(oldTitle) !== H_MARKER.test(newTitle)) {
    H_MARKER.lastIndex = 0
    parts.push(H_MARKER.test(oldTitle) ? '剥离分级标记' : '补齐分级标记')
  }
  H_MARKER.lastIndex = 0
  if (PROMO_SUFFIX.test(oldTitle) && !PROMO_SUFFIX.test(newTitle)) parts.push('剥离推广水印')
  if (!parts.length && strip(oldTitle) === strip(newTitle)) parts.push('仅标点与空白差异')
  if (!parts.length) return ''
  return `${parts.join('、')}；归一化后标题一致，属确定修正`
}

export default function ChapterMergePreview({ preview, fields, onFieldsChange, confirmedManualIds, onConfirmedManualIdsChange, disabled, onRemap, onSelectedMappingsChange, selectedMappingIds, onPendingMappingsChange, onInspect, onDelete, onPendingDeletionChange }: Props) {
  const [filter, setFilter] = useState('all')
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(1)
  const eligible = preview.changes.filter((change) => change.eligible).length
  const manual = preview.changes.length - eligible
  const filtered = useMemo(() => preview.changes.filter((change) => {
    if (filter === 'eligible' && !change.eligible) return false
    if (filter === 'manual' && change.eligible) return false
    const text = query.trim().toLowerCase()
    return !text || `${change.localOrder} ${change.oldTitle} ${change.newTitle}`.toLowerCase().includes(text)
  }), [preview, filter, query])
  const confirmedCount = preview.changes.filter((change) => !change.eligible && confirmedManualIds.has(change.localChapterId)).length
  const filteredManual = filtered.filter((change) => !change.eligible)
  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))
  const currentPage = Math.min(page, pages)
  const pageChanges = filtered.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE)
  const pageManual = pageChanges.filter((change) => !change.eligible)
  const unconfirmedPage = pageManual.filter((change) => !confirmedManualIds.has(change.localChapterId))
  const unconfirmedFiltered = filteredManual.filter((change) => !confirmedManualIds.has(change.localChapterId))
  function confirmChanges(ids: string[]) {
    onConfirmedManualIdsChange(new Set([...confirmedManualIds, ...ids]))
  }
  const metadata: Array<[string, string, string]> = [
    ['title', '书名', preview.metadata.title],
    ['author', '作者', preview.metadata.author],
    ['description', '简介', preview.metadata.description],
    ['coverUrl', '封面链接', preview.metadata.coverUrl],
    ['categories', '分类', preview.metadata.categories.join('、')],
    ['status', '状态', preview.metadata.status === 'completed' ? '已完结' : preview.metadata.status === 'ongoing' ? '连载中' : preview.metadata.status],
  ]
  const selected = metadata.filter(([field, , value]) => value && fields.includes(field)).length

  return <section className="chapter-merge-dialog__preview" aria-label="源站匹配预览">
    <div className="chapter-merge-dialog__preview-summary" role="status">
      <h3>可更新 <strong>{eligible + confirmedCount}</strong> 个章节名</h3>
      <p>{preview.site === 'jjwxc' ? '晋江' : preview.site === 'legacySource' ? 'source.example.invalid' : preview.site} · 源站 {preview.sourceChapterCount} 章 / 本地 {preview.localChapterCount} 节 · 已匹配 {preview.matchedSourceCount} 章</p>
      {manual > 0 && <p className="chapter-merge-dialog__warning">{eligible} 个可自动更新；{manual} 个需人工核对，已确认 {confirmedCount} 个。未确认的标题保持原样。</p>}
      {(preview.unmatchedSource.length > 0 || preview.unmatchedLocal.length > 0) && <details className="chapter-merge-dialog__unmatched">
        <summary><ChevronDown size={16} aria-hidden="true" /><span className="chapter-merge-dialog__unmatched-title">未匹配章节</span><span>源站 {preview.unmatchedSource.length} 章 · 本地 {preview.unmatchedLocal.length} 节</span></summary>
        <div className="chapter-merge-dialog__unmatched-content">
          <p className="admin-dialog-hint">以下章节保持原样，不参与本次更新。</p>
          {preview.unmatchedSource.length > 0 && <UnmatchedChapterList label="源站章节" chapters={preview.unmatchedSource.map((chapter) => ({ ...chapter, id: chapter.key }))} />}
          {preview.unmatchedLocal.length > 0 && <UnmatchedChapterList label="本地章节" chapters={preview.unmatchedLocal} />}
        </div>
      </details>}
      {preview.warnings.map((warning) => <p className="chapter-merge-dialog__warning" key={warning}>{warning}</p>)}
    </div>

    <ChapterMappingReview preview={preview} disabled={disabled} onRemap={onRemap} onSelectedMappingsChange={onSelectedMappingsChange} selectedMappingIds={selectedMappingIds} onPendingMappingsChange={onPendingMappingsChange} onInspect={onInspect} onDelete={onDelete} onPendingDeletionChange={onPendingDeletionChange} />

    <div className="chapter-merge-dialog__preview-section">
      <div className="chapter-merge-dialog__review-toolbar">
        <div className="chapter-merge-dialog__filters" role="group" aria-label="标题变化筛选">
          {([['all', `全部 ${preview.changes.length}`], ['eligible', `自动更新 ${eligible}`], ['manual', `人工核对 ${manual}`]] as const).map(([value, label]) =>
            <Button key={value} variant="ghost" aria-pressed={filter === value} onClick={() => { setFilter(value); setPage(1) }}>{label}</Button>,
          )}
        </div>
        <Input type="search" aria-label="搜索标题变化" placeholder="搜索标题或序号" value={query} onChange={(event) => { setQuery(event.target.value); setPage(1) }} />
      </div>
      {(filteredManual.length > 0 || confirmedCount > 0) && <div className="chapter-merge-dialog__confirmation-bar">
        <p role="status">已人工确认 {confirmedCount} / {manual} 个标题</p>
        <div>
          <Button variant="secondary" disabled={disabled || !unconfirmedPage.length} onClick={() => confirmChanges(unconfirmedPage.map((change) => change.localChapterId))}>确认本页 {unconfirmedPage.length} 项</Button>
          <Button variant="ghost" disabled={disabled || !unconfirmedFiltered.length} onClick={() => confirmChanges(unconfirmedFiltered.map((change) => change.localChapterId))}>确认全部筛选结果 {unconfirmedFiltered.length} 项</Button>
          <Button variant="ghost" disabled={disabled || !confirmedCount} onClick={() => onConfirmedManualIdsChange(new Set())}>清空人工确认</Button>
        </div>
      </div>}
      <div className="chapter-merge-dialog__comparison-head" aria-hidden="true"><span>序号</span><span>原章节名</span><span /><span>更新后</span></div>
      <ol className="chapter-merge-dialog__changes" aria-label="章节名变化">
        {pageChanges.map((change) => <li key={change.localChapterId}>
          <span className="chapter-merge-dialog__order">{change.localOrder}</span>
          <span className="chapter-merge-dialog__old"><span className="sr-only">原章节名：</span>{change.oldTitle}</span>
          <ArrowRight size={14} aria-hidden="true" />
          <span className="chapter-merge-dialog__new"><span className="sr-only">更新后：</span>{change.newTitle}
            {change.matchReason && <small>{MATCH_REASON_LABELS[change.matchReason]} · 置信度{{ high: '高', medium: '中', low: '低' }[change.confidence]}。{change.matchEvidence}</small>}
            {autoUpdateReason(change) && <small className="chapter-merge-dialog__auto-reason">自动更新：{autoUpdateReason(change)}</small>}
            {change.partCount > 1 && <small>拆分 {change.partIndex}/{change.partCount}</small>}
            {!change.eligible && <label className="chapter-merge-dialog__manual-choice">
              <Checkbox aria-label={`确认更新第 ${change.localOrder} 章`} checked={confirmedManualIds.has(change.localChapterId)} disabled={disabled} onCheckedChange={(checked) => {
                const next = new Set(confirmedManualIds)
                if (checked) next.add(change.localChapterId)
                else next.delete(change.localChapterId)
                onConfirmedManualIdsChange(next)
              }} />
              <span>{confirmedManualIds.has(change.localChapterId) ? '已确认，将更新' : '确认更新此标题'}</span>
            </label>}
          </span>
        </li>)}
      </ol>
      {filtered.length === 0 && <p className="chapter-merge-dialog__empty">{preview.changes.length ? '没有符合当前条件的标题，试试其他筛选或关键词。' : '没有需要补全的章节名。仍可按需同步小说信息。'}</p>}
      {filtered.length > 0 && <nav className="chapter-merge-dialog__pagination" aria-label="标题预览分页">
        <span>{(currentPage - 1) * PAGE_SIZE + 1}–{Math.min(currentPage * PAGE_SIZE, filtered.length)} / {filtered.length}</span>
        <Button variant="ghost" disabled={currentPage === 1} onClick={() => setPage(currentPage - 1)}>上一页</Button>
        <span>{currentPage} / {pages}</span>
        <Button variant="ghost" disabled={currentPage === pages} onClick={() => setPage(currentPage + 1)}>下一页</Button>
      </nav>}
    </div>

    <details className="chapter-merge-dialog__metadata chapter-merge-dialog__preview-section">
      <summary>同步小说信息<span>{selected} 项已选 · 按勾选字段更新</span></summary>
      <p className="admin-dialog-hint">勾选即用源站值更新该字段，已有内容也会替换；未勾选字段保持原样。</p>
      <div className="chapter-merge-dialog__metadata-actions">
        <Button variant="ghost" disabled={disabled} onClick={() => onFieldsChange(metadata.filter(([, , value]) => value).map(([field]) => field))}>全选可用字段</Button>
        <Button variant="ghost" disabled={disabled || !selected} onClick={() => onFieldsChange([])}>清空选择</Button>
      </div>
      <div className="chapter-merge-dialog__metadata-fields">
        {metadata.map(([field, label, value]) => <div className="chapter-merge-dialog__metadata-field" key={field}>
          <Label htmlFor={`merge-metadata-${field}`}><Checkbox id={`merge-metadata-${field}`} checked={Boolean(value) && fields.includes(field)} disabled={disabled || !value} onCheckedChange={(checked) => onFieldsChange(checked ? [...new Set([...fields, field])] : fields.filter((item) => item !== field))} />{label}</Label>
          <div>{field === 'description' && value ? <details><summary>{value.slice(0, 72)}{value.length > 72 ? '… 展开全文' : ''}</summary><p>{value}</p></details> : <span>{value || '源站未提供'}</span>}</div>
        </div>)}
      </div>
    </details>
    {preview.mappings.some((mapping) => mapping.relation === 'split') && <details className="chapter-merge-dialog__preview-section">
      <summary>查看拆分章节映射</summary>
      {preview.mappings.filter((mapping) => mapping.relation === 'split').map((mapping) => <p key={mapping.sourceChapterKey}>源站第 {mapping.sourceOrder} 章「{mapping.sourceTitle}」 → 本地 {mapping.localChapterIds.length} 节</p>)}
    </details>}
  </section>
}

function UnmatchedChapterList({ label, chapters }: { label: string; chapters: Array<{ id: string; order: number; title: string }> }) {
  const [page, setPage] = useState(1)
  const pageSize = 10
  const pages = Math.max(1, Math.ceil(chapters.length / pageSize))
  const currentPage = Math.min(page, pages)
  return <section className="chapter-merge-dialog__unmatched-group" aria-label={label}>
    <h4>{label}<span>{chapters.length} {label === '源站章节' ? '章' : '节'}</span></h4>
    <div className="chapter-merge-dialog__unmatched-columns" aria-hidden="true"><span>目录序号</span><span>章节标题</span></div>
    <ol aria-label={`${label}未匹配列表`}>
      {chapters.slice((currentPage - 1) * pageSize, currentPage * pageSize).map((chapter) => <li key={chapter.id}>
        <span className="chapter-merge-dialog__order"><span className="sr-only">目录序号 </span>{chapter.order}</span>
        <span>{chapter.title || '未命名章节'}</span>
      </li>)}
    </ol>
    {pages > 1 && <nav className="chapter-merge-dialog__pagination" aria-label={`${label}未匹配分页`}>
      <span>{(currentPage - 1) * pageSize + 1}–{Math.min(currentPage * pageSize, chapters.length)} / {chapters.length}</span>
      <Button variant="ghost" aria-label={`${label}上一页`} disabled={currentPage === 1} onClick={() => setPage(currentPage - 1)}>上一页</Button>
      <span>{currentPage} / {pages}</span>
      <Button variant="ghost" aria-label={`${label}下一页`} disabled={currentPage === pages} onClick={() => setPage(currentPage + 1)}>下一页</Button>
    </nav>}
  </section>
}
