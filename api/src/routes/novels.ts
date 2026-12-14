import { SourceCooldownError, SourceSessionError, SourceSuspendedError } from '../services/scraper/source-errors'
import { isAdministrator } from '@shared/roles'
import { exportFileName, exportNovels, parseExportIds } from '../services/novel-export'
import { CREATIVE_PROJECT_EXTENSION, CREATIVE_PROJECT_MAX_BYTES } from '@shared/creative-project'
import { exportCreativeProject, previewCreativeProject, readCreativeProject, restoreCreativeProject } from '../services/creative-project'
import { HTTPException } from 'hono/http-exception'
import { applyNovelVisibility, parseVisibilityInput, visibleNovelSql } from '../services/novel-visibility'
import { getPendingChapterCounts } from '../services/novel-update-summary'
/**
 * /api/novels —— 小说列表/创建/详情/更新/删除 + 管理维护动作（由 Novel-KV 平移）。
 */
import { Hono, type Context } from 'hono'
import { getDb, type DbClient } from '../db/pool'
import { all, first, run, withTx } from '../db/query'
import { NOVEL_DISPLAY_COLUMNS, novelToRow, rowToNovel, safeJsonParse, toContentRating, type NovelDisplayRow, type NovelRow } from '../db/mappers'
import { prefillUnknownContentRatings, undoPrefilledContentRatings } from '../services/content-rating'
import {
  applyContentRatingChange,
  CONTENT_RATING_RULE_VERSION,
  ContentRatingConflictError,
  evidenceForRatingRules,
} from '../services/content-rating-governance'
import { normalizeCategories } from '../services/categories'
import { evaluateContentRatingRules, loadContentRatingRuleSet, type ContentRatingRuleSet } from '../services/content-rating-rules'
import { cacheCoverForNovel } from '../services/covers'
import { newId } from '../services/auth'
import { simplifyNovelForSource } from '../services/zh-convert'
import { escapeLike } from '../services/text'
import { optionalUser, requireAdmin, requireUser, type AuthEnv } from '../middlewares/auth'
import { contentPolicyHeaders, restrictedContentResponse, resolveContentAccess } from '../services/content-access'
import { idempotencyKeyFromRequest, withIdempotency } from '../services/idempotency'
import { categoryAliases, canonicalCategory } from '@shared/category-aliases'
import { findUncollectedRankingEntry, readRankingBookCover, readRankingBookDetail, readSourceRankings } from '../services/source-rankings'
import { findSourceSearchBook, searchDiscoverySource, sourceSearchOptions, SOURCE_SEARCH_MAX_PAGE } from '../services/source-search'
import { checkContentRate } from '../services/content-rate-limit'

export const novelsRoutes = new Hono<AuthEnv>()
novelsRoutes.onError((error, c) => {
  if (error instanceof HTTPException) return c.json({ error: error.message }, error.status, contentPolicyHeaders())
  console.error('[novels]', error)
  return c.json({ error: '服务器内部错误' }, 500)
})
function presentNovel(c: Context<AuthEnv>, row: NovelDisplayRow) {
  return { ...rowToNovel(row)!, ...(isAdministrator(c.get('user')?.role) ? { visibilityRevision: row.visibility_revision || 0 } : {}) }
}

const SORT_FIELDS: Record<string, boolean> = {
  updated_at: true,
  created_at: true,
  title: true,
  author: true,
  categories: true,
  status: true,
  content_rating: true,
  chapter_count: true,
}
const SORT_ORDERS: Record<string, 'ASC' | 'DESC'> = { asc: 'ASC', desc: 'DESC' }

// 管理员导出：chapters 仅包含正式正文，AI 未发布草稿保存在 ai_generations。
novelsRoutes.post('/export', requireAdmin(), async (c) => {
  const body = await c.req.json().catch(() => null)
  const ids = parseExportIds(body?.novelIds)
  if (body.archive !== undefined && typeof body.archive !== 'boolean') return c.json({ error: 'archive 必须为布尔值' }, 422)
  if (body.includeCover !== undefined && typeof body.includeCover !== 'boolean') return c.json({ error: 'includeCover 必须为布尔值' }, 422)
  const result = await exportNovels(getDb(), ids, ids.length > 1 || body.archive === true, body.includeCover === true)
  return new Response(Buffer.from(result.data), {
    headers: {
      'Content-Type': result.contentType,
      'Content-Disposition': `attachment; filename="books.${result.contentType === 'application/zip' ? 'zip' : 'txt'}"; filename*=UTF-8''${encodeURIComponent(result.filename)}`,
      'Cache-Control': 'private, no-store',
      'Access-Control-Expose-Headers': 'Content-Disposition',
      'X-Content-Type-Options': 'nosniff',
    },
  })
})

