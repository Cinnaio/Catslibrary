import { createHash } from 'node:crypto'
import { HTTPException } from 'hono/http-exception'
import sharp from 'sharp'
import { CREATIVE_PROJECT_MAX_BYTES, type CreativeProjectImportResult, type CreativeProjectPreview } from '@shared/creative-project'
import { isDefaultCoverSource } from '@shared/covers'
import type { AgentChapterPlan } from '@shared/ai-agent'
import type { StudioCard } from '@shared/ai-writing-studio'
import type { Db, DbClient } from '../db/pool'
import { all, first, withTx } from '../db/query'
import { safeJsonParse } from '../db/mappers'
import { newId } from './auth'
import { insertCoverCandidate, MAX_COVER_BYTES } from './covers'
import { parseChapterPlan } from './ai/agent-chapter-plan'
import { parseOutlineChapters } from './ai/agent-outline'
import { parseStudioCard } from './ai/agent-writing-studio'
import { createAiTask } from './ai/tasks'
import type { CoverLettering } from '@shared/cover-workspace'
import { saveGeneration, type GenerationRow } from './ai/generations'
import { agentDraftTitle } from './ai/agent-actions'
import { readFrozenWritingPublishMetadata } from './ai/writing-publish-policy'
import { parseProject, type CreativeProject } from './creative-project-format'

const formats: Record<string, string> = { jpeg:'image/jpeg', png:'image/png', webp:'image/webp', gif:'image/gif', heif:'image/avif' }
type CoverRow = { id: string; data: Buffer; contentType: string; prompt: string; metadata: string }
type DraftKind = CreativeProject['drafts'][number]['kind']

function coverEntry(row: CoverRow) {
  const metadata = safeJsonParse<Record<string, unknown>>(row.metadata, {}) || {}
  return { id: row.id, contentType: row.contentType, data: Buffer.from(row.data).toString('base64'), prompt: row.prompt,
    ...(typeof metadata.letteringBaseId === 'string' ? { letteringBaseId: metadata.letteringBaseId, lettering: metadata.lettering as CoverLettering } : {}),
    ...(typeof metadata.editedFrom === 'string' ? { editedFrom: metadata.editedFrom } : {}) }
}

