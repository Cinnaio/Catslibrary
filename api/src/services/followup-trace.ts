import { createHash } from 'node:crypto'
import type { DbClient } from '../db/pool'
import { all, first } from '../db/query'

export function followupChapterKey(url: string) {
  return createHash('sha256').update(url).digest('hex').slice(0, 24)
}

export async function appendFollowupTrace(db: DbClient, jobId: string, phase: 'queued' | 'claimed' | 'directory' | 'finished', detail: object) {
  await db.query(`INSERT INTO followup_trace_events(job_id,phase,detail,created_at)
    SELECT id,$2,$3::jsonb,$4 FROM scrape_jobs WHERE id=$1 AND followup_worker`,
  [jobId, phase, JSON.stringify(detail), Date.now()])
}

export async function getFollowupTrace(db: DbClient, jobId: string) {
  const task = await first<{ id: string; status: string; novelId: string }>(db,
    'SELECT id,status,novel_id AS "novelId" FROM scrape_jobs WHERE id=$1', [jobId])
  if (!task) return undefined
  const [events, items, counts] = await Promise.all([
    all(db, 'SELECT id,phase,detail,created_at AS "createdAt" FROM followup_trace_events WHERE job_id=$1 ORDER BY id DESC LIMIT 100', [jobId]),
    all<{ chapter_url: string; chapter_title: string; sort_order: number; status: string; retry_count: number }>(db,
      `SELECT chapter_url,chapter_title,sort_order,status,retry_count FROM scrape_job_items WHERE job_id=$1
       ORDER BY CASE WHEN status='failed' THEN 0 WHEN status='skipped' THEN 1 ELSE 2 END,sort_order,id LIMIT 100`, [jobId]),
    all<{ status: string; count: number }>(db,
      'SELECT status,COUNT(*)::int AS count FROM scrape_job_items WHERE job_id=$1 GROUP BY status ORDER BY status', [jobId]),
  ])
  return { task, events: events.reverse(), counts, itemsTruncated: counts.reduce((total, row) => total + row.count, 0) > items.length,
    items: items.map(row => ({ chapterKey: followupChapterKey(row.chapter_url), title: row.chapter_title.slice(0, 160),
      order: row.sort_order, status: row.status, retries: row.retry_count })) }
}