novelsRoutes.post('/creative-project/export/:id', requireAdmin(), async (c) => {
  const project = await exportCreativeProject(getDb(),c.get('user').id,c.req.param('id'))
  const data = Buffer.from(JSON.stringify(project),'utf8')
  if (data.length > CREATIVE_PROJECT_MAX_BYTES) throw new HTTPException(413,{ message:'作品内容超过项目包的大小限制' })
  const filename = exportFileName(project.book.title) + CREATIVE_PROJECT_EXTENSION
  return new Response(data, { headers: { ...contentPolicyHeaders(),'Content-Type':'application/json',
    'Content-Disposition':`attachment; filename="book.catproject.json"; filename*=UTF-8''${encodeURIComponent(filename)}`,
    'Access-Control-Expose-Headers':'Content-Disposition','X-Content-Type-Options':'nosniff' } })
})

novelsRoutes.post('/creative-project/preview', requireAdmin(), async c => {
  const { project,digest } = await readCreativeProject(new Uint8Array(await c.req.arrayBuffer()))
  return c.json(previewCreativeProject(project,digest),200,contentPolicyHeaders())
})

novelsRoutes.post('/creative-project/import', requireAdmin(), async c => {
  const expected = c.req.query('digest') || ''
  const operationId = idempotencyKeyFromRequest(c,null)
  if (!operationId || !/^[a-f0-9]{64}$/.test(expected)) throw new HTTPException(422,{ message:'请先预览这个项目包' })
  const { project,digest } = await readCreativeProject(new Uint8Array(await c.req.arrayBuffer()))
  if (digest !== expected) throw new HTTPException(409,{ message:'文件与预览时不同，请重新预览' })
  const result = await restoreCreativeProject(getDb(),c.get('user').id,operationId,digest,project)
  return c.json(result,201,contentPolicyHeaders())
})

async function sourceBookAccess(c: Context<AuthEnv>) {
  const access = await resolveContentAccess(c)
  const mode = c.req.query('contentMode')
  return {
    visibilitySql: visibleNovelSql(c, 'n'),
    canViewRestricted: access.canViewRestricted && mode !== 'safe',
    includeUncollected: access.canViewRestricted && mode === 'adult',
  }
}

novelsRoutes.get('/source-rankings', optionalUser(), async (c) => {
  const rankings = await readSourceRankings(getDb(), {
    ...await sourceBookAccess(c), rankingId: c.req.query('ranking'), preview: c.req.query('preview') === '1',
  })
  return c.json(rankings, 200, contentPolicyHeaders())
})

novelsRoutes.get('/source-rankings/:resource{detail|cover}', optionalUser(), async (c) => {
  const db = getDb()
  const book = await findUncollectedRankingEntry(db, { ...await sourceBookAccess(c), rankingId: c.req.query('ranking'), entryKey: c.req.query('book') })
  if (!book) return c.json({ error: '该榜单作品不可用，请返回刷新榜单' }, 404, contentPolicyHeaders())
  return sourceBookResource(c, db, book)
})

novelsRoutes.get('/source-search/sources', requireUser(), (c) => c.json({ sources: sourceSearchOptions() }, 200, contentPolicyHeaders()))

novelsRoutes.get('/source-search', requireUser(), async (c) => {
  const headers = contentPolicyHeaders()
  const sourceId = c.req.query('source') || ''
  const query = (c.req.query('q') || '').trim()
  const type = c.req.query('type') || 'title'
  const page = Number(c.req.query('page') ?? '1')
  if (!query || query.length > 100 || (type !== 'title' && type !== 'author') ||
      !Number.isInteger(page) || page < 1 || page > SOURCE_SEARCH_MAX_PAGE) {
    return c.json({ error: '请输入 1–100 个字符并检查搜索条件' }, 400, headers)
  }
  const limited = await checkContentRate(c, 'source-search')
  if (limited) return limited
  const access = await sourceBookAccess(c)
  try {
    const result = await searchDiscoverySource(getDb(), { sourceId, query, type, page, userId: c.get('user').id }, access)
    if (!result) return c.json({ error: '该书源当前不可用' }, 404, headers)
    return c.json(result, 200, headers)
  } catch (err) {
    if (err instanceof SourceCooldownError) {
      const payload = err.response()
      c.header('Retry-After', String(payload.retryAfter))
      return c.json(payload, 429, headers)
    }
    if (err instanceof SourceSessionError) return c.json({ error: err instanceof SourceSuspendedError ? '书源持续受限，请联系管理员检查' : '书源授权不可用，请联系管理员检查' }, 503, headers)
    return c.json({ error: '暂时无法搜索该书源，请稍后重试' }, 502, headers)
  }
})

