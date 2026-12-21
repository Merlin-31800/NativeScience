/**
 * Wave 5B B-INDEX — final host wiring contract for `src/main/index.ts`.
 *
 * These are static wiring assertions over the real main-process entry plus
 * runtime-aligned checks against the real pure modules / host-meta store they
 * call. `src/main/index.ts` itself imports `electron` at module scope, so it is
 * validated by source scan (same approach as CatsAutomationRunWiring /
 * PreloadSurfaceContract) instead of being imported into vitest.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { CatsItemsError, CatsItemsService } from '../../src/main/cats/CatsItemsService'
import { resolveEffectivePermission } from '../../src/main/cats/CatsPermissionResolver'
import { PERMISSION_CHOICES, isPermissionChoice } from '../../src/shared/permissionModes'
import { decideRpcAccess, getRpcMeta } from '../../src/shared/rpcAudience'
import { redactClientError } from '../../src/shared/clientErrorRedaction'

const repoRoot = resolve(__dirname, '../..')
const read = (relative: string): string => readFileSync(resolve(repoRoot, relative), 'utf8').replace(/\r\n/g, '\n')
const mainSource = read('src/main/index.ts')
const preloadSource = read('src/preload/index.ts')
const vitestConfigSource = read('vitest.config.ts')
const sidecarSource = read('sidecar/cats_host.py')
const hostMetaSource = read('src/main/cats/CatsHostMetaStore.ts')

const EXPECTED_ITEMS_ACTIONS = [
  'items_list',
  'items_show',
  'items_add',
  'items_set',
  'items_comment',
  'items_done',
  'items_cancel',
  'items_link',
  'items_unlink',
  'items_reassign',
  'items_snooze',
  'items_unsnooze',
  'items_decide',
  'items_reopen',
]

function sliceBetween(source: string, startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker)
  expect(start, `start marker not found: ${startMarker}`).toBeGreaterThanOrEqual(0)
  const end = source.indexOf(endMarker, start + startMarker.length)
  expect(end, `end marker not found after ${startMarker}: ${endMarker}`).toBeGreaterThan(start)
  return source.slice(start, end)
}

describe('B-INDEX #1: Items provider dispatched from catsConnectorBridge', () => {
  it('registers exactly the 14 Orca Items tool actions', () => {
    const listBlock = sliceBetween(
      mainSource,
      'const CATS_ITEMS_CONNECTOR_ACTIONS = [',
      '] as const'
    )
    const actions = Array.from(listBlock.matchAll(/'([a-z_]+)'/g)).map(match => match[1])
    expect(actions).toEqual(EXPECTED_ITEMS_ACTIONS)
    expect(actions).toHaveLength(14)
  })

  it('dispatches each action to a concrete CatsItemsService.forCat method', () => {
    const helper = sliceBetween(
      mainSource,
      'async function dispatchCatsItemsConnectorAction(',
      '/** Host-meta read-only state'
    )
    // Provider missing -> explicit error, never the legacy endpoint.
    expect(helper).toContain("if (!provider || typeof provider.forCat !== 'function')")
    expect(helper).toContain("throw new CatsItemsError('items_unavailable', 503, 'Cats Items provider unavailable')")
    expect(helper).toContain("const service = provider.forCat(catId, runId)")
    // cat_id + run_id come from the call context payload.
    expect(helper).toContain("const catId = typeof payload.cat_id === 'string' ? payload.cat_id.trim() : ''")
    expect(helper).toContain("if (!catId) {")
    const cases = Array.from(helper.matchAll(/case '(items_[a-z_]+)':/g)).map(match => match[1])
    expect(cases).toEqual(EXPECTED_ITEMS_ACTIONS)
    for (const method of [
      'service.list(',
      'service.show(',
      'service.add(',
      'service.set(',
      'service.comment(',
      'service.done(',
      'service.cancel(',
      'service.link(',
      'service.unlink(',
      'service.reassign(',
      'service.snooze(',
      'service.unsnooze(',
      'service.decide(',
      'service.reopen(',
    ]) {
      expect(helper).toContain(method)
    }
  })

  it('routes items_* through the provider before callConnectorTool and never falls through', () => {
    const bridge = sliceBetween(
      mainSource,
      'agentHost.catsConnectorBridge = {',
      'catsAutomationRunner = new CatsAutomationRunner({'
    )
    const guardIdx = bridge.indexOf('if (isCatsItemsConnectorAction(action)) {')
    const dispatchIdx = bridge.indexOf('return dispatchCatsItemsConnectorAction(getCatsItemsOwnerService(), action, record)')
    const legacyIdx = bridge.indexOf('callConnectorTool(')
    expect(guardIdx).toBeGreaterThanOrEqual(0)
    expect(dispatchIdx).toBeGreaterThan(guardIdx)
    expect(legacyIdx).toBeGreaterThan(dispatchIdx)
    // The provider call returns unconditionally, so items_* can never reach callConnectorTool.
    const between = bridge.slice(guardIdx, legacyIdx)
    expect(between).toContain('return dispatchCatsItemsConnectorAction(')
    expect(between).not.toMatch(/items_\*/)
    // Provider wiring: owner-scoped CatsItemsService instance shared with cats-items:* IPC.
    expect(mainSource).toContain('let catsItemsOwnerService: CatsItemsService | undefined')
    expect(mainSource).toContain('if (!catsItemsOwnerService) catsItemsOwnerService = new CatsItemsService(catsSidecar)')
  })

  it('preload exposes window.catsItems (existing B-ITEMS-HOST surface, evidence only)', () => {
    expect(preloadSource).toContain("contextBridge.exposeInMainWorld('catsItems', catsItemsBridge)")
    expect(preloadSource).toContain('window.catsItems = catsItemsBridge')
  })

  it('CatsItemsError carries the exported items_unavailable code/status used by the fallback error', () => {
    const error = new CatsItemsError('items_unavailable', 503, 'Cats Items provider unavailable')
    expect(error.code).toBe('items_unavailable')
    expect(error.status).toBe(503)
    expect(error.toEnvelopeError()).toMatchObject({ code: 'items_unavailable', status: 503 })
  })

  it('CatsItemsService.forCat injects cat/run identity headers for the provider dispatch', async () => {
    const requests: Array<{ method: string; path: string; headers?: Record<string, string> }> = []
    const fakeSidecar = {
      request: async (req: { method: string; path: string; headers?: Record<string, string> }) => {
        requests.push(req)
        return { ok: true, status: 200, data: { items: [], next_cursor: null } }
      },
    }
    const service = new CatsItemsService(fakeSidecar as never)
    await service.forCat('cat-alpha', 'run-42').list({})
    expect(requests).toHaveLength(1)
    // Identity is injected exclusively via main-process headers; the path stays cat-agnostic.
    expect(requests[0].path).toContain('/api/cats/items')
    expect(requests[0].headers?.['X-Cats-Call-Cat-Id']).toBe('cat-alpha')
    expect(requests[0].headers?.['X-Cats-Call-Run-Id']).toBe('run-42')
  })
})

