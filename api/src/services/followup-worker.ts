import { loadConfig } from '../config'
import { getDb, type Db, type DbClient, type DbConnection } from '../db/pool'
import { all, first } from '../db/query'
import { withBusinessActivity } from '../middlewares/backup-maintenance'
import { runFollowupTick } from './novel-followup'
import { appendFollowupTrace } from './followup-trace'
import { executeScrapeJob, makeDeps } from './scraper/runtime'

const SLOT_LOCK = 0x5a4601
const JOB_LOCK = 0x5a4602
const SLOTS = 3
const OPEN = "followup_worker AND status NOT IN ('completed','partial','failed','cancelled')"

/** A checkout owns the locks and every job write. Serialize complete transactions, not individual statements. */
function jobDatabase(connection: DbConnection, failed: () => Error | undefined): Db {
  let pending = Promise.resolve()
  async function reserve() {
    const previous = pending
    let release!: () => void
    pending = new Promise(resolve => { release = resolve })
    await previous
    const error = failed()
    if (error) { release(); throw error }
    return release
  }
  const query: DbClient['query'] = async (sql, params) => {
    const release = await reserve()
    try { return await connection.query(sql, params) }
    finally { release() }
  }
  return {
    query,
    async connect() { return { query: connection.query.bind(connection), release: await reserve() } },
    async end() { await pending },
  }
}

async function acquire(db: DbConnection, namespace: number, key: number | string) {
  const sql = typeof key === 'string' ? 'SELECT pg_try_advisory_lock($1,hashtext($2)) AS locked' : 'SELECT pg_try_advisory_lock($1,$2) AS locked'
  return (await first<{ locked: boolean }>(db, sql, [namespace, key]))?.locked === true
}

type Executor = (db: Db, jobId: string) => Promise<void>
const execute: Executor = (db, jobId) => executeScrapeJob(jobId, { ...makeDeps(db), recoverSavedItems: true,
  traceDirectory: (id, detail) => appendFollowupTrace(db, id, 'directory', detail) }, db)

/** A PostgreSQL session owns a slot and one job. Killing its process releases both locks. */
export async function tryFollowupJob(db: Db, jobId: string, run: Executor = execute) {
  const connection = await db.connect()
  let slot: number | undefined
  let claimed = false
  let connectionError: Error | undefined
  const onError = (error: Error) => { connectionError = error }
  connection.on?.('error', onError)
  try {
    for (let n = 1; n <= SLOTS; n++) {
      if (await acquire(connection, SLOT_LOCK, n)) { slot = n; break }
    }
    if (!slot) return false
    claimed = await acquire(connection, JOB_LOCK, jobId)
    if (!claimed || !await first(connection, `SELECT id FROM scrape_jobs WHERE id=$1 AND ${OPEN}`, [jobId])) return false
    const jobDb = jobDatabase(connection, () => connectionError)
    let ran = false
    await withBusinessActivity(db, async () => {
      ran = true
      try {
        await appendFollowupTrace(jobDb, jobId, 'claimed', { slot })
        await run(jobDb, jobId)
      }
      finally { await jobDb.end() }
    })
    return ran
  } finally {
    try {
      if (!connectionError && claimed) await connection.query('SELECT pg_advisory_unlock($1,hashtext($2))', [JOB_LOCK, jobId])
      if (!connectionError && slot) await connection.query('SELECT pg_advisory_unlock($1,$2)', [SLOT_LOCK, slot])
    } catch (error) {
      connectionError = error instanceof Error ? error : new Error('Followup lock release failed')
    }
    connection.removeListener?.('error', onError)
    connection.release(connectionError)
  }
}

/** Keep the HTTP server optional. Repository defaults still run one embedded scheduler. */
export function startFollowupWorker(standalone = false) {
  let scheduleAt = 0
  let polling: Promise<void> | undefined
  let stopped = false
  const active = new Map<string, Promise<unknown>>()
  function tick() {
    if (stopped || polling || !loadConfig().configured) return
    const db = getDb()
    polling = (async () => {
      if (Date.now() >= scheduleAt) {
        await withBusinessActivity(db, () => runFollowupTick(db))
        scheduleAt = Date.now() + 60_000
      }
      const queued = await all<{ id: string }>(db, `SELECT id FROM scrape_jobs WHERE ${OPEN} ORDER BY started_at,id LIMIT 12`)
      for (const { id } of queued) {
        if (stopped || active.size >= SLOTS) break
        if (active.has(id)) continue
        const task = tryFollowupJob(db, id).catch(error => console.error('[followup] execution unavailable:', error))
          .finally(() => { active.delete(id) })
        active.set(id, task)
      }
    })().catch(error => console.error('[followup] scheduling unavailable:', error)).finally(() => { polling = undefined })
  }
  const timer = setInterval(tick, 2000)
  if (!standalone) timer.unref()
  tick()
  return async () => {
    stopped = true
    clearInterval(timer)
    await polling
    await Promise.allSettled(active.values())
  }
}
