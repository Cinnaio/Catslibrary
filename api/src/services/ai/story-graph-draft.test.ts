import { describe, expect, it } from 'vitest'
import { createStoryGraphDraft, validateStoryGraphDraft, splitStoryGraphBatch, mergeStoryGraphBatches } from './story-graph-draft'
import type { StoryEvidenceSource } from './story-graph-evidence'
import type { StoryGraph } from '@shared/story-graph'

const sources = Array.from({ length: 17 }, (_, index): StoryEvidenceSource => ({ id: `s${index}`, reportId: 'r', kind: 'plot', quote: '材料'.repeat(600), chapterIds: ['c1'] }))
function graph(name = '林舟', summary = '调查'): StoryGraph {
  return { version: 1, people: [{ id: 'p1', name, summary, aliases: [], evidence: [sources[0]!] },
    { id: 'p2', name: '沈砚', summary: '合作', aliases: [], evidence: [sources[0]!] }],
  relationships: [{ id: 'r1', from: 'p1', to: 'p2', label: '合作', summary: '共同调查', directed: false, certainty: 'inference', evidence: [sources[0]!] }],
  threads: [{ id: 't1', title: '案件', kind: 'clue', people: ['p1', 'p2'], summary: '仍有疑点', certainty: 'clue', evidence: [sources[0]!] }] }
}

describe('story graph batch checkpoints', () => {
  it('covers every excerpt in order with bounded batches', () => {
    const draft = createStoryGraphDraft(sources)
    expect(draft.batches.map(batch => batch.sourceIds.length)).toEqual([5, 5, 5, 2])
    expect(draft.batches.flatMap(batch => batch.sourceIds)).toEqual(sources.map(source => source.id))
    expect(() => validateStoryGraphDraft(draft, sources)).not.toThrow()
    expect(() => validateStoryGraphDraft(draft, sources.slice(1))).toThrow('不符')
  })
  it('preserves prior completed batches when splitting and bounds recursive splitting', () => {
    const draft = createStoryGraphDraft(sources)
    draft.batches[0]!.graph = graph()
    const split = splitStoryGraphBatch(draft, 1)!
    expect(split.batches[0]).toEqual(draft.batches[0])
    expect(split.batches.slice(1, 3).map(batch => batch.sourceIds.length)).toEqual([3, 2])
    expect(() => validateStoryGraphDraft(split, sources)).not.toThrow()
    expect(splitStoryGraphBatch(draft, 0)).toBeNull()
    expect(splitStoryGraphBatch({ version: 1, batches: [{ sourceIds: ['s1'], depth: 0 }] }, 0)).toBeNull()
    expect(splitStoryGraphBatch({ version: 1, batches: [{ sourceIds: ['s1', 's2'], depth: 4 }] }, 0)).toBeNull()
  })
  it('merges exact-name people, remaps local IDs and deduplicates repeated relationships and threads', () => {
    const merged = mergeStoryGraphBatches([graph(), graph(), graph('林舟', '寻找线索')])
    expect(merged.people).toHaveLength(2)
    expect(merged.people[0]?.summary).toBe('调查；寻找线索')
    expect(merged.relationships).toHaveLength(1)
    expect(merged.threads).toHaveLength(1)
    const changed = mergeStoryGraphBatches([graph(), graph('另一人')])
    expect(changed.people).toHaveLength(3)
    expect(changed.relationships[1]).toMatchObject({ from: 'p3', to: 'p2' })
    expect(changed.threads[1]?.people).toEqual(['p3', 'p2'])
  })
  it('keeps differing claims instead of silently replacing them', () => {
    const second = graph()
    second.relationships[0]!.summary = '开始怀疑对方'
    expect(mergeStoryGraphBatches([graph(), second]).relationships).toHaveLength(2)
  })
  it('rejects aggregate overflow rather than silently dropping people or claims', () => {
    const oversized = Array.from({ length: 61 }, (_, index) => ({ ...graph(), people: [{ ...graph().people[0]!, name: `角色${index}` }], relationships: [], threads: [] }))
    expect(() => mergeStoryGraphBatches(oversized)).toThrow('超过容量')
    expect(() => mergeStoryGraphBatches([graph('林舟', '甲'.repeat(700)), graph('林舟', '乙'.repeat(700))])).toThrow('摘要过长')
  })
})
