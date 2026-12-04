import { useCallback, useEffect, useRef, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import type { SourceRelayCheck, SourceRelayFailure, SourceRelayStatus } from '@shared/source-relay-status'
import AdminStatusBadge from '@/components/admin/AdminStatusBadge'
import { Button } from '@/components/ui/button'
import { MotionDetails } from '@/components/ui/motion'
import { Spinner } from '@/components/ui/spinner'
import type { AdminStatusTone } from '@/lib/admin-status'
import { scrapeApi } from '@/lib/api'
import { formatDateTime } from '@/lib/format'
import styles from './workbench.module.css'

const states: Record<SourceRelayStatus['state'], { label: string; tone: AdminStatusTone }> = {
  not_configured: { label: '未配置', tone: 'muted' },
  invalid_configuration: { label: '中转配置有误', tone: 'danger' },
  pending: { label: '待确认', tone: 'muted' },
  healthy: { label: '正文探测正常', tone: 'success' },
  degraded: { label: '正文探测异常', tone: 'warning' },
  unavailable: { label: '中转异常', tone: 'danger' },
}

const failureLabels: Record<SourceRelayFailure, string> = {
  timeout: '中转请求超时',
  unreachable: '无法连接中转',
  relay_access_denied: '中转拒绝访问',
  relay_auth: '中转鉴权失败',
  relay_response: '中转响应异常',
  relay_credentials: '中转凭据不可用',
  rate_limited: '请求受限，等待冷却',
  sample_unavailable: '样本章节不可用',
  upstream_restricted: '番茄上游限制请求',
  upstream_auth: '番茄上游要求登录',
  sign_failed: '中转签名失败',
  chapter_failed: '正文读取失败',
}

function checkLabel(check: SourceRelayCheck) {
  if (check.state === 'ok') return '正常'
  if (check.state === 'stale') return '结果已过期'
  if (check.state === 'pending') return '尚未检查'
  return check.reason ? failureLabels[check.reason] : '检查失败'
}

function CheckDetail({ title, check }: { title: string; check: SourceRelayCheck }) {
  return (
    <div className={styles.relayCheck}>
      <dt>{title}</dt>
      <dd>{checkLabel(check)}</dd>
      {check.checkedAt !== undefined && <dd className={styles.hint}>
        最近检查 {formatDateTime(check.checkedAt)}{check.elapsedMs !== undefined && ` · ${check.elapsedMs} 毫秒`}
      </dd>}
      {check.lastSuccessAt !== undefined && check.state !== 'ok' && <dd className={styles.hint}>
        上次成功 {formatDateTime(check.lastSuccessAt)}
      </dd>}
    </div>
  )
}

export default function SourceRelayPanel({ sourceId, sourceName }: { sourceId: string; sourceName: string }) {
  const [status, setStatus] = useState<SourceRelayStatus>()
  const [checking, setChecking] = useState(false)
  const [error, setError] = useState(false)
  const [message, setMessage] = useState('')
  const inFlight = useRef<{ manual: boolean } | null>(null)

  const load = useCallback(async (manual = false) => {
    if (inFlight.current && (!manual || inFlight.current.manual)) return
    const current = { manual }
    inFlight.current = current
    if (manual) {
      setChecking(true)
      setMessage('')
    }
    try {
      const result = manual ? await scrapeApi.checkSourceRelay(sourceId) : null
      const next = result?.status ?? await scrapeApi.sourceRelayStatus(sourceId)
      if (inFlight.current !== current) return
      setStatus(next)
      setError(false)
      if (result) {
        setMessage(result.checked.includes('chapter') ? '检查完成。'
          : next.relay.state !== 'ok' ? '中转可用后继续探测正文。'
            : '正文探测间隔未到，显示上次结果。')
      }
    } catch {
      if (inFlight.current === current) {
        setError(true)
        setMessage('')
      }
    } finally {
      if (inFlight.current === current) {
        inFlight.current = null
        setChecking(false)
      }
    }
  }, [sourceId])

  useEffect(() => {
    const refresh = () => { if (!document.hidden) void load() }
    refresh()
    const timer = window.setInterval(refresh, 30_000)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      inFlight.current = null
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [load])

  const badge = error ? { label: '状态读取失败', tone: 'warning' as const }
    : status ? states[status.state] : { label: '正在读取', tone: 'muted' as const }
  const failure = status?.state === 'degraded' ? status.chapter.reason
    : status?.state === 'unavailable' ? status.relay.reason : undefined
  const canCheck = status && status.state !== 'not_configured' && status.state !== 'invalid_configuration'

  return (
    <MotionDetails className={styles.connection}>
      <summary className={styles.relaySummary}>
        <span className={styles.connectionTitle}>{sourceName}中转</span>
        <AdminStatusBadge tone={badge.tone}>{badge.label}</AdminStatusBadge>
        {!error && failure && <span className={styles.hint}>{failureLabels[failure]}</span>}
        <ChevronDown size={16} aria-hidden="true" />
      </summary>
      <div className={styles.relayBody}>
        {status && <dl className={styles.relayChecks}>
          <CheckDetail title="中转服务" check={status.relay} />
          <CheckDetail title="样本正文" check={status.chapter} />
        </dl>}
        <div className={styles.connectionActions}>
          {canCheck && <Button variant="outline" disabled={checking} onClick={() => void load(true)}>
            {checking && <Spinner size="sm" aria-hidden="true" />}
            {checking ? '正在检查…' : '立即检查'}
          </Button>}
          {error && <Button variant="ghost" disabled={checking} onClick={() => void load()}>重新读取</Button>}
          {(message || error) && <p role="status" className={styles.hint}>
            {error ? status ? '读取失败，仍显示上次读到的结果。' : '读取中转状态失败，请重试。' : message}
          </p>}
        </div>
      </div>
    </MotionDetails>
  )
}