describe('B-INDEX #2: automation runner full store + read-only store never starts', () => {
  it('injects the full host store via runStore and gates every start behind read-only', () => {
    const runnerBlock = sliceBetween(
      mainSource,
      'catsAutomationRunner = new CatsAutomationRunner({',
      '\n  ipcMain.handle('
    )
    expect(runnerBlock).toContain('runStore: catsHostMeta,')

    // All start call sites go through the helper; no direct start remains.
    const directStarts = mainSource.match(/catsAutomationRunner\??\.start\(\)/g) ?? []
    expect(directStarts).toHaveLength(1)
    const helper = sliceBetween(
      mainSource,
      'function startCatsAutomationIfAllowed(): boolean {',
      'interface CatsHostStatusPayload'
    )
    expect(helper).toContain('catsAutomationRunner.start()')
    expect(helper.indexOf('isCatsHostMetaReadOnly()')).toBeGreaterThanOrEqual(0)
    expect(helper.indexOf('isCatsHostMetaReadOnly()')).toBeLessThan(helper.indexOf('catsAutomationRunner.start()'))
    expect(mainSource.split('startCatsAutomationIfAllowed()').length - 1).toBe(5) // 1 definition + 4 call sites
  })

  it('isCatsHostMetaReadOnly fails closed on store errors', () => {
    const guard = sliceBetween(mainSource, 'function isCatsHostMetaReadOnly(): boolean {', 'function startCatsAutomationIfAllowed')
    expect(guard).toContain('catsHostMeta?.isReadOnly() === true')
    expect(guard).toContain('return true')
  })

  it('host-meta store rejects settings/cat permission writes on a read-only DB (why the gate is required)', () => {
    // Static proof over the single-writer store: every write the gated handlers call
    // starts with assertWritable(); a schema/write-floor mismatch would throw
    // HostMetaReadOnlyError on every automation tick instead of degrading once.
    const setPermissions = hostMetaSource.slice(
      hostMetaSource.indexOf('  setPermissionSettings(input: PermissionSettingsInput): PermissionSettings {')
    )
    expect(setPermissions.slice(0, 200)).toContain('this.assertWritable()')
    const setCatMode = hostMetaSource.slice(hostMetaSource.indexOf('  setCatPermissionMode(catId: string, permissionMode: string | null): boolean {'))
    expect(setCatMode.slice(0, 200)).toContain('this.assertWritable()')
    expect(hostMetaSource).toContain('isReadOnly(): boolean {')
    expect(hostMetaSource).toContain("export const HOST_META_READ_ONLY_CODE = 'host_meta_read_only'")
    // The store is the single writer; index.ts only calls isReadOnly()/getSchemaVersion()
    // and the two validated setters.
    expect(mainSource).not.toContain('assertWritable')
    expect(mainSource).toContain('catsHostMeta?.isReadOnly() === true')
  })
})

