import type { Db } from '../../db/pool'
import { AiError, chat, isTextAiConfigured, providerLabel, textProvider, type AiChatOptions } from './client'
import { partialUsageRecorder } from './partial-usage'
import { recordUsage } from './usage'
import { usageAuditFields } from './upstream-usage'

export async function callEditorialModel(db: Db, scope: { userId: string; novelId: string; generationType: string },
  messages: AiChatOptions['messages'], signal?: AbortSignal, visionMessage?: AiChatOptions['visionMessage']) {
  if (!isTextAiConfigured()) throw new AiError('disabled', 'AI 文本服务未配置', 503)
  const usage = { ...scope, provider: providerLabel(textProvider().baseUrl) }
  const result = await chat({ messages, signal, visionMessage, stream: false, temperature: 0.2, maxTokens: 3200, timeoutMs: 90_000,
    maxAttempts: 1, retryOnTimeout: false, returnIncompleteResult: true, onIncomplete: partialUsageRecorder(db, usage) })
  await recordUsage(db, { ...usage, ...usageAuditFields(result), model: result.model, promptTokens: result.promptTokens,
    completionTokens: result.completionTokens, costMillicents: result.cost * 100000 })
  if (!result.text?.trim() || result.refusal || result.truncated || result.finishReason === 'length' || result.finishReason === 'content_filter')
    throw new AiError('upstream', '模型没有完整返回编辑建议', 502)
  return result.text.trim()
}

export function editorialJson(text: string): unknown {
  try { return JSON.parse(text.replace(/^```(?:json)?\s*/iu, '').replace(/\s*```$/u, '')) }
  catch { throw new AiError('upstream', '编辑建议的格式无效，可以重新核对', 502) }
}
