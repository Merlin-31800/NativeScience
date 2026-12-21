import { describe, expect, it } from 'vitest'
import {
  RPC_ACCESS_KINDS,
  RPC_AUDIENCE,
  RPC_AUDIENCE_VALUES,
  RPC_META,
  RPC_PERMISSIONS,
  RPC_SHARES,
  SIDECAR_LOOPBACK_RPC_METHODS,
  assertRpcMetaTableComplete,
  decideRpcAccess,
  getRpcMeta,
  isRpcMeta,
  parseActsFor,
  type RpcCaller,
  type RpcMeta,
} from '../../src/shared/rpcAudience'

const ownerHome: RpcCaller = {
  gateway: 'ipc',
  actsFor: 'owner',
  workspaceGrant: true,
  callerWorkspaceId: 'ws-1',
  targetWorkspaceId: 'ws-1',
  callerCatId: 'cat-1',
  targetCatId: 'cat-1',
  callerSessionId: 'sess-home',
  targetSessionId: 'sess-home',
}

const memberGroup: RpcCaller = {
  ...ownerHome,
  actsFor: 'member:m1',
  callerSessionId: 'sess-group',
  targetSessionId: 'sess-group',
}

const missingActsFor: RpcCaller = {
  ...ownerHome,
  actsFor: undefined,
}

describe('RpcAudience: declaration table completeness', () => {
  it('declares all audience partitions and fully populated metadata records', () => {
    expect(() => assertRpcMetaTableComplete()).not.toThrow()
    expect(Object.isFrozen(RPC_AUDIENCE)).toBe(true)
    expect(Object.isFrozen(RPC_META)).toBe(true)

    const declaredAudiences = new Set(Object.values(RPC_META).map((meta) => meta.audience))
    for (const audience of RPC_AUDIENCE_VALUES) {
      expect(declaredAudiences.has(audience), audience).toBe(true)
    }
    expect(declaredAudiences.size).toBe(RPC_AUDIENCE_VALUES.length)

    for (const [method, meta] of Object.entries(RPC_META)) {
      expect(method.length, method).toBeGreaterThan(0)
      expect(isRpcMeta(meta), method).toBe(true)
      expect(RPC_AUDIENCE_VALUES).toContain(meta.audience)
      expect(RPC_PERMISSIONS).toContain(meta.permission)
      expect(RPC_SHARES).toContain(meta.share)
      expect(RPC_ACCESS_KINDS).toContain(meta.access)
      expect(getRpcMeta(method), method).toBe(meta)
    }

    // Spot-check the four spec-named partitions and representative methods.
    expect(RPC_META['cats.memory.history']).toMatchObject({
      audience: RPC_AUDIENCE.sharedAgentOnly,
      permission: 'workspace',
      share: 'shared',
      access: 'read',
    })
    expect(RPC_META['cats.connector.grant.save']).toMatchObject({
      audience: RPC_AUDIENCE.accountWide,
      permission: 'accounts-admin',
      share: 'not-shared',
      access: 'write',
    })
    expect(RPC_META['cats.activity.list']).toMatchObject({
      audience: RPC_AUDIENCE.viewOwnerWindowOwnFacts,
      permission: 'workspace',
      share: 'shared',
      access: 'read',
    })
    expect(RPC_META['session.events.subscribe']).toMatchObject({
      audience: RPC_AUDIENCE.viewOwnerWindowQuietStreams,
      permission: 'workspace',
      share: 'shared',
      access: 'read',
    })
    expect(RPC_META['workspace.catalog']).toMatchObject({
      audience: RPC_AUDIENCE.hostList,
      permission: 'workspace',
      share: 'not-shared',
      access: 'read',
    })
    expect(SIDECAR_LOOPBACK_RPC_METHODS).toEqual(new Set(['agent-run', 'agent-run-cancel']))
  })

  it('assertRpcMetaTableComplete rejects malformed entries and missing partitions', () => {
    const malformed = { bad: { audience: 'sharedAgentOnly', permission: 'workspace', share: 'shared' } }
    expect(() => assertRpcMetaTableComplete(malformed as never)).toThrow(/Invalid RPC_META/)
    expect(() => assertRpcMetaTableComplete({})).toThrow(/no method declared/)
  })
})

