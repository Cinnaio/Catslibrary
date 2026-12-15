import { useEffect, useRef, useState } from 'react'
import {
  libraryFacets,
  type LibraryFacet,
  type LibraryHit,
  type LibraryIndexAction,
  type LibraryIndexStatus,
  type LibraryResults,
} from '@shared/library-search'
import { request } from '@/lib/api'
import { getAdminTableRowStaggerDelay } from '@/lib/admin-table-motion'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Dialog, DialogTrigger } from '@/components/ui/dialog'
import { ReadingDialog } from '@/components/shared/ReadingDialog'
import { MotionDetails } from '@/components/ui/motion'
import styles from './library-search.module.css'

const root = '/ai/agent/library'
const examples = ['表面高冷，实际很黏人，又不肯承认', '彼此喜欢却没说出口，意外暴露感情', '温馨日常中隐约有些悲伤']
type Props = { disabled: boolean; selected: string[]; choose: (hit: LibraryHit) => void }
export default function LibrarySearch({ disabled, selected, choose }: Props) {
  const [open, setOpen] = useState(false)
  const [status, setStatus] = useState<LibraryIndexStatus>()
  const [facet, setFacet] = useState<LibraryFacet>('all')
  const [query, setQuery] = useState('')
  const [page, setPage] = useState<{ query: string; facet: LibraryFacet; results: LibraryResults }>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [confirmation, confirm] = useState<'clear' | 'rebuild'>()
  const epoch = useRef(0)
  useEffect(
    () => () => {
      epoch.current++
    },
    [],
  )
  async function run<T>(load: () => Promise<T>, success: (data: T) => void) {
    const id = ++epoch.current
    setBusy(true)
    setError('')
    try {
      const data = await load()
      if (id === epoch.current) success(data)
    } catch (e) {
      if (id === epoch.current) setError(e instanceof Error ? e.message : '请求失败，请重试')
    } finally {
      if (id === epoch.current) setBusy(false)
    }
  }
  function update(action?: LibraryIndexAction, batchSize?: number, budgetMiB?: number) {
    const destructive = action === 'clear' || action === 'rebuild'
    if (destructive && confirmation !== action) {
      confirm(action)
      return
    }
    confirm(undefined)
    void run(
      () =>
        request<LibraryIndexStatus>(
          action ? 'POST' : 'GET',
          root + '/index',
          action ? { action, batchSize, budgetMiB, ...(destructive ? { confirm: true } : {}) } : null,
          true,
        ),
      (data) => {
        setStatus(data)
        if (!data.enabled || destructive) setPage(undefined)
      },
    )
  }
  function search() {
    if (busy || !query.trim()) return
    setPage(undefined)
    const input = { query: query.trim(), facet }
    void run(
      () => request<LibraryResults>('POST', root + '/search', input, true),
      (results) => setPage({ ...input, results }),
    )
  }
  const stale = page && (query.trim() !== page.query || facet !== page.facet)
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          epoch.current++
          setBusy(false)
          confirm(undefined)
          setPage(undefined)
          setStatus(undefined)
        }
        setOpen(next)
        if (next) {
          setStatus(undefined)
          update()
        }
      }}
    >
      <DialogTrigger asChild>
        <Button variant="ghost" type="button" disabled={disabled}>
          全库检索
        </Button>
      </DialogTrigger>
      <ReadingDialog title="全库检索" description="从已入库的章节找相似片段。检索在服务器本地完成，加入引用后需另行发送。">
        <section className={styles.panel} aria-busy={busy}>
          {error && (
            <div role="alert">
              {error}{' '}
              <Button type="button" variant="ghost" disabled={busy} onClick={() => update()}>
                刷新状态
              </Button>
            </div>
          )}
          {status && (
            <>
              <div className={styles.line}>
                <span>
                  {!status.enabled ? '尚未启用' : status.paused ? '已暂停' : status.scanning || status.queued ? '正在更新' : '已就绪'} · 已索引 {status.indexed}{' '}
                  / {status.total} 章
                </span>
                <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => update()}>
                  刷新进度
                </Button>
              </div>
              <MotionDetails open={!status.enabled || !!status.failure} className={styles.manage}>
                <summary>索引与资源</summary>
                <p>
                  共 {status.passages.toLocaleString()} 个片段 · 待更新 {status.queued} 章 · 占用 {(status.bytes / 1048576).toFixed(2)} MiB / {status.budgetMiB}{' '}
                  MiB
                </p>
                <p>
                  每 3 秒最多处理 {status.batchSize} 章。超过 128 KiB 的章节暂不处理，已跳过 {status.skipped}{' '}
                  章。开始每批前检查空间预算，达到后暂停。请为单批增量、队列与数据库日志预留空间。建索引不调用模型。
                </p>
                {status.failure && <p role="alert">{status.failure}</p>}
                {status.canManage ? (
                  <fieldset disabled={busy} className={styles.line}>
                    {!status.enabled ? (
                      <Button type="button" onClick={() => update('start')}>
                        开启本地索引
                      </Button>
                    ) : (
                      <>
                        <Button type="button" variant="outline" onClick={() => update(status.paused ? 'resume' : 'pause')}>
                          {status.paused ? '继续索引' : '暂停索引'}
                        </Button>
                        <Button type="button" variant="ghost" onClick={() => update('rebuild')}>
                          重建
                        </Button>
                        <Button type="button" variant="ghost" onClick={() => update('clear')}>
                          停用并清理
                        </Button>
                      </>
                    )}
                    <label>
                      每批章数{' '}
                      <select aria-label="每批章数" value={status.batchSize} onChange={(e) => update('pace', Number(e.target.value))}>
                        {Array.from({ length: 12 }, (_, i) => (
                          <option key={i + 1} value={i + 1}>
                            {i + 1}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      空间预算{' '}
                      <select aria-label="空间预算" value={status.budgetMiB} onChange={(e) => update('budget', undefined, Number(e.target.value))}>
                        {[256, 1024, 4096, 16384, 65536].map((m) => (
                          <option key={m} value={m}>
                            {m} MiB
                          </option>
                        ))}
                      </select>
                    </label>
                    {confirmation && (
                      <div role="alert">
                        <p>将清除全库检索索引，保留小说、对话与参考。{confirmation === 'rebuild' ? '随后从头分批重建。' : '此后停止更新。'}</p>
                        <Button type="button" variant="outline" onClick={() => confirm(undefined)}>
                          取消
                        </Button>
                        <Button type="button" onClick={() => update(confirmation)}>
                          {confirmation === 'rebuild' ? '确认重建' : '确认停用并清理'}
                        </Button>
                      </div>
                    )}
                  </fieldset>
                ) : (
                  <p>索引设置由超级管理员管理。</p>
                )}
              </MotionDetails>
              {status.enabled && (
                <>
                  <div className={styles.line}>
                    <select aria-label="检索侧重" value={facet} disabled={busy} onChange={(e) => setFacet(e.target.value as LibraryFacet)}>
                      {Object.entries(libraryFacets).map(([key, label]) => (
                        <option key={key} value={key}>
                          {label}
                        </option>
                      ))}
                    </select>
                    <Input
                      aria-label="检索描述"
                      value={query}
                      disabled={busy}
                      maxLength={160}
                      placeholder="描述人物、情节、情绪或输入原句"
                      onChange={(e) => setQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                          e.preventDefault()
                          search()
                        }
                      }}
                    />
                    <Button type="button" disabled={busy || !query.trim()} onClick={search}>
                      查找片段
                    </Button>
                  </div>
                  {!page && (
                    <div className={styles.examples}>
                      {examples.map((ex) => (
                        <Button
                          key={ex}
                          type="button"
                          variant="link"
                          disabled={busy}
                          onClick={() => {
                            setQuery(ex)
                            setFacet('all')
                          }}
                        >
                          {ex}
                        </Button>
                      ))}
                    </div>
                  )}
                </>
              )}
            </>
          )}
          {busy && <p role="status">正在处理…</p>}
          {page && (
            <div aria-live="polite" className={styles.results} data-transitioning={busy || stale}>
              <p>
                「{page.query}」 · {libraryFacets[page.facet]} · {page.results.hits.length} 处{stale ? ' · 条件已改变，请重新查找' : ''}
              </p>
              <p>{page.results.notice}</p>
              {page.results.hits.map((hit, i) => (
                <article
                  key={page.query + page.facet + hit.chapterId}
                  style={{ animationDelay: getAdminTableRowStaggerDelay(i, page.results.hits.length) + 'ms' }}
                >
                  <h3>
                    《{hit.book}》 · {hit.author}
                  </h3>
                  <a target="_blank" rel="noopener noreferrer" href={'/read/' + encodeURIComponent(hit.novelId) + '/' + encodeURIComponent(hit.chapterId)}>
                    {hit.title} ↗
                  </a>
                  <p>
                    {hit.reasons.join(' · ')}
                    {hit.people.length > 0 && ' · 可能的人名 ' + hit.people.join('、')}
                  </p>
                  <blockquote>{hit.excerpt}</blockquote>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busy || !!stale || disabled || selected.length >= 3 || selected.includes(hit.novelId)}
                    onClick={() => {
                      choose(hit)
                      setOpen(false)
                      setPage(undefined)
                      confirm(undefined)
                    }}
                  >
                    {selected.includes(hit.novelId) ? '已引用这本书' : selected.length >= 3 ? '已选三本书' : '引用这段原文'}
                  </Button>
                </article>
              ))}
            </div>
          )}
        </section>
      </ReadingDialog>
    </Dialog>
  )
}
