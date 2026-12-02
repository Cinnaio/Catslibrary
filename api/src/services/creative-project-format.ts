import { HTTPException } from 'hono/http-exception'
import type { AgentChapterPlan, AgentOutlineChapter } from '@shared/ai-agent'
import type { StudioCard } from '@shared/ai-writing-studio'
import type { CoverLettering } from '@shared/cover-workspace'
import { parseOutlineChapters } from './ai/agent-outline'
import { parseChapterPlan } from './ai/agent-chapter-plan'
import { parseStudioCard } from './ai/agent-writing-studio'
import { parseCoverLettering } from './ai/cover-workspace'
import { AiError } from './ai/client'
import { validateWritingContentPreferences, type WritingContentPreferencesV1 } from './ai/writing-preferences'

type ProjectCover = { id: string; contentType: string; data: string; prompt: string; letteringBaseId?: string; lettering?: CoverLettering; editedFrom?: string }
type ProjectDraft = { id: string; sessionId: string | null; title: string; content: string; model: string;
  kind: 'continue' | 'write_chapter' | 'write_outline'; plan: AgentChapterPlan | null; afterChapterId: string;
  contentPreferences: WritingContentPreferencesV1 | null }
export interface CreativeProject {
  format: 'catslibrary-creative-project'
  version: 1
  book: { title: string; author: string; description: string; categories: string[]; status: string; contentRating: string }
  chapters: Array<{ id: string; title: string; content: string; order: number; wordCount: number }>
  outline: { revision: number; chapters: AgentOutlineChapter[] } | null
  brief: string
  agreements: Array<{ title: string; content: string }>
  sessions: Array<{ id: string; title: string; afterChapterId: string; plan: AgentChapterPlan | null;
    branches: Array<{ id: string; name: string; plan: AgentChapterPlan }> }>
  drafts: ProjectDraft[]
  cards: Array<{ sessionId: string | null; card: StudioCard }>
  currentCover: ProjectCover | null
  covers: ProjectCover[]
}

function invalid(message = '项目包内容无效'): never { throw new HTTPException(422, { message }) }
function record(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid()
  return value as Record<string, unknown>
}
function text(value: unknown, max: number, required = false) {
  if (typeof value !== 'string' || value.length > max || value.includes('\0') || (required && !value.trim())) return invalid()
  return value
}
function integer(value: unknown, min = 0, max = 2_147_483_647) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) return invalid()
  return value
}
function oneOf<T extends string>(value: unknown, values: readonly T[]): T {
  if (typeof value !== 'string' || !values.includes(value as T)) return invalid()
  return value as T
}
function id(value: unknown, optional = false) {
  if (optional && (value === '' || value == null)) return ''
  const key = text(value, 180, true)
  if (!/^[a-zA-Z0-9_-]+$/.test(key)) return invalid('项目包内的记录标识无效')
  return key
}
function list<T>(value: unknown, limit: number, parse: (item: unknown) => T): T[] {
  if (!Array.isArray(value) || value.length > limit) return invalid('项目包中的条目数超过限制')
  return value.map(parse)
}
function unique<T>(items: T[], key: (item: T) => string) {
  if (new Set(items.map(key)).size !== items.length) return invalid('项目包中有重复记录')
  return items
}

function plan(value: unknown): AgentChapterPlan | null {
  if (value == null) return null
  const row = record(value)
  const source = row.sourceOutline ? record(row.sourceOutline) : undefined
  const handoff = row.handoffSource ? record(row.handoffSource) : undefined
  const branch = row.sourceBranch ? record(row.sourceBranch) : undefined
  return { ...parseChapterPlan(row), version: 1, revision: integer(row.revision,1), updatedAt: 0,
    ...(source ? { sourceOutline: { chapterId:id(source.chapterId),revision:integer(source.revision,1) } } : {}),
    ...(handoff ? { handoffSource: { chapterId:id(handoff.chapterId),revision:text(handoff.revision,180,true) } } : {}),
    ...(branch ? { sourceBranch: { id:id(branch.id),name:text(branch.name,60,true) } } : {}) }
}

