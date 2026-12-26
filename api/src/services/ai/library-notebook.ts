import { noteKinds, noteStates, type NotebookData, type NotebookEntry, type Notebook, type Workspace } from '@shared/library-notebook'
import type { Db, DbClient } from '../../db/pool'
import { all, first, withTx } from '../../db/query'
import { newId } from '../auth'
import { novelVisibilitySql } from '../novel-visibility'
import { AiError } from './client'
import { chapterEvidence } from './agent-retrieval'
import { compareVersions } from './library-versions'
import { materialReviews } from './library-review'
import { projectReader, selectMaterials } from './library-materials'
import { discussion, discussionPoints, visibleLibraryTurn, type Speech } from './library-discussion'
import type { Access } from './library-reading'

type Input = Record<string, unknown>
type Source = NonNullable<NotebookData['source']>
type Row = Omit<NotebookEntry, 'warning'>
function invalid(message: string): never {
  throw new AiError('invalid', message, 422)
}
function conflict(message: string): never {
  throw new AiError('conflict', message, 409)
}
function field(value: unknown, max: number, required = false) {
  if (typeof value !== 'string' || value.includes('\0') || value.length > max || (required && !value.trim()))
    invalid('请检查必填项及长度限制（最多 ' + max + ' 字）')
  return value.trim()
}

export function workspaces(db: DbClient, user: string) {
  return all<Workspace>(db, 'SELECT id,title FROM ai_library_workspaces WHERE user_id=$1 ORDER BY updated_at DESC,id', [user])
}
export async function checkWorkspace(db: DbClient, user: string, id: unknown) {
  if (typeof id !== 'string' || !(await first(db, 'SELECT id FROM ai_library_workspaces WHERE user_id=$1 AND id=$2', [user, id])))
    throw new AiError('invalid', '创作项目不存在', 404)
  return id
}

// Never trust a client-supplied title, revision, or quote. Compare saved fingerprints to live chapters in one batch.
async function currentSources(db: DbClient, access: Access, ids: string[]) {
  const map = new Map<string, Source & { restricted: boolean; epoch: number; length: number }>()
  if (!ids.length) return map
  const rows = await all<{
    id: string
    title: string
    content: string
    sort_order: number
    novel_id: string
    book: string
    restricted: boolean
    epoch: number
  }>(
    db,
    `SELECT c.id,c.title,c.content,c.sort_order,c.novel_id,c.write_revision::float8 AS epoch,n.title AS book,n.content_rating='restricted' restricted
     FROM chapters c JOIN novels n ON n.id=c.novel_id WHERE c.id=ANY($3::text[]) AND ${novelVisibilitySql('$1')}
     AND ($2 OR n.content_rating<>'restricted')`,
    [access.userId, access.restricted, ids],
  )
  for (const row of rows) {
    const revision = chapterEvidence({ novelId: row.novel_id }, row).revision
    map.set(row.id, {
      novelId: row.novel_id,
      chapterId: row.id,
      revision,
      label: '《' + row.book + '》 · ' + row.title,
      restricted: row.restricted,
      epoch: row.epoch,
      length: row.content.length,
    })
  }
  return map
}
// Check original fingerprints once when recording the turn. Follow-ups can then
// validate the durable revision counters without loading whole chapters again.
export async function recordChapterVersions(
  db: DbClient,
  access: Access,
  sources: { chapterId?: string; novelId: string; revision: string }[],
  versions: Record<string, number>,
) {
  const ids = sources.flatMap((s) => (s.chapterId ? [s.chapterId] : []))
  if (!ids.length) return
  const current = await currentSources(db, access, ids)
  for (const source of sources) {
    if (!source.chapterId) continue
    const row = current.get(source.chapterId)
    const key = 'chapter:' + source.chapterId
    if (!row || row.novelId !== source.novelId || row.revision !== source.revision || (key in versions && versions[key] !== row.epoch)) {
      versions['stale:chapter'] = 1
    } else versions[key] = row.epoch
  }
  // End an unusually long dependency chain rather than allowing it to grow without bound.
  if (Object.keys(versions).filter((key) => key.startsWith('chapter:')).length > 120) versions['stale:limit'] = 1
}

