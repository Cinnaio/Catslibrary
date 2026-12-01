import { getDb } from '../src/db/pool'
import { mediaInventory, moveCandidateMedia, removeUnreferencedMedia } from '../src/services/media-storage'

const action = process.argv[2] || 'inventory'
const db = getDb()
try {
  const limit = Number(process.argv[3] ?? 25)
  if (action === 'inventory') console.log(JSON.stringify(await mediaInventory(db), null, 2))
  else if (action === 'deduplicate' || action === 'materialize') console.log(JSON.stringify(await moveCandidateMedia(db, action, limit)))
  else if (action === 'collect') console.log(JSON.stringify({ removed: await removeUnreferencedMedia(db) }))
  else throw new Error('用法：media-storage [inventory|deduplicate [批次]|materialize [批次]|collect]')
} finally {
  await db.end()
}
