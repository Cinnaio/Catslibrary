import type { LibraryFacet } from '@shared/library-search'
import type { ChapterMemory } from './story-ledger'
import { rhythm } from './library-craft'

// Human-readable sparse dimensions. Cues can suggest a passage, never establish a fact.
type Facet = Exclude<LibraryFacet, 'all' | 'exact'>
const cues: Record<Facet, Record<string, string>> = {
  character: {
    冷淡: '高冷|冷淡|清冷|冷漠|疏离|冷冰冰|面无表情|不苟言笑|冷着脸|冷冷|没理|不理人|爱答不理|别烦我|懒得理|语气很淡|淡淡地|生人勿近',
    依恋: '黏人|粘人|黏着|粘着|舍不得|依恋|依赖|不肯走|不肯松手|不愿离开|别走|紧跟|跟在.{0,5}身后|寸步不离|亦步亦趋|拽住.{0,5}衣角|攥着.{0,5}袖|挨着.{0,3}坐',
    嘴硬: '嘴硬|口是心非|不肯承认|不承认|否认|矢口|才没有|才没|谁说我|只是顺路|不过是顺路|才不是|别误会|自作多情',
    体贴: '体贴|温柔|照顾|细心|贴心|善解人意|留台阶|解围|替.{0,6}(?:盖|挡|掖|撑|收拾)|把伞.{0,6}偏|披上外套|留了.{0,4}灯',
    隐忍: '隐忍|克制|忍耐|咽了回去|咬紧|强忍|忍住|不动声色|攥紧|若无其事',
    果敢: '果断|勇敢|果敢|挺身而出|毫不犹豫|迎了上去|第一个冲|当机立断|站了出来',
    怯懦: '怯懦|胆小|胆怯|退缩|畏缩|躲在.{0,4}背后|不敢抬头|瑟缩',
    倔强: '倔强|执拗|固执|不服输|不肯低头|不肯认输|咬着牙|偏要',
    担当: '担责|负责|承担|扛下|算我的|怪我|我来赔|我的错|我来处理',
  },
  relationship: {
    情愫: '喜欢|暗恋|心动|相爱|爱慕|爱意|动心|感情|心意|情愫|心上人|耳根.{0,4}红|心跳|偷偷看|移不开眼|目光.{0,6}追着',
    双向: '互相|相互|双向|彼此|两情相悦|心照不宣|都在偷看|两人都|对视.{0,6}移开|四目相对|同时红了脸',
    未言明:
      '没.{0,4}说出口|一直没有说|不曾说出|没有.{0,4}表白|藏在心里|欲言又止|不敢说|没敢说|难以启齿|谁也没(?:有)?(?:开口|提起|说)|话到嘴边|没说破|不曾挑明|未说破|沉默不语|暗恋|错过告白',
    守护: '保护|守护|偏袒|护着|护住|挡在.{0,6}身前|拉到身后|替.{0,5}挡|袒护|维护',
    和解: '和解|冰释|重归于好|原谅|道歉|握手言和|重修旧好|对不起|没怪你|一笑泯恩仇',
    分歧: '争执|冲突|决裂|反目|背叛|争吵|吵架|冷战|对峙|摔门|翻脸|拔刀相向|不欢而散',
    信任: '信任|信赖|托付|交给你|相信你|我信你|把后背|并肩|默契|搭档',
    亲缘: '亲情|一家人|父亲|母亲|爸爸|妈妈|兄妹|姐弟|姐姐|爷爷|奶奶|祖孙',
    师徒: '师徒|徒弟|师父|师傅|学徒|师尊|弟子',
    误会: '误会|误解|错怪|以为.{0,10}其实|误认|瞒着|误信',
  },
  plot: {
    突发: '意外|突发|事故|突如其来|忽然|突然|猝不及防|失足|跌落|坠落|落水|车祸|出事|山崩|失火|警报|倒塌|塌了',
    揭晓: '暴露|揭开|揭晓|拆穿|真相|穿帮|露馅|败露|发现秘密|才知道|原来|说漏|脱口而出|说破|表白|告白|说出了|我爱你|我喜欢你|藏不住',
    重逢: '重逢|重聚|久别|重遇|再次相见|又见面|好久不见|多年后|再见到|认出了|故人',
    告别: '告别|分别|离别|离开|送别|目送|送行|临走|最后一面|告辞|挥手|再也没有回来|永别',
    悬念: '悬念|谜团|线索|秘密|伏笔|疑点|悬疑|蹊跷|不对劲|暗号|密室|失踪|匿名信|脚印',
    反转: '反转|逆转|出乎意料|没想到|竟然|竟是|谁知|恍然大悟|始料未及',
    救援: '救援|营救|搭救|救下|救了|拉上岸|跳进水里|扑过去|拖出|抢救',
    牺牲: '牺牲|代价|同归于尽|以命相换|舍身|留下断后|换他活|替死',
    日常: '日常|琐事|生活气|烟火气|家常|厨房|晚饭|早饭|吃饭|餐桌|洗碗|晾衣|买菜|煮粥|盛饭|筷子|饭桌|灶台|煮面|收衣服',
  },
  mood: {
    温暖: '温馨|温暖|暖意|治愈|暖心|温情|热腾腾|热气|暖黄|暖烘烘|笑着|笑起来|灯火|饭香|夹菜|围坐|其乐融融',
    怅惘: '悲伤|难过|伤感|心酸|悲凉|忧伤|惆怅|怅然|遗憾|酸涩|苦涩|失落|隐痛|鼻子一酸|眼眶|泪|哽咽|空椅|空着的位子|再也没|少了一个|再没有|用不上了|无人应答|遗像',
    孤独: '孤独|孤单|落寞|寂寞|独自|形单影只|一个人走|只剩.{0,3}一个人|空荡荡|无人应答',
    紧张: '紧张|焦虑|惊险|压迫|窒息|紧迫|屏住呼吸|大气不敢|心提到|冷汗|绷紧|倒计时|手心.{0,3}汗|步步紧逼',
    恐惧: '恐怖|惊悚|害怕|恐惧|惊恐|毛骨悚然|发抖|脊背发凉|不寒而栗|颤抖|阴森',
    平静: '安宁|安静|平静|宁静|静谧|恬静|松弛|风轻轻|无声|静静|缓缓|悠闲|虫鸣',
    喜悦: '喜悦|高兴|开心|快乐|欢快|欢笑|笑出声|笑得|忍俊不禁|雀跃|欢呼',
    愤怒: '愤怒|恼火|生气|发怒|怒气|怒吼|暴怒|拍案|气得|怒不可遏|咬牙切齿',
    释然: '释然|如释重负|放下了|松了口气|长舒|终于笑|终于可以',
  },
  style: {
    对白: '对白|对话密集|对话为主|对话多',
    短句: '短句|节奏快|快节奏|短促|干脆利落',
    长句: '长句|绵长|长段落|铺陈|细腻描写',
    第一人称: '第一人称|自述',
    反问: '反问|连续提问|问句',
    留白: '留白|欲言又止|戛然而止|没再说|话音未落|省略号|……',
    写景: '写景|景物描写|景色|暮色|晨雾|月光|树影|落日|夕阳|晚霞|山色|水面',
  },
}
const dimensions = (Object.keys(cues) as Facet[]).flatMap((facet) =>
  Object.entries(cues[facet]).map(([name, pattern]) => ({ facet, name, pattern: new RegExp(name + '|' + pattern, 'u') })),
)
export const facetOf = new Map(dimensions.map((d) => [d.name, d.facet]))
export const labels = (text: string) => dimensions.filter((d) => d.pattern.test(text)).map((d) => d.name)

