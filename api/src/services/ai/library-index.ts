import { setImmediate } from 'node:timers/promises'
import type { LibraryIndexAction, LibraryIndexStatus } from '@shared/library-search'
import type { Db, DbClient } from '../../db/pool'
import { all, first, withTx } from '../../db/query'
import { AiError } from './client'
import { chunks, grams, ledgerNames, passageFeatures, peopleIn } from './library-concepts'

export const INDEX_VERSION = 1
// Keep pathological imports out of the HTTP process. Report them explicitly.
const MAX_BYTES = 128 * 1024
type Control = {
  prefer_queue: boolean
  budget_mib: number
  enabled: boolean
  paused: boolean
  scanning: boolean
  cursor_id: string | null
  batch_size: number
  version: number
  failure: string
  last_tick: number
}

const sizeSql = `(pg_total_relation_size('library_search_chapters')+pg_total_relation_size('library_search_passages')+
     pg_total_relation_size('library_search_queue')+pg_total_relation_size('library_search_control'))::float8`
export async function indexStatus(db: DbClient, canManage: boolean): Promise<LibraryIndexStatus> {
  const state = (await first<Control>(db, 'SELECT * FROM library_search_control'))!
  const info = (await first<{ total: number; indexed: number; skipped: number; queued: number; passages: number; bytes: number }>(
    db,
    `
 SELECT count(*)::int total,count(*) FILTER(WHERE i.skipped=false)::int indexed,
   count(*) FILTER(WHERE i.skipped)::int skipped,
   (SELECT count(*)::int FROM library_search_queue) queued,
   (SELECT count(*)::int FROM library_search_passages) passages,
   ${sizeSql} bytes
 FROM chapters c LEFT JOIN library_search_chapters i ON i.chapter_id=c.id AND i.revision=c.write_revision AND i.novel_id=c.novel_id AND i.version=$1`,
    [INDEX_VERSION],
  ))!
  return {
    ...info,
    enabled: state.enabled,
    paused: state.paused,
    scanning: state.scanning,
    canManage,
    budgetMiB: state.budget_mib,
    batchSize: state.batch_size,
    failure: state.enabled && state.version !== INDEX_VERSION ? '索引算法已更新，请重建' : state.failure,
    lastTick: Number(state.last_tick),
  }
}

export async function manageIndex(db: Db, action: LibraryIndexAction, batchSize?: number, confirm?: boolean, budgetMiB?: number) {
  if (!['start', 'pause', 'resume', 'pace', 'budget', 'rebuild', 'clear'].includes(action)) throw new AiError('invalid', '未知的索引操作', 422)
  if ((action === 'clear' || action === 'rebuild') && confirm !== true) throw new AiError('invalid', '请确认清除现有索引', 422)
  if (action === 'budget' && ![256, 1024, 4096, 16384, 65536].includes(budgetMiB ?? 0)) throw new AiError('invalid', '请选择有效的索引空间预算', 422)
  if (action === 'pace' && (batchSize === undefined || !Number.isInteger(batchSize) || batchSize < 1 || batchSize > 12))
    throw new AiError('invalid', '每批限定 1–12 章', 422)
  await withTx(db, async (query) => {
    await query("SET LOCAL lock_timeout='3s'")
    const state = (await first<Control>({ query }, 'SELECT * FROM library_search_control FOR UPDATE'))!
    if (action === 'budget') return void (await query('UPDATE library_search_control SET budget_mib=$1', [budgetMiB]))
    if (action === 'pace') return void (await query('UPDATE library_search_control SET batch_size=$1', [batchSize]))
    if (action === 'pause' || action === 'resume') {
      if (!state.enabled) throw new AiError('conflict', '请先开启索引', 409)
      await query("UPDATE library_search_control SET paused=$1,failure=''", [action === 'pause'])
      return
    }
    if (action === 'start' && state.enabled) return
    // Drain writes begun before opt-in. A late commit behind the cursor must not escape both paths.
    await query('LOCK TABLE chapters, novel_story_memory_chapters IN SHARE MODE')
    if (action === 'clear' || action === 'rebuild') await query('TRUNCATE library_search_passages,library_search_chapters,library_search_queue')
    await query("UPDATE library_search_control SET enabled=$1,scanning=$1,paused=false,cursor_id=NULL,version=$2,last_tick=0,failure=''", [
      action !== 'clear',
      INDEX_VERSION,
    ])
  })
}

