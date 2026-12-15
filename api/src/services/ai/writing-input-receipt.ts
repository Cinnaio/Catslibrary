import { createHash } from 'node:crypto'
import type { AgentWritingInputReceipt } from '@shared/ai-agent'
import { limitMaterialText } from './prompt-material'
import type { AgentWritingContext } from './agent-writing'
import type { WritingPromptCompilation } from './writing-prompt'

const labels: Record<string, string> = {
  'novel-title': '作品名称', outline: '输入大纲', 'request-context': '写作上下文',
  'continuation-context': '前文正文片段', 'continuation-anchor-ending': '接写起点原文结尾', 'author-instruction': '本次写作要求',
  'writing-brief': '结构化写作要求', 'confirmed-chapter-plan': '已确认章节计划',
  'writing-studio': '写作工坊资料', 'novel-analysis': '分析报告', 'novel-style-analysis': '文风报告', 'chapter-style': '本次文风档案', 'original-voice': '原文叙述与口吻选句',
  'content-preferences': '内容偏好', 'agent-brief': '作品创作说明', 'agent-continuation-notes': '续写交接事项',
  'writing-reference-guidance': '参考资料使用说明',
}
export const writingInputHash = (text: string) => createHash('sha256').update(text).digest('hex')

export function writingInputReceipt(compiled: WritingPromptCompilation, model: string, context: AgentWritingContext,
  chapters: AgentWritingInputReceipt['chapters']): AgentWritingInputReceipt {
  const materials = [...compiled.plan.facts, ...compiled.plan.currentState, ...compiled.plan.style, ...compiled.plan.chapterTask]
  const titles = new Map([
    ...context.sources.map(item => [item.id, '原文章节 · ' + item.title] as const),
    ...(context.agreements || []).map(item => [`agreement-${item.id}-${item.revision}`, '作者约定 · ' + item.title] as const),
    ...(context.writingReferences || []).map(item => [`writing-reference-${item.id}-${item.revision}`, '写作参考 · ' + item.title] as const),
  ])
  return {
    version: 1, model, promptFingerprint: writingInputHash(JSON.stringify([compiled.system, compiled.user])),
    materials: materials.map(block => {
      const revision = block.source?.revision
        || (context.agreements || []).find(item => `agreement-${item.id}-${item.revision}` === block.id)?.revision.toString()
      return { id: block.id, label: titles.get(block.id) || labels[block.id] ||
        (block.id.startsWith('scene-sample-') ? '相似场景原文参考' : block.id.startsWith('continuity-point-') ? '续写要点' : block.id.startsWith('history-') ? '检索到的旧章片段' : block.id.startsWith('author-message-') ? '作者消息' :
          block.id.startsWith('batch-draft-') ? '本批前一份草稿' : '续写承接资料'),
      ...(revision ? { revision } : {}), ...(block.source?.chapterId ? { chapterId: block.source.chapterId } : {}),
      fingerprint: writingInputHash(block.text), preview: limitMaterialText(block.text, 320, block.id === 'continuation-anchor-ending' ? 'tail' : 'head') }
    }),
    chapters: materials.some(block => ['continuation-context', 'request-context'].includes(block.id)) ? chapters : [],
    cards: materials.some(block => block.id === 'writing-studio')
      ? (context.writingStudio?.cards || []).map(({ id, title, revision }) => ({ id, title, revision })) : [],
  }
}

export function readWritingInputReceipt(params: string): AgentWritingInputReceipt | undefined {
  try {
    const receipt = JSON.parse(params).writingInputReceipt as AgentWritingInputReceipt | undefined
    if (receipt?.version === 1) return receipt
  } catch { /* Drafts created before receipts may have unstructured parameters. */ }
}
