import { beforeEach, expect, it, vi } from 'vitest'
import type { Db } from '../../db/pool'
import { durableJson, type Manifest } from './archive'
import { restoreBusiness } from './restore'
import { finalizeRestore } from './worker'

vi.mock('./archive', () => ({ durableJson: vi.fn() }))
vi.mock('./restore', () => ({ restoreBusiness: vi.fn() }))
const protection = { id: 'before' } as Manifest
beforeEach(() => { vi.resetAllMocks() })

function fixture(options: { unhealthy?: boolean; eventError?: boolean; switchError?: boolean; marker?: string } = {}) {
  const steps: string[] = []
  vi.mocked(durableJson).mockImplementation(async (_, record) => { steps.push((record as { stage: string }).stage) })
  const db = {
    async query(sql: string, params?: unknown[]) {
      if (sql.includes('public.users')) return { rows: [{ count: options.unhealthy ? 0 : 1 }] }
      if (sql.startsWith('SELECT value')) return { rows: [{ value: JSON.stringify(options.marker || '') }] }
      if (sql.startsWith('INSERT INTO backup_control.settings')) {
        steps.push(String(params?.[0]) + '=' + String(params?.[1]))
        if (options.switchError) throw Error('connection lost')
      }
      if (sql.includes('backup_control.events') && options.eventError) throw Error('event unavailable')
      return { rows: [] }
    },
  } as unknown as Db
  return { steps, finish: () => finalizeRestore(db, 'job', 'target', protection) }
}

it('完成提示写入失败不触发补偿', async () => {
  const { steps, finish } = fixture({ eventError: true })
  await finish()
  expect(steps).toEqual(['completed', 'maintenance=false'])
  expect(restoreBusiness).not.toHaveBeenCalled()
})

it.each([false, true])('恢复日志文件写入失败不解除维护模式，业务检查失败 %s', async unhealthy => {
  const { steps, finish } = fixture({ unhealthy })
  vi.mocked(durableJson).mockRejectedValueOnce(Error('disk full'))
  await expect(finish()).rejects.toMatchObject({ code: 'RESTORE_MANUAL_REQUIRED' })
  expect(steps).toEqual([])
  expect(restoreBusiness).toHaveBeenCalledTimes(unhealthy ? 1 : 0)
})

it('解除维护状态未知时不再次写入业务库', async () => {
  const { finish } = fixture({ switchError: true })
  await expect(finish()).rejects.toThrow('无法确认维护模式')
  expect(restoreBusiness).not.toHaveBeenCalled()
})

it.each([false, true])('补偿连接中断时仅凭事务标记确认是否提交 %s', async committed => {
  const { steps, finish } = fixture({ unhealthy: true, eventError: true, marker: committed ? 'job:compensation' : 'job' })
  vi.mocked(restoreBusiness).mockRejectedValueOnce(Error('disconnected'))
  await expect(finish()).rejects.toMatchObject({ code: committed ? 'HEALTH_FAILED' : 'RESTORE_MANUAL_REQUIRED' })
  expect(restoreBusiness).toHaveBeenCalledTimes(1)
  expect(steps).toEqual(committed ? ['compensated', 'maintenance=false'] : [])
})
