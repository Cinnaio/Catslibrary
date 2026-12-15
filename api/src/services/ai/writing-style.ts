import { generated, type StyleBaseline } from './style-baseline'
import type { WritingAnalysisReference } from '@shared/novel-analysis'
import type { ContinuationSnapshotV1 } from './writing'
import type { WritingPromptCompilerOptions } from './writing-prompt'
import { limitMaterialText } from './prompt-material'

export interface ChapterStyle {
  mode: '续写' | '新作' | '已有作品新章'
  guidance: string
  profile?: StyleProfile
}

export function chapterStyle(opts: WritingPromptCompilerOptions): ChapterStyle | undefined {
  if (opts.referenceOnly || !opts.adaptStyle || opts.kind === 'write_outline' || opts.contentPreferences?.adultContentMode === 'explicit' ||
    opts.continuationSnapshot?.contentPreferences?.adultContentMode === 'explicit') return
  const snapshot = opts.continuationSnapshot
  const published = !!snapshot?.context.trim() && opts.context?.trim() === snapshot.context.trim()
  const mode = opts.kind === 'continue' ? '续写' : published ? '已有作品新章' : '新作'
  let guidance = mode === '新作'
    ? '新作以作者本轮要求、设定和指定样稿为准。未指定的叙述口气、详略和收尾按作品需要决定。'
    : '按本章人物和情境选用原文写法，保留原作的叙述距离、详略、情感表达和收尾习惯。样本不足的部分保持开放。'
  guidance += '从人物此刻知道什么、想办成什么、面对谁出发，写他如何理解眼前这句话或这件事、接着怎样选。人物可以各有打算，也可以坦率配合。动机按本书习惯直说、借言行显出或留白，不强添心结。'
  if (mode !== '新作') guidance += '回叙以正文、承接稿或作者补充为据，不把推测当事实，不移植他人经历或补造身份关系。核对作者指定的结果是否真的发生，意图、试探和猜测不能代替已经完成的事。'
  if (mode !== '新作') guidance += '先辨清谁在讲、谁在想、谁在说。对照相近视角下叙述者偏看什么、怎样称呼和评人，保留原有的偏心、打趣或不置评。贴近人物的念头可以染上他的语气，别把一句对白当成全书旁白。看同类场面中感受何时说破、由谁说、哪里停笔。保留原有的直述、反复或省略，换视角或关系有变时重新判断。'
  const profile = published && snapshot ? buildStyleProfile(snapshot) : undefined
  if (profile?.baseline) guidance += '以作者最新指定的写法和有意变化为先。baseline 中早期和近期样本按相似场景取用，编辑器记录只说明保存途径。AI 发布章用于接续剧情，不把反复出现的写法当成原作者习惯。来源未知时不推断作者。差异可能来自情境或文风演变，不强行纠正。'
  return { mode, guidance, ...(profile ? { profile } : {}) }
}

export function planningTask(instruction: string) {
  return limitMaterialText(instruction, 1200, 'both')
}

interface StyleProfile {
  version: 1
  anchor: string
  baseline?: StyleBaseline
  samples: ReturnType<typeof chapterSamples>
  observations: ReturnType<typeof reportObservations>
}

// Only split the exact header sequence produced by loadContinuationContext.
// A header repeated in prose or a cut-off first header makes attribution ambiguous.
function chapterSamples(snapshot: ContinuationSnapshotV1) {
  const chapters = snapshot.contextChapters || []
  const context = snapshot.context
  if (!chapters.length || chapters.length > 3 || chapters.at(-1)?.id !== snapshot.anchor.chapterId) return []
  const headers = [...context.matchAll(/(?:^|\n\n)【([^\n]*)】\n/gu)]
  if (headers.length !== chapters.length || headers[0]?.index !== 0 ||
    headers.some((match, i) => match[1] !== chapters[i]?.title)) return []
  return chapters.flatMap(({ id, revision }, i) => {
    const header = headers[i]!
    const text = context.slice(header.index! + header[0].length, headers[i + 1]?.index)
    // Chapter tails can start in the middle of a paragraph.
    const paragraphs = text.split(/\n+/u).slice(1).map(s => s.trim()).filter(Boolean)
    if (paragraphs.length < 3) return []
    const lengths = paragraphs.map(p => Array.from(p.replace(/\s/gu, '')).length).sort((a, b) => a - b)
    const quoted = paragraphs.filter(p => /“[^”]+”|「[^」]+」|『[^』]+』/u.test(p))
    const end = paragraphs.at(-1)!
    return [{
      chapterId: id, revision, paragraphs: paragraphs.length,
      medianLength: Math.round((lengths[Math.floor((lengths.length - 1) / 2)]! + lengths[Math.floor(lengths.length / 2)]!) / 2),
      quotedParagraphs: quoted.length,
      ending: Array.from(end).slice(-64).join(''),
    }]
  })
}

// Interpretations stay tied to the selected report revision, separate from observed text.
const dimensions = [
  ['叙述', /视角|人称|叙述|旁白|议论/u],
  ['语言', /用词|措辞|修辞|句式|句法|长句|短句/u],
  ['情感', /情感|情绪|抒情|心理|独白|留白/u],
  ['人物', /对白|对话|口吻|称呼|人物关系|语气/u],
  ['结构', /情节|开篇|章末|结尾|转场|插叙|节奏|分段|详略/u],
] as const

function reportObservations(reports: WritingAnalysisReference[]) {
  const points: { reportId: string; revision: number; chapterId: string; part: number; aspect: string; note: string }[] = []
  for (const report of reports) {
    if (report.kind !== 'style' || report.review?.quoteIssues || report.review?.factIssues) continue
    const sources = new Map(report.sources.map(source => [source.id, source]))
    for (const line of report.content.split(/\r?\n/u)) {
      const refs = [...line.matchAll(/\[\[(S\d+)\]\]/gu)]
      if (refs.length !== 1 || line.length > 140) continue
      const aspect = dimensions.find(([, pattern]) => pattern.test(line))?.[0]
      if (!aspect || points.filter(p => p.aspect === aspect).length >= 2) continue
      const source = sources.get(refs[0]![1]!)
      if (!source || points.some(p => p.chapterId === source.chapterId && p.aspect === aspect)) continue
      points.push({ reportId: report.id, revision: report.revision, chapterId: source.chapterId, part: source.part, aspect, note: line.trim() })
      if (points.length === 5) return points
    }
  }
  return points
}

export function buildStyleProfile(snapshot: ContinuationSnapshotV1): StyleProfile | undefined {
  const baseline = snapshot.styleBaseline
  const eligible = (entry: { chapterId: string }) => !generated(baseline?.recent.find(row => row.chapterId === entry.chapterId)?.origin)
  const samples = chapterSamples(snapshot).filter(eligible)
  const observations = reportObservations(snapshot.analysisReferences || []).filter(eligible)
  if (!samples.length && !observations.length && !baseline) return
  return { version: 1, anchor: snapshot.anchor.chapterId, samples, observations, ...(baseline ? { baseline } : {}) }
}
