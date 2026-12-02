import { afterAll, beforeAll, expect, it } from 'vitest'
import sharp from 'sharp'
import { app } from '../app'
import { loadConfig } from '../config'
import { setDbForTests } from '../db/pool'
import { first } from '../db/query'
import { createTestDb, type TestDb } from '../test/db'
import { createSession } from '../services/sessions'
import { storeCover, storeCoverCandidate } from '../services/covers'
import { DEFAULT_WRITING_CONTENT_PREFERENCES } from '../services/ai/writing-preferences'

let t: TestDb
let token = ''
const chapterPlan = { version:1,revision:1,updatedAt:1,title:'来信',goal:'寻找寄信人',beats:'打开信封',characters:'林舟',ending:'跑下石阶',constraints:'保持第三人称',targetWords:800 }
const originalDb = process.env.DATABASE_URL
beforeAll(async () => {
  process.env.DATABASE_URL = 'postgres://test/test'
  t = await createTestDb()
  await t.applyMigrations()
  setDbForTests(t.db)
  await t.db.query("INSERT INTO users(id,username,role,password_hash,password_salt,created_at,updated_at) VALUES ('author','author','super_admin','x','y',1,1),('other','other','admin','x','y',1,1)")
  token = await createSession(t.db,'author','test',loadConfig().sessionHashSalt)
})
afterAll(async () => {
  setDbForTests(null)
  if (originalDb === undefined) delete process.env.DATABASE_URL
  else process.env.DATABASE_URL = originalDb
  await t?.close()
})

const base = '/api/novels/creative-project'
function post(path: string, body?: string, operationId?: string) {
  return app.request(base + path, { method:'POST', headers:{ Authorization:'Bearer ' + token, 'Content-Type':'application/json',
    ...(operationId ? { 'Idempotency-Key':operationId } : {}) }, ...(body === undefined ? {} : {body}) })
}

