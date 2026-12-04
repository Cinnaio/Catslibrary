import type { SourceRelayCheckResponse, SourceRelayStatus } from '@shared/source-relay-status'
import type { SourceThoughtProvider } from '../source-thoughts'
import type { Db, DbClient } from '../../db/pool'
import type { SourceChapterCandidate } from '../novel-update-summary'
import type { DiscoverDeps, DiscoverResult, TitleSearchResult } from './enrich'
import type { FetchHtmlOptions, FetchResult } from './fetch'
import { installedAdapters } from './installed-sources'
import { parseLegacySourceHosts } from './legacy-source-hosts'
import type { SitePreset } from './presets'
import type { ScrapeLink } from './store'

export { SourceSessionError } from './source-errors'

export type HtmlFetcher = (url: string, opts?: FetchHtmlOptions) => Promise<FetchResult>

export interface SourceRanking {
  id: string
  label: string
  listUrl: string
  rankingKind?: string
  rankingType?: string
}

interface AccountInput {
  username?: string
  password?: string
  sessionCookie?: string
  clearSession?: boolean
}

interface AccountActions {
  status(db: Db): Promise<unknown>
  save(db: Db, input: AccountInput): Promise<unknown>
  captcha(): Promise<unknown>
  login(db: Db, input: { challengeId: string; captcha?: string }): Promise<unknown>
  test(db: Db, sourceUrl?: string): Promise<unknown>
  clear(db: Db): Promise<void>
}

export type ScrapeResponseStage = 'book' | 'directory' | 'chapter'

interface ChapterReader {
  matchesSelectors(selectors: Record<string, string> | undefined): boolean
  listUrl(url: string): string
  assertResponse(url: string | undefined, html: string, stage: ScrapeResponseStage): void
  /** links 仅包含可抓取正文，candidates 保留完整目录与章节访问状态。 */
  readDirectory(html: string, url: string): { links: ScrapeLink[]; protectedChapterCount: number; candidates: SourceChapterCandidate[] }
  chapterRequest(link: ScrapeLink, encoding: string, timeoutMs: number): { url: string; options: FetchHtmlOptions }
  parseChapter(html: string, fallbackTitle: string): { title: string; content: string }
}

export interface ScrapeAdapter {
  id: string
  name: string
  hosts: readonly string[]
  presets: Record<string, SitePreset>
  rankings?: readonly SourceRanking[]
  rankingBookAliases?(url: URL): readonly string[]
  discover?(url: string, deps: DiscoverDeps, ranking?: SourceRanking): Promise<DiscoverResult>
  search?(query: string, type: string, page: number, deps: DiscoverDeps): Promise<DiscoverResult>
  searchTitles?(title: string, author: string, deps: DiscoverDeps): Promise<TitleSearchResult>
  titles?(url: string, fetchHtml: HtmlFetcher): Promise<{ titles: Array<{ order: number; title: string; url: string }> }>
  paragraphComments?: SourceThoughtProvider
  chapters?: ChapterReader
  account?: AccountActions
  relayStatus?: {
    read(): SourceRelayStatus
    check(): Promise<SourceRelayCheckResponse>
    start(): () => void
  }
  fetch?(db: Db, fetchHtml: HtmlFetcher): HtmlFetcher
  followup?: {
    blockedSql(alias: string): string
    isBlocked(db: DbClient): Promise<boolean>
    message(previous?: string): string
  }
  /** 可选：进程内后台维护（会话保活、自动重登等）。API 进程启动时调用一次。 */
  background?: { start(db: Db): void }
  legacyActions?: { search?: string; account?: string; titles?: string }
}

const legacyChapterList = '@po18tw:chapter-list'
export const SOURCE_UNAVAILABLE = '书源未安装'

let adapters = installedAdapters
let legacyHosts: { raw: string | undefined; entries: ReturnType<typeof parseLegacySourceHosts> } | undefined

function legacySourceHosts() {
  const raw = process.env.CATSLIBRARY_LEGACY_SOURCE_HOSTS
  if (!legacyHosts || legacyHosts.raw !== raw) legacyHosts = { raw, entries: parseLegacySourceHosts(raw) }
  return legacyHosts.entries
}

/**
 * 运行时注入书源适配器。私有构建在打包期替换 installed-sources，开发态由
 * private-sources/dev.ts 在启动前调用，避免公开仓库引用私有目录。
 */
export function registerScrapeAdapters(value: readonly ScrapeAdapter[]): void {
  adapters = value
}

/** Private test suites can supply the same adapters used by the private build. */
export function setScrapeAdaptersForTest(value: readonly ScrapeAdapter[]): void {
  if (process.env.NODE_ENV !== 'test') throw new Error('测试书源只能在测试进程注册')
  adapters = value
}

function matchesHost(hostname: string, domain: string): boolean {
  return hostname === domain || hostname.endsWith(`.${domain}`)
}

function sourceHost(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/\.$/, '')
  } catch {
    return ''
  }
}

export function scrapeAdapters(): readonly ScrapeAdapter[] {
  return adapters
}

export function adapterById(id: string): ScrapeAdapter | undefined {
  return adapters.find((adapter) => adapter.id === id)
}

export function adapterForUrl(url: string): ScrapeAdapter | undefined {
  const host = sourceHost(url)
  return adapters.find((adapter) => adapter.hosts.some((domain) => matchesHost(host, domain)))
}

export function assertSourceAvailable(url: string, selectors?: Record<string, string>): void {
  if (isSourceUnavailable(url, selectors?.chapterList)) throw new Error(SOURCE_UNAVAILABLE)
}

export function isSourceUnavailable(url: string, chapterList?: string): boolean {
  const host = sourceHost(url)
  const requiresAdapter = legacySourceHosts().some(([, domain]) => matchesHost(host, domain))
  const adapter = adapterForUrl(url)
  return (requiresAdapter && !adapter) || (chapterList === legacyChapterList && !adapter?.chapters)
}

export function sourceFetcher(db: Db, baseFetch: HtmlFetcher): HtmlFetcher {
  return async (url, options) => {
    assertSourceAvailable(url)
    return (adapterForUrl(url)?.fetch?.(db, baseFetch) ?? baseFetch)(url, options)
  }
}

export function followupBlockSql(alias: string): string {
  const missing = legacySourceHosts().filter(([id]) => !adapterById(id)).map(([, domain]) => domain.replace(/\./g, '\\.'))
  const missingUrl = missing.length ? `c.source_url ~* '^https?://([a-z0-9-]+\\.)*(${missing.join('|')})\\.?(:[0-9]+)?([/?#]|$)'` : 'FALSE'
  const missingSelector = !adapterById('po18tw') ? `c.selectors LIKE '%"${legacyChapterList}"%'` : 'FALSE'
  const checks = [
    `WHEN EXISTS (SELECT 1 FROM scrape_configs c WHERE c.novel_id=${alias}.novel_id AND (${missingUrl} OR ${missingSelector})) THEN 'source_unavailable'`,
    ...adapters.flatMap(({ id, followup }) => followup ? [`WHEN ${followup.blockedSql(alias)} THEN '${id.replace(/'/g, "''")}'`] : []),
  ]
  return `(CASE ${checks.join(' ')} ELSE '' END)`
}

export function followupBlockMessage(reason: string, previous?: string): string {
  return reason === 'source_unavailable' ? SOURCE_UNAVAILABLE : adapterById(reason)?.followup?.message(previous) ?? previous ?? ''
}
