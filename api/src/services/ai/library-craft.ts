import type { AgentEvidence } from '@shared/ai-agent'

export function rhythm(excerpt: string) {
  const paragraphs = excerpt.split(/\r?\n/).filter((s) => s.trim())
  const lengths = excerpt
    .split(/[。！？!?…]+/u)
    .map((s) => Array.from(s.replace(/[\s“”「」『』]/gu, '')).length)
    .filter(Boolean)
  return {
    paragraphs: paragraphs.length,
    sentenceLengths: lengths.slice(0, 16),
    moreSentences: lengths.length > 16,
    questions: (excerpt.match(/[?？]+/g) ?? []).length,
    addresses: [...new Set(excerpt.match(/诸位|各位|您|你们|你|读者|看官/gu) ?? [])],
  }
}

// Only report the source number. An echo may be a deliberate quotation.
export function logEchoes(answer: string, sources: (Pick<AgentEvidence, 'excerpt'> & { number: number })[], log: Map<string, string>) {
  const clean = (s: string) => Array.from(s.replace(/[\s\p{P}]/gu, ''))
  const width = 28
  const windows = new Map<string, number>()
  for (const { excerpt, number } of sources) {
    const chars = clean(excerpt)
    for (let i = 0; i <= chars.length - width; i++) windows.set(chars.slice(i, i + width).join(''), number)
  }
  if (!windows.size) return
  for (const part of answer.slice(0, 32000).split(/原文\s*\[\d+\]\s*[：:]?\s*[「“][^」”\n]{2,180}[」”]/gu)) {
    const body = clean(part)
    for (let i = 0; i <= body.length - width; i++) {
      const n = windows.get(body.slice(i, i + width).join(''))
      if (n) log.set('echo:' + n, '试写核对 · 回复与原文 [' + n + '] 有连续 28 字以上相同，请核对是否为有意引用')
    }
  }
}

// A self-attribution is checkable only if the author requested notes and the
// model actually supplied the agreed marker. Never demand notes on a prose-only turn.
export function checkAttributions(answer: string, log: Map<string, string>) {
  const first = answer.search(/正文「[^」\n]{2,120}」/u)
  if (first < 0) return
  const body = answer.slice(0, first).replace(/\s+/gu, '')
  let count = 0
  for (const [, quote] of answer.slice(first).matchAll(/正文「([^」\n]{2,120})」/gu)) {
    const phrase = quote!.replace(/\s+/gu, '')
    if (!phrase || body.includes(phrase)) continue
    log.set('attribution:' + count, '借鉴说明待核对 · 正文中未匹配「' + quote + '」')
    if (++count >= 6) break
  }
}

export const craftGuide = `分析情节用 read_book 的 plot 模式。query 查铺垫，related 查后来揭示或后果，关键词可不同。对照每个时间点人物知道什么、读者可以怎样理解、哪一处使理解改变。区分原文明确的因果和可能的解释，考虑另一种解释。情绪落到具体措辞、停顿或信息差，不能假定所有读者感受相同。
分析文风用 style 模式及指定原章。rhythm 是节选的句长、分段、问号和称呼线索，不能据此断言叙述者身份。分清叙述者、被讲述的人和听众，观察听众能否质疑讲述者、信息由谁在何时透露、情绪直说还是留给读者体会。用原句验证，不把画像或频次当成整本书的定论。
融合多书时逐一核对各来源允许的特点、适用范围和排除项。先遵循作者对新故事的事实、事件、人物知情与结尾的限定。借情节时用新的起因、选择和结果形成指定阅读感受，避免只换人名道具。借文风时保持事件与事实，用叙述距离、信息次序和节奏体现，不照搬原句或口头禅。冲突时先核对适用条件，明确排除项优先；仍有互斥要求则指出具体冲突，给出可选走法交作者选择，暂不强行拼接。无需向作者展示检查清单。`
