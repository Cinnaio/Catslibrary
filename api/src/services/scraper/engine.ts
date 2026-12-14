import { SourceCooldownError } from './source-errors'
import type { SourceChapterCandidate } from '../novel-update-summary'
/**
 * 爬虫引擎 —— 由 Novel-KV _scrape-engine.js 平移。
 * 签名改为 runScrapeJob(jobId, deps)，通过 deps.store/fetchHtml/log 解耦
 * DB、网络与日志，不再依赖 env / Response / context.waitUntil。
 */
import { sleep } from './utils'
import { adapterForUrl, assertSourceAvailable, SourceSessionError } from './sources'
import type { FetchHtmlOptions, FetchResult } from './fetch'
import { cleanHtml, cleanText, cleanTitle, extractContent, extractLinkHref, extractLinks, extractText } from './parse'
import { chapterTitlePosition, type JobData, type ScrapeChapter, type ScrapeLink, type ScrapeStore } from './store'
import { simplifyChapterForSource } from '../zh-convert'
import { randomUUID } from 'node:crypto'
import { followupChapterKey } from '../followup-trace'
import { BACKUP_WEB_REVIEW } from '../followup-path'
import { importChapterVersionNumber, normalizeImportContent } from '../book-import'

export interface ScrapeDeps {
  store: ScrapeStore
  fetchHtml: (url: string, opts?: FetchHtmlOptions) => Promise<FetchResult>
  log: (job: JobData, message: string, level?: 'log' | 'warn' | 'error') => void
  recoverSavedItems?: boolean
  traceDirectory?: (jobId: string, detail: object) => Promise<void>
}

// ---------- 运行参数（可配置化；默认与自托管 Node 场景一致） ----------
export const SCRAPE_CONCURRENCY = Number(process.env.SCRAPE_CONCURRENCY || 3)
export const SCRAPE_MAX_RETRIES = Number(process.env.SCRAPE_MAX_RETRIES || 3)
export const SCRAPE_FETCH_TIMEOUT = Number(process.env.SCRAPE_FETCH_TIMEOUT || 12000)
export const SCRAPE_CHAPTER_DELAY = Number(process.env.SCRAPE_CHAPTER_DELAY || 300)
export const SCRAPE_MAX_CONSECUTIVE_FAILURES = 10
/** 选择器测试 / 章节预览时目录翻页上限，避免长目录书（数百页）串行抓爆耗时。 */
export const SCRAPE_MAX_LIST_PAGES = Number(process.env.SCRAPE_MAX_LIST_PAGES || 5)
export const BATCH_SIZE = 10

function newChapterId(index: number): string {
  return 'ch_' + randomUUID() + '_' + index
}

class ScrapeStopped extends Error {}

