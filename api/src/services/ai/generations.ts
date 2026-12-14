import { draftRepetitionWarning } from './draft-repetition'
import { chapterEventWarnings } from './chapter-events'
import { recordWritingEdit } from './writing-edit-samples'
/**
 * AI 生成产物存取 —— ai_generations 既是审核队列也是缓存：
 * 同一 (kind, chapter_id, params) 的已发布产物直接复用，不重复烧钱。
 * params_json 参与命中判断，因此换模型或改提示词版本会自然失效重算。
 */
import { createHash } from 'node:crypto'
import { assessWritingQuality, type WritingQualityReport } from '@shared/ai-writing-quality'
import type { Db, DbClient } from '../../db/pool'
import { all, first, run, withTx } from '../../db/query'
import { newId } from '../auth'
import type { GenerationAssociation, GenerationBookSnapshot } from '@shared/ai-generation-association'
import { captureBookSnapshot, generationAssociation, readBookSnapshot } from './generation-book-snapshot'

/** 删除/发布撤销窗口（毫秒）：10 秒内可通过 restore/unpublish 恢复。 */
export const UNDO_WINDOW_MS = 10_000

export type GenerationKind = 'continue' | 'summary' | 'dialogue' | 'catchup' | 'write_outline' | 'write_chapter'
export type GenerationStatus = 'draft' | 'published' | 'rejected'

export interface GenerationRow {
  id: string
  novel_id: string
  chapter_id: string
  kind: string
  model: string
  params_json: string
  prompt: string
  result: string
  status: string
  created_by: string
  created_at: number
  deleted_at?: number
  book_snapshot_json?: string
  association_revision?: number
  association_history_json?: GenerationAssociation['history']
}

export function latestPublishedChapter(db: DbClient, novelId: string) {
  return first<{ id: string; title: string; sort_order: number }>(db,
    'SELECT id,title,sort_order FROM chapters WHERE novel_id=$1 ORDER BY sort_order DESC,id DESC LIMIT 1', [novelId])
}

export interface Generation {
  id: string
  novelId: string
  chapterId: string
  kind: string
  model: string
  result: string
  status: string
  createdAt: number
  quality?: WritingQualityReport
}

/** Recompute current-body warnings after edits; keep original upstream termination as audit data. */
export function generationWritingQuality(kind: string, result: string, paramsJson: string): WritingQualityReport | undefined {
  if (kind !== 'continue' && kind !== 'write_chapter') return undefined
  let params: Record<string, unknown> = {}
  try {
    params = JSON.parse(paramsJson || '{}') || {}
  } catch {
    /* Legacy records may lack valid metadata. */
  }
  const raw = params.writingQuality
  const audit = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const boundary = params.chapterBoundaryTruncation
  const quality = assessWritingQuality({
    text: result,
    targetWords: typeof params.targetWords === 'number' ? params.targetWords : 0,
    minimumWords: typeof params.minimumWords === 'number' ? params.minimumWords : undefined,
    finishReason: typeof audit.finishReason === 'string' ? audit.finishReason : '',
    upstreamIncomplete: audit.upstreamIncomplete === true,
    editedSinceGeneration: typeof audit.originalRevision === 'string' && audit.originalRevision !== generationContentRevision(result),
    titleNeedsReview: audit.titleNeedsReview === true,
    repeatedOpening: audit.repeatedOpening === true,
    repeatedPhrase: typeof audit.repeatedPhrase === 'string' ? audit.repeatedPhrase.slice(0, 80) : undefined,
    largeBoundaryTruncation: !!boundary && typeof boundary === 'object' && (boundary as Record<string, unknown>).large === true,
  })
  quality.warnings.push(...chapterEventWarnings(result, params.agentChapterPlan))
  const repetition = draftRepetitionWarning(result)
  if (repetition) quality.warnings.push(repetition)
  return quality
}

export function rowToGeneration(row: GenerationRow): Generation {
  const quality = generationWritingQuality(row.kind, row.result, row.params_json)
  return {
    id: String(row.id),
    novelId: String(row.novel_id || ''),
    chapterId: String(row.chapter_id || ''),
    kind: String(row.kind || ''),
    model: String(row.model || ''),
    result: String(row.result || ''),
    status: String(row.status || ''),
    createdAt: Number(row.created_at) || 0,
    ...(quality ? { quality } : {}),
  }
}

