import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestDb, type TestDb } from '../../test/db'
import { studioBlank, type StudioCard } from '@shared/ai-writing-studio'
import { retrieveSceneReferences } from './writing-scene-references'
import { retrieveWritingHistory, writingMaterialRevision } from './writing-history'
import { reviewWritingDraft, reviewSourcesCurrent, parseReview, getWritingReview, reviewRewriteSelection } from './writing-review'
import { buildRewriteTaskParams, parseRewriteTaskParams, runRewriteTask } from './rewrite'
import { createAiTask } from './tasks'
import { AiError, chat } from './client'
import { recordUsage } from './usage'
import { generationContentRevision, type GenerationRow } from './generations'
import { validateWritingBrief, type ContinuationSnapshotV1 } from './writing'
import { readAnalysisReference } from './analysis-reference'
import { captureAnalysisSources } from './novel-analysis-source'
import { editAnalysis } from './novel-analysis-store'

vi.mock('./client', async (original) => ({
  ...(await original<typeof import('./client')>()),
  chat: vi.fn(),
  isTextAiConfigured: () => true,
  textProvider: () => ({ baseUrl: 'https://test.example/v1' }),
}))
vi.mock('./usage', () => ({ recordUsage: vi.fn() }))
let t: TestDb
const brief = {
  version: 1 as const,
  viewpoint: '',
  pace: '',
  objective: '查清钥匙去向',
  requiredFacts: '',
  forbiddenEvents: '',
  characters: ['林舟'],
  chapterGoals: [],
}
const snapshot: ContinuationSnapshotV1 = {
  version: 1,
  contextPolicyVersion: 1,
  anchor: { chapterId: 'c5', title: '第五章', sortOrder: 5 },
  context: '',
  profiles: { plot: '', relationship: '', style: '' },
  profileSources: {},
  profileRevisions: {},
  profileBaseRevisions: {},
  excludedProfiles: [],
}
const findings = [
  {
    category: 'consistency',
    severity: 'warning',
    description: '钥匙归属可能不一致',
    draftQuote: '钥匙在林舟手里',
    evidence: [{ sourceId: 'chapter:c1', quote: '钥匙交给沈月' }],
  },
]
const response = { text: JSON.stringify({ findings }), model: 'test', promptTokens: 10, completionTokens: 15, cost: 0.1, finishReason: 'stop' }
async function draft() {
  return (await t.db.query<GenerationRow>("SELECT * FROM ai_generations WHERE id = 'd1'")).rows[0]!
}
beforeAll(async () => {
  t = await createTestDb()
  await t.applyMigrations()
  // Full migrations may swap on small hosts; functional test deadlines stay unchanged.
}, 120_000)
afterAll(async () => {
  await t.close()
})
beforeEach(async () => {
  await t.db.query('DELETE FROM ai_generations')
  await t.db.query('DELETE FROM novels')
  await t.db.query("INSERT INTO novels (id, title, created_at, updated_at) VALUES ('book', '本书', 1, 1), ('other', '别书', 1, 1)")
  for (const [id, book, content, order] of [
    ['c1', 'book', '林舟把钥匙交给沈月，约定三日后重逢。', 1],
    ['c5', 'book', '第五章的最近进展。', 5],
    ['c6', 'book', '林舟的未来秘密。', 6],
    ['other', 'other', '林舟在别书的秘密。', 1],
  ] as const)
    await t.db.query('INSERT INTO chapters (id, novel_id, title, content, sort_order, created_at) VALUES ($1,$2,$1,$3,$4,1)', [id, book, content, order])
  await t.db.query(
    "INSERT INTO ai_generations (id,novel_id,kind,result,status,created_at) VALUES ('d1','book','continue','钥匙在林舟手里，他并不知道来人身份。','draft',1)",
  )
  vi.mocked(chat).mockReset().mockResolvedValue(response)
  vi.mocked(recordUsage).mockReset().mockResolvedValue(undefined)
})

