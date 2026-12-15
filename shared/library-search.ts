export const libraryFacets = {
  all: '综合',
  character: '人物',
  relationship: '关系',
  plot: '情节',
  mood: '情绪',
  style: '文风',
  exact: '原句',
} as const
export type LibraryFacet = keyof typeof libraryFacets
export type LibraryIndexAction = 'start' | 'pause' | 'resume' | 'rebuild' | 'pace' | 'budget' | 'clear'
export interface LibraryIndexStatus {
  enabled: boolean
  paused: boolean
  scanning: boolean
  canManage: boolean
  batchSize: number
  budgetMiB: number
  total: number
  indexed: number
  skipped: number
  queued: number
  passages: number
  bytes: number
  failure: string
  lastTick: number
}
export interface LibraryPin {
  chapterId: string
  revision: string
  offset: number
}
export interface LibraryHit extends LibraryPin {
  novelId: string
  book: string
  author: string
  title: string
  excerpt: string
  reasons: string[]
  people: string[]
  order: number
}
export interface LibraryResults {
  hits: LibraryHit[]
  notice: string
  limited: boolean
  concepts: string[]
}
