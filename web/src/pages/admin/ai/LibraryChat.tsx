import { ConversationModePicker, ExecutionDetails, useConversationMode } from './ConversationReasoning'
import LibrarySearch from './LibrarySearch'
import type { LibraryPin } from '@shared/library-search'
import LibraryLaunch from './LibraryLaunch'
import LibraryNotebook from './LibraryNotebook'
import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { request } from '@/lib/api'
import styles from './library-chat.module.css'

const root = '/ai/agent/library'
const api = <T,>(path: string, method = 'GET', body: unknown = null) => request<T>(method, root + path, body, true)
type Session = { id: string; title: string; workspaceId?: string | null }
type Book = Session & { author: string }
type Ref = { novelId: string; ordinal: number; pin?: LibraryPin }
type Source = {
  id: string
  book: string
  title: string
  chapterId?: string
  offset?: number
  endOffset?: number
  novelId: string
  excerpt: string
  number: number
}
type Turn = {
  execution?: import('@shared/ai-text-progress').AgentExecution
  cursor: string
  taskId: string
  question: string
  answer: string | null
  status: string
  step: string
  error: string
  tokens: string
  materials?: string[]
  hint?: string
  sources: Source[]
  selection: { selection: Ref[]; useLibrary: boolean }
}
type Plan = { keep: string; avoid: string; scope: string; days: number; expiresAt: number }
const emptyDraft = { title: '', author: '', characters: '', world: '', plot: '', preferences: '' }
type Project = typeof emptyDraft & { revision: number; novelId?: string; sessionId?: string }
type Enter = (novel: string, session: string) => void
type Page = { session?: { workspaceId?: string | null; plan: Plan | null; project?: Project | null }; turns: Turn[]; more: boolean }
const message = (e: unknown) => (e instanceof Error ? e.message : '读取失败，请重试')

