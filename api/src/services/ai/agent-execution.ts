import type { AgentExecution, AiReasoningMode } from '@shared/ai-text-progress'
import { AiError, resolveReasoningMode } from './client'

export function conversationMode(value: unknown): AiReasoningMode {
  if (value === undefined) return 'inherit'
  if (value === 'inherit' || value === 'disabled' || value === 'low' || value === 'high') return value
  throw new AiError('invalid', '对话思考强度无效', 422)
}

// Only record local operation labels and request settings. Never include model text or tool arguments.
export function trackExecution(requested: AiReasoningMode = 'inherit') {
  const start = Date.now()
  const modes: AiReasoningMode[] = []
  const steps: string[] = []
  return {
    request(model: string, disable = false) {
      const mode = resolveReasoningMode(model, disable ? 'disabled' : requested)
      modes.push(mode)
      return mode === 'inherit' ? {} : { reasoningMode: mode }
    },
    step(label: string) { steps.push(label) },
    finish(contextSummary?: string): AgentExecution {
      return { ...(contextSummary ? { contextSummary } : {}), requested, modes, steps, durationMs: Math.max(0, Date.now() - start) }
    },
  }
}
