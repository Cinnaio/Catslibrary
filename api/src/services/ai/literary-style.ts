import { AGENT_CHAPTER_PLAN_LIMITS } from '@shared/ai-agent'
import { createHash } from 'node:crypto'
import type { Db } from '../../db/pool'
import { all, first } from '../../db/query'
import { cleanStoryText } from './story-memory'
import type { ContinuationSnapshotV1 } from './writing'

interface DraftMetadata {
  promptPipelineVersion?: number
  contentPreferences?: { adultContentMode?: string }
  continuationSnapshot?: ContinuationSnapshotV1
  batchIndex?: number
  agentChapterPlan?: unknown
}

// Use only the recorded story fields. Session plans may have changed since generation.
function draftPlan(value: unknown) {
  if (!value || typeof value !== 'object') return
  const row = value as Record<string, unknown>
  const plan: Record<string, string> = {}
  for (const key of ['goal', 'characters', 'beats', 'constraints', 'ending'] as const) {
    const text = row[key]
    if (typeof text !== 'string' || text.length > AGENT_CHAPTER_PLAN_LIMITS[key]) return
    plan[key] = text
  }
  return plan
}

// Recheck both the book and the frozen preferences. Never transfer samples across books.
export async function literaryContext(db: Db, draftId: string, novelId?: string) {
  const row = await first<{ novel_id: string; params_json: string }>(db,
    `SELECT g.novel_id,g.params_json FROM ai_generations g JOIN novels n ON n.id=g.novel_id
     WHERE g.id=$1 AND g.status='draft' AND g.deleted_at=0 AND g.association_revision=0 AND n.content_rating='general'`, [draftId])
  if (!row || (novelId && row.novel_id !== novelId)) return
  let meta: DraftMetadata
  try { meta = JSON.parse(row.params_json) } catch { return }
  if (meta?.promptPipelineVersion !== 2 || meta.contentPreferences?.adultContentMode !== 'off') return
  const snapshot = meta.continuationSnapshot
  if (snapshot && (snapshot.version !== 2 || snapshot.contentPreferences?.adultContentMode === 'explicit')) return
  return { novelId: row.novel_id, snapshot, plan: draftPlan(meta.agentChapterPlan), index: meta.batchIndex ?? 1 }
}

export async function checkedScenes(db: Db, context: NonNullable<Awaited<ReturnType<typeof literaryContext>>>, allowBaseline = false) {
  const { snapshot, index, novelId } = context
  const picks = snapshot?.sceneReferences?.[index - 1] ?? []
  if (!snapshot?.anchor?.chapterId || !Array.isArray(picks) || picks.length > 2) return []
  // Manual polish may have no matching scene. Never use a different edition of a frozen sample.
  const fallback = allowBaseline && !picks.length ? snapshot.styleBaseline?.examples?.slice(-2) ?? [] : []
  if (!picks.length && !fallback.length) return []
  const rows = await all<{ id: string; title: string; content: string; sort_order: number }>(db,
    `SELECT c.id,c.title,c.content,c.sort_order FROM chapters c JOIN chapters a ON a.novel_id=c.novel_id
     WHERE c.novel_id=$1 AND a.id=$2 AND a.sort_order=$3 AND c.id=ANY($4::text[])
       AND (c.sort_order,c.id)<=(a.sort_order,a.id)`,
    [novelId, snapshot.anchor.chapterId, snapshot.anchor.sortOrder, [...picks, ...fallback].map(p => p.chapterId)])
  if (fallback.length) return fallback.flatMap(p => {
    const row = rows.find(r => r.id === p.chapterId)
    if (!row || !p.excerpt || Array.from(p.excerpt).length > 180) return []
    const content = cleanStoryText(row.content)
    if (!content.includes(p.excerpt) || createHash('sha256').update(content).digest('hex') !== p.fingerprint) return []
    return [{ id: 'baseline:' + row.id, chapterId: row.id, title: row.title, text: p.excerpt,
      sortOrder: row.sort_order, fingerprint: p.fingerprint }]
  })
  return picks.flatMap(p => {
    const row = rows.find(r => r.id === p.chapterId)
    if (!row || !p.text || p.text.length > 420 || p.start < 0 || p.end - p.start !== p.text.length) return []
    const content = cleanStoryText(row.content)
    if (content.slice(p.start, p.end) !== p.text || createHash('sha256').update(content).digest('hex') !== p.fingerprint) return []
    return [{ id: 'scene:' + row.id, chapterId: row.id, title: row.title, text: p.text,
      sortOrder: row.sort_order, fingerprint: p.fingerprint }]
  })
}

export const originalStyleRules = [
  '只提零至五条真正影响阅读的局部意见。先看作者本轮要求，再对照同一人物、交流对象与关系阶段的正式正文。sceneMatches 是写章时选中的旧章片段，先判断情境是否相当。报告和统计仅供参考，样本之间有分歧时保留差异。',
  'voice 分清叙述者的褒贬、观察习惯和人物对白。emotion 对照原作的直述、心理独白、旁白或省略。pacing 对照同类场景的分段、详略、转场和收尾。setting 允许闲笔。repetition 看反复是否带来新的意思，保留原有句式、习惯性复沓、称呼和口头禅。',
  '比较前先确认说话者与视角是否可比。人物对白不能单独证明叙述者的态度。贴近人物的叙述可以带上他的偏见。情绪要看是谁在何时点明感受、说到哪一步，换视角或关系变化允许不同写法。没有同类原句时不推断全书惯例。',
  '只有具体写法妨碍理解、抹平人物区别或破坏已有语气时才提意见。不要把直说、整齐问答、议论、长段、短句或固定收尾本身判成缺点。机械感要指出哪处照搬同一反应、逐项播报或重复解释造成了什么影响，不给作品贴生成来源标签。',
  'draftPlan 是写章时的计划，只供核对，不证明事件已经发生。检查人物选择时，对照他当时能知道的事、面对的人和眼下的目标。只有具体语句使反应难以理解才指出断处。未明说动机不算缺陷。建议须保留行动者、知情范围和事情是否办成，不能靠新增身世、旧伤、关系或改写结果来增强感染力。若必须改剧情才能成立，略过该润色建议。',
  '每条意见增加 basis 字段。与原作比较用 original，evidence 须逐字引用带 chapterId 的正式章节原句，不可引用报告或任务要求充当原文。仅在本段内即可确认的问题用 local，evidence 为空，不推断原作者的习惯。无法判断则略过。',
].join('\n')

export const preserveStyle = '按作者本次要求润色，保留叙述者的判断、人物对特定对象的称呼、原有句式和段落节奏。参考原句只用于辨认语气，不能搬入旧情节。保留有意的直说、心理独白、议论、复沓或省略，不强加动作、潜台词或转折。只改影响阅读的部分。' +
  '分清旁白评人、人物心声和当面说的话。保留叙述者惯用的称谓、偏袒或调侃，也保留不作评论的段落。依原稿把握感受由谁说、何时点明、说到哪一步。不要把心声挪成对白，也别把人物的判断写成旁白定论。' +
  '除作者本次明确更正外，以当前原稿为准。用已有言行、感受和处境表现人物选择，不替人物坐实未明动机，不新增前史、身份、关系或知情渠道。核对谁对谁做了什么、对方知道多少、结果是否完成。不能把已办成的事弱化为试探，也不能把猜测写成事实。若只能靠改变这些事实润色，原样返回选段。'
