import type { WritingQualityWarning } from '@shared/ai-writing-quality'
import { finalMoment } from './scene-beats'

// Deliberately narrow. Look for the action and object in nearby narration.
// Absence of a match is a cue for the author to check, not proof of omission.
const receipt = /接过|接下|接住|收下|接了过来/u
const take = /拿出|取出|掏出|抽出|摸出|翻出|拿了出来|取了出来/u
const verbs = [
  receipt, take,
  /放下|搁下|放在|搁在|放到|搁到|放上|搁上|放了下来|举到|推上|往.{1,8}一放/u,
  /锁上|锁好|上锁|锁了/u,
  /拆开|撕开|拆了|拆封/u,
  /打开|掀开|揭开|翻开/u,
  /合上|关上|关好|关闭/u,
  /归还|还给|交还|递还/u,
  /递给|交给|送给|递过|递出/u,
  /签下|签署|签了/u,
]
const uncertain = /还没|没有|未曾|尚未|没能|没肯|没敢|不会|不能|不曾|不肯|不许|不要|别再|打算|准备|想要|想起|回忆|曾经|如果|假如|要是|正要|差点|险些|也许|明天|[？?]/u
const future = /不|未|没|勿|禁止|避免|严禁|以后|之后再|下章|日后|暂缓|可选|可以|或是|或者|无需|之前|再说|待定|计划|必须先等/u
const quoted = /“[^“”]*”|「[^「」]*」|『[^『』]*』|"[^"]*"|‘[^‘’]*’/gu

function eventIn(clause: string, names: string[]) {
  if (clause.length > 60 || uncertain.test(clause) || future.test(clause)) return
  const actor = names.find(name => clause.startsWith(name))
  const action = clause.slice(actor?.length || 0).replace(/^(?:本章)?(?:必须|务必|一定要|终于|先|再|随后|最后|亲手|主动|第一次)*/u, '')
  for (const verb of verbs) {
    const match = verb.exec(action)
    if (!match) continue
    const object = (match.index === 0 ? action.slice(match[0].length)
      : action.startsWith('把') ? action.slice(1, match.index) : '')
      .replace(/^(?:了|那[只张封份把本个]|这[只张封份把本个]|一[只张封份把本个])/u, '')
      .replace(/^.{1,8}的(?=.{2,6}$)/u, '')
    if (!/^[\p{Script=Han}]{2,8}$/u.test(object) || /并且|然后|再把|东西|什么|办法$|[着给向去]$/u.test(object)) continue
    return { verb, object, actor, clause }
  }
}

type Event = NonNullable<ReturnType<typeof eventIn>>

function objectPattern(object: string) {
  // Allow a colour-qualified short name when the kind of object is unchanged.
  const color = /^([红黄蓝绿白黑紫灰青])(.{1,3})$/u.exec(object)
  if (!color) return (line: string) => line.includes(object)
  const short = color[1]! + object.slice(-1)
  if (object.length > 2) return (line: string) => line.includes(object) || line.includes(short)
  const expanded = new RegExp(color[1] + '[\\p{Script=Han}]{1,2}' + object.slice(-1), 'u')
  return (line: string) => line.includes(object) || expanded.test(line)
}

function locate(event: Event, lines: string[], names: string[], ending = false) {
  const mentions = objectPattern(event.object)
  return lines.findIndex((line, i) => {
    const verb = event.verb.exec(line)
    if (!verb || uncertain.test(line)) return false
    const prefix = line.slice(0, verb.index)
    if (ending && /(?:希望|想象|等到|看着|让|只要|一旦|等)/u.test(prefix)) return false
    if (/(?:没|未|不|要|想|会|别|待|能|拒绝|尝试|等她|等他)$/u.test(prefix)) return false
    if (event.actor && names.some(name => name !== event.actor && prefix.startsWith(name) && !prefix.includes(event.actor!))) return false
    if (mentions(line)) return true
    if (ending && (!event.actor || !prefix.includes(event.actor))) return false
    // Allow an object in an adjacent clause for an indirect action. Never
    // use a different named object as an implicit receipt of this one.
    if (event.verb === receipt && !/^(?:了)?(?:去|来|了|手)?$/u.test(line.slice(verb.index + verb[0].length))) return false
    if (event.verb !== receipt && event.verb !== take) return false
    const radius = ending ? 1 : event.verb === take ? 4 : 2
    return lines.slice(Math.max(0, i - radius), i + radius + 1)
      .some(other => !uncertain.test(other) && mentions(other))
  })
}

