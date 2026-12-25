import type { FollowupPath, FollowupPathChapter } from '@shared/novel-followup'
import { useEffect, useRef, useState } from 'react'
import { SearchField } from '@/components/shared/SearchField'
import { authFetch } from '@/lib/api'
import { BookOpen, Files, Globe2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { MotionDetails } from '@/components/ui/motion'
import styles from './NovelFollowupDialog.module.css'

const backupStatuses: Record<FollowupPath['backup']['status'], string> = {
  waiting: '等待网页完成',
  checking: '检查目录与正文',
  skipped: '本次未检查',
  'no-file': '未找到匹配文件',
  unchanged: '没有可补的新章',
  review: '待确认',
  added: '已补章',
  'manual-download': '下载需人工接续',
  failed: '检查失败',
  'rolled-back': '本批次已撤回',
}

function ChapterList({ chapters, count }: { chapters: FollowupPathChapter[]; count: number }) {
  if (!chapters.length) return null
  return <MotionDetails className={styles.pathChapters}>
    <summary>查看{count}章</summary>
    <ul>{chapters.map((chapter, index) => <li key={`${chapter.order}-${index}`}>
      <span>{chapter.order}</span><span>{chapter.title}</span>
    </li>)}</ul>
    {count > chapters.length && <p>这里显示前 {chapters.length} 章，完整记录见抓取任务或导入历史。</p>}
  </MotionDetails>
}

function PathRun({ path, onTask, onPreview, onFiles }: {
  path: FollowupPath; onTask: (id: string) => void; onPreview: (id: string) => void; onFiles: () => void
}) {
  const { primary, backup } = path
  const primaryStatus = primary.status === 'completed' ? (primary.addedCount ? `已入库 ${primary.addedCount} 章` : '检查完成 · 无新增')
    : primary.status === 'partial' ? `部分完成 · 已入库 ${primary.addedCount} 章`
      : primary.status === 'failed' ? '检查失败' : primary.status === 'cancelled' ? '已取消' : '正在检查'
  const total = primary.addedCount + backup.addedCount
  const active = backup.status === 'waiting' || backup.status === 'checking'
  const pending = backup.status === 'review' || backup.status === 'manual-download'
  const primaryEnded = ['completed', 'partial', 'failed', 'cancelled'].includes(primary.status)
  const backupStatus = backup.addedCount ? `已补 ${backup.addedCount} 章` : backup.status === 'waiting' && primaryEnded
    ? '等待检查目录' : backupStatuses[backup.status]
  const time = new Date(path.startedAt)
  return <article className={styles.pathRun}>
    <time dateTime={time.toISOString()}>{time.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })}</time>
    <ol className={styles.pathSteps} aria-label="本次更新步骤">
      <li>
        <span className={styles.pathNode}><Globe2 aria-hidden="true" /></span>
        <div className={styles.pathStepBody}>
          <h4>网页主来源</h4>
          <p>{primary.label}</p>
          <strong aria-live="polite">{primaryStatus}</strong>
          {(primary.status === 'failed' || primary.status === 'partial') && primary.message && <p>{primary.message}</p>}
          <ChapterList chapters={primary.chapters} count={primary.addedCount} />
          {path.taskAvailable && <Button variant="ghost" size="sm" onClick={() => onTask(path.jobId)}>查看网页任务</Button>}
        </div>
      </li>
      <li>
        <span className={styles.pathNode}><Files aria-hidden="true" /></span>
        <div className={styles.pathStepBody}>
          <h4>蓝奏备用源</h4>
          <p>{backup.label}</p>
          <strong aria-live="polite">{backupStatus}</strong>
          {backup.fileName && <p>{backup.fileName}</p>}
          {backup.message && <p>{backup.message}</p>}
          <ChapterList chapters={backup.chapters} count={backup.addedCount} />
          {backup.previewId && <Button variant="secondary" size="sm" onClick={() => onPreview(backup.previewId!)}>核对导入预览</Button>}
          {pending && !backup.previewId && <Button variant="ghost" size="sm" onClick={onFiles}>前往附加文件</Button>}
        </div>
      </li>
      <li data-active={total > 0}>
        <span className={styles.pathNode}><BookOpen aria-hidden="true" /></span>
        <div className={styles.pathStepBody}>
          <h4>书库</h4>
          <strong aria-live="polite">{active ? '更新进行中' : total ? `本次入库 ${total} 章` : '本次未入库'}</strong>
          {pending && <p>还有章节或文件需要人工核对。</p>}
          {backup.status === 'rolled-back' && <p>撤回详情可在导入历史查看。</p>}
        </div>
      </li>
    </ol>
  </article>
}

