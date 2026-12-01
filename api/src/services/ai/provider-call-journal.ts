import { randomUUID } from 'node:crypto'
import type { Db, DbClient } from '../../db/pool'
import { all, first, withTx } from '../../db/query'
import { requestHash } from '../idempotency'
import { AiError } from './client'
import { recordUsage, type UsageRecord } from './usage'

type Operation = 'cover_inspect' | 'cover_edit'
const STALE_MS = 3 * 60_000
const RESPONSE_RETENTION_MS = 7 * 24 * 60 * 60_000

interface CallRow {
  id: string; request_hash: string; status: string; response: Record<string, unknown> | null
  response_bytes: Buffer | null; receipt: Record<string, unknown> | null; updated_at: number
}
interface CallScope {
  userId: string; novelId: string; operation: Operation; operationKey?: string
  payload: unknown; provider: string; model: string; generationType: string
  signal?: AbortSignal
}
type CallUsage = Omit<UsageRecord, 'usageId' | 'userId' | 'provider' | 'novelId' | 'generationType'>
export interface ProviderResponse {
  values: Record<string, unknown>
  bytes?: Uint8Array
  usage?: CallUsage
  unusable?: boolean
}

export async function runTrackedProviderCall<R extends Record<string, unknown>>(
  db: Db, scope: CallScope, dispatch: (observeUsage: (usage: CallUsage) => void) => Promise<ProviderResponse>,
  save: (tx: DbClient, response: Record<string, unknown>, bytes: Buffer | null) => Promise<R>,
): Promise<R & { callId: string }> {
  const { userId, novelId, operation, provider, model } = scope
  const key = scope.operationKey || randomUUID()
  const hash = requestHash({ novelId, payload: scope.payload })
  const now = Date.now()
  const inserted = await first<CallRow>(db, `INSERT INTO ai_provider_calls
    (id,user_id,novel_id,operation,operation_key,request_hash,provider,model,status,created_at,updated_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,'dispatching',$9,$9)
    ON CONFLICT(user_id,operation,operation_key) DO NOTHING RETURNING *`,
  [randomUUID(), userId, novelId, operation, key, hash, provider, model, now])
  const row = inserted ?? await first<CallRow>(db,
    'SELECT * FROM ai_provider_calls WHERE user_id=$1 AND operation=$2 AND operation_key=$3', [userId, operation, key])
  if (!row || row.request_hash !== hash) throw new AiError('conflict', '同一操作标识对应的参数已变化', 409)
  const audit = async (tx: DbClient, usage?: CallUsage) => {
    if (usage) await recordUsage(tx, { ...usage, usageId: row.id, userId, novelId, provider, generationType: scope.generationType })
  }
  const retriedBeforeSending = !inserted && row.status === 'not_sent' && await first(db,
    `UPDATE ai_provider_calls SET status='dispatching',provider=$1,model=$2,updated_at=$3 WHERE id=$4 AND status='not_sent' RETURNING id`,
  [provider, model, Date.now(), row.id])
  if (inserted || retriedBeforeSending) {
    let partial: CallUsage | undefined
    let result: ProviderResponse
    const abortedBeforeDispatch = scope.signal?.aborted === true
    try {
      if (abortedBeforeDispatch) throw new AiError('cancelled', '请求已取消，尚未发送上游', 409)
      result = await dispatch(usage => { partial = usage })
    } catch (error) {
      // Even a connection failure can occur after the server accepted the request.
      const notSent = abortedBeforeDispatch || error instanceof AiError && error.code === 'disabled' && error.status === 503
      const knownFailure = notSent || error instanceof AiError && ['disabled','invalid'].includes(error.code)
      await withTx(db, async query => {
        await query("UPDATE ai_provider_calls SET status=$1,updated_at=$2 WHERE id=$3 AND status='dispatching'",
          [notSent ? 'not_sent' : knownFailure ? 'failed' : 'uncertain', Date.now(), row.id])
        await audit({ query }, partial)
      })
      if (knownFailure) throw error
      throw new AiError('conflict', `上游调用结果待确认，原操作不会再次发送。调用编号 ${row.id}`, 409)
    }
    await withTx(db, async query => {
      await query(`UPDATE ai_provider_calls SET status=$1,response=$2::jsonb,response_bytes=$3,updated_at=$4
        WHERE id=$5 AND status='dispatching'`, [result.unusable ? 'failed' : 'received',
        result.unusable ? null : JSON.stringify(result.values), result.unusable ? null : result.bytes ?? null, Date.now(), row.id])
      await audit({ query }, result.usage ?? partial)
    })
  }
  return withTx(db, async query => {
    const tx = { query }
    const stored = await first<CallRow>(tx, 'SELECT * FROM ai_provider_calls WHERE id=$1 FOR UPDATE', [row.id])
    if (stored?.status === 'completed' && stored.receipt) return { ...stored.receipt as R, callId: row.id }
    if (stored?.status === 'received' && stored.response) {
      const receipt = await save(tx, stored.response, stored.response_bytes)
      await query(`UPDATE ai_provider_calls SET status='completed',response=NULL,response_bytes=NULL,receipt=$1::jsonb,
        updated_at=$2 WHERE id=$3`, [JSON.stringify(receipt), Date.now(), row.id])
      return { ...receipt, callId: row.id }
    }
    if (stored?.status === 'dispatching' && Number(stored.updated_at) > Date.now() - STALE_MS)
      throw new AiError('conflict', '相同操作正在等待上游响应', 409)
    if (stored?.status === 'failed') throw new AiError('upstream', `上游未返回可用结果。调用编号 ${row.id}`, 502)
    if (stored?.status === 'not_sent') throw new AiError('conflict', '尚未发送上游，可重试原操作', 409)
    throw new AiError('conflict', `上游调用结果待确认，原操作不会再次发送。调用编号 ${row.id}`, 409)
  })
}

