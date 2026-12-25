import { notifyFollowupReaders } from './notification-followups'
import { appendFollowupTrace } from './followup-trace'
import { getFollowupPaths, recordPrimaryFollowupPath } from './followup-path'
import { getPendingChapterCounts } from './novel-update-summary'
import type { Db } from '../db/pool'
import { all, first, withTx } from '../db/query'
import { newId } from './auth'
import { applyFollowupDefaults, hasFollowupSource } from './novel-followup-defaults'
import { presetForUrl } from './scraper/presets'
import { adapterForUrl, assertSourceAvailable, followupBlockMessage, followupBlockSql, isSourceUnavailable, SourceSessionError, SOURCE_UNAVAILABLE } from './scraper/sources'

interface FollowupRow {
  novel_id: string
  enabled: boolean
  user_configured: boolean
  interval_hours: number
  next_check_at: number
  checked_at: number
  last_job_id: string
  result: string
  message: string
  added_count: number
  empty_checks: number
  failures: number
}
const terminal = ['completed', 'partial', 'failed', 'cancelled']

export async function getFollowup(db: Db, novelId: string) {
  await applyFollowupDefaults(db, novelId)
  const novel = await first<{ status: string; chapter_count: number; remote_chapter_count: number; author: string }>(
    db,
    'SELECT status,chapter_count,remote_chapter_count,author FROM novels WHERE id=$1',
    [novelId],
  )
  if (!novel) return null
  const row = await first<FollowupRow>(db, 'SELECT * FROM novel_followups WHERE novel_id=$1', [novelId])
  const config = await first<{ source_url: string; selectors: string; encoding: string }>(
    db,
    'SELECT source_url,selectors,encoding FROM scrape_configs WHERE novel_id=$1',
    [novelId],
  )
  const imported = await first<{ source_label: string }>(
    db,
    `SELECT source_label FROM book_import_runs WHERE target_novel_id=$1 AND source_type='file'
     AND status IN ('applied','partial') ORDER BY applied_at DESC LIMIT 1`,
    [novelId],
  )
  const active = await first<{ id: string; step: string }>(
    db,
    `SELECT id,step FROM scrape_jobs WHERE novel_id=$1
    AND status NOT IN ('completed','partial','failed','cancelled') LIMIT 1`,
    [novelId],
  )
  const [backup, paths] = await Promise.all([
    first<{ name: string }>(db, `SELECT s.name FROM supplementary_bindings b JOIN supplementary_sources s ON s.id=b.source_id
      WHERE b.novel_id=$1 AND b.update_mode='backup'`, [novelId]),
    getFollowupPaths(db, novelId),
  ])
  const backupRunning = paths.some(path => path.backup.status === 'waiting' || path.backup.status === 'checking')
  const blocked = config ? followupBlockSql('f') : null
  const reason = blocked ? (await first<{ reason: string }>(db,
    `SELECT ${blocked} AS reason FROM novel_followups f WHERE f.novel_id=$1`, [novelId]))?.reason || '' : ''
  return {
    chapterCount: novel.chapter_count,
    author: novel.author,
    remoteChapterCount: novel.remote_chapter_count,
    enabled: row?.enabled || false,
    intervalHours: row?.interval_hours || 6,
    nextCheckAt: (!reason || backup) && row?.enabled && (novel.status === 'ongoing' || row.user_configured) ? Number(row.next_check_at) : 0,
    checkedAt: Number(row?.checked_at || 0),
    result: active ? 'running' : reason && row?.enabled ? 'failed' : row?.result || 'idle',
    message: active ? active.step || '正在检查目录并抓取新章节…' : reason && row?.enabled ? followupBlockMessage(reason, row?.message) : row?.message || '',
    addedCount: row?.added_count || 0,
    failures: row?.failures || 0,
    ...(reason && row?.enabled && !active ? { blockedReason: reason } : {}),
    sourceUrl: config?.source_url || '',
    selectors: config?.selectors || '{}',
    encoding: config?.encoding || 'utf-8',
    importSourceLabel: imported?.source_label || '',
    jobId: active?.id || row?.last_job_id || '',
    hasConfig: hasFollowupSource(config?.source_url ?? null, config?.selectors ?? null),
    ...(await getPendingChapterCounts(db, [novelId])).get(novelId),
    ongoing: novel.status === 'ongoing',
    backupLabel: backup?.name || '',
    backupRunning,
    hasChapterOrigins: true,
    paths,
  }
}

