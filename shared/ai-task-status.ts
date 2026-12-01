const terminalStatuses = new Set(['completed', 'failed', 'cancelled', 'partial'])

export function isAiTaskTerminal(status: string): boolean {
  return terminalStatuses.has(status)
}