describe('B-INDEX #3: single-instance lock precedes relay traffic + startup recovery', () => {
  it('acquires the single-instance lock once and blocks the rest of startup without it', () => {
    expect(mainSource).toContain('const hasSingleInstanceLock = app.requestSingleInstanceLock({ background })')
    expect(mainSource).toContain('if (!hasSingleInstanceLock) app.exit(0)')
    expect(mainSource.split('app.requestSingleInstanceLock(').length - 1).toBe(1)
    const readyGuardIdx = mainSource.indexOf('if (!hasSingleInstanceLock) return')
    const smokeIdx = mainSource.indexOf("if (process.env.NEXUS_HOST_SMOKE === '1'")
    expect(readyGuardIdx).toBeGreaterThanOrEqual(0)
    expect(readyGuardIdx).toBeLessThan(smokeIdx)
  })

  it('calls recoverGroupStateAndResume exactly once after relay construction, with failure capture', () => {
    expect(mainSource.split('.recoverGroupStateAndResume()').length - 1).toBe(1)
    const relayIdx = mainSource.indexOf('catsGroupRelay = new CatsGroupRelayService({')
    const recoverIdx = mainSource.indexOf('.recoverGroupStateAndResume()')
    expect(relayIdx).toBeGreaterThanOrEqual(0)
    expect(recoverIdx).toBeGreaterThan(relayIdx)

    const recovery = sliceBetween(
      mainSource,
      '// B-INDEX (P4_RELAY G2 / P0C W11): one-shot startup recovery',
      'feishuWsService = new FeishuWsService({'
    )
    expect(recovery).toContain('if (!hasSingleInstanceLock)')
    expect(recovery).toContain('else if (isCatsHostMetaReadOnly())')
    expect(recovery).toContain('void relayForRecovery')
    expect(recovery).toContain('.then(report => {')
    expect(recovery).toContain('.catch(error => {')
    expect(recovery).toContain("logger.warn('MainProcess', 'Cats group relay startup recovery failed', error)")
    expect(recovery).toContain("logger.info(")
    // Legacy single recovery call preserved (existing contract).
    expect(mainSource.split('catsHostMeta.recoverInterruptedGroupTurns()').length - 1).toBe(1)
  })
})