it('previews and restores a book, keeping author scope, draft associations, branches and cover IDs coherent', async () => {
  await t.db.query("INSERT INTO novels(id,title,content_rating,created_at,updated_at) VALUES ('source-book','河岸的信','general',1,1)")
  await t.db.query("INSERT INTO chapters(id,novel_id,title,content,sort_order,word_count,created_at) VALUES ('source-chapter','source-book','第一章','正文原样',1,4,1)")
  const plan = { ...chapterPlan, sourceBranch:{ id:'original-branch',name:'改道' },sourceOutline:{ chapterId:'outline-1',revision:2 } }
  await t.db.query(`INSERT INTO ai_agent_outlines(user_id,novel_id,revision,chapters) VALUES ('author','source-book',2,$1)`,[JSON.stringify(
    [1,2,3].map(i => ({ id:`outline-${i}`,title:`第 ${i} 章`,goal:'寻找线索',beats:'顺着河岸前行' })))])
  await t.db.query(`INSERT INTO ai_agent_sessions(id,user_id,novel_id,title,after_chapter_id,chapter_plan,created_at,updated_at)
    VALUES('source-session','author','source-book','夜谈','source-chapter',$1,1,1)`,[JSON.stringify(plan)])
  await t.db.query(`INSERT INTO ai_agent_plan_branches(id,session_id,name,plan,source,created_at)
    VALUES('original-branch','source-session','改道',$1,'saved',1)`,[JSON.stringify(chapterPlan)])
  await t.db.query(`INSERT INTO ai_generations(id,novel_id,kind,created_by,status,result,params_json,created_at) VALUES
    ('source-draft','source-book','write_chapter','author','draft','作者的草稿',$1,1),
    ('other-draft','source-book','write_chapter','other','draft','外部作者的私密正文','{}',1)`,
  [JSON.stringify({ draftTitle:'备选章节',agentSessionId:'source-session',agentAfterChapterId:'source-chapter',agentChapterPlan:plan,
    contentPreferences:DEFAULT_WRITING_CONTENT_PREFERENCES })])
  const data = await sharp({ create: { width:16,height:24,channels:3,background:'#a55c48' } }).png().toBuffer()
  await storeCover(t.db,'source-book',data,'image/png','uploaded')
  const cover = await storeCoverCandidate(t.db,{ novelId:'source-book',data,contentType:'image/png' })
  await storeCoverCandidate(t.db,{ novelId:'source-book',data,contentType:'image/png',metadata:{ editedFrom:cover } })
  await t.db.query(`INSERT INTO ai_writing_cards(id,user_id,novel_id,kind,scope,status,card,created_at,updated_at)
    VALUES ('card-source','author','source-book','voice','book','active',$1,1,1)`,
    [JSON.stringify({ id:'card-source',revision:1,kind:'voice',scope:'book',status:'active',title:'林舟的口吻',origin:'author',position:0,
      values:{ character:'林舟', diction:'简短直接',rhythm:'每次只说一件事' },evidence:[] })])
  expect((await app.request(base + '/preview',{ method:'POST',body:'{}' })).status).toBe(401)
  const exported = await post('/export/source-book')
  expect(exported.status).toBe(200)
  const bytes = await exported.text()
  expect(bytes).not.toContain('外部作者的私密正文')
  const preview = await post('/preview',bytes)
  expect(preview.status,await preview.clone().text()).toBe(200)
  const summary = await preview.json() as { digest:string }
  expect(summary).toMatchObject({ title:'河岸的信', counts:{ chapters:1,outline:3,drafts:1,branches:1,cards:1,covers:3 } })
  expect((await post('/import?digest=' + summary.digest,bytes + ' ','make-copy')).status).toBe(409)
  const route = '/import?digest=' + summary.digest
  const restored = await post(route,bytes,'make-copy')
  expect(restored.status,await restored.clone().text()).toBe(201)
  const result = await restored.json() as { novelId:string; title:string }
  expect(await (await post(route,bytes,'make-copy')).json()).toEqual(result)
  expect((await app.request('/api/novels/' + result.novelId)).status).toBe(404)
  const copiedChapter = await first<{ id:string; content:string }>(t.db,'SELECT id,content FROM chapters WHERE novel_id=$1',[result.novelId])
  expect(copiedChapter?.id).not.toBe('source-chapter')
  expect(copiedChapter?.content).toBe('正文原样')
  const copiedSession = await first<{ id:string; after_chapter_id:string; chapter_plan: Record<string,unknown> }>(t.db,
    'SELECT id,after_chapter_id,chapter_plan FROM ai_agent_sessions WHERE novel_id=$1',[result.novelId])
  expect(copiedSession?.after_chapter_id).toBe(copiedChapter?.id)
  const branch = await first<{ id:string }>(t.db,'SELECT id FROM ai_agent_plan_branches WHERE session_id=$1',[copiedSession?.id])
  expect(branch?.id).not.toBe('original-branch')
  expect(copiedSession?.chapter_plan).toMatchObject({ sourceBranch:{ id:branch?.id,name:'改道' } })
  const task = await first<{ task_id:string }>(t.db,'SELECT task_id FROM ai_agent_artifacts WHERE session_id=$1',[copiedSession?.id])
  const artifact = await app.request(`/api/ai/agent/sessions/${copiedSession?.id}/artifacts/${task?.task_id}`,
    { headers:{ Authorization:'Bearer ' + token } })
  expect(await artifact.json()).toMatchObject({ drafts:[{ title:'备选章节',content:'作者的草稿',status:'draft' }] })
  const covers = (await t.db.query<{ id:string; metadata:string }>('SELECT id,metadata FROM ai_cover_candidates WHERE novel_id=$1',[result.novelId])).rows
  expect(covers).toHaveLength(2)
  const edited = covers.find(item => JSON.parse(item.metadata).editedFrom)
  expect(covers.some(item => item.id === JSON.parse(edited!.metadata).editedFrom)).toBe(true)
  const original = await app.request(`/api/cover/${result.novelId}?size=original`, { headers:{ Authorization:'Bearer ' + token } })
  expect(original.status).toBe(200)
  expect(Buffer.from(await original.arrayBuffer())).toEqual(data)
  const copyExport = await post('/export/' + result.novelId)
  expect((await post('/preview',await copyExport.text())).status).toBe(200)
})
