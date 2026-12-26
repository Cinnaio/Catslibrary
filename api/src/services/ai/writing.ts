import type { AnalysisReferenceSelection, WritingAnalysisReference } from '@shared/novel-analysis'
import { getAnalysisReferences, formatAnalysisReferences } from './analysis-reference'
import type { AgentWritingContext } from './agent-writing'
import { partialUsageRecorder } from './partial-usage'
import { removeAdPatterns } from '@shared/ad-cleaner'
import { normalizePlotTimeoutSeconds } from '@shared/ai-plot-timeout'
import { containsWritingProcess, detectRepeatedOpening } from '@shared/ai-writing-quality'
import type { Db } from '../../db/pool'
import { all, first, withTx } from '../../db/query'
import { newId } from '../auth'
import { chat, chatStream, isTextAiConfigured, providerLabel, textProvider, AiError, type AiChatOptions } from './client'
import { manuscriptWriter } from './agent-manuscript'
import { createTextProgressReporter } from './text-progress'
import { outputChecks } from './agent-reference-review'
import { saveGeneration, generationContentRevision, type Generation, type BatchDraft } from './generations'
import { captureBookSnapshot } from './generation-book-snapshot'
import { recordUsage } from './usage'
import { usageAuditFields } from './upstream-usage'
import { repeatedNarration } from './scene-beats'
import { supportsStagedWriting, writeStagedChapter, type WritingStage } from './staged-writing'
import { getAiSettings } from './settings'
import { aiTaskRequestRecorder, createAiTask, isAiTaskActive, startAiTaskHeartbeat, updateAiTask } from './tasks'
import { compileWritingPrompt, WRITING_PROMPT_PIPELINE_VERSION } from './writing-prompt'
import type { OperatorPromptHit } from './writing-prompt-patches'
import type { HistoryPassage } from './writing-history'
import { writingInputHash, writingInputReceipt } from './writing-input-receipt'
import type { AgentWritingInputReceipt } from '@shared/ai-agent'
import type { WritingPromptCompilation } from './writing-prompt'
import { DEFAULT_WRITING_CONTENT_PREFERENCES, formatWritingContentPreferences, validateWritingContentPreferences, type WritingContentPreferencesV1 } from './writing-preferences'

const MAX_CONTEXT_CHARS = 12000

export interface WritingResult {
  generation: Generation
  usage: { model: string; promptTokens: number; completionTokens: number }
}

export interface WritingBatchResult {
  generations: Generation[]
  usage: { model: string; promptTokens: number; completionTokens: number }
}

export interface WritingTitlesResult {
  titles: string[]
  usage: { model: string; promptTokens: number; completionTokens: number }
}

export interface WritingBriefGoalV1 {
  index: number
  goal: string
}

export interface WritingBriefV1 {
  version: 1
  viewpoint: string
  pace: string
  objective: string
  requiredFacts: string
  forbiddenEvents: string
  chapterGoals: WritingBriefGoalV1[]
  characters?: string[]
}

const WRITING_BRIEF_LIMITS = {
  viewpoint: 200,
  pace: 200,
  objective: 1000,
  requiredFacts: 3000,
  forbiddenEvents: 3000,
  goal: 1000,
  total: 12000,
} as const

function scalarLength(value: string): number {
  return Array.from(value).length
}

/** 规范化并校验用户编辑的结构化创作要求；不接受客户端提供的上下文或画像。 */
export function validateWritingBrief(value: unknown, chapterCount = 1): { brief?: WritingBriefV1; error?: string } {
  if (value === undefined) return {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { error: 'writingBrief 必须是对象' }
  const raw = value as Record<string, unknown>
  if (raw.version !== 1) return { error: 'writingBrief.version 必须为 1' }
  const textFields = ['viewpoint', 'pace', 'objective', 'requiredFacts', 'forbiddenEvents'] as const
  const values = {} as Record<(typeof textFields)[number], string>
  for (const field of textFields) {
    const rawValue = raw[field]
    if (rawValue !== undefined && typeof rawValue !== 'string') return { error: `writingBrief.${field} 必须是字符串` }
    const valueText = String(rawValue ?? '').trim()
    values[field] = valueText
    if (scalarLength(valueText) > WRITING_BRIEF_LIMITS[field]) {
      return { error: `writingBrief.${field} 超过 ${WRITING_BRIEF_LIMITS[field]} 个 Unicode 标量` }
    }
  }
  if (raw.characters !== undefined && (!Array.isArray(raw.characters) || raw.characters.length > 20 || raw.characters.some((name) => typeof name !== 'string' || !name.trim() || scalarLength(name) > 80))) return { error: '出场人物须为至多 20 个姓名，每个姓名不超过 80 字符' }
  const rawGoals = raw.chapterGoals
  if (rawGoals !== undefined && !Array.isArray(rawGoals)) return { error: 'writingBrief.chapterGoals 必须是数组' }
  const goals: WritingBriefGoalV1[] = []
  const seen = new Set<number>()
  for (const item of (rawGoals || []) as unknown[]) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return { error: 'writingBrief.chapterGoals 项必须是对象' }
    const goal = item as Record<string, unknown>
    if (!Number.isInteger(goal.index) || Number(goal.index) < 1 || Number(goal.index) > Math.max(1, Math.trunc(chapterCount))) {
      return { error: 'writingBrief.chapterGoals.index 必须是本批范围内的正整数' }
    }
    if (typeof goal.goal !== 'string') return { error: 'writingBrief.chapterGoals.goal 必须是字符串' }
    const index = Number(goal.index)
    if (seen.has(index)) return { error: 'writingBrief.chapterGoals.index 不能重复' }
    const text = goal.goal.trim()
    if (scalarLength(text) > WRITING_BRIEF_LIMITS.goal) return { error: `writingBrief.chapterGoals.goal 超过 ${WRITING_BRIEF_LIMITS.goal} 个 Unicode 标量` }
    seen.add(index)
    goals.push({ index, goal: text })
  }
  goals.sort((a, b) => a.index - b.index)
  const total = textFields.reduce((sum, field) => sum + scalarLength(values[field]), 0) + goals.reduce((sum, item) => sum + scalarLength(item.goal), 0)
  if (total > WRITING_BRIEF_LIMITS.total) return { error: `writingBrief 总长度超过 ${WRITING_BRIEF_LIMITS.total} 个 Unicode 标量` }
  return {
    brief: {
      version: 1,
      ...values,
      chapterGoals: goals,
      ...(raw.characters === undefined ? {} : { characters: [...new Set((raw.characters as string[]).map((name) => name.trim()))] }),
    },
  }
}

/** 以固定顺序生成用户可编辑要求；每章只注入对应的目标。 */
export function formatWritingBrief(brief: WritingBriefV1 | undefined, chapterIndex = 1): { structured: string; goal: string } {
  if (!brief) return { structured: '', goal: '' }
  const structured = [
    '结构化创作要求（用户编辑）：',
    `叙事视角：${brief.viewpoint || '未指定'}`,
    `节奏：${brief.pace || '未指定'}`,
    `本章目标：${brief.objective || '未指定'}`,
    `出场人物：${brief.characters?.join('、') || '未指定'}`,
    `必须保留的事实：${brief.requiredFacts || '未指定'}`,
    `禁止发生的事件：${brief.forbiddenEvents || '未指定'}`,
  ].join('\n')
  const selectedGoal = brief.chapterGoals.find((item) => item.index === chapterIndex)?.goal || ''
  return { structured, goal: selectedGoal ? `本批第 ${chapterIndex} 章目标（用户编辑）：\n${selectedGoal}` : '' }
}

/** 推荐和大纲共享正文约束；多章规划必须保留全部逐章目标。 */
export function formatPlanningWritingBrief(brief: WritingBriefV1 | undefined): string {
  if (!brief) return ''
  return [
    formatWritingBrief(brief).structured,
    ...brief.chapterGoals.filter((item) => item.goal.trim()).map((item) => `本批第 ${item.index} 章目标：${item.goal}`),
    '以上是作者本次明确的创作约束。推荐的每条方向和生成的大纲都必须遵守必须保留的事实与禁止发生的事件，并结合目标、出场人物、视角和节奏安排内容。若情节方向与事实或禁区矛盾，请在保留主线意图的前提下调整具体事件，不要推荐或安排被禁止的事件。',
  ].join('\n')
}

export interface ContinuationAnchor {
  chapterId: string
  title: string
  sortOrder: number
  chapterOrdinal: number
}

