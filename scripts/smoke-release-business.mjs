import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import pg from 'pg'

const oldSchema = 108
const bookId = 'release-fixture-book'
const legacyChapter = 'release-legacy-chapter'

export async function seedReleaseBusinessFixture(root, connectionString) {
  const url = new URL(connectionString)
  assert.ok(['postgres:', 'postgresql:'].includes(url.protocol) && url.hostname === '127.0.0.1'
    && url.username === 'release_smoke' && url.pathname === '/release_smoke' && !url.search && !url.hash,
  '业务冒烟只能使用专用本机 release_smoke 数据库')
  const pool = new pg.Pool({ connectionString, connectionTimeoutMillis: 8000 })
  let client
  try {
    client = await pool.connect()
    const existing = await client.query("SELECT to_regclass('public.schema_migrations') IS NOT NULL OR to_regclass('public.novels') IS NOT NULL AS populated")
    assert.equal(existing.rows[0].populated, false, '业务冒烟需要一次性的空数据库')
    const directory = join(root, 'api/dist/migrations')
    const files = (await readdir(directory)).filter(name => /^\d+.*\.sql$/.test(name) && Number.parseInt(name, 10) <= oldSchema)
      .sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10))
    assert.equal(Number.parseInt(files.at(-1), 10), oldSchema)
    await client.query(`CREATE TABLE schema_migrations (
      version integer PRIMARY KEY,name text NOT NULL,applied_at timestamptz NOT NULL DEFAULT now())`)
    for (const file of files) {
      await client.query('BEGIN')
      try {
        await client.query(await readFile(join(directory, file), 'utf8'))
        await client.query('INSERT INTO schema_migrations(version,name) VALUES($1,$2)', [Number.parseInt(file, 10), file])
        await client.query('COMMIT')
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      }
    }
    await client.query(`INSERT INTO novels(id,title,chapter_count,content_rating,created_at,updated_at)
      VALUES($1,'发布验收作品',1,'general',1,1)`, [bookId])
    await client.query(`INSERT INTO chapters(id,novel_id,title,content,sort_order,source_url,created_at)
      VALUES($1,$2,'旧章','这是升级前保存的正文。',1,'https://source-release.invalid/chapter-1',1)`, [legacyChapter, bookId])
    await client.query(`INSERT INTO scrape_configs(novel_id,source_url,selectors,updated_at)
      VALUES($1,'https://source-release.invalid/book',$2,1)`, [bookId, JSON.stringify({ chapterList: 'a', chapterContent: '.chapter' })])
    await client.query(`INSERT INTO novel_followups(novel_id,enabled,user_configured) VALUES($1,false,true)`, [bookId])
  } finally {
    client?.release()
    await pool.end()
  }
}

export async function checkReleaseBusiness(base) {
  let token = ''
  const json = async (path, status, body = undefined) => {
    const response = await fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST', signal: AbortSignal.timeout(8000),
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const result = await response.json()
    assert.equal(response.status, status, path + ' ' + JSON.stringify(result).slice(0, 500))
    return result
  }
  async function terminal(read, name) {
    for (let n = 0; n < 120; n++) {
      const task = await read()
      if (task.status === 'completed') return task
      assert.ok(!['failed','cancelled','partial'].includes(task.status), name + ' ' + JSON.stringify(task).slice(0, 600))
      await delay(250)
    }
    throw new Error(name + ' 未按时完成')
  }
  const admin = await json('/api/auth/bootstrap-admin', 201, { username: 'release_fixture_admin', password: 'release-fixture-password-2026' })
  token = admin.token
  assert.ok(token)
  const legacy = await json('/api/chapters/' + legacyChapter, 200)
  assert.match(legacy.chapter.content, /升级前/)
  const queued = await json('/api/scrape', 202, { action: 'update', novelId: bookId })
  await terminal(() => json('/api/scrape?action=job-status&jobId=' + queued.jobId, 200), '追更')
  await terminal(async () => {
    const result = await json('/api/scrape?action=followup&novelId=' + bookId, 200)
    return { status: result.result === 'updated' ? 'completed' : result.result }
  }, '追更回执')
  const trace = await json('/api/scrape?action=job-trace&jobId=' + queued.jobId, 200)
  assert.deepEqual(trace.events.map(event => event.phase), ['queued','claimed','directory','finished'])
  const search = await json('/api/chapters/search?' + new URLSearchParams({ novelId: bookId, q: '银潮渡口' }), 200)
  assert.equal(search.items.length, 1)
  assert.match((await json('/api/chapters/' + search.items[0].chapterId, 200)).chapter.revision, /^r\d+$/)

  const writing = await json('/api/ai/writing/chapter', 202, {
    novelId: bookId, title: '雾港的灯', instruction: '描写人物为次日出航做准备', afterChapterId: null, operationId: 'release-fixture-writing',
  })
  await terminal(async () => (await json('/api/ai/tasks/' + writing.taskId, 200)).task, '创作')
  const generated = await json('/api/ai/tasks/' + writing.taskId + '/generations', 200)
  assert.equal(generated.items.length, 1)
  const published = await json('/api/ai/writing/drafts/' + generated.items[0].id + '/publish', 200,
    { title: '雾港的灯', expectedTailId: search.items[0].chapterId })
  token = ''
  assert.match((await json('/api/chapters/' + published.chapter.id, 200)).chapter.content, /雾港铜灯/)
  const reader = await fetch(base + '/read/' + bookId + '/' + published.chapter.id, { signal: AbortSignal.timeout(5000) })
  assert.equal(reader.status, 200)
  assert.match(reader.headers.get('content-type') || '', /^text\/html/i)
  console.log('隔离发布包业务验收通过（旧库升级、追更入库与正文检索、生成草稿发布与匿名读取）')
}
