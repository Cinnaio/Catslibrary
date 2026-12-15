import { libraryIndexTick } from './services/ai/library-index'
import { runSourceThoughtTick } from './services/source-thought-storage'
import { runNotificationTick } from './services/notification-push'
import { assertSuperAdministrator } from './services/account-security'
import { pruneImportSnapshots } from './services/book-import-state'
import { startFollowupWorker } from './services/followup-worker'
import { runSupplementaryTick } from './services/supplementary-source'
import { runFollowupBackupTick, runSupplementaryUpdateTick } from './services/supplementary-update'
import { scrapeAdapters } from './services/scraper/sources'
import { serve } from '@hono/node-server'
import { app } from './app'
import { loadConfig } from './config'
import { migrate } from './db/migrate'
import { getDb } from './db/pool'
import { getAiSettings } from './services/ai/settings'
import { AI_TASK_RECLAIM_INTERVAL_MS, claimInterruptedCoverPromptTask, failInterruptedAiTasks, pruneFinishedAiTasks, reclaimStaleAiTasks, updateAiTask } from './services/ai/tasks'
import { generateCoverPromptTask } from './services/ai/cover'
import { pruneProviderCallResponses } from './services/ai/provider-call-journal'
import { COVER_PROMPT_PIPELINE_VERSION } from './services/ai/cover-brief'
import { resolveStoredPipelineVersion } from './services/ai/prompt-version'
import { ensureRuntimeSalts } from './runtime-config'
import { pruneAdminOperationAudit } from './services/admin-operation-audit'
import { prefillUnknownContentRatings } from './services/content-rating'
import { createWebRoutes } from './routes/web'
import { runBackupTick } from './services/backups/worker'
import { maintenance } from './services/backups/store'
import { withBusinessActivity, requireBackupGate } from './middlewares/backup-maintenance'
import { stopBackupCommands } from './services/backups/process'
import { runMailTick, pruneSecurity } from './services/mail-worker'
import { reconcileDeliveryEvents } from './services/mail-webhook'
import { buildInfo } from './services/build-info'
import { refreshSourceRankings } from './services/source-rankings'

async function resumeInterruptedCoverPromptTasks() {
  const db = getDb()
  let resumed = 0
  // One upstream request at a time, at most ten claims per tick. Never claim work
  // in advance: its lease would expire while waiting behind a long generation.
  for (let attempt = 0; attempt < 10; attempt++) {
    const task = await claimInterruptedCoverPromptTask(db)
    if (!task) break
    let params: Record<string, any> | null = null
    try {
      params = task.params ? (JSON.parse(task.params) as Record<string, any>) : null
    } catch {
      params = null
    }
    const novelId = String(params?.novelId || task.novelId || '').trim()
    if (!params || !novelId) {
      await updateAiTask(db, task.id, { status: 'failed', step: '已中断', error: '任务缺少原始参数，无法恢复' })
      continue
    }
    const storedVersion = params.promptPipelineVersion
    const resolvedPipeline = resolveStoredPipelineVersion(storedVersion, COVER_PROMPT_PIPELINE_VERSION, 2)
    if (resolvedPipeline.error || !resolvedPipeline.version) {
      await updateAiTask(db, task.id, { status: 'failed', step: '已中断', error: resolvedPipeline.error || '提示词流水线版本无效' })
      continue
    }
    const promptPipelineVersion = resolvedPipeline.version
    resumed += 1
    await generateCoverPromptTask(db, {
      userId: task.userId,
      novelId,
      renderTitle: typeof params.renderTitle === 'boolean' ? params.renderTitle : true,
      platform: typeof params.platform === 'string' && params.platform ? params.platform : 'default',
      stylePreset: typeof params.stylePreset === 'string' && params.stylePreset ? params.stylePreset : 'auto',
      composition: typeof params.composition === 'string' && params.composition ? params.composition : 'auto',
      variationId: typeof params.variationId === 'string' ? params.variationId : '',
      // 旧任务没有版本字段，恢复时沿用 legacy；新任务固定走当前资料 brief 流水线。
      promptPipelineVersion,
      taskId: task.id,
    })
  }
  return resumed
}

