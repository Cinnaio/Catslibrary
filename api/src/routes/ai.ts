import { recordWritingEdit } from '../services/ai/writing-edit-samples'
import { findCharacterCard, findStoryEchoes, parseStoryEchoInput } from '../services/ai/story-echoes'
import { resolveRewriteSelection } from '../services/ai/rewrite-selection'
import { chapterEditRoutes } from './ai-chapter-edit'
import { generationAssociationRoutes } from './ai-generation-association'
import type { AnalysisReferenceSelection } from '@shared/novel-analysis'
import { getAnalysisReferences, listAnalysisReferences, parseAnalysisReferenceSelections } from '../services/ai/analysis-reference'
import { taskStreamResponse } from '../services/ai/task-stream'
import { withAiResponseStream } from '../services/ai/response-stream'
import { isAdministrator } from '@shared/roles'
import { visibleNovelSql } from '../services/novel-visibility'
/**
 * /api/ai —— AI 能力入口。
 * 读者侧：GET /status（能力探测）、POST /recap（章节前情提要，先查缓存再计配额）。
 * 管理侧：GET|PUT /settings、POST /test（连通性自检）、GET /usage（用量统计）。
 */
import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { getDb } from '../db/pool'
import { all, first, withTx } from '../db/query'
import { AiError, chat, isTextAiConfigured, providerLabel, textProvider } from '../services/ai/client'
import { isImageAiConfigured, imageProvider, imageProviderLabel } from '../services/ai/image'
import {
  generateCoverPrompt,
  generateCoverPromptTask,
  generateNovelCover,
  newCoverVariationId,
  normalizeCoverPrompt,
  normalizeCoverPromptMode,
} from '../services/ai/cover'
import { getAiSettings, saveAiSettings } from '../services/ai/settings'
import { listProviderPresets, saveProviderPreset, deleteProviderPreset, activateProviderPreset } from '../services/ai/provider-presets'
import { withProviderSnapshot } from '../services/ai/provider-snapshot'
import { readRuntimeConfig, writeRuntimeConfig, syncRuntimeConfigToEnv, type RuntimeConfigKey } from '../runtime-config'
import { generateRecap, getCachedRecap, loadChapterForRecap } from '../services/ai/summary'
import { generateCatchup, getCachedCatchup, inspectCatchup } from '../services/ai/catchup'
import {
  invalidateChapter,
  listBatchResults,
  listTaskGenerations,
  listGenerationDetails,
  deleteGeneration,
  deleteGenerations,
  restoreGenerations,
  getGeneration,
  getGenerationDetail,
  latestPublishedChapter,
  updateGenerationResult,
  generationWritingQuality,
  generationContentRevision,
  UNDO_WINDOW_MS,
  type GenerationRow,
  type BatchResult,
} from '../services/ai/generations'
import { escapeLike } from '../services/text'
import {
  generateContinuationChapters,
  generatePlotSuggestions,
  generateWriting,
  generateWritingTitles,
  loadContinuationContext,
  splitOutlineByChapter,
  parseContinuationTitle,
  type ContinuationSnapshotV1,
  validateWritingBrief,
} from '../services/ai/writing'
import { WRITING_PROMPT_PIPELINE_VERSION } from '../services/ai/writing-prompt'
import { resolveAgentWritingContext, type AgentWritingContext } from '../services/ai/agent-writing'
import { COVER_PROMPT_PIPELINE_VERSION } from '../services/ai/cover-brief'
import { literaryContext } from '../services/ai/literary-style'
import { reviewWritingDraft, getWritingReview, reviewRewriteSelection, reviewChapterSourceCurrent } from '../services/ai/writing-review'
import { scopedAgentDraft } from '../services/ai/agent-actions'
import { startManuscriptTask, type ManuscriptResume } from '../services/ai/agent-manuscript'
import { getAgentSession, trackAgentArtifact } from '../services/ai/agent-store'
import { editCoverCandidate, inspectCoverImages, letterCoverCandidate, verifiedCoverExcerpt } from '../services/ai/cover-workspace'
import { listProviderCalls } from '../services/ai/provider-call-journal'
import { withAnalysisProvider as withCoverReviewProvider } from '../services/ai/novel-analysis-provider'
import type { CoverExcerpt } from '@shared/cover-workspace'
import { styleBaseline } from '../services/ai/style-baseline'
import { retrieveSceneReferences, type SceneQuery } from '../services/ai/writing-scene-references'
import { retrieveWritingHistory, writingMaterialRevision } from '../services/ai/writing-history'
import { compileWritingPrompt } from '../services/ai/writing-prompt'
import type { WritingBriefV1 } from '../services/ai/writing'
import { pauseStoryMemory } from '../services/ai/story-memory'
import { generateStoryGraph, getStoryGraph } from '../services/ai/story-graph'
import { checkQuota, ReaderQuotaExceededError, recordUsage, startOfToday, summarizeUsage } from '../services/ai/usage'
import { usageAuditFields } from '../services/ai/upstream-usage'
import { userAvatarUrl } from '../services/auth'
import { optionalUser, requireAdmin, requireUser, type AuthEnv } from '../middlewares/auth'
import { cancelAiTask, createAiTask, deleteAiTask, getAiTask, listAiTasks, readAiTaskRequestTraffic, updateAiTask } from '../services/ai/tasks'
import {
  adoptCoverCandidate,
  deleteCoverCandidate,
  getCoverHistoryImage,
  getCurrentCoverState,
  listCoverCandidates,
  listCoverHistory,
  replaceCoverForAdmin,
  MAX_COVER_BYTES,
} from '../services/covers'
import { clientIpFromContext } from '../services/ai/audit-context'
import { existingIdempotencyResponse, idempotencyKeyFromRequest, requestHash, withIdempotency } from '../services/idempotency'
import {
  buildRewriteTaskParams,
  parseRewriteSuggestion,
  parseRewriteTaskParams,
  runRewriteTask,
  validateRewriteSelection,
  type RewriteMode,
} from '../services/ai/rewrite'
import { resolveStoredPipelineVersion } from '../services/ai/prompt-version'
import { DEFAULT_WRITING_CONTENT_PREFERENCES, validateWritingContentPreferences, type WritingContentPreferencesV1 } from '../services/ai/writing-preferences'
import { evaluateWritingPublishPolicy } from '../services/ai/writing-publish-policy'
import { restrictedContentResponse, resolveContentAccess } from '../services/content-access'

export const aiRoutes = new Hono<AuthEnv>()

aiRoutes.onError((error, c) => {
  if (error instanceof AiError && error.status === 429) return c.json({ error: error.message, code: error.code }, 429)
  throw error
})

aiRoutes.use('*', (c, next) => {
  const management = /\/ai\/(?:provider(?:-presets)?|settings|test|status|usage)(?:\/|$)/.test(c.req.path)
  return c.req.method === 'POST' && !management ? withProviderSnapshot(next) : next()
})

aiRoutes.route('/writing/chapter-edits', chapterEditRoutes)
aiRoutes.route('/generations/association', generationAssociationRoutes)

function presetErrorResponse(c: Context, err: unknown) {
  if (err instanceof SyntaxError) return c.json({ error: '配置格式无效', code: 'invalid' }, 400)
  if (err instanceof AiError && (err.status === 400 || err.status === 404 || err.status === 409)) {
    return c.json({ error: err.message, code: err.code }, err.status)
  }
  return aiErrorResponse(c, err)
}

aiRoutes.get('/provider-presets', requireAdmin(), (c) => {
  try {
    return c.json({ presets: listProviderPresets() }, 200, { 'Cache-Control': 'no-store' })
  } catch (err) {
    return presetErrorResponse(c, err)
  }
})
aiRoutes.post('/provider-presets', requireAdmin(), async (c) => {
  try {
    const body = await c.req.json()
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new AiError('invalid', '配置格式无效', 400)
    return c.json({ presets: saveProviderPreset(body) })
  } catch (err) {
    return presetErrorResponse(c, err)
  }
})
aiRoutes.put('/provider-presets/:id', requireAdmin(), async (c) => {
  try {
    const body = await c.req.json()
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new AiError('invalid', '配置格式无效', 400)
    return c.json({ presets: saveProviderPreset(body, c.req.param('id')) })
  } catch (err) {
    return presetErrorResponse(c, err)
  }
})
aiRoutes.delete('/provider-presets/:id', requireAdmin(), (c) => {
  try {
    return c.json({ presets: deleteProviderPreset(c.req.param('id')) })
  } catch (err) {
    return presetErrorResponse(c, err)
  }
})
aiRoutes.post('/provider-presets/:id/activate', requireAdmin(), (c) => {
  try {
    return c.json({ presets: activateProviderPreset(c.req.param('id')) })
  } catch (err) {
    return presetErrorResponse(c, err)
  }
})

aiRoutes.get('/writing/story-graph/:novelId', requireAdmin(), async (c) => {
  try {
    const result = await getStoryGraph(getDb(), c.req.param('novelId'), c.req.query('afterChapterId') || undefined)
    return c.json(result, 200, { 'Cache-Control': 'no-store' })
  } catch (err) {
    if (err instanceof AiError && err.status === 404) return c.json({ error: err.message, code: err.code }, 404)
    return aiErrorResponse(c, err)
  }
})

aiRoutes.post('/writing/story-graph/:novelId', requireAdmin(), withAiResponseStream(async (c) => {
  const body = await c.req.json().catch(() => ({}))
  try {
    const db = getDb()
    const result = await generateStoryGraph(db, {
      novelId: c.req.param('novelId')!,
      afterChapterId: String(body.afterChapterId || '').trim() || undefined,
      userId: c.get('user').id,
      ...(await auditRequestContext(c, db)),
    })
    return c.json(result, 200, { 'Cache-Control': 'no-store' })
  } catch (err) {
    if (err instanceof AiError && err.status === 404) return c.json({ error: err.message, code: err.code }, 404)
    return aiErrorResponse(c, err)
  }
}))

async function auditRequestContext(c: Context<AuthEnv>, db: ReturnType<typeof getDb>): Promise<{ ipAddress?: string; userAgent?: string }> {
  const settings = await getAiSettings(db)
  return {
    ipAddress: settings.logIpAddress ? clientIpFromContext(c) : undefined,
    userAgent: settings.logUserAgent ? c.req.header('User-Agent') || '' : undefined,
  }
}

/**
 * 读者侧 AI 摘要的输入本身就是正文或正文派生内容，必须沿用章节访问策略。
 * 这一步放在缓存读取之前，避免通过已有摘要缓存绕过限制级内容拦截。
 */
async function chapterContentAccessError(c: Context<AuthEnv>, db: ReturnType<typeof getDb>, chapterId: string): Promise<Response | undefined> {
  const chapter = await first<{ content_rating: string }>(
    db,
    `SELECT n.content_rating
     FROM chapters c
     JOIN novels n ON n.id = c.novel_id
     WHERE c.id = $1 AND ${visibleNovelSql(c)}`,
    [chapterId],
  )
  if (!chapter) return c.json({ error: '章节不存在' }, 404)
  if (chapter.content_rating !== 'restricted') return undefined
  const access = await resolveContentAccess(c)
  return access.canViewRestricted ? undefined : restrictedContentResponse(c, access.reason)
}

async function novelContentAccessError(c: Context<AuthEnv>, db: ReturnType<typeof getDb>, novelId: string): Promise<Response | undefined> {
  const novel = await first<{ content_rating: string }>(db, `SELECT content_rating FROM novels WHERE id = $1 AND ${visibleNovelSql(c, 'novels')}`, [novelId])
  if (!novel) return c.json({ error: '小说不存在' }, 404)
  if (novel.content_rating !== 'restricted') return undefined
  const access = await resolveContentAccess(c)
  return access.canViewRestricted ? undefined : restrictedContentResponse(c, access.reason)
}

// ---------- 能力探测（匿名可用，前端据此决定是否渲染 AI 入口） ----------

aiRoutes.get('/status', optionalUser(), async (c) => {
  const configured = isTextAiConfigured()
  const settings = await getAiSettings(getDb())
  const user = c.get('user')
  const isAdmin = isAdministrator(user?.role)

  let quota: { used: number; limit: number; resetAt: number } | null = null
  if (user) {
    const state = await checkQuota(getDb(), user.id, settings.dailyQuota, isAdmin)
    quota = { used: state.used, limit: state.limit, resetAt: state.resetAt }
  }

  return c.json(
    {
      configured,
      // 未登录用户不给 AI 能力：调用要记账到具体用户头上
      features: { characterCards: configured && settings.recapEnabled && !!user, storyEchoes: configured && settings.recapEnabled && !!user, recap: configured && settings.recapEnabled && !!user, catchup: configured && settings.catchupEnabled && !!user },
      model: configured ? textProvider().model : '',
      imageConfigured: isImageAiConfigured(),
      quota,
      // 「回来接着读」的过期天数：前端据此决定入口是否渲染，与后端判定同源
      catchupStaleDays: settings.catchupStaleDays,
    },
    200,
    { 'Cache-Control': 'no-store' },
  )
})

// Story echoes return only fully validated results; never stream unverified quotations.
aiRoutes.post('/story-echoes', requireUser(), async (c) => {
  c.header('Cache-Control', 'private, no-store')
  const db = getDb()
  try {
    const input = parseStoryEchoInput(await c.req.json().catch(() => null))
    const denied = await chapterContentAccessError(c, db, input.chapterId)
    if (denied) return denied
    const settings = await getAiSettings(db)
    if (!settings.recapEnabled || !isTextAiConfigured()) return c.json({ error: '服务器暂未开放故事里的回声', code: 'disabled' }, 403)
    const user = c.get('user')
    const result = await findStoryEchoes(db, input, {
      userId: user.id, unlimitedQuota: isAdministrator(user.role), ...(await auditRequestContext(c, db)),
    })
    const revoked = await chapterContentAccessError(c, db, input.chapterId)
    if (revoked) return revoked
    return c.json(result)
  } catch (error) { return aiErrorResponse(c, error) }
})

aiRoutes.post('/character-card', requireUser(), async (c) => {
  c.header('Cache-Control', 'private, no-store')
  const db = getDb()
  try {
    const input = parseStoryEchoInput(await c.req.json().catch(() => null), 'character')
    const denied = await chapterContentAccessError(c, db, input.chapterId)
    if (denied) return denied
    const settings = await getAiSettings(db)
    if (!settings.recapEnabled || !isTextAiConfigured()) return c.json({ error: '服务器暂未开放人物小卡', code: 'disabled' }, 403)
    const user = c.get('user')
    const result = await findCharacterCard(db, input, {
      userId: user.id, unlimitedQuota: isAdministrator(user.role), ...(await auditRequestContext(c, db)),
    })
    const revoked = await chapterContentAccessError(c, db, input.chapterId)
    if (revoked) return revoked
    return c.json(result)
  } catch (error) { return aiErrorResponse(c, error) }
})

// ---------- 章节前情提要 ----------

/** 只查缓存，不触发生成、不计配额：阅读器进章时静默预取。 */
aiRoutes.get('/recap', requireUser(), async (c) => {
  const db = getDb()
  const chapterId = String(c.req.query('chapterId') || '').trim()
  if (!chapterId) return c.json({ error: 'chapterId is required' }, 400)

  const accessError = await chapterContentAccessError(c, db, chapterId)
  if (accessError) return accessError
  const settings = await getAiSettings(db)
  if (!settings.recapEnabled || !isTextAiConfigured()) return c.json({ recap: '', cached: false }, 200, { 'Cache-Control': 'no-store' })

  const cached = await getCachedRecap(db, chapterId, textProvider().model)
  return c.json(cached ? { recap: cached.result, cached: true, model: cached.model, id: cached.id } : { recap: '', cached: false }, 200, {
    'Cache-Control': 'no-store',
  })
})