// ============================================================
// 选择器测试
// ============================================================
export async function testSelectors(
  sourceUrl: string,
  selectors: Record<string, string>,
  forceEncoding: string | undefined,
  deps: ScrapeDeps,
): Promise<Record<string, unknown>> {
  if (!sourceUrl || !selectors?.chapterList) {
    throw new Error('sourceUrl and selectors.chapterList are required')
  }

  const _t = { t0: Date.now(), fetchList: 0, pages: 0, total: 0 }
  assertSourceAvailable(sourceUrl, selectors)
  const adapter = adapterForUrl(sourceUrl)?.chapters
  const reader = adapter?.matchesSelectors(selectors) ? adapter : undefined
  const chapterListUrl = reader?.listUrl(sourceUrl) ?? sourceUrl
  const { html, encoding, finalUrl } = await deps.fetchHtml(chapterListUrl, { forceEncoding })
  _t.fetchList = Date.now() - _t.t0

  let allLinks: ScrapeLink[]
  let directoryChapterCount: number | undefined
  let publicChapterCount = 0
  let protectedChapterCount = 0
  if (reader) {
    reader.assertResponse(finalUrl || chapterListUrl, html, 'directory')
    const collected = reader.readDirectory(html, chapterListUrl)
    allLinks = collected.links
    directoryChapterCount = collected.candidates.length
    publicChapterCount = collected.links.length
    protectedChapterCount = collected.protectedChapterCount
  } else {
    allLinks = extractLinks(html, selectors.chapterList, sourceUrl)
    if (selectors.nextPage && allLinks.length > 0) {
      let nextUrl = extractLinkHref(html, selectors.nextPage, sourceUrl)
      const seenPages = new Set([sourceUrl])
      while (nextUrl && nextUrl !== sourceUrl && !seenPages.has(nextUrl) && _t.pages < SCRAPE_MAX_LIST_PAGES) {
        seenPages.add(nextUrl)
        _t.pages++
        try {
          const next = await deps.fetchHtml(nextUrl, { forceEncoding: encoding })
          const moreLinks = extractLinks(next.html, selectors.chapterList, nextUrl)
          if (moreLinks.length === 0) break
          allLinks = allLinks.concat(moreLinks)
          nextUrl = extractLinkHref(next.html, selectors.nextPage, nextUrl)
        } catch {
          break
        }
      }
    }
    publicChapterCount = allLinks.length
  }
  _t.total = Date.now() - _t.t0

  const hrefSeen = new Set<string>()
  let duplicateCount = 0
  let emptyTitleCount = 0
  const uniqueLinks: ScrapeLink[] = []
  for (const link of allLinks) {
    if (hrefSeen.has(link.href)) {
      duplicateCount++
      continue
    }
    hrefSeen.add(link.href)
    if (!String(link.text || '').trim()) emptyTitleCount++
    uniqueLinks.push(link)
  }

  const sampleChapters: unknown[] = []
  const chapterTitleSel = selectors.chapterTitle
  const chapterContentSel = selectors.chapterContent
  if (chapterTitleSel && chapterContentSel) {
    const samples = await Promise.all(
      uniqueLinks.slice(0, 3).map(async (link) => {
        try {
          const request = reader?.chapterRequest(link, encoding, 8000) ?? { url: link.href, options: { forceEncoding: encoding, timeoutMs: 8000 } }
          const chapter = await deps.fetchHtml(request.url, request.options)
          reader?.assertResponse(chapter.finalUrl || request.url, chapter.html, 'chapter')
          const parsed = reader?.parseChapter(chapter.html, link.text || '')
          const title = parsed?.title || extractText(chapter.html, chapterTitleSel) || link.text || ''
          const rawContent = parsed?.content || extractContent(chapter.html, chapterContentSel)
          const cleanContent = cleanText(cleanHtml(rawContent || '').trim())
          return {
            title,
            url: link.href,
            rawLength: rawContent ? rawContent.length : 0,
            cleanLength: cleanContent ? cleanContent.length : 0,
            ok: cleanContent.replace(/\s/g, '').length >= 20,
          }
        } catch (err) {
          return { title: link.text || '', url: link.href, error: (err as Error).message, ok: false }
        }
      }),
    )
    sampleChapters.push(...samples)
  }

  return {
    timing: _t,
    links: uniqueLinks,
    totalLinks: uniqueLinks.length,
    directoryChapterCount: directoryChapterCount ?? uniqueLinks.length,
    publicChapterCount: reader ? publicChapterCount : uniqueLinks.length,
    protectedChapterCount,
    encoding,
    diagnostics: {
      duplicateCount,
      emptyTitleCount,
      sampleLinks: uniqueLinks.slice(0, 20),
      htmlLength: html.length,
      nextPageCount: _t.pages,
    },
    sampleChapters,
  }
}