novelsRoutes.get('/source-search/:resource{detail|cover}', requireUser(), async (c) => {
  const db = getDb()
  const book = await findSourceSearchBook(db, c.req.query('book'), c.get('user').id, await sourceBookAccess(c))
  if (!book) return c.json({ error: '该作品资料已失效，请重新搜索' }, 404, contentPolicyHeaders())
  return sourceBookResource(c, db, book)
})

async function sourceBookResource(c: Context<AuthEnv>, db: ReturnType<typeof getDb>, book: Parameters<typeof readRankingBookDetail>[1]) {
  const headers = contentPolicyHeaders()
  const resource = c.req.param('resource')
  if (resource === 'detail') {
    try {
      return c.json(await readRankingBookDetail(db, book), 200, headers)
    } catch {
      return c.json({ error: '暂时无法读取源站作品资料，请稍后重试' }, 502, headers)
    }
  }
  const image = await readRankingBookCover(db, book).catch(() => null)
  if (!image) return c.json({ error: '源站暂未提供可用封面' }, 404, headers)
  return new Response(Buffer.from(image.data), { headers: { ...headers, 'Content-Type': image.contentType, 'X-Content-Type-Options': 'nosniff' } })
}

// ---------- 列表（公开） ----------

novelsRoutes.get('/', optionalUser(), async (c) => {
  const db = getDb()
  const access = await resolveContentAccess(c)
  // 书库的安全模式是列表筛选；管理员权限仍保留给后台与详情访问。
  // adult 仅表示希望查看，能否读取仍由服务端访问凭证决定。
  const canViewRestricted = access.canViewRestricted && c.req.query('contentMode') !== 'safe'
  const search = (c.req.query('search') || '').trim()
  const category = c.req.query('category') || ''
  // Keep the single-category contract; multiple labels are combined with AND.
  let selectedCategories: string[] = category ? [category] : []
  const rawCategories = c.req.query('categories')
  if (rawCategories !== undefined) {
    let parsed: unknown
    try {
      parsed = JSON.parse(rawCategories)
    } catch {
      return c.json({ error: 'categories 必须为标签字符串数组' }, 400)
    }
    if (!Array.isArray(parsed) || parsed.length > 64 || parsed.some((tag) => typeof tag !== 'string' || !tag.trim() || tag.length > 100)) {
      return c.json({ error: 'categories 必须为最多64项的非空标签字符串数组' }, 400)
    }
    selectedCategories.push(...parsed)
  }
  selectedCategories = [...new Set(selectedCategories.map(canonicalCategory))]
  const status = c.req.query('status') || ''
  // 必须区分「未传参」与「显式传 unknown」：前者不筛选，后者是「仅看未标注」。
  // 若这里直接用 toContentRating()，缺省会被归一成 'unknown' 从而变成强制筛选。
  const rawContentRating = (c.req.query('contentRating') || '').trim()
  const contentRating = rawContentRating === 'general' || rawContentRating === 'restricted' || rawContentRating === 'unknown' ? rawContentRating : ''
  const quality = c.req.query('quality') || ''
  let page = Number.parseInt(c.req.query('page') || '1', 10) || 1
  const limit = Math.min(Number.parseInt(c.req.query('limit') || '50', 10) || 50, 100)

  const sort = SORT_FIELDS[c.req.query('sort') || ''] ? c.req.query('sort')! : 'updated_at'
  const order = SORT_ORDERS[c.req.query('order') || ''] || 'DESC'

  const conditions: string[] = [visibleNovelSql(c, 'novels')]
  const params: unknown[] = []
  if (search) {
    // 用户输入的 % / _ 按字面匹配；trigram 索引（011 迁移）加速三列 %LIKE%
    const like = `%${escapeLike(search)}%`
    conditions.push('(title LIKE $1 OR author LIKE $2 OR description LIKE $3)')
    params.push(like, like, like)
  }
  for (const selectedCategory of selectedCategories) {
    const matches = categoryAliases(selectedCategory).map((alias) => {
      params.push(`%"${escapeLike(alias)}"%`)
      return `categories LIKE $${params.length}`
    })
    conditions.push(`(${matches.join(' OR ')})`)
  }
  const visibility = c.req.query('visibility')
  if (visibility && ['public', 'admin', 'selected'].includes(visibility)) {
    params.push(visibility)
    conditions.push(`visibility = $${params.length}`)
  }
  if (status) {
    params.push(status)
    conditions.push(`status = $${params.length}`)
  }
  if (!canViewRestricted) conditions.push("COALESCE(content_rating, 'unknown') <> 'restricted'")
  // contentRating=unknown 是「仅看未标注」筛选；支撑人工标注作业台。
  if (contentRating) {
    params.push(contentRating)
    conditions.push(`content_rating = $${params.length}`)
  }
  if (quality === 'uncategorized') conditions.push("(categories = '[]' OR categories = '' OR categories IS NULL)")
  if (quality === 'missing_cover') {
    conditions.push("NULLIF(TRIM(cover_url), '') IS NULL AND NOT EXISTS (SELECT 1 FROM novel_covers WHERE novel_covers.novel_id = novels.id)")
  }
  if (quality === 'missing_description') conditions.push("NULLIF(TRIM(description), '') IS NULL")
  if (quality === 'stale_ongoing') {
    params.push(Date.now() - 30 * 86400000)
    conditions.push(`status = 'ongoing' AND updated_at < $${params.length}`)
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
  const count = await first<{ total: number }>(db, `SELECT COUNT(*)::int AS total FROM novels ${where}`, params)
  const total = count?.total || 0

  // 详情页管理入口按 ID 定位，使用与列表相同的筛选和稳定排序，避免同名书或后续页误定位。
  const locateNovelId = (c.req.query('locateNovelId') || '').trim()
  if (locateNovelId) {
    const target = await first<{ position: string }>(db,
      `SELECT position FROM (
         SELECT id, ROW_NUMBER() OVER (ORDER BY ${sort} ${order}, id ASC) AS position FROM novels ${where}
       ) ranked WHERE id = $${params.length + 1}`,
      [...params, locateNovelId],
    )
    if (target) page = Math.floor((Number(target.position) - 1) / limit) + 1
  }
  const offset = (page - 1) * limit

  const { rows } = await db.query<NovelDisplayRow>(
    `SELECT ${NOVEL_DISPLAY_COLUMNS} FROM novels ${where} ORDER BY ${sort} ${order}, id ASC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, offset],
  )
  const pendingCounts = await getPendingChapterCounts(db, rows.map(row => row.id))
  const novels = rows.map(row => ({ ...presentNovel(c, row), ...pendingCounts.get(row.id) }))

  // 书库筛选用标准标签选项（管理列表用 includeCategories=0 走 /api/categories）
  let availableCategories: string[] = []
  if (c.req.query('includeCategories') !== '0') {
    availableCategories = await loadAvailableCategories(db, canViewRestricted, visibleNovelSql(c, 'novels'))
  }

  // 标注进度：让「还剩多少没判」成为可见数字，否则几百本书里挑未标注的无法作业。
  const progressRows = await all<{ content_rating: string; count: number }>(
    db,
    canViewRestricted
      ? `SELECT content_rating, COUNT(*)::int AS count FROM novels WHERE ${visibleNovelSql(c, 'novels')} GROUP BY content_rating`
      : `SELECT content_rating, COUNT(*)::int AS count FROM novels WHERE COALESCE(content_rating, 'unknown') <> 'restricted' AND ${visibleNovelSql(c, 'novels')} GROUP BY content_rating`,
  )
  const hiddenRestricted =
    !canViewRestricted && !!(await first<{ exists: boolean }>(db, `SELECT EXISTS (SELECT 1 FROM novels WHERE content_rating = 'restricted' AND ${visibleNovelSql(c, 'novels')}) AS exists`))?.exists
  const ratingCounts = { general: 0, restricted: 0, unknown: 0 }
  for (const r of progressRows) {
    ratingCounts[toContentRating(r.content_rating)] += Number(r.count) || 0
  }

  return c.json(
    {
      novels,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      hasMore: offset + limit < total,
      availableCategories,
      ratingCounts,
      hiddenRestricted,
    },
    200,
    contentPolicyHeaders(),
  )
})

// ---------- 创建 + 管理维护动作（管理员） ----------

novelsRoutes.post('/', requireAdmin(), async (c) => {
  const db = getDb()
  const body = await c.req.json().catch(() => ({}))
  if (body.action === 'normalize-categories') return normalizeAllCategories(c, db)
  if (body.action === 'normalize-categories-undo') return undoNormalizeCategories(c, db, body.changes)
  if (body.action === 'replace-category') return replaceCategory(c, db, body)
  if (body.action === 'batch-delete') return batchDeleteNovels(c, db, body)
  if (body.action === 'prefill-content-rating') return prefillContentRating(c, db, body)
  if (body.action === 'undo-prefill-content-rating') return undoPrefillContentRating(c, db, body)
  return createNovel(c, db, body)
})

// Grants and their history are administrator-only; ordinary readers never receive the recipient list.
novelsRoutes.get('/:id/visibility', requireAdmin(), async (c) => {
  const db = getDb(), id = c.req.param('id')
  const row = await first<NovelRow>(db, 'SELECT * FROM novels WHERE id=$1', [id])
  if (!row) return c.json({ error: 'Novel not found' }, 404, contentPolicyHeaders())
  const users = await all<{ id: string; username: string; displayName: string; status: string }>(db,
    `SELECT u.id,u.username,u.display_name AS "displayName",u.status FROM novel_access_grants g JOIN users u ON u.id=g.user_id WHERE g.novel_id=$1 ORDER BY u.username,u.id`, [id])
  const audit = await all<Record<string, unknown>>(db,
    `SELECT a.previous_visibility AS "previousVisibility",a.visibility,a.previous_user_ids AS "previousUserIds",a.user_ids AS "userIds",
      a.revision,a.created_at AS "createdAt",a.actor_user_id AS "actorUserId",COALESCE(u.display_name,u.username,'') AS "actorName"
      FROM novel_visibility_audit a LEFT JOIN users u ON u.id=a.actor_user_id WHERE a.novel_id=$1 ORDER BY a.revision DESC LIMIT 30`, [id])
  return c.json({ visibility: row.visibility, revision: row.visibility_revision, users, audit }, 200, contentPolicyHeaders())
})

// ---------- 详情 / 更新 / 删除 ----------

novelsRoutes.get('/:id', optionalUser(), async (c) => {
  const db = getDb()
  const id = c.req.param('id')
  if (!id || id.includes('/')) return c.json({ error: 'Invalid novel ID' }, 400)
  const row = await first<NovelDisplayRow>(db, `SELECT ${NOVEL_DISPLAY_COLUMNS} FROM novels WHERE id = $1 AND ${visibleNovelSql(c, 'novels')}`, [id])
  if (!row) return c.json({ error: 'Novel not found' }, 404)
  if (row.content_rating === 'restricted') {
    const access = await resolveContentAccess(c)
    if (!access.canViewRestricted) return restrictedContentResponse(c, access.reason)
  }
  return c.json({ novel: { ...presentNovel(c, row), ...(await getPendingChapterCounts(db, [id])).get(id) } }, 200, contentPolicyHeaders())
})

novelsRoutes.put('/:id', requireAdmin(), async (c) => {
  const db = getDb()
  const id = c.req.param('id')
  const body = await c.req.json().catch(() => ({}))
  const visibilityInput = parseVisibilityInput(body)
  if (body.contentRating !== undefined && (!Number.isInteger(body.contentRatingRevision) || body.contentRatingRevision < 0)) {
    return c.json({ error: '修改分级必须携带有效的 contentRatingRevision，请刷新后重试' }, 400)
  }
  let result: { novel: NonNullable<ReturnType<typeof rowToNovel>>; coverChanged: boolean } | null
  try {
    result = await withTx(db, async (q) => {
      const currentResult = await q<NovelRow>('SELECT * FROM novels WHERE id = $1 FOR UPDATE', [id])
      const row = currentResult.rows[0]
      if (!row) return null

      const existing = rowToNovel(row)!
      const now = Date.now()
      const title = body.title ?? existing.title
      const author = body.author ?? existing.author
      if (!title || !author) throw new Error('Title and author are required')

      const description = body.description ?? existing.description
      const coverUrl = body.coverUrl ?? existing.coverUrl
      const rawCategories = body.categories ?? existing.categories
      const normalizedCategories = normalizeCategories(rawCategories)
      const categories = JSON.stringify(normalizedCategories)
      const status = body.status ?? existing.status
      const ruleSet = await loadContentRatingRuleSet(q)
      const ruleDecision = evaluateContentRatingRules({ title, description, categories: normalizedCategories }, ruleSet)
      const ruleRating = ruleDecision.rating
      const explicitManualRating = body.contentRating === 'general' || body.contentRating === 'restricted'
      const requestedUnknown = body.contentRating === 'unknown'
      const nextRating = requestedUnknown && existing.contentRating !== 'unknown' ? 'unknown' : explicitManualRating ? body.contentRating : existing.contentRating === 'unknown' ? ruleRating : existing.contentRating
      const ratingSource = explicitManualRating || requestedUnknown ? 'manual' : 'system'
      const ratingReason = explicitManualRating
        ? String(body.contentRatingReason || '管理员通过小说编辑手动修改内容分级')
        : requestedUnknown && nextRating === 'unknown'
          ? '管理员重置为未标注'
          : '元数据变更后重新执行分级规则'
      const ratingChanged = nextRating !== existing.contentRating
      const hasRatingInput = explicitManualRating || requestedUnknown
      const sourceUrl = body.sourceUrl ?? existing.sourceUrl

      await q(
        `UPDATE novels SET title=$1, author=$2, description=$3, cover_url=$4, categories=$5, status=$6,
           source_url=$7, updated_at=$8 WHERE id=$9`,
        [title, author, description, coverUrl, categories, status, sourceUrl, now, id],
      )

      if (hasRatingInput || ratingChanged) {
        await applyContentRatingChange(q, {
          novelId: id,
          rating: nextRating,
          source: ratingSource,
          actorUserId: c.get('user').id,
          reason: ratingReason,
          evidence:
            body.contentRatingEvidence ??
            (ratingSource === 'system' ? ruleDecision.evidence : evidenceForRatingRules({ title, description, categories: normalizedCategories })),
          ruleVersion: ratingSource === 'system' ? ruleDecision.ruleVersion || CONTENT_RATING_RULE_VERSION : '',
          operationId: String(body.contentRatingOperationId || (ratingChanged ? newId('rating-manual') : row.content_rating_operation_id || '')).trim(),
          expectedRevision: body.contentRatingRevision,
          now,
        })
      }

      if (visibilityInput) await applyNovelVisibility(q, id, c.get('user').id, visibilityInput)
      const finalResult = await q<NovelRow>('SELECT * FROM novels WHERE id = $1', [id])
      const finalNovel = finalResult.rows[0] ? presentNovel(c, finalResult.rows[0]) : null
      if (!finalNovel) return null
      return { novel: finalNovel, coverChanged: coverUrl !== existing.coverUrl }
    })
  } catch (err) {
    if (err instanceof ContentRatingConflictError) {
      return c.json({ error: err.message, code: 'content_rating_conflict', currentRevision: err.currentRevision, currentRating: err.currentRating }, 409)
    }
    if ((err as Error).message === 'Title and author are required') return c.json({ error: (err as Error).message }, 400)
    throw err
  }
  if (!result) return c.json({ error: 'Novel not found' }, 404)

  // 封面源变更时后台刷新封面缓存（失败由 /api/cover/:id 自愈）
  if (result.coverChanged) {
    cacheCoverForNovel(db, id).catch((e) => console.warn('[cover] cache on update failed:', (e as Error).message))
  }
  return c.json({ novel: result.novel })
})

novelsRoutes.delete('/:id', requireAdmin(), async (c) => {
  const db = getDb()
  const id = c.req.param('id')
  const deleted = await run(db, 'DELETE FROM novels WHERE id = $1', [id])
  if (deleted === 0) return c.json({ error: 'Novel not found' }, 404)
  return c.json({ success: true })
})

// ---------- 内部辅助 ----------

async function createNovel(c: Context, db: ReturnType<typeof getDb>, body: any) {
  if (!body.title || !body.author) return c.json({ error: 'Title and author are required' }, 400)

  const visibilityInput = parseVisibilityInput(body, true)
  const id = newId('novel')
  const now = Date.now()
  const sourceUrl = body.sourceUrl || ''
  const explicitManualRating = body.contentRating === 'general' || body.contentRating === 'restricted'
  const novel = await withTx(db, async (q) => {
    const categories = normalizeCategories(body.categories || [])
    const ruleSet = await loadContentRatingRuleSet(q)
    const ruleDecision = evaluateContentRatingRules({ title: body.title, description: body.description || '', categories }, ruleSet)
    // Admin forms send unknown by default. It means "not manually reviewed",
    // so the approved dynamic rules still run. Only explicit general/restricted
    // overrides them; the automatic path never produces general.
    const created = simplifyNovelForSource(
      {
        id,
        title: body.title,
        author: body.author,
        description: body.description || '',
        coverUrl: body.coverUrl || '',
        categories,
        status: body.status || 'ongoing',
        contentRating: explicitManualRating ? body.contentRating : ruleDecision.rating,
        sourceUrl,
        chapterCount: 0,
        remoteChapterCount: 0,
        updateCheckedAt: 0,
        createdAt: now,
        updatedAt: now,
      },
      sourceUrl,
    )

    const row = novelToRow(created)
    await q(
      `INSERT INTO novels (id, title, author, description, cover_url, categories, status, content_rating, source_url, chapter_count, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        row.id,
        row.title,
        row.author,
        row.description,
        row.cover_url,
        row.categories,
        row.status,
        row.content_rating,
        row.source_url,
        row.chapter_count,
        row.created_at,
        row.updated_at,
      ],
    )
    await applyContentRatingChange(q, {
      novelId: id,
      rating: created.contentRating,
      source: explicitManualRating ? 'manual' : 'system',
      actorUserId: c.get('user').id,
      reason: explicitManualRating ? String(body.contentRatingReason || '管理员创建作品时明确指定内容分级') : '创建作品时执行分级规则',
      evidence: explicitManualRating
        ? evidenceForRatingRules({ title: created.title, description: created.description, categories: created.categories })
        : ruleDecision.evidence,
      ruleVersion: explicitManualRating ? '' : ruleDecision.ruleVersion || CONTENT_RATING_RULE_VERSION,
      operationId: newId('rating-create'),
    })
    if (visibilityInput) await applyNovelVisibility(q, id, c.get('user').id, visibilityInput)
    const saved = (await q<NovelRow>('SELECT * FROM novels WHERE id=$1', [id])).rows[0]!
    return presentNovel(c, saved)
  })

  // 封面后台缓存；创建响应不等外部图片下载
  cacheCoverForNovel(db, id).catch((e) => console.warn('[cover] cache on create failed:', (e as Error).message))

  return c.json({ novel }, 201)
}