async function start() {
  if (buildInfo.nodeVersion && process.versions.node !== buildInfo.nodeVersion) {
    throw new Error(`发布包需要 Node ${buildInfo.nodeVersion}，请使用随包运行时启动`)
  }
  // 会话/IP 哈希盐：缺失或为弱默认值时生成随机盐并持久化，须在处理任何请求前完成
  ensureRuntimeSalts()
  const config = loadConfig()
  if (process.argv.includes('--followup-worker')) {
    if (!config.configured) throw new Error('追更 Worker 需要先配置数据库并启动 API 完成迁移')
    requireBackupGate()
    const stop = startFollowupWorker(true)
    const shutdown = () => {
      const force = setTimeout(() => process.exit(0), 15_000)
      void stop().then(() => { clearTimeout(force); process.exit(0) })
    }
    process.once('SIGINT', shutdown)
    process.once('SIGTERM', shutdown)
    console.log('[followup] standalone worker running')
    return
  }

  if (config.configured) {
    const applied = await migrate({ keepPoolOpen: true })
    if (applied.length) console.log(`[catslibrary api] applied migrations: ${applied.join(', ')}`)
    await assertSuperAdministrator(getDb())
    const recovering = await maintenance(getDb())
    if (recovering) requireBackupGate()
    if (!recovering) {
      // New installs and old databases must be rated before this process accepts
      // requests: the reader now uses content_rating as its sole R18 signal.
      const ratingPrefill = await prefillUnknownContentRatings(getDb())
      console.log(`[catslibrary api] content rating prefill: scanned=${ratingPrefill.scanned}, applied=${ratingPrefill.applied}, unknown=${ratingPrefill.unknown}`)
      const reclaimed = await reclaimStaleAiTasks(getDb(), { excludeKinds: ['cover_prompt'] })
      if (reclaimed) console.log(`[catslibrary api] reclaimed ${reclaimed} stale AI task(s)`)
      // 有效租约保持原样；过期图片/写作任务交给管理员确认重试。
      const interrupted = await failInterruptedAiTasks(getDb(), { excludeKinds: ['cover_prompt'] })
      if (interrupted) console.log('[catslibrary api] marked ' + interrupted + ' interrupted AI task(s) as failed')
      // 已结束任务按保留期清理（天数在管理端「参数调优」可配）
      const settings = await getAiSettings(getDb())
      const pruned = await pruneFinishedAiTasks(getDb(), settings.taskRetentionDays)
      if (pruned) console.log(`[catslibrary api] pruned ${pruned} finished AI task(s) older than ${settings.taskRetentionDays}d`)
      await pruneImportSnapshots(getDb())
      const prunedAdminOperations = await pruneAdminOperationAudit(getDb())
      if (prunedAdminOperations) console.log(`[catslibrary api] pruned ${prunedAdminOperations} admin operation audit record(s) older than 180d`)
    }
  }

  app.route('/', createWebRoutes())
  const server = serve({ fetch: app.fetch, port: config.port })
  let mailRunning=false, lastSecurityPrune=0
  const mailTimer=setInterval(()=>{
    if(mailRunning || !loadConfig().configured) return
    mailRunning=true
    void withBusinessActivity(getDb(),async()=>{
      await runMailTick(getDb())
      await reconcileDeliveryEvents(getDb())
      if(Date.now()-lastSecurityPrune>3600000) { await pruneSecurity(getDb()); lastSecurityPrune=Date.now() }
    }).catch(()=>console.error('[mail] worker unavailable')).finally(()=>{mailRunning=false})
  },5000)
  mailTimer.unref()
  let notificationsRunning=false
  const notificationTimer=setInterval(()=>{
    if(notificationsRunning || !loadConfig().configured) return
    notificationsRunning=true
    void withBusinessActivity(getDb(),()=>runNotificationTick(getDb()))
      .catch(()=>console.error('[notifications] delivery worker unavailable'))
      .finally(()=>{notificationsRunning=false})
  },10000)
  notificationTimer.unref()
  let aiTaskMaintenanceRunning = false
  const checkAiTasks = async () => {
    if (aiTaskMaintenanceRunning || !loadConfig().configured) return
    aiTaskMaintenanceRunning = true
    try {
      await withBusinessActivity(getDb(), async () => {
        const reclaimed = await reclaimStaleAiTasks(getDb(), { excludeKinds: ['cover_prompt'] })
        if (reclaimed) console.log(`[catslibrary api] reclaimed ${reclaimed} stale AI task(s)`)
        const resumed = await resumeInterruptedCoverPromptTasks()
        if (resumed) console.log(`[catslibrary api] resumed ${resumed} expired cover prompt task(s)`)
        await pruneProviderCallResponses(getDb())
      })
    } catch (err) { console.error('[catslibrary api] AI task maintenance failed:', err) }
    finally { aiTaskMaintenanceRunning = false }
  }
  const aiTaskReclaimTimer = config.configured ? setInterval(() => void checkAiTasks(), AI_TASK_RECLAIM_INTERVAL_MS) : undefined
  aiTaskReclaimTimer?.unref?.()
  void checkAiTasks()
  const stopFollowup = process.env.CATSLIBRARY_FOLLOWUP_WORKER === 'external' ? undefined : startFollowupWorker()
  let indexing = false
  const libraryIndexTimer = setInterval(() => {
    if (indexing || !loadConfig().configured) return
    indexing = true
    const db = getDb()
    void withBusinessActivity(db, () => libraryIndexTick(db))
      .catch(() => console.error('[library-search] worker unavailable'))
      .finally(() => {
        indexing = false
      })
  }, 3000)
  libraryIndexTimer.unref()
  let sourceThoughtsRunning = false
  const sourceThoughtsTimer = setInterval(() => {
    if (sourceThoughtsRunning || !loadConfig().configured) return
    sourceThoughtsRunning = true
    void withBusinessActivity(getDb(), () => runSourceThoughtTick(getDb()))
      .catch(() => console.error('[source-thoughts] synchronization unavailable'))
      .finally(() => { sourceThoughtsRunning = false })
  }, 2000)
  sourceThoughtsTimer.unref()
  let rankingsRunning = false
  const checkRankings = () => {
    if (rankingsRunning || !loadConfig().configured) return
    rankingsRunning = true
    const db = getDb()
    void withBusinessActivity(db, () => refreshSourceRankings(db))
      .catch(() => console.error('[source-rankings] scheduling failed'))
      .finally(() => { rankingsRunning = false })
  }
  const rankingTimer = setInterval(checkRankings, 15 * 60_000)
  rankingTimer.unref()
  checkRankings()
  const stopSourceRelayMonitors: Array<() => void> = []
  // 书源自带的后台维护（会话保活、自动重登）：只在 API 进程里跑，不依赖后台页面是否打开。
  if (config.configured) {
    for (const adapter of scrapeAdapters()) {
      if (adapter.relayStatus) stopSourceRelayMonitors.push(adapter.relayStatus.start())
      if (!adapter.background) continue
      try {
        adapter.background.start(getDb())
      } catch (error) {
        console.error(`[source-background] ${adapter.id} 启动失败:`, (error as Error)?.message || error)
      }
    }
  }
  let supplementaryRunning = false
  const supplementaryTimer = setInterval(() => {
    if (supplementaryRunning || !loadConfig().configured) return
    supplementaryRunning = true
    const db = getDb()
    void withBusinessActivity(db, async () => {
      await runSupplementaryTick(db)
      await runFollowupBackupTick(db)
      await runSupplementaryUpdateTick(db)
    })
      .catch(() => console.error('[supplementary-source] scheduling failed'))
      .finally(() => { supplementaryRunning = false })
  }, 60000)
  supplementaryTimer.unref()
  let importPruneRunning = false
  const importPruneTimer = setInterval(() => {
    if (importPruneRunning || !loadConfig().configured) return
    importPruneRunning = true
    void withBusinessActivity(getDb(), async () => { await pruneImportSnapshots(getDb()) })
      .catch((err) => console.error('[book-import] snapshot cleanup failed:', err))
      .finally(() => { importPruneRunning = false })
  }, 3600000)
  importPruneTimer.unref()
  let backupTickRunning = false
  const checkBackups = async () => {
    if (backupTickRunning || !loadConfig().configured) return
    backupTickRunning = true
    try {
      await runBackupTick(getDb())
    } catch (error) {
      console.error('[backups] worker failed:', error instanceof Error ? error.name : 'unknown')
    } finally {
      backupTickRunning = false
    }
  }
  const backupTimer = setInterval(() => {
    void checkBackups()
  }, 10000)
  backupTimer.unref()
  void checkBackups()
  console.log(`[catslibrary api] listening on http://127.0.0.1:${config.port}  (db: ${config.configured ? 'configured' : 'needsSetup'})`)

  function shutdown() {
    clearInterval(mailTimer)
    clearInterval(notificationTimer)
    stopBackupCommands()
    clearInterval(importPruneTimer)
    clearInterval(rankingTimer)
    for (const stop of stopSourceRelayMonitors) stop()
    clearInterval(libraryIndexTimer)
    clearInterval(sourceThoughtsTimer)
    clearInterval(supplementaryTimer)
    clearInterval(backupTimer)
    if (aiTaskReclaimTimer) clearInterval(aiTaskReclaimTimer)
    const force = setTimeout(() => process.exit(0), 15_000)
    const closed = new Promise<void>(resolve => { server.close(() => resolve()) })
    void Promise.all([closed, stopFollowup?.()]).then(() => { clearTimeout(force); process.exit(0) })
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}

start().catch((err) => {
  console.error('[catslibrary api] startup failed:', err)
  process.exitCode = 1
})