describe('RpcAudience: four-state decisions', () => {
  it('owner gets scoped on shared workspace reads, including when passing RPC_META directly', () => {
    expect(decideRpcAccess('cats.memory.history', ownerHome)).toEqual({
      verdict: 'scoped',
      allowed: true,
      reason: 'ok',
    })
    expect(decideRpcAccess(RPC_META['cats.memory.history'], ownerHome)).toEqual({
      verdict: 'scoped',
      allowed: true,
      reason: 'ok',
    })
    // Owner remains scoped even for sharedAgentOnly own resources.
    expect(
      decideRpcAccess('cats.approval.list-own', { ...ownerHome, ownsTargetResource: true }).verdict
    ).toBe('scoped')
  })

  it('member gets filtered read-only subset on shared workspace methods', () => {
    const decision = decideRpcAccess('cats.memory.history', memberGroup)
    expect(decision).toEqual({
      verdict: 'filtered',
      allowed: true,
      reason: 'ok',
      filter: {
        kind: 'member-visible-subset',
        allowWrite: false,
        stripOwnerPrivate: true,
        memberId: 'm1',
        catId: 'cat-1',
        sessionId: 'sess-group',
      },
    })

    const viewDecision = decideRpcAccess('session.get', memberGroup)
    expect(viewDecision.verdict).toBe('filtered')
    expect(viewDecision.filter?.allowWrite).toBe(false)
  })

  it('sharedAgentOnly own resources yield own; non-own resource access is refused', () => {
    const ownResource = { ...memberGroup, ownsTargetResource: true }
    expect(decideRpcAccess('cats.approval.list-own', ownResource)).toEqual({
      verdict: 'own',
      allowed: true,
      reason: 'ok',
    })
    expect(decideRpcAccess('cats.approval.decide', ownResource).verdict).toBe('own')
    expect(decideRpcAccess('cats.approval.list-own', memberGroup)).toEqual({
      verdict: 'refused',
      allowed: false,
      reason: 'not_own_resource',
    })
    // `anyone` can only hit sharedAgentOnly, either its own resource or shared read.
    expect(decideRpcAccess('cats.approval.list-own', { ...ownResource, actsFor: 'anyone' }).verdict).toBe('own')
    expect(decideRpcAccess('cats.memory.history', { ...ownerHome, actsFor: 'anyone' }).verdict).toBe('filtered')
  })

  it('refuses privilege escalation: accountWide, hostList, owner-only, not-shared, filtered writes', () => {
    expect(decideRpcAccess('cats.connector.grant.save', memberGroup)).toMatchObject({
      verdict: 'refused',
      reason: 'accounts_admin_owner_only',
    })
    expect(decideRpcAccess('cats.account.list', { ...ownerHome, actsFor: 'anyone' })).toMatchObject({
      verdict: 'refused',
      reason: 'accounts_admin_owner_only',
    })
    expect(decideRpcAccess('workspace.catalog', memberGroup)).toMatchObject({
      verdict: 'refused',
      reason: 'owner_only',
    })
    expect(decideRpcAccess('workspace.catalog', { ...ownerHome, actsFor: 'anyone' })).toMatchObject({
      verdict: 'refused',
      reason: 'owner_only',
    })
    expect(decideRpcAccess('session.get', { ...ownerHome, actsFor: 'anyone' })).toMatchObject({
      verdict: 'refused',
      reason: 'anyone_shared_agent_only',
    })
    expect(decideRpcAccess('cats.chat.send', memberGroup)).toMatchObject({
      verdict: 'refused',
      reason: 'not_own_resource',
    })

    const sharedWrite: RpcMeta = {
      audience: RPC_AUDIENCE.sharedAgentOnly,
      permission: 'workspace',
      share: 'shared',
      access: 'write',
    }
    expect(decideRpcAccess(sharedWrite, memberGroup)).toMatchObject({
      verdict: 'refused',
      reason: 'write_not_allowed_for_filtered',
    })

    const viewWrite: RpcMeta = {
      audience: RPC_AUDIENCE.viewOwnerWindowOwnFacts,
      permission: 'workspace',
      share: 'shared',
      access: 'write',
    }
    expect(decideRpcAccess(viewWrite, memberGroup)).toMatchObject({
      verdict: 'refused',
      reason: 'write_not_allowed_for_filtered',
    })
  })

  it('refuses missing declarations and malformed metadata fail-closed', () => {
    for (const method of ['cats.not.declared', 'cats.unknown.write', '', '__proto__', 'constructor']) {
      expect(decideRpcAccess(method, ownerHome), method).toMatchObject({
        verdict: 'refused',
        allowed: false,
        reason: 'rpc_not_declared',
      })
    }
    expect(decideRpcAccess(undefined, ownerHome)).toMatchObject({
      verdict: 'refused',
      reason: 'rpc_not_declared',
    })
    expect(decideRpcAccess(null, ownerHome)).toMatchObject({
      verdict: 'refused',
      reason: 'rpc_not_declared',
    })
    expect(getRpcMeta('__proto__')).toBeUndefined()

    const malformed = {
      audience: RPC_AUDIENCE.sharedAgentOnly,
      permission: 'workspace',
      share: 'sometimes',
      access: 'read',
    } as unknown as RpcMeta
    expect(decideRpcAccess(malformed, ownerHome)).toMatchObject({
      verdict: 'refused',
      reason: 'invalid_rpc_meta',
    })
  })

  it('enforces acts_for isolation: missing/invalid rows cannot reach owner or account capabilities', () => {
    expect(parseActsFor('owner')).toEqual({ actsFor: 'owner', missing: false })
    expect(parseActsFor('anyone')).toEqual({ actsFor: 'anyone', missing: false })
    expect(parseActsFor('member:m1')).toEqual({ actsFor: 'member:m1', missing: false })
    for (const bad of [undefined, null, '', 'owner ', 'member:', `member:${'m'.repeat(129)}`, 'member:has space']) {
      expect(parseActsFor(bad).missing, String(bad)).toBe(true)
      expect(parseActsFor(bad).actsFor).toBe('member:unknown')
    }

    for (const method of [
      'cats.connector.grant.save',
      'cats.account.list',
      'mcp.credentials.save',
      'provider.secret.set',
      'workspace.catalog',
      'mcp.list',
      'session.get',
      'cats.approval.list-own',
    ]) {
      expect(decideRpcAccess(method, missingActsFor), method).toMatchObject({
        verdict: 'refused',
        reason: 'acts_for_missing',
      })
    }
    expect(decideRpcAccess('cats.account.get', { ...ownerHome, actsFor: 'member:' })).toMatchObject({
      verdict: 'refused',
      reason: 'acts_for_missing',
    })
  })

  it('enforces cross-session, cross-cat, cross-workspace, and grant boundaries', () => {
    expect(
      decideRpcAccess('cats.memory.history', { ...ownerHome, targetCatId: 'cat-2' })
    ).toMatchObject({ verdict: 'refused', reason: 'cat_mismatch' })
    expect(
      decideRpcAccess('cats.memory.history', { ...ownerHome, targetSessionId: 'sess-other' })
    ).toMatchObject({ verdict: 'refused', reason: 'session_mismatch' })
    expect(
      decideRpcAccess('cats.approval.list-own', {
        ...memberGroup,
        ownsTargetResource: true,
        targetSessionId: 'sess-other',
      })
    ).toMatchObject({ verdict: 'refused', reason: 'session_mismatch' })
    expect(
      decideRpcAccess('cats.memory.history', { ...ownerHome, targetCatId: 'cat-2', targetSessionId: 'sess-other' })
    ).toMatchObject({ verdict: 'refused', reason: 'cat_mismatch' })
    expect(
      decideRpcAccess('cats.memory.history', { ...ownerHome, targetWorkspaceId: 'ws-2' })
    ).toMatchObject({ verdict: 'refused', reason: 'workspace_mismatch' })
    expect(
      decideRpcAccess('cats.memory.history', {
        ...ownerHome,
        workspaceGrant: { callerWorkspaceId: 'ws-1', targetWorkspaceId: 'ws-2' },
      })
    ).toMatchObject({ verdict: 'refused', reason: 'workspace_mismatch' })
    expect(
      decideRpcAccess('cats.memory.history', { ...ownerHome, workspaceGrant: false })
    ).toMatchObject({ verdict: 'refused', reason: 'workspace_not_granted' })
    expect(
      decideRpcAccess('cats.memory.history', {
        ...ownerHome,
        workspaceGrant: { granted: false },
      })
    ).toMatchObject({ verdict: 'refused', reason: 'workspace_not_granted' })
  })
})

