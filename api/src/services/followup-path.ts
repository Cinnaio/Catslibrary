import type { FollowupPath, FollowupPathChapter } from '@shared/novel-followup'
import type { SupplementaryUpdateResult } from '@shared/supplementary-source'
import type { DbClient } from '../db/pool'
import { all } from '../db/query'

export const BACKUP_WEB_REVIEW = '网页与备用源章节需要核对'

interface PathRow {
  job_id: string
  created_at: number
  primary_label: string
  status: string
  message: string
  chapter_count: number
  primary_result: Omit<FollowupPath['primary'], 'label'> | null
  task_available: boolean
  backup_label: string
  lease_until: number
  outcome: Omit<SupplementaryUpdateResult, 'checkedAt'> | { status: 'skipped'; message: string } | null
  import_status: string | null
  supplementary_backup_job_id: string | null
  source_expires_at: number | null
  rolled_back_at: number | null
  backup_chapters: FollowupPathChapter[]
  backup_count: number | null
}

export async function recordPrimaryFollowupPath(db: DbClient, jobId: string) {
  await db.query(`UPDATE followup_backup_runs p SET primary_result=jsonb_build_object(
    'status',j.status,'message',COALESCE(NULLIF(j.error,''),j.step,''),'addedCount',j.chapter_count,'chapters',
    COALESCE((SELECT jsonb_agg(jsonb_build_object('order',i.sort_order,'title',i.chapter_title) ORDER BY i.sort_order)
      FROM (SELECT sort_order,chapter_title FROM scrape_job_items WHERE job_id=$1 AND status='saved' ORDER BY sort_order,id LIMIT 30) i),'[]'))
    FROM scrape_jobs j WHERE p.job_id=$1 AND j.id=p.job_id AND p.primary_result IS NULL`, [jobId])
}

export async function getFollowupPaths(db: DbClient, novelId: string): Promise<FollowupPath[]> {
  const rows = await all<PathRow>(db, `
    WITH recent AS (
      SELECT * FROM followup_backup_runs WHERE novel_id=$1 ORDER BY created_at DESC,job_id DESC LIMIT 8
    )
    SELECT p.*,j.id IS NOT NULL AS task_available,j.status,COALESCE(NULLIF(j.error,''),j.step,'') AS message,j.chapter_count,
      r.status AS import_status,r.source_expires_at,r.rolled_back_at,r.supplementary_backup_job_id,(r.history_summary::jsonb->>'created')::integer AS backup_count,
      COALESCE(r.history_summary::jsonb->'createdChapters','[]') AS backup_chapters
    FROM recent p LEFT JOIN scrape_jobs j ON j.id=p.job_id LEFT JOIN book_import_runs r ON r.id=p.outcome->>'runId'
    ORDER BY p.created_at DESC,p.job_id DESC`, [novelId])
  const now = Date.now()
  return rows.map(row => {
    const outcome = row.outcome
    const runId = outcome && 'runId' in outcome ? outcome.runId : undefined
    const rolledBack = Number(row.rolled_back_at) > 0
    const applied = row.import_status === 'applied' || row.import_status === 'partial'
    const preview = row.import_status === 'preview' && Number(row.source_expires_at) > now
    const appliedHere = applied && row.supplementary_backup_job_id === row.job_id
    const backupCount = appliedHere ? Number(row.backup_count) : 0
    return {
      jobId: row.job_id,
      startedAt: Number(row.created_at),
      taskAvailable: row.task_available,
      primary: { label: row.primary_label, ...(row.primary_result ?? {
        status: row.status ?? 'failed', message: row.message || '', addedCount: Number(row.chapter_count) || 0, chapters: [],
      }) },
      backup: {
        label: row.backup_label,
        status: rolledBack ? 'rolled-back' : applied ? (backupCount ? 'added' : 'unchanged') : outcome?.status ?? (Number(row.lease_until) > now ? 'checking' : 'waiting'),
        message: runId && !preview && !applied && !rolledBack && outcome?.status === 'review' ? '预览已过期，可从附加文件重新打开对应版本。' : outcome?.message,
        fileName: outcome && 'fileName' in outcome ? outcome.fileName : undefined,
        previewId: preview ? runId : undefined,
        addedCount: backupCount,
        chapters: appliedHere ? row.backup_chapters : [],
      },
    }
  })
}
