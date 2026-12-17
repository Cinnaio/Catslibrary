import { inspirations, changeInspiration } from '../services/ai/library-inspirations'
import { connectLibrary } from '../services/ai/library-conversation'
import { indexStatus, manageIndex } from '../services/ai/library-index'
import { searchLibrary } from '../services/ai/library-search'
import { launchLibrary } from '../services/ai/library-launch'
import { Hono, type Context } from 'hono'
import type { AuthEnv } from '../middlewares/auth'
import { getDb } from '../db/pool'
import { all, run, withTx } from '../db/query'
import { newId } from '../services/auth'
import { resolveContentAccess } from '../services/content-access'
import { visibleNovelSql } from '../services/novel-visibility'
import { AiError, isTextAiConfigured } from '../services/ai/client'
import { clientIpFromContext } from '../services/ai/audit-context'
import { cancelAiTask } from '../services/ai/tasks'
import { parsePlan, beginLibrary, ownLibrary, replyLibrary, runningLibraryTask } from '../services/ai/library-chat'
import { discussionPoint, visibleLibraryTurn, type Speech } from '../services/ai/library-discussion'
import { workspaces, checkWorkspace, notebook, mutateNotebook } from '../services/ai/library-notebook'
import { changeLibraryProject } from '../services/ai/library-project'
import { findBooks, parseSelection } from '../services/ai/library-reading'

async function access(c: Context<AuthEnv>) {
  return { userId: c.get('user').id, restricted: (await resolveContentAccess(c)).canViewRestricted }
}
const routes = new Hono<AuthEnv>()
routes.get('/index', async (c) => c.json(await indexStatus(getDb(), c.get('user').role === 'super_admin')))
routes.post('/index', async (c) => {
  if (c.get('user').role !== 'super_admin') throw new AiError('invalid', '仅超级管理员可更改全库索引', 403)
  const body = await c.req.json().catch(() => null)
  await manageIndex(getDb(), body?.action, body?.batchSize, body?.confirm, body?.budgetMiB)
  return c.json(await indexStatus(getDb(), true))
})
routes.post('/search', async (c) => {
  const body = await c.req.json().catch(() => null)
  return c.json(await searchLibrary(getDb(), await access(c), { query: body?.query, facet: body?.facet }))
})
routes.get('/books', async (c) => {
  const books = await findBooks(getDb(), await access(c), c.req.query('q') || '')
  return c.json({ books: books.map(({ id, title, author }) => ({ id, title, author })) })
})
routes.get('/inspirations', async c => c.json(await inspirations(getDb(), c.get('user').id)))
routes.post('/inspirations', async c => c.json(await changeInspiration(getDb(), c.get('user').id, await c.req.json().catch(() => null))))
routes.get('/sessions', async (c) => {
  const sessions = await all(getDb(), 'SELECT l.id,l.title,l.updated_at AS "updatedAt",l.workspace_id AS "workspaceId",s.id AS "linkedSessionId" FROM ai_library_sessions l LEFT JOIN ai_agent_sessions s ON s.library_session_id=l.id AND s.user_id=l.user_id WHERE l.user_id=$1 ORDER BY l.updated_at DESC,l.id', [
    c.get('user').id,
  ])
  return c.json({ sessions, inspirationsAvailable: true, linkingAvailable: true, librarySearchAvailable: true, workspaces: await workspaces(getDb(), c.get('user').id) })
})
routes.post('/sessions', async (c) => {
  const id = newId('library')
  const body = await c.req.json().catch(() => null)
  const user = c.get('user').id
  const workspaceId = body?.workspaceId ? await checkWorkspace(getDb(), user, body.workspaceId) : null
  await run(getDb(), 'INSERT INTO ai_library_sessions(id,user_id,updated_at,workspace_id) VALUES($1,$2,$3,$4)', [id, user, Date.now(), workspaceId])
  return c.json({ id, title: '', workspaceId }, 201)
})
routes.get('/sessions/:id/notebook', async (c) => {
  const a = await access(c),
    id = c.req.param('id')
  const owner = await ownLibrary(getDb(), a.userId, id)
  return c.json(await notebook(getDb(), a, id, owner.workspaceId))
})
routes.post('/sessions/:id/notebook', async (c) => {
  return c.json(await mutateNotebook(getDb(), await access(c), c.req.param('id'), await c.req.json().catch(() => null)))
})
routes.post('/sessions/:id/connect', async (c) => {
  const session = await connectLibrary(getDb(), await access(c), c.req.param('id'), await c.req.json().catch(() => null))
  return c.json({ session })
})

routes.post('/sessions/:id/launch', async (c) => {
  return c.json(await launchLibrary(getDb(), await access(c), c.req.param('id'), await c.req.json().catch(() => null)))
})

