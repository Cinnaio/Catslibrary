import { useState } from 'react'

export function useAgentTextComparisonControls(changesOnly = false) {
  const [side, setSide] = useState('after')
  const [onlyChanges, setOnlyChanges] = useState(changesOnly)
  return { side, setSide, onlyChanges, setOnlyChanges }
}

export type AgentTextComparisonControls = ReturnType<typeof useAgentTextComparisonControls>
