import { visibleNovelSql } from '../services/novel-visibility'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { requireUser, type AuthEnv } from '../middlewares/auth'
import { getDb } from '../db/pool'
import { contentPolicyHeaders, restrictedContentResponse, resolveContentAccess } from '../services/content-access'
import { aggregateReading, type StatEvent } from '../services/reading-stats'
import { checkContentRate } from '../services/content-rate-limit'
import type { ReadingEvent, ReadingEventsResponse } from '@shared/reading-stats'

export const readingStatsRoutes = new Hono<AuthEnv>()
readingStatsRoutes.use('*', requireUser(), bodyLimit({ maxSize: 32 * 1024 }))
readingStatsRoutes.use('*', async (c, next) => {
  const limited = await checkContentRate(c, 'reading-stats')
  if (limited) return limited
  return next()
})
readingStatsRoutes.post('/events', async (c) => {
  const body = await c.req.json().catch(() => null)
  const submitted: unknown = body?.events
  if (!Array.isArray(submitted) || !submitted.length || submitted.length > 60)
    return c.json({ error: '每批必须提供 1 至 60 条阅读记录' }, 400)
  const userId = c.get('user').id
  if (body.userId !== userId) return c.json({ error: '账号已变化' }, 409)
  const access = await resolveContentAccess(c)
  if (c.req.query('contentMode') === 'adult' && !access.canViewRestricted) return restrictedContentResponse(c, access.reason)

  const now = Date.now()
  const submittedIds = new Set<string>()
  const events = submitted.filter((item): item is ReadingEvent => {
    if (!item || typeof item !== 'object') return false
    const event = item as Partial<ReadingEvent>
    if (typeof event.id === 'string') submittedIds.add(event.id)
    return [event.id, event.sessionId, event.novelId, event.chapterId].every((id) => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(id))
      && typeof event.start === 'number' && Number.isSafeInteger(event.start)
      && typeof event.end === 'number' && Number.isSafeInteger(event.end)
      && event.end > event.start && event.end - event.start <= 35000
      && event.start >= now - 7 * 86400000 && event.end <= now + 5000
  })
  const allowRestricted = access.canViewRestricted && c.req.query('contentMode') !== 'safe'
  const db = getDb()
  const chapterIds = [...new Set(events.map((e) => e.chapterId))]
  const { rows } = await db.query<{ id: string; novel_id: string; content_rating: string }>(
    `SELECT ch.id,ch.novel_id,n.content_rating FROM chapters ch JOIN novels n ON n.id=ch.novel_id
     WHERE ${visibleNovelSql(c)} AND ch.id=ANY($1::text[]) AND ($2 OR COALESCE(n.content_rating,'unknown')<>'restricted')`,
    [chapterIds, access.canViewRestricted],
  )
  const valid = new Map(rows.map((r) => [r.id, r]))
  // Keep accessible events hidden only by safe mode for a later retry.
  const deferredIds = new Set(events.filter(e => valid.get(e.chapterId)?.novel_id === e.novelId &&
    valid.get(e.chapterId)?.content_rating === 'restricted' && !allowRestricted).map(e => e.id))
  // Deleted/invisible/mismatched records can still drain without revealing their contents.
  const accepted = events
    .filter((e) => valid.get(e.chapterId)?.novel_id === e.novelId && (allowRestricted || valid.get(e.chapterId)?.content_rating !== 'restricted'))
    .map((e) => ({ ...e, contentRating: valid.get(e.chapterId)!.content_rating }))
  if (accepted.length) {
    await db.query(
      `INSERT INTO reading_stat_events(user_id,id,session_id,novel_id,chapter_id,started_at,ended_at,created_at,content_rating)
       SELECT $1, e->>'id', e->>'sessionId', e->>'novelId', e->>'chapterId',
              (e->>'start')::bigint,(e->>'end')::bigint,$3,e->>'contentRating'
       FROM jsonb_array_elements($2::jsonb) e ON CONFLICT(user_id,id) DO NOTHING`,
      [userId, JSON.stringify(accepted), now],
    )
  }
  const acceptedIds = new Set(accepted.map(event => event.id))
  const result: ReadingEventsResponse = {
    success: true,
    acceptedIds: [...acceptedIds],
    deferredIds: [...deferredIds].filter(id => !acceptedIds.has(id)),
    rejectedIds: [...submittedIds].filter(id => !acceptedIds.has(id) && !deferredIds.has(id)),
  }
  return c.json(result, 200, contentPolicyHeaders())
})
readingStatsRoutes.get('/', async (c) => {
  const now = Date.now()
  const start = Number(c.req.query('start') || 0),
    end = Math.min(Number(c.req.query('end') || now), now)
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || start > now)
    return c.json({ error: '请选择有效的日期范围' }, 400)
  const access = await resolveContentAccess(c)
  const allowed = access.canViewRestricted && c.req.query('contentMode') !== 'safe'
  const db = getDb(),
    userId = c.get('user').id
  const first = await db.query<{ first: string | null }>(
    `SELECT MIN(e.started_at) AS first FROM reading_stat_events e LEFT JOIN novels n ON n.id=e.novel_id
     WHERE (n.id IS NULL OR ${visibleNovelSql(c)}) AND e.user_id=$1 AND ($2 OR COALESCE(n.content_rating,e.content_rating,'unknown')<>'restricted')`,
    [userId, allowed],
  )
  const recordedSince = first.rows[0]?.first == null ? null : Number(first.rows[0].first)
  // Include full matching sessions for the 30s qualification, even at calendar boundaries.
  const { rows } = await db.query<StatEvent>(
    `SELECT e.id,e.session_id AS "sessionId",e.novel_id AS "novelId",e.chapter_id AS "chapterId",
      e.started_at AS start,e.ended_at AS end,COALESCE(n.title,'已删除作品') AS title,(n.id IS NOT NULL) AS available FROM reading_stat_events e LEFT JOIN novels n ON n.id=e.novel_id
     WHERE (n.id IS NULL OR ${visibleNovelSql(c)}) AND e.user_id=$1 AND ($4 OR COALESCE(n.content_rating,e.content_rating,'unknown')<>'restricted')
       AND e.session_id IN (SELECT session_id FROM reading_stat_events WHERE user_id=$1 AND ended_at>$2 AND started_at<$3)
     ORDER BY e.started_at`,
    [userId, start, end, allowed],
  )
  const events = rows.map((e) => ({ ...e, start: Number(e.start), end: Number(e.end) }))
  return c.json(aggregateReading(events, start || recordedSince || now, end, recordedSince), 200, contentPolicyHeaders())
})
