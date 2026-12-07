import { createHash } from 'node:crypto'
import type { Db } from '../db/pool'
import { fetchImage } from './covers'
import { discoverList } from './scraper/enrich'
import { detectMeta, type DetectMetaResult } from './scraper/meta'
import { makeDeps } from './scraper/runtime'
import { getPresetForUrl } from './scraper/store'
import { adapterById, adapterForUrl, sourceFetcher } from './scraper/sources'

// Keep the existing default order and hourly refresh for the featured boards.
const featuredRankings = {
  po18: ['po18-dayvisit', 'po18-weekvisit', 'po18-monthvisit'],
  fanqie: ['fanqie-0-2-267', 'fanqie-1-2-261', 'fanqie-0-2-249', 'fanqie-1-2-1140'],
  po18tw: ['popo-sex-weekly', 'popo-sex-monthly', 'popo-pearl-weekly'],
}

export const discoverySourceIDs = Object.keys(featuredRankings)
const featuredRefreshInterval = 60 * 60_000
const additionalRefreshInterval = 6 * featuredRefreshInterval
const additionalRefreshBatchSize = 12
// A failed board should give other boards a turn in the next batch.
const additionalRefreshAttempts = new Map<string, number>()

interface SnapshotEntry {
  rank: number
  url: string
  title: string
  author: string
  description: string
  coverUrl?: string
}

interface SnapshotRow {
  source_id: string
  ranking_id: string
  refreshed_at: number
  entries: SnapshotEntry[] | null
}

function configuredRankings() {
  return Object.entries(featuredRankings).flatMap(([sourceId, ids]) => {
    const source = adapterById(sourceId)
    const presets = source?.rankings
    if (!source || !presets) return []
    const featured = ids.flatMap(id => presets.filter(preset => preset.id === id))
    const additional = sourceId === 'fanqie' ? presets.filter(preset => !ids.includes(preset.id)) : []
    return [...featured, ...additional].map(preset => ({
      id: `${sourceId}:${preset.id}`, sourceId, sourceName: source.name, label: preset.label,
      preset, featured: ids.includes(preset.id),
    }))
  })
}

async function readSnapshots(db: Db, entryRankingIds: string[] = []) {
  const { rows } = await db.query<SnapshotRow>(`SELECT source_id, ranking_id, refreshed_at,
    CASE WHEN (source_id || ':' || ranking_id) = ANY($1::text[]) THEN entries END AS entries
    FROM source_ranking_snapshots`, [entryRankingIds])
  return new Map(rows.map(row => [`${row.source_id}:${row.ranking_id}`, row]))
}

export async function refreshSourceRankings(db: Db) {
  const rankings = configuredRankings()
  if (!rankings.length) return
  const snapshots = await readSnapshots(db)
  const deps = makeDeps(db)
  const now = Date.now()
  const lastAdditionalRefresh = (id: string) => Math.max(snapshots.get(id)?.refreshed_at ?? 0, additionalRefreshAttempts.get(id) ?? 0)
  const additional = rankings.filter(ranking => !ranking.featured && now - lastAdditionalRefresh(ranking.id) >= additionalRefreshInterval)
    .sort((a, b) => lastAdditionalRefresh(a.id) - lastAdditionalRefresh(b.id))
    .slice(0, additionalRefreshBatchSize)
  for (const ranking of [...rankings.filter(ranking => ranking.featured), ...additional]) {
    const startedAt = Date.now()
    if (ranking.featured && startedAt - (snapshots.get(ranking.id)?.refreshed_at ?? 0) < featuredRefreshInterval) continue
    if (!ranking.featured) additionalRefreshAttempts.set(ranking.id, startedAt)
    try {
      const result = await discoverList(ranking.preset.listUrl, {
        db,
        fetchHtml: sourceFetcher(db, deps.fetchHtml),
        getPreset: url => getPresetForUrl(url, deps.store),
        includeRankingDetails: false,
      }, ranking.preset)
      const seen = new Set<string>()
      const entries = result.novels.slice(0, 100).flatMap((book, index): SnapshotEntry[] => {
        if (!book.title.trim() || !sourceUrlVariants(book.url).length || seen.has(book.url)) return []
        seen.add(book.url)
        return [{
          rank: index + 1, url: book.url, title: book.title, author: book.author,
          description: book.description.slice(0, 2000),
          coverUrl: rankingCoverUrl(book.coverUrl, book.url) ?? '',
        }]
      })
      // An upstream login page or changed markup can look like an empty ranking.
      if (!entries.length) continue
      await db.query(`INSERT INTO source_ranking_snapshots(source_id, ranking_id, entries, refreshed_at)
        VALUES ($1, $2, $3::jsonb, $4)
        ON CONFLICT (source_id, ranking_id) DO UPDATE SET entries=EXCLUDED.entries, refreshed_at=EXCLUDED.refreshed_at
        WHERE source_ranking_snapshots.refreshed_at < EXCLUDED.refreshed_at`,
      [ranking.sourceId, ranking.preset.id, JSON.stringify(entries), startedAt])
    } catch (error) {
      console.warn('[source-rankings] refresh failed', ranking.id, error instanceof Error ? error.name : 'unknown')
    }
  }
}

