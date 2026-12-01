import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { editImage, generateImage } from './image'

const envKeys = ['AI_IMAGE_BASE_URL', 'AI_IMAGE_API_KEY', 'AI_IMAGE_MODEL'] as const
const previousEnv = new Map<string, string | undefined>()
const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

beforeEach(() => {
  for (const key of envKeys) previousEnv.set(key, process.env[key])
  process.env.AI_IMAGE_BASE_URL = 'https://closed-image.test/v1'
  process.env.AI_IMAGE_API_KEY = 'mock-key'
  process.env.AI_IMAGE_MODEL = 'mock-image'
})

afterEach(() => {
  vi.unstubAllGlobals()
  for (const key of envKeys) {
    const value = previousEnv.get(key)
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

describe('closed-network image client and refusal handling', () => {
  it('reads image billing from the same gateway using its response request ID', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        if (String(input).endsWith('/api/status')) return Response.json({ success: true, data: { quota_per_unit: 500000, quota_display_type: 'USD' } })
        if (String(input).endsWith('/api/log/token')) return Response.json({ success: true, data: [{ request_id: 'image-bill', type: 2, quota: 4 }] })
        return Response.json({ data: [{ b64_json: pngB64 }] }, { headers: { 'x-oneapi-request-id': 'image-bill' } })
      }),
    )
    expect(await generateImage({ prompt: 'safe test prompt' })).toMatchObject({
      cost: 0.000008,
      costReported: true,
      costSource: 'newapi-log',
      upstreamRequestId: 'image-bill',
    })
  })
  it('uses upstream usage.cost before the legacy top-level cost', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              data: [{ b64_json: pngB64 }],
              usage: { cost: '0.00321' },
              cost: 9,
            }),
            { headers: { 'Content-Type': 'application/json' } },
          ),
      ),
    )
    expect((await generateImage({ prompt: 'safe test prompt' })).cost).toBe(0.00321)
  })

  it('retains exact edit billing when the gateway returns no usable image', async () => {
    const fetchMock = vi.fn(async (input: unknown) => {
      if (String(input).endsWith('/api/status')) return Response.json({ success: true, data: { quota_per_unit: 500000, quota_display_type: 'USD' } })
      if (String(input).endsWith('/api/log/token')) return Response.json({ success: true, data: [{ request_id: 'edit-bill', type: 2, quota: 10 }] })
      return Response.json({ usage: { prompt_tokens: 9 } }, { headers: { 'x-oneapi-request-id': 'edit-bill' } })
    })
    vi.stubGlobal('fetch', fetchMock)
    const onIncomplete = vi.fn()
    const image = Buffer.from(pngB64, 'base64')
    await expect(editImage({ prompt: 'safe test edit', image, mask: image, onIncomplete })).rejects.toMatchObject({ code: 'invalid' })
    expect(onIncomplete).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ promptTokens: 9, cost: 0.00002,
      costReported: true, upstreamRequestId: 'edit-bill' }))
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/images/edits'))).toHaveLength(1)
  })
  it('maps structured image refusal without retrying or decoding a candidate', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { code: 'policy_violation', message: 'blocked image' } }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        }),
    )
    vi.stubGlobal('fetch', fetchMock)
    await expect(generateImage({ prompt: 'safe test prompt' })).rejects.toMatchObject({ code: 'invalid', status: 422 })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('checks refusal fields even when the HTTP status is successful', async () => {
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ refusal: 'content policy' }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    )
    vi.stubGlobal('fetch', fetchMock)
    await expect(generateImage({ prompt: 'safe test prompt' })).rejects.toMatchObject({ code: 'invalid', status: 422 })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('decodes a successful mock image while preserving the request contract', async () => {
    const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>
      expect(body.n).toBe(1)
      expect(body.response_format).toBe('b64_json')
      return new Response(JSON.stringify({ model: 'mock-image', data: [{ b64_json: pngB64 }], cost: '0.01' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    const result = await generateImage({ prompt: 'safe test prompt', size: '1024x1536' })
    expect(result.data.byteLength).toBeGreaterThan(0)
    expect(result.model).toBe('mock-image')
    expect(result.cost).toBe(0.01)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
