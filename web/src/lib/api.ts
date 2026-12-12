import type { BookshelfGroup, ShelfEdit } from '@shared/bookshelf-organization'
import type { ReadingEvent, ReadingStats } from '@shared/reading-stats'
import type { GenerationAssociation, GenerationAssociationPreview, GenerationAssociationRequest } from '@shared/ai-generation-association'
import type { ChallengeConfiguration, SecurityAction } from '@shared/security'
import type { SourceRelayCheckResponse, SourceRelayStatus } from '@shared/source-relay-status'
import { requestSecurityChallenge } from './security-challenge'
import { withChapterRetry } from './chapter-retry'
import type { MailSettings, MailSettingsInput } from '@shared/mail-settings'
import type { WritingQualityReport } from '@shared/ai-writing-quality'
import type { StoryGraphResponse } from '@shared/story-graph'
import type { AiReasoningMode, AiTextProgress } from '@shared/ai-text-progress'
import { readAiResponse, type AiProgressHandler } from './ai-stream'
export type { AiReasoningMode, AiTextProgress } from '@shared/ai-text-progress'
import { normalizePlotTimeoutSeconds, PLOT_TIMEOUT_RESPONSE_GRACE_MS } from '@shared/ai-plot-timeout'
import type { MemoryRebuildPlan, MemoryRebuildRequest, MemoryKind } from '@shared/story-memory-rebuild'
/**
 * API 客户端 —— 类型化 fetch 封装（由 Novel-KV js/api.js 平移）。
 * Cookie 会话、公开账号缓存标记、AbortSignal.timeout 超时、
 * 通用 request(method, path, body, useAuth)。
 */
import { getStorageScope, getStorageUser, setStorageUser } from './storage'
import { acknowledgeProgress } from './progress-outbox'
import { confirmsProgressWrite, decodeTaskResponse, decodeUsageResponse, type ProgressWriteState } from './client-response-contract'
import type { ChapterIllustration } from '@shared/chapter-illustrations'
import type { LegacyReadingData, ReadingDataPreview, ReadingDataResult } from '@shared/reading-data'
import type { LocalBookmark } from '@shared/types'
import type {
  BookImportAiReview,
  BookImportBoundaryImpact,
  BookImportBoundaryOverride,
  BookImportCommitResult,
  BookImportHistoryItem,
  BookImportPreview,
  BookImportRollbackResult,
  ChapterFull,
  ChapterMeta,
  Comment,
  ContentRating,
  AdminNovelIndexResponse,
  Novel,
  NovelListResponse,
  ReaderDevice,
  ReaderSettings,
  Thought,
  User,
} from '@shared/types'

/** API base：Vite 注入 VITE_API_BASE（生产经 NOVEL_API_BASE define），默认同源 /api。 */
function resolveBase(): string {
  const env = (import.meta as { env?: Record<string, string | undefined> }).env
  const injected = env?.VITE_API_BASE || ((globalThis as Record<string, unknown>).__NOVEL_API_BASE__ as string | undefined)
  const base = String(injected || '/api').trim() || '/api'
  return base.replace(/\/+$/, '')
}

export const API_BASE = resolveBase()

function normalizePath(path: string): string {
  path = String(path || '')
  if (/^https?:\/\//i.test(path)) return path
  if (path.startsWith('/api/')) path = path.slice(4)
  if (path === '/api') path = ''
  if (!path || path[0] === '?' || path[0] === '#') return path
  return path[0] === '/' ? path : '/' + path
}

export function url(path: string): string {
  const p = normalizePath(path)
  if (/^https?:\/\//i.test(p)) return p
  return API_BASE + p
}

// ---------- 会话缓存标记（兼容启动时迁移旧 token，不用于请求认证） ----------

const TOKEN_KEY = 'user_session_marker'
const LEGACY_TOKEN_KEY = 'user_session_token'

// 当前登录用户的去重缓存（见 authApi.meCached），token 变化时由 clearToken 失效
let mePromise: Promise<{ user: User | null }> | null = null
let mePromiseToken = ''

export function getToken(): string {
  try {
    return (
      localStorage.getItem(TOKEN_KEY) ||
      sessionStorage.getItem(TOKEN_KEY) ||
      localStorage.getItem(LEGACY_TOKEN_KEY) ||
      sessionStorage.getItem(LEGACY_TOKEN_KEY) ||
      ''
    )
  } catch {
    return ''
  }
}

export function setToken(_token: string, persist = false): void {
  clearToken()
  try {
    // This public marker only invalidates caches across tabs; it cannot authenticate.
    localStorage.setItem(TOKEN_KEY, crypto.randomUUID())
    localStorage.setItem('user_session_persist', persist ? '1' : '0')
  } catch {
    /* ignore unavailable storage */
  }
}

export function clearToken(): void {
  // token 变化 ⇒ 身份缓存必须失效（setToken 内部先调本函数，登录/登出/换 token 全覆盖），
  // 否则同一会话内换账号会从 meCached 拿到上一个用户的身份
  mePromise = null
  mePromiseToken = ''
  try {
    localStorage.removeItem(LEGACY_TOKEN_KEY)
    sessionStorage.removeItem(LEGACY_TOKEN_KEY)
    localStorage.removeItem(TOKEN_KEY)
    sessionStorage.removeItem(TOKEN_KEY)
    setStorageUser(null)
  } catch {
    /* ignore */
  }
}

export function isAuthenticated(): boolean {
  return !!getToken()
}

export function authHeaders(headers: Record<string, string> = {}): Record<string, string> {
  const result = { ...headers }
  result['X-Session-Transport'] = 'cookie'
  result['X-ZZ-CSRF'] = '1'
  const owner = getStorageUser()
  if (owner) result['X-ZZ-Account'] = owner
  return result
}

/** 为一次管理员副作用生成可重放的客户端操作 ID。 */
export function newOperationId(prefix = 'operation'): string {
  const randomUUID = globalThis.crypto?.randomUUID
  const suffix = typeof randomUUID === 'function' ? randomUUID.call(globalThis.crypto) : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
  return `${prefix}-${suffix}`
}

export function operationHeaders(operationId: string): Record<string, string> {
  return operationId ? { 'Idempotency-Key': operationId } : {}
}

let accountQueue: Promise<unknown> = Promise.resolve()
function accountMutation<T>(operation: () => Promise<T>, expected?: string): Promise<T> {
  const run = () => {
    if (expected !== undefined && expected !== getToken()) throw new Error('登录状态已变化，请重新操作')
    return operation()
  }
  const execute = async (): Promise<T> => {
    if (navigator.locks) return await navigator.locks.request('zz-browser-session', run)
    return await run()
  }
  const result = accountQueue.catch(() => {}).then(execute)
  accountQueue = result.then(
    () => {},
    () => {},
  )
  return result
}

let migration: Promise<void> | null = null
function migrateBrowserSession(): Promise<void> {
  const legacy = localStorage.getItem(LEGACY_TOKEN_KEY) || sessionStorage.getItem(LEGACY_TOKEN_KEY)
  if (!legacy) return Promise.resolve()
  if (!migration) {
    const remember = !!localStorage.getItem(LEGACY_TOKEN_KEY)
    migration = accountMutation(() => request('POST', '/auth/web-session', { remember }, false, { Authorization: `Bearer ${legacy}` }), legacy)
      .then(() => {
        if ((localStorage.getItem(LEGACY_TOKEN_KEY) || sessionStorage.getItem(LEGACY_TOKEN_KEY)) === legacy) setToken('', remember)
      })
      .finally(() => {
        migration = null
      })
  }
  return migration
}

// ---------- 请求 ----------

export interface ApiError extends Error {
  status?: number
  data?: unknown
  retryAfter?: number
}

/** 服务端拒绝读取限制级内容时，页面应展示解锁提示而不是误报资源不存在。 */
export function isRestrictedContentError(error: unknown): boolean {
  const apiError = error as ApiError | null
  const data = apiError?.data as { code?: unknown } | undefined
  return apiError?.status === 403 && data?.code === 'restricted_content'
}

const API_TIMEOUT_MS = 30000

function timedFetch(input: RequestInfo | URL, opts: RequestInit = {}, timeoutMs = API_TIMEOUT_MS): Promise<Response> {
  if (!opts.signal && typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal) {
    opts.signal = (AbortSignal as { timeout(ms: number): AbortSignal }).timeout(timeoutMs)
  }
  const headers = new Headers(opts.headers)
  headers.set('X-Session-Transport', 'cookie')
  if (!['GET', 'HEAD', 'OPTIONS'].includes((opts.method || 'GET').toUpperCase())) {
    headers.set('X-ZZ-CSRF', '1')
    const owner = getStorageUser()
    if (owner && !headers.has('X-ZZ-Account')) headers.set('X-ZZ-Account', owner)
  }
  opts.headers = headers
  opts.credentials = 'include'
  return fetch(input, opts)
}

function handleAuthResponse(
  response: Response,
  data: { code?: string; reason?: string },
  requestToken: string,
): void {
  if (requestToken === getToken() &&
    (response.status === 401 || (response.status === 403 && data.code === 'restricted_content' && data.reason === 'login_required'))) {
    clearToken()
    window.dispatchEvent(new Event('catslibrary-session-expired'))
  }
}

export async function request<T = unknown>(
  method: string,
  path: string,
  body: unknown = null,
  useAuth = false,
  extraHeaders: Record<string, string> = {},
  timeout: number | { idleMs: number } = API_TIMEOUT_MS,
  onProgress?: AiProgressHandler,
): Promise<T> {
  const challengeActions:Record<string,SecurityAction>={'/auth/forgot-password':'forgot-password','/auth/email/request':'verify-email','/auth/login':'login','/auth/register':'register'}
  const challengeAction=method==='POST'?challengeActions[normalizePath(path)]:undefined
  if(challengeAction && body && typeof body==='object' && !(body as {turnstileToken?:string}).turnstileToken) {
    const owner=getToken()
    const config=await request<ChallengeConfiguration>('GET',`/security/challenge?action=${challengeAction}`,null,useAuth)
    if(config.action!==challengeAction || !['off','observe','enforce'].includes(config.mode)) throw new Error('安全验证配置无效，请更新服务端后重试')
    if(config.mode==='enforce') {
      if(!config.configured) throw new Error('安全验证尚未配置，请联系管理员')
      const turnstileToken=await requestSecurityChallenge(config)
      body={...body,turnstileToken}
    }
    if(owner!==getToken()) throw new Error('账号已变化，请重新操作')
  }
  const requestToken = useAuth ? getToken() : ''
  const hasBody = !!body && method !== 'GET'
  // 有 body 才声明 Content-Type：GET 带它会让跨域读取多一次 preflight
  const streamProgress = onProgress || (method === 'POST' && /^\/ai\/(recap|catchup|test|cover\/prompt|writing\/(titles|plot-suggestions|style-profile|story-graph\/[^/]+|drafts\/[^/]+\/review|plot-state|relationship-profile))$/.test(normalizePath(path)) ? (() => {}) : undefined)
  const headers = { ...(hasBody ? { 'Content-Type': 'application/json' } : {}), ...(streamProgress ? { Accept: 'text/event-stream' } : {}), ...extraHeaders }
  if (useAuth) Object.assign(headers, authHeaders())

  // 内容访问凭证由服务端以 HttpOnly Cookie 保存；include 也兼容 API 与 Web
  // 不同源部署，服务端 CORS 只会对明确允许的来源开放凭证。
  const opts: RequestInit = { method, headers, credentials: 'include' }
  if (hasBody) opts.body = JSON.stringify(body)
  // 禁用浏览器 HTTP 缓存：管理员读写后必须拿到最新数据（后端 max-age 只留给 CDN/代理层）
  opts.cache = 'no-store'

  const timeoutMs = typeof timeout === 'number' ? timeout : timeout.idleMs
  const idleController = typeof timeout !== 'number' && streamProgress ? new AbortController() : undefined
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  const resetIdleTimer = () => {
    if (!idleController) return
    clearTimeout(idleTimer)
    idleTimer = setTimeout(() => idleController.abort(), timeoutMs)
  }
  if (idleController) {
    opts.signal = idleController.signal
    resetIdleTimer()
  }
  let res: Response
  let received: { status: number; data: unknown }
  try {
    res = await timedFetch(url(path), opts, timeoutMs)
    resetIdleTimer()
    received = streamProgress
      ? await readAiResponse(res, (progress) => { if (!useAuth || requestToken === getToken()) streamProgress(progress) }, resetIdleTimer)
      : { status: res.status, data: await res.json().catch(() => ({})) }
  } catch (err) {
    const name = (err as Error)?.name || ''
    if (name === 'TimeoutError' || name === 'AbortError') {
      // 通用超时文案：AI 写作已改异步任务（立即返回 202），不再有长轮询特例
      const apiError = new Error(`请求超时（${Math.round(timeoutMs / 1000)} 秒无响应），请检查网络后重试`) as ApiError
      apiError.status = 504
      throw apiError
    }
    throw err
  } finally {
    clearTimeout(idleTimer)
  }
  if (useAuth && requestToken !== getToken()) throw new Error('账号已变化，请重新读取结果')
  const data = received.data as T & { error?: string }
  if (received.status !== res.status) res = new Response(null, { status: received.status })

  handleAuthResponse(res, data as { code?: string; reason?: string }, requestToken)
  if (!res.ok) {
    const err = new Error((data as { error?: string }).error || `HTTP ${res.status}`) as ApiError
    err.status = res.status
    err.data = data
    const retryHeader = res.headers.get('Retry-After')
    const seconds = retryHeader && /^\d+(?:\.\d+)?$/.test(retryHeader) ? Number(retryHeader)
      : retryHeader ? Math.ceil((Date.parse(retryHeader) - Date.now()) / 1000) : NaN
    if (Number.isFinite(seconds) && seconds > 0) err.retryAfter = seconds
    throw err
  }
  return data
}

/** Branding is public; configuration writes and verification credentials are admin-only. */
export const siteSettingsApi = {
  publicBranding: () => request<import('@shared/site-settings').SiteBranding>('GET', '/site-settings'),
  publicPasskey: () => request<import('@shared/site-settings').PasskeyPublicSettings>('GET', '/site-settings/passkey'),
  branding: () => request<import('@shared/site-settings').SiteBranding>('GET', '/admin/site-settings/branding', null, true),
  saveBranding: (value: import('@shared/site-settings').SiteBranding) =>
    request<import('@shared/site-settings').SiteBranding>('PUT', '/admin/site-settings/branding', value, true),
  async upload(kind: 'logo' | 'favicon', file: File) {
    const form = new FormData()
    form.set('image', file)
    const res = await authFetch(`/admin/site-settings/assets/${kind}`, { method: 'PUT', body: form })
    const value = await res.json()
    if (!res.ok) throw new Error(value.error || '图片上传失败')
    return value as import('@shared/site-settings').SiteBranding
  },
  resetAsset: (kind: 'logo' | 'favicon') => request<import('@shared/site-settings').SiteBranding>('DELETE', `/admin/site-settings/assets/${kind}`, null, true),
  turnstile: () => request<import('@shared/site-settings').TurnstileSettings>('GET', '/admin/site-settings/turnstile', null, true),
  saveTurnstile: (value: { siteKey: string; hostnames: string[]; secretKey?: string; clearSecret?: boolean }) =>
    request<import('@shared/site-settings').TurnstileSettings>('PUT', '/admin/site-settings/turnstile', value, true),
  testTurnstile: (token: string) => request<{ ok: boolean; message: string }>('POST', '/admin/site-settings/turnstile/test', { token }, true),
  passkey: () => request<import('@shared/site-settings').PasskeyAdminSettings>('GET', '/admin/site-settings/passkey', null, true),
  savePasskey: (value: import('@shared/site-settings').PasskeySettings) =>
    request<import('@shared/site-settings').PasskeyAdminSettings>('PUT', '/admin/site-settings/passkey', value, true),
}

/** 非 JSON 直接 fetch（上传表单/keepalive 等），自动携带 Cookie 与写入保护头。 */
export async function authFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const requestToken = getToken()
  const headers = authHeaders(Object.fromEntries(new Headers(init.headers).entries()))
  const res = await timedFetch(url(path), { ...init, headers })
  if (!res.ok) {
    const data = await res.clone().json().catch(() => ({})) as { code?: string; reason?: string }
    handleAuthResponse(res, data, requestToken)
  }
  return res
}

export const illustrationsApi = {
  list(chapterId: string, signal?: AbortSignal): Promise<{ illustrations: ChapterIllustration[]; chapterRevision: string; contentHash: string }> {
    // Explicit signal keeps chapter switches and access changes from applying stale responses.
    return timedFetch(url(`/chapters/${encodeURIComponent(chapterId)}/illustrations`), {
      headers: authHeaders(),
      credentials: 'include',
      cache: 'no-store',
      signal,
    }).then(async (res) => {
      const value = await res.json()
      if (!res.ok) throw new Error(value.error || '插图加载失败')
      return value
    })
  },
  async save(chapterId: string, id: string | null, metadata: Record<string, unknown>, file?: File): Promise<ChapterIllustration> {
    const form = new FormData()
    form.set('metadata', JSON.stringify(metadata))
    if (file) form.set('image', file)
    const res = await timedFetch(url(`/chapters/${encodeURIComponent(chapterId)}/illustrations${id ? `/${encodeURIComponent(id)}` : ''}`), {
      method: id ? 'PUT' : 'POST',
      headers: authHeaders(),
      credentials: 'include',
      body: form,
    })
    const value = await res.json()
    if (!res.ok) throw new Error(value.error || '插图保存失败')
    return value.illustration
  },
  async imageBlob(chapterId: string, id: string, signal: AbortSignal): Promise<Blob> {
    const res = await timedFetch(url(`/chapters/${encodeURIComponent(chapterId)}/illustrations/${encodeURIComponent(id)}/image`), {
      headers: authHeaders(),
      credentials: 'include',
      cache: 'no-store',
      signal,
    })
    if (!res.ok) throw new Error('图片加载失败')
    return res.blob()
  },
}

// ---------- Novels ----------

export interface NovelAccessUser {
  id: string
  username: string
  displayName: string
  status: string
}
export interface NovelVisibilitySettings {
  visibility: import('@shared/types').NovelVisibility
  revision: number
  users: NovelAccessUser[]
  audit: Array<{ revision: number; actorName: string; visibility: import('@shared/types').NovelVisibility; createdAt: number }>
}

export const novelsApi = {
  async exportBooks(novelIds: string[], archive = false, includeCover = archive): Promise<{ blob: Blob; filename: string }> {
    const res = await fetch(url('/novels/export'), {
      method: 'POST', credentials: 'include', cache: 'no-store',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ novelIds, archive, includeCover }),
      signal: AbortSignal.timeout(120_000),
    })
    if (!res.ok) {
      const data = await res.json().catch(() => ({})) as { error?: string }
      throw new Error(data.error || `导出失败（HTTP ${res.status}）`)
    }
    const encoded = res.headers.get('Content-Disposition')?.match(/filename\*=UTF-8''([^;]+)/i)?.[1]
    const filename = encoded ? decodeURIComponent(encoded) : includeCover || archive || novelIds.length > 1 ? 'Cat’s Library书籍导出.zip' : '书籍导出.txt'
    return { blob: await res.blob(), filename }
  },

  async exportCreativeProject(id: string): Promise<{ blob: Blob; filename: string }> {
    const res = await fetch(url(`/novels/creative-project/export/${encodeURIComponent(id)}`), {
      method: 'POST', credentials: 'include', cache: 'no-store', headers: authHeaders(), signal: AbortSignal.timeout(120_000),
    })
    if (!res.ok) {
      const data = await res.json().catch(() => ({})) as { error?: string }
      throw new Error(data.error || `导出失败（HTTP ${res.status}）`)
    }
    const name = res.headers.get('Content-Disposition')?.match(/filename\*=UTF-8''([^;]+)/i)?.[1]
    return { blob: await res.blob(), filename: name ? decodeURIComponent(name) : '创作项目.catproject.json' }
  },

  previewCreativeProject(file: File): Promise<import('@shared/creative-project').CreativeProjectPreview> {
    return uploadCreativeProject('/novels/creative-project/preview', file)
  },

  importCreativeProject(file: File, digest: string, operationId: string): Promise<import('@shared/creative-project').CreativeProjectImportResult> {
    return uploadCreativeProject(`/novels/creative-project/import?digest=${encodeURIComponent(digest)}`, file, operationId)
  },

  visibility(id: string): Promise<NovelVisibilitySettings> {
    return request('GET', `/novels/${encodeURIComponent(id)}/visibility`, null, true)
  },
  accessUsers(search: string, offset = 0): Promise<{ users: NovelAccessUser[]; total: number }> {
    return request('GET', `/admin-users/users?role=reader&status=active&limit=15&offset=${offset}&search=${encodeURIComponent(search)}`, null, true)
  },
  list(params: Record<string, string | number> = {}): Promise<NovelListResponse> {
    const qs = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString()
    return request('GET', `/novels${qs ? '?' + qs : ''}`, null, true)
  },
  get(id: string): Promise<{ novel: Novel }> {
    return request('GET', `/novels/${encodeURIComponent(id)}`, null, true)
  },
  create(data: Record<string, unknown>): Promise<{ novel: Novel }> {
    return request('POST', '/novels', data, true)
  },
  update(id: string, data: Record<string, unknown>): Promise<{ novel: Novel }> {
    return request('PUT', `/novels/${encodeURIComponent(id)}`, data, true)
  },
  remove(id: string): Promise<{ success: boolean }> {
    return request('DELETE', `/novels/${encodeURIComponent(id)}`, null, true)
  },
  batchDelete(ids: string[], operationId = newOperationId('batch-delete-novels')): Promise<{ ok: boolean }> {
    return request('POST', '/novels', { action: 'batch-delete', novelIds: ids, operationId }, true, operationHeaders(operationId))
  },
  categories(): Promise<{ categories: string[] }> {
    return request('GET', '/categories', null, true)
  },
}

