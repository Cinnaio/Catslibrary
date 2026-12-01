import { afterEach, expect, it, vi } from 'vitest'
import { aiApi } from './api'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function mockStream() {
  let signal: AbortSignal | undefined
  let writer: ReadableStreamDefaultController<Uint8Array>
  const stream = new ReadableStream<Uint8Array>({ start: controller => { writer = controller } })
  vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
    signal = init?.signal ?? undefined
    signal?.addEventListener('abort', () => writer.error(signal?.reason), { once: true })
    return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
  }))
  return {
    send(event: unknown) { writer.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)) },
    isAborted: () => signal?.aborted,
  }
}

it('keeps a live graph stream past the original request deadline', async () => {
  vi.useFakeTimers()
  const stream = mockStream()
  const response = aiApi.writing.generateStoryGraph('book')
  await vi.advanceTimersByTimeAsync(100_000)
  stream.send({ type: 'heartbeat' })
  await vi.advanceTimersByTimeAsync(100_000)
  expect(stream.isAborted()).toBe(false)
  stream.send({ type: 'result', status: 200, data: { status: 'ready' } })
  await expect(response).resolves.toEqual({ status: 'ready' })
  await vi.advanceTimersByTimeAsync(180_000)
  expect(stream.isAborted()).toBe(false)
})

it('times out a stalled graph stream 180 seconds after its last heartbeat', async () => {
  vi.useFakeTimers()
  const stream = mockStream()
  const failure = expect(aiApi.writing.generateStoryGraph('book')).rejects.toMatchObject({ status: 504 })
  await vi.advanceTimersByTimeAsync(100_000)
  stream.send({ type: 'heartbeat' })
  await vi.advanceTimersByTimeAsync(179_000)
  expect(stream.isAborted()).toBe(false)
  await vi.advanceTimersByTimeAsync(1_000)
  await failure
  expect(stream.isAborted()).toBe(true)
})
