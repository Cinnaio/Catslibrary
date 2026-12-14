// Draft-local evidence only. Never promote a plan, dialogue or a model summary
// to an observed event. Rebuild after edits so removed evidence cannot survive.
type Kind = '位置' | '物件'
type Entry = { kind: Kind; subject: string; quote: string; action: string }
export type StateLink = { kind: Kind; before: string; after: string }

const placement = /把([\p{Script=Han}]{2,10}?)(?:(?:拿出来|取出来|拿起来|拿下来)[，,])?(放在|放上|放进|放回|搁在|搁进|搁到|收进|塞进|锁进|夹进|挎上|挂在|递给|交给|还给|递还给|拿走|取走|拿起来|拿出来|拿下来)/gu
const placed = /^([\p{Script=Han}]{2,8}?)(?:仍然|已经|仍|还)?(放在|搁在|收在|锁在|夹在|摆在|挂在)/u
const possession = /^([\p{Script=Han}]{2,6}?)(接过|收下|拿起|取回|拿回|捧着|提着|攥着)(?:了)?([\p{Script=Han}]{2,10})(?=[，,。；！]|$)/u
const condition = /把([\p{Script=Han}]{2,10}?)(打开|合上|锁上|解锁|拆开|封好|扣紧|装好|卸下|取下)/gu
const movement = /^(?:已经|仍然|仍|还|又|正|才)?(离开|走出|出了门|出门|回到|折返|走进|进门|回来|走到|站在|坐在|留在|还在)/u
const hypothetical = /如果|假如|要是|打算|准备|想把|想将|要把|得把|会把|能把|别让|计划|想要|想起|记得|回忆|曾经|当年|明天|别把|不要|没有|没把|没走|没离开|未离开|未把|不把|正要|试图|似乎|仿佛|也许|[？?]/u

export function createSceneState(cast = '') {
  const names = [...new Set(cast.split(/[，,、；;\n]/u).map(part => part.trim().split(/[（(:：]/u)[0]?.trim() || '')
    .filter(name => /^[\p{Script=Han}]{2,8}$/u.test(name)))].slice(0, 24)
  const latest = new Map<string, Entry>()
  function observe(quote: string): StateLink[] {
    const links: StateLink[] = []
    if (quote.length > 120 || /[“”「」『』"]/.test(quote) || hypothetical.test(quote)) return links
    function remember(key: string, entry: Entry) {
      const prior = latest.get(key)
      if (prior && prior.quote !== quote &&
        !(/递给|交给|还给|递还给/u.test(prior.action) && /接过|收下/u.test(entry.action)) &&
        !(prior.kind === '位置' && /回来|折返|回到|进门|走进/u.test(entry.action))) {
        links.push({ kind: prior.kind, before: prior.quote, after: quote })
      }
      latest.delete(key)
      latest.set(key, entry)
      if (latest.size > 64) latest.delete(latest.keys().next().value!)
    }
    for (const name of names) {
      if (!quote.startsWith(name)) continue
      const move = movement.exec(quote.slice(name.length))
      if (move) remember('人:' + name, { kind: '位置', subject: name, action: move[1]!, quote })
    }
    for (const [prefix, pattern] of [['物:', placement], ['状态:', condition]] as const) {
      for (const match of quote.matchAll(pattern)) {
        const subject = match[1]!
        remember(prefix + subject, { kind: '物件', subject, action: match[2]!, quote })
      }
    }
    const staticPlace = placed.exec(quote)
    if (staticPlace && !staticPlace[1]!.includes('把') && !names.includes(staticPlace[1]!)) {
      const subject = staticPlace[1]!
      remember('物:' + subject, { kind: '物件', subject, action: staticPlace[2]!, quote })
    }
    const held = possession.exec(quote)
    if (held && names.includes(held[1]!)) {
      const subject = held[3]!
      remember('物:' + subject, { kind: '物件', subject, action: held[2]!, quote })
    }
    // A collective description can mention a previously placed coloured item
    // without spelling out its full name. Link the quotes, never infer a move.
    if (/放着|搁着|摆着|并排|仍在|还在|躺在|就在/u.test(quote)) {
      for (const [key, entry] of latest) {
        if (!key.startsWith('物:') || entry.quote === quote) continue
        const color = /^([红黄蓝绿白黑紫灰青])(.{2,6})$/u.exec(entry.subject)
        if (quote.includes(entry.subject) || (color && quote.includes(color[2]!) && quote.includes(color[1]! + '的')))
          links.push({ kind: '物件', before: entry.quote, after: quote })
      }
    }
    return links
  }
  return { observe, reset: () => latest.clear(), entries: () => [...latest.values()] }
}