describe('writing history and quality workflow', () => {
  it('retrieves older matching evidence without future chapters, other books or drafts', async () => {
    const passages = await retrieveWritingHistory(t.db, 'book', snapshot.anchor, brief)
    expect(passages.map((p) => p.chapterId)).toEqual(['c1'])
    expect(passages[0]?.text).toContain('三日后重逢')
    expect(passages[0]?.matchedTerms).toContain('林舟')
    expect(await retrieveWritingHistory(t.db, 'book', snapshot.anchor)).toEqual([])
    const before = writingMaterialRevision({ ...snapshot, historicalPassages: passages }, brief)
    await t.db.query("UPDATE chapters SET content = '林舟改变了承诺' WHERE id = 'c1'")
    expect(writingMaterialRevision({ ...snapshot, historicalPassages: await retrieveWritingHistory(t.db, 'book', snapshot.anchor, brief) }, brief)).not.toBe(
      before,
    )
  })
  it('validates character names without changing legacy briefs', () => {
    expect(validateWritingBrief(brief).brief?.characters).toEqual(['林舟'])
    expect(validateWritingBrief({ ...brief, characters: [1] }).error).toBeTruthy()
    expect(validateWritingBrief({ ...brief, characters: Array(21).fill('林舟') }).error).toBeTruthy()
  })
  it('returns evidence-backed findings and reuses the same version without extra billing', async () => {
    const row = await draft()
    const snap = { ...snapshot, historicalPassages: await retrieveWritingHistory(t.db, 'book', snapshot.anchor, brief) }
    const opts = { userId: 'test', expectedRevision: generationContentRevision(row.result) }
    const result = await reviewWritingDraft(t.db, row, snap, opts)
    expect(result.findings).toEqual(findings)
    expect(await reviewWritingDraft(t.db, row, snap, opts)).toEqual(result)
    expect(chat).toHaveBeenCalledTimes(1)
    expect(recordUsage).toHaveBeenCalledTimes(1)
    expect((await draft()).result).toBe(row.result)
    await t.db.query("UPDATE chapters SET content = '来源已修改' WHERE id = 'c1'")
    expect(await reviewSourcesCurrent(t.db, 'book', result.sources, result.anchorId)).toBe(false)
  })
  it('marks a draft review stale after the referenced analysis report is revised', async () => {
    const request = { kind: 'plot' as const, startChapterId: 'c1', endChapterId: 'c1', question: '' }
    const sources = await captureAnalysisSources(t.db, 'book', request)
    await t.db.query(`INSERT INTO novel_analysis_reports(id,novel_id,user_id,request_id,request_json,source_json,content,task_id,created_at,updated_at)
      VALUES('report-1','book','test','review-reference',$1::jsonb,$2::jsonb,'林舟把钥匙交给沈月。','deleted-task',1,1)`,
    [JSON.stringify(request), JSON.stringify(sources)])
    const report = await readAnalysisReference(t.db, 'book', 'c5', 'report-1')
    const row = await draft()
    const result = await reviewWritingDraft(t.db, row, { ...snapshot, version: 2, contextPolicyVersion: 2, analysisReferences: [report] },
      { userId: 'test', expectedRevision: generationContentRevision(row.result) })
    expect(result.sources).toContainEqual(expect.objectContaining({ reportId: report.id, reportRevision: report.revision }))
    expect((await getWritingReview(t.db, row)).report?.stale).toBe(false)
    await editAnalysis(t.db, 'book', report.id, '修订后的情节分析。', report.revision)
    expect((await getWritingReview(t.db, row)).report?.stale).toBe(true)
    expect(chat).toHaveBeenCalledTimes(1)
  })
  it('converts a current finding into only its paragraph and rejects stale or ambiguous references', async () => {
    const result = '上一段的正文。\n🗝️钥匙在林舟手里，他并不知道来人身份。\n下一段的正文。'
    await t.db.query("UPDATE ai_generations SET result=$1 WHERE id='d1'", [result])
    const row = await draft()
    const snap = { ...snapshot, historicalPassages: await retrieveWritingHistory(t.db, 'book', snapshot.anchor, brief) }
    const report = await reviewWritingDraft(t.db, row, snap, { userId: 'test', expectedRevision: generationContentRevision(result) })
    const selection = { inputHash: report.inputHash, index: 0 }
    const segment = await reviewRewriteSelection(t.db, row, selection)
    expect(segment.selectedText).toBe('🗝️钥匙在林舟手里，他并不知道来人身份。')
    expect(result.slice(segment.startUTF16, segment.endUTF16)).toBe(segment.selectedText)
    expect(segment.instruction).toContain(findings[0]!.description)
    await expect(reviewRewriteSelection(t.db, { ...row, result: result + '已修改。' }, selection)).rejects.toMatchObject({ status: 409 })
    const ambiguous = result + '\n钥匙在林舟手里。'
    const ambiguousRow = { ...row, result: ambiguous }
    await t.db.query("UPDATE ai_generations SET result=$1 WHERE id='d1'", [ambiguous])
    const duplicate = await reviewWritingDraft(t.db, ambiguousRow, snap, { userId: 'test', expectedRevision: generationContentRevision(ambiguous) })
    await expect(reviewRewriteSelection(t.db, ambiguousRow, { inputHash: duplicate.inputHash, index: 0 })).rejects.toThrow('无法唯一定位')
  })
  it('retains the fourth chapter citation through the rewrite task round trip', async () => {
    const row = await draft()
    const quotes = ['林舟', '钥匙', '交给沈月'].map(quote => ({ sourceId: 'chapter:c1', quote }))
    const evidence = [...quotes, { sourceId: 'chapter:c5', quote: '最近进展' }]
    vi.mocked(chat).mockResolvedValueOnce({ ...response, text: JSON.stringify({ findings: [
      { ...findings[0], continuity: 'conflict', evidence },
    ] }) })
    const report = await reviewWritingDraft(t.db, row, snapshot, { userId: 'test', expectedRevision: generationContentRevision(row.result) })
    const selection = await reviewRewriteSelection(t.db, row, { inputHash: report.inputHash, index: 0 })
    const params = { ...buildRewriteTaskParams(row.id, row.result, { ...selection, baseRevision: generationContentRevision(row.result) }), reviewEvidence: selection.reviewEvidence }
    const saved = parseRewriteTaskParams(JSON.parse(JSON.stringify(params)))
    expect(saved?.reviewEvidence?.[3]).toMatchObject({ chapterId: 'c5', quote: '最近进展' })
  })
  it('distinguishes chapter contradictions from unproven suspicions and rewrites the quote alone', async () => {
    const before = '🗝️雨还在下。'
    const after = '林舟转身走了。'
    const result = before + '钥匙在林舟手里。' + after
    await t.db.query("UPDATE ai_generations SET result=$1 WHERE id='d1'", [result])
    const row = await draft()
    const snap = { ...snapshot, historicalPassages: await retrieveWritingHistory(t.db, 'book', snapshot.anchor, brief) }
    vi.mocked(chat).mockResolvedValueOnce({ ...response, text: JSON.stringify({ findings: [
      { ...findings[0], continuity: 'conflict' }, { ...findings[0], continuity: 'check', description: '需要核对是否重新取得钥匙' },
    ] }) })
    const report = await reviewWritingDraft(t.db, row, snap, { userId: 'test', expectedRevision: generationContentRevision(result) })
    expect(report.findings.map(item => item.continuity)).toEqual(['conflict', 'check'])
    const selection = await reviewRewriteSelection(t.db, row, { inputHash: report.inputHash, index: 0 })
    expect(selection).toMatchObject({ selectedText: '钥匙在林舟手里', startUTF16: before.length, reviewEvidence: [{ quote: '钥匙交给沈月' }] })
    expect(result.slice(0, selection.startUTF16) + '钥匙在沈月手里' + result.slice(selection.endUTF16)).toBe(before + '钥匙在沈月手里。' + after)
    await expect(reviewRewriteSelection(t.db, row, { inputHash: report.inputHash, index: 1 })).rejects.toMatchObject({ status: 422 })
    const analysisFinding = { ...findings[0], continuity: 'conflict', evidence: [{ sourceId: 'report', quote: '钥匙交给沈月' }] }
    expect(parseReview(JSON.stringify({ findings: [analysisFinding] }), result, [{ id: 'report', title: '分析', text: '钥匙交给沈月', fingerprint: '' }]).findings)
      .toMatchObject([{ continuity: 'check', severity: 'info' }])
  })
  it('checks cross-chapter reactions against the frozen chapter range and targets only the new draft', async () => {
    const first = '她张了张嘴，最终什么也没说。', second = '话到了嘴边，又被她咽了回去。'
    const result = '她嘴唇动了动，到底没说出别的。'
    await t.db.query("UPDATE chapters SET content=$1 WHERE id='c1'", [first])
    await t.db.query("UPDATE chapters SET content=$1 WHERE id='c5'", [second])
    await t.db.query("UPDATE ai_generations SET result=$1 WHERE id='d1'", [result])
    const row = await draft()
    const evidence = [{ sourceId: 'chapter:c5', quote: second }, { sourceId: 'chapter:c1', quote: first }]
    const entry = { category: 'repetition', draftQuote: result, description: '前两章反复用沉默收场', direction: '用人物选择回应', evidence }
    vi.mocked(chat).mockResolvedValueOnce({ ...response, text: JSON.stringify({ findings: [entry] }) })
    const opts = { userId: 'test', expectedRevision: generationContentRevision(result), literary: true }
    const review = await reviewWritingDraft(t.db, row, snapshot, opts)
    const input = JSON.parse(String(vi.mocked(chat).mock.calls[0]?.[0].messages[1]?.content))
    expect(vi.mocked(chat).mock.calls[0]?.[0].messages[0]?.content).toContain('保留有意的克制、直说和有新意的内心独白')
    expect(input.repetitionHints).toEqual([{ pattern: '欲言又止', draftQuote: result, evidence }])
    expect(input.sources.map((s: { id: string }) => s.id)).toEqual(['chapter:c5', 'chapter:c1'])
    expect(review.findings).toMatchObject([entry])
    expect(await reviewWritingDraft(t.db, row, snapshot, opts)).toEqual(review)
    expect(chat).toHaveBeenCalledTimes(1)
    const selection = await reviewRewriteSelection(t.db, row, { inputHash: review.inputHash, index: 0 })
    expect(selection.selectedText).toBe(result)
    expect(selection.reviewEvidence?.map(e => e.quote)).toEqual([second, first])
    expect((await draft()).result).toBe(result)
    await t.db.query("UPDATE chapters SET content='已修订' WHERE id='c1'")
    await expect(reviewRewriteSelection(t.db, row, { inputHash: review.inputHash, index: 0 })).rejects.toMatchObject({ status: 409 })
  })
  it('requires two distinct verified narration sources only for cross-chapter repetition', () => {
    const draft = '他又摇了摇头。'
    const source = { id: 'a', chapterId: 'c1', title: '第一章', text: '他摇头。', fingerprint: '' }
    const sources = [source, { ...source, id: 'b' }, { ...source, id: 'dialogue', chapterId: 'c2', text: '“他摇头。”' },
      { ...source, id: 'report', chapterId: undefined }]
    const entry = { category: 'repetition', draftQuote: draft, direction: '调整动作', description: '前文已用过这种反应' }
    const invalid = [[], ['a'], ['a', 'b'], ['a', 'dialogue'], ['a', 'report']].map(ids => ({
      ...entry, evidence: ids.map(sourceId => ({ sourceId, quote: source.text })),
    }))
    const local = { ...entry, description: '本段连续摇头', evidence: [] }
    expect(parseReview(JSON.stringify({ findings: [...invalid, local] }), draft, sources, false, true))
      .toMatchObject({ findings: [local], rejectedFindings: invalid.length })
  })
  it('invalidates old literary indexes when a partial review is replaced', async () => {
    const row = await draft()
    const opts = { userId: 'test', expectedRevision: generationContentRevision(row.result), literary: true }
    const entry = { category: 'voice', draftQuote: '钥匙在林舟手里', description: '叙述略显生硬', direction: '写出动作', evidence: [] }
    vi.mocked(chat).mockResolvedValueOnce({ ...response, text: JSON.stringify({ findings: [entry, entry] }) })
    const old = await reviewWritingDraft(t.db, row, undefined, opts)
    expect(old.completeness).toBe('partial')
    vi.mocked(chat).mockResolvedValueOnce({ ...response, text: JSON.stringify({ findings: [{ ...entry, direction: '简化用词' }] }) })
    const current = await reviewWritingDraft(t.db, row, undefined, opts)
    expect(current.completeness).toBe('complete')
    await expect(reviewRewriteSelection(t.db, row, { inputHash: old.inputHash, index: 0 })).rejects.toMatchObject({ status: 409 })
    expect((await reviewRewriteSelection(t.db, row, { inputHash: current.inputHash, index: 0 })).selectedText).toBe(entry.draftQuote)
  })
  it('does not offer a one-click rewrite when the advice targets a different passage', () => {
    const draft = '她将窗子推开。过了片刻，她再次推开窗子。'
    const entry = { category: 'repetition', description: '动作重复', draftQuote: '她将窗子推开。', evidence: [] }
    const findings = ['删去“再次推开窗子”几个字', '保留第一次，第二次改为向窗外看。'].map(direction => ({ ...entry, direction }))
    expect(parseReview(JSON.stringify({ findings }), draft, [], false, true))
      .toMatchObject({ findings: [], rejectedFindings: 2, completeness: 'partial' })
  })
  it('rejects ambiguous, overlapping and unsupported literary suggestions', () => {
    const draft = '他等。她低头。她低头。'
    const good = { category: 'pacing', description: '过渡仓促', direction: '略作停顿', evidence: [], draftQuote: '他等。' }
    const findings = [{ ...good, evidence: undefined }, { ...good, draftQuote: '她低头。' }, { ...good, draftQuote: '他等。她低头。' },
      { ...good, draftQuote: '她低头。她低头。', evidence: [{ sourceId: 'missing', quote: '原句' }] },
      { ...good, draftQuote: '没有写过。' }, { ...good, category: 'consistency' }]
    expect(parseReview(JSON.stringify({ findings }), draft, [], false, true))
      .toMatchObject({ findings: [good], rejectedFindings: 5, completeness: 'partial' })
  })
  it('uses the direct correction once and keeps linked draft changes available for discussion only', async () => {
    const handoff = '林舟递出了钥匙。'
    const opening = '林舟掏出钥匙开门。'
    const departure = '沈月已离开院子。'
    const appearance = '她又坐在门边。'
    const result = [handoff, opening, departure, appearance].join('\n')
    await t.db.query("UPDATE ai_generations SET result=$1 WHERE id='d1'", [result])
    const row = await draft()
    const direct = { category: 'consistency', severity: 'warning', description: '要交代林舟取回钥匙。', draftQuote: opening, evidence: [],
      draftContinuity: { relatedQuotes: [handoff], choices: [{ direction: '补一句同伴归还钥匙', targetQuote: opening }] } }
    const discussion = { ...direct, draftQuote: appearance, draftContinuity: { relatedQuotes: [departure, handoff], choices: [] } }
    vi.mocked(chat).mockResolvedValueOnce({ ...response, text: JSON.stringify({ findings: [direct, discussion] }) })
    const report = await reviewWritingDraft(t.db, row, undefined, { userId: 'test', expectedRevision: generationContentRevision(result),
      authorRequest: { context: { sessionId: 'plan', brief: '', authorMessages: [], sources: [] }, instruction: '', outline: '' } })
    expect(vi.mocked(chat).mock.calls.at(-1)?.[0].messages[0]?.content).toContain('回末诗、旁白')
    const input = JSON.parse(String(vi.mocked(chat).mock.calls.at(-1)?.[0].messages[1]?.content))
    expect(input.sceneHints).toEqual(expect.arrayContaining([
      { kind: '物件', before: handoff, after: opening },
      { kind: '位置', before: departure, after: appearance },
    ]))
    expect(report.findings.map(f => f.continuity)).toEqual(['draft', 'check'])
    expect(report.findings[1]?.draftContinuity?.relatedQuotes).toEqual([handoff, departure])
    const selection = await reviewRewriteSelection(t.db, row, { inputHash: report.inputHash, index: 0 })
    expect(selection).toMatchObject({ selectedText: opening, reviewDraft: { quotes: [opening, handoff], direction: '补一句同伴归还钥匙' } })
    await expect(reviewRewriteSelection(t.db, row, { inputHash: report.inputHash, index: 1, choiceIndex: 0 })).rejects.toMatchObject({ status: 422 })
    expect(parseReview(JSON.stringify({ findings: [direct] }), result + handoff, [], true)).toMatchObject({ rejectedFindings: 1, findings: [] })
  })
  it('keeps paired quotes but blocks rewriting the explicitly required last handoff', async () => {
    const before = '乔宁站在那儿，白饭盒抱在手里。'
    const ending = '乔宁接过白饭盒。'
    const result = before + '\n' + ending
    await t.db.query("UPDATE ai_generations SET result=$1 WHERE id='d1'", [result])
    const row = await draft()
    const finding = { category: 'consistency', severity: 'warning', description: '删掉末句', draftQuote: ending, evidence: [],
      draftContinuity: { relatedQuotes: [before], choices: [{ direction: '删掉末句', targetQuote: ending }] } }
    vi.mocked(chat).mockResolvedValueOnce({ ...response, text: JSON.stringify({ findings: [finding] }) })
    const report = await reviewWritingDraft(t.db, row, undefined, { userId: 'test', expectedRevision: generationContentRevision(result),
      authorRequest: { context: { sessionId: 'plan', brief: '', authorMessages: [], sources: [],
        chapterPlan: { title: '饭盒', version: 1, revision: 1, updatedAt: 1, goal: '送别', characters: '乔宁', beats: '递饭盒',
          ending: '停在乔宁接过白饭盒的一刻。', constraints: '', targetWords: 800 } }, instruction: '', outline: '' } })
    expect(report.findings[0]).toMatchObject({ continuity: 'check', draftQuote: ending,
      draftContinuity: { relatedQuotes: [before], choices: [] } })
    expect(report.findings[0]?.description).not.toContain('删掉末句')
    await expect(reviewRewriteSelection(t.db, row, { inputHash: report.inputHash, index: 0 })).rejects.toMatchObject({ status: 422 })
    expect((await draft()).result).toBe(result)
  })
  it.each([true, false])('previews only the prior action and rejects a copied ending (copied=%s)', async copied => {
    const before = '乔宁手里捧着白饭盒。'
    const ending = '乔宁接过白饭盒。'
    const result = before + '\n' + ending
    await t.db.query("UPDATE ai_generations SET result=$1 WHERE id='d1'", [result])
    const row = await draft()
    const finding = { category: 'consistency', severity: 'warning', description: '提前拿到了饭盒', draftQuote: ending, evidence: [],
      draftContinuity: { relatedQuotes: [before], choices: [{ direction: '改为等姐姐递来', targetQuote: before }] } }
    vi.mocked(chat).mockResolvedValueOnce({ ...response, text: JSON.stringify({ findings: [finding] }) })
    const report = await reviewWritingDraft(t.db, row, undefined, { userId: 'test', expectedRevision: generationContentRevision(result),
      authorRequest: { context: { sessionId: 'plan', brief: '', authorMessages: [], sources: [],
        chapterPlan: { title: '饭盒', version: 1, revision: 1, updatedAt: 1, goal: '送别', characters: '乔宁', beats: '递饭盒',
          ending: '停在乔宁接过白饭盒的一刻。', constraints: '', targetWords: 800 } }, instruction: '', outline: '' } })
    const selection = await reviewRewriteSelection(t.db, row, { inputHash: report.inputHash, index: 0 })
    const params = buildRewriteTaskParams(row.id, result, { ...selection, baseRevision: generationContentRevision(result) })
    const task = await createAiTask(t.db, { userId: 'test', novelId: 'book', kind: 'rewrite_selection' })
    const text = '乔宁把手伸到一半，又停住了。'
    vi.mocked(chat).mockResolvedValueOnce({ ...response, text: copied ? text + ending : text })
    if (!copied) vi.mocked(chat).mockResolvedValueOnce({ ...response, text: JSON.stringify({ status: 'pass', quote: text, reason: '等待接收' }) })
    const preview = runRewriteTask(t.db, { taskId: task.id, userId: 'test', params })
    if (copied) await expect(preview).rejects.toThrow('提前重复')
    else await expect(preview).resolves.toMatchObject({ selectedText: before, suggestion: text, startUTF16: 0, endUTF16: before.length })
    expect(vi.mocked(chat).mock.calls[1]?.[0].messages[0]?.content).toContain('末句动作只在选段后发生一次')
    expect(chat).toHaveBeenCalledTimes(copied ? 2 : 3)
    if (!copied) {
      const check = vi.mocked(chat).mock.calls[2]![0]
      expect(check).toMatchObject({ maxAttempts: 1, maxTokens: 512, stream: false })
      expect(JSON.parse(String(check.messages[1]?.content))).toMatchObject({ replacement: text, original: before, after: '\n' + ending })
      expect(recordUsage).toHaveBeenLastCalledWith(t.db, expect.objectContaining({ generationType: 'writing_review', taskId: task.id }))
    }
    expect((await draft()).result).toBe(result)
  })
  it('omits unverifiable findings, marks even an empty result partial, and accounts for invalid replies', async () => {
    const row = await draft()
    vi.mocked(chat).mockResolvedValueOnce({
      ...response,
      text: JSON.stringify({ findings: [{ ...findings[0], evidence: [{ sourceId: 'chapter:other', quote: '别书的秘密' }] }] }),
    })
    const report = await reviewWritingDraft(t.db, row, snapshot, { userId: 'test', expectedRevision: generationContentRevision(row.result) })
    expect(report).toMatchObject({ findings: [], completeness: 'partial', rejectedFindings: 1 })
    expect(recordUsage).toHaveBeenCalledTimes(1)
    expect(parseReview(JSON.stringify({ findings: [{ ...findings[0], draftQuote: '草稿没有这句话' }] }), row.result, []))
      .toMatchObject({ findings: [], completeness: 'partial', rejectedFindings: 1 })
  })
  it('preserves valid findings beside spliced quotes and retries partial reports without reusing them as complete', async () => {
    const row = await draft()
    const opts = { userId: 'test', expectedRevision: generationContentRevision(row.result) }
    vi.mocked(chat).mockResolvedValueOnce({ ...response, text: JSON.stringify({ findings: [
      findings[0], { ...findings[0], draftQuote: '钥匙在林舟手里……来人身份' },
      { ...findings[0], evidence: [{ sourceId: 'chapter:c1', quote: '钥匙……沈月' }] },
    ] }) })
    const partial = await reviewWritingDraft(t.db, row, snapshot, opts)
    expect(partial).toMatchObject({ findings, completeness: 'partial', rejectedFindings: 2 })
    expect((await getWritingReview(t.db, row)).report).toMatchObject({ findings, completeness: 'partial', stale: false })
    vi.mocked(chat).mockImplementationOnce(async options => {
      await options.onProgress?.({ phase: 'thinking', reasoningCharacters: 24 })
      throw new AiError('timeout', 'AI 服务响应正文读取超时', 504)
    })
    await expect(reviewWritingDraft(t.db, row, snapshot, opts)).rejects.toThrow('可以重试')
    const failed = await getWritingReview(t.db, row)
    expect(failed.report?.findings).toEqual(findings)
    expect(failed.attempt).toMatchObject({ status: 'failed', stage: 'thinking', code: 'timeout', retryable: true, reasoningCharacters: 24 })
    expect(vi.mocked(chat).mock.lastCall?.[0]).toMatchObject({ maxAttempts: 1, retryOnTimeout: false, timeoutMs: 120000 })
    const complete = await reviewWritingDraft(t.db, row, snapshot, opts)
    expect(complete).toMatchObject({ findings, completeness: 'complete', rejectedFindings: 0 })
    await reviewWritingDraft(t.db, row, snapshot, opts)
    expect(chat).toHaveBeenCalledTimes(3)
    expect((await draft()).result).toBe(row.result)
  })
  it('does not label malformed JSON as a partial or successful empty review', async () => {
    expect(() => parseReview('{"findings":[', '草稿', [])).toThrow('有效 JSON')
    expect(() => parseReview('{"result":[]}', '草稿', [])).toThrow('格式无效')
    expect(parseReview('{"findings":[]}', '草稿', [])).toEqual({ findings: [], completeness: 'complete', rejectedFindings: 0 })
  })
  it('retains an older verified report after failures on both its retry and a newer draft version', async () => {
    const row = await draft()
    const opts = { userId: 'test', expectedRevision: generationContentRevision(row.result) }
    vi.mocked(chat).mockResolvedValueOnce({ ...response, text: JSON.stringify({ findings: [...findings, { ...findings[0], draftQuote: '拼接……引句' }] }) })
    await reviewWritingDraft(t.db, row, snapshot, opts)
    vi.mocked(chat).mockRejectedValue(new AiError('timeout', 'AI 服务响应正文读取超时', 504))
    await expect(reviewWritingDraft(t.db, row, snapshot, opts)).rejects.toThrow('可以重试')
    await t.db.query("UPDATE ai_generations SET result = '新的正文' WHERE id = 'd1'")
    const updated = await draft()
    await expect(reviewWritingDraft(t.db, updated, snapshot, { ...opts, expectedRevision: generationContentRevision(updated.result) })).rejects.toThrow('可以重试')
    const restored = await getWritingReview(t.db, updated)
    expect(restored.report).toMatchObject({ findings, draftRevision: opts.expectedRevision, stale: true })
    expect(restored.attempt).toMatchObject({ status: 'failed', draftRevision: generationContentRevision(updated.result) })
  })
  it('does not accept results after edits while a paid check is running', async () => {
    const row = await draft()
    vi.mocked(chat).mockImplementationOnce(async () => {
      await t.db.query("UPDATE ai_generations SET result = '改写了' WHERE id = 'd1'")
      return response
    })
    await expect(reviewWritingDraft(t.db, row, snapshot, { userId: 'test', expectedRevision: generationContentRevision(row.result) })).rejects.toThrow(
      '检查期间已变化',
    )
    expect((await t.db.query("SELECT * FROM ai_writing_reviews WHERE status = 'completed'")).rows).toHaveLength(0)
    expect(recordUsage).toHaveBeenCalledTimes(1)
  })
  it('keeps foreshadow findings as reminders rather than publication blockers', () => {
    const source = { id: 'plot', title: '情节档案', text: '三日后重逢的约定尚未兑现', fingerprint: 'test' }
    const parsed = parseReview(
      JSON.stringify({
        findings: [
          { category: 'foreshadow', severity: 'warning', description: '留意约定', draftQuote: '', evidence: [{ sourceId: 'plot', quote: '三日后重逢的约定' }] },
        ],
      }),
      '本章没有涉及约定',
      [source],
    )
    expect(parsed.findings[0]?.severity).toBe('info')
  })

  it('coalesces concurrent checks through the lease and accounts truncated responses', async () => {
    const row = await draft()
    let finish!: (value: typeof response) => void
    vi.mocked(chat).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve
      }),
    )
    const opts = { userId: 'test', expectedRevision: generationContentRevision(row.result) }
    const pending = reviewWritingDraft(t.db, row, snapshot, opts)
    await vi.waitFor(() => expect(chat).toHaveBeenCalledTimes(1))
    await expect(reviewWritingDraft(t.db, row, snapshot, opts)).rejects.toThrow('正在检查')
    finish({ ...response, finishReason: 'length' })
    await expect(pending).rejects.toThrow('未完整返回')
    expect(recordUsage).toHaveBeenCalledTimes(1)
    expect((await t.db.query("SELECT * FROM ai_writing_reviews WHERE status = 'completed'")).rows).toHaveLength(0)
    await reviewWritingDraft(t.db, row, snapshot, opts)
    expect(chat).toHaveBeenCalledTimes(2)
  })
})

