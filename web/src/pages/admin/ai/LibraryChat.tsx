import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { request } from '@/lib/api'
import styles from './library-chat.module.css'

const root = '/ai/agent/library'
const api = <T,>(path: string, method = 'GET', body: unknown = null) => request<T>(method, root + path, body, true)
type Session = { id: string; title: string }
type Book = Session & { author: string }
type Ref = { novelId: string; ordinal: number }
type Source = { book: string; title: string; chapterId?: string; novelId: string; excerpt: string; number: number }
type Turn = {
  cursor: string
  taskId: string
  question: string
  answer: string | null
  status: string
  step: string
  error: string
  tokens: string
  sources: Source[]
  selection: { selection: Ref[]; useLibrary: boolean }
}
type Plan = { keep: string; avoid: string; scope: string; days: number; expiresAt: number }
type Page = { session?: { plan: Plan | null }; turns: Turn[]; more: boolean }
const message = (e: unknown) => (e instanceof Error ? e.message : '读取失败，请重试')

export default function LibraryChat({ close }: { close: () => void }) {
  const [sessions, list] = useState<Session[]>([])
  const [id, open] = useState('')
  const [error, fail] = useState('')
  const [busy, setBusy] = useState(false)
  async function refresh() {
    try {
      list((await api<{ sessions: Session[] }>('/sessions')).sessions)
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
    if (remove ? !window.confirm('删除这条对话及全部消息？') : !title) return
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
              {s.title || '未命名对话'}
            </option>
          ))}
        </select>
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

function Thread({ initial, busy, lock, saved }: { initial: string; busy: boolean; lock: (b: boolean) => void; saved: (id: string) => void }) {
  const session = useRef(initial)
  const [page, show] = useState<Page>({ turns: [], more: false })
  const [text, write] = useState('')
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
      show((prev) => ({ ...prev, session: result }))
      fail('')
    } catch (e) {
      fail(message(e))
    } finally {
      lock(false)
    }
  }
  async function send() {
    if (busy || active || !text.trim()) return
    lock(true)
    try {
      if (!session.current) session.current = (await api<Session>('/sessions', 'POST', {})).id
      const input = { content: text.trim(), selection: enabled ? refs.map(({ novelId, ordinal }) => ({ novelId, ordinal })) : [], useLibrary: enabled }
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
            <p>{t.answer || t.error || (t.status === 'cancelled' ? '已停止' : t.status === 'failed' ? '回复未完成' : t.step || '正在准备回复…')}</p>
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
              <input
                aria-label="目录序号（留空表示整本书内查找）"
                type="number"
                min="1"
                max="100000"
                placeholder="目录序号（可选）"
                value={r.ordinal || ''}
                onChange={(e) => select(refs.map((v, j) => (i === j ? { ...v, ordinal: Number(e.target.value) } : v)))}
              />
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
