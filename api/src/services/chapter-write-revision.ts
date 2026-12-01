import { createHash } from 'node:crypto'
import type { ChapterFull } from '../db/mappers'

/** Covers every editable field, including writes made by Agent/import/source-sync. */
export function durableChapterRevision(value?: unknown): string | undefined {
  const revision = Number(value || 0)
  return Number.isSafeInteger(revision) && revision > 0 ? `r${revision}` : undefined
}

export function chapterWriteRevision(chapter: ChapterFull, epoch?: unknown): string {
  const durable = durableChapterRevision(epoch)
  if (durable) return durable
  return createHash('sha256').update(JSON.stringify([
    chapter.id, chapter.novelId, chapter.title, chapter.content, chapter.order, chapter.sourceUrl,
  ])).digest('hex')
}
