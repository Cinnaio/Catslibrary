import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import sharp from 'sharp'
import { createTestDb, type TestDb } from '../../test/db'
import { first } from '../../db/query'
import { deleteCoverCandidate, storeCoverCandidate } from '../covers'
import { editCoverCandidate, inspectCoverImages, letterCoverCandidate, renderCoverLettering, verifiedCoverExcerpt } from './cover-workspace'
import { callEditorialModel } from './editorial-call'
import { editImage } from './image'

vi.mock('./editorial-call', async original => ({ ...await original<typeof import('./editorial-call')>(), callEditorialModel: vi.fn() }))
vi.mock('./image', async original => ({ ...await original<typeof import('./image')>(), editImage: vi.fn() }))

const solid = (background: string) => sharp({ create: { width: 240, height: 360, channels: 3, background } }).png().toBuffer()
let t: TestDb, base: Buffer, candidateId: string
beforeAll(async () => {
  t = await createTestDb(); await t.applyMigrations()
  await t.db.query("INSERT INTO novels(id,title,created_at,updated_at) VALUES('book','纸月亮',1,1),('other','另一本书',1,1)")
  await t.db.query("INSERT INTO chapters(id,novel_id,title,content,sort_order,created_at) VALUES('opening','book','第一章','台阶上放着空鸟笼。',1,1)")
  base = await solid('#1e293b')
  candidateId = await storeCoverCandidate(t.db, { novelId: 'book', data: base, contentType: 'image/png' })
})
afterAll(async () => { await t?.close() })

it('verifies the exact source against the currently selected novel', async () => {
  const excerpt = { chapterId: 'opening', quote: '台阶上放着空鸟笼。' }
  await expect(verifiedCoverExcerpt(t.db, 'book', excerpt)).resolves.toEqual(excerpt)
  await expect(verifiedCoverExcerpt(t.db, 'other', excerpt)).rejects.toMatchObject({ status: 409 })
  await expect(verifiedCoverExcerpt(t.db, 'book', { ...excerpt, quote: '台阶上放着别的东西。' })).rejects.toMatchObject({ status: 409 })
})

it('renders real CJK typography and preserves its base for further edits', async () => {
  const fields = { title: '一封写给夜雨的长长的信', author: '纸月亮', layout: 'bottom', style: 'bold', ink: 'light', size: 100 } as const
  const rendered = await renderCoverLettering(base, fields)
  expect(await sharp(rendered).metadata()).toMatchObject({ width: 240, height: 360, format: 'webp' })
  expect(await sharp(rendered).raw().toBuffer()).not.toEqual(await sharp(base).raw().toBuffer())
  const compact = { ...fields, title: '纸月亮', author: '' }
  expect(await renderCoverLettering(base, { ...compact, size: 65 })).not.toEqual(await renderCoverLettering(base, { ...compact, size: 145 }))
  expect(await letterCoverCandidate(t.db, 'book', candidateId, fields, false)).toMatchObject({ thumbnailUrl: expect.stringMatching(/^data:image\/webp;base64,/) })
  const result = await letterCoverCandidate(t.db, 'book', candidateId, fields, true) as { candidateId: string }
  const edited = await letterCoverCandidate(t.db, 'book', result.candidateId, { ...fields, title: '改过的书名' }, true) as { candidateId: string }
  const saved = await first<{ metadata: string }>(t.db, 'SELECT metadata FROM ai_cover_candidates WHERE id=$1', [edited.candidateId])
  expect(JSON.parse(saved!.metadata)).toMatchObject({ letteringBaseId: candidateId, lettering: { title: '改过的书名' } })
  await expect(deleteCoverCandidate(t.db, candidateId)).rejects.toMatchObject({ status: 409 })
})

it('sends the actual candidate image and preserves original pixels outside the edited area', async () => {
  vi.mocked(callEditorialModel).mockResolvedValueOnce('主体清楚。')
  expect(await inspectCoverImages(t.db, 'author', 'book', [candidateId], '书架上能辨认吗')).toMatchObject({ review: '主体清楚。' })
  expect(vi.mocked(callEditorialModel).mock.calls[0]?.[4]?.content).toContainEqual({ type: 'image_url', image_url: { url: expect.stringMatching(/^data:image\/jpeg;base64,/) } })
  const edited = await solid('#9a3412')
  vi.mocked(editImage).mockResolvedValueOnce({ data: edited, contentType: 'image/png', model: 'stub', cost: 0 })
  const result = await editCoverCandidate(t.db, 'author', 'book', candidateId, { x: .25, y: .25, width: .5, height: .5 }, '修改框内的颜色')
  const mask = vi.mocked(editImage).mock.calls[0]![0].mask
  const alpha = await sharp(mask).extractChannel('alpha').raw().toBuffer()
  expect(alpha[0]).toBe(255)
  expect(alpha[180 * 240 + 120]).toBe(0)
  const stored = await first<{ data: Buffer }>(t.db, 'SELECT data FROM ai_cover_candidates WHERE id=$1', [result.candidateId])
  const pixels = await sharp(stored!.data).removeAlpha().raw().toBuffer()
  expect([...pixels.subarray(0, 3)]).toEqual([30, 41, 59])
  expect([...pixels.subarray((180 * 240 + 120) * 3, (180 * 240 + 120) * 3 + 3)]).toEqual([154, 52, 18])
})
