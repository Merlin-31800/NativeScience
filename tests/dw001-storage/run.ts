// Run with the local Electron Node runtime after bundling (see .tmp/dw001-storage-7527048a/REPORT.md).
import { spawnSync } from 'node:child_process'
import { strict as assert } from 'node:assert'
import { join, resolve } from 'node:path'
import * as fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { DocxStorage, createDocxExclusive } from '../../src/main/docx/storage'
import { encryptDocx, decryptDocx, isEncryptedDocx } from '../../src/main/docx/docx-encryption'
import { disk, replaceVerified, digest } from '../../src/main/docx/atomic-write'
import { saveUntilPersisted } from '../../src/renderer/src/components/word/save-until-persisted'

export async function run() {
  const uid = process.argv[2] ?? randomUUID()
  assert(/^[0-9a-f-]{36}$/.test(uid))
  const root = resolve('.tmp/dw001-storage-7527048a-wr4', uid)
  fs.mkdirSync(root, { recursive: true })
  const gold = (name: string) => fs.readFileSync(join('tests/dw001-qa/shared', name + '.docx'))
  const A = gold('base'),
    B = gold('external')
  assert.equal(A.length, B.length)
  const buf = (b: Buffer) => Uint8Array.from(b).buffer
  const path = join(root, 'case.docx'),
    other = join(root, 'other.docx'),
    rec = join(root, 'rec')
  let target: string | null = null,
    workspaceId = 'w',
    saved = 0
  const storage = new DocxStorage({
    pick: async () => target,
    owns: (wc) => wc === 1 || wc === 2,
    library: root,
    recovery: rec,
    scope: () => ({ root, workspaceId }),
    saved: () => saved++,
  })
  const open = async (path?: string, wc = 1, password?: string, sessionId = 's') => {
    const req = {
      workspaceId,
      sessionId,
      requestId: randomUUID(),
      mode: path ? ('path' as const) : ('new' as const),
      path,
    }
    let doc = await storage.open(wc, req)
    if (!doc.ok && doc.challengeId && password)
      doc = await storage.open(wc, { ...req, password, challengeId: doc.challengeId })
    if (!doc.ok) throw Error(doc.code)
    const q = { grantId: doc.grantId, requestId: randomUUID(), ref: doc.ref }
    assert.deepEqual(await storage.activate(wc, { ...q, action: 'activate' }), { ok: true })
    return {
      ...q,
      defaultName: 'sample.docx',
      mode: 'save' as const,
      expectedRevision: 0,
      expectedSideRevision: 0,
      expectedDiskHash: q.ref.diskHash,
      data: buf(B),
    }
  }
  if (process.argv[2]) {
    const reopened = await open(path)
    const q = { ref: reopened.ref, grantId: reopened.grantId, requestId: randomUUID() }
    const check = await storage.recovery(1, { ...q, action: 'check' })
    assert(check.available && check.conflict && check.updatedAt)
    assert.deepEqual(Buffer.from((await storage.recovery(1, { ...q, action: 'restore' })).data!), A)
    assert.equal((await storage.save(1, { ...reopened, data: buf(A) })).status, 'conflict')
    assert.deepEqual(fs.readFileSync(path), B)
    assert((await storage.recovery(1, { ...q, action: 'discard' })).ok)
    assert.equal((await storage.recovery(1, { ...q, action: 'check' })).updatedAt, 1000)
    assert((await storage.recovery(1, { ...q, action: 'discard' })).ok)
    assert.equal((await storage.recovery(1, { ...q, action: 'check' })).available, false)
    return
  }
  const begin = (file: string, mode: string) =>
    storage.tool('storage.begin', file, {
      mode,
      workspaceRoot: root,
      requestId: file,
      sessionId: 's',
    }) as Promise<{ token: string; data: Uint8Array }>
  const commit = (file: string, token: string, sessionId = 's') =>
    storage.tool('storage.commit', file, { token, data: B, sessionId, requestId: file })
  await createDocxExclusive(path, A, root)
  await assert.rejects(createDocxExclusive(path, B, root), /TARGET_EXISTS/)
  assert.deepEqual(fs.readFileSync(path), A)
  console.log('exclusive OK')
  const read = await begin(path, 'read')
  assert.deepEqual(Buffer.from(read.data), A)
  await assert.rejects(commit(path, read.token), /GRANT_DENIED/)
  const tk = await begin(path, 'write')
  await assert.rejects(commit(path, tk.token, 'other'), /GRANT_DENIED/)
  await assert.rejects(
    storage.tool('storage.commit', path, {
      sessionId: 's',
      requestId: 'forged',
      data: B,
      token: tk.token,
    }),
    /GRANT_DENIED/,
  )
  const first = await open(path)
  await assert.rejects(commit(path, tk.token), /LIVE_DOCUMENT/)
  await assert.rejects(begin(path, 'write'), /LIVE_DOCUMENT/)
  await assert.rejects(open(path, 2), /LIVE_DOCUMENT/)

  fs.utimesSync(path, 1735689600, 1735689600)
  const frozen = fs.statSync(path, { bigint: true }).mtimeNs
  fs.writeFileSync(path, B)
  fs.utimesSync(path, 1735689600, 1735689600)
  assert.equal(fs.statSync(path, { bigint: true }).mtimeNs, frozen)
  const clash = await storage.save(1, { ...first, data: buf(A) })
  assert.equal(clash.status, 'conflict')
  assert.deepEqual(fs.readFileSync(path), B)
  fs.unlinkSync(path)
  assert.equal((await storage.save(1, { ...first, requestId: randomUUID() })).status, 'conflict')
  assert(!fs.existsSync(path))
  target = other
  assert.equal(
    (await storage.save(1, { ...first, mode: 'saveAs', requestId: randomUUID() })).status,
    'saved',
  )
  assert.deepEqual(fs.readFileSync(other), B)
  console.log('equal-length external change, deletion, save-as OK')
  const reopen = await open(other)
  const save = { ...reopen, data: buf(A) }
  const replies = await Promise.all([
    storage.save(1, save),
    storage.save(1, save),
    storage.save(1, { ...save, requestId: randomUUID() }),
  ])
  assert.equal(replies[0].status, 'saved')
  assert.deepEqual(replies[0], replies[1])
  assert.equal(replies[2].ok, false)
  const receipt = { grantId: save.grantId, requestId: save.requestId, ref: save.ref }
  assert.equal((await storage.status(1, receipt)).status, 'saved')
  assert.equal(
    (
      await storage.status(1, {
        ...receipt,
        ref: { ...receipt.ref, generation: receipt.ref.generation + 1 },
      })
    ).status,
    'unknown',
  )
  assert.equal(saved, 2)
  assert.equal((await storage.save(1, reopen)).ok, false)
  assert.deepEqual(fs.readFileSync(other), A)
  const snap = await disk(other)
  assert(snap)
  await assert.rejects(
    replaceVerified(other, B, snap, snap.parent, () => {
      throw Error('injected')
    }),
    /injected/,
  )
  assert.deepEqual(fs.readFileSync(other), A)
  // The first callback occurs after temp sync and the final Node-side stat.
  // Change the target before TxF acquires it. No stale overwrite is allowed.
  let count = 0
  await assert.rejects(
    replaceVerified(other, A, snap, snap.parent, () => {
      if (count++ === 0) fs.writeFileSync(other, B)
    }),
    /EXTERNAL_MODIFIED/,
  )
  assert.deepEqual(fs.readFileSync(other), B)
  fs.writeFileSync(other, A)
  count = 0
  await assert.rejects(
    replaceVerified(other, B, snap, snap.parent, () => {
      if (++count === 2) throw Error('revoked inside transaction')
    }),
    /revoked inside transaction/,
  )
  assert.equal(count, 2)
  assert.deepEqual(fs.readFileSync(other), A)
  const real = join(root, 'real'),
    alias = join(root, 'alias')
  fs.mkdirSync(real)
  fs.symlinkSync(real, alias, 'junction')
  await assert.rejects(createDocxExclusive(join(alias, 'b.docx'), A, root), /GRANT_DENIED/)
  assert.equal(fs.readdirSync(real).length, 0)
  console.log('last-check race, transaction revocation and junction OK')
  const hard = join(root, 'hard.docx')
  fs.linkSync(other, hard)
  await assert.rejects(open(hard), /GRANT_DENIED/)
  fs.unlinkSync(hard)
  fs.chmodSync(other, 0o400)
  const ro = await open(other)
  assert.equal((await storage.save(1, ro)).ok, false)
  fs.chmodSync(other, 0o600)
  assert.deepEqual(fs.readFileSync(other), A)
  console.log('queue, replay, fault, hardlink, read-only OK')
  target = null
  const draft = await open()
  const second = await open(undefined, 2, undefined, 's2')
  assert.notEqual(draft.ref.docId, second.ref.docId)
  assert.equal((await storage.save(1, draft)).status, 'canceled')
  assert.equal((await storage.save(2, draft)).ok, false)
  const rq = { requestId: randomUUID(), ref: draft.ref, grantId: draft.grantId }
  assert.deepEqual(await storage.recovery(1, { ...rq, action: 'write', data: buf(A) }), {
    ok: true,
  })
  assert.equal(
    (
      await storage.recovery(2, {
        grantId: second.grantId,
        ref: second.ref,
        requestId: randomUUID(),
        action: 'check',
      })
    ).available,
    false,
  )
  assert.deepEqual(Buffer.from((await storage.recovery(1, { ...rq, action: 'restore' })).data!), A)
  target = path
  const r = await storage.save(1, { ...draft, requestId: randomUUID() })
  assert.equal(r.status, 'saved')
  assert.equal(fs.readdirSync(rec).length, 0)
  console.log('draft isolation, recovery and cancel OK')
  fs.writeFileSync(path, A)
  const reopened = await open(path)
  const restartRef = { ref: reopened.ref, grantId: reopened.grantId, requestId: randomUUID() }
  fs.writeFileSync(path, A)
  assert((await storage.recovery(1, { ...restartRef, action: 'write', data: buf(A) })).ok)
  fs.writeFileSync(path, B)
  const latest = join(rec, fs.readdirSync(rec)[0])
  const previous = latest.slice(0, -44) + '0'.repeat(36) + '.recover'
  const bytes = fs.readFileSync(latest)
  const head = JSON.parse(bytes.subarray(0, bytes.indexOf(10)).toString())
  fs.writeFileSync(
    previous,
    Buffer.concat([
      Buffer.from(JSON.stringify({ ...head, hash: digest(B), updatedAt: 1000 }) + '\n'),
      B,
    ]),
  )
  fs.utimesSync(previous, 1, 1)
  const child = spawnSync(process.execPath, [__filename, uid], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: 20000,
  })
  assert.equal(child.status, 0, child.stderr)
  console.log('recovery from a second process, explicit discard OK')
  const pwd = randomUUID()
  const encrypted = join(root, 'protected.docx')
  fs.writeFileSync(encrypted, encryptDocx(A, pwd))
  await assert.rejects(open(encrypted), /NEEDS_PASSWORD/)
  const enc = await open(encrypted, 1, pwd)
  const eq = { requestId: randomUUID(), grantId: enc.grantId, ref: { ...enc.ref, revision: 1 } }
  assert((await storage.recovery(1, { ...eq, action: 'write', data: buf(A) })).ok)
  eq.ref.revision = 2
  eq.requestId = randomUUID()
  assert.deepEqual(await storage.recovery(1, { ...eq, action: 'write', data: buf(B) }), {
    ok: true,
  })
  const recovery = fs.readFileSync(join(rec, fs.readdirSync(rec)[0]))
  assert(!recovery.includes(B))
  assert(isEncryptedDocx(recovery.subarray(recovery.indexOf(10) + 1)))
  storage.forget(1)
  const back = await open(encrypted, 1, pwd)
  const restored = await storage.recovery(1, {
    ...eq,
    ref: back.ref,
    grantId: back.grantId,
    action: 'restore',
  })
  assert.deepEqual(Buffer.from(restored.data!), B)
  target = join(root, 'encrypted-copy.docx')
  assert.equal((await storage.save(1, { ...back, mode: 'saveAs' })).status, 'saved')
  assert.deepEqual(await decryptDocx(fs.readFileSync(target), pwd), B)
  assert.deepEqual(await decryptDocx(fs.readFileSync(encrypted), pwd), A)
  const protectedCopy = await open(target, 1, pwd)
  const next = await storage.relocate(1, {
    grantId: protectedCopy.grantId,
    ref: protectedCopy.ref,
    requestId: randomUUID(),
    action: 'rename',
    name: 'moved.docx',
  })
  assert(next.ok)
  assert.deepEqual(await decryptDocx(fs.readFileSync(next.commit.path), pwd), B)
  assert.equal(
    (
      await storage.save(1, {
        ...protectedCopy,
        ref: next.ref,
        grantId: next.commit.grantId,
        data: buf(A),
      })
    ).status,
    'saved',
  )
  assert.deepEqual(await decryptDocx(fs.readFileSync(next.commit.path), pwd), A)
  assert(!fs.readdirSync(root).some((f) => f.endsWith('.tmp')))
  storage.forget(1)
  const created = join(root, 'tool.docx')
  const ticket = await begin(created, 'create')
  await assert.rejects(
    storage.tool('storage.commit', created, {
      token: ticket.token,
      sessionId: 's',
      requestId: 'wrong',
      data: B,
    }),
    /GRANT_DENIED/,
  )
  await commit(created, ticket.token)
  const cancelled = join(root, 'cancelled.docx')
  const cancelledTicket = await begin(cancelled, 'create')
  assert.throws(() => storage.cancelTool(cancelled, 'wrong', cancelled), /GRANT_DENIED/)
  storage.cancelTool(cancelled, 's', cancelled)
  await assert.rejects(commit(cancelled, cancelledTicket.token), /CANCELED/)
  assert(!fs.existsSync(cancelled))
  assert.deepEqual(fs.readFileSync(created), B)
  await assert.rejects(commit(created, ticket.token), /GRANT_DENIED/)
  console.log('encryption, reopen, tool create OK', digest(A), digest(B))
  assert.equal(
    await saveUntilPersisted({
      save: async () => true,
      wasIncomplete: () => true,
      hasPath: () => false,
    }),
    false,
  )
  console.log('PASS', process.versions.node, process.versions.electron, process.memoryUsage().rss)
}
run().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
