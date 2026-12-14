export class SourceSessionError extends Error {}
export class SourceSuspendedError extends SourceSessionError {}

export class SourceCooldownError extends Error {
  constructor(readonly until: number, readonly reason = '') {
    super(reason ? `书源暂时受限（${reason}）` : '书源暂时受限')
  }

  response() {
    const retryAfter = Math.max(1, Math.ceil((this.until - Date.now()) / 1000))
    return { code: 'source_cooldown', retryAfter, error: `书源暂时受限，请在 ${retryAfter} 秒后重试` }
  }
}