export async function recentChapterVersions(db: DbClient, access: Access, session: string, versions: Record<string, number>) {
  const rows = await all<{ id: string; epoch: number }>(
    db,
    `WITH recent AS (
       SELECT reference_versions FROM ai_library_turns WHERE session_id=$1 AND answer IS NOT NULL ORDER BY id DESC LIMIT 10
     ), chapters_used AS (
       SELECT DISTINCT substr(k,9) id FROM recent CROSS JOIN LATERAL jsonb_object_keys(reference_versions) AS keys(k)
       WHERE k LIKE 'chapter:%'
     )
     SELECT c.id,c.write_revision::float8 AS epoch FROM chapters_used u JOIN chapters c ON u.id=c.id
     JOIN novels n ON n.id=c.novel_id WHERE ${novelVisibilitySql('$2')} AND ($3 OR n.content_rating<>'restricted')`,
    [session, access.userId, access.restricted],
  )
  for (const row of rows) versions['chapter:' + row.id] = row.epoch
}

const projection = `SELECT n.id,n.revision,n.data,n.updated_at::float8 AS "updatedAt",
 CASE WHEN n.workspace_id IS NOT NULL OR EXISTS(SELECT 1 FROM ai_library_uses u WHERE u.note_id=n.id AND u.workspace_id=$2) THEN '项目'
 WHEN EXISTS(SELECT 1 FROM ai_library_uses u WHERE u.note_id=n.id AND u.session_id=$3) THEN '对话' ELSE '停用' END AS usage
 FROM ai_library_notes n WHERE n.user_id=$1 AND (n.workspace_id=$2 OR n.workspace_id IS NULL)`
export async function inspectLibraryNotes(db: DbClient, access: Access, session: string, workspace: string | null, forPrompt = false, allowReferences = true, only?: string[]) {
  const rows = await all<Row>(
    db,
    projection +
      (only ? ' AND n.id=ANY($4::text[])' : forPrompt
        ? ` AND (n.workspace_id IS NOT NULL OR ($4 AND n.data->>'state'='已确定' AND EXISTS(SELECT 1 FROM ai_library_uses u WHERE u.note_id=n.id AND (u.session_id=$3 OR u.workspace_id=$2))))`
        : '') +
      ' ORDER BY n.updated_at DESC,n.id',
    only ? [access.userId, workspace, session, only] : forPrompt ? [access.userId, workspace, session, allowReferences] : [access.userId, workspace, session],
  )
  const sources = await currentSources(
    db,
    access,
    rows.flatMap((r) => (r.data.source ? [r.data.source.chapterId] : [])),
  )
  const entries = rows.map((row) => {
    const { source, expiresAt } = row.data
    const current = source && sources.get(source.chapterId)
    const warning =
      source && (!current || current.novelId !== source.novelId)
        ? '来源已移除或无权查看'
        : source && current?.revision !== source.revision
          ? '原章已变更，请重新核对'
          : expiresAt && expiresAt <= Date.now()
            ? '已过期'
            : ''
    if (source && !current) row.data = { ...row.data, source: { ...source, label: '不可用的原章' } }
    return { ...row, warning }
  })
  return { entries, sources }
}
export async function notebook(db: DbClient, access: Access, session: string, workspaceId: string | null): Promise<Notebook> {
  const { entries } = await inspectLibraryNotes(db, access, session, workspaceId)
  const reviews = materialReviews(entries)
  const checked = entries.map((entry) => ({ ...entry, review: reviews.get(entry.id) }))
  return {
    workspaceId,
    entries: checked,
    workspaces: await workspaces(db, access.userId),
    discussion: await discussion(db, session, access.restricted, entries),
  }
}
export async function notebookContext(
  db: DbClient,
  access: Access,
  session: string,
  workspace: string | null,
  allow: boolean,
  question: string,
  plan?: Parameters<typeof materialReviews>[1],
) {
  const { entries, sources } = await inspectLibraryNotes(db, access, session, workspace, true, allow)
  const dependencies = new Set<string>()
  const versions: Record<string, number> = {}
  let restricted = false
  const eligible = entries.filter(({ warning, data }) => !warning && data.state !== '已搁置' && (data.kind !== '参考' || (allow && data.state === '已确定')))
  const selected = selectMaterials(eligible, question)
  const log = new Map<string, string>()
  for (const [entry, line] of selected) {
    const mode = JSON.parse(line).content === entry.data.content ? '全文' : '节选'
    log.set(entry.id, entry.data.title + ' · 第 ' + entry.revision + ' 版 · ' + mode)
  }
  const checks = materialReviews(eligible, allow ? plan : undefined)
  const paused = entries.some(({ data, warning }) => question.includes(data.title) && (data.kind === '参考' ? allow && !!warning : data.state === '已搁置'))
  const reviews = [...new Set(checks.values())].slice(0, 6)
  if (paused) {
    reviews.unshift('提到的资料有已搁置或失效的条目。请作者核对，勿靠旧对话补齐或擅自改用另一篇试写。')
  }
  const linkedReferences = new Set<string>()
  for (const entry of eligible) {
    const hint = checks.get(entry.id)
    if (!selected.has(entry) && (!hint || !reviews.includes(hint))) continue
    versions[entry.id] = entry.revision
    const source = entry.data.source
    if (source) {
      if (selected.has(entry)) linkedReferences.add(source.novelId)
      dependencies.add(source.novelId)
      restricted ||= !!sources.get(source.chapterId)?.restricted
    }
  }
  reviews.forEach((value, i) => log.set('review:' + i, '待核对 · ' + value))
  const project = workspace ? projectReader(eligible, versions, log) : undefined
  // A project note read by tool can be absent from this turn's excerpts and still be current.
  const currentVersions = { ...versions }
  if (paused) versions['paused:single-turn'] = 1
  for (const { id, revision, data } of eligible) if (data.kind !== '参考') currentVersions[id] = revision
  const comparison = workspace ? await compareVersions(db, access.userId, workspace, eligible, question) : undefined
  if (comparison?.samples) {
    // Deliberately absent from currentVersions so a later reply never quotes a superseded draft as canon.
    versions['history:' + comparison.id] = comparison.current
    for (const sample of comparison.samples)
      log.set('history:' + sample.revision, sample.title + ' · 第 ' + sample.revision + ' 版 · 对照' + (sample.partial ? '节选' : '全文'))
  }
  const unlinkedReferences = [...selected.keys()].filter((e) => e.data.kind === '参考' && !e.data.source).length
  const missingReferences = eligible.filter((e) => e.data.kind === '参考' && question.includes(e.data.title) && !selected.has(e)).length
  return {
    materials: [...selected.values()],
    comparison,
    reviews,
    linkedReferences,
    unlinkedReferences,
    missingReferences,
    versions,
    currentVersions,
    dependencies,
    restricted,
    omitted: eligible.length - selected.size,
    project,
    log,
  }
}