// Only flag an immediate, explicit pickup by the intended recipient. Do not
// infer ownership from an earlier mention or from handling a different part.
function pickedUpBeforeReceipt(target: Event | undefined, lines: string[], index: number) {
  if (!target?.actor || target.verb !== receipt || index < 1) return false
  const previous = lines[index - 1]!
  const actor = previous.startsWith(target.actor) ? previous.slice(target.actor.length)
    : lines[index - 2] === target.actor + '伸手' ? previous : ''
  if (!actor || uncertain.test(actor)) return false
  const object = target.object
  return actor === '拿起' + object || actor === '捧起' + object ||
    (actor.startsWith('把' + object) && /^(?:从.{1,10})?(?:拿|捧|抱)了?起来$/u.test(actor.slice(1 + object.length)))
}

export function chapterEventWarnings(text: string, raw: unknown): WritingQualityWarning[] {
  if (!text.trim() || !raw || typeof raw !== 'object') return []
  const { version, beats, ending, characters } = raw as Record<string, unknown>
  if (version !== 1 || typeof beats !== 'string' || typeof ending !== 'string' || typeof characters !== 'string') return []
  const names = characters.slice(0, 1200).split(/[，,、；;\n]/u).map(s => s.split(/[（(:：]/u)[0]!.trim())
    .filter(name => name.length >= 2 && name.length <= 8).sort((a, b) => b.length - a.length).slice(0, 24)
  const warnings: WritingQualityWarning[] = []
  const lines = text.replace(quoted, '◇').split(/[，,。！；;\r\n]/u).map(s => s.trim()).filter(Boolean)
  const end = finalMoment(ending)
  const missing: string[] = []
  let checked = 0
  // Skip whole conditional sentences, including the consequence after a comma.
  for (const sentence of beats.slice(0, 4000).split(/[。！；;\r\n]/u)) {
    if (/[“「『"‘]|如果|假如|要是|除非|可选|下章|暂缓/u.test(sentence)) continue
    for (const clause of sentence.split(/[，,]/u)) {
      const event = eventIn(clause.trim(), names)
      if (!event || event.clause === end || missing.includes(event.clause)) continue
      checked++
      if (locate(event, lines, names) < 0) missing.push(event.clause)
      if (missing.length === 2 || checked === 16) break
    }
    if (missing.length === 2 || checked === 16) break
  }
  if (end) {
    const target = eventIn(end, names)
    const at = lines.findIndex(line => line === end)
    const index = at >= 0 ? at : target ? locate(target, lines, names, true) : -1
    if (pickedUpBeforeReceipt(target, lines, index)) {
      warnings.push({ code: 'ending_overrun', source: 'current',
        message: '计划停在“' + end + '”，但紧邻前句已写到拿起同一物件。请核对是否重复交接。' })
    } else if (index >= 0 && (lines.slice(index + 1).some(line => /[\p{L}\d◇]/u.test(line)) ||
      lines[index]!.includes(end + '后') || lines[index]!.includes(end + '又'))) {
      warnings.push({ code: 'ending_overrun', source: 'current',
        message: '计划停在“' + end + '”，正文中相似动作后还有内容。请核对是否提前完成或越过章末。' })
    } else if (target && index < 0 && !missing.includes(end)) missing.unshift(end)
  }
  // Some plans explicitly end on spoken agreement. A further scene or
  // action is worth checking, but trailing speech attribution is harmless.
  if (!end && /(?:^|[，。；\n])\s*(?:本章|最后)?(?:停在|止于)(?:双方|两人)?(?:同意|答应|达成一致|确认)(?:的)?那句话/u.test(ending + '\n' + beats)) {
    const agreed = [...text.matchAll(/[“「『](?:那)?(?:就这么办|就这么定了?|说定了|一言为定|成交)[。！!]?[”」』]/gu)].at(-1)
    if (agreed) {
      const tail = text.slice(agreed.index! + agreed[0].length).trim()
      if (tail && !/^[\p{Script=Han}]{1,6}(?:说|道|答道|应道)[。.]?$/u.test(tail))
        warnings.push({ code: 'ending_overrun', source: 'current',
          message: '计划停在双方同意的那句话，“' + agreed[0].slice(1, -1) + '”后仍有正文，请核对收束位置。' })
    }
  }
  if (missing.length) warnings.push({ code: 'event_unconfirmed', source: 'current',
    message: '未在叙述中匹配到计划动作“' + missing.slice(0, 2).join('”、“') + '”。请核对是否已用其他写法交代。' })
  return warnings
}
