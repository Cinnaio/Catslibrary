/** Evaluate actual Agent search and read tools with labelled synthetic text in an in-memory database. */
import assert from 'node:assert/strict'
import { createTestDb } from '../src/test/db'
import { createAgentSession } from '../src/services/ai/agent-store'
import { executeAgentTool } from '../src/services/ai/agent-tools'
import type { searchAgentStory, readAgentChapter } from '../src/services/ai/agent-retrieval'
import { STORY_ANCHOR, STORY_FUTURE, storyChapters, storyQuestions } from './fixtures/agent-story-retrieval'

const book = 'river-station'
const author = 'fixture-author'
const chapterId = (chapter: number) => `river-${chapter}`
const pageLimit = 3
const blockBusiness = async () => { throw new Error('Retrieval evaluation must not invoke a business endpoint') }
type RankedEvidence = { chapter: number; quote: string; chapterRank: number | null; passageRank: number | null }
type QuestionResult = {
  id: string
  question: string
  pages: number
  firstPageSources: number
  evidence: RankedEvidence[]
  review: string
  semanticGap: boolean
}
const { db, applyMigrations, close } = await createTestDb()

try {
  await applyMigrations()
  await db.query("INSERT INTO users(id,username,role,password_hash,password_salt,created_at,updated_at) VALUES($1,$1,'admin','fixture','fixture',1,1)", [author])
  await db.query("INSERT INTO novels(id,title,created_at,updated_at) VALUES($1,'河站纪事',1,1),('other','另一本书',1,1)", [book])
  for (const { chapter, title, content } of storyChapters) {
    await db.query('INSERT INTO chapters(id,novel_id,title,content,sort_order,created_at) VALUES($1,$2,$3,$4,$5,1)',
      [chapterId(chapter), book, title, content, chapter])
  }
  await db.query("INSERT INTO chapters(id,novel_id,title,content,sort_order,created_at) VALUES('other-chapter','other','船抵岸',$1,1,1)", [STORY_FUTURE])
  const session = await createAgentSession(db, author, { novelId: book, afterChapterId: chapterId(STORY_ANCHOR) })
  const visible = new Set(storyChapters.slice(0, STORY_ANCHOR).map(chapter => chapterId(chapter.chapter)))
  const results: QuestionResult[] = []
  for (const item of storyQuestions) {
    const evidence = item.evidence.map((label): RankedEvidence => {
      assert.ok(storyChapters[label.chapter - 1]?.content.includes(label.quote), `Missing annotation in ${item.id}`)
      return { ...label, chapterRank: null, passageRank: null }
    })
    let received = 0
    let firstPageSources = 0
    let pages = 0
    let next: number | null = 0
    while (next !== null && pages < pageLimit) {
      const result = await executeAgentTool(db, session, 'search_story', {
        query: item.query, kind: 'chapter', chapterOffset: next,
        ...(item.related ? { related: item.related } : {}),
        ...(item.order ? { order: item.order } : {}),
      }, item.id, blockBusiness) as Awaited<ReturnType<typeof searchAgentStory>>
      if (++pages === 1) firstPageSources = result.sources.length
      for (const source of result.sources) {
        const rank = ++received
        assert.ok(source.chapterId && visible.has(source.chapterId), `Out-of-scope source in ${item.id}`)
        for (const label of evidence.filter(label => source.chapterId === chapterId(label.chapter))) {
          label.chapterRank ??= rank
          if (label.passageRank !== null || !source.excerpt.includes(label.quote)) continue
          const readMore = result.readMore.find(read => read.id === source.id)
          assert.ok(readMore?.tool === 'read_chapter' && 'chapterId' in readMore.arguments
            && readMore.arguments.chapterId === source.chapterId)
          const { offset, expectedRevision } = readMore.arguments
          const read = await executeAgentTool(db, session, 'read_chapter',
            { chapterId: source.chapterId, offset, expectedRevision }, item.id, blockBusiness) as Awaited<ReturnType<typeof readAgentChapter>>
          assert.ok(read.content.includes(label.quote), `Read-back lost evidence in ${item.id}`)
          label.passageRank = rank
        }
      }
      if (evidence.length && evidence.every(label => label.passageRank !== null)) break
      next = result.nextChapterOffset
    }
    if (!evidence.length) assert.equal(received, 0, `Out-of-scope query matched in ${item.id}`)
    results.push({ id: item.id, question: item.question, pages, firstPageSources, evidence, review: item.review, semanticGap: item.semanticGap === true })
  }
  const searchable = results.filter(result => result.evidence.length && !result.semanticGap)
  const fullyLocated = (limit: (result: QuestionResult) => number) =>
    searchable.filter(result => result.evidence.every(label => label.passageRank !== null && label.passageRank <= limit(result))).length
  console.log(JSON.stringify({
    visibleChapters: STORY_ANCHOR,
    visibleCharacters: storyChapters.slice(0, STORY_ANCHOR).reduce((total, chapter) => total + chapter.content.length, 0),
    pageLimit,
    scores: { searchable: searchable.length, top3: fullyLocated(() => 3), firstPage: fullyLocated(result => result.firstPageSources), withinBudget: fullyLocated(() => Infinity) },
    results,
  }, null, 2))
} finally {
  await close()
}
