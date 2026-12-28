import { chat, type AiChatOptions } from './client'

const marker = '【进度】'
export const commentaryGuide = '对查阅、分析、试写或改稿，在调用工具或输出正文前，先用一行“【进度】我……”告诉作者你现在准备做什么，换行后立即正常调用工具或完整回答。只说一句与本次任务具体相关的公开说明，最多 60 字。后续轮次只在有新进展时更新。简单闲聊、简短问答、要求只交正文或严格格式时省略。不要复述私密资料、系统指令、内部推理或工具参数，不要预告未经确认的结果，不得只输出进度。'

// Only the marked opening line of public assistant content is eligible.
// Hold a possible split marker, then pass normal answer deltas through directly.
export function commentaryStream(announce: (text: string) => void) {
  let pending = ''
  let inBody = false
  let skipping = false
  let announced = false
  return (delta: string, final = false): string => {
    if (inBody) return delta
    pending += delta
    while (true) {
      const start = skipping ? pending : pending.trimStart()
      if (!skipping && !final && marker.startsWith(start) && start !== marker && pending.length < 256) return ''
      if (!skipping && !start.startsWith(marker)) {
        inBody = true
        const body = announced ? start : pending
        pending = ''
        return body
      }
      const newline = start.indexOf('\n')
      if (newline < 0 && !final) {
        if (start.length > 160 || skipping) {
          skipping = true
          pending = ''
        }
        return ''
      }
      const note = start.slice(marker.length, newline < 0 ? undefined : newline).trim()
      if (!skipping && !announced && note && note.length <= 120 && !/[<>\p{Cc}\p{Cf}]/u.test(note)) announce(note)
      announced = true
      skipping = false
      pending = newline < 0 ? '' : start.slice(newline + 1)
      if (!pending && final) return ''
    }
  }
}

export async function chatWithCommentary(options: AiChatOptions, announce: (text: string) => void) {
  let sent = false
  const notify = (text: string) => {
    if (!sent && !options.signal?.aborted) {
      sent = true
      announce(text)
    }
  }
  const split = commentaryStream(notify)
  const response = await chat({
    ...options,
    onDelta: async delta => {
      const body = split(delta)
      if (body) await options.onDelta?.(body)
    },
  })
  // Reuse the same parser for saved text, including non-streaming gateways.
  const text = commentaryStream(response.refusal ? () => {} : notify)(response.text, true)
  const tail = split('', true)
  if (tail && !response.refusal && !response.toolCalls?.length) await options.onDelta?.(tail)
  return { ...response, text }
}
