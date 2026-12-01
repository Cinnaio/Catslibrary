import { queueNovelSourceThoughts } from '../source-thought-storage'
import { getDb } from '../../db/pool'
import { fetchHtml as fetchHtmlImpl, type FetchHtmlOptions } from './fetch'
import { runScrapeJob, type ScrapeDeps } from './engine'
import { PgScrapeStore } from './store'
import { sourceFetcher } from './sources'
import { finishFollowup } from '../novel-followup'

export function makeDeps(db: ReturnType<typeof getDb>): ScrapeDeps {
  const store = new PgScrapeStore(db)
  return {
    store,
    fetchHtml: (url: string, opts?: FetchHtmlOptions) => fetchHtmlImpl(url, opts),
    log: (job, message, level) => {
      const id = job?.id || 'unknown'
      const novel = job?.novelId ? ` ${job.novelId}` : ''
      if (level === 'error') console.error(`[scrape] ${id}${novel} ${message}`)
      else if (level === 'warn') console.warn(`[scrape] ${id}${novel} ${message}`)
      else console.log(`[scrape] ${id}${novel} ${message}`)
    },
  }
}

export function fireJob(jobId: string, deps: ScrapeDeps, db: ReturnType<typeof getDb>): void {
  void executeScrapeJob(jobId, deps, db).catch((err) => console.error('[scrape] result persistence failed:', err))
}

export async function executeScrapeJob(jobId: string, deps: ScrapeDeps, db: ReturnType<typeof getDb>) {
  const jobDeps = { ...deps, fetchHtml: sourceFetcher(db, deps.fetchHtml) }
  await runScrapeJob(jobId, jobDeps)
    .catch(async (err) => {
      const store = deps.store
      const j = await store.loadJob(jobId)
      if (j) {
        j.status = 'failed'
        j.error = (err as Error).message
        await store.saveJob(j, true)
      }
    })
    .finally(async () => {
      await finishFollowup(db, jobId)
      const job = await deps.store.loadJob(jobId)
      if (job?.novelId && job.status !== 'cancelled') await queueNovelSourceThoughts(db, job.novelId)
    })
}
