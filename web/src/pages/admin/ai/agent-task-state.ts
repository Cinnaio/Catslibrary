import type { AgentTask, AgentReferenceSelection } from '@shared/ai-agent'
import { agentTaskRunning } from '@shared/ai-agent'
import { getStorageScope } from '@/lib/storage'

export function currentAgentTask(saved: AgentTask, live?: AgentTask): AgentTask {
  if (!live || live.id !== saved.id) return saved
  if (!agentTaskRunning(saved) && agentTaskRunning(live)) return saved
  if (!agentTaskRunning(live) && agentTaskRunning(saved)) return live
  return (saved.updatedAt || 0) > (live.updatedAt || 0) ? saved : live
}

export interface PendingAgentMessage {
  content: string
  id: string
  providerPresetId: string
  reasoningMode?: import('@shared/ai-text-progress').AiReasoningMode
  planningOnly?: true
  chapterPlanRevision?: number
  planInputsVersion?: string
  referenceSelection?: AgentReferenceSelection
}
export function pendingAgentKey(novelId: string, sessionId: string) {
  const scope = getStorageScope()
  return scope.startsWith('user:') ? `agent-pending:${JSON.stringify([scope, novelId, sessionId])}` : ''
}
function validReferenceSelection(selection: AgentReferenceSelection) {
  if (
    !selection ||
    !Array.isArray(selection.ids) ||
    selection.ids.length > 6 ||
    new Set(selection.ids).size !== selection.ids.length ||
    selection.ids.some((id) => typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(id))
  )
    return false
  const { scope, target, bookRevision, browse, reviewOnly } = selection
  if (browse !== undefined && browse !== true) return false
  if (scope === 'book' ? !Number.isSafeInteger(bookRevision) || bookRevision! < 0 : bookRevision !== undefined) return false
  if (scope !== 'chapter' && scope !== 'passage') return ['turn', 'session', 'book'].includes(scope) && target === undefined && reviewOnly === undefined
  return (
    !!target &&
    (reviewOnly === undefined || reviewOnly === true) &&
    ['chapter', 'draft'].includes(target.kind) &&
    [target.id, target.revision].every((value) => typeof value === 'string' && value.trim() && value.length <= 160) &&
    (scope === 'chapter' ? target.quote === undefined : typeof target.quote === 'string' && !!target.quote.trim() && target.quote.length <= 6000)
  )
}

export function readPendingAgentMessage(key: string): PendingAgentMessage | null {
  if (!key) return null
  try {
    const item = JSON.parse(sessionStorage.getItem(key) || 'null')
    return item &&
      typeof item.content === 'string' &&
      item.content.length <= 8000 &&
      typeof item.id === 'string' &&
      /^[a-zA-Z0-9_-]{8,160}$/.test(item.id) &&
      typeof item.providerPresetId === 'string' &&
      item.providerPresetId.length <= 160 &&
      (item.reasoningMode === undefined || ['inherit', 'disabled', 'low', 'high'].includes(item.reasoningMode)) &&
      (item.planningOnly === undefined || (item.planningOnly === true && item.chapterPlanRevision === undefined)) &&
      (item.chapterPlanRevision === undefined || (Number.isSafeInteger(item.chapterPlanRevision) && item.chapterPlanRevision > 0)) &&
      (item.planInputsVersion === undefined || (item.chapterPlanRevision && /^[0-9a-f]{64}$/.test(item.planInputsVersion))) &&
      (item.referenceSelection === undefined ||
        (validReferenceSelection(item.referenceSelection) && !(item.referenceSelection.target && (item.planningOnly || item.chapterPlanRevision))))
      ? item
      : null
  } catch {
    return null
  }
}
export function savePendingAgentMessage(key: string, message: PendingAgentMessage | null) {
  if (!key) return
  try {
    if (message) sessionStorage.setItem(key, JSON.stringify(message))
    else sessionStorage.removeItem(key)
  } catch {
    /* The current page retains its in-memory receipt when storage is unavailable. */
  }
}
