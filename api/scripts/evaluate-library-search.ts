// Deterministic synthetic data only. No configured DB, API provider or filesystem corpus.
import assert from 'node:assert/strict'
import { createTestDb } from '../src/test/db'
import { indexStatus, manageIndex, runLibraryIndexBatch } from '../src/services/ai/library-index'
import { searchLibrary } from '../src/services/ai/library-search'
const checks = [
  ['character', '很冷淡但又舍不得走，嘴硬', '阮霜面无表情。她亦步亦趋，拽住他的衣角。“别误会，才不是来送你的。”'],
  ['relationship', '师徒争吵后和解', '师父摔门，学徒守在门口。天亮了，两人握手言和。'],
  ['plot', '意外中的救援', '绳索忽然断了，女孩失足落水。水手跳进水里，将她拉上岸。'],
  ['mood', '温馨日常中有点悲伤', '晚饭热腾腾，窗纸上有一团暖黄的光。灶台边的空椅上落了厚厚的灰。'],
  ['style', '短句，对白为主，多用问句', '“真的？”“嗯。”“几点？”“六点。”“你去？”“去。”'],
  ['exact', '隔着河岸的第七声钟响', '陆禾听到隔着河岸的第七声钟响，船开了。'],
] as const
let seed = 127
function pick(items: string[]) {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
  return items[Math.floor((seed / 4294967296) * items.length)]!
}
const places = '河滩 堤坝 河岸 村口 南市 仓房 山路 西岭 北坡 货栈 水塔 回廊'.split(' ')
const objects = '木箱 门牌 草绳 旧衣 麻袋 绸缎 皮尺 信封 相册 图纸 铅笔 腊梅'.split(' ')
const actors = '李千 陆舟 林川 阮七 船工 店主 行人 伙计 邮差 画师 少年 师爷'.split(' ')
const verbs = '搬到 送往 移到 放到 丢在 堆在 寄往 带到 运到 留在'.split(' ')
function chapter(index: number) {
  const lead = checks[index]?.[2] ?? ''
  let text = lead
  while (text.length < 2100)
    text +=
      pick(actors) + '把' + pick(objects) + pick(verbs) + pick(places) + '，再从' + pick(places) + '带回' + pick(actors) + '放在那里的' + pick(objects) + '。'
  return text
}
async function main() {
  const t = await createTestDb()
  try {
    await t.applyMigrations()
    const db = t.db
    const access = { userId: 'fixture', restricted: false }
    const books = 16,
      chapters = 320
    await db.query("INSERT INTO novels(id,title,created_at,updated_at) SELECT 'n'||i,'河湾'||i,1,1 FROM generate_series(0,15) i")
    const corpus = Array.from({ length: chapters }, (_, i) => chapter(i))
    await db.query(
      `INSERT INTO chapters(id,novel_id,title,content,sort_order,created_at)
  SELECT 'c'||(i-1),'n'||((i-1)%16),'节'||i,body,i,1 FROM unnest($1::text[]) WITH ORDINALITY AS c(body,i)`,
      [corpus],
    )
    const before = await indexStatus(db, true)
    await manageIndex(db, 'start')
    const start = performance.now()
    const timings: number[] = []
    for (let j = 0; j <= chapters; j++) {
      const tick = performance.now()
      if (!(await runLibraryIndexBatch(db))) break
      timings.push(performance.now() - tick)
    }
    const buildMs = Math.round(performance.now() - start)
    const after = await indexStatus(db, true)
    assert.equal(after.indexed, chapters)
    const measurements: number[] = []
    const output = []
    for (const [idx, [facet, query]] of checks.entries()) {
      const exact = await searchLibrary(db, access, { facet: 'exact', query })
      let top: string | undefined
      for (let n = 0; n < 5; n++) {
        const begin = performance.now()
        const data = await searchLibrary(db, access, { facet, query })
        measurements.push(performance.now() - begin)
        top = data.hits[0]?.chapterId
      }
      output.push({ facet, query, exact: exact.hits.length, top, wanted: 'c' + idx })
    }
    const broad: number[] = []
    for (let rep = 0; rep < 5; rep++) {
      const begin = performance.now()
      const page = await searchLibrary(db, access, { facet: 'exact', query: '带回' })
      broad.push(performance.now() - begin)
      assert.equal(page.limited, true)
      assert.equal(page.hits.length, 12)
      assert.ok(page.hits.every((hit) => hit.excerpt.includes('带回')))
    }
    await db.query("UPDATE chapters SET content='布谷声里。' WHERE id='c1'")
    const queued = (await indexStatus(db, true)).queued
    assert.equal(queued, 1)
    assert.equal(await runLibraryIndexBatch(db), 1)
    assert.equal((await searchLibrary(db, access, { facet: 'exact', query: '布谷声里' })).hits[0]?.chapterId, 'c1')
    function stats(ms: number[]) {
      ms.sort((a, b) => a - b)
      const at = (q: number) => Number(ms[Math.ceil(ms.length * q) - 1]!.toFixed(2))
      return { n: ms.length, p50: at(0.5), p95: at(0.95) }
    }
    console.log(
      JSON.stringify(
        {
          books,
          chapters,
          sourceBytes: Buffer.byteLength(corpus.join('')),
          passages: after.passages,
          emptyBytes: before.bytes,
          totalBytes: after.bytes,
          buildMs,
          batchMs: stats(timings),
          searchMs: stats(measurements),
          broadMs: stats(broad),
          queued,
          output,
        },
        null,
        2,
      ),
    )
    assert.ok(output.every((row) => row.top === row.wanted && row.exact === Number(row.facet === 'exact')))
  } finally {
    await t.close()
  }
}
void main()