async function uploadCreativeProject<T>(path: string, file: File, operationId?: string): Promise<T> {
  const res = await fetch(url(path), {
    method: 'POST', credentials: 'include', cache: 'no-store', body: file, signal: AbortSignal.timeout(120_000),
    headers: authHeaders({ 'Content-Type': 'application/json', ...(operationId ? { 'Idempotency-Key': operationId } : {}) }),
  })
  if (!res.ok) {
    const data = await res.json().catch(() => ({})) as { error?: string }
    throw new Error(data.error || `读取项目包失败（HTTP ${res.status}）`)
  }
  return res.json() as Promise<T>
}

// ---------- Chapters ----------

export const chaptersApi = {
  inspect(novelId: string): Promise<import('@shared/chapter-inspection').ChapterInspection> {
    return request('GET', `/chapters/inspection?novelId=${encodeURIComponent(novelId)}`, null, true, {}, 120_000)
  },
  search(novelId: string, q: string, contentMode: string, cursor = ''): Promise<import('@shared/book-search').BookSearchResponse> {
    const params = new URLSearchParams({ novelId, q, contentMode, cursor })
    return request('GET', `/chapters/search?${params}`, null, true)
  },
  list(novelId: string): Promise<{ chapters: ChapterMeta[] }> {
    return request('GET', `/chapters?novelId=${encodeURIComponent(novelId)}`, null, true)
  },
  get(id: string): Promise<{ chapter: ChapterFull }> {
    const owner = getToken()
    const scope = getStorageScope()
    return withChapterRetry(() => request('GET', `/chapters/${encodeURIComponent(id)}`, null, true),
      () => owner === getToken() && scope === getStorageScope(), scope + ':' + owner)
  },
  getByOrder(novelId: string, order: number): Promise<{ chapter: ChapterFull }> {
    return request('GET', `/chapters?novelId=${encodeURIComponent(novelId)}&order=${encodeURIComponent(order)}`, null, true)
  },
  create(data: Record<string, unknown>): Promise<{ chapter: ChapterMeta }> {
    return request('POST', '/chapters', data, true)
  },
  update(id: string, data: Record<string, unknown> & { baseRevision: string }): Promise<{ chapter: ChapterFull }> {
    return request('PUT', `/chapters/${encodeURIComponent(id)}`, data, true)
  },
  remove(id: string): Promise<{ ok: boolean }> {
    return request('DELETE', `/chapters/${encodeURIComponent(id)}`, null, true)
  },
  batchDelete(novelId: string, chapterIds: string[], operationId = newOperationId('batch-delete-chapters')): Promise<{ ok: boolean }> {
    return request('POST', '/chapters', { action: 'batch-delete', novelId, chapterIds, operationId }, true, operationHeaders(operationId))
  },
}

// ---------- 书籍导入 ----------

async function parseUploadResponse<T>(response: Response): Promise<T> {
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error((data as { error?: string }).error || `HTTP ${response.status}`)
  return data as T
}

export const supplementarySourceApi = {
  overview: (): Promise<import('@shared/supplementary-source').SupplementaryOverview> => request('GET', '/supplementary-sources', null, true),
  save: (data: { id?: string; name: string; url: string; password?: string; enabled: boolean; intervalHours: number }): Promise<{ id: string }> =>
    request('POST', '/supplementary-sources', data, true),
  check: (id: string): Promise<import('@shared/supplementary-source').SupplementaryOverview> =>
    request('POST', `/supplementary-sources/${encodeURIComponent(id)}/check`, {}, true, {}, 150000),
  files: async (id: string, q = '', offset = 0): Promise<import('@shared/supplementary-source').SupplementaryCatalog> => {
    const data = await request<import('@shared/supplementary-source').SupplementaryCatalog>(
      'GET',
      `/supplementary-sources/${encodeURIComponent(id)}/files?grouped=1&q=${encodeURIComponent(q)}&offset=${offset}`,
      null,
      true,
    )
    if (data.grouped !== true) throw new Error('附加源接口需要更新，请更新并重启 API 后重试')
    return data
  },
  bind: (sourceId: string, novelId: string, fileKey: string): Promise<import('@shared/supplementary-source').SupplementaryOverview> =>
    request('POST', '/supplementary-sources/bindings', { sourceId, novelId, fileKey }, true),
  unbind: (id: string): Promise<import('@shared/supplementary-source').SupplementaryOverview> =>
    request('DELETE', `/supplementary-sources/bindings/${encodeURIComponent(id)}`, null, true),
  saveUpdateMode: (id: string, mode: import('@shared/supplementary-source').SupplementaryUpdateMode): Promise<import('@shared/supplementary-source').SupplementaryOverview> =>
    request('PUT', `/supplementary-sources/bindings/${encodeURIComponent(id)}/update-mode`, { mode }, true),
  preview: (bindingId: string, fileKey: string): Promise<BookImportPreview> =>
    request('POST', '/book-import/preview', { supplementaryBindingId: bindingId, fileKey }, true, {}, 120000),
  upload: (bindingId: string, fileKey: string, file: File): Promise<BookImportPreview> => {
    const form = new FormData()
    form.append('file', file)
    form.append('supplementaryBindingId', bindingId)
    form.append('fileKey', fileKey)
    return authFetch('/book-import/preview', { method: 'POST', body: form }).then((response) => parseUploadResponse<BookImportPreview>(response))
  },
}

export const bookImportApi = {
  discover(title: string, author = ''): Promise<BookDiscoveryResponse> {
    return request('POST', '/book-import/discover', { title, author }, true, {}, 60000)
  },
  previewZip(file: File): Promise<{ previews: BookImportPreview[] }> {
    const form = new FormData()
    form.append('file', file)
    return authFetch('/book-import/preview-zip', { method: 'POST', body: form, signal: AbortSignal.timeout(120_000) }).then((response) => parseUploadResponse<{ previews: BookImportPreview[] }>(response))
  },
  previewFile(file: File, sourceUrl = ''): Promise<BookImportPreview> {
    const form = new FormData()
    form.append('file', file)
    if (sourceUrl.trim()) form.append('sourceUrl', sourceUrl.trim())
    return authFetch('/book-import/preview', { method: 'POST', body: form }).then((response) => parseUploadResponse<BookImportPreview>(response))
  },
  previewUrl(sourceUrl: string): Promise<BookImportPreview> {
    return request('POST', '/book-import/preview', { sourceType: 'url', sourceUrl }, true, {}, 120000)
  },
  selectTarget(runId: string, targetNovelId: string | null, revision: number): Promise<BookImportPreview> {
    return request('POST', `/book-import/${encodeURIComponent(runId)}/target`, { targetNovelId, revision }, true)
  },
  resolveChapter(
    runId: string,
    data: {
      chapterId: string
      action: 'match' | 'insert' | 'clear'
      localChapterId?: string
      afterChapterId?: string | null
      afterIncomingChapterId?: string
      revision: number
    },
  ): Promise<BookImportPreview> {
    // 本轮锚点不发送书首 null，旧 API 会拒绝该请求，避免误当成插到书首。
    return request(
      'POST',
      `/book-import/${encodeURIComponent(runId)}/resolve-chapter`,
      data.afterIncomingChapterId !== undefined ? { ...data, afterChapterId: undefined } : data,
      true,
    )
  },
  commit(
    runId: string,
    data: {
      targetNovelId?: string | null
      selectedChapterIds: string[]
      metadataFields: string[]
      metadataMode: 'missing' | 'replace'
      revision: number
      requireNewBook?: true
    },
    operationId = newOperationId('book-import-commit'),
  ): Promise<BookImportCommitResult> {
    return request('POST', `/book-import/${encodeURIComponent(runId)}/commit`, { ...data, operationId }, true, operationHeaders(operationId), 60000)
  },
  rollback(runId: string, operationId = newOperationId('book-import-rollback')): Promise<BookImportRollbackResult> {
    return request('POST', `/book-import/${encodeURIComponent(runId)}/rollback`, { operationId }, true, operationHeaders(operationId))
  },
  /**
   * AI 边界复核：只裁决证据不足的候选行，产出建议写进快照，不改动已落库的 payload。
   * 服务端开关未开启时返回 403，前端据此提示去 AI 设置启用。
   */
  aiReview(runId: string, revision: number, onProgress?: AiProgressHandler): Promise<BookImportAiReview> {
    return request('POST', `/book-import/${encodeURIComponent(runId)}/ai-review`, { revision }, true, {}, 180000, onProgress)
  },
  /** 采纳复核建议：按行号覆盖重切并刷新快照，切分仍由确定性代码完成。 */
  applyAiReview(runId: string, revision: number, lines: number[]): Promise<BookImportPreview> {
    return request('POST', `/book-import/${encodeURIComponent(runId)}/ai-review/apply`, { revision, lines }, true, {}, 120000)
  },
  editBoundaries(
    runId: string,
    data: { revision: number; changes?: Pick<BookImportBoundaryOverride, 'line' | 'verdict'>[]; removeLines?: number[]; reset?: boolean },
  ): Promise<BookImportPreview> {
    return request('POST', `/book-import/${encodeURIComponent(runId)}/boundaries`, data, true)
  },
  previewBoundaries(
    runId: string,
    revision: number,
    changes: Pick<BookImportBoundaryOverride, 'line' | 'verdict'>[],
  ): Promise<{ chapterCount: number; impacts: BookImportBoundaryImpact[]; revision: number }> {
    return request('POST', `/book-import/${encodeURIComponent(runId)}/boundaries`, { revision, changes, dryRun: true }, true)
  },
  lines(runId: string, line: number): Promise<{ revision: number; lines: Array<{ line: number; raw: string }> }> {
    return request('GET', `/book-import/${encodeURIComponent(runId)}/lines?line=${line}`, null, true)
  },
  getPreview(runId: string): Promise<BookImportPreview> {
    return request('GET', `/book-import/${encodeURIComponent(runId)}`, null, true)
  },
  history(limit = 20, offset = 0): Promise<{ items: BookImportHistoryItem[]; total?: number }> {
    return request('GET', `/book-import/history?limit=${encodeURIComponent(limit)}&offset=${encodeURIComponent(offset)}`, null, true)
  },
}

// ---------- 原作者源站同步 ----------

export interface SourceSyncChange {
  titleUpdateReasons?: import('@shared/source-sync').TitleUpdateReason[]
  localChapterId: string
  localOrder: number
  oldTitle: string
  newTitle: string
  sourceOrder: number
  sourceTitle: string
  relation: 'one_to_one' | 'split' | 'merged'
  partIndex: number
  partCount: number
  confidence: 'high' | 'medium' | 'low'
  eligible: boolean
  matchReason?: SourceSyncMatchReason
  matchEvidence?: string
}