// Look for directional changes only when the query actually expresses an order.
// Adjacent cues can suggest a sequence, but cannot prove a shared subject or cause.
export function orderedCues(query: string) {
  const parts = query
    .split(/(?:最终|最后|后来|然后|随后|之后|继而|接着|再度|转而|却在|先是|终于)/u)
    .map(labels)
    .filter((a) => a.length)
  if (parts.length < 2) return
  const first = parts[0]!,
    last = parts.at(-1)!
  const before = first.filter((k) => !last.includes(k))
  const after = last.filter((k) => !first.includes(k))
  if (before.length && after.length) return { before, after }
}

// Reward independent cues within a dimension. Repeating the same phrase cannot raise its score.
export function supportingCues(text: string, keys: string[]) {
  let bonus = 0
  for (const { name, pattern } of dimensions) {
    if (!keys.includes(name)) continue
    const cues = new Set<string>()
    for (const m of text.matchAll(new RegExp(pattern, 'gu'))) {
      cues.add(m[0])
      if (cues.size === 3) break
    }
    bonus += Math.max(0, cues.size - 1)
  }
  return Math.min(4, bonus) * 0.5
}

export function sequenceMatch(text: string, sequence: ReturnType<typeof orderedCues>) {
  if (!sequence) return false
  const at = (keys: string[]) => Math.min(...dimensions.filter((d) => keys.includes(d.name)).map((d) => d.pattern.exec(text)?.index ?? Infinity))
  const end = at(sequence.after)
  return Number.isFinite(end) && at(sequence.before) < end
}

