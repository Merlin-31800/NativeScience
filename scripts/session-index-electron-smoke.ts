import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFile, writeFile, readdir, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { SessionStore } from '../src/main/session/sessionStore'
import { SQLiteIndexService } from '../src/main/session/SQLiteIndexService'

/** Bundle to node_modules/.cache, then run in an Electron UtilityProcess with the companion launcher. */
async function verify(): Promise<void> {
  const root = process.env.NEXUS_INDEX_SMOKE_ROOT
  if (!root) throw new Error('NEXUS_INDEX_SMOKE_ROOT must name a fresh fixture directory')
  const store = new SessionStore(join(root, 'sessions'))
  const session = await store.createSession('SQLite fixture', 'D:/sqlite-fixture')
  const accepted = { runId: 'r1', userMessageId: 'u1', assistantMessageId: 'a1', timestamp: 1000 }
  await store.beginTurn(session.id, '中文 SQLite fixture', accepted)
  await store.commitTurn(session.id, 'r1', { id: 'a1', role: 'assistant', content: '索引保留 fork duplicates', timestamp: 1001 },
    [{ role: 'user', content: '中文 SQLite fixture' }, { role: 'assistant', content: 'answer' }], 'completed')
  const fork = await store.forkSession(session.id, 'a1')
  assert.ok(fork)
  const index = new SQLiteIndexService(join(root, 'index.sqlite'))
  await index.init()
  try {
    await index.refresh(store)
    assert.equal((await index.listSessions('D:/sqlite-fixture')).length, 2,
      JSON.stringify({ projected: await index.listSessions(), source: await store.listSessions(), snapshot: await store.getSessionSnapshot(session.id) }))
    assert.equal((await index.search('中文')).length, 2)
    assert.equal((await index.search('duplicates')).length, 2)
    assert.equal((await index.search('not present')).length, 0)
    assert.equal((await index.search('duplicates', 'D:/other')).length, 0)
    for (const result of await index.search('duplicates')) {
      assert.equal(result.messageId, 'a1')
      assert.ok(result.offset >= 0)
      const source = await readFile((await store.findSessionFilePath(result.sessionId))!)
      const line = source.subarray(result.offset).toString('utf-8').split('\n')[0]
      assert.equal(JSON.parse(line).uuid, result.messageId)
    }
    const sourcePath = (await store.findSessionFilePath(session.id))!
    const source = await readFile(sourcePath)
    await index.rebuild(store)
    assert.deepEqual(await readFile(sourcePath), source)
    assert.equal((await index.search('duplicates')).length, 2)
    await store.renameSession(fork.id, 'Renamed fixture')
    await index.refresh(store)
    assert.equal((await index.listSessions()).find((row) => row.id === fork.id)?.title, 'Renamed fixture')
    await store.deleteSession(session.id)
    await index.refresh(store)
    assert.equal((await index.search('duplicates')).length, 1)
    assert.equal((await index.listSessions()).length, 1)
  } finally {
    await index.close()
  }
  const databasePath = join(root, 'index.sqlite')
  const SQLite = createRequire(import.meta.url)('better-sqlite3')
  const rawDatabase = new SQLite(databasePath)
  const sourceStats = await stat((await store.findSessionFilePath(fork!.id))!)
  const watermark = rawDatabase.prepare('SELECT source_size,source_mtime FROM sessions WHERE id=?').get(fork!.id)
  assert.equal(watermark.source_size, sourceStats.size)
  assert.equal(watermark.source_mtime, sourceStats.mtimeMs)
  rawDatabase.close()
  const reopened = new SQLiteIndexService(databasePath)
  try {
    await reopened.init()
    assert.equal((await reopened.search('duplicates')).length, 1)
  } finally { await reopened.close() }
  const corruptBytes = Buffer.from('damaged disposable SQLite index\n')
  await writeFile(databasePath, corruptBytes)
  const recovered = new SQLiteIndexService(databasePath)
  try {
    await recovered.init()
    await recovered.refresh(store)
    assert.equal((await recovered.search('duplicates')).length, 1)
    const quarantined = (await readdir(root)).find((name) => name.startsWith('index.sqlite.corrupt-'))
    assert.ok(quarantined)
    assert.deepEqual(await readFile(join(root, quarantined)), corruptBytes)
  } finally { await recovered.close() }
  const legacyPath = join(root, 'legacy-index.sqlite')
  const legacy = new SQLite(legacyPath)
  legacy.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY,workspace TEXT NOT NULL,updated_at REAL NOT NULL,summary_json TEXT NOT NULL,source_path TEXT NOT NULL)')
  legacy.close()
  const migrated = new SQLiteIndexService(legacyPath)
  try {
    await migrated.init()
    await migrated.refresh(store)
    assert.equal((await migrated.search('duplicates')).length, 1)
  } finally { await migrated.close() }
}

const port = (process as NodeJS.Process & { parentPort?: { postMessage(value: unknown): void } }).parentPort
export const verification = verify()
verification.then(() => {
  const result = { ok: true, node: process.versions.node, electron: process.versions.electron,
    abi: process.versions.modules, assertions: 'native FTS+CJK, fork composite keys, byte offsets, refresh/delete, rebuild preservation, persistent watermarks, reopen, corrupt quarantine/rebuild, legacy schema migration' }
  if (port) port.postMessage(result)
  else console.log(JSON.stringify(result))
}, (error) => {
  if (port) port.postMessage({ ok: false, error: error.stack ?? String(error) })
  else { console.error(error); process.exitCode = 1 }
})