export interface ContinuationSnapshotV1 {
  version: 1 | 2
  contextPolicyVersion: 1 | 2
  analysisReferences?: WritingAnalysisReference[]
  anchor: { chapterId: string; title: string; sortOrder: number }
  context: string
  contextChapters?: AgentWritingInputReceipt['chapters']
  anchorEnding?: string
  profiles: { style: string; relationship: string; plot: string }
  profileSources: Record<string, unknown>
  /** 每类画像当时绑定的人工 revision；没有人工层时为 0。 */
  profileRevisions: Record<string, number>
  /** 自动画像正文与来源的稳定基底 revision，用于审计快照而非重算。 */
  profileBaseRevisions: Record<string, string>
  /** 每类有效画像在快照时的来源层；旧快照缺失时按 legacy 兼容。 */
  profileOrigins?: Record<string, 'automatic' | 'manual' | 'legacy'>
  /** 任务创建时冻结的成人内容参数；旧快照缺失时按关闭兼容。 */
  contentPreferences?: WritingContentPreferencesV1
  excludedProfiles: Array<{ kind: 'style' | 'relationship' | 'plot'; reason: string }>
  historicalPassages?: HistoryPassage[]
  styleBaseline?: import('./style-baseline').StyleBaseline
  sceneReferences?: import('./writing-scene-references').SceneReference[][]
  memorySelection?: {
    revision: string; retrievedFacts: number; totalFacts: number
    selectionVersion?: number; omittedFacts?: number; projectedSupersededFacts?: number; materialCharacters?: number; overBudget?: boolean
  }
}

export function cleanWritingText(raw: string, maxChars = MAX_CONTEXT_CHARS): string {
  return removeAdPatterns(String(raw || ''))
    .replace(/<br\s*\/?>(\s*)/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, maxChars)
}

