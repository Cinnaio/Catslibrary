import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { outboundFetch } from '../outbound-fetch'
import { AiError, chat, chatStream, type AiResponseFormat } from './client'

const envKeys = ['AI_TEXT_BASE_URL', 'AI_TEXT_API_KEY', 'AI_TEXT_MODEL'] as const
const previousEnv = new Map<string, string | undefined>()

beforeEach(() => {
  for (const key of envKeys) previousEnv.set(key, process.env[key])
  process.env.AI_TEXT_BASE_URL = 'https://closed.test/v1'
  process.env.AI_TEXT_API_KEY = 'mock-key'
  process.env.AI_TEXT_MODEL = 'mock-text'
})

afterEach(() => {
  vi.unstubAllGlobals()
  for (const key of envKeys) {
    const value = previousEnv.get(key)
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

const messages = [{ role: 'user' as const, content: '测试' }]

describe('streaming tools and compatibility', () => {
  it.each([false, true])('sends explicit JSON contracts without changing reasoning defaults (stream=%s)', async stream => {
    const formats: AiResponseFormat[] = [{ type: 'json_object' }, { type: 'json_schema', json_schema: { name: 'test', strict: true, schema: { type: 'object', properties: {}, required: [], additionalProperties: false } } }]
    const mock = vi.fn(async () => Response.json({ choices: [{ message: { content: '{}' }, finish_reason: 'stop' }] }))
    vi.stubGlobal('fetch', mock)
    for (const responseFormat of formats) {
      await chat({ messages, stream, responseFormat, maxAttempts: 1 })
      const payload = JSON.parse(String((mock.mock.calls as unknown as [unknown, RequestInit][]).at(-1)![1].body))
      expect(payload.response_format).toEqual(responseFormat)
      expect(payload).not.toHaveProperty('thinking')
    }
    await chat({ messages, stream })
    expect(JSON.parse(String((mock.mock.calls as unknown as [unknown, RequestInit][]).at(-1)![1].body))).not.toHaveProperty('response_format')
  })
  it('never silently drops a rejected schema or retries it', async () => {
    const mock = vi.fn(async () => Response.json({ error: { message: 'response_format json_schema not supported' } }, { status: 400 }))
    vi.stubGlobal('fetch', mock)
    await expect(chat({ messages, responseFormat: { type: 'json_object' }, maxAttempts: 1 })).rejects.toMatchObject({ status: 400 })
    expect(mock).toHaveBeenCalledTimes(1)
  })
  const tools = [{ type: 'function' as const, function: { name: 'read_context', description: 'read', parameters: { type: 'object' } } }]
  const rejected = (param: string) => Response.json({ error: { code: 'unsupported_parameter', param } }, { status: 400 })
  it.each([true, false])('drops only the explicitly rejected parallel flag (stream=%s)', async stream => {
    const mock = vi.fn().mockResolvedValueOnce(rejected('parallel_tool_calls'))
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: '完成' }, finishReason: 'stop' }] }))
    vi.stubGlobal('fetch', mock)
    const onRequestAttempt = vi.fn()
    expect(await chat({ messages, tools, stream, maxAttempts: 1, onRequestAttempt })).toMatchObject({ text: '完成', finishReason: 'stop' })
    const [first, second] = mock.mock.calls.map(call => JSON.parse(call[1].body))
    expect(second).not.toHaveProperty('parallel_tool_calls')
    expect(first).toEqual({ ...second, parallel_tool_calls: false })
    expect(onRequestAttempt).toHaveBeenCalledTimes(2)
  })
  it.each(['temperature', 'parallel_tool_calls'])('limits parameter recovery for %s', async param => {
    const mock = vi.fn(async () => rejected(param))
    vi.stubGlobal('fetch', mock)
    await expect(chat({ messages, tools, maxAttempts: 1 })).rejects.toThrow()
    expect(mock).toHaveBeenCalledTimes(param === 'temperature' ? 1 : 2)
  })
  it.each(['', '正文'])('uses a final SSE message only for missing text deltas (%s)', async content => {
    const chunks = [{ delta: { content, reasoning_content: '内部推理' } }, { message: { content: '完整正文' }, finish_reason: 'stop' }]
    const body = chunks.map(choice => 'data: ' + JSON.stringify({ choices: [choice] }) + '\n\n').join('') + 'data: [DONE]\n\n'
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } })))
    const onDelta = vi.fn()
    expect((await chat({ messages, onDelta })).text).toBe(content || '完整正文')
    expect(onDelta).toHaveBeenCalledTimes(1)
    expect(onDelta).toHaveBeenCalledWith(content || '完整正文')
  })
  it.each([false, true])('explicitly disables further tools for a final text request (stream=%s)', async stream => {
    const mock = vi.fn(async () => Response.json({ choices: [{ message: { content: '最终报告' }, finish_reason: 'stop' }] }))
    vi.stubGlobal('fetch', mock)
    await chat({ messages, stream, toolChoice: 'none', maxAttempts: 1 })
    expect(JSON.parse(String((mock.mock.calls as unknown as [unknown, RequestInit][])[0]![1].body))).toMatchObject({ tool_choice: 'none' })
    expect(mock).toHaveBeenCalledTimes(1)
  })
  it.each([false, true])('preserves unexpected tool calls for audited callers even without request tools (stream=%s)', async stream => {
    const calls = [{ id: 'unexpected', type: 'function', function: { name: 'read_context', arguments: '{}' } }]
    const mock = vi.fn(async () => Response.json({ choices: [{ message: { content: null, tool_calls: calls }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 41 } }))
    vi.stubGlobal('fetch', mock)
    expect(await chat({ messages, stream, maxAttempts: 1, returnIncompleteResult: true })).toMatchObject({ text: '', toolCalls: calls, finishReason: 'stop', completionTokens: 41 })
    expect(mock).toHaveBeenCalledTimes(1)
  })
  it('does not replay an accepted request when reading legacy JSON times out', async () => {
    const fetchMock = vi.fn(async () => new Response(new ReadableStream({ start(controller) { controller.error(new DOMException('body timeout', 'TimeoutError')) } }), { headers: { 'content-type': 'application/json' } }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(chat({ messages })).rejects.toMatchObject({ code: 'timeout' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
  it('assembles tool-only fragments by index and retains final usage without leaking arguments as text', async () => {
    const frames = [
      { choices: [{ delta: { reasoning_content: 'private', tool_calls: [{ index: 0, id: 'call_', type: 'function', function: { name: 'read_', arguments: '{"chapter' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: '1', function: { name: 'context', arguments: 'Id":"中🙂"}' } }] }, finish_reason: 'tool_calls' }] },
      { choices: [], usage: { prompt_tokens: 12, completion_tokens: 9 }, cost: 0.00001 },
    ]
    const bytes = new TextEncoder().encode(frames.map((f) => `data: ${JSON.stringify(f)}\r\n\r\n`).join('') + 'data: [DONE]\r\n\r\n')
    const fetchMock = vi.fn(async () => new Response(new ReadableStream({ start(c) { for (let i = 0; i < bytes.length; i += 3) c.enqueue(bytes.slice(i, i + 3)); c.close() } }), { headers: { 'content-type': 'text/event-stream' } }))
    vi.stubGlobal('fetch', fetchMock)
    const delta = vi.fn()
    expect(await chat({ messages, tools, onDelta: delta })).toMatchObject({ text: '', toolCalls: [{ id: 'call_1', type: 'function', function: { name: 'read_context', arguments: '{"chapterId":"中🙂"}' } }], promptTokens: 12, completionTokens: 9, costReported: true, reasoningContent: 'private' })
    expect(delta).not.toHaveBeenCalled()
    expect(JSON.parse(String((fetchMock.mock.calls as unknown as [unknown, RequestInit][])[0]![1].body))).toMatchObject({ stream: true, tools, parallel_tool_calls: false })
  })
  it('falls back only after an explicit unsupported-stream rejection, including maxAttempts one', async () => {
    const mock = vi.fn().mockResolvedValueOnce(Response.json({ error: { message: 'stream is not supported' } }, { status: 400 })).mockResolvedValueOnce(Response.json({ choices: [{ message: { content: '兼容回复' }, finish_reason: 'stop' }] }))
    vi.stubGlobal('fetch', mock)
    const delta = vi.fn()
    const onRequestAttempt = vi.fn().mockResolvedValue(undefined)
    expect(await chat({ messages, maxAttempts: 1, onDelta: delta, onRequestAttempt })).toMatchObject({ text: '兼容回复', streamed: false })
    expect(mock.mock.calls.map((call) => JSON.parse(call[1].body).stream)).toEqual([true, false])
    expect(onRequestAttempt.mock.calls).toEqual(mock.mock.calls.map((call) => [Buffer.byteLength(call[1].body, 'utf8')]))
    expect(delta).toHaveBeenCalledExactlyOnceWith('兼容回复')
  })
  it('does not fall back for unrelated invalid parameters', async () => {
    const mock = vi.fn().mockResolvedValue(Response.json({ error: { message: 'unsupported model' } }, { status: 400 }))
    vi.stubGlobal('fetch', mock)
    await expect(chat({ messages, maxAttempts: 1 })).rejects.toMatchObject({ status: 400 })
    expect(mock).toHaveBeenCalledTimes(1)
  })
  it('honors one attempt for tool orchestration', async () => {
    const mock = vi.fn().mockResolvedValue(new Response('busy', { status: 503 }))
    vi.stubGlobal('fetch', mock)
    await expect(chat({ messages, tools, maxAttempts: 1 })).rejects.toMatchObject({ status: 503 })
    expect(mock).toHaveBeenCalledTimes(1)
  })
  it('records received usage once on interruption and never accepts or replays partial tools', async () => {
    const mock = vi.fn().mockResolvedValue(new Response('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"x","function":{"name":"read_context","arguments":"{"}}]}}],"usage":{"prompt_tokens":8,"completion_tokens":2}}\n\n', { headers: { 'content-type': 'text/event-stream' } }))
    vi.stubGlobal('fetch', mock)
    const audit = vi.fn().mockResolvedValue(undefined)
    await expect(chat({ messages, tools, onIncomplete: audit })).rejects.toMatchObject({ partialResult: { promptTokens: 8, completionTokens: 2, tokenUsageReported: true, costReported: false, text: '' } })
    expect(audit).toHaveBeenCalledTimes(1)
    expect(mock).toHaveBeenCalledTimes(1)
    expect(audit.mock.calls[0]![0]).not.toHaveProperty('toolCalls')
  })
})

describe('explicit reasoning and stream progress', () => {
  it('preserves JSON fallback usage when the progress callback is cancelled', async () => {
    const fetchMock = vi.fn(async () => Response.json({ choices: [{ message: { content: '部分回复' }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 5 } }))
    vi.stubGlobal('fetch', fetchMock)
    const audit = vi.fn().mockResolvedValue(undefined)
    await expect(chatStream({ messages, onIncomplete: audit }, () => { throw new AiError('cancelled', '已停止', 409) })).rejects.toMatchObject({ code: 'cancelled', partialResult: { text: '', promptTokens: 12, completionTokens: 5, tokenUsageReported: true } })
    expect(audit).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
  it.each([false, true])('distinguishes missing tokens from explicit zero (stream=%s)', async (stream) => {
    for (const usage of [undefined, { prompt_tokens: 0 }, { prompt_tokens: 0, completion_tokens: 0 }]) {
      const data = { choices: [{ message: { content: 'OK' }, delta: { content: 'OK' }, finish_reason: 'stop' }], usage }
      vi.stubGlobal('fetch', vi.fn(async () => stream
        ? new Response(`data: ${JSON.stringify(data)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
        : Response.json(data)))
      const result = stream ? await chatStream({ messages }, () => {}) : await chat({ messages, stream: false })
      expect(result).toMatchObject({ promptTokens: 0, completionTokens: 0, tokenUsageReported: usage?.completion_tokens === 0 })
    }
  })
  it('retains token presence across separate SSE usage frames', async () => {
    const frames = [
      { choices: [{ delta: { content: 'OK' } }], usage: { prompt_tokens: 0 } },
      { choices: [{ finish_reason: 'stop' }], usage: { completion_tokens: 7 } },
      { choices: [], usage: null },
    ]
    vi.stubGlobal('fetch', vi.fn(async () => new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })))
    expect(await chatStream({ messages }, () => {})).toMatchObject({ promptTokens: 0, completionTokens: 7, tokenUsageReported: true })
  })
  it('rejects a cleanly closed connection without a completion marker', async () => {
    const fetchMock = vi.fn(async () => new Response('data: {"choices":[{"delta":{"content":"未完成正文"}}]}\n\n', { headers: { 'content-type': 'text/event-stream' } }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(chatStream({ messages }, () => {})).rejects.toThrow('完成标记前中断')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
  it.each([
    ['inherit', {}], ['disabled', { thinking: { type: 'disabled' }, reasoning_effort: 'none' }],
    ['low', { thinking: { type: 'enabled' }, reasoning_effort: 'low' }],
    ['high', { thinking: { type: 'enabled' }, reasoning_effort: 'high' }],
  ] as const)('sends DeepSeek mode %s in JSON and streaming requests', async (reasoningMode, expected) => {
    process.env.AI_TEXT_MODEL = 'deepseek-flash'
    const fetchMock = vi.fn(async () => Response.json({ choices: [{ message: { content: '正文' } }] }))
    vi.stubGlobal('fetch', fetchMock)
    await chat({ messages, reasoningMode, stream: false })
    await chatStream({ messages, reasoningMode }, () => {})
    for (const call of fetchMock.mock.calls as unknown as [unknown, RequestInit][]) {
      const payload = JSON.parse(String(call[1].body))
      expect(payload).toMatchObject(expected)
      if (reasoningMode === 'inherit') { expect(payload).not.toHaveProperty('thinking'); expect(payload).not.toHaveProperty('reasoning_effort') }
    }
  })
  it('rejects explicit DeepSeek options for unrelated models before sending a paid request', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    await expect(chat({ messages, reasoningMode: 'low' })).rejects.toMatchObject({ code: 'invalid' })
    expect(fetchMock).not.toHaveBeenCalled()
  })
  it('reports only reasoning counts, emits prose separately, and retains final usage', async () => {
    const frames = [
      { choices: [{ delta: { reasoning_content: '私密思考' } }] },
      { choices: [{ delta: { content: '正文' }, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 10, completion_tokens: 20, completion_tokens_details: { reasoning_tokens: 12 } } },
    ]
    vi.stubGlobal('fetch', vi.fn(async () => new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })))
    const progress = vi.fn(), delta = vi.fn()
    expect(await chatStream({ messages, onProgress: progress }, delta)).toMatchObject({ text: '正文', streamed: true, promptTokens: 10, completionTokens: 20, reasoningTokens: 12 })
    expect(progress.mock.calls).toEqual([[{ phase: 'thinking', reasoningCharacters: 4 }], [{ phase: 'writing', reasoningCharacters: 4 }]])
    expect(delta).toHaveBeenCalledExactlyOnceWith('正文')
    expect(JSON.stringify(progress.mock.calls)).not.toContain('私密思考')
  })
  it('does not replay a stream that already emitted reasoning before failing', async () => {
    const encoder = new TextEncoder()
    const fetchMock = vi.fn(async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"reasoning_content":"思考"}}]}\n\n')) },
      pull(controller) { controller.error(new Error('connection lost')) },
    }), { headers: { 'content-type': 'text/event-stream' } }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(chatStream({ messages }, () => {})).rejects.toThrow('connection lost')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
  it('counts the gateway reasoning alias without exposing or replaying it as tool context', async () => {
    const frames = [
      { choices: [{ delta: { reasoning: '私密思考' } }] },
      { choices: [{ delta: { reasoning_content: '继续 ', reasoning: '不能重复统计' } }] },
      { choices: [{ delta: { content: '报告' }, finish_reason: 'stop' }] },
    ]
    vi.stubGlobal('fetch', vi.fn(async () => new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })))
    const progress = vi.fn(), delta = vi.fn()
    const result = await chatStream({ messages, onProgress: progress }, delta)
    expect(result).toMatchObject({ text: '报告', streamed: true })
    expect(result).not.toHaveProperty('reasoningContent')
    expect(progress.mock.calls.at(-1)).toEqual([{ phase: 'writing', reasoningCharacters: 7 }])
    expect(JSON.stringify(progress.mock.calls)).not.toContain('私密思考')
    expect(delta).toHaveBeenCalledExactlyOnceWith('报告')
  })
  it('retains thought-only truncated usage for archive validation', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('data: {"choices":[{"delta":{"reasoning_content":"思考"},"finish_reason":"length"}],"usage":{"completion_tokens":50,"completion_tokens_details":{"reasoning_tokens":50}}}\n\n', { headers: { 'content-type': 'text/event-stream' } })))
    expect(await chatStream({ messages, returnIncompleteResult: true }, () => {})).toMatchObject({ text: '', finishReason: 'length', completionTokens: 50, reasoningTokens: 50 })
  })
})

describe('timeout retry policy', () => {
  it('keeps timeout retries enabled for existing callers', async () => {
    vi.useFakeTimers()
    try {
      const fetchMock = vi.fn(async () => { throw new DOMException('timeout', 'TimeoutError') })
      vi.stubGlobal('fetch', fetchMock)
      const verdict = expect(chat({ messages })).rejects.toMatchObject({ code: 'timeout' })
      await vi.runAllTimersAsync()
      await verdict
      expect(fetchMock).toHaveBeenCalledTimes(3)
    } finally { vi.useRealTimers() }
  })

  it.each([408, 504])('does not replay HTTP %s when timeout retries are disabled', async (status) => {
    vi.useFakeTimers()
    try {
      const fetchMock = vi.fn(async () => new Response('timeout', { status }))
      vi.stubGlobal('fetch', fetchMock)
      const verdict = expect(chat({ messages, retryOnTimeout: false })).rejects.toMatchObject({ code: 'upstream', status })
      await vi.runAllTimersAsync()
      await verdict
      expect(fetchMock).toHaveBeenCalledTimes(1)
    } finally { vi.useRealTimers() }
  })

  it.each([false, true])('does not replay a timed-out request when the caller opts out (stream=%s)', async (stream) => {
    vi.useFakeTimers()
    try {
      const fetchMock = vi.fn(async () => { throw new DOMException('timeout', 'TimeoutError') })
      vi.stubGlobal('fetch', fetchMock)
      const options = { messages, retryOnTimeout: false } as Parameters<typeof chat>[0]
      const result = stream ? chatStream(options, () => {}) : chat({ ...options, stream: false })
      const verdict = expect(result).rejects.toMatchObject({ code: 'timeout' })
      await vi.runAllTimersAsync()
      await verdict
      expect(fetchMock).toHaveBeenCalledTimes(1)
    } finally { vi.useRealTimers() }
  })

  it('does not treat a response-body timeout as empty model output', async () => {
    const response = new Response('{}', { status: 200 })
    vi.spyOn(response, 'json').mockRejectedValue(new DOMException('timeout', 'TimeoutError'))
    const fetchMock = vi.fn(async () => response)
    vi.stubGlobal('fetch', fetchMock)
    await expect(chat({ messages, retryOnTimeout: false, returnIncompleteResult: true } as Parameters<typeof chat>[0])).rejects.toMatchObject({ code: 'timeout' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('caller cancellation', () => {
  it.each([false, true])('does not send an already-cancelled request or retry it (stream=%s)', async (stream) => {
    const controller = new AbortController()
    controller.abort()
    const fetchMock = vi.fn(async () => Response.json({ choices: [{ message: { content: 'unexpected' } }] }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(stream ? chatStream({ messages, signal: controller.signal }, () => {}) : chat({ messages, signal: controller.signal })).rejects.toMatchObject({
      code: 'cancelled',
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each([false, true])('cancels a pending upstream request without converting cancellation into timeout retries (stream=%s)', async (stream) => {
    const controller = new AbortController()
    const fetchMock = vi.fn(
      (_input: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')), { once: true })
          controller.abort()
        }),
    )
    vi.stubGlobal('fetch', fetchMock)
    await expect(stream ? chatStream({ messages, signal: controller.signal }, () => {}) : chat({ messages, signal: controller.signal })).rejects.toMatchObject({
      code: 'cancelled',
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it.each([false, true])('interrupts retry backoff as soon as the caller cancels (stream=%s)', async (stream) => {
    vi.useFakeTimers()
    try {
      const controller = new AbortController()
      const fetchMock = vi.fn(async () => new Response('unavailable', { status: 502 }))
      vi.stubGlobal('fetch', fetchMock)
      const result = stream ? chatStream({ messages, signal: controller.signal }, () => {}) : chat({ messages, signal: controller.signal })
      const verdict = expect(result).rejects.toMatchObject({ code: 'cancelled' })
      await vi.advanceTimersByTimeAsync(1)
      controller.abort()
      await vi.advanceTimersByTimeAsync(0)
      await verdict
      expect(fetchMock).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('upstream cost accounting', () => {
  it.each([false, true])('cancels a stalled billing lookup while retaining completed output and real usage (stream=%s)', async (stream) => {
    const controller = new AbortController()
    const fetchMock = vi.fn((input: unknown, init?: RequestInit) => {
      if (String(input).includes('/chat/completions'))
        return Promise.resolve(
          Response.json(
            {
              choices: [{ message: { content: '已完成的正文' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 10, completion_tokens: 20 },
            },
            { headers: { 'x-oneapi-request-id': 'cancel-billing-request' } },
          ),
        )
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')), { once: true })
        controller.abort()
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    const result = stream ? chatStream({ messages, signal: controller.signal }, () => {}) : chat({ messages, signal: controller.signal })
    await expect(result).resolves.toMatchObject({ text: '已完成的正文', promptTokens: 10, completionTokens: 20, costReported: false })
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/chat/completions'))).toHaveLength(1)
  })

  it('resolves SSE billing after final usage and preserves successful output on billing failure', async () => {
    const fetchMock = vi.fn(async (input: unknown) => {
      if (String(input).endsWith('/api/log/token')) return new Response('unavailable', { status: 403 })
      if (String(input).endsWith('/api/status')) return Response.json({ success: true, data: { quota_per_unit: 500000, quota_display_type: 'USD' } })
      return new Response(
        [
          'data: {"choices":[{"delta":{"content":"OK"}}]}',
          'data: {"choices":[],"usage":{"prompt_tokens":2446,"completion_tokens":1,"prompt_tokens_details":{"cached_tokens":2304}}}',
          'data: [DONE]',
          '',
        ].join('\n\n'),
        { headers: { 'content-type': 'text/event-stream', 'x-oneapi-request-id': 'stream-request' } },
      )
    })
    vi.stubGlobal('fetch', fetchMock)
    const delta = vi.fn()
    expect(await chatStream({ messages }, delta)).toMatchObject({ text: 'OK', cacheReadTokens: 2304, costReported: false, upstreamRequestId: 'stream-request' })
    expect(delta).toHaveBeenCalledExactlyOnceWith('OK')
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/chat/completions'))).toHaveLength(1)
  })
  it.each([false, true])('reads exact NewAPI billing by response request ID (stream=%s)', async (stream) => {
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input)
      if (url.endsWith('/api/status')) return Response.json({ success: true, data: { quota_per_unit: 500000, quota_display_type: 'USD' } })
      if (url.endsWith('/api/log/token'))
        return Response.json({
          success: true,
          data: [
            { request_id: 'another-request', type: 2, quota: 999 },
            { request_id: 'exact-request', type: 2, quota: 4 },
          ],
        })
      return Response.json(
        { choices: [{ message: { content: 'OK' } }], usage: { prompt_tokens: 246, completion_tokens: 67, credit: 0.03 } },
        { headers: { 'x-oneapi-request-id': 'exact-request' } },
      )
    })
    vi.stubGlobal('fetch', fetchMock)
    const result = stream ? await chatStream({ messages }, () => {}) : await chat({ messages })
    expect(result).toMatchObject({ cost: 0.000008, costReported: true, upstreamRequestId: 'exact-request', costSource: 'newapi-log', costCurrency: 'USD' })
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/api/log/token'))).toBe(true)
  })
  it('persists cache fields from JSON and from the final stream frame without summing snapshots', async () => {
    const usage = {
      prompt_tokens: 1000,
      completion_tokens: 90,
      prompt_tokens_details: { cached_tokens: 800, cached_creation_tokens: 100 },
      completion_tokens_details: { reasoning_tokens: 40 },
    }
    const expected = { promptTokens: 1000, completionTokens: 90, cacheReadTokens: 800, cacheWriteTokens: 100, reasoningTokens: 40, costReported: false }
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () => new Response(JSON.stringify({ choices: [{ message: { content: '回复' } }], usage }), { headers: { 'Content-Type': 'application/json' } }),
      ),
    )
    await expect(chat({ messages })).resolves.toMatchObject(expected)
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            [
              `data: ${JSON.stringify({ choices: [{ delta: { content: '回复' } }], usage: { ...usage, completion_tokens: 20 } })}`,
              `data: ${JSON.stringify({ choices: [], usage })}`,
              `data: ${JSON.stringify({ choices: [], usage: null })}`,
              'data: [DONE]',
              '',
            ].join('\n\n'),
            { headers: { 'Content-Type': 'text/event-stream' } },
          ),
      ),
    )
    await expect(chatStream({ messages }, () => {})).resolves.toMatchObject(expected)
  })
  const cases = [
    { name: 'usage.cost 优先于顶层 cost', fields: { usage: { cost: '0.00123' }, cost: 9 }, expected: 0.00123 },
    { name: '保留明确的零成本', fields: { usage: { cost: 0 }, cost: 9 }, expected: 0 },
    { name: '兼容顶层 cost', fields: { cost: '0.02' }, expected: 0.02 },
    { name: '无效 usage.cost 回退顶层', fields: { usage: { cost: 'invalid' }, cost: 0.03 }, expected: 0.03 },
    { name: 'null usage.cost 回退顶层', fields: { usage: { cost: null }, cost: 0.04 }, expected: 0.04 },
    { name: '不把空字符串当成零成本', fields: { usage: { cost: ' ' }, cost: 0.05 }, expected: 0.05 },
    { name: '拒绝负数和无限值', fields: { usage: { cost: -1 }, cost: 'Infinity' }, expected: 0 },
    { name: '不接受布尔值成本', fields: { usage: { cost: true } }, expected: 0 },
    { name: '缺失成本不估算', fields: { usage: { prompt_tokens: 1000 } }, expected: 0 },
  ]

  it.each(cases)('$name（JSON 与流式 JSON 回退）', async ({ fields, expected }) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              choices: [{ message: { content: '回复' }, finish_reason: 'stop' }],
              ...fields,
            }),
            { headers: { 'Content-Type': 'application/json' } },
          ),
      ),
    )
    expect((await chat({ messages })).cost).toBe(expected)
    expect((await chatStream({ messages }, () => {})).cost).toBe(expected)
  })

  it.each([0, 0.00123])('读取最终 usage 帧成本 %s，后续无成本帧不覆盖', async (cost) => {
    const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body)).stream_options).toEqual({ include_usage: true })
      return new Response(
        [
          `data: ${JSON.stringify({ choices: [{ delta: { content: '回复' } }], cost: 9 })}`,
          `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 3, cost } })}`,
          `data: ${JSON.stringify({ choices: [], usage: { cost: 'invalid' } })}`,
          'data: [DONE]',
          '',
        ].join('\n\n'),
        { headers: { 'Content-Type': 'text/event-stream' } },
      )
    })
    vi.stubGlobal('fetch', fetchMock)
    await expect(chatStream({ messages }, () => {})).resolves.toMatchObject({ cost, promptTokens: 12, completionTokens: 3 })
  })
})

describe('closed-network text client and refusal handling', () => {
  it('blocks an unknown provider URL before any real network can be reached', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      throw new Error(`unexpected network: ${String(input)}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    await expect(outboundFetch('https://unknown-provider.invalid/v1/chat/completions', {}, { scope: 'ai-text' })).rejects.toThrow('unexpected network')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('maps JSON refusal to invalid 422 without retrying', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ choices: [{ message: { refusal: 'safety policy' } }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    )
    vi.stubGlobal('fetch', fetchMock)
    await expect(chat({ messages })).rejects.toMatchObject({ code: 'invalid', status: 422 })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('maps structured HTTP refusal and keeps normal prose containing 抱歉 valid', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: 'content_filter', message: 'blocked' } }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ model: 'mock-text', choices: [{ message: { content: '抱歉，他来晚了一步。' }, finish_reason: 'stop' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
    vi.stubGlobal('fetch', fetchMock)
    await expect(chat({ messages })).rejects.toMatchObject({ code: 'invalid', status: 422 })
    await expect(chat({ messages })).resolves.toMatchObject({ text: '抱歉，他来晚了一步。' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('stops a stream when a later structured refusal arrives after partial output', async () => {
    const body = [
      'data: ' + JSON.stringify({ model: 'mock-text', choices: [{ delta: { content: '部分' } }] }),
      'data: ' + JSON.stringify({ choices: [{ finish_reason: 'content_filter' }] }),
      'data: [DONE]',
      '',
    ].join('\n\n')
    const fetchMock = vi.fn(async () => new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }))
    vi.stubGlobal('fetch', fetchMock)
    const deltas: string[] = []
    const result = chatStream({ messages }, (delta) => {
      deltas.push(delta)
    })
    await expect(result).rejects.toMatchObject({ code: 'invalid', status: 422 })
    expect(deltas).toEqual(['部分'])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('retains the AiError contract for ordinary upstream failures', async () => {
    const fetchMock = vi.fn(async () => new Response('bad gateway', { status: 502 }))
    vi.stubGlobal('fetch', fetchMock)
    const result = chat({ messages })
    await expect(result).rejects.toBeInstanceOf(AiError)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })
})