export default function LibraryChat({ close, enter }: { close: () => void; enter?: Enter }) {
  const [searchAvailable, setSearchAvailable] = useState(false)
  const [projects, workspaces] = useState<Session[]>([])
  const [sessions, list] = useState<Session[]>([])
  const [id, open] = useState('')
  const [error, fail] = useState('')
  const [busy, setBusy] = useState(false)
  async function refresh() {
    try {
      const data = await api<{ sessions: Session[]; workspaces?: Session[]; librarySearchAvailable?: boolean }>('/sessions')
      setSearchAvailable(data.librarySearchAvailable === true)
      list(data.sessions)
      workspaces(data.workspaces ?? [])
      fail('')
    } catch (e) {
      fail(message(e))
    }
  }
  useEffect(() => {
    void refresh()
  }, [])
  const current = sessions.find((s) => s.id === id)
  async function change(remove: boolean) {
    const title = remove ? '' : window.prompt('对话标题', current?.title)?.trim()
    if (remove ? !window.confirm('删除对话、全部消息和本对话的新书草案？独立项目、参考卡和已建作品会保留。') : !title) return
    setBusy(true)
    try {
      await api('/sessions/' + id, remove ? 'DELETE' : 'PATCH', remove ? null : { title })
      if (remove) open('')
      await refresh()
    } catch (e) {
      fail(message(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className={styles.root}>
      <div className={styles.row}>
        <Button variant="ghost" onClick={close} disabled={busy}>
          返回作品助手
        </Button>
        <select aria-label="书库对话历史" value={id} disabled={busy} onChange={(e) => open(e.target.value)}>
          <option value="">新建书库对话</option>
          {sessions.map((s) => (
            <option key={s.id} value={s.id}>
              {s.workspaceId ? '〔' + (projects.find((p) => p.id === s.workspaceId)?.title ?? '项目') + '〕' : ''}
              {s.title || '未命名对话'}
            </option>
          ))}
        </select>
        {projects.length > 0 && (
          <select
            aria-label="在项目中新开对话"
            disabled={busy}
            value=""
            onChange={(e) => {
              setBusy(true)
              void api<Session>('/sessions', 'POST', { workspaceId: e.target.value })
                .then(async (created) => {
                  open(created.id)
                  await refresh()
                })
                .catch((e) => fail(message(e)))
                .finally(() => setBusy(false))
            }}
          >
            <option value="" disabled>
              在项目中新开对话…
            </option>
            {projects.map((p) => (
              <option value={p.id} key={p.id}>
                {p.title}
              </option>
            ))}
          </select>
        )}
        {id && (
          <>
            <Button variant="ghost" disabled={busy} onClick={() => void change(false)}>
              重命名
            </Button>
            <Button variant="ghost" disabled={busy} onClick={() => void change(true)}>
              删除
            </Button>
            <Button disabled={busy} onClick={() => open('')}>
              新对话
            </Button>
          </>
        )}
      </div>
      {error && (
        <p role="alert">
          {error} <Button onClick={() => void refresh()}>重试</Button>
        </p>
      )}
      <Thread
        key={id}
        initial={id}
        searchAvailable={searchAvailable}
        enter={enter}
        busy={busy}
        lock={setBusy}
        saved={(next) => {
          open(next)
          void refresh()
        }}
      />
    </section>
  )
}

function Thread({
  initial,
  searchAvailable,
  busy,
  lock,
  saved,
  enter,
}: {
  enter?: Enter
  initial: string
  searchAvailable: boolean
  busy: boolean
  lock: (b: boolean) => void
  saved: (id: string) => void
}) {
  const session = useRef(initial)
  const [page, show] = useState<Page>({ turns: [], more: false })
  const [text, write] = useState('')
  const reasoning = useConversationMode()
  const [enabled, allow] = useState(true)
  const [query, search] = useState<string | null>(null)
  const [books, results] = useState<Book[]>([])
  const [refs, select] = useState<(Ref & { title: string })[]>([])
  const [error, fail] = useState('')
  const [loading, load] = useState(!!initial)
  const end = useRef<HTMLDivElement>(null)
  const pending = useRef({ payload: '', key: '' })
  const last = page.turns.at(-1)
  const active = last && ['queued', 'running'].includes(last.status)
  const path = () => '/sessions/' + session.current
  async function read(older = false) {
    if (!session.current) return
    try {
      const data = await api<Page>(path() + (older ? '?before=' + page.turns[0]?.cursor : ''))
      show((prev) => (older ? { ...prev, turns: [...data.turns, ...prev.turns], more: data.more } : data))
      fail('')
    } catch (e) {
      fail(message(e))
    } finally {
      load(false)
    }
  }
  useEffect(() => {
    void read()
  }, [])
  useEffect(() => {
    if (!active || error) return
    const timer = setTimeout(() => void read(), 1600)
    return () => clearTimeout(timer)
  }, [page, error])
  useEffect(() => {
    end.current?.scrollIntoView?.({ block: 'nearest' })
  }, [last?.taskId, last?.status])
  useEffect(() => {
    if (query === null) return
    let live = true
    results([])
    const timer = setTimeout(
      () =>
        void api<{ books: Book[] }>('/books?q=' + encodeURIComponent(query))
          .then((r) => {
            if (live) results(r.books)
          })
          .catch((e) => {
            if (live) fail(message(e))
          }),
      240,
    )
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [query])
  const plan = page.session?.plan
  async function savePlan(data: FormData | null) {
    lock(true)
    try {
      const result = await api<{ plan: Plan | null }>(path(), 'PATCH', {
        plan: data
          ? {
              keep: data.get('keep'),
              avoid: data.get('avoid'),
              scope: data.get('scope'),
              days: Number(data.get('days')),
            }
          : null,
      })
      show((prev) => ({ ...prev, session: { ...prev.session, ...result } }))
      fail('')
    } catch (e) {
      fail(message(e))
    } finally {
      lock(false)
    }
  }
  const launchButton = useRef<HTMLButtonElement>(null)
  async function send() {
    if (busy || active || !text.trim()) return
    if (
      launchButton.current &&
      !launchButton.current.disabled &&
      /^(?:好(?:了|啦|的)?[，,]?)?(?:我们)?(?:就用这个故事[，,]?)?(?:正式开始写书|正式建书|从项目正式建书)(?:吧|啦)?[。！!]*$/u.test(text.replace(/\s+/gu, ''))
    ) {
      launchButton.current.click()
      write('')
      return
    }
    lock(true)
    try {
      if (!session.current) session.current = (await api<Session>('/sessions', 'POST', {})).id
      const input = {
        content: text.trim(),
        selection: enabled ? refs.map(({ novelId, ordinal, pin }) => ({ novelId, ordinal, ...(pin ? { pin } : {}) })) : [],
        useLibrary: enabled,
        reasoningMode: reasoning.mode === 'inherit' ? undefined : reasoning.mode,
      }
      const payload = JSON.stringify(input)
      if (pending.current.payload !== payload) pending.current = { payload, key: crypto.randomUUID() }
      await api(path() + '/messages', 'POST', { ...input, requestId: pending.current.key })
      pending.current.payload = ''
      write('')
      select([])
      search(null)
      fail('')
      if (initial) await read()
      saved(session.current)
    } catch (e) {
      fail(message(e))
    } finally {
      lock(false)
    }
  }
  return (
    <>
      {initial && page.session?.workspaceId && enter && (
        <LibraryLaunch
          buttonRef={launchButton}
          key={page.session.workspaceId}
          session={initial}
          workspaceId={page.session.workspaceId}
          disabled={busy || !!active}
          enter={enter}
        />
      )}
      {initial && page.session && (
        <LibraryNotebook
          session={initial}
          disabled={busy || !!active}
          refresh={() => {
            saved(initial)
            void read()
          }}
          reviewed={() => void read()}
          clips={[
            ...page.turns.flatMap((t) => [t.question, t.answer ?? '']),
            ...Object.keys(emptyDraft).map((k) => page.session?.project?.[k as keyof typeof emptyDraft] ?? ''),
            plan?.keep ?? '',
            plan?.avoid ?? '',
          ].filter(Boolean)}
          sources={page.turns.flatMap((t) => t.sources)}
        />
      )}
      {initial && page.session && (
        <ProjectEditor
          key={page.session.project?.revision ?? 0}
          page={page}
          disabled={busy || !!active}
          save={async (action, draft) => {
            lock(true)
            try {
              const result = await api<{ project: Project }>(path() + '/project', 'POST', { action, revision: page.session?.project?.revision ?? 0, draft })
              show((prev) => ({ ...prev, session: { ...prev.session, plan: prev.session?.plan ?? null, project: result.project } }))
              fail('')
              if (result.project.novelId && result.project.sessionId) enter?.(result.project.novelId, result.project.sessionId)
            } catch (e) {
              fail(message(e))
            } finally {
              lock(false)
            }
          }}
        />
      )}
      {initial && page.session && (
        <details key={JSON.stringify(plan)}>
          <summary>
            参考档案 ·{' '}
            {plan ? (!plan.expiresAt ? '长期' : plan.expiresAt <= Date.now() ? '已过期' : '有效至 ' + new Date(plan.expiresAt).toLocaleString()) : '未设置'}
          </summary>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void savePlan(new FormData(e.currentTarget))
            }}
          >
            <fieldset className={styles.composer} disabled={busy || !!active}>
              <small>仅限本对话。可按书名分别填写。撤销后保留聊天记录。</small>
              <Input name="scope" aria-label="适用范围" maxLength={120} defaultValue={plan?.scope} placeholder="适用范围，如男主与妹妹相处时" />
              <Textarea name="keep" aria-label="借鉴" maxLength={800} defaultValue={plan?.keep} placeholder="借鉴，如《长街》里嘴硬却会悄悄帮忙的习惯" />
              <Textarea name="avoid" aria-label="排除" maxLength={800} defaultValue={plan?.avoid} placeholder="排除，如家庭背景和控制欲" />
              <div className={styles.row}>
                保存后生效
                <select name="days" aria-label="保存后生效期限" defaultValue={plan?.days ?? 0}>
                  <option value="0">长期</option>
                  {[1, 7, 30].map((d) => (
                    <option key={d} value={d}>
                      {d} 天
                    </option>
                  ))}
                </select>
                <Button type="submit">保存档案</Button>
                {plan && (
                  <Button type="button" variant="ghost" onClick={() => void savePlan(null)}>
                    撤销档案
                  </Button>
                )}
              </div>
            </fieldset>
          </form>
        </details>
      )}
      <div className={styles.history}>
        {page.more && (
          <Button disabled={!!active} variant="ghost" onClick={() => void read(true)}>
            查看更早消息
          </Button>
        )}
        {!last && !loading && (
          <div className={styles.intro}>
            <h2>想写一个怎样的故事？</h2>
            <p>直接聊灵感，或用 @ 选书，比较人物和情节。</p>
          </div>
        )}
        {page.turns.map((t) => (
          <article key={t.cursor}>
            <p className={styles.question}>{t.question}</p>
            <ExecutionDetails value={t.execution} />
            <p>{t.answer || t.error || (t.status === 'cancelled' ? '已停止' : t.status === 'failed' ? '回复未完成' : t.step || '正在准备回复…')}</p>
            {initial && t === last && t.hint && (
              <LibraryNotebook
                session={initial}
                disabled={busy || !!active}
                trigger={'核对' + t.hint}
                refresh={() => {
                  saved(initial)
                  void read()
                }}
                reviewed={() => void read()}
                clips={[t.question, t.answer ?? ''].filter(Boolean)}
                sources={t.sources}
              />
            )}
            {t.sources.map((s) => (
              <details key={s.number}>
                <summary>
                  [{s.number}] 《{s.book}》 · {s.title}
                </summary>
                <p>{s.excerpt}</p>
                {s.chapterId && (
                  <a href={'/read/' + encodeURIComponent(s.novelId) + '/' + encodeURIComponent(s.chapterId)} target="_blank" rel="noreferrer">
                    阅读原章
                  </a>
                )}
              </details>
            ))}
            {!!t.materials?.length && (
              <details>
                <summary>本轮资料 · {t.materials.length}</summary>
                {t.materials.map((line, index) => (
                  <div key={index}>
                    <small>{line}</small>
                  </div>
                ))}
              </details>
            )}
            {t.tokens !== '0' && <small>本轮 {t.tokens} tokens</small>}
            {['failed', 'cancelled'].includes(t.status) && (
              <Button
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  write(t.question)
                  allow(t.selection.useLibrary)
                  select(t.selection.selection.map((r) => ({ ...r, title: books.find((b) => b.id === r.novelId)?.title || '原引用' })))
                }}
              >
                恢复到输入框
              </Button>
            )}
          </article>
        ))}
        <div ref={end} />
      </div>
      {error && (
        <p role="alert">
          {error} <Button onClick={() => void read()}>刷新对话</Button>
        </p>
      )}
      <fieldset disabled={busy || loading} className={styles.composer}>
        {enabled &&
          refs.map((r, i) => (
            <div key={r.novelId} className={styles.row}>
              《{r.title}》
              {r.pin ? (
                <small>已固定原文</small>
              ) : (
                <input
                  aria-label="目录序号（留空表示整本书内查找）"
                  type="number"
                  min="1"
                  max="100000"
                  placeholder="目录序号（可选）"
                  value={r.ordinal || ''}
                  onChange={(e) => select(refs.map((v, j) => (i === j ? { ...v, ordinal: Number(e.target.value) } : v)))}
                />
              )}
              <Button variant="ghost" onClick={() => select(refs.filter((v) => v !== r))}>
                移除
              </Button>
            </div>
          ))}
        {enabled && query !== null && (
          <div className={styles.results}>
            <Input autoFocus placeholder="搜书名、作者或简介" value={query} onChange={(e) => search(e.target.value)} />
            {books.map((b) => (
              <Button
                variant="ghost"
                key={b.id}
                disabled={refs.length >= 3 || refs.some((r) => r.novelId === b.id)}
                onClick={() => {
                  select([...refs, { novelId: b.id, title: b.title, ordinal: 0 }])
                  search(null)
                }}
              >
                {b.title} · {b.author}
              </Button>
            ))}
          </div>
        )}
        <ConversationModePicker {...reasoning} />
        <Textarea
          rows={3}
          maxLength={8000}
          placeholder="聊聊你的想法…"
          value={text}
          onChange={(e) => {
            const v = e.target.value
            if (enabled && v.endsWith('@')) {
              search('')
              write(v.slice(0, -1))
            } else write(v)
          }}
        />
        <div className={styles.row}>
          <Button variant="ghost" disabled={!enabled} onClick={() => search(query === null ? '' : null)}>
            {query === null ? '@ 引用作品' : '收起书目'}
          </Button>
          {searchAvailable && (
            <LibrarySearch
              disabled={!enabled || busy || loading || !!active}
              selected={refs.map((item) => item.novelId)}
              choose={(hit) => {
                search(null)
                const pin = { chapterId: hit.chapterId, revision: hit.revision, offset: hit.offset }
                select([...refs, { novelId: hit.novelId, title: hit.book + ' · ' + hit.title, ordinal: 0, pin }])
              }}
            />
          )}
          <label>
            <input type="checkbox" checked={enabled} onChange={(e) => allow(e.target.checked)} /> 允许查书
          </label>
          {active ? (
            <Button
              onClick={() =>
                void api(path() + '/cancel', 'POST', { taskId: last.taskId })
                  .then(() => read())
                  .catch((e) => fail(message(e)))
              }
            >
              停止回复
            </Button>
          ) : (
            <Button disabled={!text.trim()} onClick={() => void send()}>
              发送
            </Button>
          )}
        </div>
      </fieldset>
    </>
  )
}

