import { visibleNovelSql } from '../services/novel-visibility'
/**
 * /api/chapters —— 章节列表/内容/创建/更新/删除（由 Novel-KV 平移）。
 */
import { Hono, type Context } from 'hono'
import { getDb } from '../db/pool'
import { all, first, run, withTx } from '../db/query'
import { rowToChapterFull, rowToChapterMeta } from '../db/mappers'
import { newId } from '../services/auth'
import { chapterWriteRevision } from '../services/chapter-write-revision'
import { lockChapterNovel, writeLockedChapter } from '../services/chapter-write'
import { simplifyChapterForSource } from '../services/zh-convert'
import { optionalUser, requireAdmin, type AuthEnv } from '../middlewares/auth'
import { contentPolicyHeaders, restrictedContentResponse, resolveContentAccess } from '../services/content-access'
import { idempotencyKeyFromRequest, withIdempotency } from '../services/idempotency'
import { checkContentRate } from '../services/content-rate-limit'
import { checkChapterProtection } from '../services/reading-access'
import { getReadingAccessSettings } from '../services/reading-access-settings'
import { isAdministrator } from '@shared/roles'
import { chapterIllustrationsRoutes } from './chapter-illustrations'
import { BOOK_SEARCH_MAX_QUERY } from '@shared/book-search'
import { parseSearchCursor, searchableChapterText, searchBook } from '../services/book-search'
import { inspectNovelChapters } from '../services/chapter-inspection'

export const chaptersRoutes = new Hono<AuthEnv>()
chaptersRoutes.route('/', chapterIllustrationsRoutes)

chaptersRoutes.get('/inspection', requireAdmin(), async (c) => {
  const novelId = c.req.query('novelId')?.trim()
  if (!novelId) return c.json({ error: '请选择作品' }, 400)
  const result = await inspectNovelChapters(getDb(), novelId, c.req.raw.signal)
  if (!result) return c.json({ error: '作品不存在' }, 404)
  return c.json(result, 200, contentPolicyHeaders())
})

// Keep the named route ahead of /:id. All snippets use the same visibility/access gate as chapter reads.
chaptersRoutes.get('/search', optionalUser(), async c => {
  const novelId = (c.req.query('novelId') || '').trim()
  const query = (c.req.query('q') || '').trim()
  const cursor = parseSearchCursor(c.req.query('cursor') || '')
  if (!novelId || !query || query.length > BOOK_SEARCH_MAX_QUERY || !cursor)
    return c.json({ error: `请输入 1–${BOOK_SEARCH_MAX_QUERY} 字的关键词和有效作品` }, 400)
  const db = getDb()
  const novel = await first<{ content_rating: string }>(db, `SELECT content_rating FROM novels WHERE id=$1 AND ${visibleNovelSql(c, 'novels')}`, [novelId])
  if (!novel) return c.json({ error: '作品不存在或不可访问' }, 404)
  if (novel.content_rating === 'restricted') {
    if (c.req.query('contentMode') === 'safe') return restrictedContentResponse(c, 'safe_mode')
    const access = await resolveContentAccess(c)
    if (!access.canViewRestricted) return restrictedContentResponse(c, access.reason)
  }
  const limited = await checkContentRate(c, 'book-search')
  if (limited) return limited
  return c.json(await searchBook(db, novelId, query, cursor, c.req.raw.signal), 200, contentPolicyHeaders())
})

// ---------- 列表 ----------