aiRoutes.post('/recap', requireUser(), withAiResponseStream(async (c) => {
  const db = getDb()
  const user = c.get('user')
  const isAdmin = isAdministrator(user.role)
  const body = (await c.req.json().catch(() => ({}))) as { chapterId?: unknown; force?: unknown }
  const chapterId = String(body.chapterId || '').trim()
  if (!chapterId) return c.json({ error: 'chapterId is required' }, 400)

  const accessError = await chapterContentAccessError(c, db, chapterId)
  if (accessError) return accessError
  const settings = await getAiSettings(db)
  if (!settings.recapEnabled) return c.json({ error: 'AI 前情提要已关闭', code: 'disabled' }, 403)
  if (!isTextAiConfigured()) return c.json({ error: 'AI 文本服务未配置', code: 'disabled' }, 503)

  const force = !!body.force && isAdmin
  const model = textProvider().model

  if (!force) {
    const cached = await getCachedRecap(db, chapterId, model)
    // 命中缓存不计配额、不记账——这是控制成本的关键路径
    if (cached) return c.json({ recap: cached.result, cached: true, model: cached.model, id: cached.id }, 200, { 'Cache-Control': 'no-store' })
  }

  const chapter = await loadChapterForRecap(db, chapterId)
  if (!chapter) return c.json({ error: '章节不存在' }, 404)

  const novel = await first<{ title: string }>(db, 'SELECT title FROM novels WHERE id = $1', [chapter.novel_id])

  try {
    if (force) await invalidateChapter(db, 'summary', chapterId)
    const result = await generateRecap(db, {
      chapter,
      novelTitle: novel?.title || '',
      maxChapterChars: settings.maxChapterChars,
      userId: user.id,
      unlimitedQuota: isAdmin,
      ...(await auditRequestContext(c, db)),
    })
    return c.json({ recap: result.generation.result, cached: false, model: result.generation.model, id: result.generation.id }, 200, {
      'Cache-Control': 'no-store',
    })
  } catch (err) {
    return aiErrorResponse(c, err)
  }
}))

// ---------- 回来接着读（进度感知的连贯回顾） ----------

aiRoutes.post('/catchup', requireUser(), withAiResponseStream(async (c) => {
  const db = getDb()
  const user = c.get('user')
  const isAdmin = isAdministrator(user.role)
  const body = (await c.req.json().catch(() => ({}))) as { novelId?: unknown }
  const novelId = String(body.novelId || '').trim()
  if (!novelId) return c.json({ error: 'novelId is required' }, 400)

  const accessError = await novelContentAccessError(c, db, novelId)
  if (accessError) return accessError
  const settings = await getAiSettings(db)
  if (!settings.catchupEnabled) return c.json({ error: 'AI 回顾总结已关闭', code: 'disabled' }, 403)
  if (!isTextAiConfigured()) return c.json({ error: 'AI 文本服务未配置', code: 'disabled' }, 503)

  const model = textProvider().model
  const inspection = await inspectCatchup(db, user.id, novelId, model)
  if (!inspection.source) {
    return c.json({ recap: null, cached: false, reason: inspection.reason }, 200, { 'Cache-Control': 'no-store' })
  }

  // 命中缓存不计配额、不记账；素材检查与缓存键使用同一份 inspection
  const cached = await getCachedCatchup(db, user.id, novelId, model, inspection)
  if (cached) return c.json({ recap: cached.result, cached: true, model: cached.model, id: cached.id }, 200, { 'Cache-Control': 'no-store' })

  try {
    const result = await generateCatchup(db, { userId: user.id, novelId, source: inspection.source, unlimitedQuota: isAdmin, ...(await auditRequestContext(c, db)) })
    return c.json(
      { recap: result.generation?.result || null, cached: false, model: result.generation?.model, id: result.generation?.id, chapterIds: result.chapterIds },
      200,
      { 'Cache-Control': 'no-store' },
    )
  } catch (err) {
    return aiErrorResponse(c, err)
  }
}))

// ---------- 管理端 ----------

aiRoutes.get('/settings', requireAdmin(), async (c) => {
  const settings = await getAiSettings(getDb())
  const provider = textProvider()
  const imgProvider = imageProvider()
  const stored = readRuntimeConfig()
  // 供应商密钥可编辑字段：回显运行时层落盘的值（密钥脱敏，只告诉前端是否已设）。
  // 当值来自真实环境变量（未落在运行时文件）时，字段为空但 hasKey=true，前端据此显示「由环境变量设定」。
  return c.json(
    {
      settings,
      provider: { configured: isTextAiConfigured(), host: providerLabel(provider.baseUrl), model: provider.model, hasKey: !!provider.apiKey },
      // 文本供应商可编辑配置：baseUrl/model 回显落盘值供编辑；apiKey 仅回显是否已存，不回传明文
      providerConfig: {
        baseUrl: stored.AI_TEXT_BASE_URL || '',
        model: stored.AI_TEXT_MODEL || '',
        hasApiKey: !!stored.AI_TEXT_API_KEY,
      },
      // 图像供应商：与文本对称，供后台「封面生成」与配置面板使用
      imageProvider: {
        configured: isImageAiConfigured(),
        host: imageProviderLabel(imgProvider.baseUrl),
        model: imgProvider.model,
        hasKey: !!imgProvider.apiKey,
      },
      imageProviderConfig: {
        baseUrl: stored.AI_IMAGE_BASE_URL || '',
        model: stored.AI_IMAGE_MODEL || '',
        hasApiKey: !!stored.AI_IMAGE_API_KEY,
      },
    },
    200,
    { 'Cache-Control': 'no-store' },
  )
})

aiRoutes.put('/settings', requireAdmin(), async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const settings = await saveAiSettings(getDb(), body)
  return c.json({ settings })
})

/** 供应商可编辑键白名单：文本 + 图像两套模型三件套，密钥走运行时层落盘。 */
const PROVIDER_KEYS: RuntimeConfigKey[] = ['AI_TEXT_BASE_URL', 'AI_TEXT_API_KEY', 'AI_TEXT_MODEL', 'AI_IMAGE_BASE_URL', 'AI_IMAGE_API_KEY', 'AI_IMAGE_MODEL']
const PROVIDER_KEY_SET = new Set<string>(PROVIDER_KEYS)

/**
 * 修改 AI 供应商配置（baseUrl / apiKey / model）。
 * body.scope 区分 'text'（默认）与 'image'，决定改动落到文本三件套还是图像三件套；
 * 未传 scope 时按文本处理（兼容历史调用）。
 * - 空字符串表示清空该键；
 * - apiKey 为空字符串时不改动（保留原值），传 ' ' 之类才视为清空——
 *   前端密钥框默认空，避免「打开页面就清空了已存密钥」。
 * 写入 data/runtime-config.json（chmod 0600）并同步到 process.env，
 * 遵循与安装向导相同的优先级：真实环境变量优先，后台改动不覆盖显式设定值。
 */
aiRoutes.put('/provider', requireAdmin(), async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    baseUrl?: unknown
    apiKey?: unknown
    model?: unknown
    scope?: unknown
  }
  const scope = body.scope === 'image' ? 'image' : 'text'
  const prefix = scope === 'image' ? 'AI_IMAGE_' : 'AI_TEXT_'
  const patch: Partial<Record<RuntimeConfigKey, string>> = {}
  // 拼出键名后用白名单集合校验，确保 scope 之外的键不会被注入
  const pushKey = (suffix: 'BASE_URL' | 'API_KEY' | 'MODEL', value: string) => {
    const key = `${prefix}${suffix}` as RuntimeConfigKey
    if (PROVIDER_KEY_SET.has(key)) patch[key] = value
  }
  if ('baseUrl' in body) pushKey('BASE_URL', String(body.baseUrl ?? '').trim())
  if ('model' in body) pushKey('MODEL', String(body.model ?? '').trim())
  // apiKey：明确传空字符串才清空；字段缺失（undefined）时不触碰
  if (body.apiKey !== undefined) pushKey('API_KEY', String(body.apiKey ?? '').trim())

  // before 必须在 writeRuntimeConfig 之前快照，否则旧文件值已丢失，无法判定 env 是否「显式设定」
  const before = readRuntimeConfig()
  writeRuntimeConfig(patch)
  syncRuntimeConfigToEnv(before, patch)

  const provider = textProvider()
  const imgProvider = imageProvider()
  const stored = readRuntimeConfig()
  return c.json(
    {
      ok: true,
      provider: { configured: isTextAiConfigured(), host: providerLabel(provider.baseUrl), model: provider.model, hasKey: !!provider.apiKey },
      providerConfig: {
        baseUrl: stored.AI_TEXT_BASE_URL || '',
        model: stored.AI_TEXT_MODEL || '',
        hasApiKey: !!stored.AI_TEXT_API_KEY,
      },
      imageProvider: {
        configured: isImageAiConfigured(),
        host: imageProviderLabel(imgProvider.baseUrl),
        model: imgProvider.model,
        hasKey: !!imgProvider.apiKey,
      },
      imageProviderConfig: {
        baseUrl: stored.AI_IMAGE_BASE_URL || '',
        model: stored.AI_IMAGE_MODEL || '',
        hasApiKey: !!stored.AI_IMAGE_API_KEY,
      },
    },
    200,
    { 'Cache-Control': 'no-store' },
  )
})

/** 连通性自检：发一条最小请求，确认 baseUrl/key/model 三件套可用。 */
aiRoutes.post('/test', requireAdmin(), withAiResponseStream(async (c) => {
  if (!isTextAiConfigured()) return c.json({ ok: false, error: 'AI 文本服务未配置（AI_TEXT_BASE_URL / AI_TEXT_API_KEY）', code: 'disabled' }, 503)
  const provider = textProvider()
  const startedAt = Date.now()
  try {
    const res = await chat({
      messages: [{ role: 'user', content: '回复两个字：可用' }],
      // 推理模型的思考 token 也吃这个预算，给太小会拿到空 content
      maxTokens: 256,
      temperature: 0,
      timeoutMs: 20_000,
    })
    await recordUsage(getDb(), {
      userId: c.get('user').id,
      model: res.model,
      provider: providerLabel(provider.baseUrl),
      promptTokens: res.promptTokens,
      completionTokens: res.completionTokens,
      ...usageAuditFields(res),
      costMillicents: res.cost * 100_000,
      // 连通性测试单独打 tag，审计里与读者真实调用区分开
      generationType: 'test',
      ...(await auditRequestContext(c, getDb())),
    })
    return c.json({ ok: true, model: res.model, reply: res.text.slice(0, 100), elapsedMs: Date.now() - startedAt })
  } catch (err) {
    const aiErr = err instanceof AiError ? err : new AiError('upstream', 'AI 请求失败')
    return c.json({ ok: false, error: aiErr.message, code: aiErr.code, elapsedMs: Date.now() - startedAt }, 200)
  }
}))

// ---------- 管理端 AI 创作：先生成草稿，发布时才写入正式章节 ----------

function writingOptions(body: Record<string, any>) {
  return {
    targetWords: body.targetWords,
    chapterCount: body.chapterCount,
    contentPreferences: body.contentPreferences,
  }
}

/** 序列化创作请求参数存入任务行：失败/取消后可按原参数重试。 */
function writingTaskParams(
  body: Record<string, any>,
  continuationSnapshot?: ContinuationSnapshotV1,
  promptPipelineVersion = WRITING_PROMPT_PIPELINE_VERSION,
  agentContext?: AgentWritingContext,
): string {
  return JSON.stringify({
    analysisContextVersion: 2,
    novelId: String(body.novelId || '').trim(),
    title: String(body.title || '').trim(),
    instruction: String(body.instruction || '').trim(),
    ...(String(body.outline || '').trim() ? { outline: String(body.outline).trim() } : {}),
    ...(String(body.context || '').trim() ? { context: String(body.context).trim() } : {}),
    afterChapterId: continuationSnapshot?.anchor.chapterId ?? null,
    analysisReferences: (continuationSnapshot?.analysisReferences || []).map(report => ({ reportId: report.id, revision: report.revision })),
    ...(Number(body.targetWords) ? { targetWords: Number(body.targetWords) } : {}),
    ...(Number(body.chapterCount) ? { chapterCount: Number(body.chapterCount) } : {}),
    ...(Number(body.maxTokens) ? { maxTokens: Number(body.maxTokens) } : {}),
    ...(Number.isFinite(Number(body.temperature)) && body.temperature !== undefined && body.temperature !== null
      ? { temperature: Number(body.temperature) }
      : {}),
    ...(typeof body.clientRequestId === 'string' && body.clientRequestId.trim() ? { clientRequestId: body.clientRequestId.trim().slice(0, 160) } : {}),
    ...(body.writingBrief ? { writingBrief: body.writingBrief } : {}),
    contentPreferences: body.contentPreferences || { ...DEFAULT_WRITING_CONTENT_PREFERENCES },
    promptPipelineVersion,
    ...(continuationSnapshot ? { continuationSnapshot } : {}),
    ...(agentContext ? { agentContext } : {}),
  })
}

/** 序列化封面描述词任务参数：任务完成后无需依赖原始 HTTP 请求即可恢复或重试。 */
function coverPromptTaskParams(args: {
  novelId: string
  renderTitle: boolean
  platform: string
  stylePreset: string
  composition: string
  variationId: string
  clientRequestId?: string
  promptPipelineVersion?: number
  excerpt?: CoverExcerpt
}): string {
  return JSON.stringify({
    novelId: args.novelId,
    renderTitle: args.renderTitle,
    platform: args.platform,
    stylePreset: args.stylePreset,
    composition: args.composition,
    variationId: args.variationId,
    ...(args.clientRequestId ? { clientRequestId: args.clientRequestId } : {}),
    promptPipelineVersion: args.promptPipelineVersion === 2 ? 2 : COVER_PROMPT_PIPELINE_VERSION,
    ...(args.excerpt ? { excerpt: args.excerpt } : {}),
  })
}

/** 后台执行单次创作生成，完成/失败时收尾任务状态（generateWriting 收到外部 taskId 时不自标 completed）。 */
function finalizeWritingTask(db: ReturnType<typeof getDb>, taskId: string, job: Promise<unknown>): void {
  void job
    .then(() => updateAiTask(db, taskId, { status: 'completed', current: 1, step: '已完成' }))
    .catch(async (err) => {
      console.error('[ai] 创作后台任务失败', err)
      const message = err instanceof AiError ? err.message : 'AI 生成失败'
      await updateAiTask(db, taskId, { status: 'failed', error: message }).catch(() => {})
    })
}

type StartWritingResult = { ok: true; task: { id: string; batchId: string; total: number } } | { ok: false; status: 400 | 404 | 409 | 422 | 429; error: string }

/**
 * 启动一个后台创作任务（大纲 / 章节 / 多章续写），立即返回任务信息。
 * 生成最长可达数十分钟，同步 HTTP 连接会被反向代理超时掐断，因此统一走
 * 任务模式：前端轮询 GET /tasks/:id 看进度，产物在「已生成内容」。
 * 原始参数存入任务行，POST /tasks/:id/retry 据此重试。
 */
/** 断点恢复：取原批次已生成的草稿，供 continue 任务重试时跳过已生成章节。 */
async function loadResumeDrafts(db: ReturnType<typeof getDb>, batchId: string): Promise<{ batchId: string; drafts: BatchResult[] } | undefined> {
  const results = await listBatchResults(db, batchId, { includeDeleted: true })
  return results.length ? { batchId, drafts: results } : undefined
}

export function parseContinuationSnapshot(value: unknown): ContinuationSnapshotV1 | undefined {
  if (!value || typeof value !== 'object') return undefined
  const snapshot = value as ContinuationSnapshotV1
  // Old archive snapshots remain historical records; retries must use a new task.
  if (snapshot.version !== 2 || snapshot.contextPolicyVersion !== 2 || !snapshot.anchor?.chapterId ||
    typeof snapshot.context !== 'string' || !Array.isArray(snapshot.analysisReferences)) return undefined
  return snapshot
}

async function buildContinuationSnapshot(
  db: ReturnType<typeof getDb>, novelId: string, afterChapterId: string | undefined,
  contentPreferences: WritingContentPreferencesV1 = DEFAULT_WRITING_CONTENT_PREFERENCES,
  brief?: WritingBriefV1, instruction = '', selections?: AnalysisReferenceSelection[], scene?: SceneQuery,
): Promise<ContinuationSnapshotV1 | undefined> {
  const loaded = await loadContinuationContext(db, novelId, afterChapterId)
  if (!loaded) {
    if (selections?.length) throw new AiError('invalid', '没有可供分析报告参考的正式章节', 422)
    return undefined
  }
  const { reports } = await getAnalysisReferences(db, novelId, loaded.anchor.chapterId, selections)
  return {
    version: 2, contextPolicyVersion: 2,
    anchor: { chapterId: loaded.anchor.chapterId, title: loaded.anchor.title, sortOrder: loaded.anchor.sortOrder },
    context: loaded.context, contextChapters: loaded.contextChapters, anchorEnding: loaded.anchorEnding, analysisReferences: reports,
    // Empty legacy keys allow historical clients to read the response without using archives.
    profiles: { style: '', relationship: '', plot: '' }, profileSources: {}, profileRevisions: {},
    profileBaseRevisions: {}, excludedProfiles: [], contentPreferences,
    styleBaseline: scene?.useBaseline && contentPreferences.adultContentMode === 'off'
      ? await styleBaseline(db, novelId, loaded.anchor, loaded.contextChapters.map(c => c.id)) : undefined,
    sceneReferences: scene ? await retrieveSceneReferences(db, novelId, loaded.anchor, scene, brief, instruction) : undefined,
    historicalPassages: await retrieveWritingHistory(db, novelId, loaded.anchor, brief, instruction),
  }
}