export async function pruneProviderCallResponses(db: DbClient) {
  await db.query(`UPDATE ai_provider_calls SET status='failed',response=NULL,response_bytes=NULL WHERE status='received' AND updated_at<$1 AND id IN (
    SELECT id FROM ai_provider_calls WHERE status='received' AND updated_at<$1 ORDER BY updated_at LIMIT 50
  )`, [Date.now() - RESPONSE_RETENTION_MS])
}

export async function listProviderCalls(db: DbClient, userId: string, novelId: string) {
  return all(db, `SELECT c.id,c.operation,c.operation_key AS "operationKey",c.provider,COALESCE(NULLIF(u.model,''),c.model) AS model,
    CASE WHEN c.status='dispatching' AND c.updated_at<$3 THEN 'uncertain' ELSE c.status END AS status,
    CASE WHEN c.status='received' THEN 'retry_local_save'
         WHEN c.status='not_sent' THEN 'retry_before_dispatch'
         WHEN c.status='dispatching' AND c.updated_at>=$3 THEN 'wait'
         WHEN c.status='completed' THEN 'replay_receipt' ELSE 'review_before_new_call' END AS "nextAction",
    CASE WHEN c.status='not_sent' THEN 0 ELSE 1 END AS "dispatchAttempts",
    CASE WHEN u.cost_reported THEN u.cost_millicents::double precision ELSE NULL END AS "costMillicents",
    NULLIF(u.cost_currency,'') AS "costCurrency", NULLIF(u.upstream_request_id,'') AS "upstreamRequestId",
    c.created_at AS "createdAt"
    FROM ai_provider_calls c LEFT JOIN ai_usage u ON c.id=u.id
    WHERE c.user_id=$1 AND c.novel_id=$2 ORDER BY c.created_at DESC,c.id DESC LIMIT 30`,
  [userId, novelId, Date.now() - STALE_MS])
}