/** 只绑定正文抓取配置；开启追更由用户另行保存，不修改作品信息或参考目录。 */
export async function bindFollowupSource(db: Db, novelId: string, rawUrl: string, customSelectors?: unknown, customEncoding?: unknown) {
  let url: URL
  try {
    url = new URL(rawUrl.trim())
  } catch {
    throw new Error('请填写有效的网页来源地址')
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.length > 2048)
    throw new Error('请填写有效的 HTTP 或 HTTPS 网页来源地址')
  if (customEncoding !== undefined && (typeof customEncoding !== 'string' || !/^[a-zA-Z0-9_-]{1,32}$/.test(customEncoding)))
    throw new Error('请填写有效的网页编码')
  assertSourceAvailable(url.href)
  const preset = presetForUrl(url.href)
  const selectors = customSelectors ?? preset?.selectors
  if (
    !selectors ||
    typeof selectors !== 'object' ||
    Array.isArray(selectors) ||
    Object.values(selectors).some((value) => typeof value !== 'string' || value.length > 4000) ||
    JSON.stringify(selectors).length > 16000 ||
    !hasFollowupSource(url.href, JSON.stringify(selectors))
  ) {
    throw new Error('此站点暂无内置规则，请在高级配置中填写目录和正文选择器')
  }
  const sourceUrl = preset?.urlTransform ? preset.urlTransform(url.href) : url.href
  await withTx(db, async (q) => {
    if (!(await q('SELECT id FROM novels WHERE id=$1 FOR UPDATE', [novelId])).rows.length) throw new Error('小说不存在')
    if ((await q(`SELECT id FROM scrape_jobs WHERE novel_id=$1 AND status NOT IN ('completed','partial','failed','cancelled') LIMIT 1`, [novelId])).rows.length)
      throw new Error('网页更新正在执行，请完成后再调整来源')
    await q(
      `INSERT INTO scrape_configs(novel_id,source_url,selectors,encoding,updated_at) VALUES($1,$2,$3,$4,$5)
      ON CONFLICT(novel_id) DO UPDATE SET source_url=$2,selectors=$3,encoding=$4,updated_at=$5`,
      [novelId, sourceUrl, JSON.stringify(selectors), customEncoding || preset?.encoding || 'utf-8', Date.now()],
    )
    await q(
      `INSERT INTO novel_followups(novel_id,enabled,next_check_at,user_configured) VALUES($1,FALSE,0,TRUE)
      ON CONFLICT(novel_id) DO UPDATE SET enabled=FALSE,next_check_at=0,user_configured=TRUE,
        checked_at=0,last_job_id='',result='idle',message='',added_count=0,empty_checks=0,failures=0`,
      [novelId],
    )
    // 原来源的目录快照不能作为新配置的待入库数量或权限检查结果。
    await q('UPDATE novels SET source_chapter_snapshot=NULL,remote_chapter_count=0 WHERE id=$1', [novelId])
    await q(`UPDATE followup_backup_runs SET outcome='{"status":"skipped","message":"网页来源已调整"}' WHERE novel_id=$1 AND outcome IS NULL`, [novelId])
  })
}