export async function exportCreativeProject(db: Db, userId: string, novelId: string): Promise<CreativeProject> {
  return withTx(db, async query => {
    const tx = { query }
    await query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
    const book = await first<{ title: string; author: string; description: string; categories: string; status: string; contentRating: string }>(tx,
      'SELECT title,author,description,categories,status,content_rating AS "contentRating" FROM novels WHERE id=$1', [novelId])
    if (!book) throw new HTTPException(404, { message: '作品不存在' })
    const size = await first<{ bytes: number }>(tx, `SELECT
      COALESCE((SELECT sum(octet_length(content)+octet_length(title)+64) FROM chapters WHERE novel_id=$1),0)
      +COALESCE((SELECT sum(octet_length(result)) FROM ai_generations WHERE novel_id=$1 AND created_by=$2 AND status='draft' AND deleted_at=0),0)
      +COALESCE((SELECT octet_length(data)*4/3 FROM novel_covers WHERE novel_id=$1),0)
      +COALESCE((SELECT sum(octet_length(COALESCE(c.data,m.data))::bigint*4/3) FROM ai_cover_candidates c
        LEFT JOIN media_blobs m ON m.sha256=c.media_sha256 WHERE c.novel_id=$1),0) AS bytes`, [novelId,userId])
    if (Number(size?.bytes) > CREATIVE_PROJECT_MAX_BYTES) throw new HTTPException(413, { message: '作品内容超过项目包的大小限制' })
    const chapters = await all<CreativeProject['chapters'][number]>(tx,
      'SELECT id,title,content,sort_order AS "order",word_count AS "wordCount" FROM chapters WHERE novel_id=$1 ORDER BY sort_order,id', [novelId])
    const sessions = await all<Omit<CreativeProject['sessions'][number], 'branches'>>(tx, `SELECT id,title,after_chapter_id AS "afterChapterId",chapter_plan AS plan
      FROM ai_agent_sessions WHERE user_id=$1 AND novel_id=$2 ORDER BY created_at,id`, [userId,novelId])
    const branches = await all<CreativeProject['sessions'][number]['branches'][number] & { session_id: string }>(tx,
      `SELECT b.id,b.name,b.plan,b.session_id FROM ai_agent_plan_branches b JOIN ai_agent_sessions s ON s.id=b.session_id
        WHERE s.user_id=$1 AND s.novel_id=$2 ORDER BY b.created_at,b.id`, [userId,novelId])
    const draftRows = await all<GenerationRow & { session_id: string | null }>(tx,
      `SELECT g.*,s.id AS session_id FROM ai_generations g LEFT JOIN ai_agent_artifacts a ON a.task_id=g.generation_task_id
       LEFT JOIN ai_agent_sessions s ON s.id=a.session_id AND s.user_id=$1 AND s.novel_id=$2
       WHERE g.created_by=$1 AND g.novel_id=$2 AND g.status='draft' AND g.deleted_at=0
       AND g.kind IN ('continue','write_chapter','write_outline') ORDER BY g.created_at,g.id`, [userId,novelId])
    const outline = await first<CreativeProject['outline'] & object>(tx, 'SELECT revision,chapters FROM ai_agent_outlines WHERE user_id=$1 AND novel_id=$2', [userId,novelId])
    const settings = await first<{ brief: string }>(tx, 'SELECT brief FROM ai_agent_book_settings WHERE user_id=$1 AND novel_id=$2', [userId,novelId])
    const agreements = await all<{ title: string; content: string }>(tx, `SELECT title,content FROM ai_agent_memories
      WHERE user_id=$1 AND novel_id=$2 AND status='active' ORDER BY created_at,id`, [userId,novelId])
    const cards = await all<CreativeProject['cards'][number]>(tx, `SELECT session_id AS "sessionId",card FROM ai_writing_cards
      WHERE user_id=$1 AND novel_id=$2 AND status IN ('active','proposed') ORDER BY created_at,id`, [userId,novelId])
    const current = await first<CoverRow & { source: string }>(tx, `SELECT 'current' AS id,c.data,c.content_type AS "contentType",c.prompt,c.metadata,c.source
      FROM novel_covers c JOIN novels n ON n.id=c.novel_id WHERE c.novel_id=$1
      AND (c.source !~* '^https?://' OR c.source=n.cover_url)`, [novelId])
    const covers = await all<CoverRow>(tx, `SELECT c.id,COALESCE(c.data,m.data) AS data,c.content_type AS "contentType",c.prompt,c.metadata
      FROM ai_cover_candidates c LEFT JOIN media_blobs m ON m.sha256=c.media_sha256
      WHERE c.novel_id=$1 ORDER BY c.created_at,c.id`, [novelId])
    const validSessions = new Set(sessions.map(session => session.id))
    return {
      format: 'catslibrary-creative-project', version: 1, book: { ...book, categories: safeJsonParse(book.categories, []) },
      chapters, outline: outline || null, brief: settings?.brief || '', agreements,
      sessions: sessions.map(session => ({ ...session, branches: branches.filter(branch => branch.session_id === session.id)
        .map(({ id, name, plan }) => ({ id, name, plan })) })),
      cards,
      drafts: draftRows.map(draft => {
        const params = safeJsonParse<Record<string, unknown>>(draft.params_json, {})
        const metadata = readFrozenWritingPublishMetadata(draft.params_json)
        const sessionId = draft.session_id || (typeof params.agentSessionId === 'string' && validSessions.has(params.agentSessionId) ? params.agentSessionId : null)
        return { id: draft.id, sessionId, title: agentDraftTitle(draft), content: draft.result, model: draft.model,
          kind: draft.kind as DraftKind, plan: (params.agentChapterPlan as AgentChapterPlan | undefined) || null,
          afterChapterId: (params.agentAfterChapterId ?? (params.continuationSnapshot as { anchor?: {chapterId?: string} } | undefined)?.anchor?.chapterId ?? '') as string,
          contentPreferences: 'metadata' in metadata ? metadata.metadata.contentPreferences : null }
      }),
      currentCover: current && !isDefaultCoverSource(current.source) ? coverEntry(current) : null, covers: covers.map(coverEntry),
    }
  })
}

