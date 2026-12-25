import { webOrigin } from '../chapter-origin'
import { queueSourceThoughtChapter, sourceChapter } from '../source-thought-storage'
import type { SourceChapterCandidate } from '../novel-update-summary'
/**
 * ScrapeStore —— 爬虫数据访问层。
 * 把 engine/jobs 里散落的 DB 操作收敛到单一接口，解耦模块直写 SQL；
 * 生产用 PgScrapeStore，测试可注入 mock。
 */
import type { Db } from '../../db/pool'
import { all, first, withTx } from '../../db/query'
import { newId } from '../auth'
import { presetForUrl } from './presets'
import { assertSourceAvailable } from './sources'
import { applyFollowupDefaults } from '../novel-followup-defaults'
import { legadoHost, sourceToPreset } from './legado'

export interface ScrapeLink {
  href: string
  text: string
  /** Explicit identity supplied by the source, independent of URL and title. */
  remoteId?: string
  /** 源站章节序号；没有源站序号时由抓取流程按数组顺序补齐。 */
  order?: number
}

interface ExistingChapterKeys {
  urls: Set<string>
  titles: Set<string>
  titlePositions?: Set<string>
}

export interface JobData {
  id: string
  novelId?: string
  sourceUrl?: string
  selectors?: Record<string, string>
  encoding?: string
  updateMode?: boolean
  retrySourceJobId?: string
  retryLinks?: Array<{ href?: string; chapterUrl?: string; text?: string; chapterTitle?: string; order?: number; retryCount?: number }>
  status: string
  step?: string
  current?: number
  total?: number
  chapterCount?: number
  publicChapterCount?: number
  protectedChapterCount?: number
  skippedCount?: number
  progress?: number
  error?: string | null
  debug?: string
  _debug?: string
  startedAt?: number
  updatedAt?: number
  localMode?: boolean
  newCount?: number
}

export interface JobSummary {
  successCount: number
  failedCount: number
  skippedCount: number
  publicChapterCount: number
  protectedChapterCount: number
  runningCount: number
  pendingCount: number
  total: number
  speed: number
  etaSeconds: number
}

export interface ScrapeConfig {
  novelId: string
  sourceUrl: string
  selectors: Record<string, string>
  encoding: string
  updatedAt: number
}

export interface ScrapeJobItem {
  id: string
  jobId: string
  novelId: string
  chapterUrl: string
  chapterTitle: string
  order: number
  status: string
  wordCount: number
  retryCount: number
  error: string
  startedAt: number
  updatedAt: number
  finishedAt: number
}

export interface ScrapeJobLog {
  id: string
  jobId: string
  level: string
  message: string
  detail: string
  createdAt: number
}

export interface ScrapeStore {
  // job 生命周期
  /** existingOnly 用于运行中的阶段更新，不复活已删除任务；终态不接受旧快照覆盖。 */
  saveJob(job: JobData, existingOnly?: boolean): Promise<boolean>
  loadJob(jobId: string): Promise<JobData | null>
  appendJobLog(jobId: string, level: string, message: string, detail?: string): Promise<void>
  replaceJobItems(jobId: string, links: ScrapeLink[], preserveSaved?: boolean): Promise<void>
  getSavedJobUrls?(jobId: string): Promise<Set<string>>
  updateJobItem(jobId: string, chapterUrl: string, patch: Record<string, unknown>): Promise<void>
  getJobItems(jobId: string, opts?: { status?: string; limit?: number }): Promise<ScrapeJobItem[]>
  getJobLogs(jobId: string, opts?: { limit?: number }): Promise<ScrapeJobLog[]>
  getJobSummary(jobId: string): Promise<JobSummary>
  listActiveJobs(): Promise<JobData[]>
  listCompletedJobIds(): Promise<string[]>
  clearCompletedJobs(jobIds?: string[]): Promise<number>
  cancelJob(jobId: string): Promise<void>
  /** 抓取中的进度更新（条件写入，不覆盖 cancelled）。返回 false 表示任务已被取消或不存在。 */
  updateJobProgress(jobId: string, patch: { step: string; current: number; chapterCount: number; progress: number }): Promise<boolean>
  registerLocalJob(jobId: string, novelId: string): Promise<void>
  updateLocalJobStatus(jobId: string, patch: Record<string, unknown>): Promise<boolean>
  // 配置
  upsertScrapeConfig(cfg: { novelId: string; sourceUrl: string; selectors: Record<string, string>; encoding?: string }): Promise<void>
  getScrapeConfig(novelId: string): Promise<ScrapeConfig | null>
  listScrapeConfigs(): Promise<Array<{ novelId: string; novelTitle: string; sourceUrl: string; selectors: Record<string, string>; encoding: string; updatedAt: number }>>
  importScrapeConfigs(configs: Array<{ novelId: string; sourceUrl: string; selectors?: Record<string, string>; encoding?: string }>): Promise<number>
  // 书源
  findSourceByHost(host: string): Promise<Record<string, unknown> | null>
  // 章节/小说
  getExistingChapterKeys(novelId: string): Promise<ExistingChapterKeys>
  listFollowupBackupChapters?(novelId: string, scope: string): Promise<Array<{ id: string; number: number; verifiedUrl: string | null }>>
  readFollowupBackupContent?(novelId: string, chapterId: string): Promise<string | undefined>
  recordFollowupBackupMatch?(novelId: string, scope: string, key: string, url: string, chapterId: string, expectedContent: string): Promise<boolean>
  reconcileChapterIdentities?(novelId: string, scope: string, entries: Array<{ href: string; remoteId: string }>): Promise<Set<string>>
  hasFileImport?(novelId: string): Promise<boolean>
  getMaxChapterOrder(novelId: string): Promise<number>
  batchInsertChapters(novelId: string, chapters: ScrapeChapter[], jobId?: string): Promise<ScrapeBatchResult>
  getNovelSourceUrl(novelId: string): Promise<string>
  saveCheckResult(novelId: string, remoteCount: number, snapshot?: SourceChapterCandidate[]): Promise<{ localCount: number; newCount: number } | null>
}

