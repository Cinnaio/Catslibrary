import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestDb, type TestDb } from '../../test/db'
import { chat, textProvider, type AiChatOptions } from './client'
import { recordUsage } from './usage'
import { captureAnalysisSources } from './novel-analysis-source'
import { saveAnalysisEvidence } from './novel-analysis-review-store'
import { editAnalysis, readAnalysis } from './novel-analysis-store'
import { getAnalysisReferences } from './analysis-reference'
import { generateStoryGraph, getStoryGraph, validateStoryGraph } from './story-graph'
import type { StoryGraphDraft } from './story-graph-draft'
import { DEFAULT_AI_SETTINGS, getAiSettings } from './settings'

vi.mock('./client', async (original) => ({
  ...(await original<typeof import('./client')>()),
  chat: vi.fn(),
  isTextAiConfigured: () => true,
  textProvider: vi.fn(() => ({ baseUrl: 'https://example.test/v1', apiKey: 'test', model: 'deepseek-flash' })),
}))
vi.mock('./settings', async (original) => ({ ...(await original<typeof import('./settings')>()), getAiSettings: vi.fn() }))
vi.mock('./usage', () => ({ recordUsage: vi.fn() }))

const archive = '已确认事实：林舟与沈砚合作查案，彼此仍有隐瞒。[[S1]]'
const evidence = [{ kind: 'relationship', quote: archive, chapterIds: ['c1'] }]
const graph = {
  people: [
    { id: 'p1', name: '林舟', aliases: [], summary: '调查案件', evidence },
    { id: 'p2', name: '沈砚', aliases: [], summary: '合作查案', evidence },
  ],
  relationships: [{ id: 'r1', from: 'p1', to: 'p2', label: '合作', summary: '合作但保留秘密', directed: false, certainty: 'fact', evidence }],
  threads: [],
}
const reply = (text: string) => ({ text, model: 'test', promptTokens: 20, completionTokens: 30, cost: 0.1, finishReason: 'stop' })
function graphReply(request: AiChatOptions) {
  const payload = JSON.parse(request.messages[1]!.content)
  const sourceId = payload.evidenceSources[0].id
  return reply(JSON.stringify({
    people: graph.people.map((p) => ({ ...p, evidence: undefined, evidenceIds: [sourceId] })),
    relationships: graph.relationships.map((r) => ({ ...r, evidence: undefined, evidenceIds: [sourceId] })),
    threads: [],
  }))
}
const opts = { novelId: 'book', userId: 'admin' }
let t: TestDb
beforeAll(async () => {
  t = await createTestDb()
  await t.applyMigrations()
}, 30000)
afterAll(async () => {
  await t.close()
})
beforeEach(async () => {
  await t.db.query('DELETE FROM novels')
  await t.db.query("INSERT INTO novels (id, title, created_at, updated_at) VALUES ('book', '图谱隔离测试', 1, 1)")
  await t.db.query("INSERT INTO chapters (id, novel_id, title, content, sort_order, created_at) VALUES ('c1', 'book', '初遇', '林舟与沈砚合作调查。', 1, 1)")
  vi.mocked(chat).mockReset().mockResolvedValue(reply(archive))
  vi.mocked(recordUsage).mockReset().mockResolvedValue(undefined)
  vi.mocked(getAiSettings).mockReset().mockResolvedValue({ ...DEFAULT_AI_SETTINGS })
})
async function saveReport(id = 'report-1', end = 'c1', content = archive, kind: 'relationships' | 'plot' = 'relationships') {
  const request = { kind, startChapterId: 'c1', endChapterId: end, question: '' }
  const sources = await captureAnalysisSources(t.db, 'book', request)
  await t.db.query(`INSERT INTO novel_analysis_reports(id,novel_id,user_id,request_id,request_json,source_json,content,task_id,created_at,updated_at)
    VALUES($1,'book','admin',$1,$2::jsonb,$3::jsonb,$4,'deleted-task',1,1)`, [id, JSON.stringify(request), JSON.stringify(sources), content])
  return { id, revision: 1, content, edited_content: null, source_json: sources }
}
async function prepare() {
  await saveReport()
  vi.mocked(chat).mockImplementation(async (request) => graphReply(request))
}