async function batchDeleteNovels(c: Context, db: ReturnType<typeof getDb>, body: any) {
  const ids: string[] = Array.isArray(body.novelIds) ? Array.from(new Set(body.novelIds.map((id: unknown) => String(id || '').trim()).filter(Boolean))) : []
  if (!ids.length) return c.json({ error: 'novelIds array is required' }, 400)
  const operationKey = idempotencyKeyFromRequest(c, body, ['operationId'])
  return withIdempotency(
    db,
    {
      scope: `novels.batch-delete.${c.get('user').id}`,
      operationKey,
      payload: { action: 'batch-delete', novelIds: ids },
      audit: { actorUserId: c.get('user').id, action: 'batch-delete-novels', targetCount: ids.length },
    },
    async () => {
      const deleted = await run(db, `DELETE FROM novels WHERE id IN (${ids.map((_, i) => `$${i + 1}`).join(',')})`, ids)
      return c.json({ success: true, deleted, novelIds: ids })
    },
  )
}

async function applyRuleRatingAfterMetadata(
  query: DbClient['query'],
  row: { id: string; title: string; description: string; content_rating: string },
  categories: string[],
  ruleSet: ContentRatingRuleSet,
  actorUserId: string,
  reason: string,
  operationId: string,
): Promise<void> {
  if (row.content_rating !== 'unknown') return
  const decision = evaluateContentRatingRules({ title: row.title, description: row.description, categories }, ruleSet)
  if (!decision.matched) return
  await applyContentRatingChange(query, {
    novelId: row.id,
    rating: decision.rating,
    source: 'system',
    actorUserId,
    reason,
    evidence: decision.evidence,
    ruleVersion: decision.ruleVersion || CONTENT_RATING_RULE_VERSION,
    operationId,
  })
}

