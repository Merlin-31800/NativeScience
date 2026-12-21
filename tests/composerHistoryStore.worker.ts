import { ComposerHistoryStore } from '../src/main/session/composerHistoryStore'

const [filePath, sessionId, countText] = process.argv.slice(2)
const store = new ComposerHistoryStore(filePath)
if (sessionId === 'read') {
  const metadata = await store.metadata()
  const batch = metadata.entryCount > 0
    ? await store.lookupBatch({ logId: metadata.logId, endOffset: metadata.entryCount - 1, expectedCount: metadata.entryCount })
    : { logId: metadata.logId, entries: [], stale: false }
  console.log(JSON.stringify({ metadata, batch }))
  process.exit(0)
}
const count = Number(countText || 1)
await Promise.all(Array.from({ length: count }, (_, index) => store.append(sessionId, {
  text: `${sessionId}-${index}`,
  attachments: [],
})))