function sceneQuery(body: Record<string, unknown>, count: number, agent: AgentWritingContext | undefined, useBaseline: boolean): SceneQuery {
  const outline = String(body.outline || '').trim()
  const split = splitOutlineByChapter(outline, count)
  return { count, agent, useBaseline, outlines: split.length ? split : [outline] }
}

function defaultContinuation(adaptStyle: boolean) {
  return adaptStyle ? '接续前文，沿用原作的表达和收尾习惯。' : '自然推进剧情，完成一个有悬念的章节段落'
}

export async function startWritingJob(
  db: ReturnType<typeof getDb>,
  user: { id: string },
  kind: 'write_outline' | 'write_chapter' | 'continue',
  body: Record<string, any>,
  audit: { ipAddress?: string; userAgent?: string },
  resume?: { batchId: string; drafts: BatchResult[] },
  internalSnapshot?: ContinuationSnapshotV1,
  promptPipelineVersionOverride?: number,
  storedAgentContext?: AgentWritingContext,
  manuscript?: ManuscriptResume,
): Promise<StartWritingResult> {
  const novelId = String(body.novelId || '').trim()
  const title = String(body.title || '').trim()
  const instruction = String(body.instruction || '').trim()
  // 普通入口由服务端固定当前流水线；只有重试编排器显式传入旧版本时才恢复 legacy。
  const resolvedPipeline = resolveStoredPipelineVersion(promptPipelineVersionOverride, WRITING_PROMPT_PIPELINE_VERSION, 1)
  if (resolvedPipeline.error || !resolvedPipeline.version) return { ok: false, status: 422, error: resolvedPipeline.error || '提示词流水线版本无效' }
  const promptPipelineVersion = resolvedPipeline.version
  const requestedChapterCount = kind === 'continue' ? Math.max(1, Math.min(20, Math.trunc(Number(body.chapterCount) || 1))) : 1
  const briefResult = validateWritingBrief(body.writingBrief, requestedChapterCount)
  if (briefResult.error) return { ok: false, status: 422, error: briefResult.error }
  const writingBrief = briefResult.brief
  const contentPreferencesResult = validateWritingContentPreferences(body.contentPreferences)
  if (contentPreferencesResult.error) return { ok: false, status: 422, error: contentPreferencesResult.error }
  const contentPreferences = contentPreferencesResult.preferences || { ...DEFAULT_WRITING_CONTENT_PREFERENCES }
  body = { ...body, contentPreferences }

  const novel = kind !== 'write_outline' && novelId ? await first<{ title: string; content_rating: string }>(db, 'SELECT title,content_rating FROM novels WHERE id = $1', [novelId]) : undefined
  const findScenes = promptPipelineVersion === WRITING_PROMPT_PIPELINE_VERSION &&
    (novel?.content_rating === 'general' || novel?.content_rating === 'restricted' || contentPreferences.adultContentMode === 'explicit')
  let planningSnapshot: ContinuationSnapshotV1 | undefined
  let agentContext = storedAgentContext
  try {
    if (!agentContext && kind !== 'write_outline') {
      agentContext = await resolveAgentWritingContext(db, {
        userId: user.id, novelId, afterChapterId: String(body.afterChapterId || '').trim(),
      }, body.agentWriting)
      if (agentContext && kind === 'continue' && !String(body.afterChapterId || '').trim())
        return { ok: false, status: 422, error: '当前会话没有正式章节起点，请使用新写' }
    }
    const selections = parseAnalysisReferenceSelections(body.analysisReferences)
    if (internalSnapshot) await getAnalysisReferences(db, novelId, internalSnapshot.anchor.chapterId,
      (internalSnapshot.analysisReferences || []).map(report => ({ reportId: report.id, revision: report.revision })))
    if (!novelId && selections?.length) return { ok: false, status: 422, error: '请选择分析报告所属作品' }
    if (kind !== 'continue' && body.afterChapterId === null && selections?.length)
      return { ok: false, status: 422, error: '空正文起点不能使用分析报告' }
    if (kind !== 'continue' && novelId && body.afterChapterId !== null) planningSnapshot = internalSnapshot || await buildContinuationSnapshot(
      db, novelId, String(body.afterChapterId || '').trim() || undefined, contentPreferences,
      writingBrief, instruction, selections,
      kind === 'write_chapter' && findScenes ? sceneQuery(body, 1, agentContext, novel?.content_rating === 'general' && contentPreferences.adultContentMode === 'off') : undefined,
    )
  } catch (err) {
    if (err instanceof AiError && [404, 409, 422].includes(err.status))
      return { ok: false, status: err.status as 404 | 409 | 422, error: err.message }
    throw err
  }

  if (kind === 'write_outline') {
    if (!title) return { ok: false, status: 400, error: 'title 必填' }
    const task = await createAiTask(db, {
      userId: user.id,
      novelId,
      kind,
      prompt: instruction || title,
      params: writingTaskParams(body, planningSnapshot, promptPipelineVersion),
    })
    finalizeWritingTask(
      db,
      task.id,
      generateWriting(db, {
        userId: user.id,
        novelId,
        kind,
        title,
        instruction,
        maxTokens: body.maxTokens,
        temperature: body.temperature,
        ...writingOptions(body),
        writingBrief,
        continuationSnapshot: planningSnapshot,
        context: planningSnapshot?.context,
        promptPipelineVersion,
        taskId: task.id,
        ...audit,
      }),
    )
    return { ok: true, task: { id: task.id, batchId: '', total: 1 } }
  }

  if (!novelId) return { ok: false, status: 400, error: 'novelId 必填' }
  if (!novel) return { ok: false, status: 404, error: '小说不存在' }

  if (kind === 'write_chapter') {
    if (!title) return { ok: false, status: 400, error: 'novelId 和 title 必填' }
    const task = await startManuscriptTask(db, {
      userId: user.id,
      novelId,
      kind,
      prompt: instruction || title,
      params: writingTaskParams(body, planningSnapshot, promptPipelineVersion, agentContext),
    }, manuscript)
    finalizeWritingTask(
      db,
      task.id,
      generateWriting(db, {
        userId: user.id,
        novelId,
        kind,
        title: novel.title,
        instruction,
        outline: String(body.outline || '').trim(),
        context: String(body.context || planningSnapshot?.context || '').trim(),
        maxTokens: body.maxTokens,
        temperature: body.temperature,
        ...writingOptions(body),
        agentContext,
        resumeText: manuscript?.content,
        writingBrief,
        continuationSnapshot: planningSnapshot,
        promptPipelineVersion,
        taskId: task.id,
        ...audit,
      }),
    )
    return { ok: true, task: { id: task.id, batchId: '', total: 1 } }
  }

  // continue：串行多章，任务完结状态由 generateContinuationChapters 自己收尾（completed/cancelled）
  const count = Math.max(1, Math.min(20, Math.trunc(Number(body.chapterCount) || 1)))
  const adaptStyle = promptPipelineVersion === WRITING_PROMPT_PIPELINE_VERSION && novel.content_rating === 'general' &&
    contentPreferences.adultContentMode === 'off' && internalSnapshot?.contentPreferences?.adultContentMode !== 'explicit'
  const finalInstruction = String(body.instruction || title || defaultContinuation(adaptStyle)).trim()
  let snapshot = internalSnapshot
  if (!snapshot) {
    try {
      snapshot = await buildContinuationSnapshot(
        db,
        novelId,
        String(body.afterChapterId || '').trim() || undefined,
        contentPreferences,
        writingBrief,
        finalInstruction,
        parseAnalysisReferenceSelections(body.analysisReferences),
        findScenes ? sceneQuery(body, count, agentContext, adaptStyle) : undefined,
      )
    } catch (err) {
      if (err instanceof AiError && [404, 409, 422].includes(err.status)) {
        return { ok: false, status: err.status as 404 | 409 | 422, error: err.message }
      }
      throw err
    }
  }
  if (!snapshot) return { ok: false, status: 422, error: '此书暂无已发布章节，请先使用新写' }
  if (
    !internalSnapshot &&
    body.materialRevision &&
    String(body.materialRevision) !== writingMaterialRevision(snapshot, writingBrief, instruction, String(body.outline || '').trim())
  )
    return { ok: false, status: 409, error: '创作材料或要求已变化，请重新预览上下文' }
  const effectiveContentPreferences = snapshot.contentPreferences || contentPreferences

  const existing = resume?.drafts || []
  const indices = existing.map((draft) => draft.batchIndex)
  const uniqueIndices = new Set(indices)
  const maxExisting = indices.length ? Math.max(...indices) : 0
  if (
    existing.some((draft) => draft.status === 'rejected' || draft.deletedAt > 0 || !draft.result.trim()) ||
    uniqueIndices.size !== indices.length ||
    indices.some((index) => index < 1 || index > count)
  ) {
    return { ok: false, status: 409, error: '本批已有结果编号不连续或状态不确定，请查看已生成内容后新建任务' }
  }
  for (let index = 1; index <= maxExisting; index += 1) {
    if (!uniqueIndices.has(index)) return { ok: false, status: 409, error: '本批已有结果缺少中间章节，无法安全恢复，请新建任务' }
  }
  if (maxExisting >= count) return { ok: false, status: 409, error: '本批内容已全部生成，请查看已生成内容' }
  const context = snapshot.context
  const batchId = resume?.batchId || `continue_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
  const task = await startManuscriptTask(db, {
    userId: user.id,
    novelId,
    kind: 'continue',
    total: count,
    batchId,
    prompt: finalInstruction,
    params: writingTaskParams(body, snapshot, promptPipelineVersion, agentContext),
  }, manuscript)
  if (resume && maxExisting) await updateAiTask(db, task.id, { current: maxExisting, step: `已生成 ${maxExisting} / ${count} 章，断点恢复中` })
  void generateContinuationChapters(db, {
    userId: user.id,
    novelId,
    title: novel.title,
    instruction: finalInstruction,
    context,
    // 大纲按章拆分后逐章下发，避免整份大纲或单章指令被复制到每一章。
    outline: String(body.outline || '').trim(),
    maxTokens: body.maxTokens,
    temperature: body.temperature,
    ...writingOptions(body),
    agentContext,
    resumeText: manuscript?.content,
    batchId,
    taskId: task.id,
    startIndex: maxExisting,
    ...(existing.length ? { existingDrafts: existing } : {}),
    continuationSnapshot: snapshot,
    writingBrief,
    promptPipelineVersion,
    contentPreferences: effectiveContentPreferences,
    ...audit,
  }).catch(async (err) => {
    console.error('[ai] 续写后台任务失败', err)
    const message = err instanceof AiError ? err.message : 'AI 生成失败'
    await updateAiTask(db, task.id, { status: 'failed', error: message }).catch(() => {})
  })
  return { ok: true, task: { id: task.id, batchId, total: count } }
}

function startWritingRoute(kind: 'write_outline' | 'write_chapter' | 'continue') {
  return async (c: Context<AuthEnv>) => {
    const db = getDb()
    const rawBody = (await c.req.json().catch(() => ({}))) as Record<string, any>
    const chapterCount = kind === 'continue' ? Math.max(1, Math.min(20, Math.trunc(Number(rawBody.chapterCount) || 1))) : 1
    const briefResult = validateWritingBrief(rawBody.writingBrief, chapterCount)
    if (briefResult.error) return c.json({ error: briefResult.error }, 422)
    const contentPreferencesResult = validateWritingContentPreferences(rawBody.contentPreferences)
    if (contentPreferencesResult.error) return c.json({ error: contentPreferencesResult.error }, 422)
    const body: Record<string, any> = {
      ...rawBody,
      ...(briefResult.brief ? { writingBrief: briefResult.brief } : {}),
      contentPreferences: contentPreferencesResult.preferences || { ...DEFAULT_WRITING_CONTENT_PREFERENCES },
    }
    // promptPipelineVersion 由服务端决定，不让客户端字段参与 request hash。
    const { promptPipelineVersion: _ignoredPromptPipelineVersion, ...idempotencyBody } = body
    const operationKey = idempotencyKeyFromRequest(c, body)
    return withIdempotency(
      db,
      {
        scope: `ai.writing.${kind}.${c.get('user').id}`,
        operationKey,
        payload: idempotencyBody,
        audit: { actorUserId: c.get('user').id, action: `ai.${kind}`, targetCount: 1 },
      },
      async () => {
        if (!isTextAiConfigured()) return c.json({ error: 'AI 文本服务未配置', code: 'disabled' }, 503)
        const result = await startWritingJob(
          db,
          c.get('user'),
          kind,
          body,
          await auditRequestContext(c, db),
          undefined,
          undefined,
          WRITING_PROMPT_PIPELINE_VERSION,
        )
        if (!result.ok) return c.json({ error: result.error }, result.status)
        return c.json({ ok: true, taskId: result.task.id, batchId: result.task.batchId, total: result.task.total }, 202)
      },
    )
  }
}

aiRoutes.post('/writing/outline', requireAdmin(), startWritingRoute('write_outline'))
aiRoutes.post('/writing/chapter', requireAdmin(), startWritingRoute('write_chapter'))
aiRoutes.post('/writing/continue', requireAdmin(), startWritingRoute('continue'))

// ---------- 管理端 AI 封面生成：后台任务模式，结果落 novel_covers ----------

/**
 * 为小说生成封面：后台任务（与 writing 对称），立即返回 taskId。
 * 生成结果直接落 novel_covers（覆盖式），公开页经 /api/cover/:id 自动生效；
 * 任务记录在 ai_tasks（kind='cover'），可取消/重试；成本记账在 ai_usage。
 */
aiRoutes.post('/cover/generate', requireAdmin(), async (c) => {
  const db = getDb()
  const body = (await c.req.json().catch(() => ({}))) as Record<string, any>
  const novelId = String(body.novelId || '').trim()
  if (!novelId) return c.json({ error: 'novelId 必填' }, 400)
  const novel = await first<{ title: string }>(db, 'SELECT title FROM novels WHERE id = $1', [novelId])
  if (!novel) return c.json({ error: '小说不存在' }, 404)
  const settings = await getAiSettings(db)
  let prompt = ''
  let excerpt: CoverExcerpt | undefined
  try {
    prompt = normalizeCoverPrompt(body.prompt, settings.coverPromptMaxChars)
    excerpt = await verifiedCoverExcerpt(db, novelId, body.excerpt)
  } catch (err) {
    return aiErrorResponse(c, err)
  }
  let promptMode: 'auto' | 'exact'
  try {
    promptMode = normalizeCoverPromptMode(body.promptMode, prompt)
  } catch (err) {
    return aiErrorResponse(c, err)
  }
  if (!isImageAiConfigured()) return c.json({ error: 'AI 图像服务未配置（AI_IMAGE_BASE_URL / AI_IMAGE_API_KEY）', code: 'disabled' }, 503)
  // 文字层默认取运行时设置（未支持中文渲染的模型建议关）；请求显式传布尔时覆盖
  const renderTitle = typeof body.renderTitle === 'boolean' ? body.renderTitle : settings.coverRenderTitle
  const platform = typeof body.platform === 'string' && body.platform ? body.platform : settings.coverPlatform
  const stylePreset = typeof body.stylePreset === 'string' && body.stylePreset ? body.stylePreset : 'auto'
  const composition = typeof body.composition === 'string' && body.composition ? body.composition : 'auto'
  const requestedVariationId = typeof body.variationId === 'string' && body.variationId.trim() ? body.variationId.trim() : ''
  const operationKey = idempotencyKeyFromRequest(c, body)

  return withIdempotency(
    db,
    {
      scope: `ai.cover.generate.${c.get('user').id}`,
      operationKey,
      payload: { novelId, prompt, promptMode, renderTitle, platform, stylePreset, composition, variationId: requestedVariationId || '(generated-once)', ...(excerpt ? { excerpt } : {}) },
      audit: { actorUserId: c.get('user').id, action: 'ai.cover.generate', targetCount: 1 },
    },
    async () => {
      // 默认变体只在幂等处理器首次执行时生成；重放直接复用已保存的响应/任务参数。
      const variationId = requestedVariationId || newCoverVariationId()
      const task = await createAiTask(db, {
        userId: c.get('user').id,
        novelId,
        kind: 'cover',
        total: 1,
        prompt: prompt || '生成封面',
        params: JSON.stringify({
          novelId,
          prompt,
          promptMode,
          renderTitle,
          platform,
          stylePreset,
          composition,
          variationId,
          promptPipelineVersion: COVER_PROMPT_PIPELINE_VERSION,
          ...(excerpt ? { excerpt } : {}),
          ...(operationKey ? { clientRequestId: operationKey } : {}),
        }),
      })
      void generateNovelCover(db, {
        userId: c.get('user').id,
        novelId,
        renderTitle,
        platform,
        stylePreset,
        composition,
        variationId,
        promptMode,
        prompt,
        excerpt,
        ...(promptMode === 'exact' && body.promptMetadata ? { promptMetadata: body.promptMetadata } : {}),
        promptPipelineVersion: COVER_PROMPT_PIPELINE_VERSION,
        taskId: task.id,
        ...(await auditRequestContext(c, db)),
      })
        .then(() => updateAiTask(db, task.id, { status: 'completed', current: 1, step: '封面已生成，待采纳' }))
        .catch(async (err) => {
          console.error('[ai] 封面生成后台任务失败', err)
          const message = err instanceof AiError ? err.message : '封面生成失败'
          await updateAiTask(db, task.id, { status: 'failed', error: message }).catch(() => {})
        })
      return c.json({ ok: true, taskId: task.id, batchId: '', total: 1 }, 202)
    },
  )
})

aiRoutes.post('/cover/prompt', requireAdmin(), withAiResponseStream(async (c) => {
  const db = getDb()
  const body = (await c.req.json().catch(() => ({}))) as Record<string, any>
  const novelId = String(body.novelId || '').trim()
  if (!novelId) return c.json({ error: 'novelId 必填' }, 400)
  const settings = await getAiSettings(db)
  const renderTitle = typeof body.renderTitle === 'boolean' ? body.renderTitle : settings.coverRenderTitle
  const platform = typeof body.platform === 'string' && body.platform ? body.platform : settings.coverPlatform
  const stylePreset = typeof body.stylePreset === 'string' && body.stylePreset ? body.stylePreset : 'auto'
  const composition = typeof body.composition === 'string' && body.composition ? body.composition : 'auto'
  const variationId = typeof body.variationId === 'string' && body.variationId.trim() ? body.variationId.trim() : newCoverVariationId()
  const promptPipelineVersion = COVER_PROMPT_PIPELINE_VERSION
  const operationKey = idempotencyKeyFromRequest(c, body)
  let excerpt: CoverExcerpt | undefined
  try { excerpt = await verifiedCoverExcerpt(db, novelId, body.excerpt) }
  catch (err) { return aiErrorResponse(c, err) }

  // iOS 端请求后台模式：先落任务，再异步执行，App 被挂起后可凭 taskId 恢复结果。
  if (body.async === true) {
    return withIdempotency(
      db,
      {
        scope: `ai.cover.prompt.${c.get('user').id}`,
        operationKey,
        payload: { novelId, renderTitle, platform, stylePreset, composition, variationId, async: true, ...(excerpt ? { excerpt } : {}) },
        audit: { actorUserId: c.get('user').id, action: 'ai.cover.prompt', targetCount: 1 },
      },
      async () => {
        const task = await createAiTask(db, {
          userId: c.get('user').id,
          novelId,
          kind: 'cover_prompt',
          total: 1,
          prompt: '生成封面描述词',
          params: coverPromptTaskParams({
            novelId,
            renderTitle,
            platform,
            stylePreset,
            composition,
            variationId,
            clientRequestId: operationKey,
            promptPipelineVersion,
            excerpt,
          }),
        })
        const audit = await auditRequestContext(c, db)
        void generateCoverPromptTask(db, {
          userId: c.get('user').id,
          novelId,
          renderTitle,
          platform,
          stylePreset,
          composition,
          variationId,
          promptPipelineVersion,
          excerpt,
          taskId: task.id,
          ...audit,
        })
        return c.json({ ok: true, taskId: task.id, batchId: '', total: 1 }, 202)
      },
    )
  }

  return withIdempotency(
    db,
    {
      scope: `ai.cover.prompt.${c.get('user').id}`,
      operationKey,
      payload: { novelId, renderTitle, platform, stylePreset, composition, variationId, async: false, ...(excerpt ? { excerpt } : {}) },
      audit: { actorUserId: c.get('user').id, action: 'ai.cover.prompt', targetCount: 1 },
    },
    async () => {
      try {
        const result = await generateCoverPrompt(db, novelId, { renderTitle, platform, stylePreset, composition, variationId, promptPipelineVersion, excerpt })
        return c.json({ prompt: result.prompt, metadata: result.metadata })
      } catch (err) {
        return aiErrorResponse(c, err)
      }
    },
  )
}))

// ---------- AI 封面候选管理：生成结果先落候选，采纳/弃用由管理员决定 ----------

/** 由服务端合成书名与作者，预览两种尺寸或保存候选。 */
aiRoutes.post('/cover/candidates/:id/lettering', requireAdmin(), async (c) => {
  const body = await c.req.json().catch(() => null)
  const db = getDb(), novelId = String(body?.novelId || ''), id = c.req.param('id')
  const save = body?.save === true
  try {
    if (!save) return c.json(await letterCoverCandidate(db, novelId, id, body?.lettering, false), 200, { 'Cache-Control': 'no-store' })
    const operationKey = idempotencyKeyFromRequest(c, body)
    if (!operationKey) return c.json({ error: '缺少保存排版操作标识' }, 422)
    return await withIdempotency(db, { scope: `ai.cover.lettering.${c.get('user').id}.${id}`, operationKey,
      payload: { novelId, lettering: body?.lettering } }, async () => c.json(await letterCoverCandidate(db, novelId, id, body?.lettering, true)))
  } catch (err) { return aiErrorResponse(c, err) }
})

aiRoutes.post('/cover/inspect', requireAdmin(), async (c) => {
  const body = await c.req.json().catch(() => null)
  try {
    return await withCoverReviewProvider(body?.providerPresetId, async () => c.json(await inspectCoverImages(getDb(), c.get('user').id,
      String(body?.novelId || ''), body?.candidateIds, body?.question, c.req.raw.signal,
      idempotencyKeyFromRequest(c, body), String(body?.providerPresetId || '')), 200, { 'Cache-Control': 'no-store' }))
  } catch (err) { return aiErrorResponse(c, err) }
})

aiRoutes.post('/cover/candidates/:id/edit', requireAdmin(), async (c) => {
  const body = await c.req.json().catch(() => null)
  const db = getDb(), userId = c.get('user').id, id = c.req.param('id'), novelId = String(body?.novelId || '')
  const operationKey = idempotencyKeyFromRequest(c, body)
  if (!operationKey) return c.json({ error: '缺少封面编辑操作标识' }, 422)
  try {
    const legacy = await existingIdempotencyResponse(db, `ai.cover.edit.${userId}.${id}`, operationKey,
      { novelId, area: body?.area, instruction: body?.instruction })
    return legacy ?? c.json(await editCoverCandidate(db, userId, novelId, id, body?.area, body?.instruction, c.req.raw.signal, operationKey),
      200, { 'Cache-Control': 'no-store' })
  } catch (err) { return aiErrorResponse(c, err) }
})

aiRoutes.get('/cover/provider-calls', requireAdmin(), async c => {
  const novelId = c.req.query('novelId')?.trim()
  if (!novelId) return c.json({ error: '请选择作品' }, 422)
  return c.json({ items: await listProviderCalls(getDb(), c.get('user').id, novelId) }, 200, { 'Cache-Control': 'no-store' })
})

aiRoutes.get('/cover/candidates', requireAdmin(), async (c) => {
  const db = getDb()
  const novelId = String(c.req.query('novelId') || '').trim()
  const items = novelId ? await listCoverCandidates(db, novelId) : []
  return c.json({ items, total: items.length }, 200, { 'Cache-Control': 'no-store' })
})

/** 采纳候选：覆盖为当前封面并删除候选，读者端 /api/cover/:id 立即生效。 */
aiRoutes.post('/cover/candidates/:id/adopt', requireAdmin(), async (c) => {
  const db = getDb()
  const id = String(c.req.param('id') || '').trim()
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
  const expectedCoverVersion = String(body.expectedCoverVersion || '').trim() || undefined
  return withIdempotency(
    db,
    {
      scope: `ai.cover.adopt.${c.get('user').id}.${id}`,
      operationKey: idempotencyKeyFromRequest(c, body, ['operationId']),
      payload: { candidateId: id, expectedCoverVersion: expectedCoverVersion || '' },
      audit: { actorUserId: c.get('user').id, action: 'ai.cover.adopt', targetCount: 1 },
    },
    async () => {
      try {
        const result = await adoptCoverCandidate(db, id, { actorId: c.get('user').id, expectedCoverVersion })
        if (!result) return c.json({ error: '候选封面不存在或已被处理' }, 404)
        return c.json({ ok: true, current: result }, 200, { 'Cache-Control': 'no-store' })
      } catch (err) {
        return aiErrorResponse(c, err)
      }
    },
  )
})

/** 弃用候选：删除，不触碰当前封面。 */
aiRoutes.delete('/cover/candidates/:id', requireAdmin(), async (c) => {
  const db = getDb()
  const id = String(c.req.param('id') || '').trim()
  try {
    const ok = await deleteCoverCandidate(db, id)
    if (!ok) return c.json({ error: '候选封面不存在或已被处理' }, 404)
    return c.json({ ok: true }, 200, { 'Cache-Control': 'no-store' })
  } catch (err) { return aiErrorResponse(c, err) }
})

/** upload 之前就按 multipart 上限拒绝，避免 c.req.formData() 把任意大小请求体读进内存。 */
const coverUploadLimit = bodyLimit({
  maxSize: 8 * 1024 * 1024,
  onError: (c) => c.json({ error: '封面上传请求过大，文件不能超过 5MB' }, 413),
})

/** 上传本地图片替换当前封面：直接覆盖 novel_covers（source='upload'），读者端立即生效。 */
aiRoutes.post('/cover/upload', requireAdmin(), coverUploadLimit, async (c) => {
  const db = getDb()
  const form = await c.req.formData().catch(() => null)
  const file = form?.get('cover')
  const novelId = String(form?.get('novelId') || '').trim()
  if (!novelId) return c.json({ error: 'novelId 必填' }, 400)
  const novel = await first<{ id: string }>(db, 'SELECT id FROM novels WHERE id = $1', [novelId])
  if (!novel) return c.json({ error: '小说不存在' }, 404)
  if (!file || typeof (file as File).arrayBuffer !== 'function') return c.json({ error: '请选择图片文件' }, 400)
  const type = String((file as File).type || '')
  if (!['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(type)) {
    return c.json({ error: '封面必须是 JPG/PNG/WebP/GIF' }, 400)
  }
  const data = Buffer.from(await (file as File).arrayBuffer())
  if (!data.byteLength || data.byteLength > MAX_COVER_BYTES) {
    return c.json({ error: `封面不能超过 ${Math.round(MAX_COVER_BYTES / 1024 / 1024)}MB` }, 400)
  }
  const operationBody = { operationId: String(form?.get('operationId') || '') }
  const expectedCoverVersion = String(form?.get('expectedCoverVersion') || '').trim() || undefined
  return withIdempotency(
    db,
    {
      scope: `ai.cover.upload.${c.get('user').id}.${novelId}`,
      operationKey: idempotencyKeyFromRequest(c, operationBody, ['operationId']),
      payload: { novelId, type, bytes: data.byteLength, fileHash: requestHash(data.toString('base64')), expectedCoverVersion: expectedCoverVersion || '' },
      audit: { actorUserId: c.get('user').id, action: 'ai.cover.upload', targetCount: 1 },
    },
    async () => {
      try {
        const result = await replaceCoverForAdmin(db, {
          novelId,
          actorId: c.get('user').id,
          source: 'upload',
          reason: 'upload',
          data: new Uint8Array(data),
          contentType: type,
          expectedCoverVersion,
        })
        return c.json({ ok: true, current: result }, 200, { 'Cache-Control': 'no-store' })
      } catch (err) {
        return aiErrorResponse(c, err)
      }
    },
  )
})

// ---------- 封面历史：只返回元数据，图片通过管理员认证的独立路径读取 ----------

aiRoutes.get('/cover/history/:novelId', requireAdmin(), async (c) => {
  const db = getDb()
  const novelId = String(c.req.param('novelId') || '').trim()
  const current = await getCurrentCoverState(db, novelId)
  if (!current) return c.json({ error: '小说不存在' }, 404)
  const items = await listCoverHistory(db, novelId)
  return c.json({ items, total: items.length, current }, 200, { 'Cache-Control': 'no-store' })
})

aiRoutes.get('/cover/history/:novelId/:id/image', requireAdmin(), async (c) => {
  const novelId = String(c.req.param('novelId') || '').trim()
  const historyId = String(c.req.param('id') || '').trim()
  const image = await getCoverHistoryImage(getDb(), novelId, historyId)
  if (!image) return c.json({ error: '封面历史不存在或已被清理' }, 404)
  return new Response(image.data, {
    status: 200,
    headers: {
      'Content-Type': image.contentType,
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    },
  })
})

aiRoutes.post('/cover/history/:novelId/:id/restore', requireAdmin(), async (c) => {
  const db = getDb()
  const novelId = String(c.req.param('novelId') || '').trim()
  const historyId = String(c.req.param('id') || '').trim()
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
  const expectedCoverVersion = String(body.expectedCoverVersion || '').trim()
  if (!expectedCoverVersion) return c.json({ error: 'expectedCoverVersion 必填以保护恢复操作' }, 422)
  const operationKey = idempotencyKeyFromRequest(c, body, ['operationId'])
  if (!operationKey) return c.json({ error: 'operationId 必填以保证恢复幂等' }, 422)
  return withIdempotency(
    db,
    {
      scope: `ai.cover.history.restore.${c.get('user').id}.${novelId}.${historyId}`,
      operationKey,
      payload: { novelId, historyId, expectedCoverVersion },
      audit: { actorUserId: c.get('user').id, action: 'ai.cover.history.restore', targetCount: 1 },
    },
    async () => {
      try {
        const current = await replaceCoverForAdmin(db, {
          novelId,
          historyId,
          actorId: c.get('user').id,
          source: 'history',
          reason: 'restore',
          expectedCoverVersion,
        })
        return c.json({ ok: true, current }, 200, { 'Cache-Control': 'no-store' })
      } catch (err) {
        return aiErrorResponse(c, err)
      }
    },
  )
})

aiRoutes.post('/writing/titles', requireAdmin(), withAiResponseStream(async (c) => {
  const db = getDb()
  const body = await c.req.json().catch(() => ({}))
  const content = String(body.content || '').trim()
  if (!content) return c.json({ error: 'content 必填' }, 400)
  if (content.length < 20) return c.json({ error: '正文太短，无法生成合适的标题' }, 422)
  try {
    const result = await generateWritingTitles(db, {
      userId: c.get('user').id,
      novelId: String(body.novelId || '').trim(),
      content,
      contextTitle: String(body.contextTitle || '').trim(),
      ...(await auditRequestContext(c, db)),
    })
    return c.json({ titles: result.titles, usage: result.usage })
  } catch (err) {
    return aiErrorResponse(c, err)
  }
}))

// ---------- 情节方向推荐：给作者提供可直接用作续写指令的候选 ----------

/**
 * 基于最近章节上下文推荐若干条情节方向。
 * 用途：续写的 instruction 留空时模型会自由发挥（实测密度在 4-9 之间随机波动），
 * 作者想不出写什么时，可先取候选再挑一条填入指令。
 */
aiRoutes.post('/writing/plot-suggestions', requireAdmin(), withAiResponseStream(async (c) => {
  const db = getDb()
  const body = await c.req.json().catch(() => ({}))
  const novelId = String(body.novelId || '').trim()
  if (!novelId) return c.json({ error: 'novelId 必填' }, 400)
  // 与续写同一套校验：作者的成人内容选择决定方向构成，非法值不该静默降级。
  const contentPreferencesResult = validateWritingContentPreferences(body.contentPreferences)
  if (contentPreferencesResult.error) return c.json({ error: contentPreferencesResult.error }, 422)
  // chapterCount 传了就产出按章大纲，不传就是一行行情节方向。
  const chapterCount =
    body.chapterCount === undefined || body.chapterCount === null || body.chapterCount === ''
      ? undefined
      : Math.max(1, Math.min(20, Math.trunc(Number(body.chapterCount) || 1)))
  const briefResult = validateWritingBrief(body.writingBrief, chapterCount || 20)
  if (briefResult.error) return c.json({ error: briefResult.error }, 422)
  try {
    const result = await generatePlotSuggestions(db, {
      userId: c.get('user').id,
      novelId,
      afterChapterId: String(body.afterChapterId || '').trim() || undefined,
      analysisReferences: parseAnalysisReferenceSelections(body.analysisReferences),
      focus: String(body.focus || '').trim(),
      // 作者选定的情节方向（通常来自推荐候选）。大纲模式据此展开分章，而不是另起一条线。
      plotDirection: String(body.plotDirection || '').trim() || undefined,
      timeoutSeconds: body.timeoutSeconds,
      ...(chapterCount === undefined ? {} : { chapterCount }),
      writingBrief: briefResult.brief,
      contentPreferences: contentPreferencesResult.preferences,
      ...(await auditRequestContext(c, db)),
    })
    return c.json({ suggestions: result.suggestions, ...(result.outline ? { outline: result.outline } : {}), usage: result.usage })
  } catch (err) {
    return aiErrorResponse(c, err)
  }
}))

// Retired archive endpoints are explicit tombstones for older clients. Stored data is preserved.
for (const path of ['/writing/style-profile', '/writing/style-profile/*', '/writing/relationship-profile',
  '/writing/relationship-profile/*', '/writing/plot-state', '/writing/plot-state/*', '/writing/profiles/*', '/writing/memory/*']) {
  aiRoutes.all(path, requireAdmin(), c => c.json({ error: '续写档案已停用，请在 AI 创作中使用小说分析报告', code: 'analysis_required' }, 410))
}

aiRoutes.get('/writing/analysis-references/:novelId', requireAdmin(), async c => {
  try {
    const db = getDb(), novelId = c.req.param('novelId')
    const offset = Number(c.req.query('offset') || 0)
    if (!Number.isSafeInteger(offset) || offset < 0) throw new AiError('invalid', '分页参数无效', 422)
    const loaded = await loadContinuationContext(db, novelId, c.req.query('afterChapterId') || undefined)
    const anchorId = loaded?.anchor.chapterId || ''
    const page = await listAnalysisReferences(db, novelId, anchorId, offset)
    const defaults = offset === 0 ? await getAnalysisReferences(db, novelId, anchorId) : undefined
    const recommended = (defaults?.reports || []).filter(report => !page.reports.some(item => item.id === report.id))
      .map(({ content: _content, sources: _sources, ...report }) => ({ ...report, usable: true, reason: '' }))
    return c.json({ ...page, reports: [...page.reports, ...recommended], ...(defaults ? { defaults: defaults.reports.map(report => ({ reportId: report.id, revision: report.revision })), limited: defaults.limited } : {}) }, 200, { 'Cache-Control': 'no-store' })
  } catch (err) { return aiErrorResponse(c, err) }
})

/** Preview uses the exact same trusted snapshot builder as task submission. */
aiRoutes.get('/writing/drafts/:id/:reviewKind{review|literary-review}', requireAdmin(), async (c) => {
  const db = getDb()
  const draft = await first<GenerationRow>(db, 'SELECT * FROM ai_generations WHERE id = $1 AND deleted_at = 0', [c.req.param('id')])
  if (!draft || !['continue', 'write_chapter'].includes(draft.kind)) return c.json({ error: '草稿不存在' }, 404)
  return c.json(await getWritingReview(db, draft, c.req.param('reviewKind') === 'literary-review'), 200, { 'Cache-Control': 'no-store' })
})

aiRoutes.post('/writing/drafts/:id/:reviewKind{review|literary-review}', requireAdmin(), withAiResponseStream(async (c) => {
  const db = getDb()
  const draft = await first<GenerationRow>(db, "SELECT * FROM ai_generations WHERE id = $1 AND status = 'draft' AND deleted_at = 0", [c.req.param('id')])
  if (!draft || !['continue', 'write_chapter'].includes(draft.kind)) return c.json({ error: '可检查的草稿不存在' }, 404)
  const body = await c.req.json().catch(() => ({}))
  try {
    let params: Record<string, any> = {}
    try {
      params = JSON.parse(draft.params_json || '{}')
    } catch {
      /* legacy draft */
    }
    const task = params.taskId ? await getAiTask(db, String(params.taskId)) : undefined
    let taskParams: Record<string, any> = {}
    try {
      taskParams = JSON.parse(task?.params || '{}')
    } catch {
      /* legacy task */
    }
    const frozen = parseContinuationSnapshot(taskParams.continuationSnapshot) ??
      (c.req.param('reviewKind') === 'literary-review' && !draft.association_revision
        ? (await literaryContext(db, draft.id, draft.novel_id))?.snapshot : undefined)
    const brief = validateWritingBrief(taskParams.writingBrief, Number(taskParams.chapterCount) || 1).brief
    const snapshot = !draft.association_revision && taskParams.analysisContextVersion === 2 && taskParams.afterChapterId === null ? undefined : await buildContinuationSnapshot(
      db,
      draft.novel_id,
      draft.association_revision ? undefined : frozen?.anchor.chapterId || String(taskParams.afterChapterId || '').trim() || undefined,
      frozen?.contentPreferences,
      brief,
      [String(taskParams.instruction || ''), draft.result].join('\n'),
      // A new review checks current usable analysis; retrying generation keeps its frozen revision instead.
      frozen?.analysisReferences?.length === 0 ? [] : undefined,
    )
    const report = await reviewWritingDraft(db, draft, snapshot, {
      literary: c.req.param('reviewKind') === 'literary-review',
      taskInstruction: [taskParams.instruction, brief?.viewpoint, brief?.pace, brief?.objective,
        brief?.chapterGoals.find(goal => goal.index === (params.batchIndex || 1))?.goal].filter(Boolean).join('\n'),
      userId: c.get('user').id,
      expectedRevision: String(body.expectedRevision || ''),
      ...(taskParams.agentContext ? {
        authorRequest: { context: taskParams.agentContext, instruction: String(taskParams.instruction || ''), outline: String(taskParams.outline || '') },
      } : {}),
      ...(await auditRequestContext(c, db)),
    })
    return c.json({ report }, 200, { 'Cache-Control': 'no-store' })
  } catch (err) {
    return aiErrorResponse(c, err)
  }
}))

aiRoutes.post('/writing/materials', requireAdmin(), async (c) => {
  const db = getDb()
  const body = await c.req.json().catch(() => ({}))
  const novelId = String(body.novelId || '').trim()
  const novel = await first<{ title: string; content_rating: string }>(db, 'SELECT title,content_rating FROM novels WHERE id = $1', [novelId])
  if (!novel) return c.json({ error: '小说不存在' }, 404)
  const brief = validateWritingBrief(body.writingBrief, Math.max(1, Math.min(20, Math.trunc(Number(body.chapterCount) || 1))))
  if (brief.error) return c.json({ error: brief.error }, 422)
  const preferences = validateWritingContentPreferences(body.contentPreferences)
  if (preferences.error) return c.json({ error: preferences.error }, 422)
  try {
    const agentContext = await resolveAgentWritingContext(db, {
      userId: c.get('user').id, novelId, afterChapterId: String(body.afterChapterId || '').trim(),
    }, body.agentWriting)
    const adaptStyle = novel.content_rating === 'general' && preferences.preferences?.adultContentMode === 'off'
    const instruction = String(body.instruction || '').trim()
    const outline = String(body.outline || '').trim()
    const snapshot = await buildContinuationSnapshot(
      db,
      novelId,
      String(body.afterChapterId || '').trim() || undefined,
      preferences.preferences,
      brief.brief,
      instruction || String(body.title || '').trim() || defaultContinuation(adaptStyle),
      parseAnalysisReferenceSelections(body.analysisReferences),
      novel.content_rating === 'unknown' && preferences.preferences?.adultContentMode !== 'explicit'
        ? undefined : sceneQuery(body, Math.max(1, Math.min(20, Math.trunc(Number(body.chapterCount) || 1))), agentContext, adaptStyle),
    )
    if (!snapshot) return c.json({ error: '此书暂无已发布章节' }, 422)
    const settings = await getAiSettings(db)
    const compiled = compileWritingPrompt({
      adaptStyle, referenceOnly: novel.content_rating === 'restricted', agentContext,
      kind: 'continue',
      title: novel.title,
      instruction: instruction || String(body.title || '').trim() || defaultContinuation(adaptStyle),
      outline,
      context: snapshot.context,
      writingBrief: brief.brief,
      targetWords: Number(body.targetWords) || undefined,
      chapterCount: Number(body.chapterCount) || 1,
      continuationSnapshot: snapshot,
      contentPreferences: snapshot.contentPreferences,
      writingSystemPrompt: settings.writingSystemPrompt,
    })
    return c.json(
      {
        revision: writingMaterialRevision(snapshot, brief.brief, instruction, outline),
        anchor: snapshot.anchor,
        plan: compiled.plan,
        historicalPassages: snapshot.historicalPassages || [],
        excludedProfiles: [],
        analysisReferences: snapshot.analysisReferences,
        characterCount: compiled.system.length + compiled.user.length,
        recentContextPolicy: '最近三章尾部，总上限 12000 字符；补充匹配的历史正文及所选分析报告。分析结论须结合原文判断，长报告会明确标注截取。',
      },
      200,
      { 'Cache-Control': 'no-store' },
    )
  } catch (err) {
    return aiErrorResponse(c, err)
  }
})

aiRoutes.put('/writing/drafts/:id', requireAdmin(), async (c) => {
  const id = String(c.req.param('id') || '').trim()
  const body = await c.req.json().catch(() => ({}))
  const result = String(body.result ?? '').trim()
  if (!result) return c.json({ error: '内容不能为空' }, 400)
  const before = await getGeneration(getDb(), id)
  const updated = await updateGenerationResult(getDb(), id, result, c.get('user').id)
  if (!updated) return c.json({ error: '草稿不存在、已发布、已删除或不可编辑' }, 409)
  return c.json({
    ok: true,
    id,
    result,
    contentRevision: generationContentRevision(result),
    ...(before ? { quality: generationWritingQuality(before.kind, result, before.params_json) } : {}),
  })
})

// ---------- 草稿选段改写：建议与应用分离，正文以 SHA-256 做乐观并发校验 ----------

aiRoutes.post('/writing/drafts/:id/rewrite', requireAdmin(), async (c) => {
  const db = getDb()
  const id = String(c.req.param('id') || '').trim()
  const draft = await getGeneration(db, id)
  if (!draft || draft.deleted_at || draft.status !== 'draft' || !['write_chapter', 'continue'].includes(draft.kind)) {
    return c.json({ error: '可改写的章节草稿不存在' }, 404)
  }
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
  const baseRevision = String(body.baseRevision || '').trim()
  if (!baseRevision) return c.json({ error: 'baseRevision 必填' }, 422)
  if (generationContentRevision(draft.result) !== baseRevision) return c.json({ error: '草稿正文已变化，请重新选择选段', code: 'content_changed' }, 409)
  const userId = c.get('user').id
  let findingSelection: Awaited<ReturnType<typeof reviewRewriteSelection>> | undefined
  let reviewSessionId = ''
  try {
    if (body.sessionId !== undefined) {
      const session = await getAgentSession(db, userId, String(body.sessionId))
      await scopedAgentDraft(db, session, id)
      reviewSessionId = session.id
    }
    if (body.reviewFinding !== undefined) findingSelection = await reviewRewriteSelection(db, draft, body.reviewFinding)
  } catch (err) { return aiErrorResponse(c, err) }
  const validation = validateRewriteSelection(draft.result, {
    baseRevision,
    startUTF16: body.startUTF16 as number,
    endUTF16: body.endUTF16 as number,
    selectedText: body.selectedText as string,
    mode: body.mode as RewriteMode,
    instruction: body.instruction as string,
    ...findingSelection,
  })
  if (validation.error || !validation.value) return c.json({ error: validation.error || '选区无效' }, 422)
  const operationKey = idempotencyKeyFromRequest(c, body, ['clientRequestId'])
  if (!operationKey) return c.json({ error: 'clientRequestId 必填以保证改写幂等' }, 422)
  const params = buildRewriteTaskParams(id, draft.result, validation.value)
  if (findingSelection?.reviewEvidence) params.reviewEvidence = findingSelection.reviewEvidence
  if (findingSelection?.reviewPlan) params.reviewPlan = findingSelection.reviewPlan
  if (findingSelection?.literaryAdvice) params.literaryAdvice = findingSelection.literaryAdvice
  if (findingSelection?.reviewDraft) params.reviewDraft = findingSelection.reviewDraft
  let previousAgentContext: AgentWritingContext | undefined
  if (body.previousTaskId) {
    const previous = await getAiTask(db, String(body.previousTaskId))
    let previousParams: ReturnType<typeof parseRewriteTaskParams>
    try { previousParams = parseRewriteTaskParams(JSON.parse(previous?.params || '{}')) } catch { previousParams = undefined }
    const previousResult = previousParams && previous ? parseRewriteSuggestion(previous.result, previousParams) : undefined
    if (!previous || previous.userId !== c.get('user').id || previous.kind !== 'rewrite_selection' || previous.status !== 'completed' || !previousParams || !previousResult ||
      previousParams.draftId !== id || previousParams.baseRevision !== baseRevision || previousParams.startUTF16 !== params.startUTF16 || previousParams.endUTF16 !== params.endUTF16)
      return c.json({ error: '上次改写版本与当前草稿选段不匹配' }, 409)
    params.previousSuggestion = previousResult.suggestion
    params.previousTaskId = previous.id
    params.reviewEvidence ??= previousParams.reviewEvidence
    params.reviewPlan ??= previousParams.reviewPlan
    params.literaryAdvice ??= previousParams.literaryAdvice
    params.reviewDraft ??= previousParams.reviewDraft
    previousAgentContext = previousParams.agentContext
  }
  return withIdempotency(
    db,
    {
      scope: `ai.writing.rewrite.${c.get('user').id}.${id}`,
      operationKey,
      payload: { ...params, ...(body.agentWriting === undefined ? {} : { agentWriting: body.agentWriting }), ...(reviewSessionId ? { reviewSessionId } : {}) },
      audit: { actorUserId: c.get('user').id, action: 'ai.writing.rewrite', targetCount: 1 },
    },
    async () => {
      try {
        params.agentContext = await resolveAgentWritingContext(db, {
          userId: c.get('user').id, novelId: draft.novel_id, rewrite: true,
          draftEditId: draft.id, baseRevision: params.baseRevision, selectedText: params.selectedText,
          wholeDraft: params.startUTF16 === 0 && params.endUTF16 === draft.result.length,
        }, body.agentWriting, previousAgentContext)
      } catch (err) {
        return aiErrorResponse(c, err)
      }
      if (!isTextAiConfigured()) return c.json({ error: 'AI 文本服务未配置', code: 'disabled' }, 503)
      const task = await createAiTask(db, {
        userId: c.get('user').id,
        novelId: draft.novel_id,
        kind: 'rewrite_selection',
        total: 1,
        prompt: `改写草稿 ${id} 的选段`,
        params: JSON.stringify({ ...params, ...(operationKey ? { clientRequestId: operationKey } : {}) }),
      })
      if (reviewSessionId) await trackAgentArtifact(db, reviewSessionId, task.id)
      const audit = await auditRequestContext(c, db)
      void runRewriteTask(db, { taskId: task.id, userId: c.get('user').id, params, ...audit }).catch(async (err) => {
        console.error('[ai] 选段改写任务失败', err)
        const message = err instanceof AiError ? err.message : '改写建议生成失败'
        await updateAiTask(db, task.id, { status: 'failed', error: message }).catch(() => {})
      })
      return c.json({ ok: true, taskId: task.id, total: 1, ...(findingSelection ? { selectedText: params.selectedText } : {}) }, 202)
    },
  )
})

aiRoutes.post('/writing/drafts/:id/rewrite/:taskId/apply', requireAdmin(), async (c) => {
  const db = getDb()
  const id = String(c.req.param('id') || '').trim()
  const taskId = String(c.req.param('taskId') || '').trim()
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
  const operationKey = idempotencyKeyFromRequest(c, body, ['operationId'])
  if (!operationKey) return c.json({ error: 'operationId 必填以保证应用幂等' }, 422)
  const task = await getAiTask(db, taskId)
  if (!task || task.kind !== 'rewrite_selection') return c.json({ error: '改写任务不存在' }, 404)
  if (task.status !== 'completed') return c.json({ error: '改写建议尚未完成，不能应用' }, 409)
  let params: ReturnType<typeof parseRewriteTaskParams> = undefined
  try {
    params = parseRewriteTaskParams(task.params ? JSON.parse(task.params) : undefined)
  } catch {
    params = undefined
  }
  const suggestion = params ? parseRewriteSuggestion(task.result, params) : undefined
  if (!params || !suggestion || params.draftId !== id) return c.json({ error: '改写建议与草稿不匹配' }, 409)
  const requestedBaseRevision = String(body.baseRevision || '').trim()
  if (!requestedBaseRevision || requestedBaseRevision !== params.baseRevision)
    return c.json({ error: '应用基底版本不匹配，请重新读取建议', code: 'content_changed' }, 409)
  let selected: ReturnType<typeof resolveRewriteSelection>
  try { selected = resolveRewriteSelection(params.selectedText, suggestion.suggestion, body.selection) }
  catch (error) { return aiErrorResponse(c, error) }
  return withIdempotency(
    db,
    {
      scope: `ai.writing.rewrite.apply.${c.get('user').id}.${id}.${taskId}`,
      operationKey,
      payload: { draftId: id, taskId, baseRevision: requestedBaseRevision,
        ...(body.selection === undefined ? {} : { selection: selected.selection }) },
      audit: { actorUserId: c.get('user').id, action: 'ai.writing.rewrite.apply', targetCount: 1 },
    },
    async () => {
      try {
        const applied = await withTx(db, async (q) => {
          const locked = await q<GenerationRow>('SELECT * FROM ai_generations WHERE id = $1 FOR UPDATE', [id])
          const row = locked.rows[0]
          if (!row || row.deleted_at || row.status !== 'draft' || !['write_chapter', 'continue'].includes(row.kind))
            throw new AiError('conflict', '草稿已发布、删除或不可编辑', 409)
          const currentRevision = generationContentRevision(row.result)
          if (currentRevision !== params!.baseRevision) throw new AiError('conflict', '草稿正文已变化，请重新选择选段', 409)
          const validated = validateRewriteSelection(row.result, params!)
          if (!validated.value) throw new AiError('conflict', validated.error || '原选段已变化，请重新选择', 409)
          for (const evidence of params!.reviewEvidence || []) {
            if (!(await reviewChapterSourceCurrent({ query: q }, row.novel_id, evidence, true)))
              throw new AiError('conflict', '这处修正引用的前文已更新，请重新检查草稿', 409)
          }
          const result = row.result.slice(0, params!.startUTF16) + selected.text + row.result.slice(params!.endUTF16)
          if (!result.trim() || Array.from(result).length > 12000) throw new AiError('invalid', '应用后的正文超出允许范围', 422)
          await q("UPDATE ai_generations SET result = $1 WHERE id = $2 AND status = 'draft' AND deleted_at = 0", [result, id])
          await recordWritingEdit({ query: q }, c.get('user').id, row.novel_id, row.id, row.result, result)
          return { id, result, contentRevision: generationContentRevision(result) }
        })
        return c.json({ ok: true, ...applied }, 200, { 'Cache-Control': 'no-store' })
      } catch (err) {
        return aiErrorResponse(c, err)
      }
    },
  )
})

/** 事务内的业务性失败：回滚后由路由层转成对应的 4xx。 */
class PublishError extends Error {
  constructor(
    readonly httpStatus: 400 | 404 | 409,
    message: string,
    readonly code?: string,
  ) {
    super(message)
    this.name = 'PublishError'
  }
}

aiRoutes.post('/writing/drafts/:id/publish', requireAdmin(), async (c) => {
  const db = getDb()
  const id = String(c.req.param('id') || '').trim()
  const body = await c.req.json().catch(() => ({}))
  if (body.expectedTailId !== undefined && typeof body.expectedTailId !== 'string')
    return c.json({ error: '发布位置无效，请重新预览' }, 422)
  const rowHint = await getGeneration(db, id)
  if (!rowHint || !['write_chapter', 'continue'].includes(rowHint.kind)) return c.json({ error: '可发布的章节草稿不存在' }, 404)
  const requestedNovelId = String(body.novelId || '').trim()
  const novelId = requestedNovelId || String(rowHint.novel_id || '').trim()
  if (!novelId) return c.json({ error: 'novelId、title 和内容必填' }, 400)
  const requestedTitle = String(body.title || '').trim()
  const chapterId = 'ch_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7)
  const now = Date.now()
  try {
    // 插章节、刷计数、改草稿状态放同一事务，任一步失败整体回滚，不留半成品
    const order = await withTx(db, async (q) => {
      // 锁小说行：同一本书的并发发布被串行化，MAX+1 取号不会重复
      const novel = await q<{ id: string; content_rating: string }>('SELECT id, content_rating FROM novels WHERE id = $1 FOR UPDATE', [novelId])
      if (!novel.rows.length) throw new PublishError(404, '小说不存在')
      // 正文必须从小说锁之后重新读取并锁定，不能使用事务外的旧快照。
      const locked = await q<GenerationRow>(
        `SELECT * FROM ai_generations
         WHERE id = $1 AND novel_id = $2 AND deleted_at = 0
         FOR UPDATE`,
        [id, novelId],
      )
      const row = locked.rows[0]
      if (!row || !['write_chapter', 'continue'].includes(row.kind)) throw new PublishError(404, '可发布的章节草稿不存在')
      if (row.status !== 'draft') throw new PublishError(409, '草稿已被发布或不可发布')
      if (body.expectedContentRevision && generationContentRevision(row.result) !== String(body.expectedContentRevision))
        throw new PublishError(409, '草稿已变化，请重新预览后发布', 'content_changed')
      const tail = await latestPublishedChapter({ query: q }, novelId)
      if (body.expectedTailId !== undefined && (tail?.id || '') !== body.expectedTailId)
        throw new PublishError(409, '作品末章已变化，请重新预览发布位置', 'publish_position_changed')
      // 兼容修复前落库的草稿：标题可能仍在正文首行，发布时再解析一次并剥离。
      const parsed = parseContinuationTitle(row.result)
      const storedTitle = draftBatchParams(row.params_json).draftTitle
      const title = requestedTitle || storedTitle || parsed.title
      const content = parsed.title ? parsed.body : row.result
      if (!title || !content.trim()) throw new PublishError(400, 'novelId、title 和内容必填')
      // 必须在小说行锁内读取当前分级；显式 R18 草稿不得静默进入 general/unknown，
      // 正文命中成人信号同样不得进入（参数记录的是意图，正文才是实际要落库的内容）。
      const policy = evaluateWritingPublishPolicy(row, novel.rows[0]!.content_rating, content)
      if (!policy.ok) throw new PublishError(policy.httpStatus, policy.message, policy.code)
      // 带条件更新原子占用草稿：同一草稿并发发布时只有一个请求能成功
      const claimed = await q("UPDATE ai_generations SET status = 'published', chapter_id = $1 WHERE id = $2 AND status = 'draft'", [chapterId, id])
      if (!claimed.rowCount) throw new PublishError(409, '草稿已被发布或不可发布')
      const nextOrder = Number(tail?.sort_order ?? 0) + 1
      await q(
        'INSERT INTO chapters (id, novel_id, title, content, sort_order, word_count, source_url, source_type, ai_task_id, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
        [chapterId, novelId, title, content, nextOrder, content.replace(/<[^>]*>/g, '').length, '', policy.metadata.sourceType, policy.metadata.aiTaskId, now],
      )
      await q('UPDATE novels SET chapter_count = (SELECT COUNT(*) FROM chapters WHERE novel_id = $1), updated_at = $2 WHERE id = $1', [novelId, now])
      return { order: nextOrder, title }
    })
    return c.json({ ok: true, chapter: { id: chapterId, novelId, title: order.title, order: order.order } })
  } catch (err) {
    if (err instanceof PublishError) return c.json({ error: err.message, ...(err.code ? { code: err.code } : {}) }, err.httpStatus)
    throw err
  }
})

/** 从 params_json 取批次字段（batchId / batchIndex / 续写解析出的 draftTitle），解析失败按无批次处理。 */
function draftBatchParams(paramsJson: string): { batchId: string; batchIndex: number; draftTitle: string } {
  try {
    const params = JSON.parse(paramsJson) as Record<string, unknown>
    return {
      batchId: typeof params.batchId === 'string' ? params.batchId : '',
      batchIndex: Number(params.batchIndex) || 0,
      draftTitle: typeof params.draftTitle === 'string' ? params.draftTitle.trim() : '',
    }
  } catch {
    return { batchId: '', batchIndex: 0, draftTitle: '' }
  }
}

/**
 * 整批发布：把一个续写批次的全部草稿按 batchIndex 顺序发布为正式章节。
 * 标题优先使用各章续写解析出的 AI 标题，缺失时回退「第 N 章」（沿现有章节序号递增）。
 */
aiRoutes.post('/writing/batches/:batchId/publish', requireAdmin(), async (c) => {
  const db = getDb()
  const batchId = String(c.req.param('batchId') || '').trim()
  if (!batchId) return c.json({ error: 'batchId 必填' }, 400)
  const body = await c.req.json().catch(() => ({}))

  // LIKE 先粗筛（batchId 由服务端生成，转义只为防御异常输入），再解析 params_json 精确匹配
  const candidates = await all<GenerationRow>(
    db,
    `SELECT * FROM ai_generations WHERE kind = 'continue' AND status = 'draft' AND deleted_at = 0 AND params_json LIKE $1 ORDER BY created_at ASC`,
    [`%"batchId":"${escapeLike(batchId)}"%`],
  )
  const drafts = candidates
    .map((row) => ({ row, batch: draftBatchParams(row.params_json) }))
    .filter((d) => d.batch.batchId === batchId && d.row.result.trim())
    .sort((a, b) => a.batch.batchIndex - b.batch.batchIndex)
  if (!drafts.length) return c.json({ error: '该批次没有可发布的草稿' }, 404)

  const novelId = String(body.novelId || drafts[0]!.row.novel_id || '').trim()
  if (!novelId) return c.json({ error: 'novelId 必填' }, 400)

  const now = Date.now()
  try {
    const published = await withTx(db, async (q) => {
      const novel = await q<{ id: string; content_rating: string }>('SELECT id, content_rating FROM novels WHERE id = $1 FOR UPDATE', [novelId])
      if (!novel.rows.length) throw new PublishError(404, '小说不存在')

      // 先锁定并完整准备本批草稿，所有分级/正文校验通过后才允许任何一条状态变更，
      // 避免批量发布出现“前几章成功、后面才发现显式 R18 不匹配”的半成功结果。
      const prepared: Array<{
        row: GenerationRow
        draftTitle: string
        parsedTitle: string
        content: string
        sourceType: string
        aiTaskId: string
      }> = []
      for (const { row: candidate } of drafts) {
        // 与单条发布保持相同锁顺序：先锁小说，再锁草稿。草稿正文必须在锁内读取。
        const locked = await q<GenerationRow>(
          `SELECT * FROM ai_generations
           WHERE id = $1 AND novel_id = $2 AND deleted_at = 0
           FOR UPDATE`,
          [candidate.id, novelId],
        )
        const row = locked.rows[0]
        if (!row || row.status !== 'draft' || row.kind !== 'continue') continue
        const batch = draftBatchParams(row.params_json)
        if (batch.batchId !== batchId || !row.result.trim()) continue

        // 与单章发布完全相同的冻结参数和当前作品分级校验。
        // 先解析出真正要落库的正文，再交策略判定——正文检测需要的是剥掉标题后的那段。
        const parsed = parseContinuationTitle(row.result)
        const content = parsed.title ? parsed.body : row.result
        if (!content.trim()) throw new PublishError(400, 'novelId、title 和内容必填')
        const policy = evaluateWritingPublishPolicy(row, novel.rows[0]!.content_rating, content)
        if (!policy.ok) {
          // 整批发布会一次性校验全部草稿，错误信息必须指出是哪一章卡住，
          // 否则管理员只看到一条 409 却不知道要改哪一章。
          throw new PublishError(policy.httpStatus, `第 ${batch.batchIndex} 章：${policy.message}`, policy.code)
        }

        prepared.push({
          row,
          draftTitle: batch.draftTitle,
          parsedTitle: parsed.title,
          content,
          sourceType: policy.metadata.sourceType,
          aiTaskId: policy.metadata.aiTaskId,
        })
      }
      if (!prepared.length) throw new PublishError(409, '草稿已被发布或不可发布')

      const max = await q<{ max_order: number }>('SELECT COALESCE(MAX(sort_order), 0)::int AS max_order FROM chapters WHERE novel_id = $1', [novelId])
      let order = Number(max.rows[0]?.max_order || 0)
      const results: Array<{ id: string; title: string; order: number; generationId: string }> = []
      for (const item of prepared) {
        const row = item.row
        const chapterId = 'ch_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7)
        // 原子占用：小说行锁已串行化正常发布竞争；条件仍保留作最后一道状态保护。
        const claimed = await q("UPDATE ai_generations SET status = 'published', chapter_id = $1 WHERE id = $2 AND status = 'draft'", [chapterId, row.id])
        if (!claimed.rowCount) continue
        order += 1
        const title = item.draftTitle || item.parsedTitle || `第 ${order} 章`
        await q(
          'INSERT INTO chapters (id, novel_id, title, content, sort_order, word_count, source_url, source_type, ai_task_id, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
          [chapterId, novelId, title, item.content, order, item.content.replace(/<[^>]*>/g, '').length, '', item.sourceType, item.aiTaskId, now],
        )
        results.push({ id: chapterId, title, order, generationId: row.id })
      }
      if (!results.length) throw new PublishError(409, '草稿已被发布或不可发布')
      await q('UPDATE novels SET chapter_count = (SELECT COUNT(*) FROM chapters WHERE novel_id = $1), updated_at = $2 WHERE id = $1', [novelId, now])
      return results
    })
    return c.json({ ok: true, published, novelId })
  } catch (err) {
    if (err instanceof PublishError) return c.json({ error: err.message, ...(err.code ? { code: err.code } : {}) }, err.httpStatus)
    throw err
  }
})

/** 撤销单条发布：10 秒窗口内删除刚创建的章节并把草稿改回 draft，超时后拒绝。 */
aiRoutes.post('/writing/drafts/:id/unpublish', requireAdmin(), async (c) => {
  const db = getDb()
  const id = String(c.req.param('id') || '').trim()
  if (!id) return c.json({ error: 'id 必填' }, 400)
  const row = await getGeneration(db, id)
  if (!row || row.status !== 'published' || !row.chapter_id || !['write_chapter', 'continue'].includes(row.kind)) {
    return c.json({ error: '可撤销的已发布草稿不存在' }, 404)
  }
  const now = Date.now()
  try {
    await withTx(db, async (q) => {
      const chapter = await q<{ created_at: number }>('SELECT created_at FROM chapters WHERE id = $1', [row.chapter_id])
      if (!chapter.rows.length) throw new PublishError(404, '章节不存在或已被删除')
      if (now - Number(chapter.rows[0]?.created_at || 0) > UNDO_WINDOW_MS) throw new PublishError(409, '已超过 10 秒可撤销窗口')
      // 锁小说行：撤销发布的章节删除与并发发布/编辑串行化，避免取号冲突
      await q('SELECT id FROM novels WHERE id = $1 FOR UPDATE', [row.novel_id])
      await q('DELETE FROM chapters WHERE id = $1', [row.chapter_id])
      await q("UPDATE ai_generations SET status = 'draft', chapter_id = '' WHERE id = $1", [id])
      await q('UPDATE novels SET chapter_count = (SELECT COUNT(*) FROM chapters WHERE novel_id = $1), updated_at = $2 WHERE id = $1', [row.novel_id, now])
    })
    return c.json({ ok: true })
  } catch (err) {
    if (err instanceof PublishError) return c.json({ error: err.message }, err.httpStatus)
    throw err
  }
})

/** 撤销整批发布：10 秒窗口内删除本批刚创建的章节并把草稿改回 draft，超时后拒绝。 */
aiRoutes.post('/writing/batches/:batchId/unpublish', requireAdmin(), async (c) => {
  const db = getDb()
  const batchId = String(c.req.param('batchId') || '').trim()
  if (!batchId) return c.json({ error: 'batchId 必填' }, 400)
  const now = Date.now()
  try {
    const restored = await withTx(db, async (q) => {
      const candidates = await q<GenerationRow>(
        `SELECT * FROM ai_generations WHERE kind = 'continue' AND status = 'published' AND deleted_at = 0 AND params_json LIKE $1`,
        [`%\"batchId\":\"${escapeLike(batchId)}\"%`],
      )
      const published = candidates.rows
        .map((row) => ({ row, batch: draftBatchParams(row.params_json) }))
        .filter((d) => d.batch.batchId === batchId && d.row.chapter_id)
      if (!published.length) throw new PublishError(404, '该批次没有可撤销的已发布草稿')
      // 批次可能跨小说（极少见），按小说逐个锁行
      const novelIds = [...new Set(published.map((d) => d.row.novel_id))]
      for (const novelId of novelIds) {
        await q('SELECT id FROM novels WHERE id = $1 FOR UPDATE', [novelId])
      }
      const undone: string[] = []
      for (const { row } of published) {
        const chapter = await q<{ created_at: number }>('SELECT created_at FROM chapters WHERE id = $1', [row.chapter_id])
        if (!chapter.rows.length) continue
        if (now - Number(chapter.rows[0]?.created_at || 0) > UNDO_WINDOW_MS) throw new PublishError(409, '已超过 10 秒可撤销窗口')
        await q('DELETE FROM chapters WHERE id = $1', [row.chapter_id])
        await q("UPDATE ai_generations SET status = 'draft', chapter_id = '' WHERE id = $1", [row.id])
        undone.push(row.id)
      }
      if (!undone.length) throw new PublishError(404, '该批次没有可撤销的已发布草稿')
      for (const novelId of novelIds) {
        await q('UPDATE novels SET chapter_count = (SELECT COUNT(*) FROM chapters WHERE novel_id = $1), updated_at = $2 WHERE id = $1', [novelId, now])
      }
      return undone
    })
    return c.json({ ok: true, restored: restored.length })
  } catch (err) {
    if (err instanceof PublishError) return c.json({ error: err.message }, err.httpStatus)
    throw err
  }
})

