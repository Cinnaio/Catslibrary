import { afterAll, beforeAll, expect, it } from 'vitest'
import { app } from '../app'
import { loadConfig } from '../config'
import { setDbForTests } from '../db/pool'
import { hashToken } from '../services/auth'
import { createTestDb, type TestDb } from '../test/db'
import type { ChapterInspection } from '@shared/chapter-inspection'

let testDb: TestDb
const adminToken = 'a'.repeat(64)
const readerToken = 'r'.repeat(64)
const admin = { headers: { Authorization: `Bearer ${adminToken}` } }

beforeAll(async () => {
  process.env.DATABASE_URL = 'postgres://test/test'
  testDb = await createTestDb()
  await testDb.applyMigrations()
  setDbForTests(testDb.db)
  const now = Date.now()
  for (const [role, token] of [['admin', adminToken], ['reader', readerToken]] as const) {
    await testDb.db.query("INSERT INTO users(id,username,role,password_hash,password_salt,created_at,updated_at) VALUES($1,$1,$1,'unused','unused',$2,$2)", [role, now])
    await testDb.db.query('INSERT INTO user_sessions(token_hash,user_id,expires_at,created_at,last_seen_at) VALUES($1,$2,$3,$4,$4)',
      [await hashToken(token, loadConfig().sessionHashSalt), role, now + 86_400_000, now])
  }
  await testDb.db.query("INSERT INTO novels(id,title,created_at,updated_at) VALUES ('one','作品',1,1), ('other','另一部',1,1), ('empty','空书',1,1)")
  const body = '江水向北，潮声很近。'.repeat(14)
  const rows = [
    ['one-1', 'one', '第一章 开篇', 1, `<p>${body}</p>`],
    ['one-3-up', 'one', '第三章 长夜（上）', 2, '作者有话说'],
    ['one-3-down', 'one', '第三章 长夜（下）', 3, body.replace(/，/g, ' ， ')],
    ['one-4', 'one', '第四章 归程', 4, '此处海面平静。'.repeat(25)],
    ['one-5', 'one', '第五章 日出', 4, '窗外晨光浮动。'.repeat(25)],
    ['other-1', 'other', '第一章 另一部', 1, body],
  ]
  for (const row of rows) {
    await testDb.db.query('INSERT INTO chapters(id,novel_id,title,sort_order,content,created_at) VALUES($1,$2,$3,$4,$5,1)', row)
  }
  await testDb.db.query(`INSERT INTO chapters(id,novel_id,title,sort_order,content,created_at)
    SELECT 'chapter-' || n, 'one', '后记 ' || n, n, '不同的段落编号 ' || n || repeat('前尘如梦',31), 1 FROM generate_series(6, 43) AS n`)
})

afterAll(async () => {
  setDbForTests(null)
  delete process.env.DATABASE_URL
  await testDb?.close()
})

it('扫描完整的已入库目录，交叉核对疑似编号、重复正文及短章，并保持只读', async () => {
  const path = '/api/chapters/inspection?novelId=one'
  expect((await app.request(path)).status).toBe(401)
  expect((await app.request(path, { headers: { Authorization: `Bearer ${readerToken}` } })).status).toBe(403)
  const response = await app.request(path, admin)
  expect(response.status).toBe(200)
  expect(response.headers.get('Cache-Control')).toContain('no-store')
  const result = await response.json() as ChapterInspection
  expect(result.scanned).toBe(43)
  expect(result.groups['missing-number'].findings.map((finding) => finding.detail)).toEqual(['章名跳过第 2 章'])
  expect(result.groups['repeated-number'].findings.map((finding) => finding.detail)).toEqual(['目录排序 4 重复'])
  expect(result.groups['repeated-body'].findings[0]?.chapters.map((chapter) => chapter.id)).toEqual(['one-1', 'one-3-down'])
  expect(result.groups['repeated-body'].count).toBe(1)
  expect(result.groups['short-body'].findings[0]?.chapters.map((chapter) => chapter.id)).toEqual(['one-1', 'one-3-up', 'one-3-down'])
  expect(result.groups['short-body'].count).toBe(1)
  expect((await testDb.db.query<{ content: string }>("SELECT content FROM chapters WHERE id='one-1'")).rows[0]?.content).toContain('<p>')
  expect(((await (await app.request('/api/chapters/inspection?novelId=empty', admin)).json()) as ChapterInspection).scanned).toBe(0)
  expect((await app.request('/api/chapters/inspection?novelId=no-book', admin)).status).toBe(404)
})
