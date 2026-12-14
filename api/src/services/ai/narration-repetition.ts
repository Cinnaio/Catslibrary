// Seed the literary review with possible paraphrases, never standalone findings.
// Keep the original spans for quote verification. The model checks the function in context.
const patterns = [
  ['欲言又止', /欲言又止|(?:张了?张嘴|嘴唇?动了动|嘴唇?翕动|想说|要说|话到|话.*嘴边|开了开口).{0,36}(?:没.{0,6}说|没.{0,3}开口|咽|吞|闭上|住了口|摇了摇头|沉默|作罢)/u],
  ['避开目光', /(?:移开|挪开|收回|躲开|避开|错开).{0,6}(?:视线|目光|眼神)|(?:别过|偏过|转开).{0,4}(?:脸|头).{0,14}(?:不看|没看|不去看|避开)/u],
  ['握紧至发白', /(?:指节|手指|指骨|指尖|拳头|攥|捏|握紧).{0,22}(?:泛白|发白|煞白|青白)/u],
  ['借笑掩饰', /(?:扯|挤|勉强|强撑|勾了勾).{0,10}(?:笑|嘴角)|(?:笑意|笑容).{0,10}(?:没到|未达|没达|不达|未及).{0,3}(?:眼底|眼里|眼睛)/u],
  ['以沉默代答', /(?:没有回答|没答话|没有作声|没吭声|沉默了|默不作声).{0,16}(?:只是|只把|只顾|只将|低头|垂下|转身|摇头|点头)/u],
] as const

const dialogue = /“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"/gu

export function isNarrationExcerpt(text: string, quote: string) {
  if (!quote.trim() || /[“”「」『』"]/u.test(quote)) return false
  // A citation can omit its surrounding quotation marks.
  const at = text.indexOf(quote)
  if (at < 0 || text.indexOf(quote, at + 1) >= 0) return false
  for (const match of text.matchAll(dialogue)) {
    if (match.index > at) break
    if (match.index + match[0].length > at) return false
  }
  return true
}

function* reactionLines(text: string) {
  // Exclude dialogue, including multi-sentence catchphrases, without joining prose across it.
  for (const [line] of text.matchAll(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"|[^“”「」『』"。！？；\r\n]+[。！？；]?/gu)) {
    const quote = line.trim()
    if (quote.length < 5 || quote.length > 140 || /^[“「『"]/u.test(quote)) continue
    for (const [pattern, expression] of patterns) {
      if (expression.test(quote)) yield { pattern, quote }
    }
  }
}

function reactions(text: string) {
  const hits = new Map<string, string>()
  for (const { pattern, quote } of reactionLines(text)) {
    if (!hits.has(pattern)) hits.set(pattern, quote)
    if (hits.size === patterns.length) break
  }
  for (const [pattern, quote] of hits) if (!isNarrationExcerpt(text, quote)) hits.delete(pattern)
  return hits
}

export function repetitionHints(draft: string, sources: { id: string; chapterId?: string; text: string }[]) {
  const current = reactions(draft)
  if (!current.size) return []
  const chapters = sources.filter(s => s.chapterId).map(s => ({ ...s, hits: reactions(s.text) }))
  const hints = []
  for (const [pattern, draftQuote] of current) {
    const seen = new Set<string>()
    const evidence = []
    for (const chapter of chapters) {
      const quote = chapter.hits.get(pattern)
      if (!quote || !chapter.chapterId || seen.has(chapter.chapterId)) continue
      seen.add(chapter.chapterId)
      evidence.push({ sourceId: chapter.id, quote })
      if (evidence.length === 2) break
    }
    if (evidence.length === 2) hints.push({ pattern, draftQuote, evidence })
    if (hints.length === 3) break
  }
  return hints
}

// One recurring gesture can be intentional. Require three occurrences and
// at least two phrasings before pointing out a possible repeated reaction.
export function recurringReaction(text: string) {
  const seen = new Map<string, { count: number; first: string; other?: string }>()
  for (const { pattern, quote } of reactionLines(text)) {
    const hit = seen.get(pattern) ?? { count: 0, first: quote, other: undefined }
    hit.count++
    if (quote !== hit.first) hit.other = quote
    if (hit.count >= 3 && hit.other) return { pattern, first: hit.first, other: hit.other }
    seen.set(pattern, hit)
  }
}
