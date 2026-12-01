import { createHash } from 'node:crypto'
import type { Db, DbClient } from '../db/pool'
import { all, first, withTx } from '../db/query'

const sources = ['novel_covers', 'novel_cover_history', 'ai_cover_candidates', 'chapter_illustration_assets', 'thought_images', 'media_blobs', 'cover_display_images'] as const
const retentionMs = 7 * 24 * 60 * 60 * 1000

export async function storeMediaBlob(db: DbClient, data: Uint8Array) {
  const hash = createHash('sha256').update(data).digest('hex')
  // A conflict still takes a row lock so that a collector cannot remove the object before its new reference commits.
  await db.query(`INSERT INTO media_blobs(sha256,data,created_at) VALUES($1,$2,$3)
    ON CONFLICT(sha256) DO UPDATE SET created_at=media_blobs.created_at`, [hash, data, Date.now()])
  return hash
}

export async function mediaInventory(db: Db) {
  const startedAt = Date.now()
  const { relations, recentBackups } = await withTx(db, async query => {
    await query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
    await query("SET LOCAL statement_timeout='15s'")
    const result = []
    for (const table of sources) {
      const size = (await query<{ rows: number; payloadBytes: number; relationBytes: number }>(
        `SELECT COUNT(*)::bigint AS rows, COALESCE(SUM(octet_length(data)),0)::bigint AS "payloadBytes",
         pg_total_relation_size($1::regclass)::bigint AS "relationBytes" FROM ${table}`, [table])).rows[0]
      result.push({ table, class: table === 'cover_display_images' ? 'derived' : 'original', ...size })
    }
    const backups = await query(`SELECT v.size AS "archiveBytes",t.finished_at-t.created_at AS "queuedToFinishedMs",
      t.finished_at AS "finishedAt" FROM backup_control.tasks t JOIN backup_control.versions v ON v.id=t.version_id
      WHERE t.kind='backup' AND t.state='completed' AND t.finished_at>=t.created_at AND NOT v.deleted
      ORDER BY t.finished_at DESC LIMIT 5`)
    return { relations: result, recentBackups: backups.rows }
  })
  return { relations, recentBackups, elapsedMs: Date.now() - startedAt }
}

/** Opt-in, bounded migration. Inline and shared wire formats coexist during the rollout. */
export async function moveCandidateMedia(db: Db, direction: 'deduplicate' | 'materialize', requestedLimit: number) {
  const limit = Number.isSafeInteger(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 100) : 25
  return withTx(db, async query => {
    const tx = { query }
    const rows = direction === 'deduplicate'
      ? await all<{ id: string; data: Buffer }>(tx, `SELECT id,data FROM ai_cover_candidates
        WHERE data IS NOT NULL AND octet_length(data)>0 ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED`, [limit])
      : await all<{ id: string; data: Buffer }>(tx, `SELECT c.id,m.data FROM ai_cover_candidates c JOIN media_blobs m ON m.sha256=c.media_sha256
        ORDER BY c.id LIMIT $1 FOR UPDATE OF c SKIP LOCKED`, [limit])
    for (const row of rows) {
      if (direction === 'deduplicate') {
        const hash = await storeMediaBlob(tx, row.data)
        await query('UPDATE ai_cover_candidates SET data=NULL,media_sha256=$1 WHERE id=$2', [hash, row.id])
      } else {
        await query('UPDATE ai_cover_candidates SET data=$1,media_sha256=NULL WHERE id=$2', [row.data, row.id])
      }
    }
    return { moved: rows.length, bytes: rows.reduce((total, row) => total + row.data.byteLength, 0) }
  })
}

export async function removeUnreferencedMedia(db: DbClient, now = Date.now()) {
  const candidates = await all<{ sha256: string }>(db, `SELECT m.sha256 FROM media_blobs m
    WHERE m.created_at<$1 AND NOT EXISTS(SELECT 1 FROM ai_cover_candidates c WHERE c.media_sha256=m.sha256)
    ORDER BY m.created_at,m.sha256 LIMIT 50`, [now - retentionMs])
  let removed = 0
  for (const { sha256 } of candidates) {
    try {
      const result = await first(db, `DELETE FROM media_blobs m WHERE m.sha256=$1 AND
        NOT EXISTS (SELECT 1 FROM ai_cover_candidates c WHERE c.media_sha256=m.sha256) RETURNING sha256`, [sha256])
      if (result) removed++
    } catch (error) {
      if ((error as { code?: string }).code !== '23503') throw error
    }
  }
  return removed
}