describe('RpcAudience: gateway boundaries', () => {
  it('remote-ws requires trusted device + workspace grant and never allows accountWide or mcp.catsCall', () => {
    const remoteOwner: RpcCaller = {
      ...ownerHome,
      gateway: 'remote-ws',
      deviceTrusted: true,
      workspaceGrant: true,
    }

    expect(decideRpcAccess('session.get', remoteOwner).verdict).toBe('scoped')
    expect(decideRpcAccess('session.get', { ...remoteOwner, deviceTrusted: false })).toMatchObject({
      verdict: 'refused',
      reason: 'device_untrusted',
    })
    expect(decideRpcAccess('session.get', { ...remoteOwner, deviceTrusted: undefined })).toMatchObject({
      verdict: 'refused',
      reason: 'device_untrusted',
    })
    expect(decideRpcAccess('session.get', { ...remoteOwner, workspaceGrant: undefined })).toMatchObject({
      verdict: 'refused',
      reason: 'workspace_not_granted',
    })
    expect(decideRpcAccess('session.get', { ...remoteOwner, workspaceGrant: { granted: true } }).verdict).toBe('scoped')

    expect(decideRpcAccess('cats.connector.grant.save', remoteOwner)).toMatchObject({
      verdict: 'refused',
      reason: 'remote_account_wide',
    })
    expect(decideRpcAccess('mcp.credentials.list', remoteOwner)).toMatchObject({
      verdict: 'refused',
      reason: 'remote_account_wide',
    })
    expect(decideRpcAccess('mcp.catsCall', remoteOwner)).toMatchObject({
      verdict: 'refused',
      reason: 'remote_cats_call',
    })
    expect(decideRpcAccess(RPC_META['mcp.catsCall'], remoteOwner)).toMatchObject({
      verdict: 'refused',
      reason: 'remote_cats_call',
    })
  })

  it('sidecar-loopback accepts only agent-run and agent-run-cancel', () => {
    const sidecarOwner: RpcCaller = {
      ...ownerHome,
      gateway: 'sidecar-loopback',
      deviceTrusted: false,
      workspaceGrant: true,
    }
    expect(decideRpcAccess('agent-run', sidecarOwner)).toEqual({
      verdict: 'scoped',
      allowed: true,
      reason: 'ok',
    })
    expect(decideRpcAccess('agent-run-cancel', sidecarOwner).verdict).toBe('scoped')
    expect(decideRpcAccess('cats.read.list', sidecarOwner)).toMatchObject({
      verdict: 'refused',
      reason: 'gateway_not_allowed',
    })
    expect(decideRpcAccess(RPC_META['cats.read.list'], sidecarOwner)).toMatchObject({
      verdict: 'refused',
      reason: 'gateway_not_allowed',
    })
    // Externally cloned metadata loses the declaration-table method identity -> fail-closed.
    const cloned = { ...RPC_META['agent-run'] }
    expect(decideRpcAccess(cloned, sidecarOwner)).toMatchObject({
      verdict: 'refused',
      reason: 'gateway_not_allowed',
    })
  })

  it('unknown gateway is refused', () => {
    expect(decideRpcAccess('session.get', { ...ownerHome, gateway: 'carrier-pigeon' })).toMatchObject({
      verdict: 'refused',
      reason: 'invalid_gateway',
    })
  })
})