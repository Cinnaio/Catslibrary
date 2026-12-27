import { useState } from 'react'
import type { AgentExecution, AiReasoningMode } from '@shared/ai-text-progress'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'

const labels = { inherit: '跟随模型', disabled: '关闭', low: '低', high: '高' }
const key = 'agent.conversation.reasoningMode'

export function useConversationMode() {
  const [mode, setMode] = useState<AiReasoningMode>(() => {
    try {
      const saved = localStorage.getItem(key)
      if (saved && Object.hasOwn(labels, saved)) return saved as AiReasoningMode
    } catch { /* Session-only preference. */ }
    return 'inherit'
  })
  return { mode, change(value: string) {
    if (!Object.hasOwn(labels, value)) return
    setMode(value as AiReasoningMode)
    try { localStorage.setItem(key, value) } catch { /* Session-only preference. */ }
  } }
}

export function ConversationModePicker({ mode, change }: ReturnType<typeof useConversationMode>) {
  return <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <Button type="button" size="sm" variant="ghost" aria-label={'思考强度，当前' + labels[mode]}>思考 · {labels[mode]}</Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="start" side="top">
      <DropdownMenuLabel>思考强度 · 仅 DeepSeek 兼容模型可调</DropdownMenuLabel>
      <DropdownMenuRadioGroup value={mode} onValueChange={change}>
        {Object.entries(labels).map(([value, label]) => <DropdownMenuRadioItem key={value} value={value}>{label}</DropdownMenuRadioItem>)}
      </DropdownMenuRadioGroup>
    </DropdownMenuContent>
  </DropdownMenu>
}

export function ExecutionDetails({ value }: { value?: AgentExecution | null }) {
  if (!value) return null
  return <details>
    <summary>本轮用时{value.durationMs < 1000 ? '不足 1 秒' : ' ' + Math.floor(value.durationMs / 1000) + ' 秒'}{value.steps.length ? ' · ' + value.steps.length + ' 次操作' : ''}</summary>
    <div>所选思考强度 · {labels[value.requested]}</div>
    <div>模型请求 {value.modes.length} 次 · {value.modes.map(mode => labels[mode]).join(' → ')}</div>
    {value.steps.map((step, index) => <div key={index}>{index + 1}. {step}</div>)}
  </details>
}
