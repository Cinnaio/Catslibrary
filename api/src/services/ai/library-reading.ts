import { libraryFacets, type LibraryPin } from '@shared/library-search'
import { searchLibrary } from './library-search'
import { rhythm } from './library-craft'
import { getStyleProfileForAnchor } from './style-profile'
import type { AgentEvidence } from '@shared/ai-agent'
import type { Db } from '../../db/pool'
import { all, first } from '../../db/query'
import { novelVisibilitySql } from '../novel-visibility'
import { chapterEvidence, searchAgentStory } from './agent-retrieval'
import { AiError, type AiFunctionTool } from './client'

export type Access = { userId: string; restricted: boolean }
export type Selection = { novelId: string; ordinal: number; pin?: LibraryPin }
type Book = { id: string; title: string; author: string; description: string; restricted: boolean; last: string }
const catalog = `SELECT n.id,n.title,n.author,n.content_rating='restricted' restricted,left(n.description,160) description,
 (SELECT id FROM chapters WHERE novel_id=n.id ORDER BY sort_order DESC,id DESC LIMIT 1) AS last
 FROM novels n WHERE ${novelVisibilitySql('$1')} AND ($2 OR n.content_rating <> 'restricted')`

export function findBooks(db: Db, access: Access, query: string) {
  return all<Book>(
    db,
    catalog +
      ` AND (strpos(lower(n.title),lower($3))>0 OR strpos(lower(n.author),lower($3))>0
    OR strpos(lower(n.description),lower($3))>0) ORDER BY (n.title=$3) DESC,n.updated_at DESC,n.id LIMIT 10`,
    [access.userId, access.restricted, query.trim().slice(0, 80)],
  )
}

export function parseSelection(value: unknown): Selection[] {
  if (
    !Array.isArray(value) ||
    value.length > 3 ||
    value.some(
      (v) =>
        !v || typeof v.novelId !== 'string' || !v.novelId || v.novelId.length > 160 || !Number.isSafeInteger(v.ordinal) || v.ordinal < 0 || v.ordinal > 100000,
    )
  )
    throw new AiError('invalid', '每轮最多引用三本书，请检查目录序号', 422)
  return value.map(({ novelId, ordinal, pin }) => {
    if (pin === undefined) return { novelId, ordinal }
    if (
      !pin ||
      ordinal !== 0 ||
      typeof pin.chapterId !== 'string' ||
      !pin.chapterId ||
      pin.chapterId.length > 160 ||
      typeof pin.revision !== 'string' ||
      !/^[a-f0-9]{64}$/.test(pin.revision) ||
      !Number.isSafeInteger(pin.offset) ||
      pin.offset < 0
    )
      throw new AiError('invalid', '请重新选择检索片段', 422)
    return { novelId, ordinal, pin: { chapterId: pin.chapterId, revision: pin.revision, offset: pin.offset } }
  })
}