chaptersRoutes.get('/', optionalUser(), async (c) => {
  const db = getDb()
  const novelId = c.req.query('novelId')
  if (!novelId) return c.json({ error: 'novelId query parameter is required' }, 400)
  const novel = await first<{ id: string; content_rating: string }>(db, `SELECT id, content_rating FROM novels WHERE id = $1 AND ${visibleNovelSql(c, 'novels')}`, [novelId])
  if (!novel) return c.json({ error: 'Novel not found' }, 404)
  if (novel.content_rating === 'restricted') {
    if (c.req.query('contentMode') === 'safe') return restrictedContentResponse(c, 'safe_mode')
    const access = await resolveContentAccess(c)
    if (!access.canViewRestricted) return restrictedContentResponse(c, access.reason)
  }
  // 显式列，绝不 SELECT *：content 是整章正文，避免整本小说被拉走
  const rows = await all<Record<string, unknown>>(
    db,
    'SELECT id, novel_id, title, sort_order, word_count, source_url, created_at, search_revision FROM chapters WHERE novel_id = $1 ORDER BY sort_order, id',
    [novelId],
  )
  const chapters = rows.map(rowToChapterMeta).filter((ch) => ch !== null)
  return c.json({ chapters, novelId, total: chapters.length }, 200, contentPolicyHeaders())
})

// ---------- 创建 / 批量 / 维护（管理员） ----------

chaptersRoutes.post('/', requireAdmin(), async (c) => {
  const db = getDb()
  const body = await c.req.json().catch(() => ({}))
  if (body.action === 'batch-delete') return deleteChaptersBatch(c, db, body)
  if (body.chapters && Array.isArray(body.chapters)) return createChaptersBatch(c, db, body.novelId, body.chapters)
  return createChapter(c, db, body)
})

chaptersRoutes.delete('/', requireAdmin(), async (c) => {
  const db = getDb()
  const novelId = c.req.query('novelId')
  if (!novelId) return c.json({ error: 'novelId query parameter is required' }, 400)
  const deleted = await withTx(db, async q => {
    const tx = { query: q }
    if (!await lockChapterNovel(tx, novelId)) return 0
    const count = await run(tx, 'DELETE FROM chapters WHERE novel_id = $1', [novelId])
    await q('UPDATE novels SET chapter_count = 0, updated_at = $1 WHERE id = $2', [Date.now(), novelId])
    return count
  })
  return c.json({ success: true, deleted })
})

// ---------- 详情 / 更新 / 删除 ----------

async function readableChapter(c: Context<AuthEnv>, id: string, includeBody: boolean) {
  const policy = isAdministrator(c.get('user')?.role) ? undefined : await getReadingAccessSettings()
  const limited = await checkContentRate(c, 'chapter', policy)
  if (limited) return limited
  const db = getDb()
  if (!id || id.includes('/')) return c.json({ error: 'Invalid chapter ID' }, 400)
  const row = await first<Record<string, unknown>>(
    db,
    `SELECT ${includeBody ? 'c.*' : 'c.id, c.novel_id'}, n.content_rating
     FROM chapters c
     JOIN novels n ON n.id = c.novel_id
     WHERE c.id = $1 AND ${visibleNovelSql(c)}`,
    [id],
  )
  if (!row) return c.json({ error: 'Chapter not found' }, 404)
  if (row.content_rating === 'restricted') {
    if (c.req.query('contentMode') === 'safe') return restrictedContentResponse(c, 'safe_mode')
    const access = await resolveContentAccess(c)
    if (!access.canViewRestricted) return restrictedContentResponse(c, access.reason)
  }
  const protection = await checkChapterProtection(c, { chapterId: id, novelId: String(row.novel_id) }, policy)
  if (protection) return protection
  return row
}

