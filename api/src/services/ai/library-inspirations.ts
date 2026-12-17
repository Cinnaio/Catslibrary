import { createHash } from 'node:crypto'
import type { Db } from '../../db/pool'
import { all, first, withTx } from '../../db/query'
import { AiError } from './client'
import { checkWorkspace, workspaces } from './library-notebook'
import { noteKinds } from '@shared/library-notebook'

type Idea = { id: string; revision: number; title: string; category: string; content: string; origin: string }
const categories = ['人物', '情节', '世界观', '句子', '写作手法', '其他']
function field(value: unknown, max: number, required = true) {
  if (typeof value !== 'string' || value.includes('\0') || value.length > max || (required && !value.trim()))
    throw new AiError('invalid', '请核对必填内容和长度限制', 422)
  return value.trim()
}

export async function inspirations(db: Db, user: string) {
  const items = await all<Idea>(db, `SELECT id,revision,title,category,content,origin FROM ai_library_inspirations
    WHERE user_id=$1 ORDER BY updated_at DESC,id`, [user])
  return { items, workspaces: await workspaces(db, user) }
}

export async function changeInspiration(db: Db, user: string, input: unknown) {
  const b = (input ?? {}) as Record<string, unknown>
  const id = field(b.id, 64)
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(id)) throw new AiError('invalid', '收藏标识无效', 422)
  return withTx(db, async query => {
    const tx = { query }
    await query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [user])
    const old = await first<Idea>(tx, 'SELECT * FROM ai_library_inspirations WHERE user_id=$1 AND id=$2 FOR UPDATE', [user, id])
    if (!old && (b.action !== 'save' || b.revision !== 0)) throw new AiError('invalid', '找不到收藏', 404)
    const now = Date.now()
    if (b.action === 'save') {
      const title = field(b.title, 100), category = field(b.category, 20), content = field(b.content, 4000), origin = field(b.origin ?? '', 160, false)
      if (!categories.includes(category)) throw new AiError('invalid', '请选择灵感分类', 422)
      if (old && old.title === title && old.content === content && old.category === category && old.origin === origin)
        return { id, revision: old.revision }
      if ((old?.revision ?? 0) !== b.revision) throw new AiError('conflict', '收藏已变化，请重新打开后核对', 409)
      if (!old && await first(tx, 'SELECT 1 FROM ai_library_inspirations WHERE user_id=$1 OFFSET 199 LIMIT 1', [user]))
        throw new AiError('invalid', '个人灵感已达 200 条，请先整理', 422)
      await query(`INSERT INTO ai_library_inspirations(user_id,id,title,category,content,origin,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7)
        ON CONFLICT(user_id,id) DO UPDATE SET title=$3,category=$4,content=$5,origin=$6,updated_at=$7,revision=ai_library_inspirations.revision+1`,
        [user,id,title,category,content,origin,now])
      return { id, revision: (old?.revision ?? 0) + 1 }
    }
    if (!old || old.revision !== b.revision) throw new AiError('conflict', '收藏已变化，请重新打开后核对', 409)
    if (b.action === 'delete') {
      await query('DELETE FROM ai_library_inspirations WHERE user_id=$1 AND id=$2', [user,id])
      return { id }
    }
    if (b.action !== 'copy' || !noteKinds.some(kind => kind !== '参考' && kind === b.kind))
      throw new AiError('invalid', '请选择项目资料类型', 422)
    const workspace = await checkWorkspace(tx, user, b.workspaceId)
    // A lost receipt must not duplicate or overwrite the author's edited project copy.
    const note = 'note_' + createHash('sha256').update(JSON.stringify([user,workspace,id,old.revision,b.kind])).digest('hex').slice(0,32)
    if (await first(tx, 'SELECT 1 FROM ai_library_notes WHERE user_id=$1 AND workspace_id=$2 AND id=$3', [user,workspace,note]))
      return { id: note, existing: true }
    if (await first(tx, 'SELECT 1 FROM ai_library_notes WHERE user_id=$1 AND workspace_id=$2 OFFSET 99 LIMIT 1', [user,workspace]))
      throw new AiError('invalid', '项目资料已满，请先整理', 422)
    const data = JSON.stringify({ kind: b.kind, state: '待讨论', title: old.title, content: old.content, scope: '', avoid: '', expiresAt: 0 })
    await query('INSERT INTO ai_library_notes(id,user_id,workspace_id,data,revision,updated_at) VALUES($1,$2,$3,$4::jsonb,1,$5)', [note,user,workspace,data,now])
    await query('INSERT INTO ai_library_versions(note_id,revision,data,saved_at) VALUES($1,1,$2::jsonb,$3)', [note,data,now])
    return { id: note, existing: false }
  })
}