export interface ScrapeChapter {
  id: string
  title: string
  content: string
  order: number
  wordCount: number
  sourceUrl: string
  createdAt: number
  sourceIdentity?: { scope: string; key: string }
}

export const chapterTitlePosition = (title: string, order: number) => JSON.stringify([title.trim(), order])

export interface ScrapeBatchResult {
  insertedUrls: string[]
  existingUrls: string[]
  stopped: boolean
}

// ---------- 行映射 ----------

function jobToRow(job: JobData): Record<string, unknown> {
  return {
    id: job.id,
    novel_id: job.novelId || null,
    status: job.status,
    step: job.step || '',
    current: job.current || 0,
    total: job.total || 0,
    chapter_count: job.chapterCount || 0,
    public_chapter_count: job.publicChapterCount || 0,
    protected_chapter_count: job.protectedChapterCount || 0,
    progress: job.progress || 0,
    error: job.error || null,
    debug: job._debug || job.debug || '',
    started_at: job.startedAt,
    updated_at: job.updatedAt || Date.now(),
    local_mode: job.localMode ? 1 : 0,
    update_mode: job.updateMode ? 1 : 0,
    retry_source_job_id: job.retrySourceJobId || '',
    retry_links: JSON.stringify(Array.isArray(job.retryLinks) ? job.retryLinks : []),
  }
}

function rowToJob(row: Record<string, unknown>): JobData {
  return {
    id: String(row.id),
    novelId: row.novel_id ? String(row.novel_id) : undefined,
    status: String(row.status),
    step: String(row.step || ''),
    current: Number(row.current) || 0,
    total: Number(row.total) || 0,
    chapterCount: Number(row.chapter_count) || 0,
    publicChapterCount: Number(row.public_chapter_count) || 0,
    protectedChapterCount: Number(row.protected_chapter_count) || 0,
    progress: Number(row.progress) || 0,
    error: row.error ? String(row.error) : null,
    debug: String(row.debug || ''),
    startedAt: Number(row.started_at),
    updatedAt: Number(row.updated_at),
    localMode: row.local_mode === 1,
    updateMode: row.update_mode === 1,
    retrySourceJobId: String(row.retry_source_job_id || ''),
    retryLinks: safeJsonParse(String(row.retry_links || '[]'), []),
  }
}

