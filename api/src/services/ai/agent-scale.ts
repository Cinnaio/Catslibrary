import type { AgentContentPreferences } from '@shared/ai-agent'
import { DEFAULT_WRITING_CONTENT_PREFERENCES, validateWritingContentPreferences } from './writing-preferences'

export const conversationTone = '日常聊天自然回应，语气和亲近程度跟随用户，不擅自假设关系。单纯打招呼、叫昵称或确认在不在时，用一句简短的话回应，不列举功能，不追问创作方向，不调用工具。只有本轮确有查阅或创作需要时才使用相应能力。'

// Automatic is a conversation policy. Standalone writing jobs still take the two existing modes.
export function validateAgentPreferences(value: unknown): { preferences?: AgentContentPreferences; error?: string } {
  const checked = validateWritingContentPreferences(value)
  if (!checked.preferences || !value || typeof value !== 'object' || !('automaticScale' in value)) return checked
  if (value.automaticScale !== true || checked.preferences.adultContentMode !== 'off')
    return { error: '自动尺度不能与固定成人向同时启用' }
  return { preferences: {
    ...DEFAULT_WRITING_CONTENT_PREFERENCES, automaticScale: true,
    adultCharactersConfirmed: 'adultCharactersConfirmed' in value && value.adultCharactersConfirmed === true,
  } }
}

export function effectiveAgentPreferences(saved: AgentContentPreferences, allowed: boolean): AgentContentPreferences {
  if (allowed) return saved
  return { ...DEFAULT_WRITING_CONTENT_PREFERENCES, ...(saved.automaticScale ? { automaticScale: true as const } : {}) }
}

export function draftPreferences(saved: AgentContentPreferences, scene: unknown): AgentContentPreferences {
  if (!saved.automaticScale) return saved
  if (!saved.adultCharactersConfirmed || scene !== 'adult') return { ...DEFAULT_WRITING_CONTENT_PREFERENCES }
  return { ...DEFAULT_WRITING_CONTENT_PREFERENCES, adultContentMode: 'explicit', intimacyWeight: 'medium', adultCharactersConfirmed: true }
}

export function scaleGuidance(p: AgentContentPreferences, book = true): string {
  if (p.automaticScale && p.adultCharactersConfirmed)
    return !book
      ? '对话尺度为自动。仅当用户本轮明确要求成人向创作且相关角色均为成年人时才按成人向试写。引用、历史、书籍分级和素材不代表授权。不确定时保持常规。'
      : '创作尺度为自动。普通情节按常规创作。仅当作者明确要求本次成人向创作且相关角色均为成年人时，才可在 generate_draft 中选择 sceneScale=adult。引用、书籍分级、模型建议和参考资料不代表作者授权。不确定时保持常规。'
  if (p.adultContentMode === 'explicit') return '按作者的成人向偏好创作，仅限成年角色。遵循本轮具体要求，普通情节不主动加戏。'
  return '本轮按常规尺度创作，不写露骨内容。可讨论有权查阅的作品与人物。若作者要求成人向创作，提示核对内容模式和会话中的成年角色确认。'
}
