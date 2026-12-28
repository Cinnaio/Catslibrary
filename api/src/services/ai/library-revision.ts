import type { AiMessage } from './client'

const revise = /重写|改写|改一改|改一下|再改|重来|换个写法|换一版|再来一版|润色|写[得的]更|改[得的]更|只改|仅改|微调|把.{1,30}改成|不够|再.{1,12}(?:一点|一些|些|点)|(?:能否|可以|能不能|可不可以|要|想要|希望|再)\s*更|^更.{1,16}(?:点|些|吗|嘛|吧|呢)|还是太/
// Only explicit replay requests bypass comparison. Negative instructions and
// analysis requests still need a fresh answer.
function wantsReplay(question: string) {
  const affirmative = question.replace(/(?:不要|不用|别|不能|无需|禁止|不必|不想|避免)\s*(?:再|直接)?\s*(?:原样|原封不动|照抄|逐字|重发|复述|重复|再发一遍)[^，。！？\n]{0,8}/gu, '')
  return /原封不动|一字不改|原样(?:发|再|重|复|输|给|贴|返|照|呈|抄)|(?:按|照|保持)原样|照抄|逐字(?:复述|重发|输出|复制)|重发|再发(?:给我)?一(?:遍|次)|复述(?:一下)?(?:上|原|刚才)|^复述[。！]?$/.test(affirmative)
}
const discussion = /不要改|不用改|先别改|只(?:分析|点评|解释|讨论)/
const local = /只改|仅改|只需|仅需|只动|其余|其他不变|其它不变|保留原|微调|错别字|标点|排版|格式|替换|名字|改名|第.{1,5}[段行句]|开头|结尾|最后一段|局部|把.{1,30}改成/

// Compare only the immediately preceding answer that survived permission, version,
// review and context-budget filtering. Never fetch a missing draft from history.
export function libraryRevision(history: AiMessage[], previous?: string | null) {
  const question = history.at(-1)?.content.trim() ?? ''
  const last = history.at(-2)
  if (history.at(-1)?.role !== 'user' || !previous || last?.role !== 'assistant' || last.content !== previous ||
      wantsReplay(question)) return

  const original = previous.trim()
  // Intent controls wording, not protection against repeating a long answer.
  const sceneChange = /换(?:一?个)?新?场景|场景换到|换到.{1,16}场景/.test(question) &&
    !/(?:别|不(?:要|用|想)|只|仅)再?换|不变|照旧|保留|沿用|只改|仅改/.test(question) && !discussion.test(question)
  const editing = sceneChange || (revise.test(question) && !discussion.test(question))
  if (!editing && original.length < 240) return
  const limited = local.test(question)
  const compact = (text: string) => text.replace(/[\s\p{P}]/gu, '')
  const source = compact(previous)
  const broad = !limited && source.length >= 240
  const rewriteScene = sceneChange && !limited
  const noveltyLimit = (rewriteScene ? 0.4 : 0.16) * (source.length - 3)
  const counts = new Map<string, number>()
  if (broad) {
    for (let i = 3; i < source.length; i++) {
      const key = source.slice(i - 3, i + 1)
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
  }
  // Count repeated four-character spans with multiplicity, including dialogue.
  function overlap(candidate: string) {
    const remaining = new Map(counts)
    let matches = 0
    for (let i = 3; i < candidate.length; i++) {
      const key = candidate.slice(i - 3, i + 1)
      const n = remaining.get(key) ?? 0
      if (n) { matches++; remaining.set(key, n - 1) }
    }
    return matches
  }
  function repeats(text: string) {
    if (limited) return text.trim() === original
    const candidate = compact(text)
    if (candidate === source) return true
    if (!broad || candidate.length < 4) return false
    const matches = overlap(candidate)
    const total = source.length + candidate.length - 6
    if (2 * matches >= 0.93 * total) return true
    // Catch location swaps that reuse substantial passages, but allow a new
    // scene to echo a line or two. Keep the novelty cap in sync with canPreview.
    return rewriteScene && candidate.length >= 180 && 2 * matches >= 0.45 * total &&
      candidate.length - 3 - matches <= noveltyLimit
  }
  return {
    guide: !editing ? '' : '作者正在反馈上一版。以最近一次助手回复为待修改稿，落实最后一条消息的具体要求，遵守本轮权限和内容限制。' +
      (limited ? '只修改指定位置，保留其余内容。' : '在要求涉及的部分做出实质变化，不得仅替换零星词语或重发原稿。') +
      (rewriteScene ? '作者要求换场景。让新环境改变人物的行动、对话和事件走向，重新设计收尾，避免只替换地点、道具后照搬上一版的对白和结尾。' : '') +
      '无法按要求调整时说明具体限制或询问需要澄清的地方。不要声称已修改保存的资料。',
    repeats,
    // Even a perfect continuation cannot reach 93% Dice once enough novel spans exist.
    canPreview(text: string) {
      if (limited) return !original.startsWith(text.trim())
      const candidate = compact(text)
      if (!broad) return !source.startsWith(candidate)
      return candidate.length - 3 - overlap(candidate) > noveltyLimit
    },
    // Keep author feedback in order, without repeatedly priming the model with the same draft.
    history: !editing ? history : history.filter(message => message === last || message.role !== 'assistant' || !repeats(message.content)),
  }
}