routes.post('/sessions/:id/project', async (c) => {
  const body = await c.req.json().catch(() => null)
  return c.json(await changeLibraryProject(getDb(), c.get('user').id, c.req.param('id'), body))
})
routes.patch('/sessions/:id', async (c) => {
  const body = await c.req.json().catch(() => null)
  if (body && Object.hasOwn(body, 'plan')) {
    const plan = parsePlan(body.plan)
    const id = c.req.param('id')
    await withTx(getDb(), async (query) => {
      await ownLibrary({ query }, c.get('user').id, id, true)
      if (await runningLibraryTask({ query }, id)) throw new AiError('conflict', '请等当前回复结束', 409)
      await query('UPDATE ai_library_sessions SET reference_plan=$2::jsonb,updated_at=$3 WHERE id=$1', [id, plan ? JSON.stringify(plan) : null, Date.now()])
    })
    return c.json({ plan })
  }
  const title = typeof body?.title === 'string' ? body.title.trim() : ''
  if (!title || title.length > 80) throw new AiError('invalid', '标题须为 1–80 字', 422)
  const id = c.req.param('id')
  if (!(await run(getDb(), 'UPDATE ai_library_sessions SET title=$3 WHERE user_id=$1 AND id=$2', [c.get('user').id, id, title])))
    throw new AiError('invalid', '找不到对话', 404)
  return c.json({ id, title })
})
routes.delete('/sessions/:id', async (c) => {
  const id = c.req.param('id')
  await withTx(getDb(), async (query) => {
    await ownLibrary({ query }, c.get('user').id, id, true)
    if (await runningLibraryTask({ query }, id)) throw new AiError('conflict', '请先停止当前回复', 409)
    await query('DELETE FROM ai_library_sessions WHERE id=$1', [id])
  })
  return c.json({ ok: true })
})
routes.get('/sessions/:id', async (c) => {
  const db = getDb(),
    id = c.req.param('id')
  const { userId, restricted } = await access(c)
  const session = await ownLibrary(db, userId, id)
  const before = c.req.query('before') || '9223372036854775807'
  if (!/^\d{1,18}$/.test(before) && before !== '9223372036854775807') throw new AiError('invalid', '页码无效', 422)
  const rows = await all<Speech & { pending: boolean }>(
    db,
    `SELECT t.id::text AS cursor,t.task_id AS "taskId",t.question,t.selection,CASE WHEN ${visibleLibraryTurn('$4')} THEN t.answer ELSE '当前权限无法查看这条回复' END answer,
    COALESCE(a.status,CASE WHEN t.answer IS NULL THEN 'failed' ELSE 'completed' END) status,a.error,a.step,
    (SELECT COALESCE(sum(prompt_tokens+completion_tokens),0)::text FROM ai_usage WHERE task_id=t.task_id AND user_id=$3) tokens,
    COALESCE((SELECT jsonb_agg(s.value ORDER BY s.num) FROM jsonb_array_elements(t.sources) WITH ORDINALITY s(value,num)
     JOIN novels n ON n.id=s.value->>'novelId' WHERE ${visibleLibraryTurn('$4')} AND ${visibleNovelSql(c)} AND ($4 OR n.content_rating<>'restricted')),'[]') sources
    ,CASE WHEN ${visibleLibraryTurn('$4')} THEN t.material_log ELSE '[]'::jsonb END AS materials,
    t.review_state AS reviewed,t.point_reviews, (t.answer IS NOT NULL AND t.review_state='' AND ${visibleLibraryTurn('$4')}) AS pending
    FROM ai_library_turns t LEFT JOIN ai_tasks a ON a.id=t.task_id AND a.user_id=$3
    WHERE t.session_id=$1 AND t.id<$2 ORDER BY t.id DESC LIMIT 21`,
    [id, before, userId, restricted],
  )
  const turns = rows
    .slice(0, 20)
    .reverse()
    .map((row) => {
      const { pending, reviewed: _reviewed, point_reviews: _pointReviews, ...turn } = row
      const hint = pending ? discussionPoint(row)?.label : undefined
      return { ...turn, hint: hint === '待解问题' ? undefined : hint }
    })
  return c.json({ session, turns, more: rows.length > 20 })
})
routes.post('/sessions/:id/cancel', async (c) => {
  const db = getDb(),
    id = c.req.param('id')
  await ownLibrary(db, c.get('user').id, id)
  const body = await c.req.json().catch(() => null)
  const active = await runningLibraryTask(db, id)
  if (active && active.task_id === body?.taskId) await cancelAiTask(db, active.task_id)
  return c.json({ ok: true })
})
routes.post('/sessions/:id/messages', async (c) => {
  const db = getDb(),
    id = c.req.param('id'),
    a = await access(c)
  const b = await c.req.json().catch(() => null)
  if (!isTextAiConfigured()) throw new AiError('disabled', '请先配置文本模型', 503)
  const useLibrary = b?.useLibrary !== false
  const selection = useLibrary ? parseSelection(b?.selection ?? []) : []
  const turn = await beginLibrary(
    db,
    a.userId,
    id,
    typeof b?.content === 'string' ? b.content.trim() : '',
    typeof b?.requestId === 'string' ? b.requestId : '',
    selection,
    useLibrary,
  )
  if (turn.created)
    void replyLibrary(db, a, id, turn.taskId, selection, useLibrary, { ipAddress: clientIpFromContext(c), userAgent: c.req.header('User-Agent') }).catch((e) =>
      console.error('[library-chat]', e),
    )
  return c.json(turn, 202)
})
export default routes
