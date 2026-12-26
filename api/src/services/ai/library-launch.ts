import type { Db } from '../../db/pool'
import { all, first, withTx } from '../../db/query'
import { newId } from '../auth'
import { applyContentRatingChange, CONTENT_RATING_RULE_VERSION } from '../content-rating-governance'
import { evaluateContentRatingRules, loadContentRatingRuleSet } from '../content-rating-rules'
import { appendAgentEvent, createAgentSession, findAgentSession } from './agent-store'
import { validateAgentPreferences } from './agent-scale'
import { AiError } from './client'
import { ownLibrary, runningLibraryTask } from './library-chat'

import { createHash, randomUUID } from 'node:crypto'
import type { LaunchCatalog, LaunchPreview } from '@shared/library-launch'
import type { NotebookData, NotebookEntry } from '@shared/library-notebook'
import { AGENT_REFERENCE_LIMIT, AGENT_REFERENCE_BUDGET } from '@shared/ai-agent'
import type { Access } from './library-reading'
import { eligible, usage } from './library-links'
import { inspectLibraryNotes } from './library-notebook'
import { materialReviews } from './library-review'
import { saveGeneration } from './generations'
import { createSceneAssemblyTask, updateAiTask } from './tasks'

type PickInput = { id: string; revision: number; version?: number }
type Input = { title: string; author: string; description: string; brief: string; picks: PickInput[] }
type RecordRow = { input: Input; digest: string; created_at: number; novel_id: string | null; session_id: string | null }
const lifetime = 30 * 60 * 1000
function invalid(message: string): never {
  throw new AiError('invalid', message, 422)
}
function conflict(message: string): never {
  throw new AiError('conflict', message, 409)
}
function field(value: unknown, max: number, required = false) {
  if (typeof value !== 'string' || value.includes('\0') || value.length > max || (required && !value.trim())) invalid('请检查必填项和字数上限 ' + max)
  return value.trim()
}
function parse(body: Record<string, unknown>): Input {
  const title = field(body.title, 100, true),
    author = field(body.author, 100, true),
    description = field(body.description ?? '', 2000),
    brief = field(body.brief ?? '', 4000)
  if (!Array.isArray(body.picks) || body.picks.length > 60) invalid('请核对所选项目资料，最多 60 项')
  const picks = body.picks.map((p) => {
    if (
      !p ||
      !Number.isSafeInteger(p.revision) ||
      (p.version !== undefined && (!Number.isSafeInteger(p.version) || p.version < 1 || p.version > p.revision || p.version > 2147483647))
    )
      invalid('请核对资料版本')
    return { id: field(p.id, 160, true), revision: p.revision, version: p.version }
  })
  if (new Set(picks.map((p) => p.id)).size !== picks.length) invalid('每份资料只能选择一个版本')
  if (!brief && !picks.length) invalid('请填写创作约定或选择项目资料')
  return { title, author, description, brief, picks }
}
function destinations(input: Input, selected: NotebookEntry[]) {
  const warnings = new Set(materialReviews(selected).values())
  let brief = input.brief
  const items: LaunchPreview['items'] = []
  let references = 0,
    budget = 0,
    drafts = 0,
    memories = 0
  for (const { data, revision } of selected) {
    const { kind, title, content } = data
    if (kind === '参考') {
      const guide = usage(data)
      budget += title.length + guide.length + content.length + '项目参考'.length
      if (++references > AGENT_REFERENCE_LIMIT || budget > AGENT_REFERENCE_BUDGET)
        invalid('请精简长期参考，最多 ' + AGENT_REFERENCE_LIMIT + ' 张、合计 ' + AGENT_REFERENCE_BUDGET + ' 字')
      items.push({ destination: '长期写作参考', title, content, revision, usage: [data.source?.label, guide].filter(Boolean).join('\n') })
    } else if (kind === '临时试写') {
      if (++drafts > 10) invalid('最多选择 10 篇试写')
      if (Array.from(content).length > 12000) warnings.add(`《${title}》将完整保留为草稿。局部改写采纳后的全文上限为 12000 字，可先精简或分篇。`)
      items.push({ destination: '未发布草稿', title, content, revision, usage: '' })
    } else {
      const label = kind + ' · ' + title
      const next = [brief, '【' + label + '】\n' + content].filter(Boolean).join('\n\n')
      if (next.length <= 4000) {
        brief = next
        continue
      }
      const chunks = content.match(/[\s\S]{1,1000}/gu) ?? []
      for (const [index, chunk] of chunks.entries()) {
        if (++memories > 24) invalid('超出创作约定和 24 条作品记忆容量，请精简设定')
        items.push({
          destination: '作品记忆',
          title: Array.from(label).slice(0, 88).join('') + (chunks.length > 1 ? ' · ' + (index + 1) : ''),
          content: chunk,
          revision,
          usage: '',
        })
      }
    }
  }
  return { brief, items, warnings: [...warnings] }
}