describe('B-INDEX #4: permission IPC uses RPC_META gate + validation + redaction', () => {
  it('wraps agent:set-permission-mode and agent:get-permission-mode with the gated helper', () => {
    expect(mainSource).not.toContain("ipcMain.handle('agent:set-permission-mode'")
    expect(mainSource).toContain("registerGatedIpcHandler('agent:set-permission-mode', 'permission.set',")
    expect(mainSource).toContain("registerGatedIpcHandler('agent:get-permission-mode', 'permission.get',")
    const setBlock = sliceBetween(
      mainSource,
      "registerGatedIpcHandler('agent:set-permission-mode', 'permission.set',",
      "registerGatedIpcHandler('agent:get-permission-mode'"
    )
    const validateIdx = setBlock.indexOf('const validated = validatePermissionChoiceInput(mode)')
    const persistIdx = setBlock.indexOf('catsHostMeta.setPermissionSettings({ agentPermissionDefault: validated.choice })')
    const hostIdx = setBlock.indexOf("agentHost.call('permission.set', mode)")
    expect(validateIdx).toBeGreaterThanOrEqual(0)
    expect(persistIdx).toBeGreaterThan(validateIdx)
    expect(hostIdx).toBeGreaterThan(persistIdx)
    expect(setBlock).toContain("throw codedIpcError('invalid_permission_mode'")
  })

  it('adds validated cat-level permission IPC with not-found mapping', () => {
    expect(mainSource).toContain("registerGatedIpcHandler('cats-meta:set-cat-permission-mode', 'permission.set',")
    const catBlock = sliceBetween(
      mainSource,
      "registerGatedIpcHandler('cats-meta:set-cat-permission-mode', 'permission.set',",
      "registerGatedIpcHandler('cats-tidy:get'"
    )
    expect(catBlock).toContain('const validated = validatePermissionChoiceInput(permissionMode)')
    expect(catBlock).toContain("throw codedIpcError('invalid_permission_mode'")
    expect(catBlock).toContain('const updated = catsHostMeta.setCatPermissionMode(id, value)')
    expect(catBlock).toContain("if (!updated) {")
    expect(catBlock).toContain("throw codedIpcError('cat_not_found'")
    // Invalid input is rejected before touching the store (validation precedes the write).
    expect(catBlock.indexOf('validatePermissionChoiceInput(permissionMode)')).toBeLessThan(
      catBlock.indexOf('catsHostMeta.setCatPermissionMode(id, value)')
    )
  })

  it('gate reads RPC_META, refuses undeclared methods, and returns redacted structured failures', () => {
    const gate = sliceBetween(mainSource, 'function guardDeclaredIpcRpc(', 'function registerGatedIpcHandler(')
    expect(gate).toContain('const meta = getRpcMeta(method)')
    expect(gate).toContain('const decision = decideRpcAccess(meta ?? method, caller)')
    expect(gate).toContain("decision.reason === 'rpc_not_declared' ? 'rpc_not_declared' : 'rpc_refused'")
    expect(gate).toContain('redactClientError(error)')
    const wrapper = sliceBetween(mainSource, 'function registerGatedIpcHandler(', '/**\n * Permission value validation')
    expect(wrapper.indexOf('guardDeclaredIpcRpc(rpcMethod)')).toBeLessThan(wrapper.indexOf('return await handler(event, ...args)'))
    expect(wrapper).toContain('return toGatedIpcFailure(error)')
    expect(wrapper).not.toContain('throw toRedactedIpcError(error)')
    // B-INDEX-W6-FOLLOWUP: Electron drops custom Error fields across IPC, so the
    // gated wrapper resolves with `{ ok: false, status, error: { code, message } }`.
    const failure = sliceBetween(mainSource, 'function toGatedIpcFailure(', 'function registerGatedIpcHandler(')
    expect(failure).toContain('const redacted = toRedactedIpcError(error)')
    expect(failure).toContain('ok: false,')
    expect(failure).toContain('status,')
    expect(failure).toContain("error: { code: redacted.code || 'IPC_ERROR', message: redacted.message }")
  })

  it('runtime: RPC_META allows owner ipc for the new methods and refuses undeclared ones', () => {
    const ipcOwner = { gateway: 'ipc' as const, actsFor: 'owner' as const, deviceTrusted: true }
    for (const method of [
      'permission.set',
      'permission.get',
      'cats.tidy.get',
      'cats.tidy.now',
      'cats.tidy.undo',
      'cats.memory.history',
      'cats.memory.undo',
      'host.runtime.status',
    ]) {
      expect(getRpcMeta(method), `${method} must be declared in RPC_META`).toBeTruthy()
      const decision = decideRpcAccess(method, ipcOwner)
      expect(decision.allowed, `${method} should be allowed for the owner ipc caller`).toBe(true)
    }
    const undeclared = decideRpcAccess('bindex.not.declared', ipcOwner)
    expect(undeclared.allowed).toBe(false)
    expect(undeclared.reason).toBe('rpc_not_declared')
  })

  it('runtime: five-tier / legacy validation matches the resolver mapping', () => {
    for (const choice of PERMISSION_CHOICES) {
      expect(isPermissionChoice(choice)).toBe(true)
    }
    for (const bad of ['yolo', '', null, 123, 'AUTO', ' auto ']) {
      expect(isPermissionChoice(bad)).toBe(false)
    }
    // Legacy values accepted by the validator map through the resolver:
    expect(resolveEffectivePermission({ agent: 'cats', legacyCatsPermissionMode: 'controlled' })).toMatchObject({
      effective: 'ask',
      readOnly: false,
    })
    expect(resolveEffectivePermission({ agent: 'cats', legacyCatsPermissionMode: 'workspace_write' })).toMatchObject({
      effective: 'auto',
      readOnly: false,
    })
    // Legacy read_only is deliberately not representable in the five-tier column: the
    // validator rejects it rather than silently relaxing it to 'ask'.
    expect(resolveEffectivePermission({ agent: 'cats', legacyCatsPermissionMode: 'read_only' }).readOnly).toBe(true)
    expect(mainSource).toContain("if (raw === 'controlled' || raw === 'workspace_write')")
  })

  it('runtime: redaction strips bearer tokens and keeps the code mapping deterministic', () => {
    const redacted = redactClientError(new Error('request failed Authorization: Bearer sk-live-secret-token-1234567890'))
    expect(redacted).not.toContain('sk-live-secret-token-1234567890')
    expect(redacted.length).toBeGreaterThan(0)
  })

  it('runtime: resolver precedence works with the store-shaped inputs the handlers persist', () => {
    const settings = { agentPermissionDefault: 'accept-edits', agentPermissionOverrides: {} }
    // No cat/turn input -> agentPermissionDefault tier wins.
    expect(resolveEffectivePermission({ agent: 'cats', settings }).effective).toBe('accept-edits')
    // Cat-level five-tier permission_mode beats the default.
    expect(
      resolveEffectivePermission({
        agent: 'cats',
        settings,
        catMeta: { permission_mode: 'ask' },
      }).effective
    ).toBe('ask')
    // Illegal stored cat value fails closed to ask with invalid_requested_mode.
    const invalid = resolveEffectivePermission({
      agent: 'cats',
      settings: { agentPermissionDefault: 'full-access', agentPermissionOverrides: {} },
      catMeta: { permission_mode: 'yolo' },
    })
    expect(invalid).toMatchObject({ requested: 'ask', effective: 'ask', reason: 'invalid_requested_mode' })
    // Full-access stays downgraded to workspace_write on the Cats runtime.
    const full = resolveEffectivePermission({ agent: 'cats', settings: { agentPermissionDefault: 'full-access', agentPermissionOverrides: {} } })
    expect(full).toMatchObject({ requested: 'full-access', catsMode: 'workspace_write' })
  })
})