export async function saveFollowup(db: Db, novelId: string, enabled: boolean, hours: number) {
  if (![1, 3, 6, 12, 24].includes(hours)) throw new Error('检查频率无效')
  const state = await getFollowup(db, novelId)
  if (!state) throw new Error('小说不存在')
  if (enabled && !state.hasConfig) throw new Error('只有已配置有效来源的小说可以开启自动追更')
  await withTx(db, async q => {
    if (!(await q('SELECT id FROM novels WHERE id=$1 FOR UPDATE', [novelId])).rows.length) throw new Error('小说不存在')
    if (enabled && (await q("SELECT id FROM supplementary_bindings WHERE novel_id=$1 AND update_mode='append'", [novelId])).rows.length)
      throw new Error('本书已由附加源自动追加，请先在附加文件中调整更新模式')
    await q(
      `INSERT INTO novel_followups (novel_id,enabled,interval_hours,next_check_at,user_configured) VALUES ($1,$2,$3,$4,TRUE)
      ON CONFLICT (novel_id) DO UPDATE SET enabled=$2,interval_hours=$3,next_check_at=$4,user_configured=TRUE`,
      [novelId, enabled, hours, enabled ? Date.now() + hours * 3600000 : 0],
    )
  })
}

/** 小说行锁序列化手动和定时更新，任务创建与下次调度在同一事务提交。 */
export async function enqueueFollowup(db: Db, novelId: string, dueOnly = false) {
  return withTx(db, async (q) => {
    const novel = (await q<{ status: string }>('SELECT status FROM novels WHERE id=$1 FOR UPDATE', [novelId])).rows[0]
    if (!novel) throw new Error('小说不存在')
    const now = Date.now()
    if (dueOnly) {
      const follow = (await q<FollowupRow>('SELECT * FROM novel_followups WHERE novel_id=$1', [novelId])).rows[0]
      if (!follow?.enabled || (novel.status !== 'ongoing' && !follow.user_configured) || Number(follow.next_check_at) > now)
        return { jobId: '', started: false }
    }
    const active = (
      await q<{ id: string }>(`SELECT id FROM scrape_jobs WHERE novel_id=$1 AND status NOT IN ('completed','partial','failed','cancelled') LIMIT 1`, [novelId])
    ).rows[0]
    if (active) return { jobId: active.id, started: false }
    const inProgress = (await q<{ job_id: string }>('SELECT job_id FROM followup_backup_runs WHERE novel_id=$1 AND outcome IS NULL LIMIT 1', [novelId])).rows[0]
    if (inProgress) return { jobId: inProgress.job_id, started: false }
    const backup = (await q<{ id: string; name: string }>(`SELECT b.id,s.name FROM supplementary_bindings b
      JOIN supplementary_sources s ON s.id=b.source_id WHERE b.novel_id=$1 AND b.update_mode='backup'`, [novelId])).rows[0]
    const cfg = (await q<{ selectors: string; source_url: string }>('SELECT selectors,source_url FROM scrape_configs WHERE novel_id=$1', [novelId])).rows[0]
    if (!cfg) throw new Error('未找到该小说的爬虫配置，请先配置爬虫')
    const selectors = JSON.parse(cfg.selectors)
    const unavailable = isSourceUnavailable(cfg.source_url, selectors?.chapterList)
    const followup = adapterForUrl(cfg.source_url)?.followup
    const sessionBlocked = !unavailable && followup && await followup.isBlocked({ query: q })
    const blocked = unavailable ? SOURCE_UNAVAILABLE : sessionBlocked ? followup.message() : ''
    if (blocked && !backup) {
      if (dueOnly) return { jobId: '', started: false }
      if (sessionBlocked) throw new SourceSessionError(blocked)
      throw new Error(blocked)
    }
    if (!selectors.chapterList || !selectors.chapterContent) throw new Error('爬虫配置缺少目录或正文选择器')
    const jobId = newId('upd')
    await q(`INSERT INTO scrape_jobs (id,novel_id,status,update_mode,started_at,updated_at,followup_worker,error)
      VALUES ($1,$2,$4,1,$3,$3,true,$5)`, [jobId, novelId, now, blocked ? 'failed' : 'starting', blocked || null])
    await appendFollowupTrace({ query: q }, jobId, 'queued', { trigger: dueOnly ? 'scheduled' : 'manual' })
    if (backup) await q(`INSERT INTO followup_backup_runs(job_id,novel_id,binding_id,primary_label,backup_label,created_at,manual)
      VALUES ($1,$2,$3,$4,$5,$6,$7)`, [jobId, novelId, backup.id, new URL(cfg.source_url).hostname, backup.name, now, !dueOnly])
    await q(
      `INSERT INTO novel_followups (novel_id,last_job_id,result,message,next_check_at)
      VALUES ($1,$2,'running','正在检查目录并抓取新章节…',$3)
      ON CONFLICT (novel_id) DO UPDATE SET last_job_id=$2,result='running',message='正在检查目录并抓取新章节…',
      next_check_at=CASE WHEN novel_followups.enabled THEN $3::bigint + novel_followups.interval_hours * 3600000::bigint ELSE 0 END`,
      [novelId, jobId, now],
    )
    return { jobId, started: true }
  })
}