async function normalizeAllCategories(c: Context, db: ReturnType<typeof getDb>) {
  const rows = await all<{ id: string; title: string; description: string; categories: string; content_rating: string }>(
    db,
    'SELECT id, title, description, categories, content_rating FROM novels',
  )
  if (!rows.length) return c.json({ ok: true, total: 0, changed: 0, message: 'No novels found.' })

  const now = Date.now()
  const changed: Array<{ id: string; title: string; before: string[]; after: string[] }> = []
  const updates: Array<{ sql: string; params: unknown[]; row: (typeof rows)[number]; categories: string[] }> = []

  for (const row of rows) {
    const oldCategories = safeJsonParse<string[]>(row.categories, [])
    const newCategories = normalizeCategories(oldCategories)
    if (JSON.stringify([...oldCategories].sort()) === JSON.stringify([...newCategories].sort())) continue
    updates.push({
      sql: 'UPDATE novels SET categories = $1, updated_at = $2 WHERE id = $3',
      params: [JSON.stringify(newCategories), now, row.id],
      row,
      categories: newCategories,
    })
    changed.push({ id: row.id, title: row.title, before: oldCategories, after: newCategories })
  }

  if (updates.length) {
    await withTx(db, async (q) => {
      const ruleSet = await loadContentRatingRuleSet(q)
      const operationId = newId('rating-normalize-categories')
      for (const update of updates) {
        await q(update.sql, update.params)
        await applyRuleRatingAfterMetadata(q, update.row, update.categories, ruleSet, c.get('user').id, '分类规范化后重新执行分级规则', operationId)
      }
    })
  }

  return c.json({ ok: true, total: rows.length, changed: changed.length, details: changed.slice(0, 50) })
}

