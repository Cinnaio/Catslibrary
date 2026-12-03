const hostName = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const invalidConfig = 'CATSLIBRARY_LEGACY_SOURCE_HOSTS 必须是适配器 ID 到完整域名的 JSON 对象'

export function parseLegacySourceHosts(raw: string | undefined): ReadonlyArray<readonly [string, string]> {
  if (!raw?.trim()) return []

  let config: unknown
  try {
    config = JSON.parse(raw)
  } catch {
    throw new Error(invalidConfig)
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error(invalidConfig)

  return Object.entries(config).map(([id, value]: [string, unknown]) => {
    const host = typeof value === 'string' ? value.trim().toLowerCase().replace(/\.$/, '') : ''
    if (!/^[a-z0-9][a-z0-9_-]*$/i.test(id) || host.length > 253 || !hostName.test(host)) throw new Error(invalidConfig)
    return [id, host] as const
  })
}
