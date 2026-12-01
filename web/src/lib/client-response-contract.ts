import type { AiTaskInfo, AiUsageSummary } from './api'
import type { ProgressState } from './progress-state'

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function decodeTaskResponse(value: unknown): { task: AiTaskInfo } {
  const task = record(record(value).task)
  if (typeof task.id !== 'string' || !task.id || typeof task.status !== 'string' || !task.status) {
    throw new Error('任务回执无效')
  }
  return { task: { ...task, result: typeof task.result === 'string' ? task.result : '' } as AiTaskInfo }
}

export function decodeUsageResponse(value: unknown): { today: AiUsageSummary; last30d: AiUsageSummary } {
  const number = (field: unknown) => typeof field === 'number' && Number.isFinite(field) ? field : null
  function summary(raw: unknown): AiUsageSummary {
    const data = record(raw)
    return {
      ...data,
      calls: number(data.calls) ?? 0,
      promptTokens: number(data.promptTokens) ?? 0,
      completionTokens: number(data.completionTokens) ?? 0,
      costMillicents: number(data.costMillicents),
    }
  }
  const data = record(value)
  return { today: summary(data.today), last30d: summary(data.last30d) }
}

export type ProgressWriteState = ProgressState & {
  success: boolean
  skipped?: boolean
  acknowledged?: { userId: string; novelId: string; clientUpdatedAt: number } | null
}

export function confirmsProgressWrite(state: ProgressWriteState, expected: {
  userId: string; novelId: string; clientUpdatedAt: number; deleting?: boolean
}): boolean {
  if (state.success !== true) return false
  const { acknowledged, progress, tombstone } = state
  if (acknowledged != null) {
    return acknowledged.userId === expected.userId && acknowledged.novelId === expected.novelId &&
      acknowledged.clientUpdatedAt === expected.clientUpdatedAt
  }
  const matchesBook = (value?: string) => value == null || value === expected.novelId
  if (progress?.chapterId && Number.isFinite(progress.updatedAt) && progress.updatedAt > 0 && matchesBook(progress.novelId)) return true
  if (tombstone && Number.isFinite(tombstone.deletedAt) && tombstone.deletedAt > 0 && matchesBook(tombstone.novelId)) return true
  return expected.deleting === true && progress === null && tombstone === null
}