aiRoutes.get('/usage', requireAdmin(), async (c) => {
  const db = getDb()
  const today = startOfToday()
  const [todayUsage, last30d] = await Promise.all([summarizeUsage(db, today), summarizeUsage(db, today - 29 * 86_400_000)])
  return c.json({ today: todayUsage, last30d }, 200, { 'Cache-Control': 'no-store' })
})

const TASK_STATUSES = new Set(['queued', 'running', 'completed', 'failed', 'cancelled'])
const RETRIABLE_TASK_KINDS = new Set([
  'continue',
  'write_outline',
  'write_chapter',
  'rewrite_selection',
  'cover',
  'cover_prompt',
  'plot_state',
  'relationship_profile',
])

aiRoutes.get('/tasks', requireAdmin(), async (c) => {
  const limit = Number.parseInt(c.req.query('limit') || '50', 10) || 50
  const offset = Number.parseInt(c.req.query('offset') || '0', 10) || 0
  const status = TASK_STATUSES.has(c.req.query('status') || '') ? c.req.query('status') : undefined
  const requestedKind = c.req.query('kind') || ''
  const kind = RETRIABLE_TASK_KINDS.has(requestedKind) || ['agent_chat', 'chapter_edit', 'novel_analysis', 'novel_analysis_review'].includes(requestedKind) ? requestedKind : undefined
  const search = c.req.query('q')?.trim()
  const matchingKinds = c.req.query('matchingKinds')?.split(',').filter(Boolean).slice(0, 40)
  const result = await listAiTasks(getDb(), {
    limit, offset, status, kind, viewerUserId: c.get('user').id,
    search, matchingKinds, activeFirst: c.req.query('activeFirst') === '1',
  })
  return c.json({ ...result, limit, offset, supportsSearch: true }, 200, { 'Cache-Control': 'no-store' })
})