async function readBodyHistory(c: Context<AuthEnv>, id: string, revision?: string) {
  if (!c.get('user')) return c.json({ error: '登录后可以查看章节版本' }, 401, contentPolicyHeaders())
  if (revision !== undefined && (!/^\d{1,16}$/.test(revision) || !Number.isSafeInteger(Number(revision))))
    return c.json({ error: '章节版本无效' }, 400, contentPolicyHeaders())
  const current = await readableChapter(c, id, false)
  if (current instanceof Response) return current
  const canReadRestricted = c.req.query('contentMode') !== 'safe' && (await resolveContentAccess(c)).canViewRestricted
  const includeBody = revision !== undefined
  const cursor = c.req.query('before')
  if (cursor !== undefined && (!/^\d{1,16}$/.test(cursor) || !Number.isSafeInteger(Number(cursor))))
    return c.json({ error: '章节版本游标无效' }, 400, contentPolicyHeaders())
  const rows = await all<{ revision: number; title: string; current: boolean; savedAt: number | null; replacedAt: number | null; body?: string }>(getDb(),
    `SELECT version AS revision,title,current,
       (extract(epoch from saved_at)*1000)::bigint AS "savedAt",
       (extract(epoch from replaced_at)*1000)::bigint AS "replacedAt"
       ${includeBody ? ',body' : ''}
     FROM (
       SELECT c.search_revision AS version,c.title,true AS current,c.content_saved_at AS saved_at,NULL::timestamptz AS replaced_at
         ${includeBody ? ',c.content AS body' : ''}
       FROM chapters c JOIN novels n ON n.id=c.novel_id
       WHERE c.id=$1 AND c.novel_id=$2 AND ${visibleNovelSql(c)} AND ($3 OR n.content_rating<>'restricted')
       UNION ALL
       SELECT h.content_revision,h.title,false,h.saved_at,h.replaced_at
         ${includeBody ? ',h.content' : ''}
       FROM chapter_body_versions h JOIN chapters c ON c.id=h.chapter_id AND c.novel_id=h.novel_id
       JOIN novels n ON n.id=c.novel_id
       WHERE h.chapter_id=$1 AND h.novel_id=$2 AND ${visibleNovelSql(c)}
         AND ($3 OR (n.content_rating<>'restricted' AND h.content_rating<>'restricted'))
     ) versions
     WHERE ${includeBody ? 'version=$4' : '($4::bigint IS NULL OR version<$4)'}
     ORDER BY version DESC LIMIT ${includeBody ? 1 : 51}`,
    [id, current.novel_id, canReadRestricted, revision ?? cursor ?? null])
  if (includeBody) {
    const row = rows[0]
    if (!row) return c.json({ error: '章节版本不存在或不可访问' }, 404, contentPolicyHeaders())
    const { body, ...version } = row
    return c.json({ version, content: body ?? '' }, 200, contentPolicyHeaders())
  }
  const items = rows.slice(0, 50)
  return c.json({ items, nextBefore: rows.length > 50 ? items.at(-1)?.revision ?? null : null }, 200, contentPolicyHeaders())
}

chaptersRoutes.get('/:id/history', optionalUser(), c => readBodyHistory(c, c.req.param('id')))
chaptersRoutes.get('/:id/history/:revision', optionalUser(), c => readBodyHistory(c, c.req.param('id'), c.req.param('revision')))

chaptersRoutes.get('/:id', optionalUser(), async c => {
  const row = await readableChapter(c, c.req.param('id'), true)
  if (row instanceof Response) return row
  const chapter = rowToChapterFull(row)!
  const revision = chapterWriteRevision(chapter, row.write_revision)
  // Native search navigation reads the exact same visible text used by the search service.
  if (c.req.query('format') === 'text') chapter.content = searchableChapterText(chapter.content)
  return c.json({ chapter: { ...chapter, revision, contentRevision: Number(row.search_revision || 0) } }, 200, contentPolicyHeaders())
})

