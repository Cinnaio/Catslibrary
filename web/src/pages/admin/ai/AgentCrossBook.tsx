import { useEffect, useRef, useState } from 'react'
import type { AgentSession, AgentWritingReference, AgentReferenceSource, AgentReferenceTarget } from '@shared/ai-agent'
import { agentApi } from '@/lib/ai-agent-api'
import { getAdminTableRowStaggerDelay } from '@/lib/admin-table-motion'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { MotionDetails } from '@/components/ui/motion'
import type { WritingReferenceChoice } from './AiAgentWritingReferences'
import styles from './agent-writing-references.module.css'

type Hit = Omit<AgentReferenceSource, 'keep' | 'avoid'> & { id: string; book: string; title: string; excerpt: string }
type Target = Pick<AgentReferenceTarget, 'id' | 'kind'> & { title: string }
type Book = { id: string; title: string; author: string }
type Props = {
  onBusy: (value: boolean) => void
  session: AgentSession
  value: WritingReferenceChoice
  change: (choice: WritingReferenceChoice) => void
  disabled: boolean
  saved: (item: AgentWritingReference) => void
}
// Textareas expose LF even when the stored chapter uses CRLF. Send the exact original slice.
export function originalPassage(content: string, quote: string) {
  const normalized = content.replace(/\r\n?/g, '\n')
  const value = quote.replace(/\r\n?/g, '\n')
  const start = normalized.indexOf(value)
  if (!value.trim() || start < 0 || normalized.indexOf(value, start + 1) >= 0) return
  const originalOffset = (offset: number) => {
    let position = 0
    for (let index = 0; index < offset; index++) {
      if (content[position] === '\r' && content[position + 1] === '\n') position++
      position++
    }
    return position
  }
  const result = content.slice(originalOffset(start), originalOffset(start + value.length))
  return result.length <= 6000 ? result : undefined
}