interface OriginPage {
  items: Array<{ id: string; order: number; title: string; origin: string; savedAt: number | null }>
  hasMore: boolean
}

function ChapterOrigins({ novelId, revision }: { novelId: string; revision: string }) {
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(0)
  const heading = useRef<HTMLHeadingElement>(null)
  function changePage(next: number) {
    setPage(next)
    heading.current?.focus({ preventScroll: true })
    heading.current?.scrollIntoView?.({ block: 'nearest' })
  }
  const [refresh, setRefresh] = useState(0)
  const [data, setData] = useState<OriginPage>()
  const [failed, setFailed] = useState(false)
  const [loading, setLoading] = useState(true)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const params = new URLSearchParams({ action: 'chapter-origins', novelId, page: String(page), q: query.trim() })
    setLoading(true)
    setFailed(false)
    const timer = setTimeout(async () => {
      try {
        const response = await authFetch('/scrape?' + params, { signal })
        if (!response.ok) throw new Error()
        const result: OriginPage = await response.json()
        if (!signal.aborted) setData(result)
      } catch {
        if (!signal.aborted) { setFailed(true); setData(undefined) }
      } finally {
        if (!signal.aborted) setLoading(false)
      }
    }, query ? 250 : 0)
    return () => { clearTimeout(timer); controller.abort() }
  }, [novelId, query, page, refresh, revision])

  return <section className={styles.section} aria-label="当前章节来源" aria-busy={loading}>
    <div className={styles.sectionHead}>
      <h3 ref={heading} tabIndex={-1}>当前章节来源</h3>
      <Button variant="ghost" size="sm" disabled={loading} onClick={() => setRefresh(x => x + 1)}>刷新来源</Button>
    </div>
    <p className="dialog-frame-hint">按目录倒序显示最后写入当前正文的渠道。仅改标题或顺序不改变来源。</p>
    <SearchField label="查找章节来源" placeholder="章号或章名" value={query} maxLength={100}
      onChange={event => { setQuery(event.target.value); setPage(0) }} />
    {loading && <span role="status">正在读取章节来源…</span>}
    {failed && <p role="alert">读取失败，请刷新来源重试。</p>}
    {data && <ul className={styles.origins} key={query + ':' + page}>
      {data.items.map((item, i) => <li key={item.id} style={{ animationDelay: Math.min(i, 6) * 18 + 'ms' }}>
        <span>{item.order}</span>
        <div>{item.title}<small>{item.savedAt != null && new Date(item.savedAt).toLocaleString()}</small></div>
        <strong>{item.origin}</strong>
      </li>)}
    </ul>}
    {!loading && data && !data.items.length && <p>没有找到章节。</p>}
    {(page > 0 || data?.hasMore) && <div className={styles.sectionHead}>
      <Button variant="ghost" disabled={loading || !page} onClick={() => changePage(page - 1)}>上一页</Button>
      <span>第 {page + 1} 页</span>
      <Button variant="ghost" disabled={loading || !data?.hasMore} onClick={() => changePage(page + 1)}>下一页</Button>
    </div>}
  </section>
}

export default function NovelFollowupPath({ novelId, paths, backupLabel, onFiles, onTask, onPreview }: {
  novelId?: string
  paths: FollowupPath[]
  backupLabel?: string
  onFiles: () => void
  onTask: (id: string) => void
  onPreview: (id: string) => void
}) {
  const [latest, ...older] = paths
  return <section className={styles.section} aria-labelledby="novel-followup-path-title">
    {novelId && <ChapterOrigins key={novelId} novelId={novelId}
      revision={[latest?.jobId, latest?.primary.addedCount, latest?.backup.status, latest?.backup.addedCount].join(':')} />}
    <div className={styles.sectionHead}>
      <h3 id="novel-followup-path-title">更新记录</h3>
      <Button variant="outline" size="sm" onClick={onFiles}>{backupLabel ? '管理备用源' : '设置备用源'}</Button>
    </div>
    {!latest && <p className="dialog-frame-hint">{backupLabel
      ? `下一次检查会先跑网页追更，再用「${backupLabel}」核对并补齐连续的新章。`
      : '在「附加文件」里选一个蓝奏绑定，保存为「备用源补章」。下一次检查会在这里显示实际更新路径。'}</p>}
    {latest && <PathRun path={latest} onTask={onTask} onPreview={onPreview} onFiles={onFiles} />}
    {older.length > 0 && <MotionDetails className={styles.pathHistory}>
      <summary>更早的更新 · {older.length} 次</summary>
      {older.map(path => <PathRun key={path.jobId} path={path} onTask={onTask} onPreview={onPreview} onFiles={onFiles} />)}
    </MotionDetails>}
  </section>
}