/**
 * 订阅单个任务的实时快照：封面描述词任务在前台可通过 SSE 接收增量结果。
 * 任务本身仍以 ai_tasks 为事实来源，客户端断线后可以重新订阅或继续轮询。
 */
aiRoutes.get('/tasks/:id/stream', requireAdmin(), async (c) => {
  const db = getDb()
  const task = await getAiTask(db, String(c.req.param('id') || '').trim())
  if (!task || (task.kind === 'agent_chat' && task.userId !== c.get('user').id)) return c.json({ error: '任务不存在' }, 404)
  return taskStreamResponse(c, db, task)
})

/** 单任务查询：后台续写等长任务由前端轮询此接口看进度。 */
aiRoutes.get('/tasks/:id', requireAdmin(), async (c) => {
  const task = await getAiTask(getDb(), String(c.req.param('id') || '').trim())
  if (!task || (task.kind === 'agent_chat' && task.userId !== c.get('user').id)) return c.json({ error: '任务不存在' }, 404)
  if (task.kind === 'agent_chat' && task.status === 'completed' && c.req.query('includeReply') === '1') {
    const reply = await first<{ content: string }>(getDb(),
      `SELECT e.content FROM ai_agent_events e JOIN ai_agent_sessions s ON s.id = e.session_id
       WHERE e.task_id = $1 AND s.user_id = $2 AND e.role = 'assistant' ORDER BY e.id DESC LIMIT 1`,
      [task.id, c.get('user').id])
    if (reply) return c.json({ task: { ...task, reply: reply.content } }, 200, { 'Cache-Control': 'no-store' })
  }
  return c.json({ task }, 200, { 'Cache-Control': 'no-store' })
})

