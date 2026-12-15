import type { NotebookEntry } from '@shared/library-notebook'
import type { AiFunctionTool } from './client'

const promptBudget = 5600

export function excerpt(text: string, limit: number, position: 'start' | 'end' | 'both') {
  if (text.length <= limit) return text
  // Keep both halves of a UTF-16 surrogate pair together at excerpt boundaries.
  const start = (size: number) => text.slice(0, size).replace(/[\uD800-\uDBFF]$/, '')
  const end = (size: number) => text.slice(-size).replace(/^[\uDC00-\uDFFF]/, '')
  if (position === 'end') return '（末尾节选）' + end(limit)
  if (position === 'start') return start(limit) + '（开头节选）'
  const half = Math.floor(limit / 2)
  return start(half) + '（中间省略）' + end(limit - half)
}

// Entries arrive newest first. Reserve space for the target draft, character and world.
export function selectMaterials(entries: NotebookEntry[], question: string) {
  const named = (e: NotebookEntry) => question.includes(e.data.title)
  const drafts = entries.filter((e) => e.data.kind === '临时试写' && e.data.state !== '已否决')
  const draft = drafts.find((e) => question.includes('《' + e.data.title + '》')) ?? drafts.find(named) ?? drafts[0]
  const opening = /开头|开篇|首段|起笔|第一段/.test(question)
  const ending = /结尾|末尾|尾声|收尾|最后/.test(question)
  const continuation = /续写|接着|继续|往下|接下去|接续|下文/.test(question)
  const position = opening ? (ending ? 'both' : 'start') : ending || continuation ? 'end' : 'both'
  const settled = entries.filter((e) => e.data.state === '已确定' && e.data.kind !== '参考' && e.data.kind !== '临时试写')
  const priority = [
    draft,
    ...(['人物', '世界观'] as const).map((kind) => settled.find((e) => e.data.kind === kind && named(e)) ?? settled.find((e) => e.data.kind === kind)),
    entries.find((e) => e.data.state === '已否决' && named(e)) ?? entries.find((e) => e.data.state === '已否决'),
    ...entries.filter(named),
    ...settled,
    ...entries.filter((e) => e.data.kind === '参考'),
    ...entries,
  ]
  let remaining = promptBudget
  let rejectedRemaining = 700
  const selected = new Map<NotebookEntry, string>()
  // References cannot be fetched through read_project. Reserve complete named cards
  // before choosing excerpt lengths, keeping space for the draft and settled facts.
  const referenceLine = ({ data: { kind, state, title, content, avoid, scope, source } }: NotebookEntry) =>
    JSON.stringify({ kind, state, title, content, avoid: avoid || undefined, scope: scope || undefined, source: source?.label })
  for (const entry of entries) {
    if (entry.data.kind !== '参考' || !named(entry)) continue
    const line = referenceLine(entry)
    if (remaining - line.length - 1 < 2400) continue
    selected.set(entry, line)
    remaining -= line.length + 1
  }
  const core = priority.slice(0, 3).filter(Boolean)
  const share = selected.size ? Math.floor(remaining / Math.max(1, core.length)) - 1 : remaining
  for (const entry of new Set(priority)) {
    if (!entry || selected.has(entry)) continue
    const { id, revision, data } = entry
    const { kind, state, title, content } = data
    const rejected = state === '已否决'
    const trial = kind === '临时试写'
    // Keep the exclusions and scope of a reference intact.
    if (kind === '参考') {
      const line = referenceLine(entry)
      if (line.length <= remaining) {
        selected.set(entry, line)
        remaining -= line.length + 1
      }
      continue
    }
    const focus = entry === draft && (ending || continuation || named(entry) || opening)
    const max = rejected ? 96 : trial ? (focus ? 1800 : 800) : 1400
    const format = (size: number) =>
      JSON.stringify({ id, revision, kind, state, title, content: excerpt(content, size, trial && !rejected ? position : 'start') })
    // Count JSON escapes too. A heavily quoted passage must not displace other kinds.
    const budget = Math.min(remaining, max + 240, rejected ? rejectedRemaining : remaining, core.includes(entry) ? share : remaining)
    let size = Math.min(content.length, max)
    let line = format(size)
    while (line.length > budget && size > 96) {
      size = Math.max(96, Math.floor(size * 0.75))
      line = format(size)
    }
    if (line.length > budget) continue
    selected.set(entry, line)
    remaining -= line.length + 1
    if (rejected) rejectedRemaining -= line.length + 1
  }
  return selected
}