export type SourceSyncMatchReason = 'exact-title' | 'chapter-number' | 'title-overlap' | 'sequence' | 'manual'
export interface SourceSyncManualMapping {
  localChapterId: string
  sourceChapterKey: string | null
}
export interface SourceSyncRollbackResult {
  runId: string
  restored: number
  conflicts: Array<{ id: string; title: string; reason: string }>
}
export type SourceSyncAppliedChange =
  | { kind: 'chapter'; id: string; before: { title: string; order: number }; after: { title: string; order: number } }
  | { kind: 'metadata'; before: Record<string, unknown>; after: Record<string, unknown> }
export interface SourceSyncHistoryItem {
  runId: string
  status: string
  appliedAt: number
  canRollback: boolean
  summary: { novelTitle?: string; titleUpdated?: number; orderUpdated?: number; metadataUpdated?: number; sourceUrl?: string }
  rollback: SourceSyncRollbackResult | null
}

export interface SourceSyncPreview {
  runId: string
  bindingId: string
  novelId: string
  site: string
  siteName?: string
  sourceUrl: string
  metadata: {
    title: string
    author: string
    description: string
    coverUrl: string
    category: string
    categories: string[]
    status: string
    sourceUrl: string
  }
  sourceChapterCount: number
  localChapterCount: number
  splitLocalChapterCount: number
  matchedSourceCount: number
  unmatchedSource: Array<{ key: string; order: number; title: string; url: string }>
  unmatchedLocal: Array<{ id: string; order: number; title: string }>
  mappings: Array<{
    sourceChapterKey: string
    sourceOrder: number
    sourceTitle: string
    sourceUrl: string
    localChapterIds: string[]
    relation: 'one_to_one' | 'split' | 'merged'
    confidence: 'high' | 'medium' | 'low'
    matchReason?: SourceSyncMatchReason
    matchEvidence?: string
  }>
  changes: SourceSyncChange[]
  onlyWeakTitles: boolean
  warnings: string[]
  orderChanges?: Array<{ localChapterId: string; title: string; oldOrder: number; newOrder: number; requiredChapterIds?: string[] }>
  orderRepairBlockedReason?: string
  orderRepairSkipped?: Array<{ localChapterId: string; reason: string; blockingChapterIds?: string[] }>
  /** 按阻塞源章聚合后的序号修复受阻摘要；逐章明细仍在 orderRepairSkipped。 */
  orderRepairBlockers?: Array<{ blockingChapterIds: string[]; reason: string; affectedChapterIds: string[] }>
  /** 序号偏移区段仅解释差异，不限制按源站排序；执行依赖 orderChanges 与勾选。 */
  orderShiftSegments?: Array<{
    localRange: { from: number; to: number }
    sourceRange: { from: number; to: number }
    offset: number
    kind: 'layout' | 'gap'
    reason: string
    blockingChapterIds: string[]
    chapterIds: string[]
  }>
  revision?: number
  sourceChapters?: Array<{ key: string; order: number; title: string; url: string }>
  localChapters?: Array<{ id: string; order: number; title: string }>
  manualMappings?: SourceSyncManualMapping[]
}

export interface TitleSource {
  site: string
  siteName: string
  bookId?: string
  title: string
  author: string
  status: string
  url: string
  confidence?: 'high' | 'medium' | 'low'
  matchScore?: number
  matchReason?: string
}

export interface TitleSourceSearchResponse {
  title: string
  author: string
  sources: Record<string, { ok: boolean; results: TitleSource[]; error?: string; siteName?: string }>
}

export interface BookDiscoveryResponse {
  local: import('@shared/types').AdminNovelIndexItem[]
  sources: TitleSourceSearchResponse['sources']
}

export interface ScrapeSourceRanking {
  id: string
  label: string
  listUrl: string
  rankingKind?: string
  rankingType?: string
}

export interface ScrapeSourceCapability {
  id: string
  name: string
  search: boolean
  account: boolean
  relayStatus?: boolean
  rankings: ScrapeSourceRanking[]
}

export interface SourceAccountStatus {
  site: string
  username: string
  configured: boolean
  hasPassword: boolean
  hasSession: boolean
  status: 'not_configured' | 'credentials_saved' | 'session_saved' | 'authenticated' | 'invalid' | 'needs_captcha' | 'error'
  lastLoginAt: number
  lastCheckedAt: number
  lastError: string
}

export interface SourceAccountCaptcha {
  challengeId: string
  imageDataUrl: string
  expiresAt: number
  captchaRequired: boolean
}

// ---------- Categories ----------

export const categoriesApi = {
  list(): Promise<{ categories: string[] }> {
    return request('GET', '/categories', null, true)
  },
}

// ---------- Progress ----------

/** GET /progress?recent=1 的进度条目（服务端 listRecent 映射） */
export interface RecentProgressItem {
  novelId: string
  novelTitle: string
  chapterId: string
  chapterTitle: string
  chapterOrder: number
  scrollPercent: number
  timestamp: number
  updatedAt: number
}

/** 已删除进度的墓碑：本地时间戳不新于它时应清掉本地记录 */
export interface ProgressTombstone {
  novelId: string
  deletedAt: number
  updatedAt: number
}

export const progressApi = {
  get(novelId: string): Promise<import('./progress-state').ProgressState> {
    return request('GET', `/progress?novelId=${encodeURIComponent(novelId)}`, null, isAuthenticated())
  },
  recent(limit = 5, contentMode?: string): Promise<{ progress: RecentProgressItem[]; tombstones: ProgressTombstone[] }> {
    return request(
      'GET',
      `/progress?recent=1&limit=${encodeURIComponent(limit)}${contentMode ? '&contentMode=' + encodeURIComponent(contentMode) : ''}`,
      null,
      true,
    )
  },
  save(data: Record<string, unknown>): Promise<ProgressWriteState> {
    if (!getStorageUser()) return Promise.resolve({ success: true, skipped: true, progress: null, tombstone: null })
    return request('POST', '/progress', data, true)
  },
  // Last-chance write：pagehide/visibilitychange 用 keepalive 让请求越过页面销毁。
  // sendBeacon 不能携带 CSRF 自定义头，故用 fetch keepalive。
  async saveOnExit(data: Record<string, unknown>): Promise<ProgressWriteState> {
    if (!getStorageUser()) return { success: true, skipped: true, progress: null, tombstone: null }
    const opts: RequestInit = {
      method: 'POST',
      credentials: 'include',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(data),
      keepalive: true,
    }
    const response = await timedFetch(url('/progress'), opts)
    if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status })
    return response.json()
  },
  async remove(novelId: string): Promise<import('./progress-state').ProgressState & { success: boolean; skipped?: boolean }> {
    const token = getToken(), scope = getStorageScope(), userId = getStorageUser(), deletedAt = Date.now()
    const state = await request<ProgressWriteState>(
      'DELETE', `/progress?novelId=${encodeURIComponent(novelId)}&clientUpdatedAt=${encodeURIComponent(deletedAt)}`, null, true,
    )
    // 兼容旧版已认证的完整删除响应，但只有 success 的匿名响应不能确认操作。
    if (!userId || !confirmsProgressWrite(state, { userId, novelId, clientUpdatedAt: deletedAt, deleting: true }))
      throw new Error('阅读记录删除尚未得到服务端确认')
    if (token === getToken() && scope === getStorageScope()) {
      const version = Number(state.tombstone?.updatedAt || state.tombstone?.deletedAt || state.progress?.updatedAt || 0)
      // 服务端可能校正偏快的设备时钟；已执行的删除仍覆盖本机在删除前排队的位置。
      acknowledgeProgress(novelId, state.skipped ? version : Math.max(version, deletedAt))
    }
    return state
  },
}

// ---------- Bookshelf ----------

export const bookshelfApi = {
  get(
    params: { offset?: number; limit?: number; contentMode?: string; novelId?: string; sort?: string; groupId?: string } = {},
  ): Promise<{ favorites: unknown[]; recent: unknown[]; thoughts: unknown[]; totals?: { favorites: number; thoughts: number } }> {
    const query = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]))
    return request('GET', `/bookshelf?${query}`, null, true)
  },
  add(novelId: string): Promise<{ ok: boolean }> {
    return request('POST', '/bookshelf', { novelId }, true)
  },
  remove(novelId: string): Promise<{ ok: boolean }> {
    return request('DELETE', `/bookshelf?novelId=${encodeURIComponent(novelId)}`, null, true)
  },
}

export const shelfOrganizationApi = {
  groups(contentMode: string): Promise<{ groups: BookshelfGroup[] }> {
    return request('GET', `/bookshelf/organization/groups?contentMode=${contentMode}`, null, true)
  },
  create(name: string): Promise<{ group: BookshelfGroup }> {
    return request('POST', '/bookshelf/organization/groups', { name }, true)
  },
  rename(id: string, name: string): Promise<{ success: boolean }> {
    return request('PATCH', `/bookshelf/organization/groups/${encodeURIComponent(id)}`, { name }, true)
  },
  remove(id: string): Promise<{ success: boolean }> {
    return request('DELETE', `/bookshelf/organization/groups/${encodeURIComponent(id)}`, null, true)
  },
  edit(body: ShelfEdit, contentMode: string): Promise<{ success: boolean }> {
    return request('PATCH', `/bookshelf/organization/entries?contentMode=${contentMode}`, body, true)
  },
  move(novelId: string, direction: 'up' | 'down', groupId: string, contentMode: string): Promise<{ success: boolean }> {
    return request('POST', `/bookshelf/organization/move?contentMode=${contentMode}`, { novelId, direction, groupId }, true)
  },
}

// ---------- Bookmarks（本地 + 后端同步） ----------

export const bookmarksApi = {
  list(contentMode?: string): Promise<{ bookmarks: LocalBookmark[] }> {
    return request('GET', `/bookmarks${contentMode ? '?contentMode=' + encodeURIComponent(contentMode) : ''}`, null, true)
  },
  replace(bookmarks: unknown[]): Promise<{ ok: boolean }> {
    return request('PUT', '/bookmarks', { bookmarks }, true)
  },
  save(bookmark: LocalBookmark): Promise<{ bookmark: LocalBookmark }> {
    return request('POST', '/bookmarks', bookmark, true)
  },
  remove(novelId: string, chapterId: string): Promise<{ success: boolean }> {
    return request('DELETE', '/bookmarks', { novelId, chapterId }, true)
  },
}

export const readingDataApi = {
  check(contentMode: string): Promise<ReadingDataPreview> {
    return request('GET', `/reading-data/check?contentMode=${contentMode}`, null, true)
  },
  preview(data: LegacyReadingData, contentMode: string): Promise<ReadingDataPreview> {
    return request('POST', `/reading-data/restore/preview?contentMode=${contentMode}`, { data }, true)
  },
  apply(
    kind: 'repair' | 'restore',
    body: { confirmedUserId: string; operationId: string; previewToken: string; expiresAt: number; data?: LegacyReadingData },
    contentMode: string,
  ): Promise<ReadingDataResult> {
    return request('POST', `/reading-data/${kind}?contentMode=${contentMode}`, body, true)
  },
  operations(): Promise<{ operations: ReadingDataResult[] }> {
    return request('GET', '/reading-data/operations', null, true)
  },
}

export interface ThoughtAdmin extends Thought {
  novelTitle: string
  chapterTitle: string
  userUsername: string
  userDisplayName: string
  clientIdHash: string
  ipHash: string
}

// ---------- Thoughts（段评） ----------

export interface ThoughtImageTask {
  id: string
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'
  error: string
  paragraphIndex: number
  selectedText: string
  thought?: Thought
}

export const thoughtsApi = {
  imageCapabilities(): Promise<{ allowed: boolean; dailyQuota: number }> {
    return request('GET', '/thoughts/image-capabilities', null, isAuthenticated())
  },
  generateImage(data: Record<string, unknown>, operationId: string): Promise<{ taskId: string }> {
    return request('POST', '/thoughts/image', data, true, operationHeaders(operationId))
  },
  imageTask(chapterId: string, taskId?: string): Promise<{ task: ThoughtImageTask | null }> {
    const qs = new URLSearchParams({ chapterId, ...(taskId ? { taskId } : {}) })
    return request('GET', `/thoughts/image-task?${qs}`, null, true)
  },
  async imageBlob(id: string, signal: AbortSignal): Promise<Blob> {
    const res = await timedFetch(url(`/thoughts/image/${encodeURIComponent(id)}`), { headers: authHeaders(), credentials: 'include', signal })
    if (!res.ok) throw new Error('图片加载失败')
    return res.blob()
  },
  list(chapterId: string): Promise<{ thoughts: Thought[] }> {
    return request('GET', `/thoughts?chapterId=${encodeURIComponent(chapterId)}`)
  },
  create(data: Record<string, unknown>, readerId?: string): Promise<{ thought: Thought }> {
    const headers: Record<string, string> = {}
    if (readerId) headers['X-Reader-Id'] = readerId
    return request('POST', '/thoughts', data, isAuthenticated(), headers)
  },
  update(id: string, data: Record<string, unknown>): Promise<{ thought: Thought }> {
    return request('PUT', '/thoughts', { id, ...data }, true)
  },
  remove(id: string): Promise<{ ok: boolean }> {
    return request('DELETE', `/thoughts?id=${encodeURIComponent(id)}`, null, true)
  },
  /** 管理端列表：admin=1 返回未删除/报告中的段评。 */
  adminList(params: Record<string, string> = {}): Promise<{ thoughts: ThoughtAdmin[]; total?: number }> {
    const qs = new URLSearchParams({ ...params, admin: '1' }).toString()
    return request('GET', `/thoughts${qs ? '?' + qs : ''}`, null, true)
  },
  /** 管理端硬删除（绕过软删除，直接从库中移除）。 */
  hardDelete(id: string): Promise<{ ok: boolean }> {
    return request('DELETE', `/thoughts?id=${encodeURIComponent(id)}&hard=1`, null, true)
  },
  mine(limit = 50): Promise<{ thoughts: Thought[] }> {
    return request('GET', `/thoughts?mine=1&limit=${encodeURIComponent(limit)}`, null, true)
  },
}

// ---------- Ratings ----------

/** GET/POST/DELETE /ratings 共用的评分汇总（服务端 ratingSummary） */
export interface RatingSummaryResponse {
  novelId: string
  average: number
  count: number
  distribution: Record<number, number>
  myRating: number | null
}

export const ratingsApi = {
  get(novelId: string): Promise<RatingSummaryResponse> {
    return request('GET', `/ratings?novelId=${encodeURIComponent(novelId)}`, null, isAuthenticated())
  },
  set(novelId: string, rating: number): Promise<RatingSummaryResponse> {
    return request('POST', '/ratings', { novelId, rating }, true)
  },
  remove(novelId: string): Promise<RatingSummaryResponse> {
    return request('DELETE', `/ratings?novelId=${encodeURIComponent(novelId)}`, null, true)
  },
}

// ---------- Comments ----------

export const commentsApi = {
  list(params: Record<string, string> = {}): Promise<{ comments: Comment[]; total?: number; hasMore?: boolean }> {
    const qs = new URLSearchParams(params).toString()
    return request('GET', `/comments${qs ? '?' + qs : ''}`, null, isAuthenticated())
  },
  create(data: Record<string, unknown>): Promise<{ comment: Comment }> {
    return request('POST', '/comments', data, true)
  },
  update(id: string, data: Record<string, unknown>): Promise<{ comment: Comment }> {
    return request('PUT', '/comments', { id, ...data }, true)
  },
  remove(id: string): Promise<{ ok: boolean }> {
    return request('DELETE', `/comments?id=${encodeURIComponent(id)}`, null, true)
  },
  hardDelete(id: string): Promise<{ ok: boolean }> {
    return request('DELETE', `/comments?id=${encodeURIComponent(id)}&hard=1`, null, true)
  },
  like(id: string): Promise<{ ok: boolean }> {
    return request('POST', `/comments/${encodeURIComponent(id)}/like`, null, true)
  },
  unlike(id: string): Promise<{ ok: boolean }> {
    return request('DELETE', `/comments/${encodeURIComponent(id)}/like`, null, true)
  },
  report(id: string, data: Record<string, unknown>): Promise<{ ok: boolean }> {
    return request('POST', `/comments/${encodeURIComponent(id)}/report`, data, true)
  },
}

// ---------- Setup（安装向导，免鉴权；仅安装窗口内可用） ----------

export interface SetupStatus {
  needsSetup: boolean
  needsBootstrap: boolean
  optionalKeys: string[]
}

