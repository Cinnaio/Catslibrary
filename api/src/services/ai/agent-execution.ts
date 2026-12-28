import type { AgentExecution, AiReasoningMode } from '@shared/ai-text-progress'
import { publishAiTask } from './task-events'
import { AiError, resolveReasoningMode } from './client'

export function conversationMode(value: unknown): AiReasoningMode {
  if (value === undefined) return 'inherit'
  if (value === 'inherit' || value === 'disabled' || value === 'low' || value === 'high') return value
  throw new AiError('invalid', '对话思考强度无效', 422)
}

// Only record local operation labels and request settings. Never include model text or tool arguments.
export function trackExecution(taskId: string, requested: AiReasoningMode = 'inherit') {
  const start = Date.now()
  const modes: AiReasoningMode[] = []
  const steps: string[] = []
  let contextSummary = ''
  let reasoningCharacters = 0
  let lastUpdate = 0
  const publish = () => publishAiTask(taskId, {
    activity: { ...(contextSummary ? { contextSummary } : {}), steps: [...steps], reasoningCharacters },
  })
  return {
    context(summary: string) {
      contextSummary = summary
      if (summary) publish()
    },
    thinking(count: number) {
      if (!count || (reasoningCharacters && Date.now() - lastUpdate < 500)) return
      reasoningCharacters = count
      lastUpdate = Date.now()
      publish()
    },
    endThinking() {
      if (!reasoningCharacters) return
      reasoningCharacters = 0
      publish()
    },
    request(model: string, disable = false) {
      const mode = resolveReasoningMode(model, disable ? 'disabled' : requested)
      modes.push(mode)
      return mode === 'inherit' ? {} : { reasoningMode: mode }
    },
    step(label: string) { steps.push(label); publish() },
    finish(): AgentExecution {
      return { ...(contextSummary ? { contextSummary } : {}), requested, modes, steps, durationMs: Math.max(0, Date.now() - start) }
    },
  }
}
