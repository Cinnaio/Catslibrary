import type { Db } from '../../db/pool'
import { withTx } from '../../db/query'
import { newId } from '../auth'
import { applyContentRatingChange, CONTENT_RATING_RULE_VERSION } from '../content-rating-governance'
import { evaluateContentRatingRules, loadContentRatingRuleSet } from '../content-rating-rules'
import { createAgentSession, findAgentSession } from './agent-store'
import { validateAgentPreferences } from './agent-scale'
import { AiError } from './client'
import { ownLibrary, runningLibraryTask } from './library-chat'

const sections = { characters: '人物', world: '世界观', plot: '情节', preferences: '参考偏好' }
type Draft = Record<keyof typeof sections | 'title' | 'author', string>
export type LibraryProject = Draft & { revision: number; sessionId?: string; novelId?: string }

function brief(draft: Draft) {
  return (Object.keys(sections) as (keyof typeof sections)[])
    .filter((key) => draft[key])
    .map((key) => '【' + sections[key] + '】\n' + draft[key])
    .join('\n\n')
}

function parseDraft(value: unknown): Draft {
  const draft = { title: '', author: '', characters: '', world: '', plot: '', preferences: '' }
  for (const key of Object.keys(draft) as (keyof Draft)[]) {
    const field = (value as Record<string, unknown> | undefined)?.[key]
    if (typeof field !== 'string' || field.includes('\0') || field.length > (key === 'title' || key === 'author' ? 100 : 4000))
      throw new AiError('invalid', '请检查草案字段，书名和作者各限 100 字', 422)
    draft[key] = field.trim()
  }
  if (brief(draft).length > 4000) throw new AiError('invalid', '含栏目标题的创作约定最多 4000 字，请精简后保存', 422)
  return draft
}

export function changeLibraryProject(db: Db, user: string, id: string, input: unknown) {
  const { action, revision, draft, fallbackPreferences } = (input ?? {}) as Record<string, unknown>
  if (action !== 'save' && action !== 'confirm') throw new AiError('invalid', '请选择保存草案或确认建书', 422)
  return withTx(db, async (query) => {
    const tx = { query }
    const { project, dialogSettings } = await ownLibrary(tx, user, id, true)
    if (revision !== (project?.revision ?? 0)) throw new AiError('conflict', '草案已更新，请刷新后核对', 409)
    if (project?.sessionId) {
      if (action === 'save') throw new AiError('conflict', '已建书，请在作品助手中修改', 409)
      const session = await findAgentSession(tx, user, project.sessionId)
      if (!session) throw new AiError('conflict', '原创作对话或作品已删除，请在作品助手查看', 409)
      return { project, session }
    }
    if (await runningLibraryTask(tx, id)) throw new AiError('conflict', '请等本轮回复结束', 409)
    const now = Date.now()
    async function store(next: LibraryProject) {
      await query('UPDATE ai_library_sessions SET project=$2::jsonb, updated_at=$3 WHERE id=$1', [id, JSON.stringify(next), now])
      return next
    }
    if (action === 'save') return { project: await store({ ...parseDraft(draft), revision: (project?.revision ?? 0) + 1 }) }
    if (!project?.title || !project.author || !brief(project)) throw new AiError('invalid', '请先保存书名、作者和至少一项创作设定', 422)
    const novelId = newId('novel')
    const decision = evaluateContentRatingRules({ title: project.title, description: '', categories: [] }, await loadContentRatingRuleSet(query))
    await query(
      `INSERT INTO novels(id,title,author,status,content_rating,visibility,chapter_count,created_at,updated_at)
      VALUES($1,$2,$3,'ongoing',$4,'admin',0,$5,$5)`,
      [novelId, project.title, project.author, decision.rating, now],
    )
    await applyContentRatingChange(query, {
      novelId,
      rating: decision.rating,
      source: 'system',
      actorUserId: user,
      reason: '从书库对话创建作品时执行分级规则',
      evidence: decision.evidence,
      ruleVersion: decision.ruleVersion || CONTENT_RATING_RULE_VERSION,
      operationId: newId('rating-create'),
    })
    const scale = validateAgentPreferences(dialogSettings?.overrideScale ? dialogSettings.contentPreferences : fallbackPreferences)
    if (!scale.preferences) throw new AiError('invalid', scale.error || '请检查创作尺度', 422)
    await query('INSERT INTO ai_agent_book_settings(user_id,novel_id,brief,content_preferences) VALUES($1,$2,$3,$4)', [
      user,
      novelId,
      brief(project),
      JSON.stringify(scale.preferences),
    ])
    const session = await createAgentSession(tx, user, { novelId, brief: dialogSettings?.brief || undefined })
    return { project: await store({ ...project, novelId, sessionId: session.id }), session }
  })
}
