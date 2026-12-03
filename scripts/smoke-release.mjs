import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const root = resolve(process.argv[2] || '')
if (!process.argv[2]) throw new Error('用法：node scripts/smoke-release.mjs <发布目录>')
const info = JSON.parse(await readFile(join(root, 'api/dist/release.json'), 'utf8'))
const businessRequested = process.env.RELEASE_SMOKE_BUSINESS === '1'
const supportsBusiness = info.migrations.some(migration => migration.version === 112)
const business = businessRequested && supportsBusiness ? await import('./smoke-release-business.mjs') : undefined
if (businessRequested && !supportsBusiness) console.log('历史发布包未包含追更追踪迁移，执行基础发布冒烟')
if (business) await business.seedReleaseBusinessFixture(root, process.env.RELEASE_SMOKE_DATABASE_URL || '')
const temporary = await mkdtemp(join(tmpdir(), 'catslibrary-release-smoke-'))
const listener = createServer()
listener.listen(0, '127.0.0.1')
await once(listener, 'listening')
const port = listener.address().port
await new Promise(resolveClose => listener.close(resolveClose))
const env = {}
for (const name of ['PATH', 'SystemRoot', 'TEMP', 'TMP', 'HOME']) if (process.env[name]) env[name] = process.env[name]
Object.assign(env, {
  NODE_ENV: 'production', PORT: String(port), ENV_FILE: join(temporary, '.env'), RUNTIME_CONFIG_DIR: temporary,
  BACKUP_CONFIG_FILE: join(temporary, 'backups.json'), MAIL_CONFIG_FILE: join(temporary, 'mail.json'), MAIL_SECURITY_CONFIG_FILE: join(temporary, 'mail-security.json'),
  DATABASE_URL: process.env.RELEASE_SMOKE_DATABASE_URL || '',
})
const args = [join(root, 'api/dist/index.js')]
if (business) {
  Object.assign(env, { CATSLIBRARY_RELEASE_FIXTURE: '1', AI_TEXT_BASE_URL: 'https://model-release.invalid/v1',
    AI_TEXT_API_KEY: 'release-fixture-key', AI_TEXT_MODEL: 'release-fixture' })
  args.unshift('--import', new URL('./smoke-release-fixtures.mjs', import.meta.url).href)
}
const child = spawn(join(root, info.executable), args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] })
const stopped = new Promise(resolveStop => { child.once('exit', resolveStop); child.once('error', resolveStop) })
const running = () => Boolean(child.pid) && child.exitCode === null && child.signalCode === null
let output = ''
child.stdout.on('data', data => { output = (output + data).slice(-12000) })
child.stderr.on('data', data => { output = (output + data).slice(-12000) })
let spawnError
child.on('error', error => { spawnError = error })
const base = `http://127.0.0.1:${port}`
const get = path => fetch(base + path, { signal: AbortSignal.timeout(3000) })
try {
  let health
  const deadline = Date.now() + 45000
  for (let i = 0; i < 150 && Date.now() < deadline; i++) {
    if (spawnError) throw spawnError
    if (!running()) throw new Error(`隔离发布包提前退出: ${output}`)
    try { health = await get('/api/health'); if (health.ok) break } catch { /* 等待本次独立进程启动。 */ }
    await delay(200)
  }
  assert.equal(health?.status, 200, output)
  assert.equal((await health.json()).release, info.releaseSha)
  const ready = await get('/api/ready'), state = await ready.json()
  assert.equal(state.release, info.releaseSha)
  assert.equal(state.version, info.apiVersion)
  assert.equal(ready.status, env.DATABASE_URL ? 200 : 503)
  assert.equal(state.ready, Boolean(env.DATABASE_URL))
  const home = await get('/')
  assert.equal(home.status, 200)
  const html = await home.text()
  const entry = html.match(/(?:src|href)="(\/assets\/[^"?]+\.js)"/)?.[1]
  assert.ok(entry, '首页须引用真实构建的入口资源')
  assert.equal((await get(entry)).status, 200)
  // Installed iOS versions verify these exact SHA-256 values in FontStore.swift.
  const fonts = {
    'NotoSerifSC-Regular.otf': 'b328106fab689870861986818ecdc94826059ec80ff8e552053a34c16f7c7b71',
    'NotoSerifSC-Bold.otf': 'b265e5b787f9386e809c90b5cb69c83211e86e562d0c0cc78f188973cf1e8406',
  }
  for (const [file, checksum] of Object.entries(fonts)) {
    const font = await get(`/fonts/${file}`)
    assert.equal(font.status, 200, file)
    assert.equal(font.headers.get('Content-Type'), 'font/otf', file)
    assert.equal(createHash('sha256').update(Buffer.from(await font.arrayBuffer())).digest('hex'), checksum, file)
  }
  const license = await get('/fonts/LICENSE-OFL.txt')
  assert.equal(license.status, 200)
  assert.match(await license.text(), /SIL OPEN FONT LICENSE/i)
  const missingFont = await get('/fonts/missing.otf')
  assert.equal(missingFont.status, 404)
  assert.doesNotMatch(missingFont.headers.get('Content-Type') ?? '', /^text\/html/i)
  assert.equal((await get('/api/novels?limit=1')).status, env.DATABASE_URL ? 200 : 503)
  console.log(`隔离发布包启动、版本、页面、iOS 字体下载与业务就绪检查通过 (${env.DATABASE_URL ? 'PostgreSQL' : '未配置数据库明确返回 503'})`)
  if (business) await business.checkReleaseBusiness(base)
} finally {
  if (running()) {
    child.kill('SIGTERM')
    await Promise.race([stopped, delay(3000, undefined, { ref: false })])
    if (running()) { child.kill('SIGKILL'); await stopped }
  }
  await rm(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