function cover(value: unknown): ProjectCover {
  const row = record(value)
  return { id: id(row.id), contentType: oneOf(row.contentType,['image/jpeg','image/png','image/webp','image/gif','image/avif']),
    data:text(row.data,7*1024*1024,true), prompt:text(row.prompt,100_000),
    ...(row.letteringBaseId && row.lettering ? { letteringBaseId:id(row.letteringBaseId),lettering:parseCoverLettering(row.lettering) } : {}),
    ...(row.editedFrom ? { editedFrom:id(row.editedFrom) } : {}) }
}

export function parseProject(value: unknown): CreativeProject {
  try {
    const row = record(value)
    if (row.format !== 'catslibrary-creative-project' || row.version !== 1) return invalid('这个项目包版本暂不支持')
    const book = record(row.book)
    const outline = row.outline == null ? null : record(row.outline)
    const sessions = unique(list(row.sessions,2000,input => {
      const item = record(input)
      return { id:id(item.id), title:text(item.title,200,true), afterChapterId:id(item.afterChapterId,true),plan:plan(item.plan),
        branches:unique(unique(list(item.branches,8,entry => {
          const branch = record(entry)
          return { id:id(branch.id),name:text(branch.name,60,true),plan:plan(branch.plan) || invalid() }
        }), branch => branch.id), branch => branch.name) }
    }), session => session.id)
    const sessionIds = new Set(sessions.map(session => session.id))
    const chapters = unique(list(row.chapters,20000,input => {
      const item = record(input)
      return { id:id(item.id),title:text(item.title,2000),content:text(item.content,4*1024*1024),order:integer(item.order,-2_147_483_648),wordCount:integer(item.wordCount) }
    }), chapter => chapter.id).sort((a,b) => a.order-b.order)
    return {
      format: 'catslibrary-creative-project', version: 1,
      book: { title:text(book.title,600,true),author:text(book.author,600),description:text(book.description,200_000),
        status:oneOf(book.status,['ongoing','completed','hiatus','unknown','']), categories:list(book.categories,256,item => text(item,200,true)),
        contentRating:oneOf(book.contentRating,['general','restricted','unknown']) },
      chapters, sessions, brief:text(row.brief,6000),
      outline: outline && { revision:integer(outline.revision,1),chapters:parseOutlineChapters(outline.chapters) },
      agreements:list(row.agreements,600,input => {
        const item = record(input)
        return { title:text(item.title,130,true),content:text(item.content,8000,true) }
      }),
      drafts:unique(list(row.drafts,3000,input => {
        const item = record(input)
        const sessionId = id(item.sessionId,true)
        if (sessionId && !sessionIds.has(sessionId)) return invalid('草稿对应的创作对话缺失')
        const preferences = item.contentPreferences === null ? null : validateWritingContentPreferences(item.contentPreferences).preferences
        if (preferences === undefined) return invalid('草稿的创作参数无效')
        return { id:id(item.id),sessionId:sessionId || null,title:text(item.title,2000),content:text(item.content,4*1024*1024),model:text(item.model,400),
          kind:oneOf(item.kind,['continue','write_chapter','write_outline'] as const),plan:plan(item.plan),afterChapterId:id(item.afterChapterId,true),
          contentPreferences:preferences }
      }), draft => draft.id),
      cards:unique(list(row.cards,4000,input => {
        const item = record(input), raw = record(item.card)
        const sessionId = id(item.sessionId,true)
        const parsed = parseStudioCard(raw)
        if (parsed.scope === 'personal' || (parsed.scope === 'session' ? !sessionIds.has(sessionId) : !!sessionId)) return invalid('写作资料范围无效')
        return { sessionId:sessionId || null,card: { ...parsed,id:id(raw.id),revision:integer(raw.revision,1),
          status:oneOf(raw.status,['active','proposed'] as const),origin:oneOf(raw.origin,['author','assistant'] as const),
          locked:raw.locked === true,createdAt:0,updatedAt:0 } }
      }), item => item.card.id),
      currentCover: row.currentCover == null ? null : cover(row.currentCover),
      covers:unique(list(row.covers,1000,cover),item => item.id),
    }
  } catch (error) {
    if (error instanceof AiError) throw new HTTPException(422,{ message:error.message })
    throw error
  }
}
