import type { AgentWritingReferenceSnapshot as Reference } from '@shared/ai-agent'
import type { StudioSnapshot } from '@shared/ai-writing-studio'
import { rhythm } from './library-craft'

const clauses = (text: string) =>
  text
    .normalize('NFKC')
    .split(/[，。；、,;\n]/u)
    .map((s) => s.trim().replace(/^(?:仅|只)?(?:借鉴|参考|保留|采用)\s*/u, ''))
    .filter((s) => s.length >= 2)
const opposing = [
  ['第一人称', '第三人称'],
  ['过去时', '现在时'],
  ['全知视角', '限知视角'],
  ['长句为主', '短句为主'],
] as const

export function bookWritingConstraints(brief: string, agreements?: { content: string }[], plan?: { constraints: string } | null) {
  return [brief, ...(agreements || []).map((item) => item.content), plan?.constraints].filter(Boolean).join('\n')
}

export function referenceWarnings(refs: Reference[], brief: string) {
  if (!refs.length) return []
  const warnings = new Set<string>()
  const positive = refs.map((r) => ({
    title: r.title,
    phrases: clauses(r.source?.keep ?? (r.id.startsWith('lref_') ? r.content : r.usage.split('排除')[0] || '')).filter(
      (p) => !/(?:不要|不用|禁止|避免|不借|排除|改掉|不采用)/u.test(p),
    ),
  }))
  for (const ref of refs) {
    const banned = clauses(ref.source?.avoid ?? ref.usage.split('排除').slice(1).join('，'))
    for (const { title, phrases } of positive) {
      const duplicate = banned.map((p) => p.replace(/^(?:不要|禁止|避免|不借|排除)/u, '')).find((p) => p.length >= 2 && phrases.includes(p))
      if (duplicate) warnings.add('「' + title + '」与「' + ref.title + '」借鉴和排除项重合，请核对「' + duplicate.slice(0, 48) + '」')
    }
  }
  const styles = [{ title: '本书约定', phrases: clauses(brief).filter((s) => !/(?:不要|不用|避免|禁止|排除)/u.test(s)) }, ...positive]
  for (const [a, b] of opposing) {
    const left = styles.find((x) => x.phrases.some((s) => s.includes(a)))
    const right = styles.find((x) => x.phrases.some((s) => s.includes(b)))
    if (left && right && (left !== styles[0] || right !== styles[0]))
      warnings.add('「' + left.title + '」的' + a + '与「' + right.title + '」的' + b + '可能冲突，请核对叙述范围')
  }
  return [...warnings].slice(0, 8)
}

// Report literal matches, never infer plagiarism, knowledge or intent from a string.
export function referenceChecks(body: string, refs: Reference[], studio?: StudioSnapshot, baseline = '') {
  const clean = (s: string) => Array.from(s.replace(/[\p{P}\s]/gu, ''))
  const passages = new Map<string, string>()
  for (const ref of [...refs, ...(baseline ? [{ title: '本书前一章末尾', content: baseline }] : [])]) {
    const chars = clean(ref.content)
    for (let i = 0; i + 28 <= chars.length; i++) passages.set(chars.slice(i, i + 28).join(''), ref.title)
  }
  const echoes = new Map<string, string>()
  const chars = clean(body)
  if (passages.size)
    for (let i = 0; i + 28 <= chars.length; i++) {
      const phrase = chars.slice(i, i + 28).join(''),
        title = passages.get(phrase)
      if (title && !echoes.has(title)) echoes.set(title, phrase)
    }
  const concerns: string[] = []
  for (const [title, phrase] of echoes) concerns.push('与「' + title + '」去标点空白后连续 28 字相同，核对是否有意引用「' + phrase + '」')
  for (const ref of refs) {
    const hit = clauses(ref.source?.avoid ?? ref.usage.split('排除').slice(1).join('，')).find((p) => body.includes(p))
    if (hit) concerns.push('命中「' + ref.title + '」排除词「' + hit.slice(0, 48) + '」，请核对语境')
  }
  for (const card of studio?.cards || []) {
    const { character, information, state } = card.values
    if (card.kind === 'knowledge' && character && information && state !== '已知' && body.includes(character) && body.includes(information))
      concerns.push(character + '的知情记录为「' + state + '」，正文也提到「' + information.slice(0, 40) + '」，请核对是谁知道、何时得知')
  }
  return { concerns: concerns.slice(0, 12), rhythm: rhythm(body), ...(baseline ? { originalRhythm: rhythm(baseline) } : {}) }
}

export function outputChecks(
  text: string,
  context?: {
    writingReferences?: Reference[]
    writingStudio?: StudioSnapshot
    brief: string
    agreements?: { content: string }[]
    chapterPlan?: { constraints: string }
  },
) {
  const refs = context?.writingReferences ?? []
  if (!refs.length && !context?.writingStudio?.cards.some((card) => card.kind === 'knowledge')) return
  const checks = [
    ...referenceWarnings(refs, bookWritingConstraints(context?.brief || '', context?.agreements, context?.chapterPlan)),
    ...referenceChecks(text, refs, context?.writingStudio).concerns,
  ]
  return checks.length ? checks : undefined
}

export const REVIEW_GUIDE =
  '本轮只读审阅。按作者问题逐处引用目标正文，区分已发表原文和未发布草稿。对照本书原章、既有关系进展、人物选择与知情来源、时间线和世界观，检查重复情节、借鉴是否落实、文风违和或移植外书细节。节奏统计、同词出现和长句重合只提示核对。每处给出依据、影响及最小修改方向，说明证据不足和未读范围。不能调用任何写入，下一轮经作者要求再用选段改写，修改后通读接缝并核对有无新增矛盾。'