/** 缓存键：字段顺序固定，保证同一组参数序列化结果稳定可比。prompt 指纹用于提示词变更时自然失效。 */
export function cacheKey(params: { version: number; model: string; prompt?: string }): string {
  return JSON.stringify({ version: params.version, model: params.model, ...(params.prompt ? { prompt: params.prompt } : {}) })
}

export async function findPublished(db: Db, kind: GenerationKind, chapterId: string, paramsJson: string): Promise<Generation | undefined> {
  const row = await first<GenerationRow>(
    db,
    `SELECT * FROM ai_generations
     WHERE kind = $1 AND chapter_id = $2 AND status = 'published' AND params_json = $3 AND deleted_at = 0
     ORDER BY created_at DESC LIMIT 1`,
    [kind, chapterId, paramsJson],
  )
  return row ? rowToGeneration(row) : undefined
}

export interface SaveGenerationInput {
  bookSnapshot?: GenerationBookSnapshot
  novelId: string
  chapterId: string
  kind: GenerationKind
  model: string
  paramsJson: string
  prompt: string
  result: string
  status: GenerationStatus
  createdBy: string
}

export async function saveGeneration(db: DbClient, input: SaveGenerationInput): Promise<Generation> {
  const id = newId('aigen')
  const createdAt = Date.now()
  const snapshot = input.bookSnapshot || await captureBookSnapshot(db, input.novelId || '', input.paramsJson, input.chapterId)
  await run(
    db,
    `INSERT INTO ai_generations (id, novel_id, chapter_id, kind, model, params_json, prompt, result, status, created_by, created_at, book_snapshot_json)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [
      id,
      input.novelId || '',
      input.chapterId || '',
      input.kind,
      input.model || '',
      input.paramsJson || '{}',
      input.prompt || '',
      input.result || '',
      input.status,
      input.createdBy || '',
      createdAt,
      JSON.stringify(snapshot),
    ],
  )
  const quality = generationWritingQuality(input.kind, input.result, input.paramsJson)
  return {
    id,
    novelId: input.novelId || '',
    chapterId: input.chapterId || '',
    kind: input.kind,
    model: input.model || '',
    result: input.result || '',
    status: input.status,
    createdAt,
    ...(quality ? { quality } : {}),
  }
}

/** 管理端列表：按状态与时间倒序。 */
export async function listGenerations(db: Db, opts: { status?: string; limit?: number } = {}): Promise<Generation[]> {
  const limit = Math.min(Math.max(Math.trunc(opts.limit || 50), 1), 200)
  const rows = opts.status
    ? await all<GenerationRow>(db, 'SELECT * FROM ai_generations WHERE status = $1 AND deleted_at = 0 ORDER BY created_at DESC LIMIT $2', [opts.status, limit])
    : await all<GenerationRow>(db, 'SELECT * FROM ai_generations WHERE deleted_at = 0 ORDER BY created_at DESC LIMIT $1', [limit])
  return rows.map(rowToGeneration)
}

export interface GenerationDetail extends Generation {
  association: GenerationAssociation
  /** 续写时选定的情节，与生成正文及完整提示词分开。 */
  plotDirection?: string
  novelTitle: string
  chapterTitle: string
  batchId: string
  batchIndex: number
  batchCount: number
  /** 续写时从 AI 输出解析出的章节标题（params_json.draftTitle），供发布自动填充 */
  draftTitle: string
  prompt: string
  /** 服务端实际存储正文的 SHA-256，用于改写应用的乐观并发校验。 */
  contentRevision: string
}

export function generationContentRevision(result: string): string {
  return createHash('sha256')
    .update(String(result || ''), 'utf8')
    .digest('hex')
}

function batchFields(paramsJson: string): { batchId: string; batchIndex: number; batchCount: number; draftTitle: string; plotDirection: string } {
  try {
    const params = JSON.parse(paramsJson) as Record<string, unknown>
    return {
      batchId: typeof params.batchId === 'string' ? params.batchId : '',
      batchIndex: Number(params.batchIndex) || 0,
      batchCount: Number(params.batchCount) || 0,
      draftTitle: typeof params.draftTitle === 'string' ? params.draftTitle : '',
      plotDirection: typeof params.plotDirection === 'string' ? params.plotDirection.trim() : '',
    }
  } catch {
    return { batchId: '', batchIndex: 0, batchCount: 0, draftTitle: '', plotDirection: '' }
  }
}

export interface BatchDraft extends Generation {
  batchIndex: number
  batchCount: number
}

export interface BatchResult extends BatchDraft {
  /** 结果状态保留 draft/published/rejected，供恢复时检查连续性。 */
  status: string
  /** 断点恢复需要知道某个编号是否被软删除；普通结果端点仍排除这些记录。 */
  deletedAt: number
}

/** 断点恢复：按 batchId 取该批次已生成的草稿（draft），按 batchIndex 升序，用于续写时跳过已生成章节。 */
export async function listBatchDrafts(db: Db, batchId: string): Promise<BatchDraft[]> {
  if (!batchId) return []
  const rows = await all<GenerationRow>(
    db,
    `SELECT * FROM ai_generations WHERE kind = 'continue' AND status = 'draft' AND deleted_at = 0 AND params_json LIKE $1 ORDER BY created_at ASC`,
    [`%"batchId":"${batchId}"%`],
  )
  return rows
    .map((row) => ({ ...rowToGeneration(row), ...batchFields(row.params_json) }))
    .filter((d) => d.batchId === batchId && d.batchIndex > 0)
    .sort((a, b) => a.batchIndex - b.batchIndex)
}

/** 断点恢复使用的完整批次结果：已发布章节也算已生成，拒绝态保留以便路由拒绝不确定恢复。 */
export async function listBatchResults(db: Db, batchId: string, opts: { includeDeleted?: boolean } = {}): Promise<BatchResult[]> {
  if (!batchId) return []
  const deletedFilter = opts.includeDeleted ? '' : ' AND deleted_at = 0'
  const rows = await all<GenerationRow>(
    db,
    `SELECT * FROM ai_generations
     WHERE kind = 'continue' AND status IN ('draft', 'published', 'rejected')${deletedFilter}
       AND params_json LIKE $1 ORDER BY created_at ASC, id ASC`,
    [`%\"batchId\":\"${batchId.replace(/[%_\\]/g, '\\$&')}\"%`],
  )
  return (
    rows
      .map((row) => ({ ...rowToGeneration(row), ...batchFields(row.params_json), deletedAt: Number(row.deleted_at) || 0 }))
      // 保留空结果与 rejected 记录：它们代表同批的不确定产物，恢复路由必须拒绝静默续跑。
      .filter((d) => d.batchId === batchId && d.batchIndex > 0)
      .sort((a, b) => a.batchIndex - b.batchIndex || a.createdAt - b.createdAt || a.id.localeCompare(b.id))
  )
}