export function followupDelay(hours: number, emptyChecks: number, failures: number) {
  // 连续无更新后逐步降频，最长七天；错误重试从十五分钟开始退避。
  return failures > 0
    ? Math.min(hours * 3600000, 900000 * 2 ** Math.min(failures - 1, 6))
    : Math.min(7 * 86400000, hours * 3600000 * 2 ** Math.min(Math.floor(emptyChecks / 7), 5))
}

export async function finishFollowup(db: Db, jobId: string) {
  const job = await first<{ status: string; chapter_count: number; error: string; step: string }>(
    db,
    'SELECT status,chapter_count,error,step FROM scrape_jobs WHERE id=$1',
    [jobId],
  )
  if (!job || !terminal.includes(job.status)) return
  await withTx(db, async (q) => {
    const row = (await q<FollowupRow>("SELECT * FROM novel_followups WHERE last_job_id=$1 AND result='running' FOR UPDATE", [jobId])).rows[0]
    if (!row) return
    const added = Number(job.chapter_count || 0)
    const failed = job.status === 'failed' || job.status === 'partial'
    const cancelled = job.status === 'cancelled'
    const failures = failed ? row.failures + 1 : 0
    const empty = failed || cancelled ? row.empty_checks : added ? 0 : row.empty_checks + 1
    const pending = (await getPendingChapterCounts({ query: q }, [row.novel_id])).get(row.novel_id)
    const protectedCount = pending?.pendingProtectedChapterCount || 0
    const protectionOnly = protectedCount > 0 && protectedCount === pending?.pendingChapterCount
    const unresolved = !failed && !cancelled && !added && (pending?.pendingChapterCount || 0) > 0
    const result =
      unresolved && !protectionOnly
        ? 'pending'
        : !failed && !cancelled && !added && protectionOnly
          ? 'protected'
          : failed
            ? job.status
            : cancelled
              ? 'cancelled'
              : added
                ? 'updated'
                : 'no_change'
    const message =
      unresolved && !protectionOnly
        ? `仍有 ${pending?.pendingChapterCount} 章待更新，保护状态待检查`
        : !failed && !cancelled && !added && protectionOnly
          ? `仍有 ${protectedCount} 章受保护，请确认账号或购买权限`
          : failed
            ? job.error || job.step || '更新失败'
            : cancelled
              ? '更新已取消'
              : added
                ? `已新增 ${added} 章`
                : '暂无新章'
    const now = Date.now()
    const reason = (await q<{ reason: string }>(
      `SELECT ${followupBlockSql('f')} AS reason FROM novel_followups f WHERE f.novel_id=$1`, [row.novel_id],
    )).rows[0]?.reason
    // 旧请求返回时管理员可能已经重新登录；让新会话下一轮即可检查。
    const config = (await q<{ source_url: string }>('SELECT source_url FROM scrape_configs WHERE novel_id=$1', [row.novel_id])).rows[0]
    const sessionMessage = config ? adapterForUrl(config.source_url)?.followup?.message() : undefined
    const backup = (await q("SELECT id FROM supplementary_bindings WHERE novel_id=$1 AND update_mode='backup'", [row.novel_id])).rows.length > 0
    const nextCheck = reason ? (backup ? now + row.interval_hours * 3600000 : 0)
      : failed && sessionMessage && message.includes(sessionMessage) ? now : now + followupDelay(row.interval_hours, empty, failures)
    await q(
      `UPDATE novel_followups SET result=$2,message=$3,added_count=$4,checked_at=$5,empty_checks=$6,failures=$7,
      next_check_at=CASE WHEN enabled THEN $8::bigint ELSE 0 END WHERE novel_id=$1`,
      [row.novel_id, result, message, added, now, empty, failures, nextCheck],
    )
    await appendFollowupTrace({ query: q }, jobId, 'finished', { result, jobStatus: job.status, added })
    await recordPrimaryFollowupPath({ query: q }, jobId)
    await notifyFollowupReaders(q, row.novel_id, jobId, now)
  })
}