describe('story graph analysis boundary and cache', () => {
  it('keeps completed reports with citation warnings readable without relaxing automatic writing references', async () => {
    const content = archive + '\n林舟说：“这句话并没有出现在章节原文中。”[[S1]]'
    for (const kind of ['relationships', 'plot'] as const) {
      const report = await saveReport(kind, 'c1', content, kind)
      await saveAnalysisEvidence(t.db, report)
    }
    expect((await getAnalysisReferences(t.db, 'book', 'c1')).reports).toEqual([])
    const response = await getStoryGraph(t.db, 'book', 'c1')
    expect(response.status).toBe('missing')
    for (const archive of response.archives) {
      expect(archive.eligibility).toBe('usable')
      expect(archive.content).toContain('核对提示：当前报告有 0 项事实疑点、1 项引用疑点')
      expect(archive.content).toContain(content)
    }
    expect(chat).not.toHaveBeenCalled()
  })
  it('passes version-bound review warnings to generation and never marks those claims as verified facts', async () => {
    const report = await saveReport('reviewed', 'c1', archive + '\n林舟说：“这句话并没有出现在章节原文中。”[[S1]]')
    await saveAnalysisEvidence(t.db, report)
    vi.mocked(chat).mockImplementationOnce(async request => {
      const payload = JSON.parse(request.messages[1]!.content)
      expect(payload.reportReviews).toEqual([expect.objectContaining({ reportId: 'reviewed', review: expect.objectContaining({ quoteIssues: 1 }) })])
      expect(payload.evidenceSources[0]).toMatchObject({ reportId: 'reviewed', reviewWarning: { quoteIssues: 1, factIssues: 0 } })
      const generated = JSON.parse(graphReply(request).text)
      generated.threads = [{ id: 't1', title: '合作调查', kind: 'state', people: ['p1'], summary: '线索仍待核对', certainty: 'fact', evidenceIds: [payload.evidenceSources[0].id] }]
      return reply(JSON.stringify(generated))
    })
    const result = await generateStoryGraph(t.db, opts)
    expect(result.graph?.relationships[0]?.certainty).toBe('inference')
    expect(result.graph?.threads[0]?.certainty).toBe('inference')
    const saved = await getStoryGraph(t.db, 'book')
    expect(saved.status).toBe('ready')
    expect(saved.graph).toEqual(result.graph)
    expect(chat).toHaveBeenCalledTimes(1)
  })
  it('still excludes future and changed sources when report review warnings are included', async () => {
    await t.db.query("INSERT INTO chapters (id, novel_id, title, content, sort_order, created_at) VALUES ('c2', 'book', '后续', '后续剧情。', 2, 1)")
    const report = await saveReport('reviewed', 'c2', archive + '\n林舟说：“这句话并没有出现在章节原文中。”[[S1]]')
    await saveAnalysisEvidence(t.db, report)
    expect((await getStoryGraph(t.db, 'book', 'c1')).status).toBe('unavailable')
    expect((await getStoryGraph(t.db, 'book', 'c2')).status).toBe('missing')
    await t.db.query("UPDATE chapters SET content = '修改后的剧情。' WHERE id = 'c2'")
    expect((await getStoryGraph(t.db, 'book', 'c2')).status).toBe('unavailable')
    expect(chat).not.toHaveBeenCalled()
  })

  it('resolves model evidence IDs to exact server excerpts before saving and reuses the saved graph', async () => {
    await prepare()
    vi.mocked(chat).mockImplementationOnce(async (request) => {
      const payload = JSON.parse(request.messages[1]!.content)
      expect(payload.evidenceSources).toBeDefined()
      const source = payload.evidenceSources.find((entry: { quote: string }) => entry.quote.includes('林舟'))
      return reply(JSON.stringify({
        people: graph.people.map((p) => ({ ...p, evidence: undefined, evidenceIds: [source.id] })),
        relationships: graph.relationships.map((r) => ({ ...r, evidence: undefined, evidenceIds: [source.id] })),
        threads: [],
      }))
    })
    const saved = await generateStoryGraph(t.db, opts)
    expect(saved.graph?.people[0]?.evidence).toEqual(evidence)
    expect(saved.graph?.relationships[0]?.evidence).toEqual(evidence)
    expect((await getStoryGraph(t.db, 'book')).status).toBe('ready')
    expect(JSON.stringify(saved.graph)).not.toContain('evidenceIds')
  })
  it('reports the exact node and reference for an unknown evidence ID after recording usage', async () => {
    await prepare()
    vi.mocked(chat).mockResolvedValueOnce(reply(JSON.stringify({
      ...graph,
      people: [{ ...graph.people[0], evidence: undefined, evidenceIds: ['invented-source'] }],
    })))
    await expect(generateStoryGraph(t.db, opts)).rejects.toMatchObject({ code: 'invalid', status: 422, message: expect.stringContaining('人物「林舟」（people[0].evidenceIds[0]）') })
    expect(recordUsage).toHaveBeenCalledTimes(1)
    expect((await getStoryGraph(t.db, 'book')).status).toBe('missing')
  })
  it('retains the previous saved graph when new evidence references fail after a report correction', async () => {
    await prepare()
    await generateStoryGraph(t.db, opts)
    const saved = (await t.db.query('SELECT graph_json FROM novel_story_graph_ranges WHERE novel_id=$1', ['book'])).rows
    await editAnalysis(t.db, 'book', 'report-1', archive + '\n新的人工校正。', 1)
    vi.mocked(chat).mockResolvedValueOnce(reply(JSON.stringify({
      ...graph, people: [{ ...graph.people[0], evidence: undefined, evidenceIds: ['stale-source'] }],
    })))
    await expect(generateStoryGraph(t.db, opts)).rejects.toMatchObject({ code: 'invalid', status: 422 })
    expect((await t.db.query('SELECT graph_json FROM novel_story_graph_ranges WHERE novel_id=$1', ['book'])).rows).toEqual(saved)
    expect((await getStoryGraph(t.db, 'book')).status).toBe('outdated')
  })
  it.each([
    ['deepseek-flash', 'disabled', 'disabled'],
    ['deepseek-v4.1-flash-tiancai', 'high', 'high'],
    ['deepseek-flash', 'inherit', 'inherit'],
    ['other-model', 'disabled', 'inherit'],
  ] as const)('uses independent graph controls for %s with %s reasoning', async (model, mode, expected) => {
    await prepare()
    vi.mocked(getAiSettings).mockResolvedValue({ ...DEFAULT_AI_SETTINGS, storyGraphMaxTokens: 24000, storyGraphReasoningMode: mode })
    vi.mocked(textProvider).mockReturnValue({ baseUrl: 'https://example.test/v1', apiKey: 'test', model })
    await generateStoryGraph(t.db, opts)
    expect(chat).toHaveBeenLastCalledWith(expect.objectContaining({ maxTokens: 24000, reasoningMode: expected, returnIncompleteResult: true }))
  })
  it('defaults to a separate graph budget and disables DeepSeek reasoning', async () => {
    await prepare()
    vi.mocked(textProvider).mockReturnValue({ baseUrl: 'https://example.test/v1', apiKey: 'test', model: 'deepseek-flash' })
    await generateStoryGraph(t.db, opts)
    expect(chat).toHaveBeenLastCalledWith(expect.objectContaining({ maxTokens: 16000, reasoningMode: 'disabled' }))
  })
  it('does not call the model on reads and saves a reusable, billed graph', async () => {
    expect((await getStoryGraph(t.db, 'book')).status).toBe('unavailable')
    expect(chat).not.toHaveBeenCalled()
    await prepare()
    const result = await generateStoryGraph(t.db, opts)
    expect(result.status).toBe('ready')
    expect(result.graph?.relationships[0]).toMatchObject({ from: 'p1', to: 'p2', directed: false })
    expect(recordUsage).toHaveBeenLastCalledWith(t.db, expect.objectContaining({ generationType: 'story_graph', costMillicents: 10000 }))
    await generateStoryGraph(t.db, opts)
    expect(chat).toHaveBeenCalledTimes(1)
    expect((await getStoryGraph(t.db, 'book')).graph?.people).toHaveLength(2)
  })
  it('binds the graph to the anchor and never exposes later chapters at an earlier anchor', async () => {
    await prepare()
    await generateStoryGraph(t.db, opts)
    await t.db.query("INSERT INTO chapters (id, novel_id, title, content, sort_order, created_at) VALUES ('c2', 'book', '秘密', '后续剧情。', 2, 1)")
    expect(await getStoryGraph(t.db, 'book')).toMatchObject({ graph: null, status: 'missing' })
    expect((await getStoryGraph(t.db, 'book', 'c1')).status).toBe('ready')
    await saveReport('report-2', 'c2', '林舟与沈砚得知后续秘密。[[S2]]')
    expect((await generateStoryGraph(t.db, opts)).status).toBe('ready')
    const calls = vi.mocked(chat).mock.calls.length
    expect((await generateStoryGraph(t.db, { ...opts, afterChapterId: 'c1' })).status).toBe('ready')
    expect(vi.mocked(chat)).toHaveBeenCalledTimes(calls)
    expect((await getStoryGraph(t.db, 'book', 'c2')).status).toBe('ready')
    expect((await getStoryGraph(t.db, 'book', 'c1')).status).toBe('ready')
    expect((await getStoryGraph(t.db, 'book', 'c1')).archives[0]?.content).not.toContain('后续秘密')
    await expect(getStoryGraph(t.db, 'book', 'other-book-chapter')).rejects.toMatchObject({ status: 404 })
  })
  it('reuses the legacy result only for its exact source revision and retains it after saving another range', async () => {
    await prepare()
    await generateStoryGraph(t.db, opts)
    await t.db.query(`INSERT INTO novel_story_graphs (novel_id, source_revision, graph_json, updated_at)
      SELECT novel_id, source_revision, graph_json, updated_at FROM novel_story_graph_ranges WHERE novel_id='book'`)
    await t.db.query("DELETE FROM novel_story_graph_ranges WHERE novel_id='book'")
    expect((await generateStoryGraph(t.db, { ...opts, afterChapterId: 'c1' })).status).toBe('ready')
    expect(vi.mocked(chat)).toHaveBeenCalledTimes(1)
    await t.db.query("INSERT INTO chapters (id, novel_id, title, content, sort_order, created_at) VALUES ('c2', 'book', '秘密', '后续剧情。', 2, 1)")
    expect((await getStoryGraph(t.db, 'book', 'c2')).status).toBe('missing')
    expect((await generateStoryGraph(t.db, opts)).status).toBe('ready')
    expect((await getStoryGraph(t.db, 'book', 'c1')).status).toBe('ready')
    await editAnalysis(t.db, 'book', 'report-1', archive + '\n报告已修订。', 1)
    expect((await getStoryGraph(t.db, 'book', 'c1')).status).toBe('missing')
    expect((await getStoryGraph(t.db, 'book', 'c2')).status).toBe('outdated')
  })
  it('invalidates after manual correction and sends the effective manual content to the model', async () => {
    await prepare()
    await generateStoryGraph(t.db, opts)
    const corrected = archive + '\n分析推断：双方尚未建立信任。'
    await editAnalysis(t.db, 'book', 'report-1', corrected, 1)
    expect(await getStoryGraph(t.db, 'book')).toMatchObject({ graph: null, status: 'outdated' })
    await generateStoryGraph(t.db, opts)
    expect(vi.mocked(chat).mock.calls.at(-1)?.[0].messages[1]?.content).toContain('双方尚未建立信任')
  })
  it('saves complete batches and resumes without repeating them after a later failure', async () => {
    await saveReport('long', 'c1', (archive + '\n').repeat(330))
    let failedSource = ''
    vi.mocked(chat).mockImplementationOnce(async request => graphReply(request))
      .mockImplementationOnce(async request => {
        failedSource = JSON.parse(request.messages[1]!.content).evidenceSources[0].id
        return reply('invalid JSON')
      })
    await expect(generateStoryGraph(t.db, opts)).rejects.toMatchObject({ code: 'invalid', message: expect.stringContaining('已保存 1 个完整批次') })
    expect((await getStoryGraph(t.db, 'book')).status).toBe('missing')
    expect((await t.db.query('SELECT * FROM novel_story_graph_ranges')).rows).toHaveLength(0)
    expect(chat).toHaveBeenCalledTimes(2)
    vi.mocked(chat).mockClear().mockImplementation(async request => graphReply(request))
    const result = await generateStoryGraph(t.db, opts)
    expect(JSON.parse(vi.mocked(chat).mock.calls[0]![0].messages[1]!.content).evidenceSources[0].id).toBe(failedSource)
    expect(result.status).toBe('ready')
    expect(result.graph?.people).toHaveLength(2)
    expect((await t.db.query('SELECT * FROM novel_story_graph_drafts')).rows).toHaveLength(0)
  })
  it('keeps a paid invalid batch unpublished, reports the exact person and retries only unfinished work', async () => {
    await saveReport('long', 'c1', (archive + '\n').repeat(330))
    let failedSource = ''
    vi.mocked(chat).mockImplementationOnce(async request => graphReply(request))
      .mockImplementationOnce(async request => {
        failedSource = JSON.parse(request.messages[1]!.content).evidenceSources[0].id
        const raw = JSON.parse(graphReply(request).text)
        raw.people[0].name = '凭空出现的人'
        return reply(JSON.stringify(raw))
      })
    await expect(generateStoryGraph(t.db, opts)).rejects.toMatchObject({ code: 'invalid', message: expect.stringMatching(/第 2\/.*人物「凭空出现的人」.*已保存 1 个完整批次.*本批响应已保留/) })
    expect(chat).toHaveBeenCalledTimes(2)
    expect(recordUsage).toHaveBeenCalledTimes(2)
    const saved = (await t.db.query<{ draft_json: StoryGraphDraft }>('SELECT draft_json FROM novel_story_graph_drafts')).rows[0]!.draft_json
    expect(saved.batches[0]?.graph?.people).toHaveLength(2)
    expect(saved.batches[1]?.candidate).toMatchObject({ people: [expect.objectContaining({ name: '凭空出现的人' }), expect.anything()] })
    expect(saved.batches[1]?.graph).toBeUndefined()
    expect((await getStoryGraph(t.db, 'book')).graph).toBeNull()
    vi.mocked(chat).mockClear().mockImplementation(async request => graphReply(request))
    expect((await generateStoryGraph(t.db, opts)).status).toBe('ready')
    expect(JSON.parse(vi.mocked(chat).mock.calls[0]![0].messages[1]!.content).evidenceSources[0].id).toBe(failedSource)
    expect((await t.db.query('SELECT * FROM novel_story_graph_drafts')).rows).toHaveLength(0)
  })
  it('recovers a retained response with unsupported optional aliases without another model call', async () => {
    await prepare()
    vi.mocked(chat).mockImplementationOnce(async request => {
      const raw = JSON.parse(graphReply(request).text)
      raw.people[0].name = '凭空出现的人'
      return reply(JSON.stringify(raw))
    })
    await expect(generateStoryGraph(t.db, opts)).rejects.toMatchObject({ code: 'invalid' })
    // Model a checkpoint left by an older validator before optional-alias cleanup.
    const saved = (await t.db.query<{ draft_json: StoryGraphDraft }>('SELECT draft_json FROM novel_story_graph_drafts')).rows[0]!.draft_json
    const candidate = saved.batches[0]!.candidate as { people: Array<{ name: string; aliases: string[] }> }
    candidate.people[0]!.name = '林舟'
    candidate.people[0]!.aliases = ['没有依据的别名']
    await t.db.query('UPDATE novel_story_graph_drafts SET draft_json=$1::jsonb', [JSON.stringify(saved)])
    vi.mocked(chat).mockClear()
    vi.mocked(recordUsage).mockClear()
    const result = await generateStoryGraph(t.db, opts)
    expect(result.status).toBe('ready')
    expect(result.graph?.people[0]).toMatchObject({ name: '林舟', aliases: [] })
    expect(chat).not.toHaveBeenCalled()
    expect(recordUsage).not.toHaveBeenCalled()
    expect((await getStoryGraph(t.db, 'book')).status).toBe('ready')
  })
  it('splits only a length-limited batch and accounts for every attempted call', async () => {
    await saveReport('long', 'c1', (archive + '\n').repeat(160))
    vi.mocked(chat).mockImplementation(async request => graphReply(request))
      .mockResolvedValueOnce({ ...reply('{'), finishReason: 'length' })
    expect((await generateStoryGraph(t.db, opts)).status).toBe('ready')
    const requests = vi.mocked(chat).mock.calls.map(([request]) => JSON.parse(request.messages[1]!.content))
    const original = requests[0].evidenceSources.map((source: { id: string }) => source.id)
    expect(requests[1].evidenceSources.length).toBeLessThan(original.length)
    expect(requests.slice(1).flatMap(request => request.evidenceSources.map((source: { id: string }) => source.id))).toEqual(original)
    expect(recordUsage).toHaveBeenCalledTimes(requests.length)
    for (const [request] of vi.mocked(chat).mock.calls) expect(request).toMatchObject({ maxAttempts: 1, retryOnTimeout: false })
  })
  it.each(['content_filter', 'sensitive', 'refusal'])('never retries or splits a provider policy stop (%s)', async finishReason => {
    await saveReport('long', 'c1', (archive + '\n').repeat(160))
    vi.mocked(chat).mockResolvedValue({ ...reply('中止'), truncated: true, finishReason })
    await expect(generateStoryGraph(t.db, opts)).rejects.toMatchObject({ code: 'invalid', message: expect.stringContaining('上游内容策略中止') })
    expect(chat).toHaveBeenCalledTimes(1)
    expect(recordUsage).toHaveBeenCalledTimes(1)
    expect((await t.db.query('SELECT * FROM novel_story_graph_ranges')).rows).toHaveLength(0)
  })
  it('gives a structured refusal precedence over length and retains the previous completed graph', async () => {
    await prepare()
    await generateStoryGraph(t.db, opts)
    const previous = (await t.db.query('SELECT graph_json FROM novel_story_graph_ranges')).rows
    await editAnalysis(t.db, 'book', 'report-1', (archive + '\n').repeat(160), 1)
    vi.mocked(chat).mockClear().mockResolvedValueOnce({ ...reply(''), finishReason: 'length', refusal: 'blocked', truncated: true })
    await expect(generateStoryGraph(t.db, opts)).rejects.toMatchObject({ code: 'invalid', message: expect.stringContaining('上游内容策略中止') })
    expect(chat).toHaveBeenCalledTimes(1)
    expect((await t.db.query('SELECT graph_json FROM novel_story_graph_ranges')).rows).toEqual(previous)
  })
  it('distinguishes unknown truncation from length and preserves earlier completed batches', async () => {
    await saveReport('long', 'c1', (archive + '\n').repeat(330))
    vi.mocked(chat).mockImplementationOnce(async request => graphReply(request))
      .mockResolvedValueOnce({ ...reply('partial'), truncated: true })
    await expect(generateStoryGraph(t.db, opts)).rejects.toMatchObject({ code: 'upstream', message: expect.stringContaining('无法确认是长度限制') })
    expect(chat).toHaveBeenCalledTimes(2)
    expect((await t.db.query<{ draft_json: { batches: Array<{ graph?: unknown }> } }>('SELECT draft_json FROM novel_story_graph_drafts')).rows[0]?.draft_json.batches.filter(batch => batch.graph)).toHaveLength(1)
  })
  it('discards old checkpoints when the report changes', async () => {
    await saveReport('long', 'c1', (archive + '\n').repeat(330))
    vi.mocked(chat).mockImplementationOnce(async request => graphReply(request)).mockResolvedValueOnce(reply('invalid'))
    await expect(generateStoryGraph(t.db, opts)).rejects.toMatchObject({ code: 'invalid' })
    await editAnalysis(t.db, 'book', 'long', archive, 1)
    vi.mocked(chat).mockClear().mockImplementation(async request => graphReply(request))
    const result = await generateStoryGraph(t.db, opts)
    expect(result.status).toBe('ready')
    expect(chat).toHaveBeenCalledTimes(1)
    expect(JSON.parse(vi.mocked(chat).mock.calls[0]![0].messages[1]!.content).batch).toEqual({ number: 1, total: 1 })
  })
  it('records billed malformed/truncated results and preserves the original report', async () => {
    await prepare()
    // 线上故障：输出预算全部用于思考，最终 JSON 为空，仍须先记录实际用量。
    vi.mocked(chat).mockResolvedValueOnce({ ...reply(''), completionTokens: 10000, reasoningTokens: 10000, finishReason: 'length' })
    await expect(generateStoryGraph(t.db, opts)).rejects.toMatchObject({ code: 'truncated', status: 422, message: expect.stringContaining('故事图谱 Token') })
    expect(recordUsage).toHaveBeenCalledTimes(1)
    expect(recordUsage).toHaveBeenLastCalledWith(t.db, expect.objectContaining({ generationType: 'story_graph', completionTokens: 10000, reasoningTokens: 10000 }))
    expect((await getStoryGraph(t.db, 'book')).status).toBe('missing')
    vi.mocked(chat).mockResolvedValueOnce(reply('not json'))
    await expect(generateStoryGraph(t.db, opts)).rejects.toMatchObject({ code: 'invalid' })
    expect(recordUsage).toHaveBeenCalledTimes(2)
    expect((await readAnalysis(t.db, 'book', 'report-1')).content).toBe(archive)
  })
  it('refuses to save when source changes during generation', async () => {
    await prepare()
    vi.mocked(chat).mockImplementationOnce(async (request) => {
      await t.db.query("UPDATE chapters SET content = '正文已经被编辑' WHERE id = 'c1'")
      return graphReply(request)
    })
    await expect(generateStoryGraph(t.db, opts)).rejects.toMatchObject({ code: 'conflict' })
    expect((await t.db.query('SELECT * FROM novel_story_graph_ranges')).rows).toHaveLength(0)
  })
  it('rejects a graph generated against an older report revision even when text is identical', async () => {
    await prepare()
    vi.mocked(chat).mockImplementationOnce(async (request) => {
      await editAnalysis(t.db, 'book', 'report-1', archive, 1)
      return graphReply(request)
    })
    await expect(generateStoryGraph(t.db, opts)).rejects.toMatchObject({ code: 'conflict' })
    expect((await t.db.query('SELECT * FROM novel_story_graph_ranges')).rows).toHaveLength(0)
  })
  it('rejects invented evidence, chapter links, dangling endpoints and duplicate people', async () => {
    await prepare()
    const input = {
      reports: (await getAnalysisReferences(t.db, 'book', 'c1')).reports,
      chapters: [{ id: 'c1', title: '初遇', ordinal: 1 }],
    }
    expect(validateStoryGraph(graph, input).people).toHaveLength(2)
    for (const bad of [
      { ...graph, people: [{ ...graph.people[0], evidence: [{ kind: 'relationship', quote: '伪造的正文', chapterIds: [] }] }] },
      { ...graph, people: [{ ...graph.people[0], evidence: [{ ...evidence[0], chapterIds: ['c2'] }] }] },
      { ...graph, relationships: [{ ...graph.relationships[0], to: 'missing' }] },
      { ...graph, people: [graph.people[0], { ...graph.people[0], id: 'p3' }] },
      { ...graph, people: [{ ...graph.people[0], name: '凭空出现的人' }] },
    ])
      expect(() => validateStoryGraph(bad, input)).toThrow()
  })
})