export function previewCreativeProject(project: CreativeProject, digest: string): CreativeProjectPreview {
  return { title: project.book.title, author: project.book.author, digest, counts: {
    chapters: project.chapters.length, outline: project.outline?.chapters.length || 0, drafts: project.drafts.length,
    branches: project.sessions.reduce((count, session) => count + session.branches.length, 0), cards: project.cards.length,
    agreements: project.agreements.length, covers: project.covers.length + (project.currentCover ? 1 : 0),
  } }
}

export async function readCreativeProject(bytes: Uint8Array) {
  if (bytes.byteLength > CREATIVE_PROJECT_MAX_BYTES) throw new HTTPException(413, { message: '项目包超过 48 MiB' })
  let raw: unknown
  try { raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) }
  catch { throw new HTTPException(422, { message: '请上传有效的单书创作项目包' }) }
  const project = parseProject(raw)
  for (const cover of [...project.covers, ...(project.currentCover ? [project.currentCover] : [])]) {
    try {
      const data = Buffer.from(cover.data, 'base64')
      if (!data.length || data.length > MAX_COVER_BYTES || data.toString('base64') !== cover.data) throw new Error()
      const info = await sharp(data, { limitInputPixels: 24_000_000 }).metadata()
      if (formats[info.format || ''] !== cover.contentType || !info.width || !info.height || info.width * info.height > 24_000_000)
        throw new Error()
    } catch { throw new HTTPException(422, { message: '项目包的封面图片格式或尺寸无效' }) }
  }
  return { project, digest: createHash('sha256').update(bytes).digest('hex') }
}

export async function restoreCreativeProject(db: Db, userId: string, operationId: string, digest: string, project: CreativeProject): Promise<CreativeProjectImportResult> {
  const now = Date.now()
  const title = project.book.title + '（创作副本）'
  return withTx(db, async query => {
    const tx = { query }
    const claimed = await query(`INSERT INTO creative_project_imports(user_id,operation_id,digest,created_at) VALUES($1,$2,$3,$4)
      ON CONFLICT(user_id,operation_id) DO NOTHING RETURNING operation_id`, [userId,operationId,digest,now])
    if (!claimed.rows.length) {
      const receipt = await first<{ digest: string; novel_id: string | null; title: string | null }>(tx,
        `SELECT i.digest,i.novel_id,n.title FROM creative_project_imports i LEFT JOIN novels n ON n.id=i.novel_id
         WHERE i.user_id=$1 AND i.operation_id=$2`, [userId,operationId])
      if (receipt?.digest !== digest) throw new HTTPException(409, { message: '同一次导入的文件已变化' })
      if (!receipt.novel_id) throw new HTTPException(409, { message: '上次导入的创作副本已删除' })
      return { novelId: receipt.novel_id, title: receipt.title || title }
    }
    const novelId = newId('novel')
    await query(`INSERT INTO novels(id,title,author,description,categories,status,content_rating,visibility,chapter_count,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,'admin',$8,$9,$9)`, [novelId,title,project.book.author,project.book.description,
      JSON.stringify(project.book.categories),project.book.status,project.book.contentRating,project.chapters.length,now])
    const chapterPrefix = newId('ch')
    const chapterIds = new Map(project.chapters.map((chapter,index) => [chapter.id,`${chapterPrefix}_${String(index).padStart(5,'0')}`]))
    await query(`INSERT INTO chapters(id,novel_id,title,content,sort_order,word_count,created_at,body_origin)
      SELECT x.id,$2,x.title,x.content,x."order",x.words,$3,'创作项目导入'
      FROM jsonb_to_recordset($1::jsonb) x(id text,title text,content text,"order" integer,words integer)`,
    [JSON.stringify(project.chapters.map(chapter => ({ ...chapter,id:chapterIds.get(chapter.id),words:chapter.wordCount }))),novelId,now])
    await restoreCreativeMaterial(tx, project, userId, novelId, chapterIds, now)
    await restoreProjectCovers(tx, project, novelId, now)
    await query('UPDATE creative_project_imports SET novel_id=$3 WHERE user_id=$1 AND operation_id=$2', [userId,operationId,novelId])
    return { novelId,title }
  })
}

