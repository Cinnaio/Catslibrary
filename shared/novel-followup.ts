import type { SupplementaryUpdateResult } from './supplementary-source'

export type BatchFollowupMode = 'enable' | 'pause' | 'frequency'
export const FOLLOWUP_INTERVAL_HOURS = [1, 3, 6, 12, 24] as const
export const MAX_BATCH_FOLLOWUPS = 500
export interface BatchFollowupResult {
  results: Array<{ novelId: string; title: string; status: 'saved' | 'skipped'; reason: string }>
  saved: number
  skipped: number
}
export interface FollowupPathChapter {
  order: number
  title: string
}

export interface FollowupPath {
  jobId: string
  startedAt: number
  taskAvailable: boolean
  primary: {
    label: string
    status: string
    message: string
    addedCount: number
    chapters: FollowupPathChapter[]
  }
  backup: {
    label: string
    status: SupplementaryUpdateResult['status'] | 'waiting' | 'checking' | 'skipped'
    message?: string
    fileName?: string
    previewId?: string
    addedCount: number
    chapters: FollowupPathChapter[]
  }
}
