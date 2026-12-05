import { createHash } from 'node:crypto'
import type { BookImportPreview } from '@shared/types'
import type { SupplementaryFile, SupplementaryUpdateMode, SupplementaryUpdateResult } from '@shared/supplementary-source'
import type { Db, DbClient } from '../db/pool'
import { all, first, withTx } from '../db/query'
import {
  applyImport, createPreview, parseUploadedBookDetailed, planSupplementaryAppend, supplementaryChapterNeedsReview,
  SupplementaryAppendNeedsReview, type StoredImportRun,
} from './book-import'
import { storeImportPreview } from './book-import-state'
import { downloadLanzouFile, identityKey, LanzouError } from './lanzou'
import { bindingCandidates, checkSupplementarySource, sourceFiles } from './supplementary-source'
import { BACKUP_WEB_REVIEW } from './followup-path'

type UpdateOutcome = Omit<SupplementaryUpdateResult, 'checkedAt'> & { fileVersion?: string }
interface ClaimedBinding {
  id: string
  novel_id: string
  alias_title: string
  alias_author: string
  update_mode: SupplementaryUpdateMode
  update_lease_until: number
  update_result: (UpdateOutcome & { checkedAt: number }) | null
  scan_at: number
  files_json: string
  backupJobId?: string
}
interface PriorImport {
  id: string
  status: string
  supplementary_auto_pending: boolean
  rolled_back_at: number
  added_count: number
  supplementary_backup_job_id: string
}

const eligibleScan = `b.update_mode IN ('preview','append') AND s.enabled AND s.status='ok'
  AND s.checked_at>b.update_scan_at AND s.checking_until<=$1 AND b.update_lease_until<=$1`
const leaseDuration = 5 * 60_000

function fileVersion(file: SupplementaryFile) {
  return createHash('sha256').update(JSON.stringify([file.key, file.url, file.name, file.size, file.revision])).digest('hex')
}

async function priorImport(db: DbClient, binding: ClaimedBinding, version: string, hash = '') {
  return first<PriorImport>(db,
    `SELECT id,status,supplementary_auto_pending,supplementary_backup_job_id,rolled_back_at,(history_summary::jsonb->>'created')::integer AS added_count
     FROM book_import_runs WHERE target_novel_id=$1 AND supplementary_auto_hash<>''
       AND ((supplementary_binding_id=$2 AND supplementary_auto_file_version=$3) OR supplementary_auto_hash=$4)
       AND (status IN ('applied','partial','rolled_back') OR (supplementary_binding_id=$2 AND status='preview' AND source_expires_at>$5))
     ORDER BY (rolled_back_at>0) DESC,(status<>'preview') DESC,created_at DESC,id LIMIT 1`,
    [binding.novel_id, binding.id, version, hash, Date.now()],
  )
}

async function settleImport(db: Db, binding: ClaimedBinding, prior: PriorImport, file: SupplementaryFile): Promise<UpdateOutcome> {
  if (Number(prior.rolled_back_at) > 0) return { status: 'rolled-back', fileName: file.name }
  if (prior.status !== 'preview') {
    if (binding.backupJobId && prior.supplementary_backup_job_id !== binding.backupJobId) return { status: 'unchanged', fileName: file.name }
    const addedCount = Number(prior.added_count) || 0
    return { status: addedCount ? 'added' : 'unchanged', addedCount, fileName: file.name, runId: prior.id }
  }
  const review = {
    status: 'review', fileName: file.name, runId: prior.id,
    ...(binding.update_result?.runId === prior.id ? { message: binding.update_result.message } : {}),
  } as const
  const mayAppend = binding.update_mode === 'append' || binding.update_mode === 'backup'
  if (!prior.supplementary_auto_pending || !mayAppend || (binding.backupJobId || '') !== prior.supplementary_backup_job_id) return review
  const run = await first<StoredImportRun>(db, 'SELECT * FROM book_import_runs WHERE id=$1', [prior.id])
  if (!run || run.status !== 'preview') return review
  const preview = JSON.parse(run.preview_json) as BookImportPreview
  const ids = planSupplementaryAppend(preview)
  try {
    if (!ids.length || Number(run.revision) !== 0) throw new SupplementaryAppendNeedsReview('预览需要核对后导入')
    const result = await applyImport(db, {
      run, targetNovelId: binding.novel_id, selectedChapterIds: ids, metadataFields: [], metadataMode: 'missing', actorUserId: 'system',
      supplementaryAppend: { scanAt: Number(binding.scan_at), leaseUntil: Number(binding.update_lease_until), backupJobId: binding.backupJobId },
    })
    return { status: 'added', addedCount: result.created, fileName: file.name, runId: run.id }
  } catch (error) {
    if (!(error instanceof SupplementaryAppendNeedsReview)) {
      const current = await priorImport(db, binding, fileVersion(file))
      if (current && current.status !== 'preview') return settleImport(db, binding, current, file)
      throw error
    }
    await db.query("UPDATE book_import_runs SET supplementary_auto_pending=FALSE WHERE id=$1 AND status='preview'", [run.id])
    return { ...review, message: error.message }
  }
}

