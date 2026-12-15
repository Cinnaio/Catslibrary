import { createHash } from 'node:crypto'
import type { Db } from '../../db/pool'
import { all } from '../../db/query'
import type { AgentWritingContext } from './agent-writing'
import type { ContinuationSnapshotV1, WritingBriefV1 } from './writing'
import { originSql } from './style-baseline'
import { cleanStoryText } from './story-memory'

// These are search expansions, never facts about the current relationship.
const scenes = [
  ['重逢', '再见面', '久别', '又见面', '好久不见'],
  ['争吵', '争执', '争论', '吵架', '吵了', '质问'],
  ['告别', '送别', '道别', '送行', '离别'],
  ['和好', '和解', '道歉', '赔罪', '对不起'],
  ['交手', '打斗', '打了起来', '对决', '战斗'],
  ['吃饭', '用饭', '饭桌', '餐桌', '晚饭'],
  ['审讯', '盘问', '审问', '问话'],
  ['表白', '告白', '喜欢你', '心意'],
] as const
const relations = [
  ['夫妻', '婚后', '结婚', '丈夫', '妻子', '嫁给', '成亲', '成婚'],
  ['婚前', '初识', '初见', '初次见面', '第一次见面', '素不相识'],
  ['分手', '离婚', '前夫', '前妻', '分开后'],
  ['母女', '母子', '母亲', '妈妈', '娘亲'],
  ['父女', '父子', '父亲', '爸爸', '爹爹'],
  ['姐妹', '姐姐', '妹妹'], ['兄弟', '哥哥', '弟弟'],
  ['师徒', '师父', '师傅', '徒弟'], ['同僚', '同事', '同僚间'],
] as const
type Groups = readonly (readonly string[])[]
const unique = (values: string[]) => [...new Set(values)]
const names = (s = '') => s.split(/[，,、；;\n与和及]/u).map(n => n.split(/[（(:：]/u)[0]!.trim()).filter(n => n.length >= 2 && n.length <= 24)
const has = (text: string, words: readonly string[]) => words.some(word => text.includes(word))
const relationshipStages: Groups = relations.slice(0, 3)
const hits = (groups: Groups, text: string) => groups.filter(group => has(text, group)).slice(0, 2)
const positive = (s: string) => s.replace(/(?:不要|不能|避免|不得|禁止|不写|别写|不再|并非|尚未|没有)[^，。；！？\n]*/gu, '')

export interface SceneQuery {
  agent?: AgentWritingContext
  useBaseline?: boolean
  outlines: string[]
  count: number
}

// Use only explicit pairs next to a known scene cue. A failed guess is
// preferable to treating a whole instruction as a person's name.
function namedPair(text: string) {
  const cue = [...scenes.flat(), ...relations.flat()].join('|')
  const pair = new RegExp('(?:^|[，。；：、\\n ])(?:续写|描写|写出|写|让)?([\\p{Script=Han}]{2,4})[与和跟]([\\p{Script=Han}]{2,4}?)(?=的?(?:' + cue + '))', 'u')
  const match = pair.exec(text)
  return match ? [match[1]!, match[2]!] : []
}

function focusFor(query: SceneQuery, brief: WritingBriefV1 | undefined, instruction: string, index: number) {
  const plan = query.agent?.chapterPlan
  const local = positive([brief?.chapterGoals.find(g => g.index === index)?.goal, query.outlines[index - 1],
    plan?.goal, plan?.beats].join('\n'))
  const general = positive([brief?.objective, instruction].join('\n'))
  const cast = unique([...names(plan?.characters), ...(brief?.characters || []).filter(n => n.length >= 2 && n.length <= 24)])
  const cards = (query.agent?.writingStudio?.cards || []).filter(c => c.status === 'active' && !c.stale)
  const mentioned = cards.flatMap(c => c.kind === 'voice' ? names(c.values.character) :
    c.kind === 'relationship' ? names(c.values.people) : []).filter(n => local.includes(n) || general.includes(n))
  const known = unique([...cast, ...mentioned])
  const active = known.filter(name => local.includes(name))
  const people = (active.length >= 2 ? active : known.length ? known : namedPair(local + '\n' + general)).slice(0, 5)
  const links = cards.filter(c => c.kind === 'relationship' &&
    names(c.values.people).length >= 2 && names(c.values.people).every(n => people.includes(n)))
  const current = links.map(c => positive(c.values.current || '')).join('\n')
  const scene = hits(scenes, local)
  const relation = hits(relations, local)
  const defaults = hits(relations, general)
  return { people, scene: scene.length ? scene : hits(scenes, general),
    relation: relation.length ? relation : defaults.length ? defaults : hits(relations, current) }
}
type Focus = ReturnType<typeof focusFor>
export interface SceneReference {
  chapterId: string
  title: string
  start: number
  end: number
  fingerprint: string
  text: string
  matches: string[]
}

function bestWindow(content: string, focus: Focus) {
  const { people, scene, relation } = focus
  const terms = unique([...scene.flat(), ...relation.flat(), ...people])
  const starts = new Set<number>()
  for (const term of terms) {
    // Search backwards so an early name drop cannot mask a later exchange.
    let at = content.lastIndexOf(term)
    for (let count = 0; at >= 0 && count < 12; count++) {
      starts.add(Math.max(0, Math.min(content.length - 420, at - 180)))
      if (at === 0) break
      at = content.lastIndexOf(term, at - 1)
    }
  }
  let best
  for (let start of starts) {
    if (/[\uDC00-\uDFFF]/u.test(content[start] || '')) start++
    let end = Math.min(content.length, start + 420)
    if (/[\uD800-\uDBFF]/u.test(content[end - 1] || '')) end--
    const text = content.slice(start, end)
    const actors = people.filter(n => text.includes(n))
    const cues = positive(text)
    const situation = scene.filter(group => has(cues, group))
    const ties = relation.filter(group => has(cues, group))
    if (actors.length < Math.min(people.length, 2)) continue
    if (scene.length && !situation.length) continue
    if (!actors.length && !situation.length && !ties.length) continue
    // Avoid importing the opposite stage of a relationship as a voice example.
    if (relation.some(group => relationshipStages.includes(group)) &&
      relationshipStages.some(group => !relation.includes(group) && has(cues, group))) continue
    if (relation.length && !ties.length && !situation.length) continue
    const speaker = actors.some(n => ['说', '问', '道', '答', '笑道', '低声说'].some(v => text.includes(n + v)))
    const score = actors.length * 5 + situation.length * 6 + ties.length * 7 + (speaker ? 2 : 0)
    if (!best || score > best.score) best = { score, start, end, text,
      matches: [...actors, ...[...situation, ...ties].map(group => group.find(term => cues.includes(term))!)] }
  }
  return best
}

// One bounded candidate query for the entire batch. Freeze only the two selected
// excerpts per chapter, so retries do not re-read a changed book.
export async function retrieveSceneReferences(db: Db, novelId: string, anchor: ContinuationSnapshotV1['anchor'],
  query: SceneQuery, brief?: WritingBriefV1, instruction = ''): Promise<SceneReference[][] | undefined> {
  const focuses = Array.from({ length: Math.min(20, query.count) }, (_, i) => focusFor(query, brief, instruction, i + 1))
  const people = unique(focuses.flatMap(f => f.people))
  const terms = unique([...people, ...focuses.flatMap(f => [...f.scene.flat(), ...f.relation.flat()])]).slice(0, 32)
  if (!terms.length) return
  const rank = terms.map((word, i) => 'CASE WHEN position($' + (i + 4) + ' in content)>0 THEN ' +
    (people.includes(word) ? 4 : 1) + ' ELSE 0 END').join(' + ')
  const rows = await all<{ id: string; title: string; content: string }>(db,
    'SELECT id,title,content FROM (SELECT id,title,content,sort_order,(' + rank + ') AS weight FROM chapters ' +
    'c WHERE c.novel_id=$1 AND (c.sort_order,c.id)<=($2,$3)' +
    (query.useBaseline ? " AND (" + originSql + ") NOT IN ('AI发布','有AI编辑记录')" : '') +
    ') candidates WHERE weight>0 ORDER BY weight DESC,sort_order DESC,id DESC LIMIT 32',
    [novelId, anchor.sortOrder, anchor.chapterId, ...terms])
  const chapters = rows.map(row => ({ ...row, content: cleanStoryText(row.content) }))
  const result = focuses.map(focus => {
    const ranked = chapters.flatMap(row => {
      const window = bestWindow(row.content, focus)
      return window ? [{ ...window, row }] : []
    }).sort((a, b) => b.score - a.score)
    const picked: SceneReference[] = []
    for (const { row, score, ...window } of ranked) {
      if (score < ranked[0]!.score - 3 || picked.some(item => item.text === window.text)) continue
      picked.push({ ...window, chapterId: row.id, title: row.title,
        fingerprint: createHash('sha256').update(row.content).digest('hex') })
      if (picked.length === 2) break
    }
    return picked
  })
  return result.some(list => list.length) ? result : undefined
}
