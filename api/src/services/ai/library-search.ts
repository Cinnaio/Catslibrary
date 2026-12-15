import { libraryFacets, type LibraryResults, type LibraryHit } from '@shared/library-search'
import type { Db } from '../../db/pool'
import { all, first, withTx } from '../../db/query'
import { novelVisibilitySql } from '../novel-visibility'
import { chapterEvidence } from './agent-retrieval'
import type { Access } from './library-reading'
import { INDEX_VERSION } from './library-index'
import { facetOf, grams, labels, normalize, orderedCues, passageFeatures, sequenceMatch, supportingCues } from './library-concepts'
import { AiError } from './client'

type Match = {
  chapter_id: string
  start_pos: number
  features: string[]
  names: string[]
  novel_id: string
  sort_order: number
  score: number
  revision: string
}
type Chapter = { id: string; novel_id: string; title: string; content: string; sort_order: number; book: string; author: string; revision: string }
const CAP = 240
const scope = `${novelVisibilitySql('$1')} AND ($2 OR n.content_rating<>'restricted') AND n.id<>$3`

function rank(rows: Match[], concepts: string[], sequence: ReturnType<typeof orderedCues>) {
  const wanted = new Set(concepts)
  // Give nearby chapters credit for complementary cues, without attributing them to the same person.
  for (const row of rows) {
    const nearby = new Set<string>()
    let ordered = false
    for (const other of rows) {
      if (row.novel_id !== other.novel_id || Math.abs(row.sort_order - other.sort_order) > 3) continue
      if (
        sequence &&
        other.sort_order > row.sort_order &&
        sequence.before.some((key) => row.features.includes(key)) &&
        sequence.after.some((key) => other.features.includes(key))
      ) {
        ordered = true
      }
      for (const key of other.features) if (wanted.has(key) && !row.features.includes(key)) nearby.add(key)
    }
    row.score += Math.min(3, nearby.size) * 1.25 + (ordered ? 2 : 0)
  }
  return rows.sort((a, b) => b.score - a.score || a.chapter_id.localeCompare(b.chapter_id) || a.start_pos - b.start_pos)
}

function diversify<T extends { novelId: string; chapterId: string }>(items: T[], limit: number) {
  const output: T[] = []
  const books = new Map<string, number>()
  for (const max of [1, 2, limit]) {
    for (const item of items) {
      if (output.length >= limit) return output
      const count = books.get(item.novelId) || 0
      if (count >= max || output.some((x) => x.chapterId === item.chapterId)) continue
      output.push(item)
      books.set(item.novelId, count + 1)
    }
  }
  return output
}