export const projectTool: AiFunctionTool = {
  type: 'function',
  function: {
    name: 'read_project',
    description:
      '仅查当前创作项目。按 id 或完整标题 title 读当前版本全文。同名时按返回的 id 选择。省略两者列出最近资料，可用 query 筛选标题，page 从 1 起翻页。按 id 或 title 补读长文本可指定 offset 和 limit（字符）。每轮共可补读 16000 字符。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        title: { type: 'string' },
        query: { type: 'string' },
        page: { type: 'integer', minimum: 1 },
        offset: { type: 'integer', minimum: 0 },
        limit: { type: 'integer', minimum: 1 },
      },
      additionalProperties: false,
    },
  },
}

// Use the same revision snapshot as the initial excerpts, even if another session saves an edit.
export function projectReader(entries: NotebookEntry[], versions: Record<string, number>, log: Map<string, string>) {
  const notes = entries.filter((e) => e.data.kind !== '参考')
  if (!notes.length) return
  let remaining = 16000
  return (raw: string) => {
    const invalid = { error: '请检查项目资料参数' }
    if (raw.length > 1024) return invalid
    let input: Record<string, unknown>
    try {
      input = JSON.parse(raw)
    } catch {
      return invalid
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)) return invalid
    const { id, title, query = '', page = 1, offset = 0, limit = 16000 } = input
    if (Object.keys(input).some((key) => !['id', 'title', 'query', 'page', 'offset', 'limit'].includes(key))) return invalid
    if (['id', 'title', 'query'].filter((key) => Object.hasOwn(input, key)).length > 1) return invalid
    if (typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1 || page > 100) return invalid
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) return invalid
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 16000) return invalid
    if (typeof query !== 'string' || (id !== undefined && typeof id !== 'string') || (title !== undefined && typeof title !== 'string')) return invalid
    const matches = notes.filter((e) => (id !== undefined ? e.id === id : title !== undefined ? e.data.title === title : e.data.title.includes(query)))
    if (!matches.length) return { error: '本项目未找到这条资料' }
    if ((id === undefined && title === undefined) || matches.length > 1) {
      if (input.offset !== undefined || input.limit !== undefined) return invalid
      const start = (page - 1) * 12
      const items = matches.slice(start, start + 12).map(({ id, revision, data }) => {
        versions[id] = revision
        if (!log.has(id)) log.set(id, data.title + ' · 第 ' + revision + ' 版 · 仅目录')
        return { id, revision, title: data.title, kind: data.kind, state: data.state }
      })
      return { items, page, more: matches.length > start + items.length }
    }
    const entry = matches[0]!
    const { kind, state, title: name, content } = entry.data
    if (page !== 1 || offset >= content.length || /[\uDC00-\uDFFF]/u.test(content[offset]!)) return invalid
    let end = Math.min(content.length, offset + limit)
    if (end < content.length && /[\uDC00-\uDFFF]/u.test(content[end]!)) end--
    if (end <= offset) return invalid
    if (end - offset > remaining) return { error: '本轮剩余项目补读额度不足，请分轮阅读', remaining }
    versions[entry.id] = entry.revision
    const full = !offset && end === content.length
    log.set(full ? entry.id : entry.id + ':' + offset, name + ' · 第 ' + entry.revision + ' 版 · ' + (full ? '全文' : '字符 ' + (offset + 1) + '–' + end))
    remaining -= end - offset
    return {
      id: entry.id,
      revision: entry.revision,
      kind,
      state,
      title: name,
      content: content.slice(offset, end),
      remaining,
      ...(full ? {} : { offset, next: end < content.length ? end : null, length: content.length }),
    }
  }
}