/** 按任务精确关联生成结果；只接受 params_json 中解析后的 taskId，不能用时间接近猜测。 */
export async function listTaskGenerations(db: Db, taskId: string, novelId?: string): Promise<GenerationDetail[]> {
  if (!taskId) return []
  const rows = await all<GenerationRow & { novel_title: string; chapter_title: string }>(
    db,
    `SELECT g.*, COALESCE(n.title, '') AS novel_title, COALESCE(c.title, '') AS chapter_title
     FROM ai_generations g
     LEFT JOIN novels n ON n.id = g.novel_id
     LEFT JOIN chapters c ON c.id = g.chapter_id
     WHERE g.deleted_at = 0 AND g.generation_task_id = $1 ${novelId ? 'AND g.novel_id = $2' : ''}
     ORDER BY g.created_at ASC, g.id ASC`,
    novelId ? [taskId, novelId] : [taskId],
  )
  const items = rows
    .filter((row) => {
      try {
        const params = JSON.parse(row.params_json) as Record<string, unknown>
        return params.taskId === taskId
      } catch {
        return false
      }
    })
    .map((row) => ({
      ...rowToGeneration(row),
      association: generationAssociation(row),
      novelTitle: String(row.novel_title || ''),
      chapterTitle: String(row.chapter_title || ''),
      ...batchFields(row.params_json),
      prompt: String(row.prompt || ''),
      contentRevision: generationContentRevision(row.result),
    }))
  return items.sort((a, b) => {
    if (a.kind === 'continue' || b.kind === 'continue') return a.batchIndex - b.batchIndex || a.createdAt - b.createdAt || a.id.localeCompare(b.id)
    return a.createdAt - b.createdAt || a.id.localeCompare(b.id)
  })
}

