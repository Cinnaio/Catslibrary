import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import sharp from 'sharp'
import { createTestDb, type TestDb } from '../../test/db'
import { first } from '../../db/query'
import { adoptCoverCandidate, deleteCoverCandidate, getStoredCover, readCoverCandidate, storeCoverCandidate } from '../covers'
import { moveCandidateMedia, removeUnreferencedMedia } from '../media-storage'
import { editCoverCandidate, inspectCoverImages, letterCoverCandidate, renderCoverLettering, verifiedCoverExcerpt } from './cover-workspace'
import { dispatchEditorialModel } from './editorial-call'
import { editImage } from './image'
import { AiError } from './client'
import { listProviderCalls, runTrackedProviderCall } from './provider-call-journal'

vi.mock('./editorial-call', async original => ({ ...await original<typeof import('./editorial-call')>(), dispatchEditorialModel: vi.fn() }))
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
  vi.mocked(dispatchEditorialModel).mockResolvedValueOnce({ text: '主体清楚。', model: 'vision', promptTokens: 1, completionTokens: 2, cost: 0, finishReason: 'stop' })
  expect(await inspectCoverImages(t.db, 'author', 'book', [candidateId], '书架上能辨认吗')).toMatchObject({ review: '主体清楚。' })
  expect(vi.mocked(dispatchEditorialModel).mock.calls[0]?.[2]?.content).toContainEqual({ type: 'image_url', image_url: { url: expect.stringMatching(/^data:image\/jpeg;base64,/) } })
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

it('retries a saved provider response locally and keeps unknown outcomes blocked', async () => {
  const scope = { userId: 'author', novelId: 'book', generationType: 'cover', operation: 'cover_edit' as const,
    operationKey: 'atomic-recovery', model: 'test', provider: 'test.example', payload: { candidateId } }
  const dispatch = vi.fn().mockResolvedValue({ values: { ok: true }, bytes: base, usage: {
    promptTokens: 1, completionTokens: 2, model: 'test', costMillicents: .5, costReported: true,
  } })
  const save = vi.fn().mockRejectedValueOnce(new Error('temporary save failure')).mockResolvedValue({ candidateId })
  await expect(runTrackedProviderCall(t.db, scope, dispatch, save)).rejects.toThrow('temporary save failure')
  expect(await listProviderCalls(t.db, 'author', 'book')).toContainEqual(expect.objectContaining({ operationKey: scope.operationKey,
    status: 'received', nextAction: 'retry_local_save', costMillicents: .5 }))
  const receipt = await runTrackedProviderCall(t.db, scope, dispatch, save)
  expect(await runTrackedProviderCall(t.db, scope, dispatch, save)).toEqual(receipt)
  expect(dispatch).toHaveBeenCalledTimes(1)
  expect(save).toHaveBeenCalledTimes(2)
  expect(await first(t.db, 'SELECT COUNT(*)::int AS total FROM ai_usage WHERE id=$1', [receipt.callId])).toMatchObject({ total: 1 })
  const timeout = vi.fn().mockRejectedValue(new AiError('timeout', 'fixture timeout', 504))
  const uncertain = { ...scope, operationKey: 'unknown-outcome' }
  for (let attempt = 0; attempt < 2; attempt++)
    await expect(runTrackedProviderCall(t.db, uncertain, timeout, save)).rejects.toThrow('结果待确认')
  expect(timeout).toHaveBeenCalledTimes(1)
  expect(await listProviderCalls(t.db, 'author', 'book')).toContainEqual(expect.objectContaining({ status: 'uncertain', costMillicents: null }))

  const preflight = { ...scope, operationKey: 'before-dispatch', signal: AbortSignal.abort() }
  await expect(runTrackedProviderCall(t.db, preflight, dispatch, save)).rejects.toThrow('尚未发送')
  expect(await listProviderCalls(t.db, 'author', 'book')).toContainEqual(expect.objectContaining({ status: 'not_sent', dispatchAttempts: 0 }))
  await expect(runTrackedProviderCall(t.db, { ...preflight, signal: undefined }, dispatch, save)).resolves.toMatchObject({ candidateId })
  expect(dispatch).toHaveBeenCalledTimes(2)
})

it('shares selected originals while preserving the book boundary, adoption and rollback to inline storage', async () => {
  const data = await solid('#a15371')
  vi.stubEnv('CATSLIBRARY_COVER_MEDIA', 'shared')
  try {
    const make = () => storeCoverCandidate(t.db, { novelId: 'book', data, contentType: 'image/png' })
    const firstId = await make()
    const secondId = await make()
    expect(await first(t.db, 'SELECT count(*)::int AS count FROM media_blobs')).toMatchObject({ count: 1 })
    expect(await readCoverCandidate(t.db, 'other', firstId)).toBeUndefined()
    expect(Buffer.from((await readCoverCandidate(t.db, 'book', firstId))!.data)).toEqual(data)
    await adoptCoverCandidate(t.db, firstId, { actorId: 'author' })
    expect(Buffer.from((await getStoredCover(t.db, 'book'))!.data as Uint8Array)).toEqual(data)
    const future = Date.now() + 8 * 86400_000
    expect(await removeUnreferencedMedia(t.db, future)).toBe(0)
    expect(await moveCandidateMedia(t.db, 'materialize', 100)).toMatchObject({ moved: 1 })
    const inline = await first<{ data: Uint8Array; media_sha256: string | null }>(t.db,
      'SELECT data,media_sha256 FROM ai_cover_candidates WHERE id=$1', [secondId])
    expect(inline?.media_sha256).toBeNull()
    expect(Buffer.from(inline!.data)).toEqual(data)
    expect(await removeUnreferencedMedia(t.db, future)).toBe(1)
    await moveCandidateMedia(t.db, 'deduplicate', 100)
    expect(await first(t.db, 'SELECT data IS NULL AND media_sha256 IS NOT NULL AS shared FROM ai_cover_candidates WHERE id=$1', [secondId]))
      .toMatchObject({ shared: true })
    expect(Buffer.from((await readCoverCandidate(t.db, 'book', secondId))!.data)).toEqual(data)
  } finally {
    vi.unstubAllEnvs()
  }
})