export default function AgentCrossBook({ session, value, change, disabled, saved, onBusy }: Props) {
  const [term, setTerm] = useState('')
  const [books, setBooks] = useState<Book[]>([])
  const [book, setBook] = useState<Book>()
  const [mode, setMode] = useState('scenes')
  const [query, setQuery] = useState('')
  const [related, setRelated] = useState('')
  const [ordinal, setOrdinal] = useState('1')
  const [result, setResult] = useState<{ sources: Hit[]; style?: string }>()
  const [keep, setKeep] = useState('')
  const [avoid, setAvoid] = useState('')
  const [filter, setFilter] = useState('')
  const [targets, setTargets] = useState<Target[]>()
  const [text, setText] = useState<{ revision: string; content: string; item: Target }>()
  const [quote, setQuote] = useState(value.target?.quote || '')
  const [error, fail] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  async function run<T>(load: () => Promise<T>, apply: (value: T) => void) {
    if (disabled || busy) return
    fail('')
    setNotice('')
    setBusy(true)
    onBusy(true)
    try {
      const data = await load()
      if (alive.current) apply(data)
    } catch (e) {
      if (alive.current) fail(e instanceof Error ? e.message : '请重试')
    } finally {
      if (alive.current) {
        setBusy(false)
        onBusy(false)
      }
    }
  }
  const action = <T,>(body: object) => agentApi.referenceAction<T>(session.id, body)
  const chapter = mode === 'lookup' || mode === 'style'
  const range = (scope: 'turn' | 'session' | 'book') =>
    change({ references: value.references, scope, browse: value.browse, ...(scope === 'book' ? { bookRevision: session.bookReferenceRevision || 0 } : {}) })
  function applyTarget(passage: boolean, reviewOnly: boolean) {
    if (!text) return
    const { item, revision, content } = text
    const selected = passage ? originalPassage(content, quote) : undefined
    if (passage && !selected) {
      fail('请从正文中复制一段能唯一定位的原文，最多 6000 字。')
      return
    }
    fail('')
    change({
      references: value.references,
      browse: value.browse,
      scope: passage ? 'passage' : 'chapter',
      targetTitle: item.title,
      target: { id: item.id, kind: item.kind, revision, ...(selected ? { quote: selected } : {}) },
      ...(reviewOnly ? { reviewOnly: true } : {}),
    })
    setNotice('目标已选定。完成选择后，在对话中输入要求并发送。')
  }
  return (
    <fieldset className={styles.cross} disabled={disabled || busy} aria-busy={busy}>
      <legend>跨书查阅与范围</legend>
      <label className={styles.check}>
        <Checkbox disabled={disabled || busy} checked={!!value.browse} onCheckedChange={(v) => change({ ...value, browse: v === true ? true : undefined })} />
        允许助手本轮按要求查阅其他作品
      </label>
      <p className={styles.muted}>查书最多三本，节选共 6000 字。发送后模型可看到所选资料及查阅结果，工具对话可能增加用量。保存参考和预览不调用模型。</p>
      <div className={styles.controls}>
        {(
          [
            ['turn', '仅本轮'],
            ['session', '当前对话'],
            ['book', '本书长期'],
          ] as const
        ).map(([k, label]) => (
          <Button type="button" key={k} variant={value.scope === k ? 'default' : 'outline'} aria-pressed={value.scope === k} onClick={() => range(k)}>
            {label}
          </Button>
        ))}
      </div>
      {value.scope === 'book' && <p>下次发送时替换当前对话和本书新对话的默认选择。清空后发送可停用。其他已有对话保留原选择。</p>}
      {value.target && (
        <p>
          {value.reviewOnly ? '只读审阅' : '本轮限定'} · {value.targetTitle} {value.target.quote ? ' · ' + value.target.quote.slice(0, 80) : ' · 本章'}
        </p>
      )}
      <MotionDetails className={styles.history}>
        <summary>指定本书章节、草稿或选段</summary>
        <div className={styles.controls}>
          <Input
            aria-label="查找本书正文"
            value={filter}
            placeholder="章名、章号或草稿名"
            onChange={(e) => {
              setFilter(e.target.value)
              setTargets(undefined)
            }}
          />
          <Button
            type="button"
            onClick={() =>
              run(
                () => action<{ targets: Target[] }>({ action: 'targets', query: filter }),
                (r) => setTargets(r.targets),
              )
            }
          >
            查找正文
          </Button>
        </div>
        {targets?.length === 0 && <p>没有可用章节或草稿。</p>}
        {targets?.map((item, index) => (
          <Button
            type="button"
            className={styles.result}
            key={item.kind + item.id}
            variant="ghost"
            style={{ animationDelay: getAdminTableRowStaggerDelay(index, targets.length) + 'ms' }}
            onClick={() =>
              run(
                () => action<{ revision: string; content: string }>({ action: 'text', ...item }),
                (r) => {
                  setText({ ...r, item })
                  setQuote('')
                },
              )
            }
          >
            {item.kind === 'draft' ? '草稿 · ' : ''}
            {item.title}
          </Button>
        ))}
        {text && (
          <>
            <h3>{text.item.title}</h3>
            <Textarea
              readOnly
              aria-label="本书目标正文"
              value={text.content}
              rows={7}
              onSelect={(e) => {
                const t = e.currentTarget
                if (t.selectionEnd > t.selectionStart) setQuote(t.value.slice(t.selectionStart, t.selectionEnd))
              }}
            />
            <Textarea
              aria-label="指定选段"
              placeholder="选中上方文字或粘贴逐字原句，留空则使用整章"
              value={quote}
              maxLength={6000}
              onChange={(e) => setQuote(e.target.value)}
            />
            <div className={styles.controls}>
              {[true, false].map((review) => (
                <Button key={String(review)} type="button" variant="outline" onClick={() => applyTarget(!!quote, review)}>
                  {review ? '只读审阅' : '限定改写'}
                  {quote ? '选段' : '本章'}
                </Button>
              ))}
            </div>
            <p>改写只生成建议，仍须手动确认。再次发送前请重新选择范围。</p>
          </>
        )}
      </MotionDetails>
      <h3>从其他作品选原文</h3>
      <div className={styles.controls}>
        <Input
          aria-label="查找参考作品"
          value={term}
          placeholder="书名或作者"
          onChange={(e) => {
            setTerm(e.target.value)
            setBooks([])
            setBook(undefined)
            setResult(undefined)
          }}
        />
        <Button
          type="button"
          onClick={() =>
            run(
              () => agentApi.referenceBooks(term),
              (r) => {
                const found = r.books.filter((b) => b.id !== session.novelId)
                setBooks(found)
                if (!found.length) setNotice('没有匹配的其他作品。')
              },
            )
          }
        >
          查找作品
        </Button>
      </div>
      {books.map((b, index) => (
        <Button
          key={b.id}
          type="button"
          className={styles.result}
          style={{ animationDelay: getAdminTableRowStaggerDelay(index, books.length) + 'ms' }}
          variant={b.id === book?.id ? 'secondary' : 'ghost'}
          aria-pressed={book?.id === b.id}
          onClick={() => {
            setBook(b)
            setResult(undefined)
          }}
        >
          《{b.title}》 · {b.author}
        </Button>
      ))}
      {book && (
        <>
          <div className={styles.controls}>
            {Object.entries({ scenes: '人物', plot: '情节', style: '文风', lookup: '按章' }).map(([k, label]) => (
              <Button
                type="button"
                key={k}
                variant={mode === k ? 'default' : 'outline'}
                aria-pressed={mode === k}
                onClick={() => {
                  setMode(k)
                  setResult(undefined)
                }}
              >
                {label}
              </Button>
            ))}
          </div>
          {chapter ? (
            <Input
              type="number"
              min={1}
              max={100000}
              aria-label="目录序号"
              value={ordinal}
              onChange={(e) => {
                setOrdinal(e.target.value)
                setResult(undefined)
              }}
            />
          ) : (
            <>
              <Input
                aria-label="人物或铺垫"
                placeholder={mode === 'plot' ? '铺垫关键词' : '人物姓名'}
                value={query}
                maxLength={160}
                onChange={(e) => {
                  setQuery(e.target.value)
                  setResult(undefined)
                }}
              />
              <Input
                aria-label="关系或后果"
                placeholder={mode === 'plot' ? '后来揭示或结果' : '关系对象或处境，可留空'}
                value={related}
                maxLength={100}
                onChange={(e) => {
                  setRelated(e.target.value)
                  setResult(undefined)
                }}
              />
            </>
          )}
          <Button
            type="button"
            onClick={() =>
              run(
                () =>
                  action<{ sources: Hit[]; style?: string }>({
                    action: 'preview',
                    novelId: book.id,
                    mode,
                    query: chapter ? '' : query,
                    related: chapter ? '' : related,
                    ordinal: chapter ? Number(ordinal) : 0,
                  }),
                setResult,
              )
            }
          >
            查阅片段
          </Button>
        </>
      )}
      {result?.style && <p>{result.style}</p>}
      {result?.sources.length === 0 && <p>未找到原文，请换个词或指定目录序号。</p>}
      {!!result?.sources.length && (
        <>
          <Input aria-label="想借鉴的特点" placeholder="想借鉴什么，例如替人留台阶" value={keep} maxLength={400} onChange={(e) => setKeep(e.target.value)} />
          <Input aria-label="排除项" placeholder="不要带入什么" value={avoid} maxLength={400} onChange={(e) => setAvoid(e.target.value)} />
          {result.sources.map((hit, index) => (
            <article className={styles.result} key={hit.id} style={{ animationDelay: getAdminTableRowStaggerDelay(index, result.sources.length) + 'ms' }}>
              <strong>
                《{hit.book}》 · {hit.title}
              </strong>
              <p>{hit.excerpt}</p>
              <Button
                type="button"
                variant="outline"
                disabled={!keep.trim()}
                onClick={() =>
                  run(
                    () => action<{ reference: AgentWritingReference }>({ action: 'save', source: { ...hit, keep, avoid } }),
                    (r) => {
                      saved(r.reference)
                      setNotice('已保存到个人参考库。请核对下方已选参考。')
                    },
                  )
                }
              >
                保存并选用这段
              </Button>
            </article>
          ))}
        </>
      )}
      <div className={styles.feedback} role="status">
        {busy ? '正在读取…' : error || notice}
      </div>
    </fieldset>
  )
}