describe('B-INDEX #5: cats-tidy:* / cats-memory:* IPC passthrough', () => {
  const routeTable: Array<[channel: string, rpcMethod: string, pathFragment: string]> = [
    ['cats-tidy:get', 'cats.tidy.get', '/tidy-up?limit='],
    ['cats-tidy:runs', 'cats.tidy.get', '/tidy-up/runs?limit='],
    ['cats-tidy:now', 'cats.tidy.now', '/tidy-up/now'],
    ['cats-tidy:undo', 'cats.tidy.undo', '/tidy-up/undo'],
    ['cats-memory:history', 'cats.memory.history', '/memory/history?limit='],
    ['cats-memory:undo', 'cats.memory.undo', '/memory/undo'],
  ]

  it('registers every route via the gated helper with the expected RPC_META method and sidecar path', () => {
    const block = sliceBetween(
      mainSource,
      "registerGatedIpcHandler('cats-tidy:get'",
      '// D1: read-only automation_runs ledger query'
    )
    for (const [channel, rpcMethod, pathFragment] of routeTable) {
      expect(mainSource).toContain(`registerGatedIpcHandler('${channel}', '${rpcMethod}',`)
      const start = block.indexOf(`registerGatedIpcHandler('${channel}'`)
      expect(start, `handler block for ${channel}`).toBeGreaterThanOrEqual(0)
      const next = block.indexOf('registerGatedIpcHandler(', start + 10)
      const handlerBody = next > start ? block.slice(start, next) : block.slice(start)
      expect(handlerBody).toContain('/api/cats/${id}')
      expect(handlerBody).toContain(pathFragment)
      expect(getRpcMeta(rpcMethod)).toBeTruthy()
    }
    // Main never reads files or the DB itself for these routes.
    expect(block).not.toContain('DatabaseSync')
    expect(block).not.toContain('better-sqlite3')
    expect(block).not.toContain('readFile')
    expect(block).not.toContain('writeFile')
    expect(block).not.toContain('fetch(')
  })

  it('passthrough helper forwards to the sidecar client, validates cat ids and redacts error messages', () => {
    const idHelper = sliceBetween(mainSource, 'const CATS_IPC_ID_RE =', 'function clampCatsIpcLimit')
    expect(idHelper).toContain('return encodeURIComponent(id)')
    expect(idHelper).toContain("throw codedIpcError('invalid_request', 'invalid cat_id', 400)")
    const helper = sliceBetween(
      mainSource,
      'async function requestCatsSidecarPassthrough(',
      'let catsPrewarmScheduled'
    )
    expect(helper).toContain('const manager = catsSidecar')
    expect(helper).toContain('await manager.request({ method, path, body })')
    expect(helper).toContain('await manager.request({ method, path })')
    expect(helper).toContain("error: { code: 'cats_unavailable', message: 'Cats sidecar is not initialized' }")
    expect(helper).toContain('redactClientError(')
    // Codes pass through untouched; only messages are redacted.
    expect(helper).toContain("response.error && typeof response.error.code === 'string' && response.error.code")
  })

  it('sidecar exposes the tidy-up / memory routes the IPC forwards to', () => {
    expect(sidecarSource).toContain('/tidy-up/runs')
    expect(sidecarSource).toContain('/tidy-up/now')
    expect(sidecarSource).toContain('/tidy-up/undo')
    expect(sidecarSource).toContain('/memory/history')
    expect(sidecarSource).toContain('/memory/undo')
  })
})

