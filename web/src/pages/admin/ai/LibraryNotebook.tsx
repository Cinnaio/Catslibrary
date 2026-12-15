import { useState } from 'react'
import { noteKinds, noteStates, type DiscussionPoint, type Notebook, type NotebookData, type NotebookEntry } from '@shared/library-notebook'
import { Dialog } from '@/components/ui/dialog'
import { ReadingDialog } from '@/components/shared/ReadingDialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { request } from '@/lib/api'
import styles from './library-chat.module.css'

type Version = Pick<NotebookEntry, 'revision' | 'updatedAt' | 'data'>
type Props = {
  session: string
  disabled: boolean
  refresh: () => void
  trigger?: string
  reviewed?: () => void
  clips: string[]
  sources: { id: string; book: string; title: string; chapterId?: string; offset?: number; endOffset?: number; excerpt?: string }[]
}
const blank: NotebookData = { kind: '人物', state: '待讨论', title: '', content: '', scope: '', avoid: '', expiresAt: 0 }
export default function LibraryNotebook({ session, disabled, refresh, clips, sources, trigger, reviewed }: Props) {
  const [open, show] = useState(false)
  const [busy, lock] = useState(false)
  const [page, load] = useState<Notebook>()
  const [name, rename] = useState('')
  const [error, fail] = useState('')
  const [draft, edit] = useState<NotebookData>()
  const [item, select] = useState<NotebookEntry>()
  const [origin, review] = useState<DiscussionPoint>()
  const [versions, history] = useState<Version[]>([])
  const [evidence, link] = useState('')
  const [days, expire] = useState('')
  const [usage, apply] = useState('停用')
  const [filter, filterBy] = useState('')
  const path = '/ai/agent/library/sessions/' + session + '/notebook'
  const current = page?.workspaces.find((w) => w.id === page.workspaceId)
  const reference = draft?.kind === '参考'
  const chapterSources = new Map(sources.filter((s) => s.chapterId).map((s) => [s.id, s]))
  const choices = ['停用', '对话', ...(current ? ['项目'] : [])]
  function begin(entry?: NotebookEntry, ref = false, point?: DiscussionPoint) {
    review(point)
    select(entry)
    if (point) {
      const content = point.original.length <= 4000 ? point.original : point.excerpt
      edit({ ...blank, title: point.title, kind: point.kind, content, ...entry?.data })
    } else edit(entry?.data ?? (ref ? { ...blank, kind: '参考', state: '已确定' } : blank))
    history([])
    link('')
    expire('')
    apply('停用')
    fail('')
  }
  async function run(action = '', args: Record<string, unknown> = {}) {
    if (busy) return
    lock(true)
    fail('')
    try {
      if (action) {
        const result = await request<{ versions: Version[] }>('POST', path, { workspaceId: page?.workspaceId, action, ...args }, true)
        if (action === 'history') {
          history(args.before ? [...versions, ...result.versions] : result.versions)
          return
        }
        if (action === 'attach' || action === 'rename') refresh()
        if (args.origin) reviewed?.()
        edit(undefined)
      }
      const data = await request<Notebook>('GET', path, null, true)
      load(data)
      rename('')
    } catch (e) {
      fail(e instanceof Error ? e.message : '读取失败，请重试')
    } finally {
      lock(false)
    }
  }
  function close() {
    if (busy || (draft && !window.confirm('放弃未保存的编辑？'))) return
    edit(undefined)
    show(false)
    load(undefined)
    filterBy('')
  }
  return (
    <>
      <Button
        variant="secondary"
        disabled={disabled}
        onClick={() => {
          show(true)
          void run()
        }}
      >
        {trigger || '创作项目与参考库'}
      </Button>
      <Dialog
        open={open}
        onOpenChange={(v) => {
          if (!v) close()
        }}
      >
        <ReadingDialog title={current?.title || '创作项目与参考库'} description="项目资料由项目内的对话共享。个人参考卡仅在选定范围使用，编辑会更新所有引用。">
          {error && (
            <p role="alert">
              {error}{' '}
              <Button disabled={busy} onClick={() => void run()}>
                刷新
              </Button>
            </p>
          )}
          {busy && <p role="status">正在同步资料…</p>}
          {page && (
            <fieldset disabled={busy} className={styles.composer}>
              {!draft ? (
                <>
                  <div className={styles.row}>
                    <Input
                      aria-label="项目名称"
                      placeholder={current ? '修改项目名' : '项目代号，不必是书名'}
                      value={name}
                      maxLength={100}
                      onChange={(e) => rename(e.target.value)}
                    />
                    <Button disabled={!name.trim()} onClick={() => void run(current ? 'rename' : 'attach', { title: name })}>
                      {current ? '修改项目名' : '从本对话建立项目'}
                    </Button>
                    {!current && page.workspaces.length > 0 && (
                      <select
                        aria-label="加入已有项目"
                        value=""
                        onChange={(e) => {
                          if (window.confirm('这条对话将归入所选项目，之后不能换到其他项目。原聊天记录不会自动共享。'))
                            void run('attach', { target: e.target.value })
                        }}
                      >
                        <option disabled value="">
                          加入已有项目…
                        </option>
                        {page.workspaces.map((w) => (
                          <option key={w.id} value={w.id}>
                            {w.title}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                  {!!page.discussion?.length && (
                    <details className={styles.discussion} open={trigger ? true : undefined}>
                      <summary>讨论摘要 · {page.discussion.filter((p) => !p.reviewed).length} 条待核对</summary>
                      <div className={styles.notebook}>
                        {page.discussion.map((p) => {
                          const matched = page.entries.find((e) => e.id === p.target)
                          return (
                            <article key={p.cursor}>
                              <small>
                                {p.label} · #{p.cursor}
                                {p.reviewed === 'saved' ? ' · 已保存' : p.reviewed === 'ignored' ? ' · 已忽略' : ''}
                              </small>
                              <p>{p.excerpt}</p>
                              {p.excerpt !== p.original && (
                                <details>
                                  <summary>展开原话</summary>
                                  <p>{p.original}</p>
                                </details>
                              )}
                              {!p.reviewed && matched && (
                                <details>
                                  <summary>
                                    对照《{matched.data.title}》 · 第 {matched.revision} 版 · {matched.data.state}
                                  </summary>
                                  <p>{matched.data.content}</p>
                                </details>
                              )}
                              {!p.reviewed && (
                                <div className={styles.row}>
                                  {current && (
                                    <Button variant="secondary" onClick={() => begin(undefined, false, p)}>
                                      整理为新资料
                                    </Button>
                                  )}
                                  {current && (
                                    <select
                                      aria-label={'修订已有资料 #' + p.cursor}
                                      value=""
                                      onChange={(e) =>
                                        begin(
                                          page.entries.find((v) => v.id === e.target.value),
                                          false,
                                          p,
                                        )
                                      }
                                    >
                                      <option value="" disabled>
                                        修订已有资料…
                                      </option>
                                      {page.entries
                                        .filter((e) => e.data.kind !== '参考')
                                        .map((e) => (
                                          <option value={e.id} key={e.id}>
                                            {e.id === p.target ? '相关 · ' : ''}
                                            {e.data.kind} · {e.data.title} · 第 {e.revision} 版
                                          </option>
                                        ))}
                                    </select>
                                  )}
                                  <Button variant="ghost" onClick={() => void run('ignore', { origin: p.cursor })}>
                                    忽略
                                  </Button>
                                </div>
                              )}
                            </article>
                          )
                        })}
                      </div>
                    </details>
                  )}
                  <div className={styles.row}>
                    {current && <Button onClick={() => begin()}>新增项目资料</Button>}
                    <Button variant="secondary" onClick={() => begin(undefined, true)}>
                      新建参考卡
                    </Button>
                    <select aria-label="筛选资料" value={filter} onChange={(e) => filterBy(e.target.value)}>
                      <option value="">全部资料</option>
                      {[...noteKinds, ...noteStates].map((k) => (
                        <option key={k}>{k}</option>
                      ))}
                    </select>
                  </div>
                  <small>
                    对话里提到资料标题可优先调取。搁置后暂停提供资料，可编辑状态恢复。已否决的设定作为禁用方向保留。试写仅供讨论，不会发布。只有已确定且有效的参考卡才参与查书对话。
                  </small>
                  {page.entries.length === 0 && <p>还没有资料。可以先保存一段试写，或整理喜欢的人物特点。</p>}
                  <div key={filter} className={styles.notebook}>
                    {page.entries
                      .filter((e) => !filter || e.data.kind === filter || e.data.state === filter)
                      .map((e) => (
                        <article key={e.id}>
                          <small>
                            {e.data.kind} · {e.data.state} · 第 {e.revision} 版
                          </small>
                          <strong>{e.data.title}</strong>
                          <p>
                            {e.data.content.slice(0, 150)}
                            {e.data.content.length > 150 ? '…' : ''}
                          </p>
                          {e.data.source && <small>{e.data.source.label}</small>}
                          {e.review && <small>待核对 · {e.review}</small>}
                          {e.warning && <strong>{e.warning} · 已暂停</strong>}
                          <div className={styles.row}>
                            {e.data.kind === '参考' && (
                              <select
                                aria-label={e.data.title + '使用范围'}
                                value={e.usage}
                                onChange={(event) => {
                                  const usage = event.target.value
                                  if ((usage === '项目' || e.usage === '项目') && !window.confirm('此更改会影响项目中的其他对话，继续吗？')) return
                                  void run('use', { id: e.id, revision: e.revision, previous: e.usage, usage })
                                }}
                              >
                                {choices.map((c) => (
                                  <option key={c}>{c}</option>
                                ))}
                              </select>
                            )}
                            <Button variant="secondary" onClick={() => begin(e)}>
                              编辑与历史
                            </Button>
                            <Button
                              variant="ghost"
                              onClick={() => {
                                if (window.confirm('永久删除这条资料、全部版本和所有引用？')) void run('delete', { id: e.id, revision: e.revision })
                              }}
                            >
                              删除
                            </Button>
                          </div>
                        </article>
                      ))}
                  </div>
                </>
              ) : (
                <>
                  <div className={styles.row}>
                    {origin && (
                      <div className={styles.discussion}>
                        <small>作者原话 · #{origin.cursor}</small>
                        <p>{origin.original}</p>
                        {item && (
                          <>
                            <details>
                              <summary>
                                第 {item.revision} 版 · {item.data.title}
                              </summary>
                              <p>{item.data.content}</p>
                            </details>
                            <Button variant="secondary" onClick={() => edit({ ...draft, content: draft.content + '\n' + origin.original })}>
                              追加原话
                            </Button>
                          </>
                        )}
                      </div>
                    )}
                    {!reference && (
                      <select aria-label="资料分类" value={draft.kind} onChange={(e) => edit({ ...draft, kind: e.target.value as NotebookData['kind'] })}>
                        {noteKinds.slice(0, -1).map((k) => (
                          <option key={k}>{k}</option>
                        ))}
                      </select>
                    )}
                    <select aria-label="资料状态" value={draft.state} onChange={(e) => edit({ ...draft, state: e.target.value as NotebookData['state'] })}>
                      {noteStates.map((k) => (
                        <option key={k}>{k}</option>
                      ))}
                    </select>
                    <select
                      aria-label="追加已有内容"
                      value=""
                      onChange={(e) => edit({ ...draft, content: [draft.content, e.target.value].filter(Boolean).join('\n') })}
                    >
                      <option disabled value="">
                        从对话或草案追加…
                      </option>
                      {clips.map((s, i) => (
                        <option value={s} key={i}>
                          {i + 1} · {s.slice(0, 38)}
                        </option>
                      ))}
                    </select>
                  </div>
                  <Input
                    aria-label="资料标题"
                    maxLength={100}
                    placeholder="资料标题"
                    value={draft.title}
                    onChange={(e) => edit({ ...draft, title: e.target.value })}
                  />
                  <Textarea
                    aria-label="资料正文"
                    rows={7}
                    placeholder={reference ? '希望借鉴哪些特点？' : '记录设定、修正或试写正文'}
                    value={draft.content}
                    onChange={(e) => edit({ ...draft, content: e.target.value })}
                  />
                  {reference && (
                    <>
                      <Input
                        placeholder="明确排除"
                        aria-label="明确排除"
                        maxLength={600}
                        value={draft.avoid}
                        onChange={(e) => edit({ ...draft, avoid: e.target.value })}
                      />
                      <Input
                        placeholder="适用人物、章节或场景"
                        aria-label="适用条件"
                        maxLength={120}
                        value={draft.scope}
                        onChange={(e) => edit({ ...draft, scope: e.target.value })}
                      />
                      <div className={styles.row}>
                        <select aria-label="原章依据" value={evidence} onChange={(e) => link(e.target.value)}>
                          <option value="">{item?.data.source?.label || '手写参考，未绑定原章'}</option>
                          {Array.from(chapterSources.values(), (s) => (
                            <option key={s.id} value={s.id}>
                              重新核对 · 《{s.book}》{s.title}
                              {s.offset != null && s.endOffset != null && ` · 位置 ${s.offset + 1}–${s.endOffset}`}
                              {s.excerpt && ' · ' + Array.from(s.excerpt.trim()).slice(0, 20).join('')}
                            </option>
                          ))}
                        </select>
                        <select aria-label="参考期限" value={days} onChange={(e) => expire(e.target.value)}>
                          <option value="">{item?.data.expiresAt ? '保留至 ' + new Date(item.data.expiresAt).toLocaleString() : '长期'}</option>
                          <option value="0">设为长期</option>
                          {[1, 7, 30].map((n) => (
                            <option key={n} value={n}>
                              {n} 天
                            </option>
                          ))}
                        </select>
                        {!item && (
                          <select aria-label="启用范围" value={usage} onChange={(e) => apply(e.target.value)}>
                            {choices.map((c) => (
                              <option key={c}>{c}</option>
                            ))}
                          </select>
                        )}
                      </div>
                      <small>选择本对话查到的原章可校验来源。原章变化后需重新查阅并选择。手写卡无法自动检查来源。</small>
                    </>
                  )}
                  <div className={styles.row}>
                    <Button
                      disabled={!draft.title.trim() || !draft.content.trim()}
                      onClick={() =>
                        void run('save', {
                          id: item?.id,
                          origin: origin?.cursor,
                          revision: item?.revision ?? 0,
                          usage,
                          data: { ...draft, evidence, days: days ? Number(days) : undefined },
                        })
                      }
                    >
                      {origin ? '确认保存' : '保存新版本'}
                    </Button>
                    <Button variant="ghost" onClick={() => edit(undefined)}>
                      取消
                    </Button>
                    {item && (
                      <Button variant="secondary" onClick={() => void run('history', { id: item.id })}>
                        查看历史
                      </Button>
                    )}
                  </div>
                  {versions.map((v) => (
                    <details key={v.revision}>
                      <summary>
                        第 {v.revision} 版 · {v.data.state} · {new Date(v.updatedAt).toLocaleString()}
                      </summary>
                      <strong>{v.data.title}</strong>
                      <p style={{ whiteSpace: 'pre-wrap' }}>{v.data.content}</p>
                      {v.data.avoid && <p>排除 {v.data.avoid}</p>}
                      {v.data.scope && <p>适用 {v.data.scope}</p>}
                      <Button onClick={() => edit({ ...v.data, source: item?.data.source, expiresAt: item?.data.expiresAt ?? 0 })}>用这版文字继续编辑</Button>
                    </details>
                  ))}
                  {(versions.at(-1)?.revision ?? 0) > 1 && (
                    <Button onClick={() => void run('history', { id: item?.id, before: versions.at(-1)?.revision })}>更早版本</Button>
                  )}
                </>
              )}
            </fieldset>
          )}
        </ReadingDialog>
      </Dialog>
    </>
  )
}