async function parseData(db: DbClient, access: Access, session: string, b: Input, old?: NotebookData): Promise<NotebookData> {
  const kind = b.kind as NotebookData['kind'],
    state = b.state as NotebookData['state']
  if (!noteKinds.includes(kind) || !noteStates.includes(state)) invalid('资料类别或状态无效')
  const ref = kind === '参考'
  if (old && (old.kind === '参考') !== ref) invalid('参考和项目资料不可互换')
  const title = field(b.title, 100, true),
    content = field(b.content, ref ? 1200 : kind === '临时试写' ? 16000 : 4000, true)
  const avoid = ref ? field(b.avoid ?? '', 600) : '',
    scope = ref ? field(b.scope ?? '', 120) : ''
  let source = old?.source,
    expiresAt = old?.expiresAt ?? 0
  if (ref && b.days !== undefined) {
    if (typeof b.days !== 'number' || ![0, 1, 7, 30].includes(b.days)) invalid('有效期无效')
    expiresAt = b.days ? Date.now() + b.days * 86400000 : 0
  }
  if (ref && b.evidence) {
    const hit = await first<{ chapter: string; revision: string; novel: string; start_pos: string | null; end_pos: string | null }>(
      db,
      `SELECT s->>'chapterId' chapter,s->>'revision' revision,s->>'novelId' novel,
        s->>'offset' start_pos,s->>'endOffset' end_pos
      FROM ai_library_turns t CROSS JOIN LATERAL jsonb_array_elements(t.sources) s
      WHERE t.session_id=$1 AND s->>'id'=$2 AND s->>'kind'='chapter' AND ($3 OR NOT t.restricted) LIMIT 1`,
      [session, field(b.evidence, 160, true), access.restricted],
    )
    if (!hit) invalid('请从当前对话选择原文章节')
    const current = (await currentSources(db, access, [hit.chapter])).get(hit.chapter)
    if (!current || current.novelId !== hit.novel || current.revision !== hit.revision) conflict('来源已变化或不可用，请重新查阅')
    source = { novelId: hit.novel, chapterId: hit.chapter, revision: hit.revision, label: current.label }
    if (hit.start_pos !== null || hit.end_pos !== null) {
      const offset = Number(hit.start_pos)
      const endOffset = Number(hit.end_pos)
      if (
        !hit.start_pos ||
        !hit.end_pos ||
        !Number.isSafeInteger(offset) ||
        !Number.isSafeInteger(endOffset) ||
        offset < 0 ||
        endOffset <= offset ||
        endOffset > current.length
      )
        conflict('来源位置无效，请重新查阅')
      source = { ...source, offset, endOffset, label: `${current.label} · 位置 ${offset + 1}–${endOffset}` }
    }
  }
  return { kind, state, title, content, avoid, scope, expiresAt, source }
}

