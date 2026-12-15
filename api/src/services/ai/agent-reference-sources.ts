import type { AgentReferenceSource, AgentReferenceTarget, AgentSession } from '@shared/ai-agent'
import type { Db, DbClient } from '../../db/pool'
import { all } from '../../db/query'
import { novelVisibilitySql } from '../novel-visibility'
import { chapterEvidence, scopedEditableChapter } from './agent-retrieval'
import { durableChapterRevision } from '../chapter-write-revision'
import { generationContentRevision, getGeneration } from './generations'
import { AiError } from './client'
import { libraryReader, type Access } from './library-reading'

export async function referencePreview(db: Db, access: Access, session: AgentSession, body: Record<string, unknown>) {
  const { novelId, mode, query = '', related = '', ordinal = 0, offset = 0 } = body
  if (
    typeof novelId !== 'string' ||
    !novelId ||
    novelId === session.novelId ||
    novelId.length > 160 ||
    typeof mode !== 'string' ||
    !['lookup', 'scenes', 'plot', 'style'].includes(mode) ||
    typeof query !== 'string' ||
    query.length > 160 ||
    typeof related !== 'string' ||
    related.length > 100 ||
    !Number.isSafeInteger(ordinal) ||
    Number(ordinal) < 0 ||
    Number(ordinal) > 100000 ||
    !Number.isSafeInteger(offset) ||
    Number(offset) < 0 ||
    ((mode === 'plot' || mode === 'scenes' || (!ordinal && mode !== 'style')) && !query.trim())
  )
    throw new AiError('invalid', '请选择其他作品，填写关键词或目录序号', 422)
  const reader = libraryReader(db, access, [{ novelId, ordinal: 0 }], session.novelId)
  const result = await reader.execute('read_book', JSON.stringify({ novelId, mode, query, related, ordinal, offset }))
  if ('error' in result) throw new AiError('invalid', result.error || '请检查检索条件', 422)
  return { sources: reader.sources.filter((item) => item.kind === 'chapter'), style: 'style' in result ? result.style : undefined }
}

type SourceChapter = { id: string; novel_id: string; title: string; book: string; content: string; sort_order: number }
async function sourceChapters(db: DbClient, userId: string, ids: string[]) {
  if (!ids.length) return []
  return all<SourceChapter>(
    db,
    `SELECT c.id,c.novel_id,c.title,c.content,c.sort_order,n.title AS book FROM chapters c JOIN novels n ON n.id=c.novel_id
    JOIN users u ON u.id=$1 AND u.role IN ('admin','super_admin') AND u.status='active'
    WHERE c.id=ANY($2::text[]) AND ${novelVisibilitySql('$1')}`,
    [userId, ids],
  )
}

function sourceExcerpt(hit: SourceChapter | undefined, source: AgentReferenceSource) {
  if (!hit || hit.novel_id !== source.novelId) return
  const evidence = chapterEvidence(source, hit, source.offset)
  if (evidence.revision === source.revision && !/[\uDC00-\uDFFF]/u.test(evidence.excerpt[0] || '')) return evidence.excerpt.trim()
}

export async function sourceMaterial(db: DbClient, userId: string, book: string, source: AgentReferenceSource) {
  if (
    !source ||
    typeof source.novelId !== 'string' ||
    !source.novelId ||
    source.novelId.length > 160 ||
    source.novelId === book ||
    typeof source.chapterId !== 'string' ||
    !source.chapterId ||
    source.chapterId.length > 160 ||
    !Number.isSafeInteger(source.offset) ||
    source.offset < 0 ||
    typeof source.revision !== 'string' ||
    !/^[a-f0-9]{64}$/.test(source.revision) ||
    typeof source.keep !== 'string' ||
    !source.keep.trim() ||
    source.keep.length > 400 ||
    typeof source.avoid !== 'string' ||
    source.avoid.length > 400 ||
    (source.keep + source.avoid).includes('\0')
  )
    throw new AiError('invalid', '请核对跨书来源、借鉴与排除项', 422)
  const [hit] = await sourceChapters(db, userId, [source.chapterId])
  const content = sourceExcerpt(hit, source)
  if (!hit || !content) throw new AiError('conflict', '原章已变化或不可用，请重新查阅', 409)
  return {
    title: Array.from('《' + hit.book + '》 · ' + hit.title)
      .slice(0, 50)
      .join(''),
    tags: ['跨书原文'],
    content,
    usage: '借鉴 ' + source.keep.trim() + (source.avoid.trim() ? '\n排除 ' + source.avoid.trim() : ''),
  }
}