export async function runFollowupTick(db: Db, onEnqueued?: (jobId: string) => void) {
  await applyFollowupDefaults(db)
  // 进程中断后只回收长期没有心跳的追更任务；未完成抓取下次按章节链接补齐。
  await db.query(
    `UPDATE scrape_jobs SET status='failed',error='更新任务长时间无进度，稍后自动重试',updated_at=$1
    WHERE NOT followup_worker AND status NOT IN ('completed','partial','failed','cancelled') AND updated_at<$2
    AND id IN (SELECT last_job_id FROM novel_followups WHERE result='running')`,
    [Date.now(), Date.now() - 30 * 60000],
  )
  await db.query(
    `UPDATE novel_followups SET result='failed',message='更新任务记录已清理，请重新检查',checked_at=$1,
    next_check_at=CASE WHEN enabled THEN $1::bigint + 3600000 ELSE 0 END
    WHERE result='running' AND NOT EXISTS (SELECT 1 FROM scrape_jobs WHERE id=last_job_id)`,
    [Date.now()],
  )
  await db.query(`UPDATE followup_backup_runs p
    SET primary_result='{"status":"failed","message":"网页任务已清理","addedCount":0,"chapters":[]}',
      outcome='{"status":"skipped","message":"网页任务未完成，请重新检查"}'
    WHERE p.primary_result IS NULL AND p.outcome IS NULL AND NOT EXISTS(SELECT 1 FROM scrape_jobs j WHERE j.id=p.job_id)`)
  const unfinished = await all<{ last_job_id: string }>(db, "SELECT last_job_id FROM novel_followups WHERE result='running'")
  for (const row of unfinished) await finishFollowup(db, row.last_job_id)
  const active = await first<{ count: number }>(
    db,
    `SELECT COUNT(*)::integer AS count FROM scrape_jobs
    WHERE status NOT IN ('completed','partial','failed','cancelled') AND local_mode=0`,
  )
  const capacity = Math.max(0, 3 - Number(active?.count || 0))
  if (!capacity) return
  const due = await all<{ novel_id: string }>(
    db,
    `SELECT f.novel_id FROM novel_followups f JOIN novels n ON n.id=f.novel_id
    WHERE f.enabled AND (n.status='ongoing' OR f.user_configured) AND f.next_check_at<=$1
    AND (${followupBlockSql('f')} = '' OR EXISTS (SELECT 1 FROM supplementary_bindings b WHERE b.novel_id=f.novel_id AND b.update_mode='backup'))
    AND NOT EXISTS (SELECT 1 FROM followup_backup_runs p WHERE p.novel_id=f.novel_id AND p.outcome IS NULL)
    AND NOT EXISTS (SELECT 1 FROM scrape_jobs j WHERE j.novel_id=f.novel_id AND j.status NOT IN ('completed','partial','failed','cancelled'))
    ORDER BY f.next_check_at LIMIT $2`,
    [Date.now(), capacity],
  )
  for (const row of due) {
    try {
      const result = await enqueueFollowup(db, row.novel_id, true)
      if (result.started) onEnqueued?.(result.jobId)
    } catch (err) {
      await db.query(`UPDATE novel_followups SET result='failed',message=$2,checked_at=$3,next_check_at=$4 WHERE novel_id=$1`, [
        row.novel_id,
        (err as Error).message,
        Date.now(),
        Date.now() + 3600000,
      ])
    }
  }
}