async function processBinding(db: Db, binding: ClaimedBinding): Promise<UpdateOutcome> {
  const candidates = bindingCandidates(sourceFiles(binding), binding.alias_title, binding.alias_author)
    .filter(file => !file.stale && !file.incomplete)
  const file = candidates[0]
  if (!file) return { status: 'no-file' }
  if (candidates[1]?.folder === file.folder && candidates[1].revision === file.revision) {
    return { status: 'review', message: '最新目录里有多个同进度文件，请在候选版本中选择。' }
  }
  const version = fileVersion(file)
  const prior = await priorImport(db, binding, version)
  if (prior) return settleImport(db, binding, prior, file)
  if (binding.update_result?.fileVersion === version && binding.update_result.status === 'unchanged' && !binding.update_result.runId) {
    return { status: 'unchanged', fileName: file.name, fileVersion: version }
  }

  const data = await downloadLanzouFile(file)
  const hash = createHash('sha256').update(data).digest('hex')
  const duplicate = await priorImport(db, binding, version, hash)
  if (duplicate) return settleImport(db, binding, duplicate, file)
  const { payload, diagnostics } = await parseUploadedBookDetailed(file.name, data)
  if (payload.author && binding.alias_author && identityKey(payload.author) !== identityKey(binding.alias_author)) {
    return { status: 'review', fileName: file.name, message: '正文作者与绑定来源不一致，请核对文件。' }
  }
  payload.chapters = payload.chapters.map(chapter => ({ ...chapter, sourceUrl: `${file.url}#chapter=${chapter.order}` }))
  const preview = await createPreview(db, {
    sourceType: 'file', sourceLabel: file.name, sourceUrl: file.url, payload,
    targetNovelId: binding.novel_id, diagnostics, preserveLocalOrder: true,
  })
  if (!preview.summary.newCount && !preview.chapters.some(supplementaryChapterNeedsReview)) {
    return { status: 'unchanged', fileName: file.name, fileVersion: version }
  }

  preview.supplementary = { bindingId: binding.id, fileKey: file.key }
  const mayAppend = binding.update_mode === 'append' || binding.update_mode === 'backup'
  const append = mayAppend && planSupplementaryAppend(preview).length > 0
  preview.warnings.push('这份预览由附加源生成。确认导入只更新所选章节。')
  const stored = await withTx(db, async q => {
    const live = (await q(
      `SELECT b.id FROM supplementary_bindings b JOIN supplementary_sources s ON s.id=b.source_id
       WHERE b.id=$1 AND b.update_lease_until=$2 AND $2>$4
         AND s.enabled AND s.status='ok' AND s.checked_at=$3 AND s.checking_until<=$4 FOR SHARE OF b,s`,
      [binding.id, binding.update_lease_until, binding.scan_at, Date.now()],
    )).rows.length
    if (!live) return false
    await storeImportPreview({ query: q }, preview, payload, diagnostics.stats.parser === 'text' ? new TextDecoder().decode(data) : '', 'system',
      { hash, version, append, backupJobId: binding.backupJobId })
    return true
  })
  if (!stored) return { status: 'failed', fileName: file.name, message: '来源状态已变化，等待下一次目录检查。' }
  if (!append) return {
    status: 'review', fileName: file.name, runId: preview.runId,
    ...(mayAppend ? { message: '新章需要人工核对，或文件无法与本地末章连续对应。' } : {}),
  }
  return settleImport(db, binding, { id: preview.runId, status: 'preview', supplementary_auto_pending: true,
    supplementary_backup_job_id: binding.backupJobId || '', rolled_back_at: 0, added_count: 0 }, file)
}

function fileError(error: unknown): UpdateOutcome {
  return error instanceof LanzouError
    ? { status: error.code === 'manual' ? 'manual-download' : 'failed', message: error.message }
    : { status: 'failed', message: '文件下载或章节比对失败，可检查目录后重试。' }
}

/** 目录共享，下载及解析按绑定限流。租约到期后可接续未完成的预览。 */
export async function runSupplementaryUpdateTick(db: Db) {
  const due = await all<{ id: string }>(db,
    `SELECT b.id FROM supplementary_bindings b JOIN supplementary_sources s ON s.id=b.source_id
     WHERE ${eligibleScan} ORDER BY b.update_scan_at,b.id LIMIT 3`, [Date.now()],
  )
  for (const item of due) {
    const now = Date.now()
    const binding = await first<ClaimedBinding>(db,
      `UPDATE supplementary_bindings b SET update_lease_until=$2 FROM supplementary_sources s
       WHERE b.id=$3 AND s.id=b.source_id AND ${eligibleScan}
       RETURNING b.*,s.checked_at AS scan_at,s.files_json`, [now, now + leaseDuration, item.id],
    )
    if (!binding) continue
    let result: UpdateOutcome
    try {
      result = await processBinding(db, binding)
    } catch (error) {
      result = fileError(error)
    }
    await db.query(
      `UPDATE supplementary_bindings SET update_result=$2,update_scan_at=$3,update_lease_until=0
       WHERE id=$1 AND update_lease_until=$4`,
      [binding.id, JSON.stringify({ ...result, checkedAt: Date.now() }), binding.scan_at, binding.update_lease_until],
    )
  }
}

