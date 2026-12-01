import dns from 'node:dns'
import { syncBuiltinESMExports } from 'node:module'

if (process.env.CATSLIBRARY_RELEASE_FIXTURE !== '1') throw new Error('Release fixtures require an isolated runner')

// The release performs its normal URL validation. No request leaves this child process.
dns.promises.lookup = async (hostname, options) => {
  if (hostname !== 'source-release.invalid') throw new Error('Unexpected fixture DNS request')
  const response = { address: '93.184.216.34', family: 4 }
  return options?.all ? [response] : response
}
syncBuiltinESMExports()

const draft = '第三章 雾港的灯\n\n' + [
  '夜色沿堤岸渐渐铺开。沈月提起雾港铜灯，确认船尾的绳结依然牢靠。',
  '她没有急着开船，先把父亲留下的旧航图在桌上摊开。三年前记下的浅滩已经被潮水淹没。',
  '码头边响起两次敲门声，林舟带来从守夜人那里借来的小钟。他把钟放在窗前，等雾稍微散去。',
  '他们约定明早再出发。临行前沈月收好名单，在最后一页补写了几个靠岸时需要核对的名字。',
].join('\n\n').repeat(4)
const chapter = '<html><main class="chapter">' + '夜晚的渡船从银潮渡口驶出。船家把灯放到船头，远处的人循着水面的倒影走来。'.repeat(18) + '</main></html>'
const html = (text) => new Response(text, { headers: { 'content-type': 'text/html; charset=utf-8' } })
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
  if (url.href === 'https://source-release.invalid/book') return html('<html><a href="/chapter-1">旧章</a><a href="/chapter-2">银潮渡口</a></html>')
  if (url.href === 'https://source-release.invalid/chapter-2') return html(chapter)
  if (url.href === 'https://model-release.invalid/v1/chat/completions' && init?.method === 'POST') {
    const request = JSON.parse(String(init.body))
    const usage = { prompt_tokens: 30, completion_tokens: 210 }
    if (request.stream) {
      const events = [
        { model: 'release-fixture', choices: [{ index: 0, delta: { content: draft }, finish_reason: null }] },
        { model: 'release-fixture', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage },
      ]
      return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } })
    }
    return Response.json({ model: 'release-fixture', choices: [{ message: { role: 'assistant', content: draft }, finish_reason: 'stop' }], usage })
  }
  throw new Error('Unexpected outbound release fixture request')
}
