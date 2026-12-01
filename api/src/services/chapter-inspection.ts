import { createHash } from 'node:crypto'
import type { ChapterInspection, ChapterInspectionKind } from '@shared/chapter-inspection'
import type { Db } from '../db/pool'
import { withTx } from '../db/query'
import { chapterNumberFromTitle } from './book-import'
import { searchableChapterText } from './book-search'

interface ChapterRow {
  id: string
  title: string
  sort_order: number
  content: string
}

type Evidence = ChapterInspection['groups']['short-body']['findings'][number]['chapters'][number]

const SHORT_CHAPTER = 120
const MAX_SAMPLES = 30
const BATCH_SIZE = 40

export async function inspectNovelChapters(db: Db, novelId: string, signal: AbortSignal): Promise<ChapterInspection | null> {
  return withTx(db, async (q) => {
    await q('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
    await q("SET LOCAL statement_timeout = '15000ms'")
    if (!(await q('SELECT id FROM novels WHERE id = $1', [novelId])).rows.length) return null

    const groups: ChapterInspection['groups'] = {
      'missing-number': { count: 0, findings: [] },
      'repeated-number': { count: 0, findings: [] },
      'repeated-body': { count: 0, findings: [] },
      'short-body': { count: 0, findings: [] },
    }
    function report(kind: ChapterInspectionKind, detail: string, chapters: Evidence[]) {
      const group = groups[kind]
      group.count++
      if (group.findings.length < MAX_SAMPLES) group.findings.push({ detail, chapters })
    }

    const firstByHash = new Map<string, Evidence>()
    let numbered: { number: number; chapter: Evidence; part: boolean } | undefined
    let previous: Evidence | undefined
    let pendingShort: { detail: string; chapters: Evidence[] } | undefined
    let scanned = 0

    while (true) {
      signal.throwIfAborted()
      const { rows } = previous
        ? await q<ChapterRow>(`SELECT id, title, sort_order, content FROM chapters
            WHERE novel_id = $1 AND (sort_order, id) > ($2, $3) ORDER BY sort_order, id LIMIT $4`,
          [novelId, previous.order, previous.id, BATCH_SIZE])
        : await q<ChapterRow>(`SELECT id, title, sort_order, content FROM chapters
            WHERE novel_id = $1 ORDER BY sort_order, id LIMIT $2`, [novelId, BATCH_SIZE])

      for (const row of rows) {
        signal.throwIfAborted()
        const text = searchableChapterText(row.content)
        const compact = text.replace(/\s+/gu, '')
        const characters = compact.length
        const excerpt = text.replace(/\s+/gu, ' ')
        const chapter: Evidence = { id: row.id, title: row.title, order: row.sort_order, characters,
          excerpt: excerpt.length > 120 ? `${excerpt.slice(0, 120)}…` : excerpt }

        if (pendingShort) report('short-body', pendingShort.detail, [...pendingShort.chapters, chapter])
        pendingShort = characters < SHORT_CHAPTER ? {
          detail: `${chapter.title} · ${characters} 字`, chapters: previous ? [previous, chapter] : [chapter],
        } : undefined

        const title = row.title.normalize('NFKC').trim()
        const number = chapterNumberFromTitle(title)
        const part = /(?:[（(](?:上|中|下|[一二三四五六七八九十\d]+|part\s*\d+)[）)]|\s+(?:上篇|中篇|下篇|part\s*\d+))$/iu.test(title)
        if (previous?.order === chapter.order) {
          report('repeated-number', `目录排序 ${chapter.order} 重复`, [previous, chapter])
        } else if (number !== null && numbered) {
          if (number === numbered.number && !part && !numbered.part) {
            report('repeated-number', `相邻章名都标为第 ${number} 章`, [numbered.chapter, chapter])
          } else if (number > numbered.number + 1) {
            const start = numbered.number + 1
            const end = number - 1
            report('missing-number', start === end ? `章名跳过第 ${start} 章` : `章名跳过第 ${start} 至 ${end} 章`, [numbered.chapter, chapter])
          }
        }
        // Unnumbered headings and new volumes may restart the sequence.
        numbered = number === null ? undefined : { number, chapter, part }

        if (characters > 0) {
          const hash = createHash('sha256').update(compact).digest('hex')
          const first = firstByHash.get(hash)
          if (!first) {
            firstByHash.set(hash, chapter)
          } else {
            report('repeated-body', `${chapter.title} 与较早章节的正文相同`, [first, chapter])
          }
        }
        previous = chapter
        scanned++
      }
      if (rows.length < BATCH_SIZE) break
    }
    if (pendingShort) report('short-body', pendingShort.detail, pendingShort.chapters)
    return { scanned, shortChapterThreshold: SHORT_CHAPTER, groups }
  })
}
