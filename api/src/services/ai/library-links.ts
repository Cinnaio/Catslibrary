import type { NotebookData, NotebookEntry } from '@shared/library-notebook'
import type { DbClient } from '../../db/pool'
import { all } from '../../db/query'
import { inspectLibraryNotes } from './library-notebook'

export function eligible(entry: NotebookEntry) {
  const { kind, state, expiresAt } = entry.data
  return !entry.warning && !expiresAt && entry.usage === '项目' && (state === '已确定' || (kind === '临时试写' && state === '待讨论'))
}

export function usage(data: NotebookData) {
  return [data.scope && '适用范围 ' + data.scope, data.avoid && '排除 ' + data.avoid].filter(Boolean).join('\n')
}

// A link pins the approved revision. Editing or disabling the original invalidates future snapshots.
export async function projectReferences(db: DbClient, userId: string, novelId: string, ids: string[]) {
  const links = await all<{ id: string; workspace_id: string; note_id: string; revision: number }>(
    db,
    `SELECT r.* FROM ai_library_book_references r JOIN users u ON u.id=r.user_id WHERE r.user_id=$1 AND r.novel_id=$2 AND r.id=ANY($3::text[]) AND u.role IN ('admin','super_admin')`,
    [userId, novelId, ids],
  )
  if (!links.length) return []
  const { entries } = await inspectLibraryNotes(
    db,
    { userId, restricted: true },
    '',
    links[0]!.workspace_id,
    false,
    true,
    links.map((link) => link.note_id),
  )
  return links.flatMap((link) => {
    const entry = entries.find((e) => e.id === link.note_id && e.revision === link.revision)
    if (!entry || entry.data.kind !== '参考' || !eligible(entry)) return []
    const { title, content } = entry.data
    return [
      {
        id: link.id,
        title,
        content,
        usage: usage(entry.data),
        revision: entry.revision,
        tags: ['项目参考'],
        created_at: entry.updatedAt,
        updated_at: entry.updatedAt,
      },
    ]
  })
}