/** 「已生成内容」管理列表：带小说/章节标题、行数与分页。 */
export async function listGenerationDetails(
  db: Db,
  opts: { q?: string; novelId?: string; kind?: string; kinds?: string[]; status?: string; limit?: number; offset?: number; groupBatches?: boolean; association?: string } = {},
): Promise<{ items: GenerationDetail[]; total: number }> {
  const limit = Math.min(Math.max(Math.trunc(opts.limit || 50), 1), 100)
  const offset = Math.max(Math.trunc(opts.offset || 0), 0)

  const conditions: string[] = []
  const params: unknown[] = []
  if (opts.association === 'missing') conditions.push("g.novel_id <> '' AND n.id IS NULL")
  if (opts.novelId) {
    params.push(opts.novelId)
    conditions.push(`g.novel_id = $${params.length}`)
  }
  if (opts.kind) {
    params.push(opts.kind)
    conditions.push(`g.kind = $${params.length}`)
  }
  if (opts.kinds?.length) {
    const placeholders = opts.kinds.map((kind) => {
      params.push(kind)
      return `$${params.length}`
    })
    conditions.push(`g.kind IN (${placeholders.join(', ')})`)
  }
  if (opts.status) {
    params.push(opts.status)
    conditions.push(`g.status = $${params.length}`)
  }
  const query = opts.q?.trim().slice(0, 100)
  if (query) {
    params.push(query)
    const parameter = `$${params.length}`
    // POSITION performs a literal search, so user-entered % and _ are not wildcards.
    conditions.push(
      `(POSITION(LOWER(${parameter}) IN LOWER(COALESCE(n.title, g.book_snapshot_json::jsonb->>'title', ''))) > 0 OR POSITION(LOWER(${parameter}) IN LOWER(COALESCE(c.title, ''))) > 0 OR POSITION(LOWER(${parameter}) IN LOWER(g.result)) > 0)`,
    )
  }
  conditions.push('g.deleted_at = 0')
  const where = `WHERE ${conditions.join(' AND ')}`

  // batchId 由 newId 生成，只含字母、数字、下划线与连字符。从 TEXT 中提取，
  // 避免旧记录的无效 params_json 在 JSON 强制转换时使整个目录无法读取。
  // 仅续写参与合并，独立产物使用不同前缀，防止 batchId 与记录 id 碰撞。
  const groupKey = `CASE WHEN g.kind = 'continue'
    AND NULLIF(SUBSTRING(g.params_json FROM '"batchId"[[:space:]]*:[[:space:]]*"([[:alnum:]_-]+)"'), '') IS NOT NULL
    THEN length(g.novel_id)::text || ':' || g.novel_id || ':batch:' || SUBSTRING(g.params_json FROM '"batchId"[[:space:]]*:[[:space:]]*"([[:alnum:]_-]+)"')
    ELSE 'item:' || g.id END`
  if (opts.groupBatches) {
    // 先筛选，再按合集分页；一页可以返回超过 limit 条章节，但只有 limit 个目录项。
    const matched = `WITH matched AS (
      SELECT g.*, COALESCE(n.title, '') AS novel_title, COALESCE(c.title, '') AS chapter_title,
        ${groupKey} AS directory_key
      FROM ai_generations g
      LEFT JOIN novels n ON n.id = g.novel_id
      LEFT JOIN chapters c ON c.id = g.chapter_id
      ${where}
    )`
    const rows = await all<GenerationRow & { novel_title: string; chapter_title: string }>(
      db,
      `${matched}, page_groups AS (
        SELECT directory_key, MAX(created_at) AS latest_at, MAX(id) AS latest_id
        FROM matched GROUP BY directory_key
        ORDER BY latest_at DESC, latest_id DESC, directory_key DESC
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}
      )
      SELECT m.* FROM matched m JOIN page_groups p USING (directory_key)
      ORDER BY p.latest_at DESC, p.latest_id DESC, p.directory_key DESC, m.created_at DESC, m.id DESC`,
      [...params, limit, offset],
    )
    const count = await first<{ total: number }>(db, `${matched} SELECT COUNT(DISTINCT directory_key)::int AS total FROM matched`, params)
    const directions = await continuationDirections(db, rows)
    return {
      items: rows.map((row) => ({
        ...rowToGeneration(row),
        association: generationAssociation(row),
        novelTitle: String(row.novel_title || ''),
        chapterTitle: String(row.chapter_title || ''),
        ...batchFields(row.params_json),
        plotDirection: directions.get(row.id) || '',
        prompt: String(row.prompt || ''),
        contentRevision: generationContentRevision(row.result),
      })),
      total: count?.total || 0,
    }
  }

  const rows = await all<GenerationRow & { novel_title: string; chapter_title: string }>(
    db,
    `SELECT g.*, COALESCE(n.title, '') AS novel_title, COALESCE(c.title, '') AS chapter_title
     FROM ai_generations g
     LEFT JOIN novels n ON n.id = g.novel_id
     LEFT JOIN chapters c ON c.id = g.chapter_id
     ${where}
     ORDER BY g.created_at DESC, g.id DESC
     LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, offset],
  )
  const totalRow = await first<{ total: number }>(
    db,
    `SELECT COUNT(*)::int AS total FROM ai_generations g LEFT JOIN novels n ON n.id = g.novel_id LEFT JOIN chapters c ON c.id = g.chapter_id ${where}`,
    params,
  )

  return {
    items: rows.map((r) => ({
      ...rowToGeneration(r),
      association: generationAssociation(r),
      novelTitle: String(r.novel_title || ''),
      chapterTitle: String(r.chapter_title || ''),
      ...batchFields(r.params_json),
      prompt: String(r.prompt || ''),
      contentRevision: generationContentRevision(r.result),
    })),
    total: totalRow?.total || 0,
  }
}

/** 旧产物从精确关联的任务恢复情节；缺 taskId 的老批次使用最早的同书续写任务。 */
async function continuationDirections(db: Db, rows: GenerationRow[]): Promise<Map<string, string>> {
  const directions = new Map<string, string>()
  const pending: Array<{ row: GenerationRow; taskId: string; batchId: string }> = []
  for (const row of rows) {
    if (row.kind !== 'continue') continue
    const fields = batchFields(row.params_json)
    if (fields.plotDirection) {
      directions.set(row.id, fields.plotDirection)
      continue
    }
    let taskId = ''
    try {
      const params = JSON.parse(row.params_json) as Record<string, unknown>
      taskId = typeof params.taskId === 'string' ? params.taskId : ''
    } catch {
      /* 无效旧元数据不猜测任务关联。 */
    }
    if (taskId || fields.batchId) pending.push({ row, taskId, batchId: fields.batchId })
  }
  if (!pending.length) return directions
  const tasks = await all<{ id: string; batch_id: string; novel_id: string; params: string }>(
    db,
    `SELECT id, batch_id, novel_id, params FROM ai_tasks
     WHERE kind = 'continue' AND (id = ANY($1::text[]) OR batch_id = ANY($2::text[]))
     ORDER BY created_at ASC, id ASC`,
    [[...new Set(pending.map((item) => item.taskId).filter(Boolean))], [...new Set(pending.map((item) => item.batchId).filter(Boolean))]],
  )
  for (const item of pending) {
    const originalNovelId = readBookSnapshot(item.row.book_snapshot_json, item.row.novel_id).novelId
    const task = tasks.find((task) => (task.novel_id === item.row.novel_id || task.novel_id === originalNovelId) && (item.taskId ? task.id === item.taskId : task.batch_id === item.batchId))
    if (!task) continue
    try {
      const request = JSON.parse(task.params) as Record<string, unknown>
      if (typeof request.instruction === 'string' && request.instruction.trim()) directions.set(item.row.id, request.instruction.trim())
    } catch {
      /* 不从任务 prompt 猜情节：该字段可能已被完整模型提示词覆盖。 */
    }
  }
  return directions
}

/** 软删除某条生成记录并顺带清理过期软删；返回是否真的标记成功。 */
export async function deleteGeneration(db: Db, id: string): Promise<boolean> {
  const affected = await run(db, 'UPDATE ai_generations SET deleted_at = $1 WHERE id = $2 AND deleted_at = 0', [Date.now(), id])
  await purgeExpiredDeletions(db)
  return affected > 0
}

/** 批量软删除：10 秒内可通过 restoreGenerations 撤销。 */
export async function deleteGenerations(db: Db, ids: string[]): Promise<number> {
  const uniqueIds = [...new Set(ids.map((id) => String(id).trim()).filter(Boolean))].slice(0, 500)
  if (!uniqueIds.length) return 0
  // $1 是删除时间戳，id 占位符从 $2 开始，避免与参数顺序冲突
  const placeholders = uniqueIds.map((_, index) => `$${index + 2}`).join(', ')
  const affected = await run(db, `UPDATE ai_generations SET deleted_at = $1 WHERE id IN (${placeholders}) AND deleted_at = 0`, [Date.now(), ...uniqueIds])
  await purgeExpiredDeletions(db)
  return affected
}

/** 撤销软删除：仅在 10 秒撤销窗口内的记录可恢复，返回恢复条数。 */
export async function restoreGenerations(db: Db, ids: string[]): Promise<number> {
  const uniqueIds = [...new Set(ids.map((id) => String(id).trim()).filter(Boolean))].slice(0, 500)
  if (!uniqueIds.length) return 0
  // $1 是撤销窗口截止时间，id 占位符从 $2 开始
  const placeholders = uniqueIds.map((_, index) => `$${index + 2}`).join(', ')
  const cutoff = Date.now() - UNDO_WINDOW_MS
  return run(db, `UPDATE ai_generations SET deleted_at = 0 WHERE id IN (${placeholders}) AND deleted_at > 0 AND deleted_at > $1`, [cutoff, ...uniqueIds])
}

/** 物理清理超过撤销窗口的软删记录，防止表无限膨胀；删除/恢复时顺带调用。 */
export async function purgeExpiredDeletions(db: Db): Promise<number> {
  const cutoff = Date.now() - UNDO_WINDOW_MS
  return run(db, 'DELETE FROM ai_generations WHERE deleted_at > 0 AND deleted_at <= $1', [cutoff])
}

export async function getGeneration(db: DbClient, id: string): Promise<GenerationRow | undefined> {
  return first<GenerationRow>(db, 'SELECT * FROM ai_generations WHERE id = $1', [id])
}

/**
 * 更新创作草稿正文。状态条件必须在 UPDATE 内完成：详情页读取到草稿后，
 * 另一请求可能已经发布或软删除了它，迟到的保存不能把已发布内容降回 draft。
 */
export async function updateGenerationResult(db: Db, id: string, result: string, actorUserId = ''): Promise<boolean> {
  if (actorUserId) return withTx(db, async query => {
    const scoped = { query }
    const row = await first<GenerationRow>(scoped, "SELECT * FROM ai_generations WHERE id=$1 AND status='draft' AND deleted_at=0 AND kind IN ('write_chapter','continue','write_outline') FOR UPDATE", [id])
    if (!row) return false
    await query('UPDATE ai_generations SET result=$1 WHERE id=$2', [result, id])
    if (row.kind !== 'write_outline') await recordWritingEdit(scoped, actorUserId, row.novel_id, id, row.result, result)
    return true
  })
  return (
    (await run(
      db,
      `UPDATE ai_generations
     SET result = $1
     WHERE id = $2
       AND status = 'draft'
       AND deleted_at = 0
       AND kind IN ('write_chapter', 'continue', 'write_outline')`,
      [result, id],
    )) > 0
  )
}

/** 读取一条未软删除的管理端生成详情，供发布结果核对和任务结果页复用。 */
export async function getGenerationDetail(db: Db, id: string): Promise<GenerationDetail | undefined> {
  const row = await first<GenerationRow & { novel_title: string; chapter_title: string }>(
    db,
    `SELECT g.*, COALESCE(n.title, '') AS novel_title, COALESCE(c.title, '') AS chapter_title
     FROM ai_generations g
     LEFT JOIN novels n ON n.id = g.novel_id
     LEFT JOIN chapters c ON c.id = g.chapter_id
     WHERE g.id = $1 AND g.deleted_at = 0`,
    [id],
  )
  if (!row) return undefined
  return {
    ...rowToGeneration(row),
    association: generationAssociation(row),
    novelTitle: String(row.novel_title || ''),
    chapterTitle: String(row.chapter_title || ''),
    ...batchFields(row.params_json),
    prompt: String(row.prompt || ''),
    contentRevision: generationContentRevision(row.result),
  }
}

/** 作废某章的缓存（重新生成 / 章节内容更新后调用）。 */
export async function invalidateChapter(db: Db, kind: GenerationKind, chapterId: string): Promise<number> {
  return run(db, `UPDATE ai_generations SET status = 'rejected' WHERE kind = $1 AND chapter_id = $2 AND status = 'published'`, [kind, chapterId])
}
