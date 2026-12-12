import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { createTestDb, type TestDb } from '../../test/db'
import { first } from '../../db/query'
import { appendAgentEvent, createAgentSession, beginAgentTurn, readAgentEvents } from './agent-store'
import { parseChapterPlan, readChapterPlan, saveChapterPlan } from './agent-chapter-plan'
import { resolveAgentWritingContext, agentWritingMaterials } from './agent-writing'
import { executeAgentTool, validateAgentCall } from './agent-tools'
import { createAiTask } from './tasks'
import { chapterEvidence } from './agent-retrieval'
import { reviewAgentPlanInputs } from './agent-plan-inputs'
import { listTaskGenerations } from './generations'

let t: TestDb
const input = { title: '雨夜来信', goal: '让主角发现信件被换过', beats: '回家发现信件\n查验封口\n决定独自赴约', characters: '主角保持警惕，不立即和解', ending: '信背面有第二个地址', constraints: '第三人称，不提前揭露送信者', targetWords: 2300 }
const session = () => createAgentSession(t.db, 'plan-author', { novelId: 'plan-book' })
const finish = (id: string) => t.db.query("UPDATE ai_tasks SET status='completed' WHERE id=$1", [id])
const params = async (id: string) => JSON.parse((await first<{ params: string }>(t.db, 'SELECT params FROM ai_tasks WHERE id=$1', [id]))!.params)
beforeAll(async () => {
  t = await createTestDb()
  await t.applyMigrations()
  for (const id of ['plan-author', 'plan-other']) await t.db.query("INSERT INTO users(id,username,role,password_hash,password_salt,created_at,updated_at) VALUES($1,$1,'admin','test','test',1,1)", [id])
  await t.db.query("INSERT INTO novels(id,title,created_at,updated_at) VALUES('plan-book','雨夜',1,1)")
})
afterAll(async () => { await t?.close() })

it('只读取当前会话最新有效回执，其他草稿引用同一任务不会挤掉历史记录', async () => {
  const own = await session()
  const other = await session()
  const plan = await saveChapterPlan(t.db, 'plan-author', own.id, input, 0)
  await t.db.query("INSERT INTO ai_agent_artifacts(task_id,session_id,created_at) VALUES ('task-a',$1,1),('task-ab',$2,1)", [own.id, other.id])
  async function add(id: string, taskId: string, time: number, version = 1, user = 'plan-author') {
    const params = { taskId, context: { taskId: 'task-a' }, writingInputReceipt: {
      version, chapters: [{ id, title: id, fingerprint: 'old' }], materials: [],
    } }
    await t.db.query(`INSERT INTO ai_generations(id,novel_id,kind,params_json,created_by,created_at,result)
      VALUES ($1,'plan-book','continue',$2,$3,$4,'正文')`, [id, JSON.stringify(params), user, time])
  }
  await add('earlier', 'task-a', 1)
  await add('latest', 'task-a', 2)
  for (let i = 0; i < 15; i++) await add('noise-' + i, 'task-ab', 3 + i)
  await add('unsupported', 'task-a', 20, 2)
  expect((await listTaskGenerations(t.db, 'task-a', own.novelId)).map(row => row.id)).toEqual(['earlier', 'latest', 'unsupported'])
  await add('different-author', 'task-a', 21, 1, 'plan-other')
  const changed = async () => (await reviewAgentPlanInputs(t.db, 'plan-author', own, plan, [])).preview.changedChapters.map(c => c.id)
  expect(await changed()).toEqual(['latest'])
  await t.db.query("UPDATE ai_generations SET deleted_at=22 WHERE id='latest'")
  expect(await changed()).toEqual(['earlier'])
  await t.db.query("UPDATE ai_generations SET deleted_at=0 WHERE id='latest'")
  expect(await changed()).toEqual(['latest'])
})