async function undoNormalizeCategories(c: Context, db: ReturnType<typeof getDb>, changes: unknown) {
  if (!Array.isArray(changes) || !changes.length) return c.json({ error: 'changes array is required' }, 400)
  const rows = await all<{ id: string; title: string; description: string; content_rating: string }>(
    db,
    'SELECT id, title, description, content_rating FROM novels',
  )
  const byId = new Map(rows.map((row) => [row.id, row]))
  const now = Date.now()
  const updates: Array<{ sql: string; params: unknown[]; row: (typeof rows)[number]; categories: string[] }> = []
  let restored = 0
  for (const ch of changes) {
    if (!ch.id || !Array.isArray(ch.categories)) continue
    const row = byId.get(ch.id)
    if (!row) continue
    updates.push({
      sql: 'UPDATE novels SET categories = $1, updated_at = $2 WHERE id = $3',
      params: [JSON.stringify(ch.categories), now, ch.id],
      row,
      categories: ch.categories,
    })
    restored++
  }
  if (updates.length) {
    await withTx(db, async (q) => {
      const ruleSet = await loadContentRatingRuleSet(q)
      const operationId = newId('rating-undo-normalize')
      for (const update of updates) {
        await q(update.sql, update.params)
        await applyRuleRatingAfterMetadata(q, update.row, update.categories, ruleSet, c.get('user').id, '撤销分类规范化后重新执行分级规则', operationId)
      }
    })
  }
  return c.json({ ok: true, restored })
}