export const readingTools: AiFunctionTool[] = [
  {
    type: 'function',
    function: {
      name: 'find_books',
      description: '按书名、作者或简介中的关键词找已入库作品，重名需向用户核对。',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_book',
      description:
        '用已找到的作品 ID 查人物、别名和情节。query 为 1–6 个空格分隔的关键词。人物、情节对照用 mode=scenes 按不同章节取样，related 可填关系对象或处境词。情节对照用 mode=plot，query 查铺垫，related 查后果。文风分析用 mode=style 读取画像并核对指定 ordinal 原章，默认取第一章。或指定 ordinal 按目录序号读章，offset 为字符偏移。',
      parameters: {
        type: 'object',
        properties: {
          novelId: { type: 'string' },
          mode: { type: 'string', enum: ['scenes', 'plot', 'style', 'lookup'] },
          related: { type: 'string' },
          query: { type: 'string' },
          ordinal: { type: 'integer', minimum: 1 },
          offset: { type: 'integer', minimum: 0 },
        },
        required: ['novelId'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_library',
      description:
        '按描述在已索引的全书库找相似原文。query 写人物动作、关系或情节转折、情绪或文风，保留关键细节。facet 可选 all 综合、character 人物、relationship 关系、plot 情节、mood 情绪、style 文风、exact 原句。只返回候选，勿把同段出现当成因果或同一人。',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', maxLength: 160 }, facet: { type: 'string', enum: Object.keys(libraryFacets) } },
        required: ['query'],
        additionalProperties: false,
      },
    },
  },
]

export function libraryReader(db: Db, access: Access, selected: Selection[], excludeNovelId = '') {
  const allowed = new Set(selected.map((s) => s.novelId))
  const dependencies = new Set<string>()
  let restricted = false
  let usedProfile = false
  function track(book: Book) {
    dependencies.add(book.id)
    restricted ||= book.restricted
  }
  const opened = new Set<string>()
  const sources: (AgentEvidence & { book: string; number: number })[] = []
  let calls = 0,
    characters = 0
  async function open(id: string) {
    if (id === excludeNovelId || !allowed.has(id) || (!opened.has(id) && opened.size >= 3)) throw new AiError('invalid', '请先选书，每轮最多查阅三本', 422)
    const book = await first<Book>(db, catalog + ' AND n.id=$3', [access.userId, access.restricted, id])
    if (!book) throw new AiError('invalid', '引用作品已移除或不可访问', 404)
    track(book)
    opened.add(id)
    return book
  }
  async function pinned(book: Book, pin: LibraryPin) {
    const row = await first<{ id: string; title: string; content: string; sort_order: number }>(
      db,
      'SELECT id,title,content,sort_order FROM chapters WHERE novel_id=$1 AND id=$2',
      [book.id, pin.chapterId],
    )
    const hit = row && chapterEvidence({ novelId: book.id }, row, pin.offset)
    if (!hit || hit.revision !== pin.revision || !hit.excerpt.trim() || /[\uDC00-\uDFFF]/u.test(hit.excerpt[0]!))
      throw new AiError('conflict', '检索片段已变化，请重新查找', 409)
    const prior = sources.find((s) => s.id === hit.id)
    if (prior) return { reused: prior.number }
    if (characters + hit.excerpt.length > 6000 || sources.length >= 12) throw new AiError('invalid', '已到本轮查阅上限', 422)
    const entry = { ...hit, book: book.title, number: sources.length + 1 }
    sources.push(entry)
    characters += hit.excerpt.length
    return entry
  }
  async function read(book: Book, ordinal: number, query: string, offset = 0, mode = 'lookup', related = '') {
    if (!book.last) return { error: '没有入库章节' }
    const scope = { novelId: book.id, afterChapterId: book.last }
    let hits: AgentEvidence[]
    let relatedTerms: string[] = []
    let profile: { style?: string; earlierSample?: boolean; profileNote?: string; sampleThrough?: string; sampleCount?: number } = {}
    let setupTerms: string[] = []
    if (mode === 'style') {
      const style = await getStyleProfileForAnchor(db, book.id, book.last)
      if (style.eligibility === 'usable') {
        const excerpt = style.profile.slice(0, Math.max(0, Math.min(1000, 6000 - characters - 900)))
        if (excerpt) {
          usedProfile = true
          profile = {
            style: excerpt,
            earlierSample: style.isOlderThanAnchor,
            sampleThrough: style.source?.chapterTitle,
            sampleCount: style.source?.sampleCount,
          }
          characters += excerpt.length
        } else profile = { profileNote: '剩余额度优先展示原章' }
      } else profile = { profileNote: '无可用文风画像，仅核对原文' }
      ordinal ||= 1
    }
    if (mode === 'plot') {
      const setup = await searchAgentStory(db, scope, query, 'chapter', 0, false, { order: 'earliest' })
      const payoff = await searchAgentStory(db, scope, related.trim() || query, 'chapter', 0, false, { order: 'latest' })
      setupTerms = setup.terms
      relatedTerms = payoff.terms
      const first = setup.sources[0]
      const last = payoff.sources[0]
      const middle = [...setup.sources, ...payoff.sources].find(
        (s) =>
          s.chapterId !== first?.chapterId &&
          s.chapterId !== last?.chapterId &&
          setupTerms.some((w) => s.excerpt.includes(w)) &&
          relatedTerms.some((w) => s.excerpt.includes(w)),
      )
      const choices = new Map<string, AgentEvidence>()
      for (const hit of [first, last, middle, ...setup.sources, ...payoff.sources]) {
        if (!hit || choices.has(hit.id)) continue
        choices.set(hit.id, hit)
        if (choices.size >= 3) break
      }
      const ordered = await all<{ id: string }>(db, 'SELECT id FROM chapters WHERE novel_id=$1 AND id=ANY($2::text[]) ORDER BY sort_order,id', [
        book.id,
        [...choices.values()].map((s) => s.chapterId),
      ])
      hits = ordered.flatMap(({ id }) => [...choices.values()].filter((s) => s.chapterId === id).sort((a, b) => a.offset - b.offset))
    } else if (mode === 'scenes') {
      const result = await searchAgentStory(db, scope, query, 'chapter', 0, false, { related })
      const seen = new Set(sources.filter((s) => s.novelId === book.id).map((s) => s.chapterId))
      // A heavily represented pair can occupy the whole relevance batch.
      // Use the existing second read to look for a different context as well.
      const compare = !!result.relatedTerms?.length
      const extra =
        result.matchingChapters > result.examinedChapters && characters < 5100
          ? (await searchAgentStory(db, scope, query, 'chapter', 0, false, compare ? { related, order: 'contrast' } : { order: 'earliest' })).sources
          : []
      const subjects = [...result.terms, ...(result.aliases ?? []).flatMap(({ name, alias }) => [name, alias])]
      relatedTerms = result.relatedTerms ?? []
      const candidates = [...result.sources, ...extra].filter((s) => {
        if (!s.chapterId || seen.has(s.chapterId) || !subjects.some((term) => s.excerpt.toLowerCase().includes(term.toLowerCase()))) return false
        seen.add(s.chapterId)
        return true
      })
      // Sample both contexts where possible, then restore directory order.
      const ordered =
        candidates.length > 1
          ? await all<{ id: string }>(db, 'SELECT id FROM chapters WHERE novel_id=$1 AND id=ANY($2::text[]) ORDER BY sort_order,id', [
              book.id,
              candidates.map((s) => s.chapterId),
            ])
          : []
      const rank = new Map(ordered.map(({ id }, i) => [id, i]))
      const byChapter = [...candidates].sort((a, b) => (rank.get(a.chapterId!) ?? 0) - (rank.get(b.chapterId!) ?? 0))
      const mentionsRelated = (s: AgentEvidence) => relatedTerms.some((term) => s.excerpt.toLowerCase().includes(term.toLowerCase()))
      const chosen = new Set<AgentEvidence>()
      const choices = compare
        ? [[...byChapter].reverse().find(mentionsRelated), candidates.find((s) => !mentionsRelated(s)), byChapter[0], byChapter.at(-1)]
        : [candidates[0], byChapter[0], byChapter.at(-1)]
      for (const choice of [...choices, ...candidates]) {
        if (chosen.size === 3) break
        if (choice) chosen.add(choice)
      }
      hits = byChapter.filter((s) => chosen.has(s))
    } else if (ordinal) {
      if (!Number.isSafeInteger(ordinal) || ordinal < 1 || ordinal > 100000 || !Number.isSafeInteger(offset) || offset < 0)
        throw new AiError('invalid', '目录序号或位置无效', 422)
      const row = await first<{ id: string; title: string; content: string; sort_order: number }>(
        db,
        'SELECT id,title,content,sort_order FROM chapters WHERE novel_id=$1 ORDER BY sort_order,id LIMIT 1 OFFSET $2',
        [book.id, ordinal - 1],
      )
      if (!row || offset >= row.content.length) throw new AiError('invalid', '目录中没有这一章或正文位置无效', 422)
      hits = [chapterEvidence(scope, row, offset)]
    } else {
      hits = (await searchAgentStory(db, scope, query, excludeNovelId ? 'chapter' : 'all')).sources.slice(0, 2)
    }
    const evidence = []
    const reused: number[] = []
    const sampled: { number: number; rhythm: ReturnType<typeof rhythm> }[] = []
    for (const hit of hits) {
      const prior = sources.find((s) => s.id === hit.id)
      if (prior) {
        reused.push(prior.number)
        if (mode === 'style') sampled.push({ number: prior.number, rhythm: rhythm(prior.excerpt) })
        continue
      }
      if (sources.length >= 12 || characters + hit.excerpt.length > 6000) continue
      characters += hit.excerpt.length
      sources.push({ ...hit, book: book.title, number: sources.length + 1 })
      const matches = (terms: string[]) => terms.filter((term) => hit.excerpt.toLowerCase().includes(term.toLowerCase()))
      evidence.push({
        number: sources.length,
        ...hit,
        ...(mode === 'plot' ? { setupHits: matches(setupTerms) } : {}),
        ...(mode === 'scenes' || mode === 'plot' ? { relatedHits: matches(relatedTerms) } : {}),
        ...(mode === 'style' || ordinal ? { rhythm: rhythm(hit.excerpt) } : {}),
      })
    }
    return {
      book: book.title,
      ...profile,
      evidence,
      ...(reused.length ? { reused } : {}),
      ...(sampled.length ? { sampled } : {}),
      limited: true,
      ...(mode === 'plot' ? { scope: '按目录和段落位置排列。命中词不证明因果，reused 指本轮已给的片段编号，缺少依据须说明。' } : {}),
    }
  }
  return {
    sources,
    dependencies,
    get usedProfile() {
      return usedProfile
    },
    get restricted() {
      return restricted
    },
    async references() {
      const refs = []
      for (const s of selected) {
        const book = await open(s.novelId)
        refs.push({
          id: book.id,
          title: book.title,
          author: book.author,
          ordinal: s.ordinal,
          material: s.pin ? await pinned(book, s.pin) : s.ordinal ? await read(book, s.ordinal, '') : undefined,
        })
      }
      return refs
    },
    async execute(name: string, raw: string) {
      if (++calls > 8 || raw.length > 1024) return { error: '已到检索上限' }
      try {
        const a = JSON.parse(raw)
        const query = typeof a.query === 'string' ? a.query.trim() : ''
        if (name === 'search_library') {
          const result = await searchLibrary(db, access, { query, facet: a.facet }, excludeNovelId, 6)
          const evidence = []
          for (const hit of result.hits) {
            if (!opened.has(hit.novelId) && opened.size >= 3) continue
            if (characters + hit.excerpt.length > 6000 || sources.length >= 12) break
            allowed.add(hit.novelId)
            const book = await open(hit.novelId)
            const excerpt = await pinned(book, hit)
            evidence.push({
              ...excerpt,
              book: book.title,
              novelId: book.id,
              author: book.author,
              order: hit.order,
              signals: hit.reasons,
              possibleNames: hit.people,
            })
          }
          return { notice: result.notice, concepts: result.concepts, limited: result.limited || evidence.length < result.hits.length, evidence }
        }
        if (name === 'find_books' && query) {
          const books = (await findBooks(db, access, query)).filter((b) => b.id !== excludeNovelId)
          for (const b of books) {
            allowed.add(b.id)
            track(b)
          }
          return books.map(({ id, title, author, description }) => ({ id, title, author, description }))
        }
        if (name === 'read_book' && characters < 6000 && sources.length < 12)
          return await read(await open(a.novelId), a.ordinal ?? 0, query, a.offset ?? 0, a.mode, typeof a.related === 'string' ? a.related : '')
        return { error: '无法继续检索' }
      } catch (e) {
        return { error: e instanceof AiError ? e.message : '请检查检索参数' }
      }
    },
  }
}
