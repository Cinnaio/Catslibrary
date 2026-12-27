import { conversationMode } from '../services/ai/agent-execution'
import { withProviderSnapshot } from '../services/ai/provider-snapshot'
import { getProviderPreset } from '../services/ai/provider-presets'
import { effectiveAgentPreferences, validateAgentPreferences } from '../services/ai/agent-scale'
import type { DialogSettings } from '../services/ai/library-chat'
import type { AgentEvidence } from '@shared/ai-agent'
import { inspirations, changeInspiration } from '../services/ai/library-inspirations'
import { connectLibrary, disconnectLibrary } from '../services/ai/library-conversation'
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
function textPreset(id: string) {
  if (!id) return undefined
  const preset = getProviderPreset(id)
  if (preset.scope !== 'text') throw new AiError('invalid', '请选择文本模型预设', 422)
  return { text: { baseUrl: preset.baseUrl, apiKey: preset.apiKey, model: preset.model } }
}

function dialogSettings(value: Partial<DialogSettings>): DialogSettings {
  const { providerPresetId = '', brief = '', overrideScale = false } = value
  if (typeof providerPresetId !== 'string' || typeof brief !== 'string' || brief.length > 4000 ||
      typeof overrideScale !== 'boolean' || !value.contentPreferences)
    throw new AiError('invalid', '请检查对话设置，创作约定最多 4000 字', 422)
  const checked = validateAgentPreferences(value.contentPreferences)
  if (!checked.preferences) throw new AiError('invalid', checked.error || '对话尺度无效', 422)
  textPreset(providerPresetId)
  return { providerPresetId, brief: brief.trim(), contentPreferences: checked.preferences, overrideScale }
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
  return c.json({ sessions, dialogSettingsAvailable: true, inspirationsAvailable: true, linkingAvailable: true, librarySearchAvailable: true, workspaces: await workspaces(getDb(), c.get('user').id) })
})
routes.post('/sessions', async (c) => {
  const id = newId('library')
  const body = await c.req.json().catch(() => null)
  const user = c.get('user').id
  const workspaceId = body?.workspaceId ? await checkWorkspace(getDb(), user, body.workspaceId) : null
  const settings = body?.fallbackPreferences ? dialogSettings({ contentPreferences: body.fallbackPreferences }) : null
  await run(getDb(), 'INSERT INTO ai_library_sessions(id,user_id,updated_at,workspace_id,dialog_settings) VALUES($1,$2,$3,$4,$5::jsonb)',
    [id, user, Date.now(), workspaceId, settings ? JSON.stringify(settings) : null])
  return c.json(await ownLibrary(getDb(), user, id), 201)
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
routes.post('/sessions/:id/disconnect', async c => {
  const body = await c.req.json().catch(() => null)
  await disconnectLibrary(getDb(), c.get('user').id, c.req.param('id'), body?.sessionId)
  return c.json({ ok: true })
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
  if (body?.dialogSettings) {
    const id = c.req.param('id'), user = c.get('user').id
    const saved = await withTx(getDb(), async query => {
      const current = await ownLibrary({ query }, user, id, true)
      if (body.expectedRevision !== current.settingsRevision || await runningLibraryTask({ query }, id))
        throw new AiError('conflict', '请等待回复结束或重新打开对话后再试', 409)
      const settings = dialogSettings(body.dialogSettings)
      await query('UPDATE ai_library_sessions SET dialog_settings=$2::jsonb,settings_revision=settings_revision+1 WHERE id=$1',
        [id, JSON.stringify(settings)])
      return ownLibrary({ query }, user, id)
    })
    return c.json(saved)
  }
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
  type Source = AgentEvidence & { number: number; book: string }
  const rows = await all<Speech & { pending: boolean; answer: string | null; sources: Source[] }>(
    db,
    `SELECT t.id::text AS cursor,t.task_id AS "taskId",t.request_id AS "requestId",t.question,t.selection,CASE WHEN ${visibleLibraryTurn('$4')} THEN t.answer ELSE '当前权限无法查看这条回复' END answer,
    COALESCE(a.status,CASE WHEN t.answer IS NULL THEN 'failed' ELSE 'completed' END) status,a.error,a.step,
    (SELECT COALESCE(sum(prompt_tokens+completion_tokens),0)::text FROM ai_usage WHERE task_id=t.task_id AND user_id=$3) tokens,
    COALESCE((SELECT jsonb_agg(s.value ORDER BY s.num) FROM jsonb_array_elements(t.sources) WITH ORDINALITY s(value,num)
     JOIN novels n ON n.id=s.value->>'novelId' WHERE ${visibleLibraryTurn('$4')} AND ${visibleNovelSql(c)} AND ($4 OR n.content_rating<>'restricted')),'[]') sources
    ,CASE WHEN ${visibleLibraryTurn('$4')} THEN t.material_log ELSE '[]'::jsonb END AS materials,
    CASE WHEN ${visibleLibraryTurn('$4')} THEN t.execution END AS execution,
    t.review_state AS reviewed,t.point_reviews, (t.answer IS NOT NULL AND t.review_state='' AND ${visibleLibraryTurn('$4')}) AS pending
    FROM ai_library_turns t LEFT JOIN ai_tasks a ON a.id=t.task_id AND a.user_id=$3
    WHERE t.session_id=$1 AND t.id<$2 ORDER BY t.id DESC LIMIT 21`,
    [id, before, userId, restricted],
  )
  // Resolve historical numbers only for follow-ups without their own numbering.
  // Query by cursor so a page boundary never changes which chapter a link opens.
  const missing = rows.slice(0, 20).filter(row => !row.sources.length && row.answer?.match(/\[\d{1,2}\]/u))
  if (missing.length) {
    const matches = await all<{ cursor: string; source: Source }>(db,
      `SELECT target.id::text AS cursor, s.value AS source FROM ai_library_turns target
       CROSS JOIN LATERAL (
         SELECT h.answer,h.sources,h.reference_versions,h.review_state,h.point_reviews,h.restricted,h.dependencies
         FROM ai_library_turns h WHERE h.session_id=target.session_id AND h.id<target.id
           AND h.answer IS NOT NULL ORDER BY h.id DESC LIMIT 9
       ) t
       CROSS JOIN LATERAL jsonb_array_elements(t.sources) s(value)
       JOIN novels n ON n.id=s.value->>'novelId'
       JOIN chapters ch ON ch.novel_id=n.id AND ch.id=s.value->>'chapterId'
       WHERE target.session_id=$1 AND target.id=ANY($2::bigint[]) AND target.sources='[]'::jsonb
         AND strpos(t.answer, '[' || (s.value->>'number') || ']') > 0
         AND strpos(target.answer, '[' || (s.value->>'number') || ']') > 0
         AND target.reference_versions @> t.reference_versions
         AND target.selection->>'useLibrary'='true' AND n.id=ANY(target.dependencies)
         AND t.reference_versions->('chapter:'||ch.id)=to_jsonb(ch.write_revision)
         AND t.review_state<>'saved' AND NOT EXISTS (SELECT 1 FROM jsonb_each_text(t.point_reviews) p WHERE p.value='saved')
         AND ${visibleLibraryTurn('$3')} AND ${visibleNovelSql(c)} AND ($3 OR n.content_rating<>'restricted')`,
      [id, missing.map(row => row.cursor), restricted])
    for (const row of missing) {
      const candidates = matches.filter(match => match.cursor === row.cursor).map(match => match.source)
      const numbers = new Set(candidates.map(source => source.number))
      for (const number of numbers) {
        const hits = candidates.filter(source => source.number === number)
        const first = hits[0]
        if (first && hits.every(source => source.id === first.id) && !row.sources.some(source => source.id === first.id)) {
          row.sources.push(first)
        }
      }
    }
  }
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
  const { dialogSettings: saved, settingsRevision } = await ownLibrary(db, a.userId, id)
  const settings = saved ? { ...saved, contentPreferences: effectiveAgentPreferences(saved.contentPreferences,
    a.restricted && b?.contentMode === 'adult') } : undefined
  return withProviderSnapshot(async () => {
    if (!isTextAiConfigured()) throw new AiError('disabled', '请先配置文本模型', 503)
    const reasoningMode = conversationMode(b?.reasoningMode)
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
      settingsRevision,
      b?.settingsRevision,
      reasoningMode,
    )
    if (turn.created)
      void replyLibrary(db, a, id, turn.taskId, selection, useLibrary, { ipAddress: clientIpFromContext(c), userAgent: c.req.header('User-Agent') }, settings, reasoningMode).catch((e) =>
        console.error('[library-chat]', e),
      )
    return c.json(turn, 202)
  }, textPreset(saved?.providerPresetId ?? ''))
})
export default routes