async function replaceCategory(c: Context, db: ReturnType<typeof getDb>, body: any) {
  const from = String(body.from || '').trim()
  const to = String(body.to || '').trim()
  if (!from || !to) return c.json({ error: 'from and to are required' }, 400)
  if (from === to) return c.json({ error: 'from and to must be different' }, 400)

  const rows = await all<{ id: string; title: string; description: string; categories: string; content_rating: string }>(
    db,
    'SELECT id, title, description, categories, content_rating FROM novels',
  )
  const now = Date.now()
  const updates: Array<{ sql: string; params: unknown[]; row: (typeof rows)[number]; categories: string[] }> = []
  const changed: Array<{ id: string; title: string; before: string[]; after: string[] }> = []

  for (const row of rows) {
    const oldCategories = safeJsonParse<string[]>(row.categories, [])
    if (!oldCategories.includes(from)) continue
    const newCategories = normalizeCategories(oldCategories.map((c) => (c === from ? to : c)))
    if (JSON.stringify(oldCategories) === JSON.stringify(newCategories)) continue
    updates.push({
      sql: 'UPDATE novels SET categories = $1, updated_at = $2 WHERE id = $3',
      params: [JSON.stringify(newCategories), now, row.id],
      row,
      categories: newCategories,
    })
    changed.push({ id: row.id, title: row.title, before: oldCategories, after: newCategories })
  }

  if (updates.length) {
    await withTx(db, async (q) => {
      const ruleSet = await loadContentRatingRuleSet(q)
      const operationId = newId('rating-replace-category')
      for (const update of updates) {
        await q(update.sql, update.params)
        await applyRuleRatingAfterMetadata(q, update.row, update.categories, ruleSet, c.get('user').id, '替换分类后重新执行分级规则', operationId)
      }
    })
  }
  return c.json({ ok: true, total: rows.length, changed: changed.length, details: changed })
}

