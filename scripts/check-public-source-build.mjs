import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { parseLegacySourceHosts } from '../api/src/services/scraper/legacy-source-hosts.ts'
import { buildInfo } from '../api/dist/build-info.js'

if (buildInfo.sourceAdapterRevision) throw new Error('公开发布包带有私有书源版本标记')

const privateHosts = parseLegacySourceHosts(process.env.CATSLIBRARY_LEGACY_SOURCE_HOSTS)
  .map(([, host]) => host.split('.').join(String.raw`\\*\.`))
const privateHostPattern = privateHosts.length
  ? new RegExp(`(?:^|[^a-z0-9-])(?:${privateHosts.join('|')})(?=$|[^a-z0-9.-]|\\.(?![a-z0-9.-]))`, 'i')
  : undefined

for (const dir of ['api/dist', 'web/dist']) {
  const files = await readdir(dir, { recursive: true, withFileTypes: true })
  for (const entry of files) {
    if (!entry.isFile() || !/\.(?:[cm]?js|map|html?|css|json|sql|svg|xml|txt)$/i.test(entry.name)) continue
    const path = join(entry.parentPath, entry.name)
    const source = await readFile(path, 'utf8')
    if (/(?:^|[\\/])private-sources[\\/]/im.test(source) || privateHostPattern?.test(source)) {
      throw new Error(`公开发布包包含私有书源路径或端点 (${path})`)
    }
  }
}