it('validates chapter plan fields, sizes and the provider tool contract', () => {
  expect(parseChapterPlan(input)).toEqual(input)
  for (const invalid of [null, [], { ...input, beats: '' }, { ...input, goal: 3 }, { ...input, ending: '字'.repeat(1201) }, { ...input, targetWords: 299 }, { ...input, targetWords: 2300.5 }]) expect(() => parseChapterPlan(invalid)).toThrow()
  expect(validateAgentCall({ id: 'plan-call', type: 'function', function: { name: 'propose_chapter_plan', arguments: JSON.stringify({ ...input, expectedRevision: 0 }) } })).toMatchObject(input)
})
it('freezes exact oral and timeline evidence across plan confirmation and notices changed sources', async () => {
  await t.db.query("INSERT INTO novels(id,title,created_at,updated_at) VALUES('continuity-book','旧书续写',1,1)")
  const rows = [
    { id: 'heard', sort_order: 1, title: '谈话', content: '📝述农当面说：“我弟在水师营，我给你写封信。”' },
    { id: 'arrival', sort_order: 2, title: '抵津', content: '船到天津，安顿行李，歇了一会便去水师营。' },
    { id: 'later', sort_order: 3, title: '后文', content: '次日他打开那封信。' },
  ]
  for (const row of rows) await t.db.query('INSERT INTO chapters(id,novel_id,title,content,sort_order,created_at) VALUES($1,$2,$3,$4,$5,1)',
    [row.id, 'continuity-book', row.title, row.content, row.sort_order])
  const own = await createAgentSession(t.db, 'plan-author', { novelId: 'continuity-book', afterChapterId: 'arrival' })
  const turn = await beginAgentTurn(t.db, 'plan-author', own.id, '先规划，信留在主角手里且不拆', 'plan-continuity', undefined, '', undefined, undefined, true)
  const sources = rows.map(row => chapterEvidence(own, row))
  await appendAgentEvent(t.db, own.id, 'activity', '读原文', turn.taskId, { sources })
  const quote = rows[0]!.content.slice(2)
  const knowledge = { kind: 'knowledge', person: '主角', access: 'heard', statement: '主角听述农当面告诉自己其弟在水师营。', sourceId: sources[0]!.id, quote }
  const timeline = { kind: 'timeline', statement: '同日歇了一会便去水师营。', sourceId: sources[1]!.id, quote: rows[1]!.content }
  const save = (points: unknown) => executeAgentTool(t.db, own, 'propose_chapter_plan', { ...input, expectedRevision: 0, continuityPoints: JSON.stringify(points) },
    'plan-continuity-propose', vi.fn(), 'plan-author', turn.taskId)
  await expect(save([{ ...knowledge, quote: '述农在信里说。' }])).rejects.toMatchObject({ status: 422 })
  await expect(save([{ ...timeline, sourceId: sources[2]!.id, quote: rows[2]!.content }])).rejects.toMatchObject({ status: 409 })
  const saved = await save([knowledge, timeline])
  expect(saved).toMatchObject({ plan: { continuityPoints: [expect.objectContaining({ ...knowledge, chapterId: 'heard', offset: 2 }), expect.objectContaining({ ...timeline, chapterId: 'arrival' })] } })
  expect(await save([knowledge, timeline])).toEqual(saved)
  await expect(save([timeline])).rejects.toMatchObject({ status: 409 })
  await finish(turn.taskId)
  const plan = (await readChapterPlan(t.db, 'plan-author', own.id))!
  const { preview } = await reviewAgentPlanInputs(t.db, 'plan-author', own, plan, [])
  expect(preview.continuityPoints?.map(point => point.stale)).toEqual([false, false])
  const confirmed = await beginAgentTurn(t.db, 'plan-author', own.id, '确认续写', 'plan-continuity-confirm', undefined, '', undefined, 1, undefined, preview.version)
  const context = () => resolveAgentWritingContext(t.db, { userId: 'plan-author', novelId: own.novelId }, { sessionId: own.id, authorTaskId: confirmed.taskId })
  const materials = agentWritingMaterials((await context())!)
  expect(materials.continuity[0]?.text).toContain('主角（听到或转述）')
  expect(materials.continuity[0]?.text).toContain(quote)
  expect(materials.authors[0]?.text).not.toContain(knowledge.statement)
  await t.db.query("UPDATE chapters SET content=content || '但他后来改口了。' WHERE id='heard'")
  await expect(context()).rejects.toThrow('续写依据在确认后发生变化')
  expect((await reviewAgentPlanInputs(t.db, 'plan-author', own, plan, [])).preview.continuityPoints?.map(point => point.stale)).toEqual([true, false])
  await finish(confirmed.taskId)
})
it('isolates plans by owner and session and rejects a stale edit without creating writing tasks', async () => {
  const own = await session()
  const another = await session()
  expect(await readChapterPlan(t.db, 'plan-author', own.id)).toBeNull()
  const saved = await saveChapterPlan(t.db, 'plan-author', own.id, input, 0)
  expect(saved).toMatchObject({ ...input, version: 1, revision: 1 })
  expect(await readChapterPlan(t.db, 'plan-author', another.id)).toBeNull()
  await expect(readChapterPlan(t.db, 'plan-other', own.id)).rejects.toMatchObject({ status: 404 })
  await expect(saveChapterPlan(t.db, 'plan-other', own.id, input, 1)).rejects.toMatchObject({ status: 404 })
  await expect(saveChapterPlan(t.db, 'plan-author', own.id, input, 0)).rejects.toMatchObject({ status: 409 })
  expect((await readAgentEvents(t.db, own.id)).events).toEqual([])
})
it('keeps proposal requests idempotent and blocks generation until a separate author confirmation', async () => {
  const own = await session()
  const turn = await beginAgentTurn(t.db, 'plan-author', own.id, '先规划', 'plan-proposal-turn', undefined, '', undefined, undefined, true)
  const api = vi.fn()
  const args = { ...input, expectedRevision: 0 }
  const result = await executeAgentTool(t.db, own, 'propose_chapter_plan', args, 'plan-proposal-once', api, 'plan-author', turn.taskId)
  expect(await executeAgentTool(t.db, own, 'propose_chapter_plan', args, 'plan-proposal-once', api, 'plan-author', turn.taskId)).toEqual(result)
  await expect(executeAgentTool(t.db, own, 'propose_chapter_plan', { ...args, goal: '替换目标' }, 'plan-proposal-once', api, 'plan-author', turn.taskId)).rejects.toMatchObject({ status: 409 })
  await expect(executeAgentTool(t.db, own, 'generate_draft', { instruction: '擅自开始' }, 'plan-early-generation', api, 'plan-author', turn.taskId)).rejects.toMatchObject({ status: 409 })
  await expect(saveChapterPlan(t.db, 'plan-author', own.id, input, 1)).rejects.toMatchObject({ status: 409 })
  expect(api).not.toHaveBeenCalled()
  expect(await params(turn.taskId)).toMatchObject({ planningOnly: true, chapterPlanProposed: true })
  await finish(turn.taskId)
  await expect(saveChapterPlan(t.db, 'plan-author', own.id, input, 1, { taskId: turn.taskId, operationId: 'late-proposal' })).rejects.toMatchObject({ status: 409 })
})
it('requires the current plan revision, freezes the confirmed copy and replays the original receipt after edits', async () => {
  const own = await session()
  await saveChapterPlan(t.db, 'plan-author', own.id, input, 0)
  await expect(beginAgentTurn(t.db, 'plan-author', own.id, '确认', 'plan-stale-confirm', undefined, '', undefined, 2)).rejects.toMatchObject({ status: 409 })
  const turn = await beginAgentTurn(t.db, 'plan-author', own.id, '确认', 'plan-fixed-confirm', undefined, '', undefined, 1)
  await finish(turn.taskId)
  await saveChapterPlan(t.db, 'plan-author', own.id, { ...input, goal: '修改之后的目标' }, 1)
  expect((await params(turn.taskId)).chapterPlan).toMatchObject({ revision: 1, goal: input.goal })
  expect(await beginAgentTurn(t.db, 'plan-author', own.id, '确认', 'plan-fixed-confirm', undefined, '', undefined, 1)).toEqual({ taskId: turn.taskId, created: false })
  await expect(beginAgentTurn(t.db, 'plan-author', own.id, '确认', 'plan-fixed-confirm', undefined, '', undefined, 2)).rejects.toMatchObject({ status: 409 })
  const context = await resolveAgentWritingContext(t.db, { userId: 'plan-author', novelId: own.novelId }, { sessionId: own.id, authorTaskId: turn.taskId, chapterPlan: { ...input, goal: '注入内容' } })
  expect(context?.chapterPlan).toMatchObject({ revision: 1, goal: input.goal })
  expect(context?.length).toEqual({ kind: 'target', words: input.targetWords })
  expect(agentWritingMaterials(context!).authors.find(block => block.id === 'confirmed-chapter-plan')).toMatchObject({ required: true, source: { field: 'agent_chapter_plan', revision: '1' } })
})
it('passes the confirmed title, beats and length to one stable writing operation', async () => {
  const own = await session()
  await saveChapterPlan(t.db, 'plan-author', own.id, input, 0)
  const unconfirmed = await beginAgentTurn(t.db, 'plan-author', own.id, '继续讨论', 'plan-discuss-only')
  const deniedApi = vi.fn()
  await expect(executeAgentTool(t.db, own, 'generate_draft', { instruction: '开始' }, 'plan-unconfirmed', deniedApi, 'plan-author', unconfirmed.taskId)).rejects.toMatchObject({ status: 409 })
  await finish(unconfirmed.taskId)
  const turn = await beginAgentTurn(t.db, 'plan-author', own.id, '确认计划并写作', 'plan-generate-turn', undefined, '', undefined, 1)
  const draft = await createAiTask(t.db, { userId: 'plan-author', novelId: own.novelId, kind: 'write_chapter' })
  const api = vi.fn().mockResolvedValue({ taskId: draft.id })
  await executeAgentTool(t.db, own, 'generate_draft', { instruction: '按计划写', title: '模型另起标题', outline: '模型另拟提纲', minimumWords: 500 }, 'plan-unstable-operation', api, 'plan-author', turn.taskId)
  expect(api).toHaveBeenCalledWith('/api/ai/writing/chapter', 'POST', expect.objectContaining({ title: input.title, outline: input.beats,
    operationId: turn.taskId + '_chapter_plan_1', chapterCount: 1, agentWriting: expect.objectContaining({ targetWords: input.targetWords, minimumWords: undefined }) }))
  expect(deniedApi).not.toHaveBeenCalled()
  await finish(turn.taskId)
  await finish(draft.id)
})
it('preserves planning-only mode in retries and rejects ambiguous mode combinations', async () => {
  const own = await session()
  const turn = await beginAgentTurn(t.db, 'plan-author', own.id, '拟计划', 'plan-mode-turn', undefined, '', undefined, undefined, true)
  expect(await beginAgentTurn(t.db, 'plan-author', own.id, '拟计划', 'plan-mode-turn', undefined, '', undefined, undefined, true)).toEqual({ taskId: turn.taskId, created: false })
  await expect(beginAgentTurn(t.db, 'plan-author', own.id, '拟计划', 'plan-mode-turn')).rejects.toMatchObject({ status: 409 })
  await expect(beginAgentTurn(t.db, 'plan-author', own.id, '拟计划', 'plan-mode-other', undefined, '', undefined, 1, true)).rejects.toMatchObject({ status: 422 })
  await finish(turn.taskId)
})