export interface SetupDatabaseFields {
  host: string
  port: string
  user: string
  password: string
  database: string
  ssl: boolean
}

export interface PasskeyItem {
  id: string
  name: string
  createdAt: number
  lastUsedAt: number
  deviceName: string
  transports: string[]
  backupEligible: boolean
  backupState: boolean
}

export const setupApi = {
  status(): Promise<SetupStatus> {
    return request('GET', '/setup/status')
  },
  database(fields: SetupDatabaseFields): Promise<{ ok: boolean; applied: string[] }> {
    return request('POST', '/setup/database', fields)
  },
  options(fields: Record<string, string>): Promise<{ ok: boolean; optionalKeys: string[] }> {
    return request('POST', '/setup/options', fields)
  },
}

export const authApi = {
  mailStatus(): Promise<{ ready: boolean }> { return request('GET', '/auth/mail-status') },
  mailSettings(): Promise<MailSettings> { return request('GET', '/auth/mail-settings', null, true) },
  saveMailSettings(input: MailSettingsInput): Promise<MailSettings> { return request('PUT', '/auth/mail-settings', input, true) },
  testMailConnection(revision: number): Promise<{ success: boolean; message: string }> { return request('POST', '/auth/mail-settings/test', { revision }, true) },
  requestEmail(email: string, currentPassword: string): Promise<{ message: string }> { return request('POST', '/auth/email/request', { email, currentPassword }, true) },
  verifyEmail(token: string): Promise<{ success: boolean }> { return request('POST', '/auth/email/verify', { token }) },
  forgotPassword(identifier: string): Promise<{ message: string }> { return request('POST', '/auth/forgot-password', { identifier }) },
  resetPassword(token: string, password: string): Promise<{ success: boolean }> { return request('POST', '/auth/reset-password', { token, password }) },
  me(): Promise<{ user: User | null }> {
    const load = async () => {
      const current = getToken()
      const result = await request<{ user: User | null }>('GET', '/auth/me', null, true)
      if (getToken() !== current) return { user: null }
      if (result.user && !getToken()) setToken('')
      setStorageUser(result.user?.id || null)
      return result
    }
    const legacy = localStorage.getItem(LEGACY_TOKEN_KEY) || sessionStorage.getItem(LEGACY_TOKEN_KEY)
    return legacy ? migrateBrowserSession().then(load) : load()
  },
  meCached(): Promise<{ user: User | null }> {
    if (!mePromise || mePromiseToken !== getToken()) {
      const token = getToken()
      mePromiseToken = token
      mePromise = authApi
        .me()
        .then((result) => {
          if (!token || token === getToken() || result.user?.id === getStorageUser()) mePromiseToken = getToken()
          return result
        })
        .catch((err) => {
          if (getToken() === token) mePromise = null
          if ((err as ApiError).status === 401) return { user: null }
          throw err
        })
    }
    return mePromise!
  },
  invalidate(): void {
    mePromise = null
  },
  register(username: string, password: string, invite = ''): Promise<{ user: User }> {
    return accountMutation(() =>
      request('POST', '/auth/register', { username, password, ...(invite ? { invite } : {}) }).then((r) => {
        setToken('', false)
        setStorageUser((r as { user: User }).user.id)
        return r as { user: User }
      }),
    )
  },
  login(username: string, password: string, persist = false): Promise<{ user: User }> {
    return accountMutation(() =>
      request('POST', '/auth/login', { username, password, remember: persist }).then((r) => {
        setToken('', persist)
        setStorageUser((r as { user: User }).user.id)
        return r as { user: User }
      }),
    )
  },
  passkeyConfig(): Promise<{ enabled: boolean; registrationEnabled: boolean; configured: boolean; rpName: string }> {
    return request('GET', '/auth/passkeys/config')
  },
  passkeyLogin(username = '', persist = false): Promise<{ user: User }> {
    return accountMutation(() =>
      request<import('@simplewebauthn/browser').PublicKeyCredentialRequestOptionsJSON>(
        'POST',
        '/auth/passkeys/login/options',
        username.trim() ? { username: username.trim() } : {},
        false,
        authHeaders(),
      )
        .then(async (options) => {
          const { startAuthentication } = await import('@simplewebauthn/browser')
          return { options, response: await startAuthentication({ optionsJSON: options }) }
        })
        .then(({ options, response }) =>
          request<{ user: User }>('POST', '/auth/passkeys/login/verify', { challenge: options.challenge, response, remember: persist }, false, authHeaders()),
        )
        .then((r) => {
          setToken('', persist)
          setStorageUser(r.user.id)
          return r
        }),
    )
  },
  async registerPasskey(currentPassword: string, name = ''): Promise<{ passkey: PasskeyItem | null }> {
    const { startRegistration } = await import('@simplewebauthn/browser')
    const options = await request<import('@simplewebauthn/browser').PublicKeyCredentialCreationOptionsJSON>(
      'POST',
      '/auth/passkeys/register/options',
      { currentPassword },
      true,
    )
    const response = await startRegistration({ optionsJSON: options })
    return request<{ passkey: PasskeyItem | null }>('POST', '/auth/passkeys/register/verify', { challenge: options.challenge, response, name }, true)
  },
  passkeys(): Promise<{ passkeys: PasskeyItem[] }> {
    return request('GET', '/auth/passkeys', null, true)
  },
  renamePasskey(id: string, name: string): Promise<{ passkey: PasskeyItem | null }> {
    return request('PATCH', `/auth/passkeys/${encodeURIComponent(id)}`, { name }, true)
  },
  deletePasskey(id: string): Promise<{ success: boolean }> {
    return request('DELETE', `/auth/passkeys/${encodeURIComponent(id)}`, null, true)
  },
  registerStatus(): Promise<{ mode: 'invite' | 'open' | 'closed' }> {
    return request('GET', '/auth/register-status')
  },
  bootstrapStatus(): Promise<{ needsBootstrap: boolean }> {
    return request('GET', '/auth/bootstrap-admin')
  },
  bootstrapAdmin(username: string, password: string): Promise<{ user: User }> {
    return accountMutation(() =>
      request('POST', '/auth/bootstrap-admin', { username, password }).then((r) => {
        setToken('', false)
        setStorageUser((r as { user: User }).user.id)
        return r as { user: User }
      }),
    )
  },
  update(data: Record<string, unknown>): Promise<{ user: User }> {
    const token = getToken()
    return request<{ user: User }>('PUT', '/auth/me', data, true).then((result) => {
      if (token === getToken()) authApi.invalidate()
      return result
    })
  },
  changePassword(currentPassword: string, newPassword: string): Promise<{ user?: User }> {
    const owner = getStorageUser()
    const token = getToken()
    const persist = localStorage.getItem('user_session_persist') === '1'
    return accountMutation(
      () =>
        request('POST', '/auth/change-password', { currentPassword, newPassword, remember: persist }, true).then((r) => {
          if (token === getToken()) {
            setToken('', persist)
            setStorageUser(owner)
          }
          return r as { user?: User }
        }),
      token,
    )
  },
  logout(): Promise<void> {
    const token = getToken()
    return accountMutation(
      () =>
        request('POST', '/auth/logout', null, true)
          .catch((error) => {
            if ((error as ApiError).status !== 401) throw error
          })
          .then(() => {
            if (token === getToken()) clearToken()
          }),
      token,
    )
  },
  logoutAll(): Promise<void> {
    const token = getToken()
    return accountMutation(
      () =>
        request('POST', '/auth/logout-all', null, true).then(() => {
          if (token === getToken()) clearToken()
        }),
      token,
    )
  },
  readerSettings(device?: ReaderDevice): Promise<{ settings: Record<string, string>; updatedAt: Record<string, number>; device?: ReaderDevice }> {
    const query = device ? `?device=${device}` : ''
    return request('GET', `/auth/reader-settings${query}`, null, true)
  },
  updateReaderSettings(
    settings: ReaderSettings,
    device?: ReaderDevice,
  ): Promise<{ settings: Record<string, string>; updatedAt: Record<string, number>; device?: ReaderDevice }> {
    return request('PUT', '/auth/reader-settings', { settings: settings.values, updatedAt: settings.updatedAt, ...(device ? { device } : {}) }, true)
  },
  uploadAvatar(file: File): Promise<{ ok: boolean }> {
    const token = getToken()
    const form = new FormData()
    form.append('avatar', file)
    return authFetch('/auth/avatar', { method: 'PUT', body: form }).then(async (res) => {
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error((data as { error?: string }).error || `HTTP ${res.status}`)
      if (token === getToken()) authApi.invalidate()
      return data
    })
  },
  deleteAvatar(): Promise<{ ok: boolean }> {
    const token = getToken()
    return request<{ ok: boolean }>('DELETE', '/auth/avatar', null, true).then((result) => {
      if (token === getToken()) authApi.invalidate()
      return result
    })
  },
  sessions(): Promise<{ sessions: unknown[] }> {
    return request('GET', '/auth/sessions', null, true)
  },
  deleteSession(id: string): Promise<{ ok: boolean }> {
    return request('DELETE', `/auth/sessions?id=${encodeURIComponent(id)}`, null, true)
  },
}

// ---------- Admin ----------

export interface AdminComment extends Comment {
  novelTitle: string
  userUsername: string
  userDisplayName: string
  clientIdHash: string
  ipHash: string
}

export interface CommentReportItem {
  id: string
  commentId: string
  reportedBy: string
  reason: string
  note: string
  status: string
  resolvedBy: string
  resolvedAt: number
  createdAt: number
  commentText: string
  commentStatus: string
  commentNovelId: string
  commentAuthor: string
  novelTitle: string
  reporterUsername: string
  reporterDisplayName: string
  resolverUsername: string
}

export type AdminContentRatingSource = 'manual' | 'ai_task' | 'prefill' | 'source_import' | 'migration' | 'system' | 'legacy'

export interface AdminContentRatingEvidence {
  type: string
  field?: string
  value?: string
  rule?: string
}

/** 正文采样片段：`match` 由正文成人词命中定位，`spread` 是全书均匀采样。 */
export interface AdminContentRatingBodyExcerpt {
  chapter: string
  origin: 'match' | 'spread'
  /** 片段内命中的全部信号词。 */
  keywords: string[]
  /** 直白信号词：性器官/性行为/体液，几乎只出现在成人向正文。 */
  strongKeywords?: string[]
  /** 语境依赖信号词：正常剧情里同样常见，命中不等于限制级。 */
  weakKeywords?: string[]
  text: string
}

export interface AdminContentRatingBodySnapshot {
  hasBody: boolean
  chapterCount: number
  scannedCharacters: number
  matchedChapterCount: number
  matchedChapterRatio: number
  keywordHits: Array<{ keyword: string; chapters: number }>
  excerpts: AdminContentRatingBodyExcerpt[]
}

export interface AdminContentRatingItem {
  id: string
  title: string
  author: string
  contentRating: ContentRating
  revision: number
  source: AdminContentRatingSource
  reason: string
  evidence: AdminContentRatingEvidence[]
  ruleVersion: string
  updatedBy: string
  updatedByName: string
  contentRatingUpdatedAt: number
  operationId: string
  chapterCount: number
  updatedAt: number
}

export interface AdminContentRatingHistoryItem {
  id: string
  novelId: string
  fromRating: ContentRating
  toRating: ContentRating
  source: AdminContentRatingSource
  reason: string
  evidence: AdminContentRatingEvidence[]
  ruleVersion: string
  operationId: string
  actorUserId: string
  actorName: string
  createdAt: number
}

export interface AdminContentRatingListResponse {
  items: AdminContentRatingItem[]
  total: number
  limit: number
  offset: number
  counts: { general: number; restricted: number; unknown: number }
  sources: AdminContentRatingSource[]
}

export type AdminContentRatingRuleCandidateKind = 'category' | 'phrase'
export type AdminContentRatingRuleCandidateStatus = 'pending' | 'approved' | 'rejected'

export interface AdminContentRatingRuleCandidateExample {
  novelId: string
  novelTitle: string
  novelAuthor: string
  revision: number
  operationId: string
  reason: string
  evidence: AdminContentRatingEvidence[]
  createdBy: string
  createdByName: string
  createdAt: number
}

export interface AdminContentRatingRuleCandidate {
  id: string
  kind: AdminContentRatingRuleCandidateKind
  value: string
  normalizedValue: string
  targetRating: 'restricted'
  status: AdminContentRatingRuleCandidateStatus
  createdBy: string
  createdByName: string
  createdAt: number
  reviewedBy: string
  reviewedByName: string
  reviewedAt: number
  reviewReason: string
  updatedAt: number
  revision: number
  ruleVersion: string
  exampleCount: number
  latestExample: AdminContentRatingRuleCandidateExample | null
}

export interface AdminContentRatingRuleCandidateListResponse {
  items: AdminContentRatingRuleCandidate[]
  total: number
  limit: number
  offset: number
  counts: Record<AdminContentRatingRuleCandidateStatus, number>
  kinds: AdminContentRatingRuleCandidateKind[]
  activeRuleVersion: string
}

export interface AdminContentRatingRuleCandidatePreviewItem {
  novelId: string
  title: string
  author: string
  revision: number
  source: string
  matchedFields: string[]
  evidence: AdminContentRatingEvidence[]
}

export interface AdminContentRatingRuleCandidatePreviewResponse {
  candidate: AdminContentRatingRuleCandidate
  currentRuleVersion: string
  prospectiveRuleVersion: string
  affectedCount: number
  items: AdminContentRatingRuleCandidatePreviewItem[]
}

export type AdminContentRatingAiSuggestionStatus = 'pending' | 'approved' | 'rejected' | 'stale' | 'failed'

export interface AdminContentRatingAiSuggestion {
  id: string
  novelId: string
  title: string
  author: string
  taskId: string
  novelRevision: number
  currentRating: ContentRating
  currentSource: AdminContentRatingSource
  currentRevision: number
  inputSnapshot: {
    novelId?: string
    title?: string
    author?: string
    description?: string
    categories?: string[]
    ratingRevision?: number
    body?: AdminContentRatingBodySnapshot
  }
  suggestedRating: 'restricted' | 'unknown'
  confidence: number
  reason: string
  evidence: AdminContentRatingEvidence[]
  model: string
  promptVersion: string
  status: AdminContentRatingAiSuggestionStatus
  revision: number
  reviewedBy: string
  reviewedByName: string
  reviewedAt: number
  reviewReason: string
  error: string
  createdAt: number
  updatedAt: number
}

export interface AdminContentRatingAiListResponse {
  items: AdminContentRatingAiSuggestion[]
  total: number
  counts: Record<AdminContentRatingAiSuggestionStatus, number>
}

/** 分级任务的批次进度快照：含剩余缺口与能否断点恢复。 */
export interface AdminContentRatingAiTaskProgress {
  task: AiTaskInfo
  total: number
  done: number
  remaining: number
  canResume: boolean
  resumable: boolean
  promptVersion: string
}

/** 当前批次快照；从未跑过分级任务时 task 为 null。 */
export interface AdminContentRatingAiLatestBatch {
  task: AiTaskInfo | null
  total: number
  done: number
  remaining: number
  canResume: boolean
  resumable: boolean
  promptVersion: string
}