// ============================================================
// 抓取主流程
// ============================================================
export async function runScrapeJob(jobId: string, deps: ScrapeDeps): Promise<void> {
  const { store, log } = deps
  const job = await store.loadJob(jobId)
  if (!job) {
    try {
      await store.saveJob({
        id: jobId,
        status: 'failed',
        step: '无法加载任务数据',
        updatedAt: Date.now(),
      }, true)
    } catch {
      /* ignore */
    }
    return
  }
  if (['cancelled', 'completed', 'partial', 'failed'].includes(job.status)) return
  const savedUrls = deps.recoverSavedItems ? await store.getSavedJobUrls?.(jobId) : undefined
  const savedCount = savedUrls?.size ?? 0
  if (deps.recoverSavedItems) job.chapterCount = savedCount

  if (!job.updateMode && job.id.startsWith('upd_')) {
    job.updateMode = true
  }

  // 从 scrape_configs 补充 sourceUrl/selectors/encoding
  if (job.novelId) {
    const cfg = await store.getScrapeConfig(job.novelId)
    if (cfg) {
      job.sourceUrl = cfg.sourceUrl
      job.selectors = cfg.selectors
      job.encoding = cfg.encoding
    }
  }

  if (!job.sourceUrl) {
    log(job, '失败: 未找到源站 URL', 'warn')
    await store.saveJob({ ...job, status: 'failed', step: '未找到源站 URL，请重新配置爬虫' }, true)
    return
  }

  async function updateStatus(status: string, extra: Record<string, unknown> = {}): Promise<void> {
    Object.assign(job!, extra, { status, updatedAt: Date.now() })
    if (!await store.saveJob(job!, true)) throw new ScrapeStopped('任务已取消、结束或删除')
  }

  try {
    assertSourceAvailable(job.sourceUrl, job.selectors)
    const adapter = adapterForUrl(job.sourceUrl)?.chapters
    const reader = adapter?.matchesSelectors(job.selectors) ? adapter : undefined
    const chapterListUrl = reader?.listUrl(job.sourceUrl) ?? job.sourceUrl
    log(job, `开始${job.updateMode ? '增量更新' : '抓取'}: ${job.sourceUrl}`)
    await updateStatus('fetching_list', {
      step: '正在连接源站获取章节目录…',
      _debug: `请求: ${chapterListUrl}\n编码预设: ${job.encoding || '自动检测'}`,
    })

    let html: string
    let encoding: string
    let finalUrl = chapterListUrl
    try {
      const result = await deps.fetchHtml(chapterListUrl, { forceEncoding: job.encoding })
      html = result.html
      encoding = result.encoding
      finalUrl = result.finalUrl || chapterListUrl
      job.encoding = encoding
    } catch (err) {
      log(job, `连接源站失败: ${(err as Error).message}`, 'warn')
      await updateStatus('failed', {
        step: `无法连接源站: ${(err as Error).message}`,
        _debug: `请求: ${chapterListUrl}\n错误: ${(err as Error).message}`,
      })
      return
    }

    if (reader) {
      try {
        reader.assertResponse(finalUrl, html, 'directory')
      } catch (error) {
        const problem = (error as Error).message
        log(job, problem, 'warn')
        await store.appendJobLog(jobId, 'error', problem)
        await updateStatus('failed', {
          step: problem,
          _debug: `请求: ${chapterListUrl}\n最终 URL: ${finalUrl}\n页面长度: ${html.length} 字符`,
        })
        return
      }
    }

    log(job, `目录获取成功: 编码=${encoding} 页面=${html.length}字符`)
    await updateStatus('extracting_links', {
      step: '正在解析章节链接…',
      _debug: `获取成功\n编码: ${encoding}\n页面长度: ${html.length} 字符\n选择器: "${job.selectors?.chapterList}"`,
    })

    let links: ScrapeLink[]
    let candidates: SourceChapterCandidate[] | undefined
    let publicChapterCount = job.publicChapterCount || 0
    let protectedChapterCount = job.protectedChapterCount || 0
    let extractMs = 0
    const extractStart = Date.now()
    const retryLinks = Array.isArray(job.retryLinks) && job.retryLinks.length
      ? job.retryLinks.map((item) => ({
        href: item.href || item.chapterUrl || '',
        text: item.text || item.chapterTitle || '',
        order: item.order,
      }))
      : undefined
    if (reader) {
      const collected = reader.readDirectory(html, chapterListUrl)
      links = collected.links
      candidates = collected.candidates
      publicChapterCount = collected.links.length
      protectedChapterCount = collected.protectedChapterCount
      if (retryLinks) {
        // 重试也以当前目录的可抓取范围为准。旧任务可能记录了试读章或后来上锁的章节。
        const readableUrls = new Map(collected.links.map((link) => [link.href, link]))
        links = retryLinks.flatMap(link => {
          const current = readableUrls.get(link.href)
          return current ? [{ ...link, remoteId: current.remoteId }] : []
        })
      }
      extractMs = Date.now() - extractStart
    } else if (retryLinks) {
      links = retryLinks
      if (!publicChapterCount) publicChapterCount = links.length
    } else {
      links = extractLinks(html, job.selectors?.chapterList || '', job.sourceUrl)
      extractMs = Date.now() - extractStart

      let pageCount = 0
      if (job.selectors?.nextPage && links.length > 0) {
        let nextUrl = extractLinkHref(html, job.selectors.nextPage, job.sourceUrl)
        const seenPages = new Set([job.sourceUrl])
        while (nextUrl && nextUrl !== job.sourceUrl && !seenPages.has(nextUrl)) {
          const current = await store.loadJob(jobId)
          if (!current || ['cancelled', 'completed', 'partial', 'failed'].includes(current.status)) throw new ScrapeStopped('任务已停止')
          seenPages.add(nextUrl)
          pageCount++
          try {
            log(job, `读取目录分页 ${pageCount}: ${nextUrl}`)
            await sleep(800)
            const next = await deps.fetchHtml(nextUrl, { forceEncoding: encoding })
            const moreLinks = extractLinks(next.html, job.selectors.chapterList || '', nextUrl)
            if (moreLinks.length === 0) throw new Error('目录分页没有识别到章节，请检查源站响应或选择器')
            links = links.concat(moreLinks)
            nextUrl = extractLinkHref(next.html, job.selectors.nextPage, nextUrl)
          } catch (e) {
            throw new Error(`目录分页 ${pageCount} 读取失败: ${(e as Error).message}`)
          }
        }
        if (pageCount) log(job, `目录分页完成: 额外读取 ${pageCount} 页`)
      }
    }

    job.publicChapterCount = publicChapterCount
    job.protectedChapterCount = protectedChapterCount

    // 即使目录全为受保护章节，也保存完整检查结果，不误报目录解析失败。
    if (job.novelId && candidates && !retryLinks) await store.saveCheckResult(job.novelId, candidates.length, candidates)
    if (links.length === 0 && !candidates?.length) {
      await deps.traceDirectory?.(jobId, { recognized: 0, readable: 0, pending: 0 })
      const message = reader ? '未找到可抓取的章节，请检查书源账号及章节权限' : '未找到任何章节链接，请检查章节列表选择器是否正确'
      log(job, `${message}: selector="${job.selectors?.chapterList}" (${extractMs}ms)`, 'warn')
      await updateStatus('failed', {
        step: message,
        hint: `选择器: "${job.selectors?.chapterList}" | 页面: ${html.length}字符 | 解析耗时: ${extractMs}ms`,
        _debug: `选择器: ${job.selectors?.chapterList}\n页面长度: ${html.length}\n解析耗时: ${extractMs}ms\n\n页面预览(前500字):\n${html.slice(0, 500)}`,
      })
      return
    }

    const originalLinkCount = links.length
    const seen = new Set<string>()
    links = links.filter((l) => {
      if (seen.has(l.href)) return false
      seen.add(l.href)
      return true
    })
    const duplicateCount = originalLinkCount - links.length
    // 完整目录先保留原位置，再过滤已有章节；重试中间缺章时不会被追加到末尾。
    if (!job.updateMode && !retryLinks) links = links.map((link, i) => ({ ...link, order: link.order || i + 1 }))
    if (!reader && !retryLinks) {
      publicChapterCount = links.length
    }
    job.publicChapterCount = publicChapterCount
    if (job.novelId && !retryLinks && !candidates) {
      const snapshot = links.map((link, i): SourceChapterCandidate => ({ url: link.href, title: simplifyChapterForSource({ title: link.text.trim() }, job.sourceUrl).title, order: link.order || i + 1, access: 'unknown' }))
      await store.saveCheckResult(job.novelId, links.length, snapshot)
    }

    if (retryLinks) {
      await store.appendJobLog(jobId, 'info', '重试章节去重完成：' + links.length + ' 章')
    } else {
      await store.appendJobLog(jobId, 'info', '目录解析完成：发现 ' + originalLinkCount + ' 条，去重 ' + duplicateCount + ' 条')
    }

    const source = new URL(job.sourceUrl)
    source.hash = ''
    const scope = source.href
    const explicitIdentities = links.flatMap(link => link.remoteId && /^[\w.:-]{1,160}$/.test(link.remoteId)
      ? [{ href: link.href, remoteId: link.remoteId }] : [])
    const seenKeys = new Set<string>(), duplicateKeys = new Set<string>()
    for (const { remoteId } of explicitIdentities) {
      if (seenKeys.has(remoteId)) duplicateKeys.add(remoteId)
      seenKeys.add(remoteId)
    }
    const identities = explicitIdentities.filter(entry => !duplicateKeys.has(entry.remoteId))
    const identityByUrl = new Map(identities.map(entry => [entry.href, entry.remoteId]))
    const ambiguousUrls = new Set(explicitIdentities.filter(entry => duplicateKeys.has(entry.remoteId)).map(entry => entry.href))
    const relocated = job.novelId ? await store.reconcileChapterIdentities?.(job.novelId, scope, identities) : undefined
    const existing = job.novelId ? await store.getExistingChapterKeys(job.novelId) : undefined
    if (job.updateMode && job.novelId && existing && store.listFollowupBackupChapters && store.readFollowupBackupContent && store.recordFollowupBackupMatch) {
      const novelId = job.novelId
      const backupChapters = await store.listFollowupBackupChapters(novelId, scope)
      if (backupChapters.length) {
        const byNumber = new Map<number, Set<string>>()
        const verified = new Map<string, string>()
        for (const chapter of backupChapters) {
          const number = Number(chapter.number)
          const ids = byNumber.get(number) ?? new Set<string>()
          ids.add(chapter.id)
          byNumber.set(number, ids)
          if (chapter.verifiedUrl) verified.set(chapter.verifiedUrl, chapter.id)
        }
        const overlap = new Map<number, ScrapeLink>()
        for (const link of links) {
          if (verified.has(link.href)) existing.urls.add(link.href)
          const number = importChapterVersionNumber(link.text)
          if (number === null || !byNumber.has(number) || existing.urls.has(link.href) && !verified.has(link.href)) continue
          if (overlap.has(number) || byNumber.get(number)!.size !== 1 || ambiguousUrls.has(link.href)) {
            throw new Error(`${BACKUP_WEB_REVIEW}：第 ${number} 章有多个对应条目`)
          }
          overlap.set(number, link)
        }
        const unverified = [...overlap].filter(([, link]) => !verified.has(link.href))
        if (unverified.length > 30) throw new Error(`${BACKUP_WEB_REVIEW}：待比对章节过多，请先核对章节目录`)
        const normalizeBody = (content: string) => normalizeImportContent(content).replace(/\s+/g, '')
        for (const [number, link] of unverified) {
          const chapterId = byNumber.get(number)!.values().next().value!
          const localContent = await store.readFollowupBackupContent(novelId, chapterId)
          const request = reader?.chapterRequest(link, encoding, 12000) ?? { url: link.href, options: { forceEncoding: encoding, timeoutMs: 12000 } }
          const result = await deps.fetchHtml(request.url, request.options)
          reader?.assertResponse(result.finalUrl || request.url, result.html, 'chapter')
          const raw = reader?.parseChapter(result.html, link.text)?.content || extractContent(result.html, job.selectors?.chapterContent || '')
          const webContent = simplifyChapterForSource({ content: cleanText(cleanHtml(raw || '').trim()) }, link.href).content || ''
          if (!localContent || !normalizeBody(webContent) || normalizeBody(webContent) !== normalizeBody(localContent) ||
            !await store.recordFollowupBackupMatch(novelId, scope, `backup:url:${followupChapterKey(link.href)}`, link.href, chapterId, localContent)) {
            throw new Error(`${BACKUP_WEB_REVIEW}：第 ${number} 章正文不同或本地章节已变化`)
          }
          existing.urls.add(link.href)
        }
        // A site with unnumbered new headings needs a verified overlap before it can continue from a backup tail.
        const lastBackupNumber = Math.max(...byNumber.keys())
        const lastBackupLink = overlap.get(lastBackupNumber)
        const tailIds = byNumber.get(lastBackupNumber)!
        const hasVerifiedTail = Boolean(lastBackupLink && existing.urls.has(lastBackupLink.href)) || links.some(link => tailIds.has(verified.get(link.href) ?? ''))
        if (!hasVerifiedTail && links.some(link => !existing.urls.has(link.href) && !relocated?.has(link.href) &&
          !savedUrls?.has(link.href) && importChapterVersionNumber(link.text) === null)) {
          throw new Error(`${BACKUP_WEB_REVIEW}：网页新章缺少明确编号，请先核对章节目录`)
        }
      }
    }
    const known = (link: ScrapeLink, index: number) => existing?.urls.has(link.href) || relocated?.has(link.href)
      || (existing?.titlePositions?.has(chapterTitlePosition(link.text, link.order || index + 1)) ?? existing?.titles.has(link.text.trim()))
    let newLinks = links.filter((link, index) => !savedUrls?.has(link.href) && !ambiguousUrls.has(link.href) && !known(link, index))
    if (existing) job.skippedCount = links.length - newLinks.length
    if (ambiguousUrls.size) {
      await store.appendJobLog(jobId, 'warn', `目录有 ${ambiguousUrls.size} 个链接共享书源章节编号，等待核对`)
    }
    if (deps.traceDirectory) {
      const pending = new Set(newLinks.map(link => link.href))
      const omitted = links.length - newLinks.length
      const existingSample = links.filter(link => !pending.has(link.href)).slice(0, 40).map(link => ({
        chapterKey: followupChapterKey(link.href), title: link.text.trim().slice(0, 160),
        reason: ambiguousUrls.has(link.href) ? 'ambiguous_source_identity' : savedUrls?.has(link.href) ? 'saved_checkpoint'
          : relocated?.has(link.href) && !existing?.urls.has(link.href) ? 'matched_source_identity' : 'already_in_library',
      }))
      await deps.traceDirectory(jobId, { recognized: candidates?.length ?? originalLinkCount, readable: links.length,
        duplicateLinks: duplicateCount, protected: protectedChapterCount, pending: newLinks.length,
        ambiguousSourceLinks: ambiguousUrls.size, alreadyKnown: omitted - ambiguousUrls.size,
        existingSample, sampleTruncated: omitted > existingSample.length })
    }
    if (job.novelId && existing && job.updateMode && !retryLinks && newLinks.length && (existing.urls.size || existing.titles.size)
      && await store.hasFileImport?.(job.novelId)) {
      const lastMatched = links.reduce((last, link, index) => known(link, index) ? index : last, -1)
      if (lastMatched < 0) throw new Error('网页目录与已导入文件尚无可靠章节对应关系，请先在「更新与来源」中读取参考目录并确认融合')
      if (links.slice(0, lastMatched).some((link, index) => !known(link, index))) {
        throw new Error('网页目录存在中间未匹配章节，请先核对参考目录和本地章节映射，再检查更新')
      }
    }

    let baseOrder = 0
    if (job.novelId) {
      baseOrder = await store.getMaxChapterOrder(job.novelId)
    }

    let lastOrder = baseOrder
    const orderedLinks = newLinks.map((link) => {
      const sourceOrder = Number.isInteger(link.order) && link.order! > 0 ? link.order! : 0
      const order = (!job.updateMode || retryLinks) && sourceOrder ? sourceOrder : sourceOrder > lastOrder ? sourceOrder : lastOrder + 1
      lastOrder = Math.max(lastOrder, order)
      return { ...link, order }
    })
    newLinks = orderedLinks

    job.total = newLinks.length + savedCount
    await store.replaceJobItems(job.id, newLinks, deps.recoverSavedItems)
    const directorySize = retryLinks ? links.length : (candidates?.length ?? links.length)
    const label = job.updateMode
      ? `目录共 ${directorySize} 章，其中 ${newLinks.length} 章待抓取；公开章节 ${publicChapterCount}，受保护正文 ${protectedChapterCount} (${extractMs}ms)`
      : `共发现 ${directorySize} 章；公开章节 ${publicChapterCount}，受保护正文 ${protectedChapterCount} (${extractMs}ms)`
    log(job, label)
    await updateStatus('preflight', {
      step: '抓取前检查完成，准备抓取章节…',
      total: job.total,
      current: savedCount,
      progress: 0.01,
      skippedCount: job.skippedCount || 0,
    })
    await store.appendJobLog(jobId, 'success', label)

    await updateStatus('scraping_chapters', {
      step: label,
      total: job.total,
      current: savedCount,
      progress: 0.01,
      skippedCount: job.skippedCount || 0,
    })

    let count = savedCount
    let cancelled = false
    let abortReason: Error | null = null
    let firstFailureReason = ''
    const MAX_DEBUG = 50

    function addDebug(msg: string): void {
      const line = `[${new Date().toISOString().slice(11, 19)}] ${msg}`
      const prev = job!._debug ? job!._debug.split('\n') : []
      const next = prev.length >= MAX_DEBUG ? [...prev.slice(1 - MAX_DEBUG), line] : [...prev, line]
      job!._debug = next.join('\n')
    }

    const chapterBatch: ScrapeChapter[] = []

    let flushQueue = Promise.resolve()
    function flushBatch(): Promise<void> {
      const batch = chapterBatch.splice(0)
      if (!batch.length) return flushQueue
      flushQueue = flushQueue.then(async () => {
        try {
          const saved = await store.batchInsertChapters(job!.novelId!, batch, jobId)
          if (saved.stopped) { cancelled = true; return }
          count += saved.insertedUrls.length
          addDebug(`批量保存 ${saved.insertedUrls.length} 章，去重 ${saved.existingUrls.length} 章`)
          log(job!, `批量保存 ${saved.insertedUrls.length} 章，累计成功 ${count} 章`)
        } catch (err) {
          const message = `落库失败: ${(err as Error).message}`
          if (!firstFailureReason) firstFailureReason = message
          for (const chapter of batch) await store.updateJobItem(jobId, chapter.sourceUrl, { status: 'failed', error: message, finishedAt: Date.now() })
          await store.appendJobLog(jobId, 'error', `批量保存失败（${batch.length} 章）`, message)
          addDebug(message)
          log(job!, message, 'error')
        }
      })
      return flushQueue
    }

    const scrapeLinks = newLinks
    const displayTotal = scrapeLinks.length + savedCount
    const isCF = !job.localMode
    const queue = scrapeLinks.map((link, i) => ({ link, i, order: link.order || baseOrder + i + 1 }))
    let completedCount = savedCount
    let consecutiveFailures = 0

    // 同一任务的并发 worker 共用等待和进度心跳，避免把冷却计为章节失败。
    let waiting: Promise<void> | undefined
    let resumeAt = 0
    async function waitForSource(message: string) {
      await flushBatch()
      await store.appendJobLog(jobId, 'warn', `${message}，等待自动重试`)
      while (!cancelled) {
        await flushBatch()
        if (cancelled) return
        const left = resumeAt - Date.now()
        const alive = await store.updateJobProgress(jobId, {
          step: left > 0 ? `${message}，约 ${Math.ceil(left / 1000)} 秒后自动重试` : '正在恢复抓取…',
          current: completedCount, chapterCount: count, progress: displayTotal ? completedCount / displayTotal : 0,
        })
        if (!alive) { cancelled = true; return }
        if (left <= 0) return
        await sleep(Math.min(5000, left))
      }
    }

    async function chapterWorker(): Promise<void> {
      while (queue.length > 0 && !cancelled) {
        {
          const current = await store.loadJob(jobId)
          if (!current || ['cancelled', 'completed', 'partial', 'failed'].includes(current.status)) {
            cancelled = true
            break
          }
        }

        if (cancelled) break

        const next = queue.shift()
        if (!next) break // 等待状态检查时，其它 worker 可能已取走最后一个任务。
        const { link, i, order } = next

        await store.updateJobItem(jobId, link.href, { status: 'running', startedAt: Date.now(), retryCount: 0 })
        addDebug(`Ch${i + 1}: 请求 ${link.href}`)

        let chHtml = ''
        let fetchEncoding = ''
        let chFinalUrl = ''
        const maxAttempts = isCF ? SCRAPE_MAX_RETRIES : 1
        let lastErr: Error | null = null

        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          try {
            const timeout = isCF ? SCRAPE_FETCH_TIMEOUT : 28000
            const request = reader?.chapterRequest(link, encoding, timeout) ?? { url: link.href, options: { forceEncoding: encoding, timeoutMs: timeout } }
            const result = await deps.fetchHtml(request.url, request.options)
            chHtml = result.html
            fetchEncoding = result.encoding
            chFinalUrl = result.finalUrl || request.url
            lastErr = null
            break
          } catch (ferr) {
            lastErr = ferr as Error
            if (ferr instanceof SourceCooldownError) {
              resumeAt = Math.max(resumeAt, ferr.until)
              waiting ??= waitForSource(ferr.message).finally(() => { waiting = undefined })
              await waiting
              if (cancelled) return
              attempt--
              continue
            }
            if (ferr instanceof SourceSessionError) {
              cancelled = true
              abortReason = ferr
              break
            }
            if (attempt < maxAttempts - 1) {
              const backoff = Math.pow(2, attempt) * 1000
              const errMsg = (ferr as Error).message
              await store.updateJobItem(jobId, link.href, { retryCount: attempt + 1, error: errMsg })
              await store.appendJobLog(jobId, 'warn', `Ch${i + 1}: 第${attempt + 1}次失败，${backoff / 1000}s 后重试`, errMsg)
              addDebug(`Ch${i + 1}: 第${attempt + 1}次失败，${backoff / 1000}s 后重试`)
              log(job!, `Ch${i + 1} 第${attempt + 1}次失败，${backoff / 1000}s 后重试: ${errMsg}`, 'warn')
              await sleep(backoff)
            }
          }
        }

        if (lastErr) {
          if (!firstFailureReason) firstFailureReason = lastErr.message
          await store.updateJobItem(jobId, link.href, { status: 'failed', error: lastErr.message, finishedAt: Date.now(), retryCount: maxAttempts })
          await store.appendJobLog(jobId, 'error', `Ch${i + 1}: 获取失败`, lastErr.message)
          addDebug(`Ch${i + 1}: 获取失败 (${SCRAPE_MAX_RETRIES}次重试后) - ${lastErr.message}`)
          log(job!, `Ch${i + 1} 获取失败: ${lastErr.message}`, 'warn')
          if (lastErr instanceof SourceSessionError) break
          consecutiveFailures++
          if (isCF && consecutiveFailures >= SCRAPE_MAX_CONSECUTIVE_FAILURES) {
            addDebug(`连续 ${SCRAPE_MAX_CONSECUTIVE_FAILURES} 章失败，终止抓取（源站可能已限流或离线）`)
            log(job!, `连续 ${SCRAPE_MAX_CONSECUTIVE_FAILURES} 章失败，终止抓取`, 'error')
            cancelled = true
            abortReason = new Error(`连续 ${SCRAPE_MAX_CONSECUTIVE_FAILURES} 章获取失败: ${firstFailureReason}`)
            break
          }
          completedCount++
          continue
        }
        consecutiveFailures = 0

        const currentJob = await store.loadJob(jobId)
        if (!currentJob || ['cancelled', 'completed', 'partial', 'failed'].includes(currentJob.status)) { cancelled = true; break }

        try {
          reader?.assertResponse(chFinalUrl, chHtml, 'chapter')
          const parsed = reader?.parseChapter(chHtml, link.text || '')
          const title = parsed?.title || extractText(chHtml, job!.selectors?.chapterTitle || '') || link.text || `第${i + 1}章`
          const rawContent = parsed?.content || extractContent(chHtml, job!.selectors?.chapterContent || '')
          const contentLen = rawContent ? rawContent.trim().length : 0

          addDebug(`Ch${i + 1}: 标题="${title.slice(0, 30)}" 内容长度=${contentLen} 编码=${fetchEncoding}`)

          if (rawContent && contentLen > 50) {
            const cleanContentResult = cleanText(cleanHtml(rawContent).trim())
            if (cleanContentResult.replace(/\s/g, '').length < 20) {
              await store.updateJobItem(jobId, link.href, {
                status: 'skipped',
                chapterTitle: cleanTitle(title).trim(),
                error: '清洗后仅剩广告文本',
                finishedAt: Date.now(),
              })
              addDebug(`Ch${i + 1}: 清洗后仅剩广告文本，跳过`)
              completedCount++
              continue
            }
            const wordCount = cleanContentResult.replace(/\s/g, '').length
            addDebug(`Ch${i + 1}: 清洗后字数=${wordCount}，加入批量队列`)

            const chapter = simplifyChapterForSource(
              {
                id: newChapterId(i),
                novelId: job!.novelId || '',
                title: cleanTitle(title).trim(),
                content: cleanContentResult,
                order,
                wordCount,
                sourceUrl: link.href,
                createdAt: Date.now(),
              },
              link.href,
            ) as { id: string; title: string; content: string; order: number; wordCount: number; sourceUrl: string; createdAt: number; novelId: string }
            chapterBatch.push({
              id: chapter.id,
              title: chapter.title,
              content: chapter.content,
              order: chapter.order,
              wordCount: chapter.wordCount,
              sourceUrl: chapter.sourceUrl,
              createdAt: chapter.createdAt,
              sourceIdentity: identityByUrl.has(link.href) ? { scope, key: identityByUrl.get(link.href)! } : undefined,
            })
          } else {
            await store.updateJobItem(jobId, link.href, { status: 'failed', error: `内容太短 (${contentLen}字)`, finishedAt: Date.now() })
            addDebug(`Ch${i + 1}: 内容太短 (${contentLen}字)，跳过`)
          }
        } catch (err) {
          const errorMessage = (err as Error).message
          if (!firstFailureReason) firstFailureReason = errorMessage
          await store.updateJobItem(jobId, link.href, { status: 'failed', error: errorMessage, finishedAt: Date.now() })
          await store.appendJobLog(jobId, 'error', `Ch${i + 1}: 异常`, errorMessage)
          addDebug(`Ch${i + 1}: 异常 - ${errorMessage}`)
        }

        completedCount++

        if (chapterBatch.length >= BATCH_SIZE) {
          await flushBatch()
        }

        if (completedCount % 5 === 0 || completedCount === displayTotal) {
          job!.current = completedCount
          job!.progress = displayTotal ? completedCount / displayTotal : 1
          job!.chapterCount = count
          job!.status = 'scraping_chapters'
          log(job!, `进度 ${completedCount}/${displayTotal}，成功 ${count} 章`)
          // 条件更新（不整行 upsert）：避免冲掉外部写入的 cancelled；
          // 写入失败即任务已被取消，立即停止，比 10 章一次的轮询更快响应
          const alive = await store.updateJobProgress(jobId, {
            step: `第${completedCount}/${displayTotal}章 | 成功${count}章`,
            current: completedCount,
            chapterCount: count,
            progress: job!.progress || 0,
          })
          if (!alive) {
            cancelled = true
            break
          }
        }

        if (isCF && queue.length > 0) {
          await sleep(SCRAPE_CHAPTER_DELAY)
        }
      }
    }

    const workers = Array.from({ length: SCRAPE_CONCURRENCY }, () => chapterWorker().catch((err: unknown) => {
      cancelled = true
      abortReason = err instanceof Error ? err : new Error(String(err))
    }))
    await Promise.all(workers)

    await flushBatch()
    const stoppedBy = abortReason as Error | null
    if (stoppedBy instanceof SourceSessionError) {
      await updateStatus(count > 0 ? 'partial' : 'failed', { chapterCount: count, error: stoppedBy.message, step: stoppedBy.message })
      return
    }
    if (abortReason) throw abortReason

    if (cancelled) {
      log(job, `任务已终止，成功 ${count} 章`, 'warn')
      await updateStatus('cancelled', { step: '任务已终止', chapterCount: count })
      return
    }

    const summary = await store.getJobSummary(jobId)
    const finalStatus =
      summary.failedCount > 0 && summary.successCount > 0 ? 'partial' : summary.failedCount > 0 && summary.successCount === 0 ? 'failed' : 'completed'
    const failureDetail = firstFailureReason ? `；首个失败原因：${firstFailureReason}` : ''
    const finalStep =
      finalStatus === 'partial'
        ? `部分完成：成功 ${summary.successCount}，失败 ${summary.failedCount}，跳过 ${summary.skippedCount}${failureDetail}`
        : finalStatus === 'failed'
          ? `抓取失败：失败 ${summary.failedCount}，跳过 ${summary.skippedCount}${failureDetail}`
          : '抓取完成'
    const finalLog = finalStatus === 'completed' ? `抓取完成，成功 ${summary.successCount} 章` : `抓取结束：${finalStep}`
    const finalLevel = finalStatus === 'completed' ? 'log' : finalStatus === 'partial' ? 'warn' : 'error'
    log(job, finalLog, finalLevel)
    await store.appendJobLog(jobId, finalStatus === 'completed' ? 'success' : finalStatus === 'partial' ? 'warn' : 'error', finalStep)
    await updateStatus(finalStatus, { progress: 1, chapterCount: count, step: finalStep })
  } catch (err) {
    if (err instanceof ScrapeStopped) return
    log(job, `发生错误: ${(err as Error).message}`, 'error')
    await store.saveJob({ ...job, status: 'failed', error: (err as Error).message, step: `发生错误: ${(err as Error).message}` }, true)
  }
}
