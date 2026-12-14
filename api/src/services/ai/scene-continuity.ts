import { createSceneState, type StateLink } from './scene-state'

// These excerpts are search hints for the reviewer, never evidence on their own.
const clock = /(?:[0-2]?\d[:：][0-5]\d|[零〇一二两三四五六七八九十\d]{1,3}[点時时點](?=[钟半整过一二三四五六七八九十零\d]|[，。！？\s]|$)|(?:早上|上午|下午|晚上|明早|今晚|凌晨|中午)[一二两三四五六七八九十\d]{1,3}[点时])/u
const away = /离开|離開|走出|出了门|出去了|离场|门合上|转身走了/u
const place = /转回来|坐在|站在|留在|仍在|还在|仍坐|还坐|还站|回来|折返|进门|进来/u
const handling = /捧着|握着|抱着|夹在|放到|搁到|接住|收下|递给|递出|递还|归还|还给|接过|交给|取走|取回|拿走|拿回|拿起|掏出|放下|放在|搁在|收进|塞进|抱在|手里|手中|攥着|提着|拆开|撕开|封好|未拆|打开|锁上|解开/u
const gives = /递给|递出|交给|递还|归还|还给/u
const receives = /接过|接住|收下/u
const transfer = /递给|递出|接过|交给|取走|拿回|拆开|撕开|未拆/u
const transition = /次日|翌日|第二天|隔天|数日后|多年后|与此同时|回忆起|回想起|小时候|那一年|^第.{1,8}[章回]|^[*＊—-]{3}/u

function terms(text: string) {
  return new Set(Array.from(text.matchAll(/(?=([\p{Script=Han}]{2}))/gu), m => m[1]!))
}

export function sceneContinuityHints(draft: string, ending?: string, cast?: string) {
  const state = createSceneState(cast)
  const history = new Map<StateLink['kind'], StateLink>()
  const receipt = ending && /^([\p{Script=Han}]{2,6})(?:接过|接住|收下)([\p{Script=Han}]{2,16})$/u.exec(ending)
  const receiptAt = receipt ? draft.lastIndexOf(receipt[0]) : -1
  type Kind = '物件' | '位置' | '时间'
  type Span = { text: string; terms: Set<string> }
  const pairs: Record<Kind, [string, string][]> = { 物件: [], 位置: [], 时间: [] }
  const recent: Span[] = []
  for (const match of draft.matchAll(/[^。？！；\r\n]+[。？！；]?[”」』]?/gu)) {
    const text = match[0].trim()
    if (!text) continue
    // A passing memory breaks nearby comparisons but should not erase present-day placements.
    const boundary = transition.test(text)
    if (boundary) recent.length = 0
    if (/^(?:次日|翌日|第二天|隔天|数日后|多年后|那一年|小时候|第.{1,8}[章回]|[*＊—-]{3})/u.test(text)) state.reset()
    if (recent.length >= 40) recent.shift()
    if (!boundary) {
      for (const link of state.observe(text)) {
        if (recent.some(span => span.text === link.before)) continue
        history.set(link.kind, link)
      }
    }
    const current = { text, terms: text.length <= 120 && handling.test(text) ? terms(text) : new Set<string>() }
    if (text.length <= 120) {
      const isTime = clock.test(text), isPlace = place.test(text), isObject = current.terms.size > 0
      if (isTime || isPlace || isObject) {
        // At a planned receipt, prefer the named recipient handling the exact
        // object over a closer sentence sharing a few characters.
        const finalReceipt = receipt && match.index <= receiptAt && receiptAt < match.index + match[0].length
        let best: Span | undefined, named: Span | undefined, score = 0
        let location = false, time = false, isTransferClosed = false
        for (let i = recent.length - 1; i >= 0; i--) {
          const prior = recent[i]!
          if (prior.text === text || prior.text.length > 120) continue
          if (isTime && !time && clock.test(prior.text)) {
            pairs.时间.push([prior.text, text])
            time = true
          }
          if (isPlace && !location && (away.test(prior.text) || (/门在[他她]身后合上/u.test(prior.text) && /转回来|折返/u.test(text)))) {
            pairs.位置.push([prior.text, text])
            location = true
          }
          if (!isObject || !prior.terms.size) continue
          // Offering and accepting are two halves of one transfer. A return
          // between two receipts also breaks the apparent duplicate.
          if (finalReceipt && !prior.text.includes(receipt[2]!)) continue
          if (finalReceipt && /递还|归还|还给|拿回|取回/u.test(prior.text)) isTransferClosed = true
          if (receives.test(text) && gives.test(prior.text)) {
            isTransferClosed = true
            continue
          }
          if (isTransferClosed) continue
          if (finalReceipt && prior.text.includes(receipt[1]!)) named ??= prior
          let shared = 0
          for (const word of current.terms) if (prior.terms.has(word)) shared++
          if (shared > score) { best = prior; score = shared }
        }
        if (named) pairs.物件.push([named.text, text])
        else if (best && (score >= 2 || transfer.test(text) || transfer.test(best.text))) pairs.物件.push([best.text, text])
      }
    }
    recent.push(current)
    for (const list of Object.values(pairs)) if (list.length > 4) list.shift()
  }
  // Keep room for each type and prioritize final handoffs without repeating the whole draft.
  const hints: { kind: Kind; before: string; after: string }[] = []
  let size = 0
  for (let n = 1; n <= 4; n++) {
    for (const kind of ['物件', '位置', '时间'] as const) {
      // Leave the newest short-range checks first and share their existing budget.
      if (n === 2 && kind !== '时间') {
        const link = history.get(kind)
        if (link && size + link.before.length + link.after.length <= 900) {
          hints.push(link)
          size += link.before.length + link.after.length
        }
      }
      if (hints.filter(h => h.kind === kind).length >= 4) continue
      const pair = pairs[kind].at(-n)
      if (!pair || size + pair[0].length + pair[1].length > 900) continue
      hints.push({ kind, before: pair[0], after: pair[1] })
      size += pair[0].length + pair[1].length
    }
  }
  return hints
}