const categories = { characters: '人物', world: '世界观', plot: '情节', preferences: '参考偏好' }
type Category = keyof typeof categories
function ProjectEditor({
  page,
  disabled,
  save,
}: {
  page: Page
  disabled: boolean
  save: (action: 'save' | 'confirm', draft?: typeof emptyDraft) => Promise<void>
}) {
  const saved = page.session?.project
  const plan = page.session?.plan
  const [draft, set] = useState<typeof emptyDraft>(saved ?? emptyDraft)
  const [excerpt, pick] = useState('')
  const [category, choose] = useState<Category>('characters')
  const sections = Object.keys(categories) as Category[]
  const unchanged = saved && (Object.keys(emptyDraft) as (keyof typeof emptyDraft)[]).every((key) => saved[key] === draft[key])
  const ready = unchanged && draft.title && draft.author && sections.some((k) => draft[k])
  const sources = page.turns.flatMap((t) => [t.question, t.answer].filter((v): v is string => !!v))
  if (saved?.sessionId)
    return (
      <Button disabled={disabled} onClick={() => void save('confirm')}>
        继续创作《{saved.title}》
      </Button>
    )
  return (
    <details open={!!saved || undefined}>
      <summary>
        新书草案 · {saved?.title || '未命名'}
        {saved && (unchanged ? '（已保存）' : '（有改动）')}
      </summary>
      <fieldset className={styles.composer} disabled={disabled}>
        <small>先存灵感，建书时再填书名和作者。只把下方填写的内容写入创作约定，留空即可排除。如需先构思，请使用创作项目与参考库。</small>
        <div className={styles.row}>
          <select
            aria-label="从对话摘录"
            value=""
            onChange={(e) => {
              pick(e.target.value)
              if (e.target.selectedOptions[0]?.dataset.plan) choose('preferences')
            }}
          >
            <option value="" disabled>
              从对话摘录…
            </option>
            {plan && (!plan.expiresAt || plan.expiresAt > Date.now()) && (
              <option
                data-plan="yes"
                value={[plan.scope && '适用范围：' + plan.scope, plan.keep && '借鉴：' + plan.keep, plan.avoid && '排除：' + plan.avoid]
                  .filter(Boolean)
                  .join('\n')}
              >
                当前参考档案（转为长期约定）
              </option>
            )}
            {sources.map((v, i) => (
              <option key={i} value={v}>
                {i + 1} · {v.slice(0, 42)}
              </option>
            ))}
          </select>
        </div>
        {excerpt && (
          <>
            <Textarea aria-label="编辑摘录" value={excerpt} onChange={(e) => pick(e.target.value)} />
            <div className={styles.row}>
              <select aria-label="摘录归类" value={category} onChange={(e) => choose(e.target.value as Category)}>
                {sections.map((k) => (
                  <option key={k} value={k}>
                    {categories[k]}
                  </option>
                ))}
              </select>
              <Button
                type="button"
                onClick={() => {
                  set({ ...draft, [category]: [draft[category], excerpt].filter(Boolean).join('\n') })
                  pick('')
                }}
              >
                加入草案
              </Button>
              <Button variant="ghost" onClick={() => pick('')}>
                舍弃摘录
              </Button>
            </div>
          </>
        )}
        {(['title', 'author'] as const).map((k) => (
          <Input
            key={k}
            aria-label={k === 'title' ? '新书书名' : '新书作者'}
            placeholder={k === 'title' ? '书名' : '作者'}
            value={draft[k]}
            maxLength={100}
            onChange={(e) => set({ ...draft, [k]: e.target.value })}
          />
        ))}
        {sections.map((k) => (
          <div key={k}>
            <label htmlFor={'project-' + k}>{categories[k]}</label>
            <Textarea id={'project-' + k} rows={2} value={draft[k]} onChange={(e) => set({ ...draft, [k]: e.target.value })} />
          </div>
        ))}
        <small>含栏目标题共限 4000 字。新书仅管理员可见，不发布正文。删除对话会丢弃未建书的草案。</small>
        <div className={styles.row}>
          <Button disabled={!!unchanged || !!excerpt} onClick={() => void save('save', draft)}>
            保存草案
          </Button>
          {ready && (
            <Button
              disabled={!!excerpt}
              onClick={() => {
                if (window.confirm('确认创建《' + draft.title + '》并将以上设定作为长期创作约定？')) void save('confirm')
              }}
            >
              确认建书
            </Button>
          )}
        </div>
      </fieldset>
    </details>
  )
}