export async function currentSourceIds(
  db: DbClient,
  userId: string,
  book: string,
  rows: { id: string; source?: AgentReferenceSource | null; content: string }[],
) {
  const chapters = await sourceChapters(
    db,
    userId,
    rows.flatMap((row) => (row.source ? [row.source.chapterId] : [])),
  )
  const valid = new Set<string>()
  for (const row of rows) {
    const source = row.source
    if (!source || source.novelId === book) continue
    const hit = chapters.find((item) => item.id === source.chapterId)
    if (sourceExcerpt(hit, source) === row.content) valid.add(row.id)
  }
  return valid
}

type Scope = Pick<AgentSession, 'id' | 'novelId' | 'afterChapterId'>
export async function referenceTargets(db: DbClient, userId: string, session: Scope, query: string) {
  const term = query.trim().slice(0, 100)
  const chapters = await all<{ id: string; title: string; sort_order: number }>(
    db,
    `SELECT c.id,c.title,c.sort_order FROM chapters c WHERE c.novel_id=$1 AND (EXISTS(
      SELECT 1 FROM chapters a WHERE a.novel_id=c.novel_id AND a.id=$2 AND (c.sort_order,c.id)<=(a.sort_order,a.id))
      OR EXISTS(SELECT 1 FROM ai_agent_artifacts t WHERE t.session_id=$3 AND t.task_id=c.ai_task_id))
      AND (strpos(lower(c.title),lower($4))>0 OR c.sort_order::text=$4)
      ORDER BY c.sort_order DESC,c.id DESC LIMIT 20`,
    [session.novelId, session.afterChapterId, session.id, term],
  )
  const drafts = await all<{ id: string; title: string }>(
    db,
    `SELECT id,COALESCE(CASE WHEN params_json IS JSON THEN params_json::jsonb->>'draftTitle' END,'未命名草稿') AS title
    FROM ai_generations WHERE novel_id=$1 AND created_by=$2 AND status='draft' AND deleted_at=0 AND kind IN ('continue','write_chapter')
    AND (strpos(lower(COALESCE(CASE WHEN params_json IS JSON THEN params_json::jsonb->>'draftTitle' END,'未命名草稿')),lower($3))>0 OR strpos(left(result,120),$3)>0)
    ORDER BY created_at DESC,id DESC LIMIT 20`,
    [session.novelId, userId, term],
  )
  return [
    ...chapters.map((c) => ({ kind: 'chapter', id: c.id, title: '第' + c.sort_order + '章 · ' + c.title })),
    ...drafts.map((d) => ({ ...d, kind: 'draft' })),
  ]
}
export async function targetText(db: DbClient, userId: string, session: Scope, target: Pick<AgentReferenceTarget, 'kind' | 'id'>) {
  if (target.kind === 'chapter') {
    const chapter = await scopedEditableChapter(db, session, target.id)
    return {
      revision: durableChapterRevision(chapter.write_revision) ?? chapterEvidence(session, chapter).revision,
      content: chapter.content,
      title: chapter.title,
    }
  }
  const draft = await getGeneration(db, target.id)
  if (
    target.kind !== 'draft' ||
    !draft ||
    draft.created_by !== userId ||
    draft.novel_id !== session.novelId ||
    draft.deleted_at ||
    draft.status !== 'draft' ||
    !['continue', 'write_chapter'].includes(draft.kind)
  )
    throw new AiError('invalid', '草稿已变化或不属于当前作者与作品', 404)
  return { revision: generationContentRevision(draft.result), content: draft.result, title: '未发布草稿' }
}

export async function checkTarget(db: DbClient, userId: string, session: Scope, target: AgentReferenceTarget) {
  const text = await targetText(db, userId, session, target)
  if (text.revision !== target.revision) throw new AiError('conflict', '目标正文已变化，请重新选取', 409)
  const start = target.quote ? text.content.indexOf(target.quote) : 0
  if (target.quote && (start < 0 || text.content.indexOf(target.quote, start + 1) >= 0))
    throw new AiError('invalid', '请选取一段能在目标正文中唯一定位的原文', 422)
  return { ...text, start }
}