export const adminApi = {
  readingAccess: {
    summary: (hours: number) =>
      request<import('@shared/reading-access').ReadingAccessSummary>('GET', `/admin/reading-access?hours=${hours}`, null, true),
    settings: () =>
      request<import('@shared/reading-access').ReadingAccessSettings>('GET', '/admin/site-settings/reading-access', null, true),
    save: (value: Pick<import('@shared/reading-access').ReadingAccessSettings, 'revision' | 'overrides'>) =>
      request<import('@shared/reading-access').ReadingAccessSettings>('PUT', '/admin/site-settings/reading-access', value, true),
  },
  site: {
    traffic(days: import('./site-traffic').TrafficDays = 7): Promise<import('./site-traffic').SiteTraffic> {
      return request('GET', `/admin/site/traffic?days=${days}`, null, true)
    },
    overview(): Promise<{
      announcement: string
      metrics: { todayPageViews: number; todayVisitors: number; weekPageViews: number; weekVisitors: number; activeReaders: number }
      popularNovels: Array<{ novelId: string; title: string; views: number }>
      traffic: {
        dailyTrend: Array<{ date: string; pageViews: number; visitors: number }>
        countries: Array<{ countryCode: string; visits: number; visitors: number }>
        devices: Array<{ key: string; visits: number }>
        sources: Array<{ key: string; visits: number }>
      }
      contentHealth: {
        novels: number
        chapters: number
        newComments: number
        openReports: number
        categories: Array<{ category: string; novels: number }>
        statuses: Record<string, number>
        quality: { uncategorized: number; missingCover: number; missingDescription: number; staleOngoing: number }
        recentUpdates: {
          last7Days: number
          last30Days: number
          novels: Array<{ id: string; title: string; updatedAt: number; status: string }>
        }
        updateTrend: Array<{ date: string; novels: number }>
        completeness: Array<{ id: string; title: string; score: number }>
        scrapeHealth: { windowDays: number; failed: number; active: number; completed: number; lastUpdated: number }
      }
    }> {
      return request('GET', '/admin/site', null, true)
    },
    update(announcement: string): Promise<{ announcement: string }> {
      return request('PUT', '/admin/site', { announcement }, true)
    },
  },
  contentPolicy: {
    settings(): Promise<{ adultContentEnabled: boolean; turnstileConfigured?: boolean }> {
      return request('GET', '/admin/content-policy', null, true)
    },
    update(adultContentEnabled: boolean): Promise<{ adultContentEnabled: boolean }> {
      return request('PUT', '/admin/content-policy', { adultContentEnabled }, true)
    },
  },
  contentRatings: {
    list(
      params: {
        rating?: ContentRating | ''
        source?: AdminContentRatingSource | ''
        search?: string
        limit?: number
        offset?: number
      } = {},
    ): Promise<AdminContentRatingListResponse> {
      const query = new URLSearchParams()
      if (params.rating) query.set('rating', params.rating)
      if (params.source) query.set('source', params.source)
      if (params.search) query.set('search', params.search)
      if (params.limit != null) query.set('limit', String(params.limit))
      if (params.offset != null) query.set('offset', String(params.offset))
      const qs = query.toString()
      return request('GET', `/admin/content-ratings${qs ? '?' + qs : ''}`, null, true)
    },
    history(novelId: string): Promise<{ history: AdminContentRatingHistoryItem[] }> {
      return request('GET', `/admin/content-ratings/${encodeURIComponent(novelId)}/history`, null, true)
    },
    update(
      novelId: string,
      data: { contentRating: ContentRating; reason: string; expectedRevision: number; evidence?: AdminContentRatingEvidence[] },
    ): Promise<{ item: AdminContentRatingItem }> {
      return request('PUT', `/admin/content-ratings/${encodeURIComponent(novelId)}`, data, true)
    },
  },
  contentRatingRuleCandidates: {
    list(
      params: {
        status?: AdminContentRatingRuleCandidateStatus | ''
        kind?: AdminContentRatingRuleCandidateKind | ''
        search?: string
        limit?: number
        offset?: number
      } = {},
    ): Promise<AdminContentRatingRuleCandidateListResponse> {
      const query = new URLSearchParams()
      if (params.status) query.set('status', params.status)
      if (params.kind) query.set('kind', params.kind)
      if (params.search) query.set('search', params.search)
      if (params.limit != null) query.set('limit', String(params.limit))
      if (params.offset != null) query.set('offset', String(params.offset))
      const qs = query.toString()
      return request('GET', `/admin/content-rating-rule-candidates${qs ? '?' + qs : ''}`, null, true)
    },
    create(data: { novelId: string; kind: AdminContentRatingRuleCandidateKind; value: string; reason: string }): Promise<{
      ok: boolean
      created: boolean
      exampleAdded: boolean
      candidate: AdminContentRatingRuleCandidate
    }> {
      return request('POST', '/admin/content-rating-rule-candidates', data, true)
    },
    preview(candidateId: string, params: { limit?: number; offset?: number } = {}): Promise<AdminContentRatingRuleCandidatePreviewResponse> {
      const query = new URLSearchParams()
      if (params.limit != null) query.set('limit', String(params.limit))
      if (params.offset != null) query.set('offset', String(params.offset))
      const qs = query.toString()
      return request('GET', `/admin/content-rating-rule-candidates/${encodeURIComponent(candidateId)}/preview${qs ? '?' + qs : ''}`, null, true)
    },
    review(
      candidateId: string,
      data: { decision: 'approve' | 'reject'; expectedRevision: number; reason: string },
    ): Promise<{
      ok: boolean
      decision: 'approve' | 'reject'
      candidate: AdminContentRatingRuleCandidate
      ruleVersion: string
      matchedCount: number
      appliedCount: number
      operationId: string
    }> {
      return request('POST', `/admin/content-rating-rule-candidates/${encodeURIComponent(candidateId)}/review`, data, true)
    },
  },
  contentRatingAi: {
    list(
      params: {
        status?: AdminContentRatingAiSuggestionStatus | ''
        search?: string
        limit?: number
        offset?: number
      } = {},
    ): Promise<AdminContentRatingAiListResponse> {
      const query = new URLSearchParams()
      if (params.status) query.set('status', params.status)
      if (params.search) query.set('search', params.search)
      if (params.limit != null) query.set('limit', String(params.limit))
      if (params.offset != null) query.set('offset', String(params.offset))
      const qs = query.toString()
      return request('GET', `/admin/content-rating-ai${qs ? '?' + qs : ''}`, null, true)
    },
    scan(data: { novelIds?: string[]; limit?: number; maxTokens?: number; reasoningMode?: AiReasoningMode } = {}): Promise<{
      ok: boolean
      taskId: string
      selected: number
      total: number
      message?: string
      task?: AiTaskInfo
    }> {
      return request('POST', '/admin/content-rating-ai/scan', data, true)
    },
    review(
      suggestionId: string,
      data: { decision: 'approve' | 'reject'; expectedRevision: number; reason: string },
    ): Promise<{
      ok: boolean
      decision: 'approve' | 'reject'
      suggestion: AdminContentRatingAiSuggestion
      applied: boolean
      operationId: string
    }> {
      return request('POST', `/admin/content-rating-ai/${encodeURIComponent(suggestionId)}/review`, data, true)
    },
    /** 批次进度：已处理 / 剩余缺口，以及中断后能否断点恢复。 */
    progress(taskId: string): Promise<AdminContentRatingAiTaskProgress> {
      return request('GET', `/admin/content-rating-ai/tasks/${encodeURIComponent(taskId)}/progress`, null, true)
    },
    /** 当前批次：刷新页面后据此恢复进度条与控制入口。 */
    latest(): Promise<AdminContentRatingAiLatestBatch> {
      return request('GET', '/admin/content-rating-ai/latest', null, true)
    },
    /** 断点恢复：跳过已有结果的作品，只补未分析/失败的部分。 */
    resume(taskId: string): Promise<{
      ok: boolean
      taskId: string
      selected: number
      total: number
      skipped: number
      message?: string
      task?: AiTaskInfo
    }> {
      return request('POST', `/admin/content-rating-ai/tasks/${encodeURIComponent(taskId)}/resume`, {}, true)
    },
  },
  stats(): Promise<Record<string, unknown>> {
    return request('GET', '/admin/stats', null, true)
  },
  sourceAnalytics(params: Record<string, string>): Promise<import('@shared/source-analytics').SourceAnalyticsResponse> {
    return request('GET', `/admin/source-analytics?${new URLSearchParams(params)}`, null, true)
  },
  novelIndex(params: { q?: string; limit?: string; offset?: string } = {}): Promise<AdminNovelIndexResponse> {
    const qs = new URLSearchParams(params).toString()
    return request('GET', `/admin/novel-index${qs ? '?' + qs : ''}`, null, true)
  },
  comments: {
    list(params: Record<string, string> = {}): Promise<{ comments: AdminComment[]; total?: number }> {
      const qs = new URLSearchParams(params).toString()
      return request('GET', `/admin/comments${qs ? '?' + qs : ''}`, null, true)
    },
    update(id: string, data: Record<string, unknown>): Promise<{ ok: boolean }> {
      return request('PUT', '/admin/comments', { id, ...data }, true)
    },
    remove(id: string): Promise<{ ok: boolean }> {
      return request('DELETE', `/admin/comments?id=${encodeURIComponent(id)}`, null, true)
    },
  },
  commentReports: {
    list(params: Record<string, string> = {}): Promise<{ reports: CommentReportItem[]; total?: number }> {
      const qs = new URLSearchParams(params).toString()
      return request('GET', `/admin/comment-reports${qs ? '?' + qs : ''}`, null, true)
    },
    update(id: string, data: Record<string, unknown>): Promise<{ ok: boolean }> {
      return request('PUT', '/admin/comment-reports', { id, ...data }, true)
    },
  },
  operationAudit: {
    list(params: { status?: string; action?: string; username?: string; limit?: number; offset?: number } = {}): Promise<{
      operations: Array<{
        id: string
        operationId: string
        actorUserId: string
        actorUsername: string
        actorDisplayName: string
        actorAvatarUrl?: string
        action: string
        targetCount: number
        status: string
        responseStatus: number
        replayCount: number
        error: string
        createdAt: number
        updatedAt: number
        finishedAt: number
      }>
      total: number
      limit: number
      offset: number
    }> {
      const qs = new URLSearchParams()
      if (params.status) qs.set('status', params.status)
      if (params.action) qs.set('action', params.action)
      if (params.username) qs.set('username', params.username)
      if (params.limit) qs.set('limit', String(params.limit))
      if (params.offset) qs.set('offset', String(params.offset))
      return request('GET', `/admin/operations${qs.toString() ? '?' + qs : ''}`, null, true)
    },
  },
  users: {
    list(): Promise<Record<string, unknown>> {
      return request('GET', '/admin-users', null, true)
    },
    directory(
      filters: { search?: string; role?: string; status?: string; limit?: number; offset?: number } = {},
    ): Promise<{ users: AdminDirectoryUser[]; total: number; limit: number; offset: number }> {
      const params = new URLSearchParams()
      Object.entries(filters).forEach(([key, value]) => {
        if (value !== undefined && value !== '') params.set(key, String(value))
      })
      return request('GET', `/admin-users/users?${params}`, null, true)
    },
    setRegisterMode(registerMode: string): Promise<{ ok: boolean }> {
      return request('POST', '/admin-users', { action: 'settings', registerMode }, true)
    },
    createInvites(count: number): Promise<{ code: string; codes: string[] }> {
      return request('POST', '/admin-users', { action: 'invite', count }, true)
    },
    disableInvite(code: string): Promise<{ ok: boolean }> {
      return request('POST', '/admin-users', { action: 'disable-invite', code }, true)
    },
    clearInvites(codes: string[], operationId = newOperationId('clear-invites')): Promise<{ success: boolean; removed: number }> {
      return request('POST', '/admin-users', { action: 'clear-invites', operationId, codes }, true, operationHeaders(operationId))
    },
    mutateAccount(user: AdminDirectoryUser, action: string, reason: string, values: { role?: string; status?: string; confirmUsername?: string } = {}): Promise<{ success: boolean }> {
      return request('POST', '/admin-users', { action, id: user.id, expectedRole: user.role, expectedStatus: user.status, reason, ...values }, true)
    },
    loginAudit(filters: { status?: string; username?: string; limit?: number; offset?: number } = {}): Promise<{
      audits: Array<{
        id: string
        userId: string
        username: string
        displayName: string
        avatarUrl?: string
        status: string
        reason: string
        ipAddress: string
        userAgent: string
        authMethod: string
        createdAt: number
      }>
      total: number
      limit: number
      offset: number
    }> {
      const params = new URLSearchParams()
      if (filters.status) params.set('status', filters.status)
      if (filters.username) params.set('username', filters.username)
      params.set('limit', String(filters.limit || 50))
      params.set('offset', String(filters.offset || 0))
      return request('GET', `/admin-users/login-audit?${params.toString()}`, null, true)
    },
  },
}

export const contentPolicyApi = {
  settings(): Promise<{ adultContentEnabled: boolean; turnstileSiteKey: string; turnstileConfigured: boolean }> {
    return request('GET', '/content-policy')
  },
  unlock(turnstileToken: string): Promise<{ adultContentEnabled: boolean; expiresIn: number }> {
    return request('POST', '/content-policy/unlock', { confirmed: true, turnstileToken }, true)
  },
  refresh(): Promise<{ ok: boolean }> {
    return request('POST', '/content-policy/refresh', {}, true)
  },
  lock(): Promise<{ ok: boolean }> {
    return request('POST', '/content-policy/lock', {}, true)
  },
}

export const siteApi = {
  settings(): Promise<{ announcement: string }> {
    return request('GET', '/site')
  },
  visit(visitorId: string, path: string): Promise<void> {
    return request('POST', '/site/visits', { visitorId, path })
  },
}

// ---------- Download logs ----------

export const downloadLogsApi = {
  list(limit = 50): Promise<{ logs: unknown[] }> {
    return request('GET', `/download-logs?limit=${encodeURIComponent(limit)}`, null, true)
  },
}

// ---------- Scrape ----------

