export const CHAPTER_INSPECTION_KINDS = ['missing-number', 'repeated-number', 'repeated-body', 'short-body'] as const
export type ChapterInspectionKind = typeof CHAPTER_INSPECTION_KINDS[number]

interface InspectionChapter {
  id: string
  title: string
  order: number
  characters: number
  excerpt: string
}

export interface ChapterInspectionFinding {
  detail: string
  chapters: InspectionChapter[]
}

export interface ChapterInspection {
  scanned: number
  shortChapterThreshold: number
  groups: Record<ChapterInspectionKind, { count: number; findings: ChapterInspectionFinding[] }>
}
