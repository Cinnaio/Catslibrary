import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { installedAdapters } from '../private-sources/index.ts'

// Private regressions simulate uninstalling the adapters. Keep their legacy host
// fixtures available to that test process, even while its live registry is empty.
const fixtureHosts = Object.fromEntries(installedAdapters.flatMap(({ id, hosts, legacyActions }) =>
  legacyActions && hosts[0] ? [[id, hosts[0]]] : [],
))
const require = createRequire(import.meta.url)
const vitest = join(dirname(require.resolve('vitest/package.json')), 'vitest.mjs')
const result = spawnSync(process.execPath, [vitest, 'run', '--config', 'private-sources/vitest.config.ts', ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: { ...process.env, CATSLIBRARY_LEGACY_SOURCE_HOSTS: process.env.CATSLIBRARY_LEGACY_SOURCE_HOSTS || JSON.stringify(fixtureHosts) },
})
if (result.error) throw result.error
process.exitCode = result.status ?? 1
