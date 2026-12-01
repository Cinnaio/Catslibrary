import { describe, expect, it } from 'vitest'
import { isAiTaskTerminal } from '@shared/ai-task-status'
import fixtures from '@shared/api-client-cases.json'
import { confirmsProgressWrite, decodeTaskResponse, decodeUsageResponse, type ProgressWriteState } from './client-response-contract'

describe('API responses shared with iOS', () => {
  it.each(fixtures.tasks)('$name', ({ response, expected }) => {
    const { task } = decodeTaskResponse(response)
    expect({ status: task.status, terminal: isAiTaskTerminal(task.status), result: task.result || null }).toEqual(expected)
  })

  it.each(fixtures.progress)('$name', ({ response, request, accepted }) => {
    expect(confirmsProgressWrite(response as ProgressWriteState, request)).toBe(accepted)
  })

  it.each(fixtures.usage)('$name', ({ response, expected }) => {
    const { today, last30d } = decodeUsageResponse(response)
    expect({ todayCost: today.costMillicents, last30dCost: last30d.costMillicents }).toEqual(expected)
  })
})