/**
 * 存量分级预填：用统一规则（成人标签 OR 限制级文本特征）给未判定的书填初值。
 *
 * 红线：只写 'restricted'，绝不写 'general'。
 * 标签与正则都是枚举法，认不出的一律保持 unknown——若把「未命中」当成「一般」，
 * 等于把漏网永久固化成「已认证安全」，此后不再被检视。general 只能由人工给出。
 *
 * 只改 unknown，已人工判定过的书（general/restricted）绝不覆盖。
 */
async function prefillContentRating(c: Context, db: ReturnType<typeof getDb>, body: any) {
  const result = await prefillUnknownContentRatings(db, {
    dryRun: body?.dryRun === true,
    operationId: String(body?.operationId || '').trim() || undefined,
    actorUserId: c.get('user').id,
  })

  return c.json({
    ok: true,
    ...result,
    dryRun: body?.dryRun === true,
  })
}

/** 预填回滚：只处理仍保留 prefill 来源的记录，不触碰人工改动的值。 */
async function undoPrefillContentRating(c: Context, db: ReturnType<typeof getDb>, body: any) {
  const ids: string[] = Array.isArray(body?.ids) ? Array.from(new Set(body.ids.map((id: unknown) => String(id || '').trim()).filter(Boolean))) : []
  const operationId = String(body?.operationId || '').trim()
  if (!ids.length && !operationId) return c.json({ error: 'ids or operationId is required' }, 400)
  const result = await undoPrefilledContentRatings(db, { ids, operationId, actorUserId: c.get('user').id })
  return c.json({ ok: true, ...result })
}

async function loadAvailableCategories(db: ReturnType<typeof getDb>, includeRestricted = true, visibilityFilter = "novels.visibility = 'public'"): Promise<string[]> {
  try {
    const rows = await all<{ categories: string }>(
      db,
      `SELECT DISTINCT categories FROM novels WHERE ${visibilityFilter} AND categories IS NOT NULL AND categories != '[]'${includeRestricted ? '' : " AND COALESCE(content_rating, 'unknown') <> 'restricted'"}`,
    )
    const set = new Set<string>()
    for (const row of rows) {
      try {
        const arr = safeJsonParse<string[]>(row.categories, [])
        arr.forEach((category) => {
          if (category) set.add(canonicalCategory(category))
        })
      } catch {
        /* skip */
      }
    }
    return [...set].sort((a, b) => a.length - b.length || a.localeCompare(b))
  } catch {
    return []
  }
}