async function indexChapter(tx: DbClient, id: string) {
  // Match lock order of a chapter writer. New ledger changes after the claim requeue at commit.
  if (!(await first(tx, 'SELECT id FROM chapters WHERE id=$1 FOR SHARE', [id]))) return
  await tx.query('DELETE FROM library_search_queue WHERE chapter_id=$1', [id])
  const row = await first<{ id: string; novel_id: string; write_revision: string; content: string | null; memory: string | null }>(
    tx,
    `
 SELECT c.id,c.novel_id,c.write_revision::text,
  CASE WHEN octet_length(c.content)<=$2 THEN c.content END content,
  CASE WHEN octet_length(m.payload_json)<=131072 THEN m.payload_json END memory
 FROM chapters c LEFT JOIN novel_story_memory_chapters m ON m.chapter_id=c.id AND m.novel_id=c.novel_id
 WHERE c.id=$1`,
    [id, MAX_BYTES],
  )
  if (!row) return
  const names = ledgerNames(row.memory)
  // Replace one chapter and its segments atomically. Never materialize a second copy of the library text.
  await tx.query('DELETE FROM library_search_chapters WHERE chapter_id=$1', [id])
  await tx.query(
    `INSERT INTO library_search_chapters(chapter_id,novel_id,revision,version,skipped,indexed_at)
 VALUES($1,$2,$3,$4,$5,$6)`,
    [id, row.novel_id, row.write_revision, INDEX_VERSION, row.content === null, Date.now()],
  )
  if (!row.content) return
  const entries = chunks(row.content).map(({ offset, text }) => ({ offset, terms: grams(text), features: passageFeatures(text), names: peopleIn(text, names) }))
  if (entries.length)
    await tx.query(
      `INSERT INTO library_search_passages(chapter_id,start_pos,terms,features,names)
 SELECT $1,x."offset",x.terms,x.features,x.names FROM jsonb_to_recordset($2::jsonb)
 AS x("offset" int,terms int[], features text[],names text[])`,
      [id, JSON.stringify(entries)],
    )
}

// Only one process takes a batch. A crash rolls back the cursor and the queue claim together.
export async function runLibraryIndexBatch(db: Db) {
  return withTx(db, async (query) => {
    const tx = { query }
    const state = await first<Control>(
      tx,
      `SELECT * FROM library_search_control WHERE enabled AND NOT paused AND version=$1
    AND (scanning OR EXISTS(SELECT FROM library_search_queue)) FOR UPDATE SKIP LOCKED`,
      [INDEX_VERSION],
    )
    if (!state) return 0
    await query("SET LOCAL lock_timeout='1500ms'")
    await query("SET LOCAL statement_timeout='5s'")
    const usage = await first<{ bytes: number }>(tx, `SELECT ${sizeSql} bytes`)
    if (usage && usage.bytes >= state.budget_mib * 1048576) {
      await query("UPDATE library_search_control SET paused=true,failure='已达到索引空间预算。请先核对磁盘余量，调整预算后继续，或停用并清理。'")
      return 0
    }
    const limit = state.batch_size
    const live = !state.scanning ? limit : limit === 1 ? Number(state.prefer_queue) : Math.floor(limit / 2)
    const queue = await all<{ chapter_id: string }>(tx, 'SELECT chapter_id FROM library_search_queue ORDER BY queued_at,chapter_id LIMIT $1', [live])
    const ids = new Set(queue.map((r) => r.chapter_id))
    if (state.scanning) {
      const take = limit - ids.size
      if (take > 0) {
        const page = await all<{ id: string }>(tx, 'SELECT id FROM chapters WHERE ($1::text IS NULL OR id>$1) ORDER BY id LIMIT $2', [state.cursor_id, take])
        for (const row of page) ids.add(row.id)
        await query('UPDATE library_search_control SET cursor_id=$1,scanning=$2', [page.at(-1)?.id ?? state.cursor_id, page.length === take])
      }
      if (limit === 1) await query('UPDATE library_search_control SET prefer_queue=NOT prefer_queue')
    }
    for (const id of [...ids].sort()) {
      await indexChapter(tx, id)
      await setImmediate()
    }
    await query('UPDATE library_search_control SET last_tick=$1', [Date.now()])
    return ids.size
  })
}

export async function libraryIndexTick(db: Db) {
  try {
    await runLibraryIndexBatch(db)
  } catch (error) {
    // Normal contention with writers is transient. The next tick retries the rolled-back batch.
    if (error && typeof error === 'object' && 'code' in error && ['55P03', '40P01', '40001'].includes(String(error.code))) return
    // Back off on failures without storing SQL, book contents or error payloads.
    await db.query("UPDATE library_search_control SET paused=true,failure='索引批次未完成，已回滚。检查资源后可继续。' WHERE enabled AND NOT paused")
  }
}
