import type { Db, DbClient } from '../../db/pool'
import { all, first, withTx } from '../../db/query'
import { novelVisibilitySql } from '../novel-visibility'
import { AiError } from './client'
import { createAgentSession, getAgentSession } from './agent-store'
import { ownLibrary, runningLibraryTask } from './library-chat'
import type { Access } from './library-reading'

// Only public-to-this-reader, current exchanges can cross into a longer-lived writing context.
// Never import project notes, profile data, old revisions or raw chapter excerpts.
async function discussion(db: DbClient, user: string, source: string, target?: string) {
  return all<{ cursor: string; question: string; answer: string }>(db,
    `SELECT t.id::text AS cursor, left(t.question,600) AS question, left(t.answer,900) AS answer
     FROM ai_library_turns t JOIN ai_library_sessions l ON l.id=t.session_id
     WHERE l.id=$1 AND l.user_id=$2 AND t.answer IS NOT NULL AND NOT t.restricted
       AND t.review_state='' AND t.point_reviews='{}'::jsonb
       AND ($3::text IS NULL OR EXISTS (SELECT 1 FROM ai_agent_sessions s WHERE s.id=$3
         AND s.user_id=l.user_id AND s.library_session_id=l.id AND t.id=ANY(s.library_turn_ids)))
       AND NOT EXISTS (SELECT 1 FROM unnest(t.dependencies) d(id) WHERE NOT EXISTS (
         SELECT 1 FROM novels n WHERE n.id=d.id AND n.content_rating<>'restricted' AND ${novelVisibilitySql('$2')}))
       AND NOT EXISTS (SELECT 1 FROM jsonb_each(t.reference_versions) v WHERE NOT EXISTS (
         SELECT 1 FROM chapters c JOIN novels n ON n.id=c.novel_id
         WHERE v.key='chapter:'||c.id AND v.value=to_jsonb(c.write_revision)
           AND n.content_rating<>'restricted' AND ${novelVisibilitySql('$2')}))
     ORDER BY t.id DESC LIMIT 3`, [source, user, target ?? null])
}

export async function linkedDiscussion(db: DbClient, user: string, session: { id: string; librarySessionId?: string }) {
  if (!session.librarySessionId) return undefined
  return (await discussion(db, user, session.librarySessionId, session.id)).reverse()
}

export function connectLibrary(db: Db, access: Access, id: string, body: unknown) {
  const { novelId, afterChapterId = '', includeDiscussion, fallbackPreferences, inheritBookScale } = (body ?? {}) as Record<string, unknown>
  if (typeof novelId !== 'string' || !novelId || typeof afterChapterId !== 'string' || typeof includeDiscussion !== 'boolean')
    throw new AiError('invalid', '请确认作品、起点和讨论范围', 422)
  const user = access.userId
  return withTx(db, async query => {
    const tx = { query }
    const source = await ownLibrary(tx, user, id, true)
    if (await runningLibraryTask(tx, id)) throw new AiError('conflict', '请先等待书库回复结束', 409)
    if (!await first(tx, `SELECT 1 FROM novels n WHERE n.id=$1 AND ${novelVisibilitySql('$2')}
        AND ($3 OR n.content_rating<>'restricted') FOR SHARE`, [novelId, user, access.restricted]))
      throw new AiError('invalid', '作品不可用', 404)
    const existing = await first<{ id: string; novel_id: string; carries: boolean }>(tx,
      'SELECT id,novel_id,cardinality(library_turn_ids)>0 AS carries FROM ai_agent_sessions WHERE library_session_id=$1 AND user_id=$2', [id, user])
    if (existing) {
      if (existing.novel_id !== novelId) throw new AiError('conflict', '本对话已关联其他作品，请刷新', 409)
      if (!includeDiscussion && existing.carries) throw new AiError('conflict', '此前已带入讨论，请刷新查看原关联', 409)
      return getAgentSession(tx, user, existing.id)
    }
    const rows = includeDiscussion ? await discussion(tx, user, id) : []
    const session = await createAgentSession(tx, user, { novelId, afterChapterId, fallbackPreferences, inheritBookScale,
      contentPreferences: source.dialogSettings?.overrideScale ? source.dialogSettings.contentPreferences : undefined,
      brief: source.dialogSettings?.brief || undefined })
    await query(`UPDATE ai_agent_sessions SET library_session_id=$2,library_turn_ids=$3::bigint[],
      title=COALESCE(NULLIF(left($4,80),''),title) WHERE id=$1`, [session.id, id, rows.map(r => r.cursor), source.title])
    return getAgentSession(tx, user, session.id)
  })
}

export async function disconnectLibrary(db: Db, user: string, id: string, sessionId: unknown) {
  if (typeof sessionId !== 'string' || !sessionId) throw new AiError('invalid', '请选择关联的作品对话', 422)
  await withTx(db, async query => {
    const tx = { query }
    await ownLibrary(tx, user, id, true)
    const linked = await first<{ active_task_id: string }>(tx,
      'SELECT active_task_id FROM ai_agent_sessions WHERE user_id=$1 AND id=$2 AND library_session_id=$3 FOR UPDATE',
      [user, sessionId, id])
    if (!linked) throw new AiError('conflict', '关联已变化，请刷新对话', 409)
    if (await runningLibraryTask(tx, id) ||
        await first(tx, "SELECT 1 FROM ai_tasks WHERE id=$1 AND status IN ('queued','running')", [linked.active_task_id]))
      throw new AiError('conflict', '请等当前回复结束再解除关联', 409)
    await query("UPDATE ai_agent_sessions SET library_session_id=NULL,library_turn_ids='{}',updated_at=$1 WHERE id=$2",
      [Date.now(), sessionId])
  })
}