chaptersRoutes.put('/:id', requireAdmin(), async (c) => {
  const db = getDb()
  const id = c.req.param('id')
  const body = await c.req.json().catch(() => null)
  if (typeof body?.baseRevision !== 'string' || !body.baseRevision) {
    return c.json({ error: '缺少章节版本，请更新客户端并重新读取章节后再保存', code: 'chapter_revision_required' }, 428)
  }

  return withTx(db, async (q) => {
    const tx = { query: q }
    const target = await first<{ novel_id: string }>(tx, 'SELECT novel_id FROM chapters WHERE id=$1', [id])
    if (!target || !await lockChapterNovel(tx, target.novel_id)) return c.json({ error: 'Chapter not found' }, 404)
    // Read and compare under the same row lock as the write.
    const { rows } = await q<Record<string, unknown>>('SELECT * FROM chapters WHERE id=$1 AND novel_id=$2 FOR UPDATE', [id, target.novel_id])
    const existing = rowToChapterFull(rows[0])
    if (!existing) return c.json({ error: 'Chapter not found' }, 404)
    if (body.baseRevision !== chapterWriteRevision(existing, rows[0]?.write_revision)) {
      return c.json({ error: '章节已被其他操作更新，本次未保存。当前草稿仍保留，请先备份草稿，再重新打开章节核对最新内容。', code: 'chapter_conflict' }, 409)
    }
    const novelId = body.novelId || existing.novelId
    if (novelId !== existing.novelId) return c.json({ error: 'Chapter does not belong to this novel' }, 400)
    const title = body.title ?? existing.title
    const content = body.content ?? existing.content
    const order = body.order ?? existing.order
    const sourceUrl = body.sourceUrl ?? existing.sourceUrl
    if (typeof title !== 'string' || typeof content !== 'string' || typeof sourceUrl !== 'string' || !Number.isSafeInteger(order)) {
      return c.json({ error: '章节字段无效' }, 400)
    }
    const updated = await writeLockedChapter(tx, id, novelId, { title, content, order, sourceUrl, editor: true })
    // 正文变化时由数据库触发器在同一事务内作废提要；标题更新不作废。
    const chapter = rowToChapterFull(updated)!
    return c.json({ chapter: { ...chapter, revision: chapterWriteRevision(chapter, updated.write_revision), contentRevision: Number(updated.search_revision || 0) } })
  })
})

chaptersRoutes.delete('/:id', requireAdmin(), async (c) => {
  const db = getDb()
  const id = c.req.param('id')
  const row = await first<{ novel_id: string }>(db, 'SELECT novel_id FROM chapters WHERE id = $1', [id])
  if (!row) return c.json({ error: 'Chapter not found' }, 404)
  const novelId = row.novel_id
  const now = Date.now()
  await withTx(db, async (q) => {
    if (!await lockChapterNovel({ query: q }, novelId)) return
    await q('DELETE FROM chapters WHERE id=$1 AND novel_id=$2', [id, novelId])
    await q('UPDATE novels SET chapter_count = (SELECT COUNT(*) FROM chapters WHERE novel_id = $1), updated_at = $2 WHERE id = $1', [novelId, now])
  })
  return c.json({ success: true })
})

// ---------- 内部辅助 ----------

async function createChapter(c: Context, db: ReturnType<typeof getDb>, body: any) {
  const novelId = body.novelId
  const title = body.title
  if (!novelId || !title) return c.json({ error: 'novelId and title are required' }, 400)

  const id = newId('ch')
  const now = Date.now()
  const sourceUrl = body.sourceUrl || ''
  const chapter = simplifyChapterForSource({ title, content: body.content || '', sourceUrl }, sourceUrl)
  const content = chapter.content || ''
  const order = body.order || 1
  const wordCount = content.replace(/<[^>]*>/g, '').length

  try {
    await withTx(db, async (q) => {
      await lockChapterNovel({ query: q }, novelId)
      await q(
        `INSERT INTO chapters (id, novel_id, title, content, sort_order, word_count, source_url, created_at, source_type)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $7='' THEN 'editor' ELSE 'import' END)`,
        [id, novelId, chapter.title, content, order, wordCount, sourceUrl, now],
      )
      await q('UPDATE novels SET chapter_count = (SELECT COUNT(*) FROM chapters WHERE novel_id = $1), updated_at = $2 WHERE id = $1', [novelId, now])
    })
  } catch (err) {
    // FK 违反（novel_id 不存在）→ 404；PG 错误码 23503
    const msg = (err as Error)?.message || ''
    if ((err as { code?: string })?.code === '23503' || /foreign key/i.test(msg)) {
      return c.json({ error: 'Novel not found' }, 404)
    }
    throw err
  }

  return c.json({ chapter: { id, novelId, title: chapter.title, content, order, wordCount, sourceUrl, createdAt: now } }, 201)
}