/** 按真实 taskId 返回本次产生的所有内容；旧 continue 任务退回 batchId 关联并明确 linkage。 */
aiRoutes.get('/tasks/:id/generations', requireAdmin(), async (c) => {
  const db = getDb()
  const taskId = String(c.req.param('id') || '').trim()
  const task = await getAiTask(db, taskId)
  if (!task) return c.json({ error: '任务不存在' }, 404)
  let items = await listTaskGenerations(db, taskId)
  let linkage: 'exact' | 'legacy_batch' | 'unavailable' = items.length ? 'exact' : 'unavailable'
  if (!items.length && task.kind === 'continue' && task.batchId) {
    const results = await listBatchResults(db, task.batchId)
    items = (await Promise.all(results.map((result) => getGenerationDetail(db, result.id)))).filter((item): item is NonNullable<typeof item> => !!item)
    linkage = items.length ? 'legacy_batch' : 'unavailable'
  }
  return c.json({ items, linkage }, 200, { 'Cache-Control': 'no-store' })
})

aiRoutes.post('/tasks/:id/cancel', requireAdmin(), async (c) => {
  const db = getDb()
  const id = String(c.req.param('id') || '').trim()
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
  return withIdempotency(
    db,
    {
      scope: `ai.cancel.${c.get('user').id}.${id}`,
      operationKey: idempotencyKeyFromRequest(c, body, ['operationId']),
      payload: { taskId: id },
      audit: { actorUserId: c.get('user').id, action: 'ai.task.cancel', targetCount: 1 },
    },
    async () => {
      const ok = await cancelAiTask(db, id)
      if (!ok) return c.json({ error: '任务不存在或已经结束' }, 404)
      const task = await getAiTask(db, id)
      if (task?.kind === 'plot_state' || task?.kind === 'relationship_profile')
        await pauseStoryMemory(db, task.novelId, task.kind === 'plot_state' ? 'plot' : 'relationship')
      return c.json({ ok: true })
    },
  )
})

