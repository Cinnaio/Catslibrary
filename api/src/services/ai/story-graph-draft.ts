import type { StoryEvidence, StoryGraph } from '@shared/story-graph'
import type { StoryEvidenceSource } from './story-graph-evidence'
import { AiError } from './client'

const BATCH_CHARS = 6000
const MAX_BATCHES = 64
const MAX_SPLIT_DEPTH = 4
export interface StoryGraphBatch {
  sourceIds: string[]
  depth: number
  graph?: StoryGraph
  /** Unpublished model response retained for local recovery on an explicit retry. */
  candidate?: unknown
}
export interface StoryGraphDraft {
  version: 1
  batches: StoryGraphBatch[]
}

/** Every excerpt is assigned once; chunking never rewrites or drops source text. */
export function createStoryGraphDraft(sources: StoryEvidenceSource[]): StoryGraphDraft {
  const batches: StoryGraphBatch[] = []
  let batch: StoryGraphBatch = { sourceIds: [], depth: 0 }, chars = 0
  for (const source of sources) {
    if (batch.sourceIds.length && (chars + source.quote.length > BATCH_CHARS || batch.sourceIds.length >= 6)) {
      batches.push(batch); batch = { sourceIds: [], depth: 0 }; chars = 0
    }
    batch.sourceIds.push(source.id); chars += source.quote.length
  }
  if (batch.sourceIds.length) batches.push(batch)
  if (!batches.length || batches.length > MAX_BATCHES) throw new AiError('invalid', '报告材料超出星图分批容量，请缩小章节范围', 422)
  return { version: 1, batches }
}

export function validateStoryGraphDraft(draft: StoryGraphDraft, sources: StoryEvidenceSource[]) {
  if (draft.version !== 1 || !Array.isArray(draft.batches) || !draft.batches.length || draft.batches.length > MAX_BATCHES)
    throw new AiError('conflict', '星图检查点版本无效，请重新选择章节范围', 409)
  const ids = draft.batches.flatMap(batch => {
    if (!Array.isArray(batch.sourceIds) || !batch.sourceIds.length || !Number.isInteger(batch.depth) || batch.depth < 0 || batch.depth > MAX_SPLIT_DEPTH)
      throw new AiError('conflict', '星图检查点批次无效', 409)
    return batch.sourceIds
  })
  if (ids.length !== sources.length || ids.some((id, index) => id !== sources[index]?.id))
    throw new AiError('conflict', '星图检查点与当前报告不符，请刷新', 409)
}

/** Split only a genuine length failure; refusal, transport and invalid JSON never trigger extra calls. */
export function splitStoryGraphBatch(draft: StoryGraphDraft, index: number): StoryGraphDraft | null {
  const batch = draft.batches[index]
  if (!batch || batch.graph || batch.sourceIds.length < 2 || batch.depth >= MAX_SPLIT_DEPTH || draft.batches.length >= MAX_BATCHES) return null
  const middle = Math.ceil(batch.sourceIds.length / 2)
  const halves = [batch.sourceIds.slice(0, middle), batch.sourceIds.slice(middle)].map(sourceIds => ({ sourceIds, depth: batch.depth + 1 }))
  return { ...draft, batches: draft.batches.flatMap((item, position) => position === index ? halves : [item]) }
}

const uniqueEvidence = (left: StoryEvidence[], right: StoryEvidence[]) =>
  [...new Map([...left, ...right].map(item => [JSON.stringify(item), item])).values()].slice(0, 8)

/** Names merge only on exact equality; differing claims remain distinct rather than being overwritten. */
export function mergeStoryGraphBatches(parts: StoryGraph[]): StoryGraph {
  const result: StoryGraph = { version: 1, people: [], relationships: [], threads: [] }
  const people = new Map<string, StoryGraph['people'][number]>()
  const summaries = new Map<string, Set<string>>()
  const relationships = new Map<string, StoryGraph['relationships'][number]>()
  const threads = new Map<string, StoryGraph['threads'][number]>()
  for (const part of parts) {
    const ids = new Map<string, string>()
    for (const person of part.people) {
      let saved = people.get(person.name)
      if (!saved) {
        saved = { ...person, id: `p${people.size + 1}`, aliases: [...person.aliases], evidence: [...person.evidence] }
        people.set(person.name, saved); summaries.set(person.name, new Set([person.summary])); result.people.push(saved)
      } else {
        const combined = summaries.get(person.name)!
        combined.add(person.summary)
        const summary = [...combined].join('；')
        if (summary.length > 1000) throw new AiError('invalid', '同一人物的分批摘要过长，检查点已保留，请缩小章节范围', 422)
        saved.summary = summary
        saved.aliases = [...new Set([...saved.aliases, ...person.aliases])].slice(0, 12)
        saved.evidence = uniqueEvidence(saved.evidence, person.evidence)
      }
      ids.set(person.id, saved.id)
    }
    for (const relation of part.relationships) {
      const from = ids.get(relation.from)!, to = ids.get(relation.to)!
      const endpoints = relation.directed ? [from, to] : [from, to].sort()
      const key = JSON.stringify([endpoints, relation.directed, relation.label, relation.summary, relation.certainty])
      const saved = relationships.get(key)
      if (saved) saved.evidence = uniqueEvidence(saved.evidence, relation.evidence)
      else {
        const next = { ...relation, id: `r${relationships.size + 1}`, from, to, evidence: [...relation.evidence] }
        relationships.set(key, next); result.relationships.push(next)
      }
    }
    for (const thread of part.threads) {
      const mapped = [...new Set(thread.people.map(id => ids.get(id)!))]
      const key = JSON.stringify([thread.title, thread.kind, [...mapped].sort(), thread.summary, thread.certainty])
      const saved = threads.get(key)
      if (saved) saved.evidence = uniqueEvidence(saved.evidence, thread.evidence)
      else {
        const next = { ...thread, id: `t${threads.size + 1}`, people: mapped, evidence: [...thread.evidence] }
        threads.set(key, next); result.threads.push(next)
      }
    }
  }
  if (result.people.length > 60 || result.relationships.length > 120 || result.threads.length > 80)
    throw new AiError('invalid', '分批星图超过容量，已完成批次保留；请缩小章节范围', 422)
  return result
}