async function createChaptersBatch(c: Context, db: ReturnType<typeof getDb>, novelId: string, chaptersArr: unknown[]) {
  if (!novelId || !Array.isArray(chaptersArr) || chaptersArr.length === 0) {
    return c.json({ error: 'novelId and chapters array are required' }, 400)
  }
  const novel = await first<{ id: string }>(db, 'SELECT id FROM novels WHERE id = $1', [novelId])
  if (!novel) return c.json({ error: 'Novel not found' }, 404)

  const now = Date.now()
  const metas: Array<{ id: string; novelId: string; title: string; order: number; wordCount: number; sourceUrl: string; createdAt: number }> = []
  const inserts: Array<[string, unknown[]]> = []

  for (const ch of chaptersArr as Array<Record<string, unknown>>) {
    const id = newId('ch')
    const sourceUrl = String(ch.sourceUrl || '')
    const chapter = simplifyChapterForSource({ title: String(ch.title || ''), content: String(ch.content || ''), sourceUrl }, sourceUrl)
    const content = chapter.content || ''
    const order = Number(ch.order) || 1
    const wordCount = content.replace(/<[^>]*>/g, '').length
    metas.push({ id, novelId, title: chapter.title, order, wordCount, sourceUrl, createdAt: now })
    inserts.push([
      `INSERT INTO chapters (id, novel_id, title, content, sort_order, word_count, source_url, created_at, body_origin)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, '批量导入')`,
      [id, novelId, chapter.title, content, order, wordCount, sourceUrl, now],
    ])
  }

  await withTx(db, async (q) => {
    await lockChapterNovel({ query: q }, novelId)
    for (const [sql, p] of inserts) await q(sql, p)
    await q('UPDATE novels SET chapter_count = (SELECT COUNT(*) FROM chapters WHERE novel_id = $1), updated_at = $2 WHERE id = $1', [novelId, now])
  })

  const total = (await first<{ total: number }>(db, 'SELECT COUNT(*)::int AS total FROM chapters WHERE novel_id = $1', [novelId]))?.total || 0
  return c.json({ created: metas.length, chapterIds: metas.map((m) => m.id), totalChapters: total }, 201)
}

async function deleteChaptersBatch(c: Context, db: ReturnType<typeof getDb>, body: any) {
  const novelId = String(body.novelId || '').trim()
  const ids: string[] = Array.isArray(body.chapterIds) ? Array.from(new Set(body.chapterIds.map((id: unknown) => String(id || '').trim()).filter(Boolean))) : []
  if (!novelId || !ids.length) return c.json({ error: 'novelId and chapterIds are required' }, 400)
  const operationKey = idempotencyKeyFromRequest(c, body, ['operationId'])
  return withIdempotency(
    db,
    {
      scope: `chapters.batch-delete.${c.get('user').id}.${novelId}`,
      operationKey,
      payload: { action: 'batch-delete', novelId, chapterIds: ids },
      audit: { actorUserId: c.get('user').id, action: 'batch-delete-chapters', targetCount: ids.length },
    },
    async () => {
      const now = Date.now()
      await withTx(db, async (q) => {
        if (!await lockChapterNovel({ query: q }, novelId)) return
        await q(`DELETE FROM chapters WHERE novel_id = $1 AND id IN (${ids.map((_, i) => `$${i + 2}`).join(',')})`, [novelId, ...ids])
        await q('UPDATE novels SET chapter_count = (SELECT COUNT(*) FROM chapters WHERE novel_id = $1), updated_at = $2 WHERE id = $1', [novelId, now])
      })
      return c.json({ success: true, novelId, chapterIds: ids })
    },
  )
}