interface BackupRun {
  job_id: string
  novel_id: string
  binding_id: string
  manual: boolean
  status: string
  error: string | null
}

/** The webpage must reach a terminal state first. Books sharing a folder reuse a fresh scan. */
export async function runFollowupBackupTick(db: Db) {
  const now = Date.now()
  const due = await all<BackupRun>(db, `SELECT p.job_id,p.novel_id,p.binding_id,p.manual,p.primary_result->>'status' AS status,p.primary_result->>'message' AS error
    FROM followup_backup_runs p
    WHERE p.outcome IS NULL AND p.lease_until<=$1 AND p.primary_result IS NOT NULL
    ORDER BY p.created_at,p.job_id LIMIT 3`, [now])
  for (const run of due) {
    const startedAt = Date.now()
    const leaseUntil = startedAt + leaseDuration
    const claim = await db.query(`UPDATE followup_backup_runs SET lease_until=$2
      WHERE job_id=$1 AND outcome IS NULL AND lease_until<=$3`, [run.job_id, leaseUntil, startedAt])
    if (!claim.rowCount) continue
    let outcome: UpdateOutcome | { status: 'skipped'; message: string } | undefined
    let binding: ClaimedBinding | undefined
    try {
      if (run.status === 'cancelled') {
        outcome = { status: 'skipped', message: '网页更新已取消' }
      } else if (run.error?.startsWith(BACKUP_WEB_REVIEW)) {
        outcome = { status: 'review', message: run.error }
      } else {
        const source = await first<{ id: string; enabled: boolean; checked_at: number; checking_until: number; next_check_at: number }>(db,
          `SELECT s.id,s.enabled,s.checked_at,s.checking_until,s.next_check_at FROM supplementary_bindings b
          JOIN supplementary_sources s ON s.id=b.source_id WHERE b.id=$1 AND b.update_mode='backup'`, [run.binding_id])
        if (!source?.enabled) {
          outcome = { status: 'skipped', message: source ? '共享目录的定时检查已暂停' : '备用文件来源已调整' }
        } else if (Number(source.checking_until) <= startedAt) {
          const scannedAt = Number(source.checked_at)
          const needsScan = !scannedAt || Number(source.next_check_at) <= startedAt || (run.manual && scannedAt < startedAt - 5 * 60_000)
          if (needsScan) {
            await checkSupplementarySource(db, source.id)
          }
          binding = await first<ClaimedBinding>(db, `UPDATE supplementary_bindings b SET update_lease_until=$2
            FROM supplementary_sources s,followup_backup_runs p
            WHERE b.id=$1 AND b.update_mode='backup' AND b.update_lease_until<=$3 AND s.id=b.source_id
              AND s.enabled AND s.checking_until<=$3 AND s.status='ok'
              AND p.job_id=$4 AND p.binding_id=b.id AND p.outcome IS NULL AND p.lease_until=$2 AND $2>$3
            RETURNING b.*,s.checked_at AS scan_at,s.files_json`, [run.binding_id, leaseUntil, Date.now(), run.job_id])
          if (binding) {
            outcome = await processBinding(db, { ...binding, backupJobId: run.job_id })
          } else {
            const current = await first<{ status: string; error: string; checking_until: number }>(db,
              'SELECT status,error,checking_until FROM supplementary_sources WHERE id=$1', [source.id])
            if (current && Number(current.checking_until) <= Date.now() && (current.status === 'partial' || current.status === 'error'))
              outcome = { status: 'failed', message: current.error || '备用目录未完整读取' }
          }
        }
      }
    } catch (error) {
      // Another book may have claimed this shared directory between the read and the scan attempt.
      if (!(error instanceof LanzouError && error.code === 'invalid' && !binding)) outcome = fileError(error)
    }
    await withTx(db, async q => {
      if (binding) await q(`UPDATE supplementary_bindings SET update_lease_until=0,
        update_result=CASE WHEN $2::jsonb IS NULL THEN update_result ELSE $2 END WHERE id=$1 AND update_lease_until=$3`,
        [binding.id, outcome ? JSON.stringify({ ...outcome, checkedAt: Date.now() }) : null, leaseUntil])
      await q(`UPDATE followup_backup_runs SET outcome=$2,lease_until=0 WHERE job_id=$1 AND lease_until=$3 AND outcome IS NULL`,
        [run.job_id, outcome ? JSON.stringify(outcome) : null, leaseUntil])
      if (outcome) await q(`DELETE FROM followup_backup_runs WHERE novel_id=$1 AND outcome IS NOT NULL AND job_id IN (
        SELECT job_id FROM followup_backup_runs WHERE novel_id=$1 ORDER BY created_at DESC,job_id DESC OFFSET 8)`, [run.novel_id])
    })
  }
}