export async function launchLibrary(db: Db, access: Access, id: string, raw: unknown) {
  const body = raw as Record<string, unknown>
  if (!body || typeof body.action !== 'string' || !['list', 'preview', 'confirm', 'open'].includes(String(body.action))) invalid('请选择建书操作')
  const user = access.userId
  return withTx(db, async (query) => {
    const tx = { query }
    const { workspaceId: w, dialogSettings } = await ownLibrary(tx, user, id, true)
    if (!w || w !== body.workspaceId || !(await first(tx, 'SELECT id FROM ai_library_workspaces WHERE id=$1 AND user_id=$2 FOR UPDATE', [w, user])))
      conflict('项目已变更，请刷新')
    const now = Date.now()
    if (body.action === 'list') {
      const { entries } = await inspectLibraryNotes(tx, access, id, w)
      const choices = entries.filter(eligible)
      const versions = await all<{ note_id: string; revision: number }>(
        tx,
        `SELECT note_id,revision FROM ai_library_versions WHERE note_id=ANY($1::text[]) AND data->>'kind'='临时试写' AND data->>'state' IN ('已确定','待讨论') ORDER BY revision DESC`,
        [choices.filter((e) => e.data.kind === '临时试写').map((e) => e.id)],
      )
      const books = await all<LaunchCatalog['books'][number]>(
        tx,
        'SELECT id AS token,title FROM ai_library_launches WHERE workspace_id=$1 AND novel_id IS NOT NULL ORDER BY created_at DESC',
        [w],
      )
      return {
        books,
        options: choices.map(({ id, data, revision }) => ({
          id,
          title: data.title,
          kind: data.kind,
          revision,
          versions: versions.filter((v) => v.note_id === id && v.revision <= revision).map((v) => v.revision),
        })),
      }
    }
    const token = body.action === 'preview' ? randomUUID() : field(body.token, 100, true)
    const record =
      body.action === 'preview' ? null : await first<RecordRow>(tx, 'SELECT * FROM ai_library_launches WHERE id=$1 AND workspace_id=$2', [token, w])
    if (record?.session_id) {
      const session = await findAgentSession(tx, user, record.session_id)
      if (!session || session.novelId !== record.novel_id) conflict('原创作对话或作品已删除，请在作品助手查看')
      return { session }
    }
    if (body.action !== 'preview' && (body.action !== 'confirm' || !record || now - Number(record.created_at) >= lifetime)) conflict('预览失效，请重新预览')
    if (await runningLibraryTask(tx, id)) conflict('请等本轮回复结束')
    const input = record?.input ?? parse(body)
    const { title, author, description, picks } = input
    const key = title.normalize('NFKC').replace(/\s+/gu, '').toLowerCase()
    if (await first(tx, 'SELECT id FROM ai_library_launches WHERE workspace_id=$1 AND title_key=$2 AND novel_id IS NOT NULL', [w, key]))
      conflict('本项目已有同名作品，请返回继续创作或更改书名')
    const ids = picks.map((p) => p.id)
    await query('SELECT id FROM ai_library_notes WHERE user_id=$1 AND id=ANY($2::text[]) ORDER BY id FOR UPDATE', [user, ids])
    const { entries } = await inspectLibraryNotes(tx, access, id, w, false, true, ids)
    const versions = await all<{ note_id: string; revision: number; data: NotebookData }>(
      tx,
      `SELECT v.note_id,v.revision,v.data FROM ai_library_versions v JOIN jsonb_to_recordset($1::jsonb) AS p(id text,version int) ON p.id=v.note_id AND p.version=v.revision JOIN ai_library_notes n ON n.id=v.note_id WHERE n.user_id=$2 AND n.workspace_id=$3`,
      [JSON.stringify(picks.filter((p) => p.version !== undefined)), user, w],
    )
    const selected = picks.map((p) => {
      const e = entries.find((e) => e.id === p.id)
      if (!e || !eligible(e) || e.revision !== p.revision) conflict('资料已变化或不可迁移，请重新选择')
      if (p.version === undefined || p.version === e.revision) return e
      const v = versions.find((v) => v.note_id === p.id && v.revision === p.version)
      if (!v || e.data.kind !== '临时试写' || v.data.kind !== '临时试写' || v.data.source || !eligible({ ...e, data: v.data })) conflict('试写版本不可用')
      return { ...e, data: v.data, revision: v.revision }
    })
    const decision = evaluateContentRatingRules({ title, description, categories: [] }, await loadContentRatingRuleSet(query))
    const preview: LaunchPreview = { token, title, author, description, rating: decision.rating, visibility: 'admin', ...destinations(input, selected) }
    const digest = createHash('sha256')
      .update(JSON.stringify([preview, decision.ruleVersion, decision.evidence]))
      .digest('hex')
    if (!record) {
      await query('DELETE FROM ai_library_launches WHERE workspace_id=$1 AND novel_id IS NULL AND created_at<=$2', [w, now - lifetime])
      await query('INSERT INTO ai_library_launches(id,workspace_id,title,title_key,input,digest,created_at) VALUES($1,$2,$3,$4,$5::jsonb,$6,$7)', [
        token,
        w,
        title,
        key,
        JSON.stringify(input),
        digest,
        now,
      ])
      return preview
    }
    if (Date.now() - Number(record.created_at) >= lifetime) conflict('预览失效，请重新预览')
    if (record.digest !== digest) conflict('资料或分级已变化，请重新预览')
    const novelId = newId('novel')
    await query(
      `INSERT INTO novels(id,title,author,description,status,content_rating,visibility,chapter_count,created_at,updated_at)
 VALUES($1,$2,$3,$4,'ongoing',$5,'admin',0,$6,$6)`,
      [novelId, title, author, description, decision.rating, now],
    )
    await applyContentRatingChange(query, {
      novelId,
      rating: decision.rating,
      source: 'system',
      actorUserId: user,
      reason: '从创作项目创建作品时执行分级规则',
      evidence: decision.evidence,
      ruleVersion: decision.ruleVersion || CONTENT_RATING_RULE_VERSION,
      operationId: newId('rating-create'),
    })
    const scale = validateAgentPreferences(dialogSettings?.overrideScale ? dialogSettings.contentPreferences : body.fallbackPreferences)
    if (!scale.preferences) throw new AiError('invalid', scale.error || '请检查创作尺度', 422)
    await query('INSERT INTO ai_agent_book_settings(user_id,novel_id,brief,content_preferences) VALUES($1,$2,$3,$4)', [
      user,
      novelId,
      preview.brief,
      JSON.stringify(scale.preferences),
    ])
    for (const [position, note] of selected.entries()) {
      if (note.data.kind === '参考')
        await query('INSERT INTO ai_library_book_references(id,user_id,novel_id,workspace_id,note_id,revision,position) VALUES($1,$2,$3,$4,$5,$6,$7)', [
          newId('lref'),
          user,
          novelId,
          w,
          note.id,
          note.revision,
          position,
        ])
    }
    const session = await createAgentSession(tx, user, { novelId, brief: dialogSettings?.brief || undefined })
    // Memories are read oldest first. A shared timestamp leaves chunk order to random IDs.
    let memoryTime = now
    for (const item of preview.items) {
      if (item.destination === '作品记忆') {
        await query(
          `INSERT INTO ai_agent_memories(id,user_id,novel_id,session_id,title,content,status,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,'active',$7,$7)`,
          [newId('memory'), user, novelId, session.id, item.title, item.content, memoryTime++],
        )
      }
    }
    let artifactTime = now
    for (const note of selected.filter((e) => e.data.kind === '临时试写')) {
      const origin = { workspaceId: w, noteId: note.id, revision: note.revision }
      const task = await createSceneAssemblyTask(tx, { userId: user, novelId, params: JSON.stringify({ sessionId: session.id, origin }) })
      const draft = await saveGeneration(tx, {
        novelId,
        chapterId: '',
        kind: 'write_chapter',
        model: '',
        prompt: '',
        status: 'draft',
        createdBy: user,
        paramsJson: JSON.stringify({ taskId: task.id, draftTitle: note.data.title, agentSessionId: session.id, agentAfterChapterId: '', origin }),
        result: note.data.content,
      })
      if (!(await updateAiTask(tx, task.id, { status: 'completed', current: 1, total: 1, step: '试写已转为草稿', result: draft.id }, { publish: false })))
        conflict('草稿保存失败')
      await query('INSERT INTO ai_agent_artifacts(task_id,session_id,created_at) VALUES($1,$2,$3)', [task.id, session.id, artifactTime++])
      await appendAgentEvent(tx, session.id, 'activity', '试写《' + note.data.title + '》第 ' + note.revision + ' 版已转为未发布草稿。', task.id, {
        artifactTaskId: task.id,
      })
    }
    await query('UPDATE ai_library_launches SET novel_id=$1,session_id=$2 WHERE id=$3', [novelId, session.id, token])
    return { session }
  })
}