async function restoreCreativeMaterial(tx: DbClient, project: CreativeProject, userId: string, novelId: string, chapterIds: Map<string,string>, now: number) {
  const { query } = tx
  const outline = project.outline && { revision: project.outline.revision, chapters: parseOutlineChapters(project.outline.chapters) }
  if (outline) await query('INSERT INTO ai_agent_outlines(user_id,novel_id,revision,chapters) VALUES($1,$2,$3,$4::jsonb)',
    [userId,novelId,outline.revision,JSON.stringify(outline.chapters)])
  if (project.brief) await query(`INSERT INTO ai_agent_book_settings(user_id,novel_id,brief,content_preferences)
    VALUES($1,$2,$3,'{}')`, [userId,novelId,project.brief])
  for (const memory of project.agreements) await query(`INSERT INTO ai_agent_memories(id,user_id,novel_id,title,content,status,created_at,updated_at)
    VALUES($1,$2,$3,$4,$5,'active',$6,$6)`, [newId('am'),userId,novelId,memory.title,memory.content,now])
  function copyPlan(plan: AgentChapterPlan | null, branchIds?: Map<string,string>) {
    if (!plan) return null
    const outlineSource = plan.sourceOutline && outline?.chapters.some(chapter => chapter.id === plan.sourceOutline?.chapterId) ? plan.sourceOutline : undefined
    const handoff = plan.handoffSource && chapterIds.get(plan.handoffSource.chapterId)
    const branch = plan.sourceBranch && branchIds?.get(plan.sourceBranch.id)
    return { ...parseChapterPlan(plan), version: 1, revision: plan.revision, updatedAt: now,
      ...(outlineSource ? { sourceOutline: outlineSource } : {}),
      ...(handoff && outlineSource ? { handoffSource: { chapterId: handoff, revision: plan.handoffSource!.revision } } : {}),
      ...(branch ? { sourceBranch: { id: branch, name: plan.sourceBranch!.name } } : {}) }
  }
  const sessions = new Map<string,string>()
  const latestChapterId = chapterIds.get(project.chapters.at(-1)?.id || '') || ''
  async function createSession(title: string, anchor: string, plan: unknown) {
    const id = newId('ag')
    await query(`INSERT INTO ai_agent_sessions(id,user_id,novel_id,title,after_chapter_id,chapter_plan,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,$7)`, [id,userId,novelId,title,anchor,JSON.stringify(plan),now])
    return id
  }
  for (const session of project.sessions) {
    const branchIds = new Map(session.branches.map(branch => [branch.id,newId('br')]))
    const id = await createSession(session.title, chapterIds.get(session.afterChapterId) || '', copyPlan(session.plan,branchIds))
    sessions.set(session.id,id)
    for (const branch of session.branches) await query(`INSERT INTO ai_agent_plan_branches(id,session_id,name,plan,source,created_at)
      VALUES($1,$2,$3,$4::jsonb,'saved',$5)`, [branchIds.get(branch.id),id,branch.name,JSON.stringify(copyPlan(branch.plan,branchIds)),now])
  }
  const detached = project.drafts.some(draft => !draft.sessionId || !sessions.has(draft.sessionId))
    ? await createSession('导入的草稿',latestChapterId,null) : ''
  const drafts = new Map<string,string>()
  for (const draft of project.drafts) {
    const sessionId = (draft.sessionId && sessions.get(draft.sessionId)) || detached
    const task = await createAiTask(tx, { userId,novelId,kind:draft.kind })
    await query("UPDATE ai_tasks SET status='completed',current=1,step='从项目包导入',finished_at=$2,updated_at=$2 WHERE id=$1",[task.id,now])
    await query('INSERT INTO ai_agent_artifacts(task_id,session_id,created_at) VALUES($1,$2,$3)', [task.id,sessionId,now])
    const copy = await saveGeneration(tx, { novelId,chapterId:'',prompt:'',kind:draft.kind,model:draft.model,result:draft.content,status:'draft',createdBy:userId,
      paramsJson: JSON.stringify({ taskId:task.id,draftTitle:draft.title,agentSessionId:sessionId,
        agentChapterPlan:copyPlan(draft.plan),agentAfterChapterId:chapterIds.get(draft.afterChapterId) || '',
        contentPreferences:draft.contentPreferences }) })
    drafts.set(draft.id,copy.id)
  }
  const cardIds = new Map(project.cards.map(({ card }) => [card.id,newId('card')]))
  for (const { sessionId,card } of project.cards) {
    const input = parseStudioCard(card)
    const ownerSession = sessionId ? sessions.get(sessionId) : null
    const evidence = input.evidence.flatMap(item => {
      const id = item.kind === 'chapter' ? chapterIds.get(item.id) : item.kind === 'draft' ? drafts.get(item.id) : item.kind === 'scene' ? cardIds.get(item.id) : undefined
      return id ? [{ ...item,id }] : []
    })
    const copy: StudioCard = { ...input,id:cardIds.get(card.id)!,revision:card.revision,status:card.status,
      locked:card.locked,origin:card.origin,evidence,createdAt:now,updatedAt:now }
    await query(`INSERT INTO ai_writing_cards(id,user_id,novel_id,session_id,kind,scope,status,revision,card,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$10)`,
    [copy.id,userId,novelId,ownerSession,copy.kind,copy.scope,copy.status,copy.revision,JSON.stringify(copy),now])
    await query('INSERT INTO ai_writing_card_versions(card_id,revision,card,created_at) VALUES($1,$2,$3::jsonb,$4)',
      [copy.id,copy.revision,JSON.stringify(copy),now])
  }
}