describe('B-INDEX #6: read-only status notification + undeclared RPC refusal + vitest include', () => {
  it('broadcasts cats-host:status-changed on load and after desktopReady, queryable via gated channel', () => {
    expect(mainSource.split("win.webContents.send('cats-host:status-changed'").length - 1).toBeGreaterThanOrEqual(2)
    expect(mainSource).toContain("registerGatedIpcHandler('cats-host:status', 'host.runtime.status', () => getCatsHostStatusPayload())")
    expect(mainSource).toContain("mainWindow.webContents.on('did-finish-load', () => {\n    sendCatsHostStatusToWindow(mainWindow)\n  })")
    expect(mainSource).toContain('desktopReady = true\n  // B-INDEX: push the host_meta read-only status snapshot once the desktop shell is ready.\n  broadcastCatsHostStatus()')
    const status = sliceBetween(mainSource, 'function getCatsHostStatusPayload(): CatsHostStatusPayload {', 'function sendCatsHostStatusToWindow')
    expect(status).toContain('return { readOnly: true, schemaVersion: null }')
  })

  it('every B-INDEX handler is registered through registerGatedIpcHandler', () => {
    const channels = [
      'agent:set-permission-mode',
      'agent:get-permission-mode',
      'cats-meta:set-cat-permission-mode',
      'cats-tidy:get',
      'cats-tidy:runs',
      'cats-tidy:now',
      'cats-tidy:undo',
      'cats-memory:history',
      'cats-memory:undo',
      'cats-host:status',
    ]
    for (const channel of channels) {
      expect(mainSource).not.toContain(`ipcMain.handle('${channel}'`)
    }
  })

  it('vitest default include covers tests/catsItemsContract.test.ts', () => {
    expect(vitestConfigSource).toContain("'tests/catsItemsContract.test.ts'")
  })
})