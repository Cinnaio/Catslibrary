import { recurringReaction } from './narration-repetition'

// Small, literal search results for the editor. A match never creates a finding.
export function narrativePatterns(text: string) {
  const hits: { pattern: string; excerpts: string[] }[] = []
  const seen = new Set<string>()
  function add(pattern: string, ...excerpts: string[]) {
    if (seen.has(pattern)) return
    seen.add(pattern)
    hits.push({ pattern, excerpts: excerpts.map(s => Array.from(s).slice(0, 48).join('')) })
  }

  const exchange: string[] = []
  const actions: string[] = []
  let feeling: { word: string; line: string } | undefined
  let image: string | undefined
  let distance = 0
  // Treat quoted speech as a boundary, including dialogue spanning paragraphs.
  for (const [raw] of text.matchAll(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"|[^“”「」『』"。！？；\r\n]+[。！？；]?/gu)) {
    const line = raw.trim()
    if (!line) continue
    if (++distance > 4) image = undefined
    const speech = /^[“「『"]/u.test(line)
    if (speech && line.length <= 24 && !/[\n\r]/u.test(line)) {
      const question = /[？?][”」』"]$/u.test(line)
      // A question can also lead straight to a proposed next step.
      if (exchange.length === 2 && !question && /^[“「『"](?:那|好[，,]|行[，,]|我来|我就|就这么)/u.test(line))
        add('连续短问答', ...exchange, line)
      if (question !== (exchange.length % 2 === 0)) exchange.length = 0
      if (question || exchange.length) exchange.push(line)
      if (exchange.length === 4) {
        add('连续短问答', ...exchange)
        exchange.length = 0
      }
    } else exchange.length = 0
    if (speech || line.length > 90) {
      actions.length = 0
      feeling = undefined
      continue
    }
    const word = /难过|伤心|害怕|紧张|委屈|难受|高兴|愤怒|失望|不安|内疚|舍不得/u.exec(line)?.[0]
    if (word && feeling?.word === word) add('相邻句点明同一感受', feeling.line, line)
    feeling = word ? { word, line } : undefined
    if (/仿佛|好似|宛如|就像|象征着|意味着/u.test(line)) {
      if (image) add('相近的比喻或释义', image, line)
      image = line
      distance = 0
    }
    for (const part of line.split(/[，,]/u)) {
      if (part.length <= 24 && /拿起|拿出|放下|打开|关上|站起|起身|转身|走到|走进|坐下|拉开|推开|穿上|收起|递给|接过/u.test(part)) {
        actions.push(part)
        if (actions.length === 3) {
          add('连续动作', ...actions)
          actions.length = 0
        }
      } else actions.length = 0
    }
  }
  const reaction = recurringReaction(text)
  if (reaction) add('反复反应', reaction.first, reaction.other)
  const tail = text.trimEnd().slice(-240)
  const turns = [...tail.matchAll(/(?:没想到|谁也没想到|殊不知|直到.{1,10}才知道|故事才刚刚开始|一切才刚刚开始|真正的.{1,8}才刚刚开始)[^。！？\n]{0,30}/gu)]
  if (turns.length >= 2 && !/[“”「」『』"]/u.test(tail.slice(turns.at(-2)!.index)))
    add('结尾连续预告', turns.at(-2)![0], turns.at(-1)![0])
  return hits
}

export const narrativeReviewRules = [
  'narrativePatterns 仅标出草稿中可回看的字句，不作为证据或评分。逐处回到上下文，先找保留理由。删去后若损失人物关系、生活质感、信息、节奏或原有趣味，保留。无命中也可独立判断。',
  'pacing 看连续动作是否挤掉本场重要的选择，保留有意铺陈、劳作步骤和白描。voice 看问答是否只为交代读者已知的信息，或只顾安排下一步而漏接前面已经写出的顾虑。保留盘问、干脆的配合、误会和笑料。',
  'emotion 看旁白是否只重复刚写明的感受，保留直抒、反悔和有变化的独白。setting 看多处物件释义是否反复替读者下同一个结论，保留闲笔和有发展的意象。',
  'repetition 看不同处境是否总借同一反应跳过人物选择，保留口头禅和有意呼应。pacing 看结尾是否在已经收住后重复预告或强作总结，保留章回体、类型悬念与作者指定的末句。',
  '只报能指出具体阅读损失且可在选段内修好的地方，说明哪句重复了什么或遮住什么。不得按出现次数挑错，不为改善节奏擅加心理、冲突或反转。不要把检索标签写进建议。lockedEnding 是作者指定的末尾动作，选段不可覆盖它。',
].join('\n')