describe('scene references', () => {
  const cast = { ...brief, characters: ['林舟', '沈月'] }
  const read = (outlines: string[]) => retrieveSceneReferences(t.db, 'book', snapshot.anchor,
    { count: outlines.length, outlines }, cast)
  it('finds the relevant window later in a chapter and preserves each chapter goal and cutoff', async () => {
    const text = '林舟在门口等。' + '等。'.repeat(600) + '婚后，沈月和林舟为这事吵了起来。'
    await t.db.query("UPDATE chapters SET content=$1 WHERE id='c1'", [text])
    await t.db.query("UPDATE chapters SET content='婚后，沈月和林舟为这事吵了起来。林舟说：“不能走。”' WHERE id IN ('c6','other')")
    await t.db.query("UPDATE chapters SET content='林舟向沈月道歉。' WHERE id='c5'")
    const result = await read(['婚后争执', '和解'])
    expect(result?.map(group => group.map(p => p.chapterId))).toEqual([['c1'], ['c5']])
    const sample = result![0]![0]!
    expect(sample.start).toBeGreaterThan(0)
    expect(sample.text).toBe(text.slice(sample.start, sample.end))
    expect(sample.text.length).toBeLessThanOrEqual(420)
    expect(sample.matches).toEqual(['林舟', '沈月', '吵了', '婚后'])
    expect(await read(['不要争吵，改为审讯'])).toBeUndefined()
  })
  it('prefers the named pair in plain instructions over a newer unrelated reunion', async () => {
    await t.db.query("UPDATE chapters SET content='林舟和别人重逢。' WHERE id='c5'")
    const references = await retrieveSceneReferences(t.db, 'book', snapshot.anchor,
      { count: 1, outlines: [] }, undefined, '写林舟与沈月重逢')
    expect(references?.[0]?.map(s => s.chapterId)).toEqual(['c1'])
    expect(references?.[0]?.[0]?.matches).toEqual(['林舟', '沈月', '重逢'])
  })
  it('uses current relationship, never a planned milestone or stale card', async () => {
    await t.db.query("UPDATE chapters SET content='林舟与沈月婚后争吵。' WHERE id='c1'")
    await t.db.query("UPDATE chapters SET content='林舟与沈月初见便争吵。' WHERE id='c5'")
    const card: StudioCard = { ...studioBlank('relationship'), id: 'r', title: '关系', status: 'active', revision: 1,
      locked: false, origin: 'author', createdAt: 1, updatedAt: 1,
      values: { people: '林舟、沈月', current: '已是夫妻', target: '离婚', milestones: '分手' } }
    const select = (stale: boolean) => retrieveSceneReferences(t.db, 'book', snapshot.anchor, {
      count: 1, outlines: ['一次争执'], agent: { sessionId: 's', sources: [], authorMessages: [], brief: '',
        writingStudio: { cards: [{ ...card, stale }], omitted: [] } },
    }, cast)
    expect((await select(false))?.[0]?.map(s => s.chapterId)).toEqual(['c1'])
    expect((await select(true))?.[0]?.map(s => s.chapterId)).toEqual(['c5', 'c1'])
  })
})

