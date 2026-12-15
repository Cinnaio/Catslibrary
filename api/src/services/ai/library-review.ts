import type { NotebookEntry } from '@shared/library-notebook'

type Plan = { keep: string; avoid: string; scope: string }
const key = (s: string) => s.normalize('NFKC').replace(/\s+/gu, '').toLowerCase()
const clauses = (text: string) =>
  text
    .split(/[，,；;。\n、]/u)
    .map((line) => line.trim())
    .filter((line) => line.length >= 2)

// Match literal constraints only. Identical titles and ambiguous scopes require human review.
export function materialReviews(entries: NotebookEntry[], plan?: Plan | null) {
  const messages = new Map<string, string>()
  const facts = new Map<string, NotebookEntry[]>()
  const wanted = new Map<string, { id: string; title: string; scope: string }[]>()
  const excluded: { id: string; title: string; scope: string; text: string }[] = []
  function reference(id: string, title: string, scope: string, keep: string, avoid: string) {
    for (const phrase of new Set(clauses(keep))) {
      const k = key(phrase.replace(/^(?:只借鉴|只借|借鉴|保留|采用|使用)/u, ''))
      if (k.length < 2) continue
      const list = wanted.get(k) ?? []
      list.push({ id, title, scope })
      wanted.set(k, list)
    }
    for (const text of new Set(clauses(avoid))) excluded.push({ id, title, scope, text })
  }
  if (plan) reference('plan', '本对话参考档案', plan.scope, plan.keep, plan.avoid)
  for (const entry of entries) {
    const { id, data, warning, usage } = entry
    if (warning || data.state === '已搁置') continue
    const { kind, title, state, content, avoid, scope } = data
    if (kind === '参考') {
      if (usage !== '停用' && state === '已确定') reference(id, title, scope, content, avoid)
      continue
    }
    if (kind === '临时试写' || (state !== '已确定' && state !== '已否决')) continue
    const k = kind + ':' + key(title)
    const group = facts.get(k) ?? []
    const other = group.find((e) => {
      const same = key(e.data.content) === key(content)
      return state === e.data.state ? state === '已确定' && !same : same
    })
    group.push(entry)
    facts.set(k, group)
    if (!other) continue
    const hint = '「' + title + '」' + (state !== other.data.state ? '同时被确定和否决' : '有多条不同的已确定内容') + '，请核对是否属同一设定'
    messages.set(id, hint)
    messages.set(other.id, hint)
  }
  for (const item of excluded) {
    const k = key(item.text.replace(/^(?:不要|禁止|避免|排除|不用|不借|不带入)/u, ''))
    for (const source of wanted.get(k) ?? []) {
      if (messages.has(item.id) && messages.has(source.id)) continue
      const range = source.scope && item.scope && key(source.scope) !== key(item.scope) ? '，请核对不同适用条件是否重叠' : '，请核对适用范围'
      const hint = '「' + source.title + '」借鉴与「' + item.title + '」排除项重合（' + item.text.slice(0, 42) + '）' + range
      messages.set(source.id, hint)
      messages.set(item.id, hint)
    }
  }
  return messages
}