async function restoreProjectCovers(tx: DbClient, project: CreativeProject, novelId: string, now: number) {
  const coverIds = new Map<string,string>()
  for (const cover of project.covers) {
    const id = await insertCoverCandidate(tx,{ novelId,data:Buffer.from(cover.data,'base64'),contentType:cover.contentType,prompt:cover.prompt })
    coverIds.set(cover.id,id)
  }
  const metadata = (cover: CreativeProject['covers'][number]) => {
    const base = cover.letteringBaseId && coverIds.get(cover.letteringBaseId)
    const editedFrom = cover.editedFrom && coverIds.get(cover.editedFrom)
    return JSON.stringify({ ...(base && cover.lettering ? { letteringBaseId:base,lettering:cover.lettering } : {}), ...(editedFrom ? { editedFrom } : {}) })
  }
  for (const cover of project.covers) await tx.query('UPDATE ai_cover_candidates SET metadata=$2 WHERE id=$1',[coverIds.get(cover.id),metadata(cover)])
  const cover = project.currentCover
  if (cover) {
    await tx.query(`INSERT INTO novel_covers(novel_id,data,content_type,source,prompt,metadata,updated_at)
      VALUES($1,$2,$3,'project-import',$4,$5,$6)`, [novelId,Buffer.from(cover.data,'base64'),cover.contentType,cover.prompt,metadata(cover),now])
    await tx.query('UPDATE novels SET cover_url=$2 WHERE id=$1',[novelId,`/api/cover/${novelId}`])
  }
}
