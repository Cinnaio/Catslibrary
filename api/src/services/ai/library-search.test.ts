import { beforeAll, beforeEach, afterAll, expect, it } from 'vitest'
import { createTestDb, type TestDb } from '../../test/db'
import { indexStatus, manageIndex, runLibraryIndexBatch, libraryIndexTick } from './library-index'
import { searchLibrary } from './library-search'
import { libraryReader, parseSelection } from './library-reading'
import { chunks, labels } from './library-concepts'
import { first } from '../../db/query'
import type { LibraryFacet } from '@shared/library-search'
let t: TestDb
const access = { userId: 'editor', restricted: true }
const find = (query: string, facet: LibraryFacet = 'all') => searchLibrary(t.db, access, { query, facet })
const samples = [
  ['frost', 'f1', 1, '孟遥冷着脸说：“别烦我。”出了门，她却紧跟在林青身后，攥着他的袖子不肯松手。“才没有，我只是顺路。”'],
  ['ferry', 'a1', 1, '两人都在偷看对方。四目相对，又同时红了脸。话到嘴边，谁也没敢说。'],
  ['ferry', 'a2', 2, '吊桥突然塌了。程淼一把抓住了她的手。“我喜欢你！”那句话脱口而出。'],
  ['kitchen', 'k1', 1, '暖黄的灯下，母亲笑着盛饭。厨房里飘来饭香。她数了数筷子，把空椅前的那双又收回了抽屉。'],
  ['clock', 'c1', 1, '“谁？”“是我。”“带了？”“在这。”门开了。灯灭了。'],
  ['cold', 'c2', 1, '门口的人面无表情，谁也没有等。他把文件留在了门外。'],
  ['denied', 'hidden', 1, '围坐在灯下的孩子都在笑着。铜铃停了。'],
  ['far', 'long', 1, '北'.repeat(886) + '🐈暮色落满了紫藤架，檐下的风铃响了三声。' + '南'.repeat(1110) + '纸船漂过桥洞。'],
  ['echo', 'e1', 1, '程晓面无表情，攥着她的袖子，才没有。'],
  ['wrong', 'w1', 1, '她道歉之后，两人又争吵起来。'],
  ['right', 'w2', 1, '两人摔门而去。到了晚上，她捧着糖盒来道歉。'],
  ['noise', 'noise1', 1, '我把两只空箱搬到货车上，签了收据，收工。'],
  ['noise', 'long-skip', 2, '河'.repeat(45000)],
] as const
async function drain() {
  for (let step = 0; step < 40; step++) if (!(await runLibraryIndexBatch(t.db))) return
  throw Error('backfill did not finish')
}
beforeAll(async () => {
  t = await createTestDb()
  await t.applyMigrations()
  for (const [id, role] of [
    ['editor', 'super_admin'],
    ['reader', 'reader'],
  ]) {
    await t.db.query("INSERT INTO users(id,username,role,password_hash,password_salt,created_at,updated_at) VALUES($1,$1,$2,'test','test',1,1)", [id, role])
  }
  for (const [book, id, order, content] of samples) {
    await t.db.query('INSERT INTO novels(id,title,created_at,updated_at) VALUES($1,$1,1,1) ON CONFLICT DO NOTHING', [book])
    await t.db.query('INSERT INTO chapters(id,novel_id,title,content,sort_order,created_at) VALUES($1,$2,$1,$3,$4,1)', [id, book, content, order])
  }
  await t.db.query("UPDATE novels SET content_rating='restricted' WHERE id='denied'")
  await t.db.query("UPDATE novels SET visibility='admin' WHERE id='frost'")
}, 30000)
afterAll(async () => {
  await t?.close()
})
beforeEach(async () => {
  await manageIndex(t.db, 'start')
  await drain()
})
it('stays dormant until enabled, bounds batches, resumes a cursor and reports skipped chapters and disk size', async () => {
  await manageIndex(t.db, 'clear', undefined, true)
  expect((await find('故事')).notice).toContain('未启用')
  expect(await runLibraryIndexBatch(t.db)).toBe(0)
  expect(await indexStatus(t.db, true)).toMatchObject({ enabled: false, queued: 0, total: samples.length, indexed: 0 })
  await expect(manageIndex(t.db, 'pace', 100)).rejects.toThrow()
  await manageIndex(t.db, 'pace', 4)
  await manageIndex(t.db, 'start')
  expect(await runLibraryIndexBatch(t.db)).toBe(4)
  await manageIndex(t.db, 'pause')
  expect(await runLibraryIndexBatch(t.db)).toBe(0)
  expect((await find('故事')).notice).toContain('暂停')
  await manageIndex(t.db, 'resume')
  await drain()
  const status = await indexStatus(t.db, true)
  expect(status).toMatchObject({ indexed: samples.length - 1, queued: 0, skipped: 1, scanning: false })
  expect(status.bytes).toBeGreaterThan(0)
  expect(status.passages).toBeGreaterThan(status.indexed)
})
it.each([
  ['character', '表面高冷，实际很黏人，死活不肯承认', 'frost'],
  ['relationship', '两个人互相喜欢却没说出口', 'ferry'],
  ['plot', '一场意外暴露感情', 'ferry'],
  ['mood', '温馨的日常中有隐隐的悲伤', 'kitchen'],
  ['style', '对白短句和连续提问', 'clock'],
] as const)('retrieves implicit %s cues with evidence', async (facet, query, book) => {
  const result = await find(query, facet)
  expect(result.hits[0]?.novelId).toBe(book)
  expect(result.hits[0]?.reasons.length).toBeGreaterThan(1)
  expect((await find(query, 'exact')).hits).toEqual([])
})
it('finds both halves of a scene, people in original text, and exact late or boundary-crossing phrases', async () => {
  const story = await find('互相喜欢，没有说出口，意外暴露感情')
  expect(
    story.hits
      .slice(0, 2)
      .map((x) => x.chapterId)
      .sort(),
  ).toEqual(['a1', 'a2'])
  expect((await find('嘴硬，黏人')).hits[0]?.people).toContain('孟遥')
  for (const q of ['🐈暮色落满了紫藤架，檐下的风铃响了三声。', '纸 船漂过桥洞']) {
    const result = await find(q, 'exact')
    const hit = result.hits[0]!
    expect(hit.offset).toBeGreaterThan(0)
    expect(hit.excerpt).toContain(q.replace(' ', ''))
  }
  expect(chunks('北'.repeat(899) + '🐈南').every((item) => !item.text.includes('\uFFFD'))).toBe(true)
  expect(labels('嘴硬')).toContain('嘴硬')
  await expect(find(' ')).rejects.toThrow()
  await expect(find('风')).rejects.toThrow()
  await expect(find('书名', 'other' as LibraryFacet)).rejects.toThrow()
})
it('prefers the named subject, ordered cues and example rhythm over similar distractors', async () => {
  const actor = await find('孟遥表面高冷却不肯承认，很黏人', 'character')
  expect(actor.hits[0]?.chapterId).toBe('f1')
  expect(actor.hits[0]?.reasons).toContain('提到孟遥')
  const scene = await find('先争吵最后和解', 'relationship')
  expect(scene.hits[0]?.chapterId).toBe('w2')
  expect(scene.hits[0]?.reasons).toContain('线索顺序相符')
  expect(scene.hits.find((x) => x.chapterId === 'w1')?.reasons).not.toContain('线索顺序相符')
  expect((await find('“行吗？”“行。”“几点？”“三点。”', 'style')).hits[0]?.chapterId).toBe('c1')
})
it('rechecks visibility before candidate selection, isolates restricted results and excludes the active book', async () => {
  expect((await searchLibrary(t.db, { ...access, restricted: false }, { query: '铜铃' })).hits).toEqual([])
  expect((await searchLibrary(t.db, { userId: 'reader', restricted: false }, { query: '孟遥' })).hits).toEqual([])
  expect((await searchLibrary(t.db, access, { query: '孟遥' }, 'frost')).hits).toEqual([])
  const reader = libraryReader(t.db, access, [])
  const result = await reader.execute('search_library', JSON.stringify({ query: '铜铃' }))
  expect(result).toMatchObject({ evidence: [{ book: 'denied', number: 1 }] })
  expect(reader.restricted).toBe(true)
  expect(reader.dependencies.has('denied')).toBe(true)
  for (let j = 0; j < 8; j++) await reader.execute('search_library', JSON.stringify({ query: '黏人 互相喜欢 暖意 短句 意外' }))
  expect(new Set(reader.sources.map((hit) => hit.novelId)).size).toBeLessThanOrEqual(3)
  expect(reader.sources.reduce((n, s) => n + s.excerpt.length, 0)).toBeLessThanOrEqual(6000)
  expect(await reader.execute('search_library', '{}')).toHaveProperty('error')
})
it('reuses only names present in the passage, and never imports a ledger assertion as a quote', async () => {
  const payload = JSON.stringify({
    version: 1,
    entities: [
      { name: '林青', kind: 'person' },
      { name: '海山', kind: 'person' },
    ],
    facts: [{ summary: '陌生密约' }],
  })
  await t.db.query("INSERT INTO novel_story_memory_chapters VALUES('frost','f1',1,'rev',$1,'mock',1)", [payload])
  await drain()
  expect((await find('林青')).hits[0]?.people).toContain('林青')
  expect((await find('海山')).hits).toEqual([])
  expect((await find('陌生密约')).hits).toEqual([])
})
it('invalidates stale versions immediately, pins the exact passage and coalesces edits during pause', async () => {
  const hit = (await find('纸船漂过桥洞')).hits[0]!
  const pins = parseSelection([{ novelId: 'far', ordinal: 0, pin: hit }])
  expect((await libraryReader(t.db, access, pins).references())[0]?.material).toMatchObject({ excerpt: hit.excerpt })
  expect(() => parseSelection([{ novelId: 'far', ordinal: 1, pin: hit }])).toThrow()
  await manageIndex(t.db, 'pause')
  for (const str of ['旧车站', '白瓷门牌']) await t.db.query("UPDATE chapters SET content=$1 WHERE id='long'", [str])
  expect(await indexStatus(t.db, true)).toMatchObject({ queued: 1 })
  expect((await find('纸船漂过桥洞')).hits).toEqual([])
  await expect(libraryReader(t.db, access, pins).references()).rejects.toThrow('已变化')
  await manageIndex(t.db, 'resume')
  await drain()
  expect((await find('白瓷门牌')).hits).toHaveLength(1)
  await t.db.query("DELETE FROM chapters WHERE id='long'")
  expect((await find('白瓷门牌')).hits).toEqual([])
  await t.db.query("INSERT INTO chapters(id,novel_id,title,content,sort_order,created_at) VALUES('new','far','新增','青石台阶',3,3)")
  await drain()
  expect((await find('青石台阶')).hits).toHaveLength(1)
})
it('refreshes metadata, follows memory removal and cascades deleted books', async () => {
  await t.db.query("INSERT INTO novels(id,title,created_at,updated_at) VALUES('lake','沉舟',1,1)")
  await t.db.query("INSERT INTO chapters(id,novel_id,title,content,sort_order,created_at) VALUES('lake1','lake','渡头','岸边坐着顾桥。',1,1)")
  const payload = JSON.stringify({ version: 1, entities: [{ name: '顾桥', kind: 'person' }] })
  await t.db.query("INSERT INTO novel_story_memory_chapters VALUES('lake','lake1',1,'rev',$1,'mock',1)", [payload])
  await drain()
  expect((await find('顾桥')).hits[0]?.people).toContain('顾桥')
  await t.db.query("DELETE FROM novel_story_memory_chapters WHERE chapter_id='lake1'")
  await drain()
  expect((await find('顾桥')).hits[0]?.people).toEqual([])
  await t.db.query("UPDATE chapters SET title='南岸',sort_order=2 WHERE id='lake1'")
  expect((await find('顾桥')).hits).toEqual([])
  await drain()
  expect((await find('顾桥')).hits[0]).toMatchObject({ title: '南岸', order: 2 })
  await t.db.query("INSERT INTO novel_story_memory_chapters VALUES('lake','lake1',2,'rev',$1,'mock',1)", [payload])
  await t.db.query("DELETE FROM novels WHERE id='lake'")
  expect((await find('顾桥')).hits).toEqual([])
  expect(await indexStatus(t.db, true)).toMatchObject({ queued: 0 })
})
it('honors budget controls, pauses before claiming and gives live edits a turn at minimum pace', async () => {
  await expect(manageIndex(t.db, 'budget', undefined, false, 7)).rejects.toThrow()
  await manageIndex(t.db, 'budget', undefined, false, 256)
  await manageIndex(t.db, 'pace', 1)
  await manageIndex(t.db, 'rebuild', undefined, true)
  await t.db.query("UPDATE chapters SET title='新厨房' WHERE id='k1'")
  await t.db.query('ALTER TABLE library_search_control DROP CONSTRAINT library_search_control_budget_mib_check')
  await t.db.query('UPDATE library_search_control SET budget_mib=0')
  expect(await runLibraryIndexBatch(t.db)).toBe(0)
  expect(await indexStatus(t.db, true)).toMatchObject({ paused: true, indexed: 0, queued: 1 })
  await manageIndex(t.db, 'budget', undefined, false, 1024)
  await t.db.query('ALTER TABLE library_search_control ADD CONSTRAINT library_search_control_budget_mib_check CHECK(budget_mib IN (256,1024,4096,16384,65536))')
  await manageIndex(t.db, 'resume')
  expect(await runLibraryIndexBatch(t.db)).toBe(1)
  expect(await runLibraryIndexBatch(t.db)).toBe(1)
  expect(await indexStatus(t.db, true)).toMatchObject({ budgetMiB: 1024, indexed: 2, queued: 0 })
  await manageIndex(t.db, 'pace', 4)
  await drain()
})
it('rolls back a failed batch, resumes and clears only derived data on explicit request', async () => {
  await manageIndex(t.db, 'rebuild', undefined, true)
  await t.db.query('ALTER TABLE library_search_passages ADD CONSTRAINT fake_failure CHECK(false) NOT VALID')
  await libraryIndexTick(t.db)
  expect(await indexStatus(t.db, true)).toMatchObject({ paused: true, indexed: 0 })
  await t.db.query('ALTER TABLE library_search_passages DROP CONSTRAINT fake_failure')
  await manageIndex(t.db, 'resume')
  await drain()
  expect((await find('嘴硬')).hits.length).toBeGreaterThan(0)
  await expect(manageIndex(t.db, 'clear')).rejects.toThrow()
  await manageIndex(t.db, 'clear', undefined, true)
  expect(await indexStatus(t.db, true)).toMatchObject({ enabled: false, indexed: 0, passages: 0 })
  expect(await first(t.db, "SELECT id FROM chapters WHERE id='f1'")).toEqual({ id: 'f1' })
})