interface LinkedNovel {
  source_url: string
  id: string
  title: string
  author: string
  updated_at: number
  readable: boolean
}

interface RankingEntry {
  rank: number
  title: string
  author: string
  novelId?: string
  updatedAt?: number
  sourceUrl?: string
  description?: string
  rankingId?: string
  bookKey?: string
  coverUrl?: string
}

function rankingBookKey(url: string) {
  return createHash('sha256').update(url).digest('hex')
}

function rankingCoverUrl(value: string | undefined, bookUrl: string) {
  if (!value?.trim()) return undefined
  const url = URL.parse(value, bookUrl)
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) return undefined
  return url.href
}

function sourceUrlVariants(value: string) {
  const url = URL.parse(value)
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) return []
  const aliases = adapterForUrl(value)?.rankingBookAliases?.(url) ?? []
  return [url, ...aliases.map(alias => new URL(alias))].flatMap(candidate => {
    const path = candidate.pathname.replace(/\/$/, '')
    return ['https:', 'http:'].flatMap(protocol => [path, `${path}/`].map(pathname =>
      `${protocol}//${candidate.host}${pathname}${candidate.search}`))
  })
}

export interface SourceBookAccess {
  visibilitySql: string
  canViewRestricted: boolean
  includeUncollected: boolean
}

interface RankingReadOptions extends SourceBookAccess {
  rankingId: string | undefined
  entryKey?: string
  preview?: boolean
}

export async function matchSourceBooks(db: Db, bookURLs: string[], access: SourceBookAccess) {
  const variants = new Map([...new Set(bookURLs)].map(url => [url, sourceUrlVariants(url)]))
  const urls = [...new Set([...variants.values()].flat())]
  const linked = new Map<string, LinkedNovel[]>()
  if (urls.length) {
    // Keep inaccessible matches in SQL results so they cannot fall through as uncollected entries.
    const { rows } = await db.query<LinkedNovel>(`WITH matching_urls AS (
      SELECT source_url, id AS novel_id FROM novels WHERE source_url=ANY($1::text[])
      UNION SELECT source_url, novel_id FROM novel_source_bindings WHERE source_url=ANY($1::text[])
      UNION SELECT source_url, novel_id FROM scrape_configs WHERE source_url=ANY($1::text[])
    )
    SELECT m.source_url, n.id, n.title, n.author, n.updated_at,
      (${access.visibilitySql} AND ($2::boolean OR COALESCE(n.content_rating, 'unknown') <> 'restricted')) AS readable
    FROM matching_urls m JOIN novels n ON n.id=m.novel_id`, [urls, access.canViewRestricted])
    for (const row of rows) {
      const matches = linked.get(row.source_url) ?? []
      matches.push(row)
      linked.set(row.source_url, matches)
    }
  }
  return new Map([...variants].map(([url, aliases]) => [url,
    [...new Map(aliases.flatMap(alias => linked.get(alias) ?? []).map(novel => [novel.id, novel])).values()],
  ]))
}

async function visibleRankingEntries(db: Db, snapshots: Map<string, SnapshotRow>, rankingIds: string[], options: RankingReadOptions) {
  const entriesByRanking = rankingIds.map(id => ({
    id, entries: (snapshots.get(id)?.entries ?? []).filter(entry => !options.entryKey || rankingBookKey(entry.url) === options.entryKey),
  }))
  const linked = await matchSourceBooks(db, entriesByRanking.flatMap(ranking => ranking.entries.map(entry => entry.url)), options)
  return entriesByRanking.map(({ id, entries }) => ({
    id,
    entries: entries.flatMap((entry): RankingEntry[] => {
      const matches = linked.get(entry.url) ?? []
      const [novel] = matches
      if (matches.length === 1 && novel) {
        if (!novel.readable) return []
        return [{ rank: entry.rank, title: novel.title, author: novel.author, novelId: novel.id, updatedAt: novel.updated_at }]
      }
      if (matches.length || !options.includeUncollected) return []
      return [{
        rank: entry.rank, title: entry.title, author: entry.author, sourceUrl: entry.url, description: entry.description,
        rankingId: id, bookKey: rankingBookKey(entry.url),
        ...(options.entryKey && { coverUrl: entry.coverUrl }),
      }]
    }),
  }))
}

