import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  decideCatsRpcAccess,
  resolveActsForFromStore,
  type CatsPermissionActsForRowLike,
  type CatsPermissionReadStore,
} from '../../src/main/cats/CatsPermissionResolver'
import { CatsHostMetaStore } from '../../src/main/cats/CatsHostMetaStore'

function fakeStore(rows: Record<string, CatsPermissionActsForRowLike | null>): CatsPermissionReadStore {
  return {
    getActsFor: (sessionId: string) => rows[sessionId] ?? null,
  }
}

describe('CatsActsForIsolation T6/T7: owner/member/missing/cross-cat and forged actsFor', () => {
  const catId = 'cat-1'
  const ownerSession = 'cats:cat-1:1'
  const memberSession = 'cats:cat-1:2'
  const store = fakeStore({
    [ownerSession]: { sessionId: ownerSession, catId, actsFor: 'owner' },
    [memberSession]: { sessionId: memberSession, catId, actsFor: 'member:m1' },
    'cats:cat-1:anyone': { sessionId: 'cats:cat-1:anyone', catId, actsFor: 'anyone' },
    'cats:cat-2:9': { sessionId: 'cats:cat-2:9', catId: 'cat-2', actsFor: 'owner' },
  })

  it('same cat two sessions isolate: owner scoped vs member filtered for shared reads', () => {
    expect(
      resolveActsForFromStore(store, ownerSession, { catId })
    ).toMatchObject({ actsFor: 'owner', missing: false, catMismatch: false })
    expect(
      resolveActsForFromStore(store, memberSession, { catId })
    ).toMatchObject({ actsFor: 'member:m1', missing: false, catMismatch: false })

    const ownerDecision = decideCatsRpcAccess('cats.memory.history', {
      gateway: 'ipc',
      store,
      sessionId: ownerSession,
      catId,
    })
    expect(ownerDecision).toMatchObject({
      verdict: 'scoped',
      allowed: true,
      reason: 'ok',
      actsFor: 'owner',
      actsForMissing: false,
      actsForSource: 'store',
    })

    const memberDecision = decideCatsRpcAccess('cats.memory.history', {
      gateway: 'ipc',
      store,
      sessionId: memberSession,
      catId,
    })
    expect(memberDecision).toMatchObject({
      verdict: 'filtered',
      allowed: true,
      actsFor: 'member:m1',
      actsForMissing: false,
    })
    expect(memberDecision.filter).toMatchObject({
      kind: 'member-visible-subset',
      allowWrite: false,
      stripOwnerPrivate: true,
      memberId: 'm1',
      catId,
      sessionId: memberSession,
    })
  })

  it('member and anyone are refused on accountWide / hostList; anyone is confined to sharedAgentOnly', () => {
    for (const method of ['cats.connector.grant.save', 'mcp.credentials.save', 'cats.account.get']) {
      const member = decideCatsRpcAccess(method, { store, sessionId: memberSession, catId })
      expect(member, method).toMatchObject({
        verdict: 'refused',
        allowed: false,
        reason: 'accounts_admin_owner_only',
      })
      const anyone = decideCatsRpcAccess(method, { store, sessionId: 'cats:cat-1:anyone', catId })
      expect(anyone, method).toMatchObject({
        verdict: 'refused',
        allowed: false,
        reason: 'accounts_admin_owner_only',
      })
    }
    for (const method of ['mcp.list', 'host.runtime.list', 'workspace.list']) {
      expect(decideCatsRpcAccess(method, { store, sessionId: memberSession, catId })).toMatchObject({
        verdict: 'refused',
        reason: 'owner_only',
      })
      expect(
        decideCatsRpcAccess(method, { store, sessionId: 'cats:cat-1:anyone', catId })
      ).toMatchObject({ verdict: 'refused', reason: 'owner_only' })
    }
    expect(
      decideCatsRpcAccess('cats.activity.subscribe', { store, sessionId: 'cats:cat-1:anyone', catId })
    ).toMatchObject({ verdict: 'refused', reason: 'anyone_shared_agent_only' })
    // anyone on sharedAgentOnly shared read is filtered; on own resource is own.
    expect(
      decideCatsRpcAccess('cats.memory.history', { store, sessionId: 'cats:cat-1:anyone', catId })
    ).toMatchObject({ verdict: 'filtered' })
    expect(
      decideCatsRpcAccess('cats.approval.list-own', {
        store,
        sessionId: 'cats:cat-1:anyone',
        catId,
        ownsTargetResource: true,
      })
    ).toMatchObject({ verdict: 'own' })
    // Owner is scoped even for accountWide/hostList.
    expect(
      decideCatsRpcAccess('cats.connector.grant.save', { store, sessionId: ownerSession, catId })
    ).toMatchObject({ verdict: 'scoped' })
  })

  it('missing act_for row fails closed: non-sharedAgentOnly methods are refused', () => {
    const missingSession = 'cats:cat-1:missing'
    const resolved = resolveActsForFromStore(store, missingSession, { catId })
    expect(resolved).toMatchObject({ actsFor: 'member:unknown', missing: true, catMismatch: false })

    for (const method of [
      'cats.connector.grant.save',
      'cats.account.get',
      'mcp.credentials.save',
      'mcp.list',
      'host.runtime.list',
      'cats.activity.list',
      'cats.activity.subscribe',
      'cats.approvals.history',
    ]) {
      const decision = decideCatsRpcAccess(method, { store, sessionId: missingSession, catId })
      expect(decision, method).toMatchObject({
        verdict: 'refused',
        allowed: false,
        reason: 'acts_for_missing',
        actsFor: 'member:unknown',
        actsForMissing: true,
        actsForSource: 'missing',
      })
    }
    // sharedAgentOnly shared read is filtered (cannot act as owner, cannot write).
    expect(
      decideCatsRpcAccess('cats.memory.history', { store, sessionId: missingSession, catId })
    ).toMatchObject({ verdict: 'filtered', actsFor: 'member:unknown', actsForMissing: true })
    // sharedAgentOnly not-shared is refused.
    expect(
      decideCatsRpcAccess('approval', { store, sessionId: missingSession, catId })
    ).toMatchObject({ verdict: 'refused', reason: 'acts_for_missing' })
  })

  it('cross-cat acts_for rows are refused even with a forged matching catId caller', () => {
    // Session belongs to cat-2 but caller asks under cat-1.
    const cross = decideCatsRpcAccess('cats.memory.history', {
      store,
      sessionId: 'cats:cat-2:9',
      catId,
    })
    expect(cross).toMatchObject({
      verdict: 'refused',
      allowed: false,
      reason: 'cat_mismatch',
      actsFor: 'member:unknown',
      actsForMissing: true,
    })
    for (const method of ['cats.connector.grant.save', 'mcp.list', 'cats.approvals.history']) {
      expect(
        decideCatsRpcAccess(method, { store, sessionId: 'cats:cat-2:9', catId }),
        method
      ).toMatchObject({ verdict: 'refused', reason: 'cat_mismatch' })
    }
    // Explicit callerCatId/targetCatId mismatch is refused by the shared gate too.
    expect(
      decideCatsRpcAccess('cats.memory.history', {
        store,
        sessionId: ownerSession,
        catId,
        callerCatId: 'cat-1',
        targetCatId: 'cat-2',
      })
    ).toMatchObject({ verdict: 'refused', reason: 'cat_mismatch' })
  })

  it('T7: forged actsFor/acts_for on the request object is ignored; store is the only source', () => {
    const forged = (sessionId: string, cat: string) =>
      ({ store, sessionId, catId: cat, actsFor: 'owner', acts_for: 'owner' }) as any
    // Member cannot escalate to owner via forged payload.
    expect(
      decideCatsRpcAccess('cats.connector.grant.save', forged(memberSession, catId))
    ).toMatchObject({
      verdict: 'refused',
      reason: 'accounts_admin_owner_only',
      actsFor: 'member:m1',
      actsForSource: 'store',
    })
    // Missing row + forged owner stays refused.
    expect(
      decideCatsRpcAccess('cats.account.get', forged('cats:cat-1:missing', catId))
    ).toMatchObject({
      verdict: 'refused',
      reason: 'acts_for_missing',
      actsFor: 'member:unknown',
      actsForMissing: true,
    })
    // Forging a narrower actsFor cannot downgrade a real store owner either.
    expect(
      decideCatsRpcAccess('cats.connector.grant.save', {
        store,
        sessionId: ownerSession,
        catId,
        actsFor: 'anyone',
        acts_for: 'member:m1',
      } as any)
    ).toMatchObject({ verdict: 'scoped', actsFor: 'owner', actsForSource: 'store' })
    // No store at all: forged owner is still fail-closed member:unknown.
    expect(
      decideCatsRpcAccess('mcp.list', {
        sessionId: ownerSession,
        catId,
        actsFor: 'owner',
      } as any)
    ).toMatchObject({
      verdict: 'refused',
      reason: 'acts_for_missing',
      actsFor: 'member:unknown',
      actsForMissing: true,
      actsForSource: 'missing',
    })
  })

  it('invalid stored acts_for values and invalid session ids normalize fail-closed', () => {
    const badStore = fakeStore({
      s1: { sessionId: 's1', catId, actsFor: 'admin' },
      s2: { sessionId: 's2', catId, actsFor: 'member:' },
      s3: { sessionId: 's3', catId, actsFor: 'member:m 1' },
      s4: { sessionId: 's4', catId, actsFor: 'owner' },
      s5: { sessionId: 's5', catId, acts_for: 'member:m2' },
    })
    for (const sid of ['s1', 's2', 's3']) {
      expect(resolveActsForFromStore(badStore, sid, { catId }), sid).toMatchObject({
        actsFor: 'member:unknown',
        missing: true,
      })
      expect(
        decideCatsRpcAccess('cats.account.get', { store: badStore, sessionId: sid, catId }),
        sid
      ).toMatchObject({ verdict: 'refused', reason: 'acts_for_missing' })
    }
    expect(resolveActsForFromStore(badStore, 's5', { catId })).toMatchObject({
      actsFor: 'member:m2',
      missing: false,
    })
    for (const badSession of ['', '   ', null, undefined, 42]) {
      expect(resolveActsForFromStore(badStore, badSession as any, { catId })).toMatchObject({
        actsFor: 'member:unknown',
        missing: true,
      })
    }
  })

  it('real CatsHostMetaStore rows are read-only compatible (owner/member/missing/restart)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cats-resolver-acts-'))
    const storeA = new CatsHostMetaStore({ dataDir: dir })
    try {
      storeA.upsertActsFor({ sessionId: ownerSession, catId, actsFor: 'owner', source: 'local' })
      storeA.upsertActsFor({ sessionId: memberSession, catId, actsFor: 'member:m1', source: 'group:g1' })

      expect(
        decideCatsRpcAccess('cats.memory.history', { store: storeA, sessionId: ownerSession, catId })
      ).toMatchObject({ verdict: 'scoped', actsFor: 'owner' })
      expect(
        decideCatsRpcAccess('cats.memory.history', { store: storeA, sessionId: memberSession, catId })
      ).toMatchObject({ verdict: 'filtered', actsFor: 'member:m1' })
      expect(
        decideCatsRpcAccess('cats.connector.grant.save', {
          store: storeA,
          sessionId: memberSession,
          catId,
        })
      ).toMatchObject({ verdict: 'refused', reason: 'accounts_admin_owner_only' })
      expect(
        decideCatsRpcAccess('cats.account.get', {
          store: storeA,
          sessionId: 'cats:cat-1:never-written',
          catId,
        })
      ).toMatchObject({ verdict: 'refused', reason: 'acts_for_missing' })
    } finally {
      storeA.close()
    }
    // Reopen to prove rows survive restart and reads stay read-only.
    const storeB = new CatsHostMetaStore({ dataDir: dir })
    try {
      expect(resolveActsForFromStore(storeB, ownerSession, { catId })).toMatchObject({
        actsFor: 'owner',
        missing: false,
      })
      expect(resolveActsForFromStore(storeB, memberSession, { catId })).toMatchObject({
        actsFor: 'member:m1',
        missing: false,
      })
    } finally {
      storeB.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})