export async function searchLibrary(
  db: Db,
  access: Access,
  input: { query?: unknown; facet?: unknown },
  excludeNovelId = '',
  limit = 12,
): Promise<LibraryResults> {
  const query = typeof input.query === 'string' ? input.query.trim() : ''
  const facet = input.facet === undefined ? 'all' : input.facet
  if (query.length > 160 || !grams(query).length || query.includes('\0') || typeof facet !== 'string' || !Object.hasOwn(libraryFacets, facet))
    throw new AiError('invalid', '请提供 2–160 字的检索描述，并选择有效范围', 422)
  const cues = facet === 'style' && /[。！？“”]/u.test(query) ? passageFeatures(query) : labels(query)
  const concepts = facet === 'exact' ? [] : cues.sort((a, b) => Number(facetOf.get(b) === facet) - Number(facetOf.get(a) === facet)).slice(0, 12)
  const sequence = facet === 'exact' ? undefined : orderedCues(query)
  const terms = query.replace(/^(?:请|帮我|想要|找一找|找找|找|有没有|那种|类似|一个|描写|关于)+/u, '')
  const subject = /^([\p{Script=Han}]{2,3}?)(?=的|表面|看似|为什么|明明|虽然|总是|遇到|冷着脸|嘴硬|高冷|不肯|偷偷|假装|暗恋|喜欢|保护|守护)/u.exec(terms)?.[1]
  const prefix =
    facet !== 'exact' && subject && !/^(?:一个|两人|两个人|女主角?|男主角?|那种|看起来|角色|主角|实际|非常|一直|互相|彼此|特别)$/u.test(subject)
      ? [subject]
      : []
  const words =
    facet === 'exact'
      ? []
      : query
          .split(/[\s，,、。！？；：:]+/u)
          .filter((w) => grams(w).length)
          .slice(0, 8)
  const literals = [...new Set([query, ...prefix, ...words])]
  const names = facet === 'exact' ? [] : [...prefix, ...query.split(/[\s，,、和与及]+/u).filter((w) => w.length >= 2 && w.length <= 24)].slice(0, 6)
  const focus = concepts.filter((key) => facetOf.get(key) === facet)
  try {
    return await withTx(db, async (queryDb) => {
      const tx = { query: queryDb }
      await queryDb("SET LOCAL statement_timeout='5s'")
      const state = await first<{ enabled: boolean; scanning: boolean; paused: boolean; version: number; pending: boolean; skipped: boolean }>(
        tx,
        `SELECT enabled,scanning,paused,version,EXISTS(SELECT FROM library_search_queue) pending,
   EXISTS(SELECT FROM library_search_chapters WHERE skipped) skipped FROM library_search_control`,
      )
      if (!state?.enabled || state.version !== INDEX_VERSION)
        return {
          hits: [],
          limited: true,
          concepts,
          notice: state?.enabled ? '索引版本已变化，请重建。' : '本地索引尚未启用，请在书库对话的「全库检索」中开启。',
        }
      const params: unknown[] = [access.userId, access.restricted, excludeNovelId, INDEX_VERSION, concepts, names, focus]
      const literalFilters = literals.map((word) => 'p.terms @> $' + params.push(grams(word)) + '::int[]')
      const exact = literalFilters[0]!
      const partial =
        literalFilters
          .slice(1)
          .map((condition) => 'CASE WHEN ' + condition + ' THEN 4 ELSE 0 END')
          .join(' + ') || '0'
      const filters = facet === 'exact' ? exact : `(${literalFilters.join(' OR ')} OR p.features && $5::text[] OR p.names && $6::text[])`
      const rows = await all<Match>(
        tx,
        `
    SELECT p.chapter_id,p.start_pos,p.features,p.names,i.novel_id,c.sort_order,i.revision::text,
      (CASE WHEN ${exact} THEN 20 ELSE 0 END + ${partial} +
      (SELECT count(*) FROM unnest(p.features) f WHERE f=ANY($5::text[]))*3 +
      (CASE WHEN p.features && $7::text[] THEN 2 ELSE 0 END) +
      (CASE WHEN p.names && $6::text[] THEN 4 ELSE 0 END))::int score
    FROM library_search_passages p
      JOIN library_search_chapters i ON i.chapter_id=p.chapter_id AND i.version=$4 AND NOT i.skipped
      JOIN chapters c ON c.id=i.chapter_id AND c.write_revision=i.revision AND c.novel_id=i.novel_id
      JOIN novels n ON n.id=i.novel_id
    WHERE ${scope} AND ${filters}
    ORDER BY score DESC,p.chapter_id,p.start_pos LIMIT ${CAP + 1}`,
        params,
      )
      const ranked = rank(rows.slice(0, CAP), concepts, sequence)
      const chosen = diversify(
        ranked.map((r) => ({ chapterId: r.chapter_id, novelId: r.novel_id })),
        32,
      )
      // Recheck permissions and source versions when fetching text. Never serve cached prose.
      const chapters = chosen.length
        ? await all<Chapter>(
            tx,
            `SELECT c.id,c.novel_id,c.title,c.content,c.sort_order,n.title book,n.author,i.revision::text
    FROM chapters c JOIN novels n ON n.id=c.novel_id JOIN library_search_chapters i ON c.id=i.chapter_id
    WHERE ${scope} AND c.id=ANY($4::text[]) AND c.novel_id=i.novel_id AND c.write_revision=i.revision AND NOT i.skipped AND i.version=$5`,
            [access.userId, access.restricted, excludeNovelId, chosen.map((item) => item.chapterId), INDEX_VERSION],
          )
        : []
      const hits: Array<LibraryHit & { score: number }> = []
      for (const chapter of chapters) {
        for (const row of ranked) {
          if (row.chapter_id !== chapter.id || row.novel_id !== chapter.novel_id || row.revision !== chapter.revision) continue
          const evidence = chapterEvidence({ novelId: chapter.novel_id }, chapter, row.start_pos)
          const text = normalize(evidence.excerpt)
          const exactText = text.includes(normalize(query))
          if (facet === 'exact' && !exactText) continue
          const matches = concepts.filter((key) => row.features.includes(key))
          const literalHits = literals.filter((w) => text.includes(normalize(w)))
          const people = row.names.filter((n) => evidence.excerpt.includes(n))
          const matchedPeople = people.filter((n) => names.includes(n))
          if (!literalHits.length && !matches.length && !matchedPeople.length) continue
          const ordered = sequenceMatch(evidence.excerpt, sequence)
          const reasons = [
            ...(ordered ? ['线索顺序相符'] : []),
            ...literalHits.slice(0, 2).map((w) => '原文含「' + w + '」'),
            ...matches,
            ...matchedPeople.map((n) => '提到' + n),
          ]
          hits.push({
            novelId: chapter.novel_id,
            chapterId: chapter.id,
            book: chapter.book,
            author: chapter.author,
            title: chapter.title,
            order: chapter.sort_order,
            offset: evidence.offset,
            revision: evidence.revision,
            excerpt: evidence.excerpt,
            people,
            reasons,
            score: row.score + supportingCues(evidence.excerpt, matches) + (ordered ? 5 : 0) + (exactText ? 20 : 0) + literalHits.length * 3,
          })
        }
      }
      hits.sort((a, b) => b.score - a.score || a.order - b.order || a.chapterId.localeCompare(b.chapterId))
      const displayed = diversify(hits, limit)
        .sort((a, b) => b.score - a.score)
        .map(({ score: _, ...hit }) => hit)
      const notices = [
        state.paused ? '索引已暂停。' : '',
        state.scanning || state.pending ? '仍有章节等待索引。' : '',
        state.skipped ? '超长章节未纳入。' : '',
        rows.length > CAP || chosen.length < new Set(rows.map((r) => r.chapter_id)).size || new Set(hits.map((h) => h.chapterId)).size > limit
          ? '仅列出部分候选，建议缩小范围。'
          : '',
        !concepts.length && facet !== 'exact' ? '未识别到已支持的特征，按原文词组查找。' : '',
        displayed.length ? '' : '已索引范围内未找到可核对的片段。',
      ].filter(Boolean)
      return {
        hits: displayed,
        concepts,
        limited: !!notices.length,
        notice: notices.join('') + '候选按原文和局部特征匹配。人物、关系和事件因果需结合上下文核对。',
      }
    })
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === '57014')
      throw new AiError('timeout', '检索耗时过长，请增加具体人物、动作或原文词组后重试', 503)
    throw error
  }
}