/**
 * 删除已结束的任务记录（completed/failed/cancelled）。
 * 运行中的任务须先取消；这是操作性记录，删除不影响 ai_usage 审计账本。
 */
aiRoutes.delete('/tasks/:id', requireAdmin(), async (c) => {
  const id = String(c.req.param('id') || '').trim()
  if (!id) return c.json({ error: 'id is required' }, 400)
  const ok = await deleteAiTask(getDb(), id)
  if (!ok) return c.json({ error: '任务不存在或仍在运行中，请先取消' }, 404)
  return c.json({ ok: true }, 200, { 'Cache-Control': 'no-store' })
})

/** 按原参数重试失败/取消的创作任务：新建任务执行，原任务保留作为记录。 */
aiRoutes.post('/tasks/:id/retry', requireAdmin(), async (c) => {
  const db = getDb()
  const requestBody = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
  const operationKey = idempotencyKeyFromRequest(c, requestBody, ['operationId'])
  const source = await getAiTask(db, String(c.req.param('id') || '').trim())
  if (!source) return c.json({ error: '任务不存在' }, 404)
  if (source.status !== 'failed' && source.status !== 'cancelled') return c.json({ error: '只有失败或已取消的任务可以重试' }, 409)
  if (!RETRIABLE_TASK_KINDS.has(source.kind)) return c.json({ error: '该任务类型不支持重试' }, 422)

  let body: Record<string, any> | null = null
  try {
    body = source.params ? (JSON.parse(source.params) as Record<string, any>) : null
  } catch {
    body = null
  }
  if (!body) return c.json({ error: '任务未记录原始参数（旧版本创建），无法重试' }, 422)
  if (['continue', 'write_chapter', 'write_outline'].includes(source.kind) && body.analysisContextVersion !== 2)
    return c.json({ error: '旧档案创作任务已停用，请使用小说分析重新创建任务' }, 422)
  const continuationSnapshot = parseContinuationSnapshot(body.continuationSnapshot)
  if (source.kind === 'continue' && !continuationSnapshot) {
    return c.json({ error: '旧档案任务的上下文已退役，请使用小说分析重新创建创作任务' }, 422)
  }
  const { promptPipelineVersion: _storedPromptPipelineVersion, ...retryHashBody } = body
  return withIdempotency(
    db,
    {
      scope: `ai.retry.${c.get('user').id}.${source.id}`,
      operationKey,
      payload: { sourceTaskId: source.id, body: retryHashBody },
      audit: { actorUserId: c.get('user').id, action: 'ai.task.retry', targetCount: 1 },
    },
    async () => {
      if (source.kind === 'plot_state' || source.kind === 'relationship_profile') return c.json({ error: '旧档案任务已停用，请创建小说分析报告' }, 410)
      if (source.kind === 'rewrite_selection') {
        let rewriteParams: ReturnType<typeof parseRewriteTaskParams> = undefined
        try {
          rewriteParams = parseRewriteTaskParams(body)
        } catch {
          rewriteParams = undefined
        }
        if (body.previousTaskId && !body.previousSuggestion && !body.focus)
          return c.json({ error: '旧任务未记录局部范围，请回到原建议重新选择改动' }, 409)
        if (!rewriteParams) return c.json({ error: '任务参数损坏，无法重试' }, 422)
        const draft = await getGeneration(db, rewriteParams.draftId)
        if (!draft || draft.deleted_at || draft.status !== 'draft' || !['write_chapter', 'continue'].includes(draft.kind))
          return c.json({ error: '原草稿已发布、删除或不可编辑，无法重试改写' }, 409)
        if (!isTextAiConfigured()) return c.json({ error: 'AI 文本服务未配置', code: 'disabled' }, 503)
        const task = await createAiTask(db, {
          userId: c.get('user').id,
          novelId: draft.novel_id,
          kind: 'rewrite_selection',
          total: 1,
          prompt: `重试草稿 ${rewriteParams.draftId} 的选段改写`,
          params: JSON.stringify({ ...rewriteParams, ...(operationKey ? { clientRequestId: operationKey } : {}) }),
        })
        const audit = await auditRequestContext(c, db)
        void runRewriteTask(db, { taskId: task.id, userId: c.get('user').id, params: rewriteParams, ...audit }).catch(async (err) => {
          console.error('[ai] 选段改写重试失败', err)
          const message = err instanceof AiError ? err.message : '改写建议生成失败'
          await updateAiTask(db, task.id, { status: 'failed', error: message }).catch(() => {})
        })
        return c.json({ ok: true, taskId: task.id, batchId: '', total: 1 }, 202)
      }

      // 封面任务重试：按原参数（novelId）走独立的封面生成路径
      if (source.kind === 'cover') {
        const novelId = String(body.novelId || '').trim()
        if (!novelId) return c.json({ error: '任务未记录 novelId，无法重试' }, 422)
        const settings = await getAiSettings(db)
        let prompt = ''
        try {
          prompt = normalizeCoverPrompt(body.prompt, settings.coverPromptMaxChars)
        } catch (err) {
          return aiErrorResponse(c, err)
        }
        let promptMode: 'auto' | 'exact'
        try {
          promptMode = normalizeCoverPromptMode(body.promptMode, prompt)
        } catch (err) {
          return aiErrorResponse(c, err)
        }
        if (!isImageAiConfigured()) return c.json({ error: 'AI 图像服务未配置', code: 'disabled' }, 503)
        const renderTitle = typeof body.renderTitle === 'boolean' ? body.renderTitle : settings.coverRenderTitle
        const platform = typeof body.platform === 'string' && body.platform ? body.platform : settings.coverPlatform
        const stylePreset = typeof body.stylePreset === 'string' && body.stylePreset ? body.stylePreset : 'auto'
        const composition = typeof body.composition === 'string' && body.composition ? body.composition : 'auto'
        const variationId = typeof body.variationId === 'string' && body.variationId.trim() ? body.variationId.trim() : newCoverVariationId()
        const excerpt = body.excerpt as CoverExcerpt | undefined
        const resolvedCoverPipeline = resolveStoredPipelineVersion(body.promptPipelineVersion, COVER_PROMPT_PIPELINE_VERSION, 2)
        if (resolvedCoverPipeline.error || !resolvedCoverPipeline.version) return c.json({ error: resolvedCoverPipeline.error || '提示词流水线版本无效' }, 422)
        const promptPipelineVersion = resolvedCoverPipeline.version
        const task = await createAiTask(db, {
          userId: c.get('user').id,
          novelId,
          kind: 'cover',
          total: 1,
          prompt: prompt || '生成封面',
          params: JSON.stringify({
            novelId,
            prompt,
            promptMode,
            renderTitle,
            platform,
            stylePreset,
            composition,
            variationId,
            promptPipelineVersion,
            ...(excerpt ? { excerpt } : {}),
            ...(operationKey ? { clientRequestId: operationKey } : {}),
          }),
        })
        const audit = await auditRequestContext(c, db)
        void generateNovelCover(db, {
          userId: c.get('user').id,
          novelId,
          renderTitle,
          platform,
          stylePreset,
          composition,
          variationId,
          promptMode,
          prompt,
          promptPipelineVersion,
          excerpt,
          taskId: task.id,
          ...audit,
        })
          .then(() => updateAiTask(db, task.id, { status: 'completed', current: 1, step: '封面已生成，待采纳' }))
          .catch(async (err) => {
            console.error('[ai] 封面重试任务失败', err)
            const message = err instanceof AiError ? err.message : '封面生成失败'
            await updateAiTask(db, task.id, { status: 'failed', error: message }).catch(() => {})
          })
        return c.json({ ok: true, taskId: task.id, batchId: '', total: 1 }, 202)
      }

      if (source.kind === 'cover_prompt') {
        const novelId = String(body.novelId || '').trim()
        if (!novelId) return c.json({ error: '任务未记录 novelId，无法重试' }, 422)
        const renderTitle = typeof body.renderTitle === 'boolean' ? body.renderTitle : true
        const platform = typeof body.platform === 'string' && body.platform ? body.platform : 'default'
        const stylePreset = typeof body.stylePreset === 'string' && body.stylePreset ? body.stylePreset : 'auto'
        const composition = typeof body.composition === 'string' && body.composition ? body.composition : 'auto'
        const variationId = typeof body.variationId === 'string' && body.variationId.trim() ? body.variationId.trim() : newCoverVariationId()
        const excerpt = body.excerpt as CoverExcerpt | undefined
        const resolvedCoverPipeline = resolveStoredPipelineVersion(body.promptPipelineVersion, COVER_PROMPT_PIPELINE_VERSION, 2)
        if (resolvedCoverPipeline.error || !resolvedCoverPipeline.version) return c.json({ error: resolvedCoverPipeline.error || '提示词流水线版本无效' }, 422)
        const promptPipelineVersion = resolvedCoverPipeline.version
        const task = await createAiTask(db, {
          userId: c.get('user').id,
          novelId,
          kind: 'cover_prompt',
          total: 1,
          prompt: '生成封面描述词',
          params: coverPromptTaskParams({
            novelId,
            renderTitle,
            platform,
            stylePreset,
            composition,
            variationId,
            clientRequestId: operationKey || newCoverVariationId(),
            promptPipelineVersion,
            excerpt,
          }),
        })
        const audit = await auditRequestContext(c, db)
        void generateCoverPromptTask(db, {
          userId: c.get('user').id,
          novelId,
          renderTitle,
          platform,
          stylePreset,
          composition,
          variationId,
          promptPipelineVersion,
          excerpt,
          taskId: task.id,
          ...audit,
        })
        return c.json({ ok: true, taskId: task.id, batchId: '', total: 1 }, 202)
      }

      if (!isTextAiConfigured()) return c.json({ error: 'AI 文本服务未配置', code: 'disabled' }, 503)

      // 断点恢复：continue 任务重试时，先取原批次已生成的草稿，从已完成处接续，避免全量重来
      const resume = source.kind === 'continue' && source.batchId ? await loadResumeDrafts(db, source.batchId) : undefined
      // 旧任务没有版本字段，恢复时必须保留 legacy 消息协议；新任务沿用原版本。
      const resolvedWritingPipeline = resolveStoredPipelineVersion(body.promptPipelineVersion, WRITING_PROMPT_PIPELINE_VERSION, 1)
      if (resolvedWritingPipeline.error || !resolvedWritingPipeline.version)
        return c.json({ error: resolvedWritingPipeline.error || '提示词流水线版本无效' }, 422)
      const retryPromptPipelineVersion = resolvedWritingPipeline.version
      const retryWritingBody = { ...body, promptPipelineVersion: retryPromptPipelineVersion }
      const result = await startWritingJob(
        db,
        c.get('user'),
        source.kind as 'write_outline' | 'write_chapter' | 'continue',
        { ...retryWritingBody, ...(operationKey ? { clientRequestId: operationKey } : {}) },
        await auditRequestContext(c, db),
        resume,
        continuationSnapshot,
        retryPromptPipelineVersion,
        body.agentContext,
      )
      if (!result.ok) return c.json({ error: result.error }, result.status)
      return c.json({ ok: true, taskId: result.task.id, batchId: result.task.batchId, total: result.task.total }, 202)
    },
  )
})