function rowToScrapeJobItem(row: Record<string, unknown>): ScrapeJobItem {
  return {
    id: String(row.id),
    jobId: String(row.job_id),
    novelId: String(row.novel_id || ''),
    chapterUrl: String(row.chapter_url || ''),
    chapterTitle: String(row.chapter_title || ''),
    order: Number(row.sort_order) || 0,
    status: String(row.status || 'pending'),
    wordCount: Number(row.word_count) || 0,
    retryCount: Number(row.retry_count) || 0,
    error: String(row.error || ''),
    startedAt: Number(row.started_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
    finishedAt: Number(row.finished_at) || 0,
  }
}

function rowToScrapeJobLog(row: Record<string, unknown>): ScrapeJobLog {
  return {
    id: String(row.id),
    jobId: String(row.job_id),
    level: String(row.level || 'info'),
    message: String(row.message || ''),
    detail: String(row.detail || ''),
    createdAt: Number(row.created_at) || 0,
  }
}

function safeJsonParse<T>(str: string, fallback: T): T {
  try {
    return JSON.parse(str) as T
  } catch {
    return fallback
  }
}

function summarizeItems(counts: Record<string, number>, startedAt?: number, publicChapterCount = 0, protectedChapterCount = 0): JobSummary {
  const summary: JobSummary = {
    successCount: 0,
    failedCount: 0,
    skippedCount: 0,
    publicChapterCount,
    protectedChapterCount,
    runningCount: 0,
    pendingCount: 0,
    total: 0,
    speed: 0,
    etaSeconds: 0,
  }
  summary.successCount = counts.saved || 0
  summary.failedCount = counts.failed || 0
  summary.skippedCount = counts.skipped || 0
  summary.runningCount = counts.running || 0
  summary.pendingCount = counts.pending || 0
  summary.total = summary.successCount + summary.failedCount + summary.skippedCount + summary.runningCount + summary.pendingCount
  if (startedAt) {
    const done = summary.successCount + summary.failedCount + summary.skippedCount
    const elapsedMin = Math.max((Date.now() - startedAt) / 60000, 0.016)
    summary.speed = done > 0 ? Math.round((done / elapsedMin) * 10) / 10 : 0
    const remain = Math.max(0, summary.total - done)
    summary.etaSeconds = summary.speed > 0 ? Math.round((remain / summary.speed) * 60) : 0
  }
  return summary
}

export const JOB_MAX_AGE = 7 * 86400000

export class PgScrapeStore implements ScrapeStore {
  constructor(private db: Db) {}

  async saveJob(job: JobData, existingOnly = false): Promise<boolean> {
    const row = jobToRow(job)
    if (existingOnly) {
      const fields = Object.keys(row).filter(key => key !== 'id')
      const result = await this.db.query(
        `UPDATE scrape_jobs SET ${fields.map((key, i) => key === 'chapter_count' ? `${key}=GREATEST(${key},$${i + 1})` : `${key}=$${i + 1}`).join(', ')}
         WHERE id=$${fields.length + 1} AND status NOT IN ('cancelled','completed','partial','failed')`,
        [...fields.map(key => row[key]), job.id],
      )
      return (result.rowCount ?? 0) > 0
    }
    const result = await this.db.query(
      `INSERT INTO scrape_jobs (id, novel_id, status, step, current, total, chapter_count, public_chapter_count, protected_chapter_count, progress, error, debug, started_at, updated_at, local_mode, update_mode, retry_source_job_id, retry_links)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
       ON CONFLICT (id) DO UPDATE SET
         novel_id = EXCLUDED.novel_id, status = EXCLUDED.status, step = EXCLUDED.step,
         current = EXCLUDED.current, total = EXCLUDED.total, chapter_count = GREATEST(scrape_jobs.chapter_count, EXCLUDED.chapter_count),
         public_chapter_count = EXCLUDED.public_chapter_count, protected_chapter_count = EXCLUDED.protected_chapter_count,
         progress = EXCLUDED.progress, error = EXCLUDED.error, debug = EXCLUDED.debug,
         started_at = EXCLUDED.started_at, updated_at = EXCLUDED.updated_at,
         local_mode = EXCLUDED.local_mode, update_mode = EXCLUDED.update_mode,
         retry_source_job_id = EXCLUDED.retry_source_job_id, retry_links = EXCLUDED.retry_links
       WHERE scrape_jobs.status NOT IN ('cancelled','completed','partial','failed')`,
      [
        row.id,
        row.novel_id,
        row.status,
        row.step,
        row.current,
        row.total,
        row.chapter_count,
        row.public_chapter_count,
        row.protected_chapter_count,
        row.progress,
        row.error,
        row.debug,
        row.started_at,
        row.updated_at,
        row.local_mode,
        row.update_mode,
        row.retry_source_job_id,
        row.retry_links,
      ],
    )
    return (result.rowCount ?? 0) > 0
  }

  async loadJob(jobId: string): Promise<JobData | null> {
    const row = await first<Record<string, unknown>>(this.db, 'SELECT * FROM scrape_jobs WHERE id = $1', [jobId])
    return row ? rowToJob(row) : null
  }

  async appendJobLog(jobId: string, level: string, message: string, detail = ''): Promise<void> {
    if (!jobId || !message) return
    const now = Date.now()
    const normalizedLevel = ['info', 'success', 'warn', 'error'].includes(level) ? level : 'info'
    const safeMessage = String(message || '').slice(0, 800)
    const safeDetail = typeof detail === 'string' ? detail.slice(0, 4000) : JSON.stringify(detail || {}).slice(0, 4000)
    try {
      await this.db.query(
        'INSERT INTO scrape_job_logs (id, job_id, level, message, detail, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
        [newId('log'), jobId, normalizedLevel, safeMessage, safeDetail, now],
      )
      const row = await first<{ debug: string }>(this.db, 'SELECT debug FROM scrape_jobs WHERE id = $1', [jobId])
      const line = '[' + new Date(now).toISOString().slice(11, 19) + '] ' + safeMessage
      const prev = row && row.debug ? String(row.debug).split('\n') : []
      const next = prev.concat(line).slice(-80).join('\n')
      await this.db.query('UPDATE scrape_jobs SET debug = $1, updated_at = $2 WHERE id = $3', [next, now, jobId])
    } catch {
      /* 日志失败不应中断抓取 */
    }
  }

  async getSavedJobUrls(jobId: string): Promise<Set<string>> {
    const rows = await all<{ chapter_url: string }>(this.db,
      "SELECT chapter_url FROM scrape_job_items WHERE job_id=$1 AND status='saved'", [jobId])
    return new Set(rows.map(row => row.chapter_url))
  }

  async replaceJobItems(jobId: string, links: ScrapeLink[], preserveSaved = false): Promise<void> {
    if (!jobId || !Array.isArray(links)) return
    const now = Date.now()
    await withTx(this.db, async (q) => {
      await q("DELETE FROM scrape_job_items WHERE job_id=$1 AND (NOT $2::boolean OR status<>'saved')", [jobId, preserveSaved])
      for (let i = 0; i < links.length; i++) {
        const link = links[i]!
        const linkOrder = link.order
        const order = typeof linkOrder === 'number' && Number.isInteger(linkOrder) && linkOrder > 0 ? linkOrder : i + 1
        await q(
          `INSERT INTO scrape_job_items (id, job_id, novel_id, chapter_url, chapter_title, sort_order, status, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7)`,
          [newId('item'), jobId, '', link.href || '', link.text || '', order, now],
        )
      }
    })
  }

  async updateJobItem(jobId: string, chapterUrl: string, patch: Record<string, unknown>): Promise<void> {
    if (!jobId || !chapterUrl) return
    const allowed: Record<string, string> = {
      chapterTitle: 'chapter_title',
      status: 'status',
      wordCount: 'word_count',
      retryCount: 'retry_count',
      error: 'error',
      startedAt: 'started_at',
      updatedAt: 'updated_at',
      finishedAt: 'finished_at',
    }
    const parts: string[] = []
    const values: unknown[] = []
    for (const key of Object.keys(allowed)) {
      if (patch[key] !== undefined) {
        parts.push(allowed[key] + ' = $' + (parts.length + 1))
        values.push(patch[key])
      }
    }
    parts.push('updated_at = $' + (parts.length + 1))
    values.push(Date.now(), jobId, chapterUrl)
    await this.db.query(`UPDATE scrape_job_items SET ${parts.join(', ')} WHERE job_id = $${values.length - 1} AND chapter_url = $${values.length}`, values)
  }

  async getJobItems(jobId: string, opts: { status?: string; limit?: number } = {}): Promise<ScrapeJobItem[]> {
    if (!jobId) return []
    const limit = Math.min(opts.limit || 80, 300)
    let where = 'WHERE job_id = $1'
    const params: unknown[] = [jobId]
    if (opts.status) {
      where += ' AND status = $2'
      params.push(opts.status)
    }
    const rows = await all<Record<string, unknown>>(
      this.db,
      `SELECT * FROM scrape_job_items ${where} ORDER BY sort_order ASC LIMIT $${params.length + 1}`,
      [...params, limit],
    )
    return rows.map(rowToScrapeJobItem)
  }

  async getJobLogs(jobId: string, opts: { limit?: number } = {}): Promise<ScrapeJobLog[]> {
    if (!jobId) return []
    const limit = Math.min(opts.limit || 80, 300)
    const rows = await all<Record<string, unknown>>(
      this.db,
      'SELECT * FROM scrape_job_logs WHERE job_id = $1 ORDER BY created_at DESC LIMIT $2',
      [jobId, limit],
    )
    return rows.map(rowToScrapeJobLog).reverse()
  }

  async getJobSummary(jobId: string): Promise<JobSummary> {
    if (!jobId) return summarizeItems({}, 0)
    const rows = await all<{ status: string; count: number }>(
      this.db,
      'SELECT status, COUNT(*)::int AS count FROM scrape_job_items WHERE job_id = $1 GROUP BY status',
      [jobId],
    )
    const counts: Record<string, number> = {}
    for (const row of rows) counts[row.status] = Number(row.count || 0)
    const job = await this.loadJob(jobId)
    return summarizeItems(counts, job?.startedAt, job?.publicChapterCount, job?.protectedChapterCount)
  }

  async listActiveJobs(): Promise<JobData[]> {
    const cutoff = Date.now() - JOB_MAX_AGE
    await this.db.query('DELETE FROM scrape_jobs WHERE started_at < $1', [cutoff])
    const recentCutoff = Date.now() - 3600000
    const rows = await all<Record<string, unknown>>(
      this.db,
      `SELECT * FROM scrape_jobs
       WHERE status IN ('starting','fetching_list','extracting_links','preflight','scraping_chapters','saving')
          OR started_at > $1
       ORDER BY
         CASE WHEN status IN ('starting','fetching_list','extracting_links','preflight','scraping_chapters','saving') THEN 0 ELSE 1 END,
         started_at DESC
       LIMIT 50`,
      [recentCutoff],
    )
    return rows.map(rowToJob)
  }

  async listCompletedJobIds(): Promise<string[]> {
    const rows = await all<{ id: string }>(this.db, "SELECT id FROM scrape_jobs WHERE status IN ('completed', 'partial', 'cancelled') ORDER BY started_at ASC")
    return rows.map((row) => String(row.id || '')).filter(Boolean)
  }

  async clearCompletedJobs(jobIds?: string[]): Promise<number> {
    const completed = `status IN ('completed','partial','cancelled') AND NOT EXISTS (
      SELECT 1 FROM followup_backup_runs p WHERE p.job_id=scrape_jobs.id AND p.primary_result IS NULL AND p.outcome IS NULL)`
    const res = jobIds === undefined
      ? await this.db.query(`DELETE FROM scrape_jobs WHERE ${completed}`)
      : jobIds.length
        ? await this.db.query(`DELETE FROM scrape_jobs WHERE id = ANY($1) AND ${completed}`, [jobIds])
        : { rowCount: 0 }
    return res.rowCount ?? 0
  }

  async cancelJob(jobId: string): Promise<void> {
    // 已结束的任务不再改写为 cancelled（避免误伤 completed/partial 的最终状态）
    await this.db.query(
      "UPDATE scrape_jobs SET status='cancelled', step='任务已终止', updated_at=$1 WHERE id=$2 AND status NOT IN ('completed','partial','failed')",
      [Date.now(), jobId],
    )
  }

  async updateJobProgress(jobId: string, patch: { step: string; current: number; chapterCount: number; progress: number }): Promise<boolean> {
    // 只更新进度字段且排除 cancelled：saveJob 是整行 upsert，抓取中用它写进度
    // 会把外部 cancelJob 写入的取消标记冲掉，导致取消丢失、任务继续跑完
    const res = await this.db.query(
      `UPDATE scrape_jobs
       SET status='scraping_chapters', step=$1, current=$2, chapter_count=GREATEST(chapter_count,$3), progress=$4, updated_at=$5
       WHERE id=$6 AND status NOT IN ('cancelled','completed','partial','failed')`,
      [patch.step, patch.current, patch.chapterCount, patch.progress, Date.now(), jobId],
    )
    return (res.rowCount ?? 0) > 0
  }

  async registerLocalJob(jobId: string, novelId: string): Promise<void> {
    const now = Date.now()
    await this.db.query(
      "INSERT INTO scrape_jobs (id, novel_id, status, step, current, total, chapter_count, progress, started_at, updated_at, local_mode) VALUES ($1, $2, 'starting', '', 0, 0, 0, 0, $3, $4, 1)",
      [jobId, novelId, now, now],
    )
  }

  async updateLocalJobStatus(jobId: string, patch: Record<string, unknown>): Promise<boolean> {
    const allowed: Record<string, string> = {
      status: 'status',
      step: 'step',
      current: 'current',
      total: 'total',
      chapterCount: 'chapter_count',
      publicChapterCount: 'public_chapter_count',
      protectedChapterCount: 'protected_chapter_count',
      progress: 'progress',
      error: 'error',
    }
    const parts: string[] = []
    const vals: unknown[] = []
    for (const key of Object.keys(allowed)) {
      if (patch[key] !== undefined) {
        parts.push(allowed[key] + '=$' + (parts.length + 1))
        vals.push(patch[key])
      }
    }
    if (!parts.length) return false
    parts.push('updated_at=$' + (parts.length + 1))
    vals.push(Date.now(), jobId)
    const { rowCount } = await this.db.query(`UPDATE scrape_jobs SET ${parts.join(', ')} WHERE id=$${vals.length} AND status NOT IN ('cancelled','completed','partial','failed')`, vals)
    return (rowCount ?? 0) > 0
  }

  async upsertScrapeConfig(cfg: { novelId: string; sourceUrl: string; selectors: Record<string, string>; encoding?: string }): Promise<void> {
    await this.db.query(
      `INSERT INTO scrape_configs (novel_id, source_url, selectors, encoding, updated_at) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (novel_id) DO UPDATE SET source_url = EXCLUDED.source_url, selectors = EXCLUDED.selectors, encoding = EXCLUDED.encoding, updated_at = EXCLUDED.updated_at`,
      [cfg.novelId, cfg.sourceUrl, JSON.stringify(cfg.selectors || {}), cfg.encoding || 'utf-8', Date.now()],
    )
    await applyFollowupDefaults(this.db, cfg.novelId)
  }

  async getScrapeConfig(novelId: string): Promise<ScrapeConfig | null> {
    const row = await first<Record<string, unknown>>(this.db, 'SELECT * FROM scrape_configs WHERE novel_id = $1', [novelId])
    if (!row) return null
    return {
      novelId: String(row.novel_id),
      sourceUrl: String(row.source_url),
      selectors: safeJsonParse(String(row.selectors || '{}'), {}),
      encoding: String(row.encoding || 'utf-8'),
      updatedAt: Number(row.updated_at),
    }
  }

  async listScrapeConfigs(): Promise<Array<{ novelId: string; novelTitle: string; sourceUrl: string; selectors: Record<string, string>; encoding: string; updatedAt: number }>> {
    const rows = await all<Record<string, unknown>>(
      this.db,
      'SELECT sc.*, n.title as novel_title FROM scrape_configs sc LEFT JOIN novels n ON sc.novel_id = n.id ORDER BY sc.updated_at DESC',
    )
    return rows.map((row) => ({
      novelId: String(row.novel_id),
      novelTitle: String(row.novel_title || ''),
      sourceUrl: String(row.source_url),
      selectors: safeJsonParse(String(row.selectors || '{}'), {}),
      encoding: String(row.encoding || 'utf-8'),
      updatedAt: Number(row.updated_at),
    }))
  }

  async importScrapeConfigs(configs: Array<{ novelId: string; sourceUrl: string; selectors?: Record<string, string>; encoding?: string }>): Promise<number> {
    let imported = 0
    for (const cfg of configs) {
      if (!cfg.novelId || !cfg.sourceUrl) continue
      try {
        await this.upsertScrapeConfig({ novelId: cfg.novelId, sourceUrl: cfg.sourceUrl, selectors: cfg.selectors || {}, encoding: cfg.encoding })
        imported++
      } catch {
        /* skip invalid */
      }
    }
    return imported
  }

  async findSourceByHost(host: string): Promise<Record<string, unknown> | null> {
    if (!host) return null
    return (await first<Record<string, unknown>>(this.db, 'SELECT * FROM scrape_sources WHERE host = $1 AND enabled = 1', [host])) || null
  }

  async hasFileImport(novelId: string): Promise<boolean> {
    return Boolean(await first(this.db, `SELECT id FROM book_import_runs WHERE target_novel_id=$1 AND source_type='file' AND status IN ('applied','partial') LIMIT 1`, [novelId]))
  }

  async getExistingChapterKeys(novelId: string): Promise<ExistingChapterKeys> {
    const urls = new Set<string>()
    const titles = new Set<string>()
    const titlePositions = new Set<string>()
    const rows = await all<{ source_url: string; title: string; sort_order: number }>(this.db, 'SELECT source_url, title, sort_order FROM chapters WHERE novel_id = $1', [novelId])
    for (const row of rows) {
      if (row.source_url) urls.add(row.source_url)
      else {
        titles.add(row.title.trim())
        titlePositions.add(chapterTitlePosition(row.title, row.sort_order))
      }
    }
    // TXT 的原文件地址不能识别网页章节；已确认的融合映射提供稳定身份。
    // 分章对应关系只有所有本地部分仍存在时，才代表该网页章节已经入库。
    const mappings = await all<{ source_url: string }>(this.db, `
      SELECT m.source_url FROM source_chapter_mappings m
      JOIN source_sync_runs r ON r.id=m.sync_run_id AND r.novel_id=$1 AND r.status='applied'
      JOIN chapters c ON c.id=m.local_chapter_id AND c.novel_id=$1
      WHERE m.source_url<>'' GROUP BY m.sync_run_id,m.source_chapter_key,m.source_url
      HAVING COUNT(DISTINCT m.local_chapter_id)>=MAX(m.part_count)`, [novelId])
    for (const mapping of mappings) urls.add(mapping.source_url)
    return { urls, titles, titlePositions }
  }

  async reconcileChapterIdentities(novelId: string, scope: string, entries: Array<{ href: string; remoteId: string }>) {
    if (!entries.length) return new Set<string>()
    return withTx(this.db, async query => {
      const novel = await query('SELECT id FROM novels WHERE id=$1 FOR UPDATE', [novelId])
      if (!novel.rows.length) return new Set<string>()
      const data = JSON.stringify(entries)
      await query(`WITH incoming AS (SELECT * FROM jsonb_to_recordset($3::jsonb) AS x(href text,"remoteId" text)),
        matches AS (
          SELECT x.href,x."remoteId",min(c.id) AS chapter_id
          FROM incoming x JOIN chapters c ON c.novel_id=$1 AND c.source_url=x.href
          GROUP BY x.href,x."remoteId" HAVING count(*)=1
        )
        INSERT INTO scrape_chapter_identities(novel_id,source_scope,source_key,chapter_id,last_url)
        SELECT $1,$2,"remoteId",chapter_id,href FROM matches
        ON CONFLICT (novel_id,source_scope,source_key) DO NOTHING`, [novelId, scope, data])
      const matched = await query<{ last_url: string }>(`UPDATE scrape_chapter_identities i SET last_url=x.href
        FROM jsonb_to_recordset($3::jsonb) x(href text,"remoteId" text),chapters c
        WHERE i.novel_id=$1 AND i.source_scope=$2 AND i.source_key=x."remoteId"
          AND c.id=i.chapter_id AND c.novel_id=i.novel_id
          AND NOT EXISTS(SELECT 1 FROM chapters other WHERE other.novel_id=$1 AND other.source_url=x.href AND other.id<>c.id)
        RETURNING i.last_url`, [novelId, scope, data])
      return new Set(matched.rows.map(row => row.last_url))
    })
  }

  async listFollowupBackupChapters(novelId: string, scope: string) {
    return all<{ id: string; number: number; verifiedUrl: string | null }>(this.db, `
      SELECT c.id,c.followup_backup_number AS number,i.last_url AS "verifiedUrl"
      FROM chapters c LEFT JOIN scrape_chapter_identities i ON i.chapter_id=c.id AND i.novel_id=c.novel_id
        AND i.source_scope=$2 AND i.source_key LIKE 'backup:url:%'
      WHERE c.novel_id=$1 AND c.followup_backup_number IS NOT NULL`, [novelId, scope])
  }

  async readFollowupBackupContent(novelId: string, chapterId: string) {
    return (await first<{ content: string }>(this.db,
      'SELECT content FROM chapters WHERE novel_id=$1 AND id=$2 AND followup_backup_number IS NOT NULL', [novelId, chapterId]))?.content
  }

  async recordFollowupBackupMatch(novelId: string, scope: string, key: string, url: string, chapterId: string, expectedContent: string) {
    return withTx(this.db, async q => {
      await q('SELECT id FROM novels WHERE id=$1 FOR UPDATE', [novelId])
      const result = await q(`INSERT INTO scrape_chapter_identities(novel_id,source_scope,source_key,chapter_id,last_url)
        SELECT novel_id,$2,$3,id,$4 FROM chapters WHERE novel_id=$1 AND id=$5 AND content=$6 AND followup_backup_number IS NOT NULL
        ON CONFLICT(novel_id,source_scope,source_key) DO UPDATE SET last_url=EXCLUDED.last_url
        WHERE scrape_chapter_identities.chapter_id=EXCLUDED.chapter_id`, [novelId, scope, key, url, chapterId, expectedContent])
      return Boolean(result.rowCount)
    })
  }

  async getMaxChapterOrder(novelId: string): Promise<number> {
    // 别名保持全小写：PostgreSQL 会把未加引号的 maxOrder 折叠为 maxorder，驼峰读取恒为 undefined
    const row = await first<{ max_order: number }>(this.db, 'SELECT COALESCE(MAX(sort_order), 0) AS max_order FROM chapters WHERE novel_id = $1', [novelId])
    return Number(row?.max_order) || 0
  }

  async batchInsertChapters(novelId: string, chapters: ScrapeChapter[], jobId?: string): Promise<ScrapeBatchResult> {
    const result: ScrapeBatchResult = { insertedUrls: [], existingUrls: [], stopped: false }
    if (!chapters.length) return result
    return withTx(this.db, async (q) => {
      // 与小说删除/导入等业务保持先锁作品、再锁关联任务的顺序。
      const novel = await q('SELECT id FROM novels WHERE id=$1 FOR UPDATE', [novelId])
      if (!novel.rows.length) throw new Error('抓取目标小说不存在')
      if (jobId) {
        const job = await q<{ status: string; novel_id: string }>('SELECT status, novel_id FROM scrape_jobs WHERE id=$1 FOR UPDATE', [jobId])
        if (!job.rows[0] || job.rows[0].novel_id !== novelId || ['cancelled', 'completed', 'partial', 'failed'].includes(job.rows[0].status)) {
          return { ...result, stopped: true }
        }
      }
      // 与同一作品的其它抓取任务串行提交；去重必须在取得锁之后再次查询。
      const maximum = await q<{ max_order: number }>('SELECT COALESCE(MAX(sort_order),0) AS max_order FROM chapters WHERE novel_id=$1', [novelId])
      let maxOrder = Number(maximum.rows[0]?.max_order) || 0
      for (const ch of chapters) {
        const { rows: [byUrl] } = ch.sourceUrl
          ? await q<{ id: string }>('SELECT id FROM chapters WHERE novel_id=$1 AND source_url=$2 LIMIT 1', [novelId, ch.sourceUrl])
          : { rows: [] }
        const identity = ch.sourceIdentity
        const { rows: [byIdentity] } = identity ? await q<{ id: string }>(`SELECT c.id FROM scrape_chapter_identities i
          JOIN chapters c ON c.id=i.chapter_id AND c.novel_id=i.novel_id
          WHERE i.novel_id=$1 AND i.source_scope=$2 AND i.source_key=$3`, [novelId, identity.scope, identity.key]) : { rows: [] }
        const existing = byUrl ?? byIdentity
        if (existing) {
          result.existingUrls.push(ch.sourceUrl)
        } else {
          let order = Number.isInteger(ch.order) && ch.order > 0 ? ch.order : maxOrder + 1
          const occupied = await q('SELECT id FROM chapters WHERE novel_id=$1 AND sort_order=$2 LIMIT 1', [novelId, order])
          if (occupied.rows.length) order = maxOrder + 1
          maxOrder = Math.max(maxOrder, order)
          await q(
            `INSERT INTO chapters (id, novel_id, title, content, sort_order, word_count, source_url, created_at, body_origin)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [ch.id, novelId, ch.title, ch.content, order, ch.wordCount, ch.sourceUrl || '', ch.createdAt, webOrigin(ch.sourceUrl || '')],
          )
          const savedChapter = await sourceChapter({ query: q }, ch.id)
          if (savedChapter) await queueSourceThoughtChapter({ query: q }, savedChapter)
          result.insertedUrls.push(ch.sourceUrl)
        }
        if (identity && (!byUrl || !byIdentity || byUrl.id === byIdentity.id)) {
          await q(`INSERT INTO scrape_chapter_identities(novel_id,source_scope,source_key,chapter_id,last_url)
            VALUES ($1,$2,$3,$4,$5)
            ON CONFLICT (novel_id,source_scope,source_key) DO UPDATE SET last_url=EXCLUDED.last_url
            WHERE scrape_chapter_identities.chapter_id=EXCLUDED.chapter_id`,
          [novelId, identity.scope, identity.key, existing?.id ?? ch.id, ch.sourceUrl])
        }
        if (jobId) {
          const saved = await q(
            `UPDATE scrape_job_items SET status=$1, chapter_title=$2, word_count=$3, error=$4, finished_at=$5, updated_at=$5
             WHERE job_id=$6 AND chapter_url=$7`,
            [existing ? 'skipped' : 'saved', ch.title, ch.wordCount, existing ? '章节已存在，未重复保存' : '', Date.now(), jobId, ch.sourceUrl],
          )
          if (!saved.rowCount) throw new Error('抓取任务章节项不存在，提交已回滚')
        }
      }
      if (result.insertedUrls.length) await q(
        'UPDATE novels SET chapter_count = (SELECT COUNT(*) FROM chapters WHERE novel_id = $1), updated_at = $2 WHERE id = $1',
        [novelId, Date.now()],
      )
      if (jobId) await q(
        "UPDATE scrape_jobs SET chapter_count=(SELECT COUNT(*) FROM scrape_job_items WHERE job_id=$1 AND status='saved'), updated_at=$2 WHERE id=$1",
        [jobId, Date.now()],
      )
      return result
    })
  }

  async getNovelSourceUrl(novelId: string): Promise<string> {
    const row = await first<{ source_url: string }>(this.db, 'SELECT source_url FROM novels WHERE id = $1', [novelId])
    return row?.source_url || ''
  }

  async saveCheckResult(novelId: string, remoteCount: number, snapshot?: SourceChapterCandidate[]): Promise<{ localCount: number; newCount: number } | null> {
    const { rowCount } = await this.db.query('UPDATE novels SET remote_chapter_count = $1, update_checked_at = $2, source_chapter_snapshot=$4::jsonb WHERE id = $3', [remoteCount, Date.now(), novelId, snapshot ? JSON.stringify(snapshot) : null])
    if (!rowCount) return null
    const row = await first<{ chapter_count: number }>(this.db, 'SELECT chapter_count FROM novels WHERE id = $1', [novelId])
    const localCount = row?.chapter_count || 0
    return { localCount, newCount: Math.max(0, remoteCount - localCount) }
  }
}

/** 运行时统一入口：先匹配内置或已安装的站点预设，未命中再查 scrape_sources（含 m./www. 前缀兜底）。 */
export async function getPresetForUrl(sourceUrl: string, store: ScrapeStore | null): Promise<Record<string, unknown> | null> {
  if (!sourceUrl) return null
  assertSourceAvailable(sourceUrl)
  const preset = presetForUrl(sourceUrl)
  if (preset) return { ...preset, source: 'preset' }
  if (!store) return null
  const host = legadoHost(sourceUrl)
  if (!host) return null
  const row = await store.findSourceByHost(host)
  if (row) {
    const preset = sourceToPreset(row)
    if (preset) return { ...preset, source: 'legado' }
  }
  const alternates = [host.replace(/^m\./, ''), 'm.' + host.replace(/^www\./, ''), host.replace(/^www\./, '')]
  for (const alt of alternates) {
    if (!alt || alt === host) continue
    const altRow = await store.findSourceByHost(alt)
    if (altRow) {
      const preset = sourceToPreset(altRow)
      if (preset) return { ...preset, source: 'legado' }
    }
  }
  return null
}
