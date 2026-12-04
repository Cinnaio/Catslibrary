export type SourceRelayFailure =
  | 'timeout'
  | 'unreachable'
  | 'relay_access_denied'
  | 'relay_auth'
  | 'relay_response'
  | 'relay_credentials'
  | 'rate_limited'
  | 'sample_unavailable'
  | 'upstream_restricted'
  | 'upstream_auth'
  | 'sign_failed'
  | 'chapter_failed'

export interface SourceRelayCheck {
  state: 'pending' | 'ok' | 'failed' | 'stale'
  checkedAt?: number
  lastSuccessAt?: number
  elapsedMs?: number
  reason?: SourceRelayFailure
}

export interface SourceRelayStatus {
  state: 'not_configured' | 'invalid_configuration' | 'pending' | 'healthy' | 'degraded' | 'unavailable'
  relay: SourceRelayCheck
  chapter: SourceRelayCheck
}

export interface SourceRelayCheckResponse {
  status: SourceRelayStatus
  checked: Array<'relay' | 'chapter'>
}
