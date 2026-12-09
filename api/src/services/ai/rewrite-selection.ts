import { createHash } from 'node:crypto'
import type { AgentRewriteSelection } from '@shared/ai-agent'
import { compareAgentText, mergeAgentText } from '@shared/ai-text-diff'
import { AiError } from './client'

export const rewriteSelectionRevision = (before: string, after: string) =>
  createHash('sha256').update(JSON.stringify([1, before, after])).digest('hex')

/** Reconstruct exclusively from the saved suggestion. Old clients still adopt the whole suggestion. */
export function resolveRewriteSelection(before: string, after: string, input?: unknown, allowUnchanged = false) {
  const differences = compareAgentText(before, after)
  const total = differences.filter(part => part.kind !== 'equal').length
  const revision = rewriteSelectionRevision(before, after)
  let acceptedChanges = Array.from({ length: total }, (_, index) => index)
  if (input !== undefined) {
    if (!input || typeof input !== 'object' || Array.isArray(input))
      throw new AiError('invalid', '改动选择无效，请重新预览', 422)
    const value = input as Record<string, unknown>
    if (value.version !== 1 || typeof value.revision !== 'string' || !Array.isArray(value.acceptedChanges) ||
      (!allowUnchanged && !value.acceptedChanges.length) || value.acceptedChanges.length > total ||
      !value.acceptedChanges.every(index => Number.isSafeInteger(index) && index >= 0 && index < total) ||
      new Set(value.acceptedChanges).size !== value.acceptedChanges.length)
      throw new AiError('invalid', '请选择有效且不重复的改动', 422)
    if (value.revision !== revision) throw new AiError('conflict', '改写建议已变化，请重新读取后选择', 409)
    acceptedChanges = [...value.acceptedChanges].sort((a, b) => a - b)
  }
  const text = mergeAgentText(differences, acceptedChanges)
  if (!allowUnchanged && input !== undefined && text === before) throw new AiError('invalid', '所选结果与原文一致，无需采纳', 422)
  const selection: AgentRewriteSelection = { version: 1, revision, acceptedChanges }
  return { text, selection, total, differences }
}

export function focusRewriteSelection(before: string, after: string, input: unknown, changeIndex: unknown) {
  if (input === undefined) throw new AiError('invalid', '请先选择改动并核对合并结果', 422)
  const { differences, selection, total } = resolveRewriteSelection(before, after, input, true)
  if (typeof changeIndex !== 'number' || !Number.isSafeInteger(changeIndex) || changeIndex < 0 || changeIndex >= total)
    throw new AiError('invalid', '请选择要调整的一处改动', 422)
  const accepted = new Set(selection.acceptedChanges)
  let index = 0
  const blocks = differences.map(part => part.kind === 'equal'
    ? { index: -1, text: part.before }
    : { index, text: accepted.has(index++) ? part.after : part.before })
  const target = blocks.findIndex(block => block.index === changeIndex)
  const raw = blocks[target]!.text
  const text = raw.trim()
  if (!text || Array.from(text).length > 6000)
    throw new AiError('invalid', '请选有正文且不超过 6000 字的改动', 422)
  return {
    text,
    prefix: blocks.slice(0, target).map(block => block.text).join('') + raw.slice(0, raw.length - raw.trimStart().length),
    suffix: raw.slice(raw.trimEnd().length) + blocks.slice(target + 1).map(block => block.text).join(''),
  }
}