// ---------- 审计接口 ----------

/** 用户级 AI 用量审计：按用户聚合统计 */
aiRoutes.get('/audit/users', requireAdmin(), async (c) => {
  const db = getDb()
  const limit = Math.min(Number.parseInt(c.req.query('limit') || '50', 10) || 50, 200)
  const offset = Number.parseInt(c.req.query('offset') || '0', 10) || 0

  const rows = await all<Record<string, unknown>>(
    db,
    `SELECT
      u.id, u.username, u.display_name,
      COUNT(g.id)::int AS call_count,
      SUM(g.prompt_tokens)::int AS total_prompt_tokens,
      SUM(g.completion_tokens)::int AS total_completion_tokens,
      COALESCE(SUM(g.cost_millicents) FILTER (WHERE g.cost_reported), 0)::numeric AS total_cost_millicents,
      MAX(g.created_at) AS last_call_at
    FROM users u
    INNER JOIN ai_usage g ON g.user_id = u.id
    GROUP BY u.id, u.username, u.display_name
    HAVING COUNT(g.id) > 0
    ORDER BY total_cost_millicents DESC
    LIMIT $1 OFFSET $2`,
    [limit, offset],
  )

  const totalRow = await first<{ total: number }>(db, 'SELECT COUNT(DISTINCT user_id)::int AS total FROM ai_usage')

  return c.json(
    {
      users: rows.map((r) => ({
        id: String(r.id),
        username: String(r.username || ''),
        displayName: String(r.display_name || ''),
        callCount: Number(r.call_count) || 0,
        totalPromptTokens: Number(r.total_prompt_tokens) || 0,
        totalCompletionTokens: Number(r.total_completion_tokens) || 0,
        totalCostMillicents: Number(r.total_cost_millicents) || 0,
        lastCallAt: Number(r.last_call_at) || 0,
      })),
      total: totalRow?.total || 0,
      limit,
      offset,
    },
    200,
    { 'Cache-Control': 'no-store' },
  )
})

/** 详细调用记录：支持任务、用户、类型、时间筛选。 */
aiRoutes.get('/audit/calls', requireAdmin(), async (c) => {
  const db = getDb()
  const taskId = c.req.query('taskId')?.trim()
  const requestTraffic = taskId ? await readAiTaskRequestTraffic(db, taskId, c.get('user').id) : undefined
  if (taskId && requestTraffic === undefined) return c.json({ error: '任务不存在' }, 404)
  const userId = c.req.query('userId')
  const type = c.req.query('type')
  const from = Number.parseInt(c.req.query('from') || '0', 10) || 0
  const to = Number.parseInt(c.req.query('to') || String(Date.now()), 10) || Date.now()
  const requestedLimit = Number.parseInt(c.req.query('limit') || '50', 10)
  const limit = Math.min(Math.max(Number.isFinite(requestedLimit) ? requestedLimit : 50, 10), 100)
  const offset = Number.parseInt(c.req.query('offset') || '0', 10) || 0

  const conditions = ['u.created_at >= $1', 'u.created_at <= $2']
  const params: unknown[] = [from, to]
  if (taskId) {
    params.push(taskId)
    conditions.push(`u.task_id <> '' AND u.task_id = $${params.length}`)
  }

  if (userId) {
    params.push(userId)
    conditions.push(`u.user_id = $${params.length}`)
  }

  if (type) {
    params.push(type)
    conditions.push(`u.generation_type = $${params.length}`)
  }

  const where = conditions.join(' AND ')

  const rows = await all<Record<string, unknown>>(
    db,
    `SELECT
      u.id, u.generation_type, u.model, u.prompt_tokens, u.completion_tokens, u.token_usage_reported, u.image_count, u.ip_address, u.user_agent,
      u.cost_millicents, u.cost_reported, u.upstream_request_id, u.cost_source, u.cost_currency, u.cache_read_tokens, u.cache_write_tokens, u.reasoning_tokens, u.created_at, u.user_id, u.novel_id, u.chapter_id,
      usr.id AS current_user_id, usr.username, usr.display_name, usr.updated_at AS user_updated_at,
      n.title AS novel_title,
      c.title AS chapter_title
    FROM ai_usage u
    LEFT JOIN users usr ON usr.id = u.user_id
    LEFT JOIN novels n ON n.id = u.novel_id
    LEFT JOIN chapters c ON c.id = u.chapter_id
    WHERE ${where}
    ORDER BY u.created_at DESC
    LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, offset],
  )

  const totalRow = await first<{ total: number }>(db, `SELECT COUNT(*)::int AS total FROM ai_usage u WHERE ${where}`, params)

  return c.json(
    {
      calls: rows.map((r) => ({
        id: String(r.id),
        type: String(r.generation_type || ''),
        model: String(r.model || ''),
        promptTokens: Number(r.prompt_tokens) || 0,
        completionTokens: Number(r.completion_tokens) || 0,
        ...(taskId ? { tokenUsageReported: r.token_usage_reported ?? null } : {}),
        imageCount: Number(r.image_count) || 0,
        costMillicents: Number(r.cost_millicents) || 0,
        costReported: Boolean(r.cost_reported),
        upstreamRequestId: String(r.upstream_request_id || ''),
        costSource: String(r.cost_source || ''),
        costCurrency: String(r.cost_currency || ''),
        cacheReadTokens: r.cache_read_tokens == null ? null : Number(r.cache_read_tokens),
        cacheWriteTokens: r.cache_write_tokens == null ? null : Number(r.cache_write_tokens),
        reasoningTokens: r.reasoning_tokens == null ? null : Number(r.reasoning_tokens),
        createdAt: Number(r.created_at) || 0,
        userId: String(r.user_id || ''),
        username: String(r.username || ''),
        displayName: String(r.display_name || ''),
        avatarUrl: userAvatarUrl(String(r.current_user_id || ''), Number(r.user_updated_at) || 0),
        novelId: String(r.novel_id || ''),
        novelTitle: String(r.novel_title || ''),
        chapterId: String(r.chapter_id || ''),
        chapterTitle: String(r.chapter_title || ''),
        ipAddress: String(r.ip_address || ''),
        userAgent: String(r.user_agent || ''),
      })),
      total: totalRow?.total || 0,
      limit,
      offset,
      ...(taskId ? { requestTraffic } : {}),
    },
    200,
    { 'Cache-Control': 'no-store' },
  )
})

/** 成本趋势：按天聚合，用于图表展示 */
aiRoutes.get('/audit/trend', requireAdmin(), async (c) => {
  const db = getDb()
  const days = Math.min(Number.parseInt(c.req.query('days') || '30', 10) || 30, 365)
  const from = Date.now() - days * 86_400_000

  const rows = await all<Record<string, unknown>>(
    db,
    `SELECT
      TO_CHAR(TO_TIMESTAMP(created_at / 1000), 'YYYY-MM-DD') AS date,
      COUNT(*)::int AS calls,
      SUM(prompt_tokens)::int AS prompt_tokens,
      SUM(completion_tokens)::int AS completion_tokens,
      COALESCE(SUM(cost_millicents) FILTER (WHERE cost_reported), 0)::numeric AS cost_millicents,
      COALESCE(SUM(cache_read_tokens), 0)::bigint AS cache_read_tokens,
      COALESCE(SUM(cache_write_tokens), 0)::bigint AS cache_write_tokens,
      COALESCE(SUM(reasoning_tokens), 0)::bigint AS reasoning_tokens,
      COUNT(cache_read_tokens)::int AS cache_read_reported_calls,
      COUNT(cache_write_tokens)::int AS cache_write_reported_calls,
      COUNT(*) FILTER (WHERE cost_reported)::int AS cost_reported_calls
    FROM ai_usage
    WHERE created_at >= $1
    GROUP BY date
    ORDER BY date ASC`,
    [from],
  )

  return c.json(
    {
      trend: rows.map((r) => ({
        date: String(r.date),
        calls: Number(r.calls) || 0,
        promptTokens: Number(r.prompt_tokens) || 0,
        completionTokens: Number(r.completion_tokens) || 0,
        costMillicents: Number(r.cost_millicents) || 0,
        costReportedCalls: Number(r.cost_reported_calls) || 0,
        cacheReadTokens: Number(r.cache_read_tokens) || 0,
        cacheWriteTokens: Number(r.cache_write_tokens) || 0,
        reasoningTokens: Number(r.reasoning_tokens) || 0,
        cacheReadReportedCalls: Number(r.cache_read_reported_calls) || 0,
        cacheWriteReportedCalls: Number(r.cache_write_reported_calls) || 0,
      })),
      days,
    },
    200,
    { 'Cache-Control': 'no-store' },
  )
})

// ---------- 已生成内容管理 ----------

/** 已生成内容列表：默认只看已发布（读者可见）的，支持按类型/状态筛选。 */
aiRoutes.get('/generations', requireAdmin(), async (c) => {
  const db = getDb()
  const allowedKinds = new Set(['summary', 'catchup', 'continue', 'write_outline', 'write_chapter'])
  const kind = allowedKinds.has(c.req.query('kind') || '') ? c.req.query('kind') : undefined
  // 统一的“已生成内容”默认仍保持读者范围；需要查看全部内容时显式传 all。
  const scope = c.req.query('scope')
  const scopedKinds = scope === 'writing' ? ['continue', 'write_outline', 'write_chapter'] : scope === 'reader' ? ['summary', 'catchup'] : undefined
  const requestedStatus = c.req.query('status')
  const status =
    requestedStatus === 'all'
      ? undefined
      : requestedStatus === 'published' || requestedStatus === 'draft' || requestedStatus === 'rejected'
        ? requestedStatus
        : 'published'
  const requestedLimit = Number.parseInt(c.req.query('limit') || '50', 10)
  const limit = Math.min(Math.max(Number.isFinite(requestedLimit) ? requestedLimit : 50, 10), 100)
  const offset = Number.parseInt(c.req.query('offset') || '0', 10) || 0

  const groupBatches = c.req.query('groupBatches') === 'true'
  const novelId = c.req.query('novelId')?.trim().slice(0, 200)
  const { items, total } = await listGenerationDetails(db, { q: c.req.query('q'), novelId, kind, kinds: scopedKinds, status, limit, offset, groupBatches, association: c.req.query('association') })
  return c.json({ items, total, limit, offset, novelId: novelId || null }, 200, { 'Cache-Control': 'no-store' })
})

/** 单条管理端生成详情：用于编辑页刷新和发布响应丢失后的精确核对。 */
aiRoutes.get('/generations/:id', requireAdmin(), async (c) => {
  const id = String(c.req.param('id') || '').trim()
  if (!id) return c.json({ error: '生成内容 ID 必填' }, 400)
  const item = await getGenerationDetail(getDb(), id)
  if (!item) return c.json({ error: '生成内容不存在' }, 404)
  return c.json({ item }, 200, { 'Cache-Control': 'no-store' })
})

/** 删除单条已生成内容：软删除（10 秒内可撤销），读者再访问该章/该回顾时会重新生成（计配额）。 */
aiRoutes.delete('/generations/:id', requireAdmin(), async (c) => {
  const id = String(c.req.param('id') || '').trim()
  if (!id) return c.json({ error: 'id is required' }, 400)

  const removed = await deleteGeneration(getDb(), id)
  if (!removed) return c.json({ error: '内容不存在或已删除' }, 404)
  return c.json({ ok: true }, 200, { 'Cache-Control': 'no-store' })
})

aiRoutes.post('/generations/batch-delete', requireAdmin(), async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { ids?: unknown; operationId?: unknown }
  const ids = Array.isArray(body.ids) ? body.ids.map((id) => String(id)) : []
  if (!ids.length) return c.json({ error: '请选择要删除的内容' }, 400)
  const db = getDb()
  return withIdempotency(
    db,
    {
      scope: `ai.generations.batch-delete.${c.get('user').id}`,
      operationKey: idempotencyKeyFromRequest(c, body, ['operationId']),
      payload: { ids },
      audit: { actorUserId: c.get('user').id, action: 'ai.generations.batch-delete', targetCount: ids.length },
    },
    async () => {
      const deleted = await deleteGenerations(db, ids)
      return c.json({ ok: true, deleted, ids }, 200, { 'Cache-Control': 'no-store' })
    },
  )
})

/** 撤销软删除：仅 10 秒窗口内的记录可恢复（配合批量删除的「撤销」toast）。 */
aiRoutes.post('/generations/restore', requireAdmin(), async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { ids?: unknown }
  const ids = Array.isArray(body.ids) ? body.ids.map((id) => String(id)) : []
  if (!ids.length) return c.json({ error: '请选择要恢复的内容' }, 400)
  const restored = await restoreGenerations(getDb(), ids)
  return c.json({ ok: true, restored }, 200, { 'Cache-Control': 'no-store' })
})

/** AiError → HTTP：客户端只拿到 code 与可展示文案，上游细节留在服务端日志。 */
function aiErrorResponse(c: Context, err: unknown) {
  if (err instanceof ReaderQuotaExceededError) {
    return c.json({ error: err.message, code: 'quota_exceeded', ...err.quota }, 429)
  }
  if (err instanceof AiError) {
    const status =
      err.code === 'disabled'
        ? 503
        : err.code === 'invalid' || err.code === 'truncated'
          ? 422
          : err.code === 'conflict'
            ? 409
            : err.code === 'timeout'
              ? 504
              : 502
    return c.json({ error: err.message, code: err.code }, status)
  }
  console.error('[ai]', err)
  return c.json({ error: 'AI 服务异常', code: 'upstream' }, 502)
}
