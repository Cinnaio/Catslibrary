import type { LaunchPreview, LaunchCatalog } from '@shared/library-launch'
import { useState } from 'react'
import { Dialog } from '@/components/ui/dialog'
import { ReadingDialog } from '@/components/shared/ReadingDialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { request } from '@/lib/api'
import styles from './library-chat.module.css'
type Props = {
  buttonRef?: React.Ref<HTMLButtonElement>
  session: string
  workspaceId: string
  disabled: boolean
  enter: (novel: string, session: string) => void
}
const empty = { title: '', author: '', description: '', brief: '' }
export default function LibraryLaunch({ buttonRef, session, workspaceId, disabled, enter }: Props) {
  const [open, show] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, fail] = useState('')
  const [catalog, load] = useState<LaunchCatalog>()
  const [form, edit] = useState(empty)
  const [versions, select] = useState<Record<string, number>>({})
  const [preview, review] = useState<LaunchPreview>()
  const call = <T,>(action: string, extra: object = {}) =>
    request<T>('POST', '/ai/agent/library/sessions/' + session + '/launch', { workspaceId, action, ...extra }, true)
  async function run(action: 'list' | 'preview' | 'confirm' | 'open', token?: string) {
    if (busy) return
    setBusy(true)
    fail('')
    try {
      if (action === 'list') {
        review(undefined)
        select({})
        load(undefined)
        load(await call<LaunchCatalog>('list'))
      } else if (action === 'preview') {
        const picks = catalog?.options.filter((o) => versions[o.id]).map((o) => ({ id: o.id, revision: o.revision, version: versions[o.id] }))
        review(await call<LaunchPreview>('preview', { ...form, picks }))
      } else {
        const result = await call<{ session: { novelId: string; id: string } }>(action, { token })
        show(false)
        enter(result.session.novelId, result.session.id)
      }
    } catch (e) {
      fail(e instanceof Error ? e.message : '操作失败，请重试')
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <Button
        ref={buttonRef}
        variant="outline"
        disabled={disabled || busy}
        onClick={() => {
          show(true)
          void run('list')
        }}
      >
        从项目正式建书
      </Button>
      <Dialog
        open={open}
        onOpenChange={(v) => {
          if (!busy) show(v)
        }}
      >
        <ReadingDialog title={preview ? '确认建书内容' : '从项目正式建书'} description="原项目和讨论会保留。仅管理员可见，不发布章节。">
          <div className={styles.notebook}>
            {error && (
              <div role="alert">
                {error}{' '}
                <Button disabled={busy} onClick={() => void run('list')}>
                  重新选择资料
                </Button>
              </div>
            )}
            {busy && <p role="status">处理中…</p>}
            {preview ? (
              <>
                <article>
                  <strong>
                    《{preview.title}》 · {preview.author}
                  </strong>
                  <small>{preview.rating === 'restricted' ? '限制级' : '未分级'} · 仅管理员可见</small>
                  <p>{preview.description || '暂无简介'}</p>
                </article>
                {preview.warnings.map((w) => (
                  <p role="alert" key={w}>
                    {w}
                  </p>
                ))}
                {preview.brief && (
                  <article>
                    <strong>创作约定</strong>
                    <p>{preview.brief}</p>
                  </article>
                )}
                {preview.items.map((item, i) => (
                  <article key={i}>
                    <strong>
                      {item.destination} · {item.title} · 第 {item.revision} 版
                    </strong>
                    <p>{item.content}</p>
                    {item.usage && <small>{item.usage}</small>}
                  </article>
                ))}
                <div className={styles.row}>
                  <Button
                    variant="outline"
                    disabled={busy}
                    onClick={() => {
                      review(undefined)
                      fail('')
                    }}
                  >
                    返回修改
                  </Button>
                  <Button disabled={busy} onClick={() => void run('confirm', preview.token)}>
                    确认建书并进入作品助手
                  </Button>
                </div>
              </>
            ) : (
              catalog && (
                <>
                  {catalog.books.map((b) => (
                    <Button key={b.token} variant="outline" disabled={busy} onClick={() => void run('open', b.token)}>
                      继续创作《{b.title}》
                    </Button>
                  ))}
                  <label>
                    书名
                    <Input maxLength={100} value={form.title} onChange={(e) => edit({ ...form, title: e.target.value })} />
                  </label>
                  <label>
                    作者
                    <Input maxLength={100} value={form.author} onChange={(e) => edit({ ...form, author: e.target.value })} />
                  </label>
                  <label>
                    简介
                    <Textarea maxLength={2000} value={form.description} onChange={(e) => edit({ ...form, description: e.target.value })} />
                  </label>
                  <label>
                    补充创作约定
                    <Textarea maxLength={4000} value={form.brief} onChange={(e) => edit({ ...form, brief: e.target.value })} />
                  </label>
                  <small>只带入勾选项。已确定的设定写入创作约定，放不下的转为作品记忆。试写仅存草稿。长期项目参考按所选版本关联，改版或停用后停止引用。</small>
                  {catalog.options.map((o) => (
                    <article key={o.id}>
                      <label>
                        <input
                          type="checkbox"
                          checked={!!versions[o.id]}
                          onChange={(e) => select({ ...versions, [o.id]: e.target.checked ? o.revision : 0 })}
                        />{' '}
                        {o.kind} · {o.title}
                      </label>
                      {!!versions[o.id] && o.versions.length > 1 && (
                        <select aria-label={o.title + '版本'} value={versions[o.id]} onChange={(e) => select({ ...versions, [o.id]: Number(e.target.value) })}>
                          {o.versions.map((v) => (
                            <option key={v} value={v}>
                              第 {v} 版
                            </option>
                          ))}
                        </select>
                      )}
                    </article>
                  ))}
                  <Button
                    disabled={busy || !form.title.trim() || !form.author.trim() || (!form.brief.trim() && !Object.values(versions).some(Boolean))}
                    onClick={() => void run('preview')}
                  >
                    预览建书内容
                  </Button>
                </>
              )
            )}
          </div>
        </ReadingDialog>
      </Dialog>
    </>
  )
}