export const scrapeApi = {
  sourceCapabilities(): Promise<{ sources: ScrapeSourceCapability[] }> {
    return request('GET', '/scrape?action=source-capabilities', null, true)
  },
  sourceRelayStatus(sourceId: string): Promise<SourceRelayStatus> {
    return request('GET', `/scrape/sources/${encodeURIComponent(sourceId)}/relay-status`, null, true)
  },
  checkSourceRelay(sourceId: string): Promise<SourceRelayCheckResponse> {
    return request('POST', `/scrape/sources/${encodeURIComponent(sourceId)}/relay-status`, {}, true, {}, 35_000)
  },
  proxyConfig(): Promise<{
    config: { proxyBase: string; proxyBypass: string }
    effective: { proxyBase: string; proxyBypass: string }
    noProxy: string
    effectiveHost: string
    configured: boolean
    source: 'environment' | 'runtime' | 'none'
  }> {
    return request('GET', '/scrape?action=proxy-config', null, true)
  },
  saveProxyConfig(config: { proxyBase: string; proxyBypass: string }): Promise<{
    ok: boolean
    config: { proxyBase: string; proxyBypass: string }
    effective: { proxyBase: string; proxyBypass: string }
    noProxy: string
    effectiveHost: string
    configured: boolean
    source: 'environment' | 'runtime' | 'none'
  }> {
    return request('POST', '/scrape', { action: 'save-proxy-config', ...config }, true)
  },
  testProxy(sourceUrl: string): Promise<{
    ok: boolean
    error?: string
    targetHost?: string
    proxyHost?: string
    encoding?: string
    length?: number
    elapsedMs?: number
  }> {
    return request('POST', '/scrape', { action: 'proxy-test', sourceUrl }, true)
  },
  proxyRoute(sourceUrl: string): Promise<{
    ok: boolean
    target: string
    targetHost: string
    usesProxy: boolean
    source: 'environment' | 'runtime' | 'none'
    proxyUrl: string
    proxyHost: string
    bypassed: boolean
    bypassRule: string
    reason: string
  }> {
    return request('POST', '/scrape', { action: 'proxy-route', sourceUrl }, true)
  },
  proxyLogs(limit = 50): Promise<{
    logs: Array<{
      id: number
      timestamp: number
      scope: string
      method: string
      target: string
      targetHost: string
      proxySource: 'environment' | 'runtime' | 'none'
      proxyHost: string
      status: number | null
      durationMs: number
      ok: boolean
      error: string
    }>
  }> {
    return request('GET', `/scrape?action=proxy-logs&limit=${encodeURIComponent(limit)}`, null, true)
  },
  detect(sourceUrl: string): Promise<{ detected: boolean; source?: string; preset?: unknown }> {
    return request('POST', '/scrape', { action: 'detect', sourceUrl }, true)
  },
  detectMeta(sourceUrl: string): Promise<Record<string, unknown>> {
    return request('POST', '/scrape', { action: 'detect-meta', sourceUrl }, true)
  },
  start(config: Record<string, unknown>): Promise<{ jobId: string }> {
    return request('POST', '/scrape', { action: 'start', ...config }, true)
  },
  status(jobId: string): Promise<Record<string, unknown>> {
    return request('GET', `/scrape?action=job-status&jobId=${encodeURIComponent(jobId)}`, null, true)
  },
  jobs(): Promise<{ jobs: unknown[] }> {
    return request('GET', '/scrape?action=jobs', null, true)
  },
  jobItems(jobId: string, params: Record<string, string> = {}): Promise<Record<string, unknown>> {
    const qs = new URLSearchParams({ action: 'job-items', jobId, ...params }).toString()
    return request('GET', `/scrape?${qs}`, null, true)
  },
  jobLogs(jobId: string, params: Record<string, string> = {}): Promise<Record<string, unknown>> {
    const qs = new URLSearchParams({ action: 'job-logs', jobId, ...params }).toString()
    return request('GET', `/scrape?${qs}`, null, true)
  },
  retryFailed(jobId: string): Promise<{ ok: boolean }> {
    return request('POST', '/scrape', { action: 'retry-failed', jobId }, true)
  },
  cancel(jobId: string, operationId = newOperationId('cancel-scrape-job')): Promise<{ ok: boolean }> {
    return request('POST', '/scrape', { action: 'cancel', jobId, operationId }, true, operationHeaders(operationId))
  },
  sourceBindings(novelId: string): Promise<{ bindings: Array<Record<string, unknown>> }> {
    return request('GET', `/scrape?action=source-bindings&novelId=${encodeURIComponent(novelId)}`, null, true)
  },
  titleSourceSearch(title: string, author = ''): Promise<TitleSourceSearchResponse> {
    return request('POST', '/scrape', { action: 'title-source-search', title, author }, true, {}, 60000)
  },
  sourceSyncPreview(data: { novelId: string; sourceUrl: string; onlyWeakTitles?: boolean }): Promise<SourceSyncPreview> {
    return request('POST', '/scrape', { action: 'source-sync-preview', ...data }, true, {}, 60000)
  },
  sourceSyncApply(data: {
    runId: string
    applyMetadata?: boolean
    metadataFields?: string[]
    metadataMode?: 'missing' | 'replace'
    confirmedChangeIds?: string[]
    repairOrder?: boolean
    confirmedOrderIds?: string[]
    revision?: number
    operationId?: string
  }): Promise<{ updated: number; orderUpdated?: number; metadataUpdated: string[]; mappings: number }> {
    const operationId = data.operationId || newOperationId('source-sync-apply')
    return request('POST', '/scrape', { action: 'source-sync-apply', ...data, operationId }, true, operationHeaders(operationId))
  },
  sourceSyncRemap(data: { runId: string; revision: number; manualMappings: SourceSyncManualMapping[] }): Promise<SourceSyncPreview> {
    return request('POST', '/scrape', { action: 'source-sync-remap', ...data }, true)
  },
  sourceSyncRefresh(data: { runId: string; revision: number }): Promise<SourceSyncPreview> {
    return request('POST', '/scrape', { action: 'source-sync-refresh', ...data }, true)
  },
  sourceSyncHistory(novelId: string, limit = 20, offset = 0): Promise<{ items: SourceSyncHistoryItem[]; total: number }> {
    return request('GET', `/scrape?action=source-sync-history&novelId=${encodeURIComponent(novelId)}&limit=${limit}&offset=${offset}`, null, true)
  },
  sourceSyncHistoryDetail(runId: string): Promise<{ runId: string; changes: SourceSyncAppliedChange[] }> {
    return request('GET', `/scrape?action=source-sync-history-detail&runId=${encodeURIComponent(runId)}`, null, true)
  },
  sourceSyncRollback(runId: string, operationId: string): Promise<SourceSyncRollbackResult> {
    return request('POST', '/scrape', { action: 'source-sync-rollback', runId, operationId }, true, operationHeaders(operationId))
  },
  sourceAccount(sourceId: string): Promise<SourceAccountStatus> {
    return request('GET', `/scrape?action=source-account&sourceId=${encodeURIComponent(sourceId)}`, null, true)
  },
  sourceAccountSave(sourceId: string, data: { username?: string; password?: string; sessionCookie?: string; clearSession?: boolean }): Promise<SourceAccountStatus> {
    return request('POST', '/scrape', { action: 'source-account-save', sourceId, ...data }, true)
  },
  sourceAccountCaptcha(sourceId: string): Promise<SourceAccountCaptcha> {
    return request('POST', '/scrape', { action: 'source-account-captcha', sourceId }, true, {}, 30000)
  },
  sourceAccountLogin(sourceId: string, challengeId: string, captcha = ''): Promise<SourceAccountStatus & { message: string }> {
    return request('POST', '/scrape', { action: 'source-account-login', sourceId, challengeId, captcha }, true, {}, 30000)
  },
  sourceAccountTest(sourceId: string, sourceUrl?: string): Promise<SourceAccountStatus & { message: string }> {
    return request('POST', '/scrape', { action: 'source-account-test', sourceId, ...(sourceUrl ? { sourceUrl } : {}) }, true, {}, 30000)
  },
  sourceAccountClear(sourceId: string): Promise<{ ok: boolean }> {
    return request('POST', '/scrape', { action: 'source-account-clear', sourceId }, true)
  },
}

// ---------- AI ----------

export interface AiQuota {
  used: number
  /** -1 表示不限额（管理员） */
  limit: number
  resetAt: number
}

export interface AiStatus {
  configured: boolean
  features: { recap: boolean; catchup: boolean; storyEchoes?: boolean; characterCards?: boolean }
  model: string
  quota: AiQuota | null
  /** 「回来接着读」的过期天数：入口渲染阈值与后端判定同源 */
  catchupStaleDays: number
}

export interface AiSettings {
  selectionImageRoles: string[]
  selectionImageDailyQuota: number
  recapEnabled: boolean
  dailyQuota: number
  maxChapterChars: number
  // 前情提要参数
  recapTemperature: number
  recapMaxTokens: number
  recapSystemPrompt: string
  // 回顾总结参数
  catchupEnabled: boolean
  catchupStaleDays: number
  catchupMaxChapters: number
  catchupTemperature: number
  catchupMaxTokens: number
  // AI 创作参数
  writingTemperature: number
  writingMaxTokens: number
  writingSystemPrompt: string
  styleProfileMaxTokens: number
  plotStateMaxTokens: number
  relationshipProfileMaxTokens: number
  storyGraphMaxTokens?: number
  storyGraphReasoningMode?: AiReasoningMode
  novelAnalysisReadingMaxTokens?: number
  novelAnalysisCondenseMaxTokens?: number
  novelAnalysisReportMaxTokens?: number
  storyMemoryTimeoutSeconds?: number
  storyMemoryEngine?: 'legacy' | 'incremental'
  storyMemoryAutoUpdate?: boolean
  storyMemoryChapterMaxTokens?: number
  writingReasoningMode?: AiReasoningMode
  storyMemoryReasoningMode?: AiReasoningMode
  writingStreamEnabled?: boolean
  stagedChapterEnabled?: boolean
  storyMemoryStreamEnabled?: boolean
  titleMaxTokens: number
  reviewMaxTokens?: number
  maxConcurrentWritingTasks: number
  imageSize: string
  imageQuality: string
  imageResponseFormat: string
  // AI 封面参数
  coverImageSize: string
  coverRenderTitle: boolean
  coverPlatform: string
  coverPromptMaxChars: number
  // 书籍导入复核参数
  importAiReviewEnabled: boolean
  importAiMaxCandidates: number
  importAiMaxTokens: number
  importAiSystemPrompt: string
  // 内容分级参数
  contentRatingMaxTokens?: number
  contentRatingReasoningMode?: AiReasoningMode
  // 运维配置
  taskRetentionDays: number
  // 审计配置
  logIpAddress: boolean
  logUserAgent: boolean
}

export interface AiUsageSummary {
  calls: number
  promptTokens: number
  completionTokens: number
  costMillicents: number | null
  cacheReadTokens?: number
  cacheWriteTokens?: number
  cacheReadReportedCalls?: number
  cacheWriteReportedCalls?: number
  costReportedCalls?: number
}

/** 选段改写的四种模式，与 api/src/services/ai/rewrite.ts 的 RewriteMode 一致。 */
export type RewriteMode = 'polish' | 'expand' | 'shorten' | 'custom'

export interface AiTaskInfo {
  id: string
  userId: string
  novelId: string
  novelTitle: string
  kind: string
  status: string
  current: number
  total: number
  step: string
  prompt: string
  /** 任务产物 JSON；封面描述词任务完成后包含 prompt + metadata */
  result: string
  batchId: string
  /** 创建时的请求参数（JSON），非空才支持重试 */
  params: string
  error: string
  createdAt: number
  updatedAt: number
  finishedAt: number
}

/** AI 封面候选：生成结果先落候选，采纳后才覆盖当前封面。 */
export interface AiCoverMetadata {
  letteringBaseId?: string
  lettering?: import('@shared/cover-workspace').CoverLettering
  editedFrom?: string
  genre?: string
  genres?: string[]
  stylePreset?: string
  composition?: string
  variationId?: string
  promptMode?: 'auto' | 'exact'
  configurationApplied?: boolean
  romanceSubtype?: string
  romanceEmotion?: string
  visualConcept?: string
  visualAnchor?: string
  storySetting?: string
  contentMode?: 'non_explicit' | 'explicit_requested' | 'unknown'
  storyBrief?: {
    genre: string
    premise: string
    facts: Array<{ kind: string; value: string; sourceField: 'title' | 'categories' | 'description' }>
    mood: string[]
    unknowns: string[]
    contentMode: 'non_explicit' | 'explicit_requested' | 'unknown'
    degraded?: string
  }
  visualSummary?: string
  degraded?: string
}

export interface AiCoverCandidate {
  id: string
  novelId: string
  contentType: string
  prompt: string
  taskId: string
  createdAt: number
  metadata?: AiCoverMetadata
  /** 图片 data URL，可直接作 <img> src */
  dataUrl: string
}

/** 封面历史快照（只有元数据；图片需带管理员鉴权另行读取）。 */
export interface AiCoverHistoryItem {
  id: string
  novelId: string
  contentType: string
  source: string
  prompt: string
  metadata?: AiCoverMetadata
  imageHash: string
  createdAt: number
  reason: string
  actorId: string
}

/**
 * 当前封面状态。version 是「图片哈希 + 元数据」的摘要，用于乐观并发：
 * 恢复历史、采纳候选、上传替换都要带上它，否则会覆盖掉别人的改动。
 */
export interface AiCurrentCoverState {
  version: string
  source: string
  prompt: string
  metadata?: AiCoverMetadata
  updatedAt: number
  hasImage: boolean
}

export interface AiCoverReplacement extends AiCurrentCoverState {
  novelId: string
  historyId?: string
}

// ---------- 人工画像校正 ----------

export type AiProfileKind = 'style' | 'plot' | 'relationship'

/** 自动画像的可用性；非 usable 时后端不会采用自动层。 */
export type AiProfileEligibility = 'usable' | 'missing' | 'legacy_unknown' | 'beyond_anchor' | 'stale' | 'source_changed' | 'rebuilding'

/** 人工画像覆盖层：绑定在某个自动画像版本上，自动画像一变即失效。 */
export interface AiManualProfileOverride {
  content: string
  source?: AiProfileSource
  /** 乐观并发用的自增版本号；删除/保存都要带上当前值 */
  revision: number
  /** 保存时绑定的自动画像版本；与当前自动画像不一致则人工层不生效 */
  baseProfileRevision: string
  updatedBy: string
  updatedAt: number
}

export interface AiWritingBrief {
  version: 1
  viewpoint: string
  pace: string
  objective: string
  requiredFacts: string
  forbiddenEvents: string
  characters?: string[]
  chapterGoals: Array<{ index: number; goal: string }>
}
export interface AiWritingMaterials {
  memorySelection?: {
    revision: string; retrievedFacts: number; totalFacts: number
    selectionVersion?: number; omittedFacts?: number; projectedSupersededFacts?: number; materialCharacters?: number; overBudget?: boolean
  }
  revision: string
  anchor: { chapterId: string; title: string; sortOrder: number }
  plan: {
    facts: Array<{ id: string; text: string }>
    currentState: Array<{ id: string; text: string }>
    style: Array<{ id: string; text: string }>
    chapterTask: Array<{ id: string; text: string }>
  }
  historicalPassages: Array<{ chapterId: string; title: string; text: string; start: number; end: number; matchedTerms: string[] }>
  excludedProfiles: Array<{ kind: string; reason: string }>
  characterCount: number
  recentContextPolicy: string
}
export interface AiWritingReview {
  draftRevision: string
  inputHash: string
  updatedAt: number
  stale?: boolean
  completeness?: 'complete' | 'partial'
  rejectedFindings?: number
  sources: Array<{ id: string; title: string; text: string }>
  findings: Array<{
    category: 'consistency' | 'foreshadow' | 'relationship' | 'requirement' | 'voice' | 'emotion' | 'repetition' | 'setting' | 'pacing'
    direction?: string
    severity: 'warning' | 'info'
    continuity?: 'conflict' | 'check' | 'draft'
    description: string
    draftQuote: string
    evidence: Array<{ sourceId: string; quote: string }>
    draftContinuity?: { relatedQuotes: string[]; choices: Array<{ direction: string; targetQuote: string }> }
  }>
}

export interface AiWritingReviewAttempt {
  draftRevision: string
  status: 'running' | 'completed' | 'partial' | 'failed'
  stage: 'preparing' | 'upstream' | 'thinking' | 'receiving' | 'validating' | 'saving'
  startedAt: number
  elapsedMs: number
  firstProgressMs?: number
  receivedCharacters: number
  reasoningCharacters: number
  code?: string
  message?: string
  retryable?: boolean
}

export interface AiStoryMemoryProgress {
  /** 已校验来源的阶段内容，只读预览，不参与续写材料。 */
  previewContent?: string
  paused?: boolean
  running?: boolean
  complete?: boolean
  processedChapters?: number
  totalChapters?: number
  targetChapterId?: string
}

export interface AiProfileSource {
  memoryEngine?: 'incremental'
  ledgerRevision?: string
  version?: number
  chapterId?: string
  chapterTitle?: string
  sortOrder?: number
  chapterOrdinal?: number
  sampleCount?: number
  samplePolicyVersion?: number
  coverage?: 'full'
  extractionPromptVersion?: number
  fingerprint?: string
}

/**
 * 画像读取的统一回包。三个 GET 路由（style/plot/relationship）都返回这一组字段：
 * `profile`/`state` 是自动层原文，`effectiveContent` 才是真正会被注入续写的内容
 * （有人工层且仍然有效时是人工层，否则是自动层）。
 */
export interface AiEffectiveProfile {
  memoryNeedsInitialization?: boolean
  memoryTask?: Pick<AiTaskInfo, 'id' | 'status' | 'current' | 'total' | 'step' | 'error' | 'updatedAt'> & { livePreview?: AiTextProgress | null }
  progress?: AiStoryMemoryProgress
  lastAttempt?: {
    status: 'complete' | 'truncated' | 'refused' | 'empty' | 'timeout'
    finishReason: string
    maxTokens: number
    completionTokens: number | null
    reasoningTokens: number | null
    updatedAt: number
    timeoutMs?: number
    elapsedMs?: number
    inputChars?: number
    error?: string
    firstContentMs?: number | null
    reasoningMode?: AiReasoningMode
    streamed?: boolean
  }
  eligibility: AiProfileEligibility
  isOlderThanAnchor: boolean
  manualOverride?: AiManualProfileOverride
  effectiveContent: string
  effectiveOrigin: 'manual' | 'automatic' | 'none'
  /** 人工层被跳过时的原因，如 base_changed / source_changed */
  exclusionReason?: string
  /** 当前自动画像的版本摘要，保存人工校正时必须回传 */
  baseProfileRevision: string
  source?: AiProfileSource
  updatedAt?: number
}

export interface AiStyleProfileResponse extends AiEffectiveProfile {
  profile: string
}

export interface AiPlotStateResponse extends AiEffectiveProfile {
  state: string
  chaptersThrough: number
  chapterCount: number
}

export interface AiRelationshipProfileResponse extends AiEffectiveProfile {
  profile: string
}

export interface AiProviderConfig {
  baseUrl: string
  model: string
  /** 密钥不回传明文，只告知是否已设定 */
  hasApiKey: boolean
}

export interface AiProviderPreset extends AiProviderConfig {
  id: string
  name: string
  scope: 'text' | 'image'
  active: boolean
}
export interface AiProviderPresetDraft {
  name: string
  scope: 'text' | 'image'
  baseUrl: string
  model: string
  apiKey?: string
  copyCurrentKey?: boolean
}