/** 续写上下文只保留正文尾部；普通标题/摘要等调用继续使用 cleanWritingText 的前缀语义。 */
export function cleanWritingTail(raw: string, maxChars = MAX_CONTEXT_CHARS): string {
  const cleaned = removeAdPatterns(String(raw || ''))
    .replace(/<br\s*\/?>(\s*)/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return cleaned.slice(-Math.max(0, Math.trunc(maxChars)))
}

export function parseWritingTitles(raw: string): string[] {
  const source = String(raw || '').trim()
  let candidates: unknown[] = []
  try {
    const parsed = JSON.parse(source) as unknown
    if (Array.isArray(parsed)) candidates = parsed
    else if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { titles?: unknown }).titles)) candidates = (parsed as { titles: unknown[] }).titles
  } catch {
    candidates = source.split(/\r?\n/)
  }
  return candidates
    .map((item) => String(item || '').replace(/^\s*(?:[-*]|\d+[.)、])\s*/, '').replace(/^['"“”「」]+|['"“”「」]+$/g, '').trim())
    .filter((title, index, list) => title.length >= 2 && title.length <= 40 && list.indexOf(title) === index)
    .slice(0, 3)
}

/** 清洗标题：剥掉引号/书名号/【】等包裹符号，保留包裹后跟随的 H 评级标记，截断到 40 字。 */
function cleanTitle(value: string): string {
  const text = String(value || '').trim()
  const wrapped = text.match(/^[【《「“]([^】》”」]*)[】》”」]\s*(.*)$/)
  const inner = wrapped
    ? [wrapped[1]?.trim(), /^[Hh]+$/.test(wrapped[2]?.trim() || '') ? wrapped[2]?.trim().toUpperCase() : wrapped[2]?.trim()]
        .map((part) => part || '')
        .filter(Boolean)
        .join(' ')
    : text
  return inner
    .replace(/^['"“”「」《》【】]+|['"“”「」《》【】]+$/g, '')
    .trim()
    .slice(0, 40)
}

/** 从单章大纲首行提取章节标题作为兜底（支持带有「第N章」前缀或纯标题行）。 */
export function extractOutlineChapterTitle(rawOutline: string): string {
  const line = String(rawOutline || '').trim().split('\n')[0]?.trim() || ''
  if (!line) return ''
  const match = line.match(/^(?:#+\s*)?(?:第\s*[0-9一二三四五六七八九十百千零两]+\s*[章节回]?\s*[:：、.．\s]*|[0-9]+\s*[.．、)）:：]\s*)(.*)$/)
  const candidate = (match?.[1] ?? line).trim()
  if (candidate && candidate.length <= 40 && !/[。！？!?…]$/.test(candidate)) {
    return cleanTitle(candidate)
  }
  return ''
}

/** 从单行提取标题：「标题：xxx」前缀 / 【】《》「」包裹 / # 前缀；不满足返回空。 */
function titleFromLine(line: string): string {
  const labeled = line.match(/^(?:章节标题|标题|title)\s*[:：]\s*(.+)$/i)
  if (labeled) return cleanTitle(labeled[1] || '')
  if (/^[#【《「“]/.test(line)) return cleanTitle(line.replace(/^#+\s*/, ''))
  return ''
}

/** 章节正文中再次出现的独立标题行，说明模型越界开始写下一章。 */
function isChapterBoundary(line: string): boolean {
  const text = line.trim()
  return /^(?:#+\s*)?第\s*[0-9一二三四五六七八九十百千零两]+\s*[章节回](?:\s+.+)?$/.test(text)
    || /^【(?:第\s*[0-9一二三四五六七八九十百千零两]+\s*[章节回]|番外)[^】\r\n]*】\s*[Hh]*$/.test(text)
    || /^【[^】\r\n]{2,40}】\s*[Hh]+$/.test(text)
}

interface ChapterBodyTruncation {
  originalBodyCharacters: number
  removedCharacters: number
  large: boolean
}

/** 保留当前章正文，丢弃从第二个独立章节标题开始的越界内容。 */
function firstChapterBody(body: string): { body: string; truncation?: ChapterBodyTruncation } {
  const lines = body.split('\n')
  for (let index = 1; index < lines.length; index += 1) {
    if (!(lines[index - 1] || '').trim() && isChapterBoundary(lines[index] || '')) {
      const keptBody = lines.slice(0, index).join('\n').trimEnd()
      const removedCharacters = body.length - keptBody.length
      return {
        body: keptBody,
        truncation: {
          originalBodyCharacters: body.length,
          removedCharacters,
          large: removedCharacters > 300 || removedCharacters > body.length * 0.25,
        },
      }
    }
  }
  return { body }
}

/**
 * 从续写输出中提取标题并返回剥离标题后的正文。兼容真实产出过的格式：
 * - 开头的章节号行（「## 第 6 章」「第 88 章」）：章节号不是标题；若同行带尾巴（「第 3 章 锁孔里的光」）则尾巴是标题，否则看下一行
 * - 「【标题】HH」/《标题》/「标题」等包裹形态：尾部可带 H 评级标记（自定义提示词要求 H 数量标注），保留进标题
 * - 「标题：xxx」/「章节标题: xxx」/「Title: xxx」前缀
 * - 裸首行标题：长度 2-30、不以句末标点结尾、且紧跟空行（提示词要求"标题后空一行再写正文"）
 * - 裸首行与大纲标题完全一致时允许没有空行；不使用前缀匹配，避免误剥正文
 * - 正文中再次出现独立章节标题时，只保留第一章，防止多章内容混入同一草稿
 * - 发生章节边界截断时返回计数，由调用方留存原始输出并按阈值告警
 * 未识别到标题时原样返回，不破坏既有行为。
 */
export function parseContinuationTitle(raw: string, outlineTitle = ''): { title: string; body: string; truncation?: ChapterBodyTruncation } {
  const source = String(raw || '').replace(/\r\n/g, '\n').trimStart()
  const lines = source.split('\n')
  let index = 0
  let title = ''

  const numberLine = (lines[0] || '').trim().match(/^(?:#+\s*)?第\s*[0-9一二三四五六七八九十百千零两]+\s*[章节回]\s*(.*)$/)
  if (numberLine) {
    const tail = (numberLine[1] || '').trim()
    title = titleFromLine(tail) || cleanTitle(tail.replace(/^[\s:：、.．]+/, ''))
    index = 1
  }

  if (!title) {
    const line = (lines[index] || '').trim()
    if (!line) return { title: '', body: source.trim() }
    title = titleFromLine(line)
    if (!title && outlineTitle && line.length <= 40 && line === cleanTitle(outlineTitle)) {
      title = line
    }
    if (!title && line.length >= 2 && line.length <= 30 && !/[。！？!?…]$/.test(line) && !(lines[index + 1] || '').trim()) {
      title = cleanTitle(line)
    }
    if (title) index += 1
  }

  if (!title) return { title: '', body: source.trim() }
  const rest = lines.slice(index).join('\n').replace(/^\n+/, '').trim()
  // 剥离标题后正文为空，说明整个输出只是一行（如短测试文本），不算标题行
  if (!rest) return { title: '', body: source.trim() }
  return { title, ...firstChapterBody(rest) }
}

export async function generateWritingTitles(db: Db, opts: {
  userId: string
  novelId?: string
  content: string
  contextTitle?: string
  ipAddress?: string
  userAgent?: string
  taskId?: string
}): Promise<WritingTitlesResult> {
  if (!isTextAiConfigured()) throw new AiError('disabled', 'AI 文本服务未配置', 503)
  const provider = textProvider()
  const settings = await getAiSettings(db)
  const prompt = [
    '请为下面的中文网络小说正文拟定 1-3 个章节标题。标题要贴合正文的核心事件、情绪或悬念，简洁自然，避免剧透，不要使用书名号。',
    '只返回 JSON 数组，例如：["标题一","标题二","标题三"]，不要解释。',
    opts.contextTitle ? `已有标题或上下文：${opts.contextTitle}` : '',
    `正文：\n${cleanWritingText(opts.content)}`,
  ].filter(Boolean).join('\n\n')
  const res = await chat({ onIncomplete: partialUsageRecorder(db, { userId: opts.userId, provider: providerLabel(provider.baseUrl), novelId: opts.novelId, generationType: 'writing_title', ipAddress: opts.ipAddress, userAgent: opts.userAgent }),
    messages: [
      { role: 'system', content: '你是中文网络小说编辑，擅长根据正文提炼准确、有吸引力且不夸张的章节标题。' },
      { role: 'user', content: prompt },
    ],
    temperature: 0.7,
    maxTokens: settings.titleMaxTokens,
    timeoutMs: 120_000,
  })
  const titles = parseWritingTitles(res.text)
  if (!titles.length) throw new AiError('invalid', 'AI 未返回有效的标题候选')
  await recordUsage(db, {
    userId: opts.userId,
    model: res.model,
    provider: providerLabel(provider.baseUrl),
    promptTokens: res.promptTokens,
    completionTokens: res.completionTokens,
    ...usageAuditFields(res),
    costMillicents: res.cost * 100000,
    novelId: opts.novelId,
    generationType: 'writing_title',
    ipAddress: opts.ipAddress,
    userAgent: opts.userAgent,
  })
  return { titles, usage: { model: res.model, promptTokens: res.promptTokens, completionTokens: res.completionTokens } }
}

/**
 * 情节方向候选：给作者提供可直接用作续写指令的情节建议。
 * 与 write_outline 的区别是它不产出章节大纲，只产出若干条一句话的方向，
 * 作者选定一条后填进 instruction 即可——实测空指令会让模型自由发挥走向战斗线。
 */
export interface PlotSuggestion {
  /** 一句话的情节方向，可直接作为续写指令主体。 */
  direction: string
  /** 这条方向会推进什么（人物关系/势力冲突/伏笔回收），一句话。 */
  effect: string
}

/**
 * 把章节大纲拆成按章索引的片段。
 * 用途：多章续写时若把整份大纲发给每一章，模型无法判断该写哪一段；
 * 实测单章指令被原样复制到每章会导致同一场戏重写 N 遍。这里按章节标记切分，
 * 让第 N 章只拿到属于自己的那一段。
 *
 * 识别「第N章 / 第N節 / N. / N、」等常见标记；无法识别时返回空数组，
 * 由调用方退回「整份大纲 + 章序说明」的保守做法。
 */
export function splitOutlineByChapter(outline: string, expectedCount: number): string[] {
  const text = String(outline || '').replace(/\r\n?/g, '\n').trim()
  if (!text || expectedCount < 1) return []
  const lines = text.split('\n')
  // 章节标记：可带 Markdown 标题前缀（模型常输出「## 第1章 ...」）、
  // 中文数字或阿拉伯数字，可选「章/节/回」后缀，后接分隔符。
  const marker = /^\s*(?:#{1,6}\s*)?(?:第\s*([0-9一二三四五六七八九十百零两]+)\s*[章节回]|([0-9]+)\s*[.、)）:])\s*(.*)$/
  const cnDigits: Record<string, number> = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
  const cnToNumber = (raw: string): number => {
    if (/^[0-9]+$/.test(raw)) return Number(raw)
    // 只处理 1-99：中文网文大纲极少超过这个范围。
    const parts = raw.split('十')
    if (parts.length === 2) {
      const tens = parts[0] ? (cnDigits[parts[0]] ?? 0) : 1
      const ones = parts[1] ? (cnDigits[parts[1]] ?? 0) : 0
      return tens * 10 + ones
    }
    return cnDigits[raw] ?? 0
  }

  const sections = new Map<number, string[]>()
  let current: number | null = null
  const preamble: string[] = []
  for (const line of lines) {
    const match = marker.exec(line)
    if (match) {
      const index = cnToNumber(match[1] || match[2] || '')
      if (index >= 1) {
        current = index
        if (!sections.has(index)) sections.set(index, [])
        const tail = (match[3] || '').trim()
        if (tail) sections.get(index)!.push(tail)
        continue
      }
    }
    if (current === null) preamble.push(line)
    else sections.get(current)!.push(line)
  }
  if (!sections.size) return []

  // 按 1..expectedCount 输出；缺失的章节用空串占位，由调用方决定是否回退。
  const head = preamble.join('\n').trim()
  const out: string[] = []
  for (let i = 1; i <= expectedCount; i += 1) {
    const body = (sections.get(i) || []).join('\n').trim()
    // 第 1 章带上前言（通常是大纲的总述），其余章只带自己的段落。
    out.push(i === 1 && head ? `${head}\n${body}`.trim() : body)
  }
  return out
}

/**
 * 为多章续写中的单章组装创作指令。
 * - 当提供单章大纲时：以本章大纲为核心依据，严禁提前写后续章节；第 1 章附带总体创作背景作为全貌参考，
 *   第 2 章起坚决不注入全局概括指令，防止剧透与从头重新描写开场。
 * - 多章承接约束：只要不是第 1 章（chapterIndex > 0），强制注入承接上一章草稿尾部并严禁从头重复的指令。
 * - 未拆出单章大纲时：回退到使用总体 instruction 作为每章任务。
 */
export function buildContinuationChapterInstruction(opts: {
  chapterIndex: number
  totalCount: number
  chapterOutline?: string
  nextChapterOutline?: string
  hasPriorContext?: boolean
  instruction?: string
  targetWords?: number
  adaptStyle?: boolean
  lengthInOutput?: boolean
}): string {
  const { chapterIndex, totalCount, chapterOutline, nextChapterOutline, hasPriorContext, instruction, targetWords } = opts
  const priorContextConstraint = hasPriorContext && chapterIndex === 0
    ? opts.adaptStyle ? '承接最新事实与人物状态，不把已发生的事件再演一遍。' : '创作要求（前序承接）：沿用前文已发布章节的最新人物状态与既有事实，严禁时间线倒带、严禁推翻前文已发生状态。默认接续前文结尾；作者本次要求或本章大纲明确指定新的地点、时间或场景时，优先按该要求安排合理转场或时间过渡，并进入指定场景，不要因默认承接规则滞留原地点。不重复已经发生的事件。'
    : ''
  const continuationConstraint = chapterIndex <= 0 ? '' : opts.adaptStyle
    ? '创作要求（多章承接）：从上一稿的实际状态接续，已完成的步骤不重新发生。按作者要求转场。允许有叙事作用的回忆、插叙或视角转换，不改变当前事实。'
    : '创作要求（多章承接）：上一章已推进本方向的开局或前文剧情。本章承接上一章草稿的最新事实与人物状态继续推进，严禁重复已经发生的事件、人物出场或相同对话。默认接续上一章结尾；作者本章要求或本章大纲指定新地点、时间或场景时，优先合理转场进入指定场景，不要求留在上一章地点。【状态冲突裁决】：若上一章草稿实际结尾已提前推进了本章大纲的某些前置事件，以最新草稿的实际现状为事实基准顺延推进新情节；严禁时光倒流回旧起点，严禁将已发生的事件通过闪回或回忆重复描写。'

  const boundaryNotice = nextChapterOutline && nextChapterOutline.trim()
    ? `本章严格截止边界（下一章起笔点）：下一章大纲将从以下事件起笔：『${nextChapterOutline.trim()}』。本章描写一旦触及该事件或完成本章核心情节，必须立即在当前自然收尾或留白处停笔，严禁提前展开下一章的内容！`
    : ''

  const taskContent = chapterOutline
    ? [
        `本章大纲（按此写作本章内容，只推进本章情节，严禁提前写后续章节大纲的内容）：\n${chapterOutline}`,
        chapterIndex === 0 && instruction
          ? `总体创作背景（本批次总方向参考，本章只写本章大纲范围，不得提前写完后续章节情节）：\n${instruction}`
          : '',
      ].filter(Boolean).join('\n\n')
    : (instruction || '')

  const words = Math.max(300, Math.min(30000, Math.trunc(Number(targetWords) || 0)))
  const countNotice = opts.lengthInOutput || (opts.adaptStyle && targetWords) ? '' : `这是续写的第 ${chapterIndex + 1} 章，共 ${totalCount} 章。目标字数为本章正文约 ${words} 字（不计标题和空白，包含标点）。篇幅统一以此处目标值为准，其他描述中的字数不另立目标。请围绕这个篇幅安排情节与自然结尾，避免额外铺陈造成明显超长。`

  return [taskContent, boundaryNotice, priorContextConstraint, continuationConstraint, countNotice].filter(Boolean).join('\n\n')
}

/** 把模型输出解析成情节候选。容忍纯行列表与对象列表两种形态。 */
export function parsePlotSuggestions(text: string): PlotSuggestion[] {
  const source = cleanWritingText(text).trim()
  if (!source) return []
  // 优先按 JSON 解析：模型可能返回 [{direction, effect}]。
  const jsonStart = source.indexOf('[')
  const jsonEnd = source.lastIndexOf(']')
  if (jsonStart >= 0 && jsonEnd > jsonStart) {
    try {
      const parsed = JSON.parse(source.slice(jsonStart, jsonEnd + 1)) as unknown
      if (Array.isArray(parsed)) {
        const out: PlotSuggestion[] = []
        for (const item of parsed) {
          if (typeof item === 'string' && item.trim()) out.push({ direction: item.trim(), effect: '' })
          else if (item && typeof item === 'object') {
            const rec = item as Record<string, unknown>
            const direction = String(rec.direction ?? rec.plot ?? rec.text ?? '').trim()
            if (direction) out.push({ direction, effect: String(rec.effect ?? rec.reason ?? '').trim() })
          }
        }
        if (out.length) return out.slice(0, 6)
      }
    } catch {
      // 非 JSON，退回行解析
    }
  }
  // 行解析：去掉序号、项目符号与 markdown 标记，每行一条。
  return source
    .split('\n')
    .map((line) => line.replace(/^\s*(?:[-*•]|\d+[.、)）])\s*/, '').trim())
    .filter((line) => line.length >= 6 && !/^[{}\[\],]+$/.test(line))
    .slice(0, 6)
    .map((line) => ({ direction: line, effect: '' }))
}

/**
 * 生成情节方向候选。
 * 输入以最近章节上下文为主，附带作品题材，确保建议贴合当前剧情而非泛泛而谈。
 * 传入 contentPreferences 后，成人向作品的方向构成会随之调整——否则模型只能从
 * 上下文里猜作品尺度，实测会清一色给剧情线，作者拿不到可用的成人向方向。
 */
export async function generatePlotSuggestions(db: Db, opts: {
  userId: string
  novelId: string
  /** 从哪一章之后续写；缺省用最后一章。 */
  afterChapterId?: string
  analysisReferences?: AnalysisReferenceSelection[]
  /** 作者想要的侧重点；可为空。 */
  focus?: string
  /**
   * 作者本次选定的情节方向，通常直接取自上一步的推荐候选项。
   * 大纲模式必须围绕它展开分章，否则会绕开用户的选择按最近章节自行规划。
   */
  plotDirection?: string
  timeoutSeconds?: number
  writingBrief?: WritingBriefV1
  /**
   * 传了就产出分章大纲而非一行方向：按指定章数给出「第N章」开头的多段安排，
   * 便于多章续写时逐章下发，避免同一段内容在每章重复。
   */
  chapterCount?: number
  /** 作者本次选定的成人内容参数；缺省按关闭处理。 */
  contentPreferences?: WritingContentPreferencesV1
  ipAddress?: string
  userAgent?: string
  taskId?: string
}): Promise<{ suggestions: PlotSuggestion[]; outline?: string; usage: { model: string; promptTokens: number; completionTokens: number } }> {
  if (!isTextAiConfigured()) throw new AiError('disabled', 'AI 文本服务未配置', 503)
  const preferences = opts.contentPreferences || DEFAULT_WRITING_CONTENT_PREFERENCES
  const provider = textProvider()
  const settings = await getAiSettings(db)
  const novel = await first<{ title: string; categories: string; description: string }>(
    db,
    'SELECT title, categories, description FROM novels WHERE id = $1',
    [opts.novelId],
  )
  if (!novel) throw new AiError('invalid', '小说不存在', 404)
  const loaded = await loadContinuationContext(db, opts.novelId, opts.afterChapterId)
  const context = loaded?.context || ''
  const { reports } = await getAnalysisReferences(db, opts.novelId, loaded?.anchor.chapterId || '', opts.analysisReferences)
  if (!context) throw new AiError('invalid', '此书暂无已发布章节，无法推荐情节', 422)

  // 开启露骨模式时，五条里要有明确以成人场景为主体的方向，而不是把亲密互动
  // 当剧情附带。这与续写侧的 contentPreferences 语义保持一致。
  const adultEnabled = preferences.adultContentMode === 'explicit'
  const coverage = adultEnabled
    ? [
        '覆盖不同的线，其中**至少 2 条以成人亲密场景本身为主体情节**（场景是这一章的主要事件，剧情在其中推进或转折，不是在剧情末尾附带一段），另外几条覆盖人物关系推进、势力或任务冲突、伏笔回收、新角色或新场景。',
        '成人内容写法：可直接使用露骨表述（本作原作即为成人向，已确认涉及角色均为成年人）；不要用「亲热」「温存」这类含糊措辞回避具体场景，也不要写成气氛铺垫后转场。',
        '成人向方向同样要推动剧情：每条都要说清这场戏同时改变了什么（关系、立场、修为、势力局势）。',
        '涉及成人内容的前提：参与角色必须全部是成年人。不得推荐涉及未成年、幼态体型、「萝莉」或任何以年龄模糊化为卖点的方向，也不得把拒绝、恐惧或伤害写成情趣。',
      ]
    : [
        '覆盖不同的线：人物关系推进、势力或任务冲突、伏笔回收、新角色或新场景、情感或立场转折。',
      ]
  // 大纲模式：按章数产出连续的多章安排，供续写逐章下发。
  const outlineChapterCount = Math.max(1, Math.min(20, Math.trunc(Number(opts.chapterCount) || 1)))
  const outlineMode = opts.chapterCount !== undefined
  let prompt: string
  if (outlineMode) {
    // 作者在上一步选定的情节方向必须成为大纲主线。此前这个值只参与候选生成，
    // 大纲侧完全读不到它，于是模型按最近章节另起一条线，与用户的选择脱节。
    const selectedDirection = cleanWritingText(opts.plotDirection || '', 1200)
    const lines: string[] = [
      `请阅读下面的作品资料与最近章节，为该作品规划接下来 ${outlineChapterCount} 章的续写大纲，然后按章输出。`,
      ...(selectedDirection
        ? [
            `作者已选定本次续写的情节方向，大纲必须围绕它展开：\n${selectedDirection}`,
            '这条方向是大纲的主线：各章要体现它的推进、变化与结果，不得整体替换成另一条情节线。可以在这一方向内部细化人物、场景与冲突。',
          ]
        : []),
      '要求：',
      `1. 输出 ${outlineChapterCount} 个章节段落，每段以「第N章 标题」开头（N 从 1 到 ${outlineChapterCount}，用阿拉伯数字），标题后换行写该章内容。`,
      '2. 每章写清：这一章发生什么、谁参与、推进哪条线、结尾停在什么状态。每章 60-120 字。',
      '3. 各章之间要有承接与递进，是一条连续的故事线而非并列的备选方案；后一章必须接着前一章的结果往下走。',
      '4. 必须紧扣原文已出现的人物、设定和未完成的线索，不得凭空发明世界观。',
    ]
    if (adultEnabled) {
      lines.push('5. 成人向作品：至少一半章节要以成人亲密场景为主体情节，场景是那一章的主要事件、剧情在其中推进或转折；可直接使用露骨表述，不要用含糊措辞回避或写成转场。')
      lines.push('6. 涉及成人内容的前提：参与角色必须全部是成年人，不得涉及未成年、幼态体型或年龄模糊化。')
    }
    lines.push(`${adultEnabled ? 7 : 5}. 只输出大纲本身，不要写评价、说明或额外文字。`)
    if (opts.focus) lines.push(`作者希望侧重：${opts.focus}`)
    lines.push(`作品：《${novel.title}》${novel.categories ? `（题材：${novel.categories}）` : ''}`)
    if (novel.description) lines.push(`简介：${novel.description.slice(0, 300)}`)
    if (adultEnabled) lines.push(formatWritingContentPreferences(preferences))
    lines.push(`最近章节：\n${context.slice(0, 12_000)}`)
    prompt = lines.join('\n\n')
  } else {
    prompt = [
      '请阅读下面的作品资料与最近章节，为该作品续写推荐 5 个不同的情节方向。',
      '要求：',
      '1. 每个方向写成一句可直接交给作者用的续写指令，说清「这一章发生什么、谁参与、推进什么」。',
      `2. 五个方向要彼此明显不同，${coverage[0]}`,
      ...coverage.slice(1).map((line, i) => `${i + 3}. ${line}`),
      `${coverage.length + 2}. 必须紧扣原文已出现的人物、设定和未完成的线索，不得凭空发明世界观。`,
      `${coverage.length + 3}. 每条 40-80 字，具体到场景，不要写成「继续推进剧情」这类空话。`,
      `${coverage.length + 4}. 不要评价、不要解释、不要编号以外的多余文字。`,
      '只返回 JSON 数组，每项形如 {"direction":"...","effect":"..."}，effect 用一句话说明这条线会改变什么。',
      opts.focus ? `作者希望侧重：${opts.focus}` : '',
      `作品：《${novel.title}》${novel.categories ? `（题材：${novel.categories}）` : ''}`,
      novel.description ? `简介：${novel.description.slice(0, 300)}` : '',
      adultEnabled ? formatWritingContentPreferences(preferences) : '',
      `最近章节：\n${context.slice(0, 12_000)}`,
    ].filter(Boolean).join('\n\n')
  }

  prompt += '\n\n' + formatAnalysisReferences(reports)
  const planningBrief = formatPlanningWritingBrief(opts.writingBrief)
  if (planningBrief) prompt += `\n\n${planningBrief}`

  const chatOptions: AiChatOptions = {
    messages: [
      {
        role: 'system',
        content: outlineMode
          ? (adultEnabled
            ? '你是中文网络小说策划编辑，擅长根据已有剧情规划连续的多章续写大纲。涉及成人内容时，参与角色必须全部是成年人；不得出现涉及未成年、幼态体型或年龄模糊化的内容。'
            : '你是中文网络小说策划编辑，擅长根据已有剧情规划连续的多章续写大纲。')
          : (adultEnabled
            ? '你是中文网络小说策划编辑，擅长根据已有剧情给出具体、可执行、彼此不同的续写方向。涉及成人内容时，参与角色必须全部是成年人；不得推荐涉及未成年、幼态体型或年龄模糊化的方向。'
            : '你是中文网络小说策划编辑，擅长根据已有剧情给出具体、可执行、彼此不同的续写方向。'),
      },
      { role: 'user', content: prompt },
    ],
    temperature: 0.9,
    // 5 条 40-80 字的候选加上 JSON 结构约需 600-900 token；多章大纲更长（最高 20 章）。
    // 在开启思考（low/high/inherit）时，推理模型思考阶段会先消耗 1,500-3,000 Token，
    // 因此在非 disabled 模式下提供充足的 6,000 Token（大纲 8,000 Token），防止思考吃满上限截断正文。
    // 流式逐段传输；上游超时仍受模型供应商与网关限制。
    maxTokens: outlineMode
      ? Math.min(settings.writingMaxTokens || 8000, 8000)
      : settings.writingReasoningMode !== 'disabled'
        ? Math.min(settings.writingMaxTokens || 6000, 6000)
        : Math.min(settings.plotStateMaxTokens || 2000, 2000),
    reasoningMode: settings.writingReasoningMode,
    timeoutMs: normalizePlotTimeoutSeconds(opts.timeoutSeconds) * 1000,
    retryOnTimeout: false,
    onIncomplete: partialUsageRecorder(db, {
      userId: opts.userId,
      provider: providerLabel(provider.baseUrl),
      novelId: opts.novelId,
      generationType: outlineMode ? 'plot_outline' : 'plot_suggestion',
      ipAddress: opts.ipAddress,
      userAgent: opts.userAgent,
    }),
  }
  const res = settings.writingStreamEnabled
    ? await chatStream(chatOptions, () => {})
    : await chat({ ...chatOptions, stream: false })
  const usage = { model: res.model, promptTokens: res.promptTokens, completionTokens: res.completionTokens }
  const commonUsage = {
    userId: opts.userId,
    model: res.model,
    provider: providerLabel(provider.baseUrl),
    promptTokens: res.promptTokens,
    completionTokens: res.completionTokens,
    ...usageAuditFields(res),
    costMillicents: res.cost * 100000,
    novelId: opts.novelId,
    generationType: outlineMode ? 'plot_outline' : 'plot_suggestion',
    ipAddress: opts.ipAddress,
    userAgent: opts.userAgent,
  }

  if (outlineMode) {
    // 直接回原始文本：它本身就是要填进大纲框的内容，前端再解析章节数提示。
    const outline = res.text.trim()
    if (!outline) throw new AiError('invalid', 'AI 未返回有效的大纲')
    await recordUsage(db, commonUsage)
    return { suggestions: [], outline, usage }
  }

  const suggestions = parsePlotSuggestions(res.text)
  if (!suggestions.length) throw new AiError('invalid', 'AI 未返回有效的情节方向')
  await recordUsage(db, commonUsage)
  return { suggestions, usage }
}

export async function generateWriting(db: Db, opts: {
  userId: string
  novelId: string
  kind: 'write_outline' | 'write_chapter' | 'continue'
  title: string
  instruction: string
  outline?: string
  /** 当 AI 未输出标题行时，可作为兜底的章节标题（如来自大纲分章标题）。 */
  outlineTitle?: string
  context?: string
  maxTokens?: number
  temperature?: number
  targetWords?: number
  chapterCount?: number
  batchId?: string
  batchIndex?: number
  batchCount?: number
  chapterTask?: Parameters<typeof buildContinuationChapterInstruction>[0]
  ipAddress?: string
  userAgent?: string
  taskId?: string
  /** 服务端冻结的续写画像；存在时包括空串也不能回退到全局画像。 */
  profileOverrides?: { style?: string; relationship?: string; plot?: string }
  continuationSnapshot?: ContinuationSnapshotV1
  /** 原始选定情节，不含逐章注入的大纲与系统要求。 */
  plotDirection?: string
  /** 服务端校验并冻结的用户创作要求。 */
  writingBrief?: WritingBriefV1
  agentContext?: AgentWritingContext
  resumeText?: string
  /** 新任务使用五层提示词编译器；旧任务缺字段时保留 legacy 消息协议。 */
  promptPipelineVersion?: number
  /** 新编译器使用独立的本批草稿材料；legacy 仍沿用拼接后的上下文。 */
  batchDrafts?: Array<{ index: number; text: string }>
  profileSources?: Record<string, unknown>
  profileOrigins?: Record<string, 'automatic' | 'manual' | 'legacy'>
  /** 服务端校验并冻结的成人内容参数。 */
  contentPreferences?: WritingContentPreferencesV1
}): Promise<WritingResult> {
  if (!isTextAiConfigured()) throw new AiError('disabled', 'AI 文本服务未配置', 503)
  const promptPipelineVersion = opts.promptPipelineVersion === undefined ? WRITING_PROMPT_PIPELINE_VERSION : Number(opts.promptPipelineVersion)
  if (!Number.isInteger(promptPipelineVersion) || (promptPipelineVersion !== 1 && promptPipelineVersion !== WRITING_PROMPT_PIPELINE_VERSION)) {
    throw new AiError('invalid', `不支持的 AI 提示词流水线版本：${String(opts.promptPipelineVersion)}`, 422)
  }
  const contentPreferencesResult = validateWritingContentPreferences(opts.contentPreferences)
  if (contentPreferencesResult.error) throw new AiError('invalid', contentPreferencesResult.error, 422)
  const contentPreferences = contentPreferencesResult.preferences || { ...DEFAULT_WRITING_CONTENT_PREFERENCES }
  const bookSnapshot = await captureBookSnapshot(db, opts.novelId, JSON.stringify({ continuationSnapshot: opts.continuationSnapshot }))
  bookSnapshot.title = opts.title || bookSnapshot.title
  const provider = textProvider()
  const settings = await getAiSettings(db)
  const analysisReferences = opts.continuationSnapshot?.analysisReferences || []
  const usePipeline = promptPipelineVersion === WRITING_PROMPT_PIPELINE_VERSION
  // Only ordinary books opt in. Unknown ratings and protected snapshots retain the previous messages.
  const rating = usePipeline && opts.kind !== 'write_outline' && opts.novelId
    ? (await first<{ content_rating: string }>(db, 'SELECT content_rating FROM novels WHERE id=$1', [opts.novelId]))?.content_rating : undefined
  const adaptStyle = usePipeline && opts.kind !== 'write_outline' && contentPreferences.adultContentMode === 'off' &&
    opts.continuationSnapshot?.contentPreferences?.adultContentMode !== 'explicit' && (!opts.novelId || rating === 'general')
  const instruction = opts.chapterTask ? buildContinuationChapterInstruction({ ...opts.chapterTask, adaptStyle }) : opts.instruction
  let system = ''
  let user = ''
  let compilation: WritingPromptCompilation | undefined
  /** 运营提示词被编译期改写删掉的条款；只有露骨档 + 虚构题材分级可能非空。 */
  let operatorPromptRemoved: OperatorPromptHit[] = []
  if (usePipeline) {
    const compiled = compileWritingPrompt({
      kind: opts.kind,
      title: opts.title,
      instruction, adaptStyle, referenceOnly: rating === 'restricted',
      outline: opts.outline,
      context: opts.context,
      targetWords: opts.targetWords,
      agentContext: opts.agentContext,
      chapterCount: opts.chapterCount,
      batchIndex: opts.batchIndex,
      writingBrief: opts.writingBrief,
      batchDrafts: opts.batchDrafts,
      continuationSnapshot: opts.continuationSnapshot,
      contentPreferences,
      writingSystemPrompt: settings.writingSystemPrompt,
    })
    system = compiled.system
    user = compiled.user
    compilation = compiled
    operatorPromptRemoved = compiled.operatorPromptRemoved || []
  } else {
    const baseSystem = opts.kind === 'write_outline'
      ? '你是中文网络小说策划编辑。请输出可执行的章节大纲，包含主线冲突、人物目标、关键转折和章节安排。只输出内容，不要解释。'
      : settings.writingSystemPrompt
    const systemParts = [baseSystem]
    if (opts.kind === 'continue' || opts.kind === 'write_chapter') {
      systemParts.push('本次请求只能创作一章。只在开头输出一次章节标题，正文中不得出现下一章、上一章或任何额外章节标题；写完本章立即停止。')
      systemParts.push('首行必须使用「标题：章节名」，随后空一行再写正文；不要单独输出裸标题或章节序号。')
    }
    systemParts.push(formatWritingContentPreferences(contentPreferences))
    system = systemParts.join('\n\n')
    const optionInstructions = [
      opts.targetWords ? `Target length: approximately ${Math.max(300, Math.min(30000, Math.trunc(opts.targetWords)))} Chinese characters.` : '',
      opts.chapterCount && opts.chapterCount > 1 ? `Continuation chapter count: ${Math.max(1, Math.min(20, Math.trunc(opts.chapterCount)))} chapters.` : '',
      opts.kind === 'continue' || opts.kind === 'write_chapter' ? '本次仅生成一章；不得继续输出下一章或额外章节标题。' : '',
    ].filter(Boolean)
    const briefParts = formatWritingBrief(opts.writingBrief, opts.batchIndex || 1)
    user = [
      ...optionInstructions,
      `作品：《${opts.title || '未命名作品'}》`,
      briefParts.structured,
      briefParts.goal,
      instruction ? `补充创作要求：${instruction}` : '',
      opts.outline ? `大纲：\n${cleanWritingText(opts.outline)}` : '',
      formatAnalysisReferences(analysisReferences),
      opts.context ? `已有剧情上下文：\n${cleanWritingText(opts.context)}` : '',
    ].filter(Boolean).join('\n\n')
  }
  const temperature = opts.temperature ?? settings.writingTemperature
  const maxTokens = opts.maxTokens ?? settings.writingMaxTokens
  const ownsTask = !opts.taskId
  const taskId = opts.taskId || (await createAiTask(db, { userId: opts.userId, novelId: opts.novelId, kind: opts.kind, prompt: user })).id
  const started = await updateAiTask(db, taskId, { status: 'running', step: 'AI 正在生成', prompt: user })
  if (!started) throw new AiError('invalid', '任务已停止')
  const stopHeartbeat = startAiTaskHeartbeat(db, taskId)
  const usageContext = {
    usageId: newId('aiuse'),
    taskId: opts.kind === 'continue' ? taskId : undefined,
    userId: opts.userId,
    provider: providerLabel(provider.baseUrl),
    novelId: opts.novelId,
    generationType: opts.kind,
    ipAddress: opts.ipAddress,
    userAgent: opts.userAgent,
  }
  const isChapter = opts.kind === 'continue' || opts.kind === 'write_chapter'
  const manuscript = isChapter && opts.agentContext && (opts.chapterCount ?? 1) === 1 && (opts.batchCount ?? 1) === 1
    ? manuscriptWriter(db, opts.agentContext.sessionId, taskId, opts.resumeText) : undefined
  const progress = createTextProgressReporter(db, taskId, manuscript ? { previewLimit: 24000 } : {})
  try {
    if (settings.writingStreamEnabled) await progress.start()
    const request: AiChatOptions = {
      onRequestAttempt: usageContext.taskId ? aiTaskRequestRecorder(db, usageContext.taskId) : undefined,
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      temperature,
      maxTokens: Math.min(1000000, Math.max(300, maxTokens)),
      timeoutMs: 600000,
      reasoningMode: settings.writingReasoningMode,
    }
    if (opts.resumeText) {
      request.messages.push({ role: 'assistant', content: opts.resumeText }, { role: 'user',
        content: '上文为本章未完成稿，只接着最后一个字写到本章结束，不重复已有段落或标题，不另起一章。若末句未完先接完该句。只返回新增正文。' })
      if (settings.writingStreamEnabled) await progress.onDelta(opts.resumeText)
    }
    const useStages = !opts.resumeText && usePipeline && isChapter && settings.stagedChapterEnabled && supportsStagedWriting(provider) && !!opts.agentContext
    if (useStages) {
      usageContext.taskId = taskId
      request.onRequestAttempt = aiTaskRequestRecorder(db, taskId)
    }
    const call = async (stage: WritingStage, options: AiChatOptions) => {
      const context = stage === 'body' ? usageContext : {
        ...usageContext, usageId: newId('aiuse'), generationType: opts.kind + '_' + stage,
      }
      if (useStages) {
        const step = { plan: '构思本章并核对衔接', body: '正在撰写正文', resume: '正在接续截断的正文' }[stage]
        if (!await isAiTaskActive(db, taskId) || !await updateAiTask(db, taskId, { step }))
          throw new AiError('cancelled', '任务已停止', 409)
        const active = textProvider()
        if (active.baseUrl !== provider.baseUrl || active.model !== provider.model || active.apiKey !== provider.apiKey)
          throw new AiError('conflict', '写作供应商已切换，请重新生成', 409)
      }
      const audit = partialUsageRecorder(db, context)
      const invocation = { ...options, onIncomplete: audit, onRequestAttempt: request.onRequestAttempt }
      const answer = stage === 'body' && settings.writingStreamEnabled
        ? await chatStream({ ...invocation, onProgress: progress.onProgress }, async delta => {
            await manuscript?.append(delta)
            await progress.onDelta(delta)
          })
        : await chat({ ...invocation, stream: false })
      // 各阶段独立幂等记账，停止任务也不能抹掉已发生的调用。
      await audit(answer)
      return answer
    }
    const staged = useStages && opts.agentContext
      ? await writeStagedChapter({
        request, total: request.maxTokens!, agent: opts.agentContext, call,
        words: opts.agentContext.length?.words || opts.targetWords || 0,
        style: compilation?.chapterStyle, references: compilation?.planningReferences,
        instruction: adaptStyle ? [instruction, opts.outline].filter(Boolean).join('\n') : opts.outline || instruction, pace: opts.writingBrief?.pace,
        tail: opts.batchDrafts?.at(-1)?.text || opts.agentContext.priorDraft?.text || opts.context || '',
      }) : undefined
    const generated = staged?.result ?? await call('body', request)
    if (opts.resumeText && (!generated.text.trim() || generated.refusal || generated.text.startsWith(opts.resumeText)))
      throw new AiError('invalid', '没有收到有效的接续正文，原稿已保留', 422)
    const res = opts.resumeText ? { ...generated, text: opts.resumeText + generated.text } : generated
    if (!(await isAiTaskActive(db, taskId))) throw new AiError('invalid', '任务已停止')
    // 续写/新写章节：解析 AI 输出的首行标题（提示词要求输出标题），标题存入 params_json.draftTitle
    // 供发布时自动填充；若 AI 漏输出了标题行，优先使用大纲中提取的章节标题作为兜底；
    // 正文剥掉标题行后落库，避免标题混入章节正文。
    const fallbackTitle = (opts.kind === 'continue' || opts.kind === 'write_chapter') && opts.outlineTitle ? cleanTitle(opts.outlineTitle) : ''
    const parsedTitle = isChapter && !containsWritingProcess(res.text) ? parseContinuationTitle(res.text, fallbackTitle) : null
    const effectiveDraftTitle = parsedTitle?.title || fallbackTitle
    const resultText = parsedTitle?.title ? parsedTitle.body : res.text
    const firstLines = res.text.trimStart().replace(/\r\n/g, '\n').split('\n')
    const firstLine = (firstLines[0] || '').trim()
    const titleNeedsReview = !!parsedTitle && !parsedTitle.title && firstLine.length >= 2 && firstLine.length <= 40
      && !/[。！？!?…，,：:；;]/.test(firstLine) && !!firstLines[1]?.trim()
    const previous = opts.batchDrafts?.at(-1)?.text || opts.agentContext?.priorDraft?.text || opts.context || ''
    const referenceIssues = outputChecks(resultText, opts.agentContext)
    const generation = await withTx(db, async q => {
      const active = await q<{ status: string }>('SELECT status FROM ai_tasks WHERE id=$1 FOR UPDATE', [taskId])
      if (!['queued', 'running'].includes(active.rows[0]?.status || '')) throw new AiError('invalid', '任务已停止')
      if (!await isAiTaskActive({ query: q }, taskId)) throw new AiError('invalid', '任务租约已失效')
      if (manuscript) await q('DELETE FROM ai_agent_manuscripts WHERE task_id=$1', [taskId])
      return saveGeneration({ query: q }, {
      bookSnapshot,
      novelId: opts.novelId,
      chapterId: '',
      kind: opts.kind,
      model: res.model,
      paramsJson: JSON.stringify({
        version: 6,
        ...(opts.kind === 'continue' ? { plotDirection: (opts.plotDirection ?? opts.instruction).trim() } : {}),
        ...(usePipeline ? { promptPipelineVersion: WRITING_PROMPT_PIPELINE_VERSION } : {}),
        temperature,
        maxTokens,
        reasoningMode: staged ? 'disabled' : settings.writingReasoningMode || 'inherit',
        ...(staged ? { writingStages: staged.stages, writingRecovery: staged.recovery } : {}),
        performance: { ...progress.metrics(), outputCharacters: res.text.length, resultCharacters: resultText.length, finishReason: res.finishReason || '', reasoningTokens: res.reasoningTokens ?? null, completionTokens: res.completionTokens, streamRequested: !!settings.writingStreamEnabled, streamed: !!res.streamed },
        ...(isChapter ? { writingQuality: {
          version: 1, originalRevision: generationContentRevision(resultText), finishReason: res.finishReason || '',
          upstreamIncomplete: res.truncated === true, titleNeedsReview,
          repeatedOpening: detectRepeatedOpening(resultText, previous),
          repeatedPhrase: opts.agentContext && opts.kind === 'continue' ? repeatedNarration(resultText, previous) : undefined,
        } } : {}),
        // 章节边界仍可能存在歧义；保留截断前原文，避免误判后不可恢复地丢失正文。
        ...(parsedTitle?.truncation ? { chapterBoundaryTruncation: { ...parsedTitle.truncation, originalText: res.text } } : {}),
        targetWords: opts.agentContext?.length?.kind === 'minimum' ? 0 : opts.agentContext?.length?.words || opts.targetWords || 0,
        ...(opts.agentContext?.length?.kind === 'minimum' ? { minimumWords: opts.agentContext.length.words } : {}),
        chapterCount: opts.chapterCount || 1,
        contentPreferences,
        // 编译期改写过的运营提示词条款必须留痕：管理员改了后台提示词却不知道
        // 它被削过，是这类改写最危险的失败模式。
        ...(operatorPromptRemoved.length ? { systemPromptPatch: operatorPromptRemoved } : {}),
        ...(opts.taskId ? { taskId: opts.taskId } : {}),
        ...(opts.agentContext?.chapterPlan ? { agentChapterPlan: opts.agentContext.chapterPlan, agentSessionId: opts.agentContext.sessionId } : {}),
        ...(opts.agentContext?.afterChapterId !== undefined ? { agentAfterChapterId: opts.agentContext.afterChapterId } : {}),
        ...(opts.agentContext?.priorDraft ? { agentPriorDraft: { id: opts.agentContext.priorDraft.id, revision: opts.agentContext.priorDraft.revision } } : {}),
        ...(compilation && opts.agentContext ? { writingInputReceipt: writingInputReceipt(compilation, res.model, opts.agentContext,
          opts.continuationSnapshot?.context.trim() === opts.context?.trim() ? opts.continuationSnapshot?.contextChapters || [] : []) } : {}),
        ...(referenceIssues ? { referenceCheck: {
          revision: generationContentRevision(resultText), warnings: referenceIssues,
        } } : {}),
        ...(effectiveDraftTitle ? { draftTitle: effectiveDraftTitle } : {}),
        ...(opts.batchId ? { batchId: opts.batchId, batchIndex: opts.batchIndex || 1, batchCount: opts.batchCount || 1 } : {}),
        ...(opts.continuationSnapshot ? { continuationSnapshot: opts.continuationSnapshot } : {}),
      }),
      prompt: user,
      result: resultText,
      status: 'draft',
      createdBy: opts.userId,
      })
    })
    if (parsedTitle?.truncation?.large) {
      // 日志只记标识和计数；小说原文保存在同一草稿的 params_json 中。
      console.warn('[ai-writing] large chapter boundary truncation; original output retained', {
        generationId: generation.id,
        originalBodyCharacters: parsedTitle.truncation.originalBodyCharacters,
        removedCharacters: parsedTitle.truncation.removedCharacters,
      })
    }
    if (!(await isAiTaskActive(db, taskId))) throw new AiError('invalid', '任务已停止')
    if (settings.writingStreamEnabled) await updateAiTask(db, taskId, { result: '' })
    if (ownsTask) await updateAiTask(db, taskId, { status: 'completed', current: 1, step: '已完成' })
    return { generation, usage: { model: res.model, promptTokens: res.promptTokens, completionTokens: res.completionTokens } }
  } catch (error) {
    await manuscript?.save().catch(() => console.error('[writing] 未完成稿最后一次保存失败', taskId))
    await progress.flush(true).catch(() => {})
    throw error
  } finally {
    stopHeartbeat()
  }
}

export async function generateContinuationChapters(db: Db, opts: {
  userId: string
  novelId: string
  title: string
  instruction: string
  context: string
  /**
   * 章节大纲。多章续写时按章拆分，第 N 章只拿到属于自己的片段；
   * 拆不出章节标记时作为参考材料整体注入。
   */
  outline?: string
  maxTokens?: number
  temperature?: number
  targetWords?: number
  chapterCount?: number
  batchId?: string
  ipAddress?: string
  userAgent?: string
  taskId?: string
  /** 断点恢复：从第几章开始（0-based），默认 0。 */
  startIndex?: number
  /** 断点恢复：已生成的草稿，按 batchIndex 升序，用于跳过重生成并构建衔接上下文。 */
  existingDrafts?: BatchDraft[]
  profileOverrides?: { style?: string; relationship?: string; plot?: string }
  continuationSnapshot?: ContinuationSnapshotV1
  writingBrief?: WritingBriefV1
  agentContext?: AgentWritingContext
  resumeText?: string
  promptPipelineVersion?: number
  contentPreferences?: WritingContentPreferencesV1
}): Promise<WritingBatchResult> {
  const count = Math.max(1, Math.min(20, Math.trunc(Number(opts.chapterCount) || 1)))
  const startIndex = Math.max(0, Math.min(count, Math.trunc(Number(opts.startIndex) || 0)))
  // 断点恢复：已生成草稿参与返回值与上下文，避免重新生成已有章节
  const drafts = (opts.existingDrafts || []).filter((d) => d.batchIndex > 0 && d.batchIndex <= count).sort((a, b) => a.batchIndex - b.batchIndex)
  const generations: Generation[] = drafts.map((d) => ({ id: d.id, novelId: d.novelId, chapterId: d.chapterId, kind: d.kind, model: d.model, result: d.result, status: d.status, createdAt: d.createdAt }))
  // 断点恢复：把已生成章节串接进上下文，保证后续章节与前文衔接
  let context = opts.context
  for (const d of drafts) {
    context = appendContinuationTail(context, d.batchIndex, d.result)
  }
  // 新编译器把批次草稿作为独立材料块传递；旧协议继续使用原来的上下文拼接。
  let batchDrafts = drafts.map((draft) => ({ index: draft.batchIndex, text: draft.result }))
  const promptPipelineVersion = opts.promptPipelineVersion === undefined ? WRITING_PROMPT_PIPELINE_VERSION : Number(opts.promptPipelineVersion)
  if (!Number.isInteger(promptPipelineVersion) || (promptPipelineVersion !== 1 && promptPipelineVersion !== WRITING_PROMPT_PIPELINE_VERSION)) {
    throw new AiError('invalid', `不支持的 AI 提示词流水线版本：${String(opts.promptPipelineVersion)}`, 422)
  }
  const usePipeline = promptPipelineVersion === WRITING_PROMPT_PIPELINE_VERSION
  let usage = { model: '', promptTokens: 0, completionTokens: 0 }
  // 调用方（后台任务模式）可传入 batchId，保证任务行与草稿的批次号一致
  const batchId = opts.batchId || `continue_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
  const taskId = opts.taskId || (await createAiTask(db, { userId: opts.userId, novelId: opts.novelId, kind: 'continue', total: count, batchId, prompt: opts.instruction })).id
  // 大纲按章拆分：整份大纲发给每一章会让模型分不清该写哪一段，
  // 拆分后第 N 章只拿到属于自己的部分。识别不出章节标记时退回空数组，
  // 此时仍把整份大纲当参考材料注入，不阻断生成。
  const outlineByChapter = opts.outline ? splitOutlineByChapter(opts.outline, count + startIndex) : []
  const hasPerChapterOutline = outlineByChapter.some((section) => section.length > 0)

  for (let index = startIndex; index < count; index += 1) {
    if (!(await isAiTaskActive(db, taskId))) break
    const chapterOutline = hasPerChapterOutline ? outlineByChapter[index] : ''
    const outlineTitle = hasPerChapterOutline ? extractOutlineChapterTitle(outlineByChapter[index] || '') : ''
    const nextChapterOutline = hasPerChapterOutline && index + 1 < count ? outlineByChapter[index + 1] : undefined
    const chapterTask = {
      chapterIndex: index,
      totalCount: count,
      chapterOutline,
      nextChapterOutline,
      hasPriorContext: !opts.agentContext?.priorDraft,
      instruction: opts.instruction,
      targetWords: opts.targetWords,
      lengthInOutput: usePipeline && !!opts.agentContext?.length,
    }
    const result = await generateWriting(db, {
      ...opts,
      kind: 'continue',
      title: opts.title,
      chapterTask,
      outline: hasPerChapterOutline ? '' : opts.outline,
      outlineTitle,
      context: usePipeline ? opts.context : context,
      chapterCount: 1,
      batchId,
      batchIndex: index + 1,
      batchCount: count,
      taskId,
      plotDirection: opts.instruction.trim(),
      profileOverrides: opts.profileOverrides,
      continuationSnapshot: opts.continuationSnapshot,
      writingBrief: opts.writingBrief,
      promptPipelineVersion,
      contentPreferences: opts.contentPreferences,
      batchDrafts: usePipeline ? batchDrafts : undefined,
    })
    generations.push(result.generation)
    if (!(await isAiTaskActive(db, taskId))) break
    await updateAiTask(db, taskId, { current: index + 1, total: count, step: `已生成第 ${index + 1} / ${count} 章` })
    if (opts.taskId) await updateAiTask(db, opts.taskId, { current: index + 1, total: count, step: `已生成第 ${index + 1} / ${count} 章` })
    usage = {
      model: result.usage.model,
      promptTokens: usage.promptTokens + result.usage.promptTokens,
      completionTokens: usage.completionTokens + result.usage.completionTokens,
    }
    if (usePipeline) batchDrafts = [...batchDrafts, { index: index + 1, text: result.generation.result }]
    else context = appendContinuationTail(context, index + 1, result.generation.result)
  }

  if (await isAiTaskActive(db, taskId)) {
    await updateAiTask(db, taskId, { status: generations.length === count ? 'completed' : 'cancelled', current: generations.length, total: count, step: generations.length === count ? '已完成' : '已取消' })
  }
  return { generations, usage }
}

export async function recentNovelContext(db: Db, novelId: string, afterChapterId?: string): Promise<string> {
  const result = await loadContinuationContext(db, novelId, afterChapterId)
  return result?.context || ''
}

/** 读取实际起点并构造确定性尾部上下文；无章节返回 undefined，由路由映射为 422。 */
export async function loadContinuationContext(db: Db, novelId: string, afterChapterId?: string): Promise<{
  context: string; anchor: ContinuationAnchor; contextChapters: AgentWritingInputReceipt['chapters']; anchorEnding: string
} | undefined> {
  const requested = String(afterChapterId || '').trim()
  const anchor = requested
    ? await first<{ id: string; title: string; sort_order: number }>(db, 'SELECT id, title, sort_order FROM chapters WHERE id = $1 AND novel_id = $2', [requested, novelId])
    : await first<{ id: string; title: string; sort_order: number }>(db, 'SELECT id, title, sort_order FROM chapters WHERE novel_id = $1 ORDER BY sort_order DESC, id DESC LIMIT 1', [novelId])
  if (requested && !anchor) throw new AiError('invalid', '起点章节不存在或不属于该小说', 404)
  if (!anchor) return undefined
  const ordinal = await first<{ count: number }>(
    db,
    'SELECT COUNT(*)::int AS count FROM chapters WHERE novel_id = $1 AND (sort_order < $2 OR (sort_order = $2 AND id <= $3))',
    [novelId, Number(anchor.sort_order) || 0, String(anchor.id)],
  )
  const rows = await all<{ id: string; title: string; content: string; sort_order: number; search_revision: number }>(
    db,
    'SELECT id, title, content, sort_order, search_revision FROM chapters WHERE novel_id = $1 AND (sort_order < $2 OR (sort_order = $2 AND id <= $3)) ORDER BY sort_order DESC, id DESC LIMIT 3',
    [novelId, Number(anchor.sort_order) || 0, String(anchor.id)],
  )
  const ordered = rows.reverse()
  const budgets = ordered.map((row, index) => index === ordered.length - 1 ? 6000 : 3000)
  const parts = ordered.map((row, index) => ({
    header: `【${row.title}】`,
    body: cleanWritingTail(row.content, budgets[index] || 3000),
  }))
  let context = parts.map((part) => `${part.header}\n${part.body}`).join('\n\n')
  // 分隔符和标题也计入总预算，从最早章节正文开始削减，起点尾部始终完整保留。
  if (context.length > MAX_CONTEXT_CHARS && parts.length > 1) {
    let overflow = context.length - MAX_CONTEXT_CHARS
    for (let index = 0; index < parts.length - 1 && overflow > 0; index += 1) {
      const part = parts[index]
      if (!part) continue
      const keep = Math.max(0, part.body.length - overflow)
      part.body = part.body.slice(-keep)
      overflow = Math.max(0, parts.map((part) => `${part.header}\n${part.body}`).join('\n\n').length - MAX_CONTEXT_CHARS)
    }
    context = parts.map((part) => `${part.header}\n${part.body}`).join('\n\n')
  }
  return {
    context: context.slice(-MAX_CONTEXT_CHARS),
    anchorEnding: cleanWritingTail(ordered.find(row => row.id === anchor.id)?.content || '', 1400),
    contextChapters: ordered.map((row, index) => ({ ...row, body: parts[index]?.body })).filter(row => row.body)
      .map(row => ({ id: row.id, title: row.title, revision: Number(row.search_revision), fingerprint: writingInputHash(row.content) })),
    anchor: {
      chapterId: String(anchor.id),
      title: String(anchor.title || ''),
      sortOrder: Number(anchor.sort_order) || 0,
      chapterOrdinal: Number(ordinal?.count) || 0,
    },
  }
}

function appendContinuationTail(context: string, index: number, result: string): string {
  const value = `${context}\n\n第 ${index} 章续写：\n${cleanWritingTail(result, 6000)}`
  return value.length <= MAX_CONTEXT_CHARS ? value : value.slice(-MAX_CONTEXT_CHARS)
}