describe('original style in literary review and selection polish', () => {
  const line = '林舟把钥匙交给沈月，约定三日后重逢。'
  async function prepare(mode = 'off', rating = 'general') {
    await t.db.query("UPDATE novels SET content_rating=$1 WHERE id='book'", [rating])
    await t.db.query("UPDATE chapters SET content=$1 WHERE id='c1'", [line + '天色渐晚。'.repeat(1400)])
    const sceneReferences = await retrieveSceneReferences(t.db, 'book', snapshot.anchor, { count: 1, outlines: ['重逢'] }, brief)
    const frozen = { ...snapshot, version: 2 as const, contextPolicyVersion: 2 as const, sceneReferences }
    await t.db.query("UPDATE ai_generations SET params_json=$1 WHERE id='d1'", [JSON.stringify({
      promptPipelineVersion: 2, contentPreferences: { adultContentMode: mode }, continuationSnapshot: frozen,
    })])
    const row = await draft()
    const opts = { userId: 'test', expectedRevision: generationContentRevision(row.result), literary: true, taskInstruction: '保留原文的长段议论' }
    return { row, frozen, opts }
  }
  const finding = { category: 'voice', description: '与原作叙述语气不合', direction: '保留叙述者的判断',
    basis: 'original', evidence: [{ sourceId: 'scene:c1', quote: line }] }
  it('recovers a verified scene outside the recent tails and passes the quote to the rewrite', async () => {
    const { row, frozen, opts } = await prepare()
    vi.mocked(chat).mockResolvedValueOnce({ ...response, text: JSON.stringify({ findings: [{ ...finding, draftQuote: row.result }] }) })
    const review = await reviewWritingDraft(t.db, row, frozen, opts)
    const request = vi.mocked(chat).mock.calls[0]![0]
    expect(request.messages[0]?.content).toContain('保留原有句式')
    expect(request.messages[0]?.content).toContain('人物对白不能单独证明叙述者的态度')
    const data = JSON.parse(String(request.messages[1]?.content))
    expect(data.sceneMatches).toEqual([{ sourceId: 'scene:c1', start: 0, end: 420 }])
    expect(data.sources).toContainEqual(expect.objectContaining({ text: opts.taskInstruction }))
    const selection = await reviewRewriteSelection(t.db, row, { inputHash: review.inputHash, index: 0 })
    expect(selection.reviewEvidence?.[0]?.quote).toBe(line)
    const params = buildRewriteTaskParams(row.id, row.result, { ...selection, baseRevision: opts.expectedRevision })
    const task = await createAiTask(t.db, { userId: 'test', novelId: 'book', kind: 'rewrite_selection' })
    vi.mocked(chat).mockResolvedValueOnce({ ...response, text: '钥匙归林舟管，他还不知门外是谁。' })
    await runRewriteTask(t.db, { taskId: task.id, userId: 'test', params })
    const edit = vi.mocked(chat).mock.calls[1]![0]
    expect(edit.messages[0]?.content).toContain('不强加动作')
    expect(edit.messages[1]?.content).toContain(line)
    expect(edit.messages[1]?.content).not.toContain('STYLE_EXAMPLES')
    expect((await draft()).result).toBe(row.result)
    expect(chat).toHaveBeenCalledTimes(2)
    await t.db.query("UPDATE chapters SET content='原文已改。' WHERE id='c1'")
    await expect(reviewRewriteSelection(t.db, row, { inputHash: review.inputHash, index: 0 })).rejects.toMatchObject({ status: 409 })
  })
  it('does not review against a later chapter or import future samples into a fresh work', async () => {
    const { row, frozen, opts } = await prepare()
    await expect(reviewWritingDraft(t.db, row, { ...frozen, anchor: { chapterId: 'c6', title: '未来', sortOrder: 6 } }, opts))
      .rejects.toMatchObject({ status: 409 })
    expect(chat).not.toHaveBeenCalled()
    await t.db.query("UPDATE ai_generations SET params_json=$1 WHERE id='d1'", [JSON.stringify({
      promptPipelineVersion: 2, contentPreferences: { adultContentMode: 'off' },
    })])
    vi.mocked(chat).mockResolvedValueOnce({ ...response, text: '{"findings":[]}' })
    const report = await reviewWritingDraft(t.db, await draft(), frozen, opts)
    expect(report.sources.map(source => source.id)).toEqual(['task-instruction'])
  })
  it('keeps the original report of a completed event beside an unaccepted rewrite and the frozen plan', async () => {
    const { frozen, opts } = await prepare()
    const original = '“昨儿我就跟你娘说你回来了。”'
    const previousSuggestion = '“我说瞧见个背影，走路还瘸。”'
    const plan = { goal: '报信', characters: '母亲、邻居', beats: '邻居已明确告诉母亲', constraints: '不添旧伤', ending: '问晚饭' }
    await t.db.query("UPDATE ai_generations SET result=$1,params_json=$2 WHERE id='d1'", [original, JSON.stringify({
      promptPipelineVersion: 2, contentPreferences: { adultContentMode: 'off' }, continuationSnapshot: frozen,
      agentChapterPlan: { ...plan, extra: '不要传递的字段' },
    })])
    const row = await draft()
    const baseRevision = generationContentRevision(original)
    vi.mocked(chat).mockResolvedValueOnce({ ...response, text: '{"findings":[]}' })
    await reviewWritingDraft(t.db, row, frozen, { ...opts, expectedRevision: baseRevision })
    const review = vi.mocked(chat).mock.calls[0]![0].messages
    expect(JSON.parse(String(review[1]?.content)).draftPlan).toEqual(plan)
    expect(review[0]?.content).toContain('未明说动机不算缺陷')
    const params = buildRewriteTaskParams(row.id, original, { mode: 'polish', instruction: '保留报信结果', selectedText: original,
      startUTF16: 0, endUTF16: original.length, baseRevision })
    const task = await createAiTask(t.db, { userId: 'test', novelId: 'book', kind: 'rewrite_selection' })
    vi.mocked(chat).mockResolvedValueOnce({ ...response, text: original })
    await runRewriteTask(t.db, { taskId: task.id, userId: 'test', params: { ...params, previousSuggestion,
      agentContext: { sessionId: 's', sources: [], authorMessages: [], brief: '' } } })
    const prompt = String(vi.mocked(chat).mock.calls[1]![0].messages[1]?.content)
    for (const text of [original, previousSuggestion, plan.beats, '不能把已办成的事弱化为试探', '未经采纳的新增情节不能作为原稿事实'])
      expect(prompt).toContain(text)
    expect(prompt).not.toContain('不要传递的字段')
    expect((await draft()).result).toBe(original)
    expect(chat).toHaveBeenCalledTimes(2)
  })
  it.each(['scene', 'baseline'])('omits outdated %s samples on manual polish', async kind => {
    const { row, frozen, opts } = await prepare()
    if (kind === 'baseline') {
      const example = { chapterId: 'c1', fingerprint: frozen.sceneReferences![0]![0]!.fingerprint, excerpt: line }
      await t.db.query("UPDATE ai_generations SET params_json=$1 WHERE id='d1'", [JSON.stringify({
        promptPipelineVersion: 2, contentPreferences: { adultContentMode: 'off' },
        continuationSnapshot: { ...frozen, sceneReferences: undefined, styleBaseline: { examples: [example] } },
      })])
    }
    const params = buildRewriteTaskParams(row.id, row.result, { mode: 'polish', instruction: '', selectedText: row.result,
      startUTF16: 0, endUTF16: row.result.length, baseRevision: opts.expectedRevision })
    for (const changed of [false, true]) {
      if (changed) await t.db.query("UPDATE chapters SET content='修订。' WHERE id='c1'")
      const task = await createAiTask(t.db, { userId: 'test', novelId: 'book', kind: 'rewrite_selection' })
      vi.mocked(chat).mockResolvedValueOnce({ ...response, text: '钥匙归林舟管，他还不知门外是谁。' })
      await runRewriteTask(t.db, { taskId: task.id, userId: 'test', params })
      const input = String(vi.mocked(chat).mock.calls.at(-1)![0].messages[1]?.content)
      expect(input.includes(line)).toBe(!changed)
      expect(input).toContain('只改影响阅读的部分')
      expect(input).toContain('不要把心声挪成对白')
    }
  })
  it('keeps pattern matches advisory even for deliberate question and answer sequences', async () => {
    const { frozen, opts } = await prepare()
    const result = '“回来了？”\n“嗯。”\n“吃了？”\n“吃了。”'
    await t.db.query("UPDATE ai_generations SET result=$1 WHERE id='d1'", [result])
    vi.mocked(chat).mockResolvedValueOnce({ ...response, text: '{"findings":[]}' })
    const report = await reviewWritingDraft(t.db, await draft(), frozen, { ...opts,
      expectedRevision: generationContentRevision(result), taskInstruction: '保留刻意的短问答。' })
    const messages = vi.mocked(chat).mock.calls[0]![0].messages
    expect(JSON.parse(String(messages[1]?.content)).narrativePatterns).toEqual([
      { pattern: '连续短问答', excerpts: result.split('\n') },
    ])
    expect(messages[0]?.content).toContain('不得按出现次数挑错')
    expect(report.findings).toEqual([])
    expect(report.completeness).toBe('complete')
    expect(chat).toHaveBeenCalledTimes(1)
  })
  it('drops suggestions crossing a confirmed final action but retains earlier actionable advice', async () => {
    const { frozen, opts } = await prepare()
    const before = '她站起身，走到门口，打开门。'
    const ending = '乔宁接过白饭盒。'
    const result = before + '\n' + ending
    await t.db.query("UPDATE ai_generations SET result=$1 WHERE id='d1'", [result])
    const items = ['接过白饭盒。', before].map(draftQuote => ({ basis: 'local', category: 'pacing',
      description: '重复交代动作打断对话', direction: '合并这段的连续动作', draftQuote, evidence: [] }))
    vi.mocked(chat).mockResolvedValueOnce({ ...response, text: JSON.stringify({ findings: items }) })
    const report = await reviewWritingDraft(t.db, await draft(), frozen, { ...opts, expectedRevision: generationContentRevision(result),
      authorRequest: { context: { sessionId: 'plan', brief: '', authorMessages: [], sources: [],
        chapterPlan: { title: '饭盒', version: 1, revision: 1, updatedAt: 1, goal: '送别', characters: '乔宁', beats: '递饭盒',
          ending: '停在乔宁接过白饭盒的一刻。', constraints: '', targetWords: 800 } }, instruction: '', outline: '' } })
    expect(JSON.parse(String(vi.mocked(chat).mock.calls[0]![0].messages[1]?.content)).lockedEnding).toBe('乔宁接过白饭盒')
    expect(report).toMatchObject({ completeness: 'partial', rejectedFindings: 1, findings: [{ draftQuote: before }] })
    expect((await draft()).result).toBe(result)
  })
  it('filters unsupported comparisons without losing local suggestions', () => {
    const quote = '她心里难受极了。'
    const unsupported = { ...finding, draftQuote: quote, evidence: [] }
    const report = { id: 'analysis', reportId: 'a', text: line, title: '分析', fingerprint: 'x' }
    const items = [unsupported, { ...unsupported, basis: 'local' },
      { ...unsupported, evidence: [{ sourceId: 'analysis', quote: line }] },
      { ...unsupported, basis: 'local', description: '同一句误印了两次' }]
    expect(parseReview(JSON.stringify({ findings: items }), quote, [report], false, true, true))
      .toMatchObject({ completeness: 'partial', rejectedFindings: 3, findings: [{ description: '同一句误印了两次' }] })
  })
  it.each([['explicit', 'general'], ['off', 'restricted'], ['off', 'unknown']])('preserves prior review for %s / %s', async (mode, rating) => {
    const { row, frozen, opts } = await prepare(mode, rating)
    vi.mocked(chat).mockResolvedValueOnce({ ...response, text: '{"findings":[]}' })
    await reviewWritingDraft(t.db, row, frozen, opts)
    const request = vi.mocked(chat).mock.calls[0]![0]
    expect(request.messages[0]?.content).toContain('保留有意的克制')
    expect(request.messages[1]?.content).not.toContain('sceneMatches')
    expect(JSON.stringify(request.messages)).not.toContain('narrativePatterns')
    expect(request.messages[0]?.content).not.toContain('未明说动机不算缺陷')
  })
})
