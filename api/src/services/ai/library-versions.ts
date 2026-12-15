import type { NotebookData, NotebookEntry } from '@shared/library-notebook'
import type { DbClient } from '../../db/pool'
import { all } from '../../db/query'
import { excerpt } from './library-materials'

function ordinal(text: string) {
  if (/^\d+$/.test(text)) return Number(text)
  const digits = '零一二三四五六七八九'
  const [tens, ones] = text.split('十')
  if (ones === undefined) return digits.indexOf(text)
  return (tens ? digits.indexOf(tens) : 1) * 10 + (ones ? digits.indexOf(ones) : 0)
}

// Old text is opt-in, bounded, and never reintroduced as current project material.
export async function compareVersions(db: DbClient, owner: string, workspace: string, entries: NotebookEntry[], question: string) {
  if (
    !/对比|比较|对照|回顾|回看|看一下|变化|差别|区别|改了|差异|哪一版|找回|回忆/.test(question) ||
    /别看|(?:不要|不用|不必|别|无需|不想).{0,10}(?:对比|比较|旧版|旧稿|历史|上(?:一|一个)?版|第.{1,6}版)|只看新版/.test(question)
  )
    return
  const requested = [...question.matchAll(/第\s*([0-9一二三四五六七八九十]{1,9})\s*版/gu)].map((m) => ordinal(m[1]!))
  const previous = /上(?:一|一个)?版/.test(question) || (!requested.length && /旧版|旧稿|原版|历史版本/.test(question))
  if (!requested.length && !previous) return
  const notes = entries.filter((e) => e.data.kind !== '参考' && e.data.state !== '已搁置')
  const exact = notes.filter((e) => question.includes('《' + e.data.title + '》'))
  const named = exact.length ? exact : notes.filter((e) => question.includes(e.data.title))
  const target = named.length === 1 ? named[0] : undefined
  if (!target) return { error: '请作者明确要核对的唯一项目资料标题，同名时请先区分标题。' }
  if (previous) requested.push(target.revision - 1)
  const revisions = [...new Set(requested)]
  if (revisions.length > 2 || revisions.some((n) => n < 1 || n > target.revision)) return { error: '请指定一至两个存在的版本，或在资料面板查看完整历史。' }
  const rows = await all<{ revision: number; data: NotebookData }>(
    db,
    'SELECT v.revision,v.data FROM ai_library_versions v JOIN ai_library_notes n ON n.id=v.note_id WHERE n.user_id=$1 AND n.workspace_id=$2 AND n.id=$3 AND n.revision=$4 AND v.revision=ANY($5::int[]) ORDER BY v.revision',
    [owner, workspace, target.id, target.revision, revisions],
  )
  if (rows.length !== revisions.length || rows.some((r) => r.data.state === '已搁置' || r.data.kind === '参考'))
    return { error: '指定版本已变化、搁置或不可用，请在项目中核对。' }
  const position =
    /开头|开篇/.test(question) && !/结尾|末尾/.test(question) ? 'start' : /结尾|末尾/.test(question) && !/开头|开篇/.test(question) ? 'end' : 'both'
  const samples = rows.map(({ revision, data }) => ({
    revision,
    title: data.title,
    state: data.state,
    content: excerpt(data.content, 1200, position),
    partial: data.content.length > 1200,
  }))
  return { id: target.id, current: target.revision, title: target.data.title, samples }
}