export const aiApi = {
  providerPresets(): Promise<{ presets: AiProviderPreset[] }> {
    return request('GET', '/ai/provider-presets', null, true)
  },
  saveProviderPreset(draft: AiProviderPresetDraft, id?: string): Promise<{ presets: AiProviderPreset[] }> {
    return request(id ? 'PUT' : 'POST', `/ai/provider-presets${id ? `/${encodeURIComponent(id)}` : ''}`, draft, true)
  },
  deleteProviderPreset(id: string): Promise<{ presets: AiProviderPreset[] }> {
    return request('DELETE', `/ai/provider-presets/${encodeURIComponent(id)}`, null, true)
  },
  activateProviderPreset(id: string): Promise<{ presets: AiProviderPreset[] }> {
    return request('POST', `/ai/provider-presets/${encodeURIComponent(id)}/activate`, {}, true)
  },
  status(): Promise<AiStatus> {
    return request('GET', '/ai/status', null, true)
  },
  recap(chapterId: string, force = false, onProgress?: AiProgressHandler): Promise<{ recap: string; cached: boolean; model: string; id: string }> {
    return request('POST', '/ai/recap', force ? { chapterId, force: true } : { chapterId }, true, {}, 180_000, onProgress)
  },
  /** 只读缓存：没有已生成的提要就返回空串，不触发生成也不计配额。 */
  cachedRecap(chapterId: string): Promise<{ recap: string; cached: boolean }> {
    return request('GET', `/ai/recap?chapterId=${encodeURIComponent(chapterId)}`, null, true)
  },
  /** 回来接着读：用已缓存的单章提要合成一段连贯回顾；原料不足时 recap 为 null。 */
  catchup(novelId: string, onProgress?: AiProgressHandler): Promise<{
    recap: string | null
    cached: boolean
    model?: string
    id?: string
    chapterIds?: string[]
    reason?: 'no_progress' | 'not_stale' | 'insufficient_summaries'
  }> {
    return request('POST', '/ai/catchup', { novelId }, true, {}, 180_000, onProgress)
  },
  settings(): Promise<{
    settings: AiSettings
    provider: { configured: boolean; host: string; model: string; hasKey: boolean }
    providerConfig: AiProviderConfig
    imageProvider: { configured: boolean; host: string; model: string; hasKey: boolean }
    imageProviderConfig: AiProviderConfig
  }> {
    return request('GET', '/ai/settings', null, true)
  },
  saveSettings(patch: Partial<AiSettings>): Promise<{ settings: AiSettings }> {
    return request('PUT', '/ai/settings', patch, true)
  },
  /**
   * 修改 AI 供应商配置（baseUrl / apiKey / model）。
   * scope='image' 改图像三件套，默认（或不传）改文本三件套。
   * apiKey 传 undefined 表示不改动原密钥；传空字符串表示清空。
   */
  saveProviderConfig(patch: { baseUrl?: string; apiKey?: string; model?: string; scope?: 'text' | 'image' }): Promise<{
    ok: boolean
    provider: { configured: boolean; host: string; model: string; hasKey: boolean }
    providerConfig: AiProviderConfig
    imageProvider: { configured: boolean; host: string; model: string; hasKey: boolean }
    imageProviderConfig: AiProviderConfig
  }> {
    return request('PUT', '/ai/provider', patch, true)
  },
  test(): Promise<{ ok: boolean; model?: string; reply?: string; error?: string; code?: string; elapsedMs: number }> {
    return request('POST', '/ai/test', {}, true)
  },
  /** 为小说生成封面（后台任务模式），返回 taskId 供轮询；生成结果直接落 novel_covers。 */
  generateCover(
    novelId: string,
    opts: {
      prompt?: string
      promptMode?: 'auto' | 'exact'
      renderTitle?: boolean
      platform?: string
      stylePreset?: string
      composition?: string
      variationId?: string
      promptMetadata?: AiCoverMetadata
      excerpt?: import('@shared/cover-workspace').CoverExcerpt
      operationId?: string
    } = {},
  ): Promise<{ ok: boolean; taskId: string; batchId: string; total: number }> {
    const operationId = opts.operationId || newOperationId('ai-cover-generate')
    return request(
      'POST',
      '/ai/cover/generate',
      {
        novelId,
        prompt: opts.prompt ?? '',
        promptMode: opts.promptMode,
        renderTitle: opts.renderTitle,
        platform: opts.platform,
        stylePreset: opts.stylePreset,
        composition: opts.composition,
        variationId: opts.variationId,
        promptMetadata: opts.promptMetadata,
        excerpt: opts.excerpt,
        operationId,
      },
      true,
      operationHeaders(operationId),
    )
  },
  generateCoverPrompt(
    novelId: string,
    opts: { renderTitle?: boolean; platform?: string; stylePreset?: string; composition?: string; variationId?: string; operationId?: string; excerpt?: import('@shared/cover-workspace').CoverExcerpt } = {},
    onProgress?: AiProgressHandler,
  ): Promise<{ prompt: string; metadata?: AiCoverMetadata }> {
    const operationId = opts.operationId || newOperationId('ai-cover-prompt')
    return request(
      'POST',
      '/ai/cover/prompt',
      {
        novelId,
        renderTitle: opts.renderTitle,
        platform: opts.platform,
        stylePreset: opts.stylePreset,
        composition: opts.composition,
        variationId: opts.variationId,
        excerpt: opts.excerpt,
        operationId,
      },
      true,
      operationHeaders(operationId),
      600_000,
      onProgress,
    )
  },
  /** AI 封面候选列表（含 dataUrl，供 <img> 直接展示）。 */
  coverCandidates(novelId: string): Promise<{ items: AiCoverCandidate[]; total: number }> {
    return request('GET', `/ai/cover/candidates?novelId=${encodeURIComponent(novelId)}`, null, true)
  },
  previewCoverLettering(novelId: string, id: string, lettering: import('@shared/cover-workspace').CoverLettering) {
    return request<import('@shared/cover-workspace').CoverLetteringPreview>('POST', `/ai/cover/candidates/${encodeURIComponent(id)}/lettering`, { novelId, lettering }, true)
  },
  saveCoverLettering(novelId: string, id: string, lettering: import('@shared/cover-workspace').CoverLettering, operationId: string) {
    return request<{ candidateId: string }>('POST', `/ai/cover/candidates/${encodeURIComponent(id)}/lettering`, { novelId, lettering, save: true, operationId }, true)
  },
  inspectCoverImages(novelId: string, candidateIds: string[], question: string, providerPresetId: string, operationId?: string) {
    return request<{ review: string; candidateIds: string[] }>('POST', '/ai/cover/inspect', { novelId, candidateIds, question, providerPresetId, operationId }, true, {}, 110_000)
  },
  editCoverRegion(novelId: string, id: string, area: import('@shared/cover-workspace').CoverEditArea, instruction: string, operationId: string) {
    return request<{ candidateId: string }>('POST', `/ai/cover/candidates/${encodeURIComponent(id)}/edit`, { novelId, area, instruction, operationId }, true, {}, 145_000)
  },
  /** 采纳候选：覆盖为当前封面并删除候选。 */
  adoptCoverCandidate(
    id: string,
    operationId = newOperationId('ai-cover-adopt'),
    expectedCoverVersion?: string,
  ): Promise<{ ok: boolean; current: AiCoverReplacement }> {
    return request(
      'POST',
      `/ai/cover/candidates/${encodeURIComponent(id)}/adopt`,
      { operationId, ...(expectedCoverVersion ? { expectedCoverVersion } : {}) },
      true,
      operationHeaders(operationId),
    )
  },
  /** 弃用候选：删除，不触碰当前封面。 */
  discardCoverCandidate(id: string): Promise<{ ok: boolean }> {
    return request('DELETE', `/ai/cover/candidates/${encodeURIComponent(id)}`, null, true)
  },
  /** 上传本地图片替换当前封面：直接覆盖 novel_covers，读者端立即生效。 */
  uploadCover(
    novelId: string,
    file: File,
    operationId = newOperationId('ai-cover-upload'),
    expectedCoverVersion?: string,
  ): Promise<{ ok: boolean; current: AiCoverReplacement }> {
    const form = new FormData()
    form.append('cover', file)
    form.append('novelId', novelId)
    form.append('operationId', operationId)
    if (expectedCoverVersion) form.append('expectedCoverVersion', expectedCoverVersion)
    return authFetch('/ai/cover/upload', { method: 'POST', headers: operationHeaders(operationId), body: form }).then(async (res) => {
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        const err = new Error((data as { error?: string }).error || `HTTP ${res.status}`) as ApiError
        err.status = res.status
        err.data = data
        throw err
      }
      return data
    })
  },
  /** 封面历史快照列表（倒序，后端最多保留 10 条）+ 当前封面状态。 */
  coverHistory(novelId: string): Promise<{ items: AiCoverHistoryItem[]; total: number; current: AiCurrentCoverState }> {
    return request('GET', `/ai/cover/history/${encodeURIComponent(novelId)}`, null, true)
  },
  /**
   * 读取历史快照的图片。该路由要求管理员鉴权，不能用 <img src> 直连，
   * 必须带 token 取回 Blob 再由调用方转成 object URL。
   */
  async coverHistoryImage(novelId: string, historyId: string): Promise<Blob> {
    const res = await authFetch(`/ai/cover/history/${encodeURIComponent(novelId)}/${encodeURIComponent(historyId)}/image`)
    if (!res.ok) {
      const data = await res.json().catch(() => ({}))
      const err = new Error((data as { error?: string }).error || `HTTP ${res.status}`) as ApiError
      err.status = res.status
      throw err
    }
    return res.blob()
  },
  /** 恢复历史快照为当前封面（把当前封面推入历史）。 */
  restoreCoverHistory(
    novelId: string,
    historyId: string,
    expectedCoverVersion: string,
    operationId = newOperationId('ai-cover-restore'),
  ): Promise<{ ok: boolean; current: AiCoverReplacement }> {
    return request(
      'POST',
      `/ai/cover/history/${encodeURIComponent(novelId)}/${encodeURIComponent(historyId)}/restore`,
      { operationId, expectedCoverVersion },
      true,
      operationHeaders(operationId),
    )
  },
  writing: {
    materials(data: Record<string, unknown>): Promise<AiWritingMaterials> {
      return request('POST', '/ai/writing/materials', data, true)
    },
    reviewLiterary(id: string, expectedRevision: string, onProgress?: AiProgressHandler): Promise<{ report: AiWritingReview }> {
      return request('POST', `/ai/writing/drafts/${encodeURIComponent(id)}/literary-review`, { expectedRevision }, true, {}, 300_000, onProgress)
    },
    getLiteraryReview(id: string): Promise<{ report: AiWritingReview | null; attempt?: AiWritingReviewAttempt | null }> {
      return request('GET', `/ai/writing/drafts/${encodeURIComponent(id)}/literary-review`, null, true)
    },
    reviewDraft(id: string, expectedRevision: string, onProgress?: AiProgressHandler): Promise<{ report: AiWritingReview }> {
      return request('POST', `/ai/writing/drafts/${encodeURIComponent(id)}/review`, { expectedRevision }, true, {}, 300_000, onProgress)
    },
    getDraftReview(id: string): Promise<{ report: AiWritingReview | null; attempt?: AiWritingReviewAttempt | null }> {
      return request('GET', `/ai/writing/drafts/${encodeURIComponent(id)}/review`, null, true)
    },
    /** 创作类接口统一为后台任务模式：立即返回任务 id，用 watchAiTask 订阅进度，产物在「已生成内容」。 */
    outline(data: Record<string, unknown>): Promise<{ ok: boolean; taskId: string; batchId: string; total: number }> {
      const operationId = typeof data.operationId === 'string' && data.operationId ? data.operationId : newOperationId('ai-writing-outline')
      return request('POST', '/ai/writing/outline', { ...data, operationId }, true, operationHeaders(operationId))
    },
    chapter(data: Record<string, unknown>): Promise<{ ok: boolean; taskId: string; batchId: string; total: number }> {
      const operationId = typeof data.operationId === 'string' && data.operationId ? data.operationId : newOperationId('ai-writing-chapter')
      return request('POST', '/ai/writing/chapter', { ...data, operationId }, true, operationHeaders(operationId))
    },
    continue(data: Record<string, unknown>): Promise<{ ok: boolean; taskId: string; batchId: string; total: number }> {
      const operationId = typeof data.operationId === 'string' && data.operationId ? data.operationId : newOperationId('ai-writing-continue')
      return request('POST', '/ai/writing/continue', { ...data, operationId }, true, operationHeaders(operationId))
    },
    /** 提取/刷新某部小说的风格画像：取样已发布章节 → 文本模型分析 → 落库，续写时复用。 */
    refreshStyleProfile(novelId: string, onProgress?: AiProgressHandler): Promise<{ ok: boolean; profile: string; model: string; usage: { promptTokens: number; completionTokens: number } }> {
      return request('POST', '/ai/writing/style-profile', { novelId }, true, {}, 300_000, onProgress)
    },
    /** 读取已存的风格画像（未提取过返回空串）。 */
    getStyleProfile(novelId: string): Promise<AiStyleProfileResponse> {
      return request('GET', `/ai/writing/style-profile/${encodeURIComponent(novelId)}`, null, true)
    },
    /** 提取/刷新某部小说的情节状态：全历史分批初始化 / 增量更新，complete=false 时继续下一批，续写时复用。 */
    startMemoryTask(novelId: string, kind: 'plot' | 'relationship', sampleChapters: number, afterChapterId?: string): Promise<{ ok: boolean; task: NonNullable<AiEffectiveProfile['memoryTask']> }> {
      return request('POST', `/ai/writing/memory/${kind}/${encodeURIComponent(novelId)}/start`, { sampleChapters, ...(afterChapterId ? { afterChapterId } : {}) }, true)
    },
    previewMemoryRebuild(novelId: string, options: MemoryRebuildRequest): Promise<MemoryRebuildPlan> {
      return request('POST', `/ai/writing/memory/${encodeURIComponent(novelId)}/rebuild/preview`, options, true)
    },
    rebuildMemory(novelId: string, options: MemoryRebuildRequest, expectedRevision: string, operationId: string): Promise<{ ok: boolean; tasks: { taskId: string; kind: MemoryKind }[] }> {
      return request('POST', `/ai/writing/memory/${encodeURIComponent(novelId)}/rebuild`, { ...options, expectedRevision, operationId }, true)
    },
    memoryHistory(novelId: string, kind: MemoryKind): Promise<{ items: { id: string; content: string; created_at: number; reusable: boolean }[] }> {
      return request('GET', `/ai/writing/memory/${kind}/${encodeURIComponent(novelId)}/history`, null, true)
    },
    refreshPlotState(
      novelId: string,
      sampleChapters?: number,
      afterChapterId?: string,
    ): Promise<
      AiStoryMemoryProgress & { ok: boolean; state: string; chaptersThrough: number; model: string; usage: { promptTokens: number; completionTokens: number } }
    > {
      const data: Record<string, unknown> = { novelId }
      if (sampleChapters) data.sampleChapters = sampleChapters
      if (afterChapterId) data.afterChapterId = afterChapterId
      return request('POST', '/ai/writing/plot-state', data, true, {}, 300_000)
    },
    /** 读取已存的情节状态（未提取过返回空串）与已发布章节数（用于判断是否过期）。 */
    pauseMemory(novelId: string, kind: 'plot' | 'relationship'): Promise<{ ok: boolean }> {
      return request('POST', `/ai/writing/memory/${kind}/${encodeURIComponent(novelId)}/pause`, {}, true)
    },
    getStoryGraph(novelId: string, afterChapterId?: string): Promise<StoryGraphResponse> {
      const query = afterChapterId ? `?afterChapterId=${encodeURIComponent(afterChapterId)}` : ''
      return request('GET', `/ai/writing/story-graph/${encodeURIComponent(novelId)}${query}`, null, true)
    },
    generateStoryGraph(novelId: string, afterChapterId?: string, onProgress?: AiProgressHandler): Promise<StoryGraphResponse> {
      return request('POST', `/ai/writing/story-graph/${encodeURIComponent(novelId)}`, { afterChapterId }, true, {}, { idleMs: 180_000 }, onProgress)
    },
    getPlotState(novelId: string, afterChapterId?: string): Promise<AiPlotStateResponse> {
      const query = afterChapterId ? `?afterChapterId=${encodeURIComponent(afterChapterId)}` : ''
      return request('GET', `/ai/writing/plot-state/${encodeURIComponent(novelId)}${query}`, null, true)
    },
    /** 提取/刷新某部小说的关系画像：全历史分批初始化 / 增量更新，complete=false 时继续下一批。 */
    refreshRelationshipProfile(
      novelId: string,
      sampleChapters?: number,
      afterChapterId?: string,
    ): Promise<AiStoryMemoryProgress & { ok: boolean; profile: string; model: string; usage: { promptTokens: number; completionTokens: number } }> {
      const data: Record<string, unknown> = { novelId }
      if (sampleChapters) data.sampleChapters = sampleChapters
      if (afterChapterId) data.afterChapterId = afterChapterId
      return request('POST', '/ai/writing/relationship-profile', data, true, {}, 300_000)
    },
    /** 读取已存的关系画像（未提取过返回空串）。 */
    getRelationshipProfile(novelId: string, afterChapterId?: string): Promise<AiRelationshipProfileResponse> {
      const query = afterChapterId ? `?afterChapterId=${encodeURIComponent(afterChapterId)}` : ''
      return request('GET', `/ai/writing/relationship-profile/${encodeURIComponent(novelId)}${query}`, null, true)
    },
    /**
     * 保存人工画像校正。人工层绑定当前自动画像版本：自动画像一变，人工层即被跳过
     * （不是删除），以免拿旧校正覆盖新提取的画像。
     * expectedRevision 与 baseProfileRevision 都由上一次读取回传，用于乐观并发。
     */
    saveProfileOverride(
      novelId: string,
      kind: AiProfileKind,
      data: { content: string; expectedRevision: number; baseProfileRevision: string; operationId?: string },
    ): Promise<{
      ok: boolean
      override: AiManualProfileOverride
      effectiveContent: string
      effectiveOrigin: 'manual' | 'automatic' | 'none'
      exclusionReason?: string
      baseProfileRevision: string
    }> {
      const operationId = data.operationId || newOperationId(`ai-profile-${kind}-override`)
      return request(
        'PUT',
        `/ai/writing/profiles/${kind}/${encodeURIComponent(novelId)}/override`,
        { ...data, operationId },
        true,
        operationHeaders(operationId),
      )
    },
    /** 删除人工画像校正，回到自动层。 */
    deleteProfileOverride(
      novelId: string,
      kind: AiProfileKind,
      data: { expectedRevision: number; operationId?: string },
    ): Promise<{
      ok: boolean
      effectiveContent: string
      effectiveOrigin: 'manual' | 'automatic' | 'none'
      exclusionReason?: string
      baseProfileRevision: string
    }> {
      const operationId = data.operationId || newOperationId(`ai-profile-${kind}-override-delete`)
      return request(
        'DELETE',
        `/ai/writing/profiles/${kind}/${encodeURIComponent(novelId)}/override`,
        { ...data, operationId },
        true,
        operationHeaders(operationId),
      )
    },
    titles(data: {
      content: string
      novelId?: string
      contextTitle?: string
    }, onProgress?: AiProgressHandler): Promise<{ titles: string[]; usage: { model: string; promptTokens: number; completionTokens: number } }> {
      return request('POST', '/ai/writing/titles', data, true, {}, 180_000, onProgress)
    },
    /**
     * 推荐情节方向：基于最近章节给出若干条可直接用作创作要求的候选。
     * 传入 contentPreferences 后，成人向作品会给出以成人场景为主体的方向。
     * 传入 chapterCount 则改为产出按章大纲（返回 outline），适用于多章续写。
     * plotDirection 是作者选定的情节方向（通常取自推荐候选项），大纲模式据此展开分章安排。
     */
    plotSuggestions(data: {
      novelId: string
      analysisReferences?: import('@shared/novel-analysis').AnalysisReferenceSelection[]
      timeoutSeconds?: number
      afterChapterId?: string
      focus?: string
      chapterCount?: number
      plotDirection?: string
      writingBrief?: AiWritingBrief
      contentPreferences?: unknown
    }, onProgress?: AiProgressHandler): Promise<{
      suggestions: Array<{ direction: string; effect: string }>
      outline?: string
      usage: { model: string; promptTokens: number; completionTokens: number }
    }> {
      const timeoutSeconds = normalizePlotTimeoutSeconds(data.timeoutSeconds)
      return request('POST', '/ai/writing/plot-suggestions', { ...data, timeoutSeconds }, true, {}, timeoutSeconds * 1000 + PLOT_TIMEOUT_RESPONSE_GRACE_MS, onProgress)
    },
    updateDraft(id: string, result: string): Promise<{ ok: boolean; id: string; result: string; contentRevision: string; quality?: WritingQualityReport }> {
      return request('PUT', `/ai/writing/drafts/${encodeURIComponent(id)}`, { result }, true)
    },
    /**
     * 选段改写（建议阶段）：传 UTF-16 半开区间与选中文本，服务端校验选区与正文一致后
     * 起一个后台任务。返回 taskId，用 task(taskId) 轮询；建议在 task.result 的 JSON 里。
     * 只有 write_chapter / continue 的草稿可改写。
     */
    rewriteDraft(
      id: string,
      data: {
        baseRevision: string
        startUTF16: number
        endUTF16: number
        selectedText: string
        mode: RewriteMode
        instruction?: string
        clientRequestId?: string
      },
    ): Promise<{ ok: boolean; taskId: string; total: number }> {
      const clientRequestId = data.clientRequestId || newOperationId('ai-rewrite')
      return request('POST', `/ai/writing/drafts/${encodeURIComponent(id)}/rewrite`, { ...data, clientRequestId }, true)
    },
    rewriteDraftFinding(id: string, baseRevision: string, inputHash: string, index: number, sessionId?: string, choiceIndex?: number) {
      return request<{ taskId: string; selectedText: string }>('POST', `/ai/writing/drafts/${encodeURIComponent(id)}/rewrite`, {
        baseRevision, reviewFinding: { inputHash, index, choiceIndex }, ...(sessionId ? { sessionId } : {}), clientRequestId: newOperationId('ai-review-rewrite'),
      }, true)
    },
    /**
     * 应用改写建议：服务端在事务内重新校验草稿仍是 draft 且正文版本未变，
     * 已变化返回 409 且 code='content_changed'，此时应重新读取正文再选段。
     */
    applyDraftRewrite(
      id: string,
      taskId: string,
      data: { baseRevision: string; operationId?: string },
    ): Promise<{ ok: boolean; id: string; result: string; contentRevision: string }> {
      const operationId = data.operationId || newOperationId('ai-rewrite-apply')
      return request(
        'POST',
        `/ai/writing/drafts/${encodeURIComponent(id)}/rewrite/${encodeURIComponent(taskId)}/apply`,
        { baseRevision: data.baseRevision, operationId },
        true,
      )
    },
    publishDraft(id: string, data: { novelId: string; title: string }): Promise<{ ok: boolean; chapter: { id: string; title: string; order: number } }> {
      return request('POST', `/ai/writing/drafts/${encodeURIComponent(id)}/publish`, data, true)
    },
    /** 整批发布续写草稿：按 batchIndex 顺序发布，标题自动使用「第 N 章」递增。 */
    publishBatch(
      batchId: string,
      data: { novelId: string },
    ): Promise<{ ok: boolean; published: Array<{ id: string; title: string; order: number; generationId: string }>; novelId: string }> {
      return request('POST', `/ai/writing/batches/${encodeURIComponent(batchId)}/publish`, data, true)
    },
    /** 撤销单条发布：10 秒窗口内删除刚创建的章节并把草稿改回 draft。 */
    unpublishDraft(id: string): Promise<{ ok: boolean }> {
      return request('POST', `/ai/writing/drafts/${encodeURIComponent(id)}/unpublish`, {}, true)
    },
    /** 撤销整批发布：10 秒窗口内删除本批章节并恢复全部草稿为 draft。 */
    unpublishBatch(batchId: string): Promise<{ ok: boolean; restored: number }> {
      return request('POST', `/ai/writing/batches/${encodeURIComponent(batchId)}/unpublish`, {}, true)
    },
  },
  usage(): Promise<{ today: AiUsageSummary; last30d: AiUsageSummary }> {
    return request('GET', '/ai/usage', null, true).then(decodeUsageResponse)
  },
  tasks(filters: { limit?: number; offset?: number; status?: string; kind?: string } = {}): Promise<{
    items: AiTaskInfo[]
    total: number
    limit: number
    offset: number
    counts: Partial<Record<'all' | 'queued' | 'running' | 'completed' | 'failed' | 'cancelled', number>>
  }> {
    const params = new URLSearchParams({ limit: String(filters.limit || 50), offset: String(filters.offset || 0) })
    if (filters.status) params.set('status', filters.status)
    if (filters.kind) params.set('kind', filters.kind)
    return request('GET', `/ai/tasks?${params}`, null, true)
  },
  /** 单任务查询：后台创作任务的进度轮询。 */
  task(id: string): Promise<{ task: AiTaskInfo }> {
    return request('GET', `/ai/tasks/${encodeURIComponent(id)}`, null, true).then(decodeTaskResponse)
  },
  cancelTask(id: string, operationId = newOperationId('ai-task-cancel')): Promise<{ ok: boolean }> {
    return request('POST', `/ai/tasks/${encodeURIComponent(id)}/cancel`, { operationId }, true, operationHeaders(operationId))
  },
  /** 删除已结束的任务记录（completed/failed/cancelled），运行中需先取消。 */
  deleteTask(id: string): Promise<{ ok: boolean }> {
    return request('DELETE', `/ai/tasks/${encodeURIComponent(id)}`, null, true)
  },
  /** 按原参数重试失败/取消的创作任务，返回新任务 id。 */
  retryTask(id: string, operationId = newOperationId('ai-task-retry')): Promise<{ ok: boolean; taskId: string; batchId: string; total: number }> {
    return request('POST', `/ai/tasks/${encodeURIComponent(id)}/retry`, { operationId }, true, operationHeaders(operationId))
  },
  /** 已生成内容列表（管理端）：默认已发布，可筛类型。 */
  generations(
    filters: {
      groupBatches?: boolean
      association?: 'missing'
      q?: string
      novelId?: string
      kind?: 'summary' | 'catchup' | 'continue' | 'write_outline' | 'write_chapter'
      scope?: 'all' | 'reader' | 'writing'
      status?: 'all' | 'published' | 'draft' | 'rejected'
      limit?: number
      offset?: number
    } = {},
  ): Promise<{
    items: Array<{
      plotDirection?: string
      association?: GenerationAssociation
      id: string
      novelId: string
      novelTitle: string
      chapterId: string
      chapterTitle: string
      kind: string
      model: string
      result: string
      status: string
      createdAt: number
      prompt: string
      batchId: string
      batchIndex: number
      batchCount: number
      /** 续写时从 AI 输出解析出的章节标题，用于发布自动填充 */
      draftTitle: string
      quality?: WritingQualityReport
      /** 正文 SHA-256 版本；选段改写与保存都要拿它做乐观并发校验 */
      contentRevision: string
    }>
    novelId?: string | null
    total: number
    limit: number
    offset: number
  }> {
    const params = new URLSearchParams()
    if (filters.groupBatches) params.set('groupBatches', 'true')
    if (filters.association) params.set('association', filters.association)
    if (filters.q) params.set('q', filters.q.trim().slice(0, 100))
    if (filters.novelId) params.set('novelId', filters.novelId)
    if (filters.kind) params.set('kind', filters.kind)
    if (filters.scope) params.set('scope', filters.scope)
    if (filters.status) params.set('status', filters.status)
    if (filters.limit) params.set('limit', String(filters.limit))
    if (filters.offset) params.set('offset', String(filters.offset))
    return request('GET', `/ai/generations?${params}`, null, true)
  },
  /** 单条生成详情：改写/保存后用它取权威的 result 与 contentRevision。 */
  previewGenerationAssociation(input: GenerationAssociationRequest): Promise<GenerationAssociationPreview> {
    return request('POST', '/ai/generations/association/preview', input, true)
  },
  confirmGenerationAssociation(input: GenerationAssociationRequest & { revision: string }, operationId: string): Promise<{ ok: boolean; count: number; novelId: string }> {
    return request('POST', '/ai/generations/association/confirm', { ...input, operationId }, true, operationHeaders(operationId))
  },
  generation(id: string): Promise<{
    item: {
      association?: GenerationAssociation
      id: string
      novelId: string
      novelTitle: string
      chapterId: string
      chapterTitle: string
      kind: string
      model: string
      result: string
      status: string
      createdAt: number
      prompt: string
      batchId: string
      batchIndex: number
      batchCount: number
      draftTitle: string
      quality?: WritingQualityReport
      contentRevision: string
    }
  }> {
    return request('GET', `/ai/generations/${encodeURIComponent(id)}`, null, true)
  },
  /** 删除单条已生成内容（管理端）：读者再访问时会重新生成并计配额。 */
  deleteGeneration(id: string): Promise<{ ok: boolean }> {
    return request('DELETE', `/ai/generations/${encodeURIComponent(id)}`, null, true)
  },
  deleteGenerations(ids: string[], operationId = newOperationId('ai-generations-delete')): Promise<{ ok: boolean; deleted: number }> {
    return request('POST', '/ai/generations/batch-delete', { ids, operationId }, true, operationHeaders(operationId))
  },
  /** 撤销软删除：仅 10 秒窗口内的记录可恢复。 */
  restoreGenerations(ids: string[]): Promise<{ ok: boolean; restored: number }> {
    return request('POST', '/ai/generations/restore', { ids }, true)
  },
  audit: {
    users(
      limit = 50,
      offset = 0,
    ): Promise<{
      users: Array<{
        id: string
        username: string
        displayName: string
        callCount: number
        totalPromptTokens: number
        totalCompletionTokens: number
        totalCostMillicents: number
        lastCallAt: number
      }>
      total: number
      limit: number
      offset: number
    }> {
      return request('GET', `/ai/audit/users?limit=${limit}&offset=${offset}`, null, true)
    },
    calls(filters: { userId?: string; type?: string; from?: number; to?: number; limit?: number; offset?: number } = {}): Promise<{
      calls: Array<{
        id: string
        type: string
        model: string
        promptTokens: number
        completionTokens: number
        imageCount: number
        costMillicents: number
        costReported?: boolean
        upstreamRequestId?: string
        costSource?: string
        costCurrency?: string
        cacheReadTokens?: number | null
        cacheWriteTokens?: number | null
        reasoningTokens?: number | null
        createdAt: number
        userId: string
        username: string
        displayName: string
        avatarUrl?: string
        novelId: string
        novelTitle: string
        chapterId: string
        chapterTitle: string
        ipAddress: string
        userAgent: string
      }>
      total: number
      limit: number
      offset: number
    }> {
      const params = new URLSearchParams()
      if (filters.userId) params.set('userId', filters.userId)
      if (filters.type) params.set('type', filters.type)
      if (filters.from) params.set('from', String(filters.from))
      if (filters.to) params.set('to', String(filters.to))
      if (filters.limit) params.set('limit', String(filters.limit))
      if (filters.offset) params.set('offset', String(filters.offset))
      return request('GET', `/ai/audit/calls?${params}`, null, true)
    },
    trend(days = 30): Promise<{
      trend: Array<{
        date: string
        calls: number
        promptTokens: number
        completionTokens: number
        costMillicents: number
        costReportedCalls?: number
        cacheReadTokens?: number
        cacheWriteTokens?: number
        reasoningTokens?: number
        cacheReadReportedCalls?: number
        cacheWriteReportedCalls?: number
      }>
      days: number
    }> {
      return request('GET', `/ai/audit/trend?days=${days}`, null, true)
    },
  },
}

export interface AdminDirectoryUser {
  email?: string | null
  emailVerified?: boolean
  id: string
  username: string
  displayName: string
  role: string
  status: string
  createdAt: number
  updatedAt: number
  lastLoginAt: number
  bio: string
  avatarUrl: string
  thoughtCount?: number
}

export const readingStatsApi = {
  get(start: number, end: number, contentMode: string): Promise<ReadingStats> {
    return request('GET', `/reading-stats?start=${start}&end=${end}&contentMode=${contentMode}`, null, true)
  },
  events(userId: string, events: ReadingEvent[], contentMode: string): Promise<import('@shared/reading-stats').ReadingEventsResponse> {
    return request('POST', `/reading-stats/events?contentMode=${contentMode}`, { userId, events }, true)
  },
}