export async function readSourceRankings(db: Db, options: RankingReadOptions) {
  const rankings = configuredRankings().filter(ranking => !options.entryKey || ranking.id === options.rankingId)
  if (!rankings.length) return { rankings: [], selectedId: null, entries: [] }
  const useDefault = options.rankingId === undefined
  const featured = rankings.filter(ranking => ranking.featured)
  const defaults = featured.length ? featured : rankings.slice(0, 1)
  const candidates = useDefault ? defaults : rankings.filter(ranking => ranking.id === options.rankingId)
  const candidateIds = candidates.map(ranking => ranking.id)
  const snapshots = await readSnapshots(db, candidateIds)
  const available = await visibleRankingEntries(db, snapshots, candidateIds, options)
  const selected = useDefault ? available.find(ranking => ranking.entries.length) ?? available[0] : available[0]
  return {
    rankings: rankings.map(({ id, sourceId, sourceName, label }) => ({
      id, sourceId, sourceName, label, refreshedAt: snapshots.get(id)?.refreshed_at ?? null,
    })),
    selectedId: selected?.id ?? null,
    entries: useDefault || options.preview ? selected?.entries.slice(0, 3) ?? [] : selected?.entries ?? [],
  }
}

export async function findUncollectedRankingEntry(db: Db, options: RankingReadOptions) {
  if (!options.includeUncollected || !options.rankingId || !options.entryKey || !/^[a-f0-9]{64}$/.test(options.entryKey)) return
  const { entries } = await readSourceRankings(db, options)
  const entry = entries[0]
  if (!entry?.sourceUrl) return
  return { ...entry, sourceUrl: entry.sourceUrl }
}

type SourceBook = { sourceUrl: string; description?: string; coverUrl?: string }

const bookMetaCache = new Map<string, { expiresAt: number; result: Promise<DetectMetaResult> }>()

function readRankingBookMeta(db: Db, book: SourceBook, directory: 'preview' | 'skip') {
  const key = `${directory}:${book.sourceUrl}`
  const cached = bookMetaCache.get(key)
  if (cached && cached.expiresAt > Date.now()) return cached.result
  const deps = makeDeps(db)
  const result = detectMeta(book.sourceUrl, { store: deps.store, fetchHtml: sourceFetcher(db, deps.fetchHtml) }, directory)
  const record = { expiresAt: Date.now() + 5 * 60_000, result }
  bookMetaCache.set(key, record)
  if (bookMetaCache.size > 128) bookMetaCache.delete(bookMetaCache.keys().next().value!)
  void result.then(value => {
    if (directory === 'preview' && !value.directoryPreview && bookMetaCache.get(key) === record) bookMetaCache.delete(key)
  }, () => { if (bookMetaCache.get(key) === record) bookMetaCache.delete(key) })
  return result
}

export async function readRankingBookDetail(db: Db, book: SourceBook) {
  const meta = await readRankingBookMeta(db, book, 'preview')
  return {
    description: meta.novel.description.trim() || book.description || '',
    directory: meta.directoryPreview ? { count: meta.directoryChapterCount, chapters: meta.directoryPreview } : null,
  }
}

export async function readRankingBookCover(db: Db, book: SourceBook) {
  const coverUrl = rankingCoverUrl(book.coverUrl, book.sourceUrl)
  const listed = coverUrl ? await fetchImage(coverUrl) : null
  if (listed && isRankingCoverImage(listed.contentType)) return listed
  const meta = await readRankingBookMeta(db, book, 'skip')
  const detailCover = rankingCoverUrl(meta.novel.coverUrl, book.sourceUrl)
  if (!detailCover || detailCover === coverUrl) return null
  const image = await fetchImage(detailCover)
  return image && isRankingCoverImage(image.contentType) ? image : null
}

function isRankingCoverImage(type: string) {
  return /^image\/(?:jpeg|png|webp|gif|avif)(?:\s*;|$)/i.test(type)
}