export function passageFeatures(text: string) {
  const features = new Set(labels(text))
  const { sentenceLengths, questions } = rhythm(text)
  const average = sentenceLengths.reduce((a, b) => a + b, 0) / Math.max(1, sentenceLengths.length)
  if (sentenceLengths.length >= 4 && average <= 12) features.add('短句')
  if (sentenceLengths.length >= 3 && average >= 32) features.add('长句')
  if ((text.match(/[“「]/gu) || []).length >= 3) features.add('对白')
  if (questions >= 2) features.add('反问')
  if ((text.match(/(?:^|[。！？\n])我/gu) || []).length >= 2) features.add('第一人称')
  return [...features]
}

// Local only. Reuse a name as a ranking hint only when that spelling occurs in this passage.
// Never replay ledger summaries, inferred relationships or historical aliases as evidence.
export function ledgerNames(raw: string | null) {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as ChapterMemory
    if (parsed.version !== 1 || !Array.isArray(parsed.entities)) return []
    return [
      ...new Set(
        parsed.entities
          .filter((x) => x.kind === 'person')
          .map((x) => x.name)
          .filter((n) => typeof n === 'string' && n.length >= 2 && n.length <= 24),
      ),
    ].slice(0, 100)
  } catch {
    return []
  }
}
export function peopleIn(text: string, known: string[]) {
  const people = known.filter((n) => text.includes(n))
  for (const m of text.matchAll(
    /(?:^|[，。！？；\n”」])([\p{Script=Han}]{2,3}?)(?=说道|说[：，。]|问道|答道|低声说|摇头|点头|叹了口气|冷着脸|抬头|转身|笑了|攥着|望着|轻声|红了脸)/gu,
  )) {
    const name = m[1]!
    if (!/^(?:两人|他们|她们|我们|自己|有人|对方|突然|那人|随后|终于|只好|轻轻|这才|一边|只是|忽然)/u.test(name)) people.push(name)
  }
  return [...new Set(people)].slice(0, 12)
}

// Stable hash narrows postings. Every exact hit is verified against the original text.
export const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\s+/gu, '')
export function grams(text: string) {
  const chars = Array.from(normalize(text))
  const result = new Set<number>()
  for (let i = 1; i < chars.length; i++) {
    const a = chars[i - 1]!.codePointAt(0)!,
      b = chars[i]!.codePointAt(0)!
    result.add((Math.imul(a, 16777619) ^ b) | 0)
  }
  return [...result].sort((a, b) => a - b)
}

export function chunks(text: string) {
  const out: { offset: number; text: string }[] = []
  for (let offset = 0; offset < text.length;) {
    let end = Math.min(text.length, offset + 900)
    if (/[\uDC00-\uDFFF]/u.test(text[end] || '')) end--
    const excerpt = text.slice(offset, end)
    if (excerpt.trim()) out.push({ offset, text: excerpt })
    if (end === text.length) break
    offset = end - 200
    if (/[\uDC00-\uDFFF]/u.test(text[offset] || '')) offset--
  }
  return out
}
