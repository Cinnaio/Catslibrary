import type { Db } from '../../db/pool'
import { first, withTx } from '../../db/query'
import { AiError } from './client'
import { appendAgentEvent, trackAgentArtifact } from './agent-store'
import { createAiTask } from './tasks'

export type ManuscriptResume = { sessionId: string; sourceId: string; revision: number; content: string }

export function readManuscript(db: Db, sessionId: string, taskId: string) {
  return first<{ content: string; revision: number; nextTaskId: string | null }>(db,
    'SELECT content,revision,next_task_id AS "nextTaskId" FROM ai_agent_manuscripts WHERE session_id=$1 AND task_id=$2',
    [sessionId, taskId])
}

// A task checkpoint is always the prefix, including any preceding manual continuation.
// The short task preview may be a sliding window and is never used to resume.
export function manuscriptWriter(db: Db, sessionId: string, taskId: string, prefix = '') {
  let text = prefix
  let saved = 0
  let writtenAt = 0
  async function save() {
    if (!text.trim() || text.length === saved) return
    await db.query(`INSERT INTO ai_agent_manuscripts(task_id,session_id,content,updated_at)
      SELECT t.id,s.id,$3,$4 FROM ai_tasks t JOIN ai_agent_sessions s ON s.user_id=t.user_id AND s.novel_id=t.novel_id
      WHERE t.id=$1 AND s.id=$2 AND t.status IN ('queued','running','failed','cancelled')
      ON CONFLICT(task_id) DO UPDATE SET content=excluded.content,updated_at=excluded.updated_at,
        revision=ai_agent_manuscripts.revision+1 WHERE ai_agent_manuscripts.next_task_id IS NULL`,
      [taskId, sessionId, text, Date.now()])
    saved = text.length
    writtenAt = Date.now()
  }
  return {
    save,
    async append(delta: string) {
      text += delta
      if (Date.now() - writtenAt >= 850) await save()
    },
  }
}

export async function startManuscriptTask(db: Db, input: Parameters<typeof createAiTask>[1], resume?: ManuscriptResume) {
  if (!resume) return createAiTask(db, input)
  return withTx(db, async query => {
    const tx = { query }
    const row = await first<{ revision: number; next_task_id: string | null }>(tx,
      'SELECT revision,next_task_id FROM ai_agent_manuscripts WHERE session_id=$1 AND task_id=$2 FOR UPDATE',
      [resume.sessionId, resume.sourceId])
    if (!row || row.revision !== resume.revision || row.next_task_id)
      throw new AiError('conflict', '稿件已更新或已接续，请刷新', 409)
    const task = await createAiTask(tx, input)
    await trackAgentArtifact(tx, resume.sessionId, task.id)
    await query('UPDATE ai_agent_manuscripts SET next_task_id=$2 WHERE task_id=$1', [resume.sourceId, task.id])
    await query('INSERT INTO ai_agent_manuscripts(task_id,session_id,content,updated_at) VALUES($1,$2,$3,$4)',
      [task.id, resume.sessionId, resume.content, Date.now()])
    await appendAgentEvent(tx, resume.sessionId, 'activity', '接续未完成稿', task.id,
      { artifactTaskId: task.id, tool: 'generate_draft' })
    return task
  })
}