async function assign(db: DbClient, id: string, session: string, workspace: string | null, usage: unknown) {
  if (typeof usage !== 'string' || !['项目', '对话', '停用'].includes(usage) || (usage === '项目' && !workspace)) invalid('请选择有效使用范围')
  await db.query('DELETE FROM ai_library_uses WHERE note_id=$1 AND (session_id=$2 OR workspace_id=$3)', [id, session, workspace])
  if (usage === '项目') {
    await db.query('DELETE FROM ai_library_uses WHERE note_id=$1 AND session_id IN (SELECT id FROM ai_library_sessions WHERE workspace_id=$2)', [id, workspace])
    await db.query('INSERT INTO ai_library_uses(note_id,workspace_id) VALUES($1,$2)', [id, workspace])
  }
  if (usage === '对话') await db.query('INSERT INTO ai_library_uses(note_id,session_id) VALUES($1,$2)', [id, session])
}

export async function mutateNotebook(db: Db, access: Access, session: string, input: unknown) {
  const b = (input ?? {}) as Input
  const user = access.userId
  return withTx(db, async (query) => {
    const tx = { query }
    const owner = await first<{ workspace_id: string | null }>(tx, 'SELECT workspace_id FROM ai_library_sessions WHERE id=$1 AND user_id=$2 FOR UPDATE', [
      session,
      user,
    ])
    if (!owner) throw new AiError('invalid', '对话不存在', 404)
    const workspace = owner.workspace_id
    if ((b.workspaceId ?? null) !== workspace) conflict('项目已变化，请重新打开')
    if (
      await first(tx, "SELECT 1 FROM ai_library_turns t JOIN ai_tasks a ON a.id=t.task_id WHERE t.session_id=$1 AND a.status IN ('queued','running')", [
        session,
      ])
    )
      conflict('请等当前回复结束')
    const now = Date.now()
    if (b.action === 'ignore' || (b.action === 'save' && b.origin !== undefined)) {
      const origin = b.origin
      if (typeof origin !== 'string' || !/^[1-9]\d{0,17}(?:\.[1-9]\d{0,3})?$/.test(origin)) invalid('请核对原话')
      const ignored = b.action === 'ignore'
      if (!ignored && (!workspace || (b.data as Input)?.kind === '参考')) invalid('请先选择创作项目')
      const turn = await first<Speech>(
        tx,
        `SELECT id::text AS cursor, question, review_state AS reviewed, point_reviews FROM ai_library_turns t
         WHERE session_id=$1 AND id=$2 AND answer IS NOT NULL AND ${visibleLibraryTurn('$3')} FOR UPDATE`,
        [session, origin.split('.')[0], access.restricted],
      )
      if (!turn || !discussionPoints(turn).some((p) => p.cursor === origin && !p.reviewed)) conflict('原话已处理或不可用，请刷新核对')
      const state = ignored ? 'ignored' : 'saved'
      if (origin === turn.cursor) {
        await query('UPDATE ai_library_turns SET review_state=$2 WHERE id=$1', [turn.cursor, state])
      } else {
        await query('UPDATE ai_library_turns SET point_reviews=point_reviews || $2::jsonb WHERE id=$1', [turn.cursor, JSON.stringify({ [origin]: state })])
      }
      if (ignored) return { ok: true }
    }
    if (b.action === 'attach') {
      if (workspace) conflict('每条对话仅归属一个项目，请另开对话')
      const id = b.target ? await checkWorkspace(tx, user, b.target) : newId('workspace')
      if (!b.target)
        await query('INSERT INTO ai_library_workspaces(id,user_id,title,updated_at) VALUES($1,$2,$3,$4)', [id, user, field(b.title, 100, true), now])
      await query('UPDATE ai_library_sessions SET workspace_id=$1,updated_at=$2 WHERE id=$3', [id, now, session])
      return { id }
    }
    if (b.action === 'rename' && workspace) {
      await query('UPDATE ai_library_workspaces SET title=$1,updated_at=$2 WHERE id=$3 AND user_id=$4', [field(b.title, 100, true), now, workspace, user])
      return { id: workspace }
    }
    const id = b.id ? field(b.id, 160, true) : newId('note')
    const old = await first<{ data: NotebookData; revision: number; workspace_id: string | null }>(
      tx,
      'SELECT data,revision,workspace_id FROM ai_library_notes WHERE user_id=$1 AND id=$2 AND (workspace_id=$3 OR workspace_id IS NULL) FOR UPDATE',
      [user, id, workspace],
    )
    if (b.id && !old) throw new AiError('invalid', '资料不存在', 404)
    if (b.action === 'history' && old) {
      const before = typeof b.before === 'number' && Number.isSafeInteger(b.before) && b.before > 0 ? b.before : 2147483647
      const versions = await all<{ data: NotebookData; revision: number; updatedAt: number }>(
        tx,
        'SELECT data,revision,saved_at::float8 AS "updatedAt" FROM ai_library_versions WHERE note_id=$1 AND revision<$2 ORDER BY revision DESC LIMIT 20',
        [id, before],
      )
      const sources = await currentSources(
        tx,
        access,
        versions.flatMap((v) => (v.data.source ? [v.data.source.chapterId] : [])),
      )
      for (const v of versions) if (v.data.source && !sources.has(v.data.source.chapterId)) v.data.source.label = '不可用的原章'
      return { versions }
    }
    if ((old?.revision ?? 0) !== b.revision) conflict('资料已更新，请刷新后核对')
    if (b.action === 'delete' && old) {
      await query('DELETE FROM ai_library_notes WHERE id=$1', [id])
      return { id }
    }
    if (b.action === 'use' && old?.data.kind === '参考') {
      const current = await first<Row>(tx, projection + ' AND n.id=$4', [user, workspace, session, id])
      if (!current || current.usage !== b.previous) conflict('使用范围已调整，请刷新后重试')
      await assign(tx, id, session, workspace, b.usage)
      return { id }
    }
    if (b.action !== 'save') invalid('未知资料操作')
    const data = await parseData(tx, access, session, (b.data ?? {}) as Input, old?.data)
    const target = old ? old.workspace_id : data.kind === '参考' ? null : workspace
    if (!target && data.kind !== '参考' && data.kind !== '临时试写') invalid('请先选择创作项目')
    const revision = (old?.revision ?? 0) + 1
    if (!old) {
      await query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [user])
      if (await first(tx, 'SELECT 1 FROM ai_library_notes WHERE user_id=$1 AND workspace_id IS NOT DISTINCT FROM $2::text OFFSET 99 LIMIT 1', [user, target]))
        invalid('每个项目或个人参考库最多 100 条，请先整理')
      await query('INSERT INTO ai_library_notes(id,user_id,workspace_id,data,revision,updated_at) VALUES($1,$2,$3,$4::jsonb,1,$5)', [
        id,
        user,
        target,
        JSON.stringify(data),
        now,
      ])
      if (data.kind === '参考') await assign(tx, id, session, workspace, b.usage ?? '停用')
    } else await query('UPDATE ai_library_notes SET revision=$1,data=$2::jsonb,updated_at=$3 WHERE id=$4', [revision, JSON.stringify(data), now, id])
    await query('INSERT INTO ai_library_versions(note_id,revision,data,saved_at) VALUES($1,$2,$3::jsonb,$4)', [id, revision, JSON.stringify(data), now])
    return { id, revision }
  })
}
