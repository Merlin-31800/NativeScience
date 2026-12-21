import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  buildArgsPreview,
  CatsApprovalBridge,
  CATS_APPROVAL_STORE_VERSION,
  CatsApprovalStore,
  computeArgsHash,
  type RequestApprovalParams,
} from '../src/main/cats/CatsApprovalBridge'
import { CatsToolBroker } from '../src/main/cats/CatsToolBroker'
import { CatsPermissionPolicy, type CatsToolRequest } from '../src/main/cats/CatsPermissionPolicy'
import { isTerminalApprovalStatus } from '../src/shared/catsApproval'

/** 测试产物只落 D 盘：优先 TEMP（运行时已设 D:\Temp），否则显式 D:\Temp，最后才 os.tmpdir()。 */
function resolveTestTempBase(): string {
  const envTemp = process.env.TEMP
  if (envTemp && /^[Dd]:[\\/]/.test(envTemp)) return envTemp
  if (fs.existsSync('D:\\Temp')) return 'D:\\Temp'
  return os.tmpdir()
}

interface PersistedStoreFile {
  version: number
  entries: Array<Record<string, unknown>>
}

function futureDeadline(msFromNow = 60_000): string {
  return new Date(Date.now() + msFromNow).toISOString()
}

function makeRequest(
  workspacePath: string,
  overrides: Partial<CatsToolRequest> = {}
): CatsToolRequest {
  return {
    request_id: 'req-1',
    run_id: 'run-1',
    cat_id: 'cat-1',
    tool_call_id: 'call-1',
    workspace_path: workspacePath,
    permission_mode: 'controlled',
    tool_id: 'write_file',
    arguments: { path: 'notes.txt', content: 'hello world' },
    deadline: futureDeadline(),
    ...overrides,
  }
}

describe('CatsApprovalBridge & P2-4b write/delete broker', () => {
  let tempRoot: string
  let workspaceDir: string
  let outsideDir: string

  const asksPath = (): string => path.join(tempRoot, 'cats', 'asks.json')

  const readStoreFile = (): PersistedStoreFile =>
    JSON.parse(fs.readFileSync(asksPath(), 'utf8')) as PersistedStoreFile

  const approvalParams = (
    overrides: Partial<RequestApprovalParams> = {}
  ): RequestApprovalParams => ({
    run_id: 'run-persist',
    cat_id: 'cat-1',
    tool_call_id: 'call-persist',
    tool_name: 'write_file',
    normalized_args_hash: computeArgsHash({ path: 'persist.txt', content: 'hello' }),
    workspace_path: fs.realpathSync(workspaceDir),
    permission_mode: 'controlled',
    args_preview: 'path=persist.txt (5 bytes)',
    ...overrides,
  })

  const expectedFor = (record: {
    run_id: string
    cat_id: string
    tool_call_id: string
    tool_name: string
    normalized_args_hash: string
    workspace_path: string
    permission_mode: string
  }) => ({
    run_id: record.run_id,
    cat_id: record.cat_id,
    tool_call_id: record.tool_call_id,
    tool_name: record.tool_name,
    normalized_args_hash: record.normalized_args_hash,
    workspace_path: record.workspace_path,
    permission_mode: record.permission_mode,
  })

  beforeEach(() => {
    const baseTmp = resolveTestTempBase()
    tempRoot = fs.mkdtempSync(path.join(baseTmp, 'cats-approval-test-'))
    workspaceDir = path.join(tempRoot, 'workspace')
    outsideDir = path.join(tempRoot, 'outside')
    fs.mkdirSync(path.join(workspaceDir, 'sub'), { recursive: true })
    fs.mkdirSync(outsideDir, { recursive: true })
    fs.writeFileSync(path.join(workspaceDir, 'existing.txt'), 'alpha beta gamma', 'utf8')
    fs.writeFileSync(path.join(workspaceDir, 'deleteme.txt'), 'to be deleted', 'utf8')
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'OUTSIDE', 'utf8')
  })

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })

  it('denies write_file, edit_file, and delete_file in read_only mode without requesting approval', async () => {
    const bridge = new CatsApprovalBridge({ storePath: asksPath() })
    const broker = new CatsToolBroker({ approvalBridge: bridge })

    for (const tool_id of ['write_file', 'edit_file', 'delete_file'] as const) {
      const res = await broker.execute(
        makeRequest(workspaceDir, {
          permission_mode: 'read_only',
          tool_id,
          arguments:
            tool_id === 'write_file'
              ? { path: 'new.txt', content: 'x' }
              : tool_id === 'edit_file'
                ? { path: 'existing.txt', old_text: 'alpha', new_text: 'omega' }
                : { path: 'deleteme.txt' },
        })
      )
      expect(res.status).toBe('denied')
      expect(res.error?.code).toBe('permission_denied')
    }
    expect(bridge.listPending()).toHaveLength(0)
    expect(fs.existsSync(path.join(workspaceDir, 'new.txt'))).toBe(false)
    expect(fs.existsSync(path.join(workspaceDir, 'deleteme.txt'))).toBe(true)
    bridge.dispose()
  })

  it('requires approval for write_file in controlled mode, writes on approve, and denies replay', async () => {
    const updates: number[] = []
    const bridge = new CatsApprovalBridge({
      storePath: asksPath(),
      onUpdated: evt => updates.push(evt.pending.length),
    })
    const broker = new CatsToolBroker({ approvalBridge: bridge })

    const execPromise = broker.execute(
      makeRequest(workspaceDir, {
        permission_mode: 'controlled',
        tool_id: 'write_file',
        arguments: { path: 'nested/dir/new.txt', content: 'approved content' },
      })
    )

    // Wait for pending approval to be registered
    await new Promise(resolve => setTimeout(resolve, 10))
    const pending = bridge.listPending('cat-1')
    expect(pending).toHaveLength(1)
    expect(pending[0].tool_name).toBe('write_file')
    expect(pending[0].status).toBe('pending')
    expect(pending[0].normalized_args_hash).toBe(
      computeArgsHash({ content: 'approved content', path: 'nested/dir/new.txt' })
    )

    const decided = bridge.decideApproval({
      approval_id: pending[0].approval_id,
      decision: 'approve',
    })
    expect(decided?.status).toBe('consumed' === decided?.status ? 'consumed' : 'approved')

    const res = await execPromise
    expect(res.status).toBe('ok')
    expect(fs.readFileSync(path.join(workspaceDir, 'nested/dir/new.txt'), 'utf8')).toBe(
      'approved content'
    )
    expect(bridge.listPending()).toHaveLength(0)
    expect(updates.length).toBeGreaterThanOrEqual(2)

    // Replay of the exact same approval_id must be denied fail-closed
    const replay = bridge.verifyAndConsume(pending[0].approval_id, {
      run_id: 'run-1',
      cat_id: 'cat-1',
      tool_call_id: 'call-1',
      tool_name: 'write_file',
      normalized_args_hash: pending[0].normalized_args_hash,
      workspace_path: pending[0].workspace_path,
      permission_mode: 'controlled',
    })
    expect(replay.ok).toBe(false)
    if (!replay.ok) {
      expect(replay.code).toBe('approval_replayed')
    }
    bridge.dispose()
  })

  it('denies fail-closed when args, workspace_path, or permission_mode are tampered', async () => {
    const bridge = new CatsApprovalBridge({ storePath: asksPath() })
    const expectedArgs = { path: 'notes.txt', content: 'safe' }
    const expectedHash = computeArgsHash(expectedArgs)

    const approvalPromise = bridge.requestApproval({
      run_id: 'run-1',
      cat_id: 'cat-1',
      tool_call_id: 'call-1',
      tool_name: 'write_file',
      normalized_args_hash: expectedHash,
      workspace_path: fs.realpathSync(workspaceDir),
      permission_mode: 'controlled',
      args_preview: buildArgsPreview('write_file', expectedArgs),
    })

    const [pending] = bridge.listPending()
    bridge.decideApproval({ approval_id: pending.approval_id, decision: 'approve' })
    await approvalPromise

    const tamperedArgs = bridge.verifyAndConsume(pending.approval_id, {
      run_id: 'run-1',
      cat_id: 'cat-1',
      tool_call_id: 'call-1',
      tool_name: 'write_file',
      normalized_args_hash: computeArgsHash({ path: 'notes.txt', content: 'MALICIOUS' }),
      workspace_path: fs.realpathSync(workspaceDir),
      permission_mode: 'controlled',
    })
    expect(tamperedArgs.ok).toBe(false)
    if (!tamperedArgs.ok) {
      expect(tamperedArgs.code).toBe('approval_binding_mismatch')
    }

    const tamperedWorkspace = bridge.verifyAndConsume(pending.approval_id, {
      run_id: 'run-1',
      cat_id: 'cat-1',
      tool_call_id: 'call-1',
      tool_name: 'write_file',
      normalized_args_hash: expectedHash,
      workspace_path: fs.realpathSync(outsideDir),
      permission_mode: 'controlled',
    })
    expect(tamperedWorkspace.ok).toBe(false)
    if (!tamperedWorkspace.ok) {
      expect(tamperedWorkspace.code).toBe('approval_binding_mismatch')
    }

    const tamperedMode = bridge.verifyAndConsume(pending.approval_id, {
      run_id: 'run-1',
      cat_id: 'cat-1',
      tool_call_id: 'call-1',
      tool_name: 'write_file',
      normalized_args_hash: expectedHash,
      workspace_path: fs.realpathSync(workspaceDir),
      permission_mode: 'workspace_write',
    })
    expect(tamperedMode.ok).toBe(false)
    if (!tamperedMode.ok) {
      expect(tamperedMode.code).toBe('approval_binding_mismatch')
    }
    bridge.dispose()
  })

  it('denies expired approvals fail-closed', async () => {
    let now = 1_000_000
    const bridge = new CatsApprovalBridge({
      storePath: asksPath(),
      nowFn: () => now,
      defaultTimeoutMs: 5_000,
    })

    const approvalPromise = bridge.requestApproval({
      run_id: 'run-1',
      cat_id: 'cat-1',
      tool_call_id: 'call-1',
      tool_name: 'delete_file',
      normalized_args_hash: computeArgsHash({ path: 'deleteme.txt' }),
      workspace_path: fs.realpathSync(workspaceDir),
      permission_mode: 'workspace_write',
      args_preview: 'path=deleteme.txt',
    })

    const [pending] = bridge.listPending()
    now += 10_000 // advance past expires_at

    const decided = bridge.decideApproval({
      approval_id: pending.approval_id,
      decision: 'approve',
    })
    expect(decided?.status).toBe('expired')

    const settled = await approvalPromise
    expect(settled.status).toBe('expired')

    const verified = bridge.verifyAndConsume(pending.approval_id, {
      run_id: 'run-1',
      cat_id: 'cat-1',
      tool_call_id: 'call-1',
      tool_name: 'delete_file',
      normalized_args_hash: pending.normalized_args_hash,
      workspace_path: pending.workspace_path,
      permission_mode: 'workspace_write',
    })
    expect(verified.ok).toBe(false)
    if (!verified.ok) {
      expect(verified.code).toBe('approval_expired')
    }
    bridge.dispose()
  })

  it('workspace_write allows write_file/edit_file inside workspace, denies ../ escape, and requires approval for delete_file', async () => {
    const bridge = new CatsApprovalBridge({ storePath: asksPath() })
    const broker = new CatsToolBroker({ approvalBridge: bridge })

    const writeRes = await broker.execute(
      makeRequest(workspaceDir, {
        permission_mode: 'workspace_write',
        tool_id: 'write_file',
        arguments: { path: 'sub/created.txt', content: 'workspace write ok' },
      })
    )
    expect(writeRes.status).toBe('ok')
    expect(fs.readFileSync(path.join(workspaceDir, 'sub/created.txt'), 'utf8')).toBe(
      'workspace write ok'
    )

    const editRes = await broker.execute(
      makeRequest(workspaceDir, {
        request_id: 'req-edit',
        permission_mode: 'workspace_write',
        tool_id: 'edit_file',
        arguments: { path: 'existing.txt', old_text: 'beta', new_text: 'BETA' },
      })
    )
    expect(editRes.status).toBe('ok')
    expect(fs.readFileSync(path.join(workspaceDir, 'existing.txt'), 'utf8')).toBe(
      'alpha BETA gamma'
    )

    const escapeRes = await broker.execute(
      makeRequest(workspaceDir, {
        request_id: 'req-escape',
        permission_mode: 'workspace_write',
        tool_id: 'write_file',
        arguments: { path: '../outside/pwned.txt', content: 'escape' },
      })
    )
    expect(escapeRes.status).toBe('denied')
    expect(escapeRes.error?.code).toBe('workspace_escape_denied')
    expect(fs.existsSync(path.join(outsideDir, 'pwned.txt'))).toBe(false)

    // delete_file still requires approval in workspace_write
    const deletePromise = broker.execute(
      makeRequest(workspaceDir, {
        request_id: 'req-del',
        tool_call_id: 'call-del',
        permission_mode: 'workspace_write',
        tool_id: 'delete_file',
        arguments: { path: 'deleteme.txt' },
      })
    )
    await new Promise(resolve => setTimeout(resolve, 10))
    const pending = bridge.listPending('cat-1')
    expect(pending).toHaveLength(1)
    expect(pending[0].tool_name).toBe('delete_file')

    bridge.decideApproval({ approval_id: pending[0].approval_id, decision: 'reject' })
    const delRes = await deletePromise
    expect(delRes.status).toBe('denied')
    expect(delRes.error?.code).toBe('approval_not_approved')
    expect(fs.existsSync(path.join(workspaceDir, 'deleteme.txt'))).toBe(true)
    bridge.dispose()
  })

  it('redacts secrets in args_preview and cancels pending approvals for a run', async () => {
    const preview = buildArgsPreview('write_file', {
      path: 'secret.env',
      content: 'Authorization: Bearer secret_token_12345 sk-ant-1234567890',
    })
    expect(preview).not.toContain('secret_token_12345')
    expect(preview).not.toContain('sk-ant-1234567890')

    const bridge = new CatsApprovalBridge({ storePath: asksPath() })
    const p1 = bridge.requestApproval({
      run_id: 'run-cancel',
      cat_id: 'cat-1',
      tool_call_id: 'c1',
      tool_name: 'write_file',
      normalized_args_hash: 'h1',
      workspace_path: workspaceDir,
      permission_mode: 'controlled',
      args_preview: 'path=a.txt',
    })
    expect(bridge.listPending('cat-1')).toHaveLength(1)
    const cancelled = bridge.cancelRunApprovals('run-cancel')
    expect(cancelled).toBe(1)
    expect(bridge.listPending('cat-1')).toHaveLength(0)
    const settled = await p1
    expect(settled.status).toBe('cancelled')
    expect(settled.resolved_by).toBe('cancel_run')
    expect(settled.cancel_reason).toBe('run_cancelled')
    expect(typeof settled.resolved_at).toBe('number')
    const persisted = readStoreFile()
    expect(persisted.version).toBe(CATS_APPROVAL_STORE_VERSION)
    expect(persisted.entries).toHaveLength(1)
    expect(persisted.entries[0].status).toBe('cancelled')
    expect(persisted.entries[0].resolved_by).toBe('cancel_run')
    expect(persisted.entries[0].cancel_reason).toBe('run_cancelled')
    bridge.dispose()
  })

  it('cancels a pending ask as cancelled (not rejected), resolves the waiter, and cannot be overwritten by late decide', async () => {
    const store = new CatsApprovalStore(asksPath())
    const putSpy = vi.spyOn(store, 'put')
    const events: Array<{ pending: number; updated?: string }> = []
    const bridge = new CatsApprovalBridge({
      store,
      defaultTimeoutMs: 60_000,
      onUpdated: evt => events.push({ pending: evt.pending.length, updated: evt.updated?.status }),
    })
    let settleCount = 0
    const approvalPromise = bridge.requestApproval(approvalParams()).then(record => {
      settleCount += 1
      return record
    })
    const [pending] = bridge.listPending('cat-1')
    expect(pending).toBeDefined()
    expect(putSpy).toHaveBeenCalledTimes(1)

    const cancelled = bridge.cancelApproval(pending.approval_id, 'user')
    expect(cancelled?.status).toBe('cancelled')
    expect(cancelled?.resolved_by).toBe('user')
    expect(cancelled?.cancel_reason).toBe('user')
    expect(typeof cancelled?.resolved_at).toBe('number')
    expect(isTerminalApprovalStatus('cancelled')).toBe(true)
    const settled = await approvalPromise
    expect(settled.status).toBe('cancelled')
    expect(settled.cancel_reason).toBe('user')
    expect(settleCount).toBe(1)
    expect(bridge.listPending('cat-1')).toHaveLength(0)
    expect(putSpy).toHaveBeenCalledTimes(2)
    expect(events).toHaveLength(2)
    expect(events[1]).toEqual({ pending: 0, updated: 'cancelled' })

    // 重复取消 + 终态后 decide 均为幂等返回当前终态，不重写盘、不重复 emit/settle。
    const again = bridge.cancelApproval(pending.approval_id, 'user')
    const lateApprove = bridge.decideApproval({ approval_id: pending.approval_id, decision: 'approve' })
    const lateReject = bridge.decideApproval({ approval_id: pending.approval_id, decision: 'reject' })
    expect(again?.status).toBe('cancelled')
    expect(lateApprove?.status).toBe('cancelled')
    expect(lateReject?.status).toBe('cancelled')
    expect(lateApprove?.resolved_at).toBe(cancelled?.resolved_at)
    expect(putSpy).toHaveBeenCalledTimes(2)
    expect(events).toHaveLength(2)
    expect(settleCount).toBe(1)

    const persisted = readStoreFile().entries[0]
    expect(persisted).toMatchObject({
      approval_id: pending.approval_id,
      status: 'cancelled',
      resolved_by: 'user',
      cancel_reason: 'user',
      resolved_at: cancelled?.resolved_at,
    })
    expect(persisted.expired_reason).toBeUndefined()

    const verify = bridge.verifyAndConsume(pending.approval_id, expectedFor(pending))
    expect(verify.ok).toBe(false)
    if (!verify.ok) {
      expect(verify.code).toBe('approval_not_approved')
      expect(verify.reason).toContain('cancelled')
    }

    // 重启后 cancelled 持久保留，不因重启被改成 expired/interrupted。
    const restarted = new CatsApprovalBridge({ storePath: asksPath() })
    expect(restarted.listPending()).toHaveLength(0)
    expect(restarted.get(pending.approval_id)?.status).toBe('cancelled')
    expect(restarted.get(pending.approval_id)?.cancel_reason).toBe('user')
    const verifyStored = restarted.verifyAndConsume(pending.approval_id, expectedFor(pending))
    expect(verifyStored.ok).toBe(false)
    if (!verifyStored.ok) {
      expect(verifyStored.code).toBe('approval_not_approved')
      expect(verifyStored.reason).toContain('cancelled')
    }
    expect(restarted.decideApproval({ approval_id: pending.approval_id, decision: 'approve' })?.status).toBe(
      'cancelled'
    )
    restarted.dispose()

    putSpy.mockRestore()
    bridge.dispose()
  })

  it('never overwrites an approved/rejected terminal record via cancelApproval and records shutdown actor reason', async () => {
    const bridge = new CatsApprovalBridge({ storePath: asksPath(), defaultTimeoutMs: 60_000 })
    const approvedPromise = bridge.requestApproval(
      approvalParams({ tool_call_id: 'call-approved-terminal', run_id: 'run-terminal-1' })
    )
    const rejectedPromise = bridge.requestApproval(
      approvalParams({ tool_call_id: 'call-rejected-terminal', run_id: 'run-terminal-2' })
    )
    const shutdownPromise = bridge.requestApproval(
      approvalParams({ tool_call_id: 'call-shutdown', run_id: 'run-terminal-3' })
    )
    const pending = bridge.listPending('cat-1')
    const approvedPending = pending.find(p => p.tool_call_id === 'call-approved-terminal')!
    const rejectedPending = pending.find(p => p.tool_call_id === 'call-rejected-terminal')!
    const shutdownPending = pending.find(p => p.tool_call_id === 'call-shutdown')!

    const approved = bridge.decideApproval({
      approval_id: approvedPending.approval_id,
      decision: 'approve',
    })
    const rejected = bridge.decideApproval({
      approval_id: rejectedPending.approval_id,
      decision: 'reject',
    })
    expect(approved?.status).toBe('approved')
    expect(rejected?.status).toBe('rejected')

    const cancelledApproved = bridge.cancelApproval(approvedPending.approval_id, 'user')
    const cancelledRejected = bridge.cancelApproval(rejectedPending.approval_id, 'run')
    expect(cancelledApproved?.status).toBe('approved')
    expect(cancelledApproved?.resolved_at).toBe(approved?.resolved_at)
    expect(cancelledApproved?.cancel_reason).toBeUndefined()
    expect(cancelledRejected?.status).toBe('rejected')
    expect(cancelledRejected?.resolved_at).toBe(rejected?.resolved_at)
    expect(cancelledRejected?.cancel_reason).toBeUndefined()

    const shutdownCancelled = bridge.cancelApproval(shutdownPending.approval_id, 'shutdown')
    expect(shutdownCancelled?.status).toBe('cancelled')
    expect(shutdownCancelled?.resolved_by).toBe('shutdown')
    expect(shutdownCancelled?.cancel_reason).toBe('shutdown')
    expect((await shutdownPromise).status).toBe('cancelled')
    expect((await approvedPromise).status).toBe('approved')
    expect((await rejectedPromise).status).toBe('rejected')

    const persistedById = new Map(readStoreFile().entries.map(e => [e.approval_id as string, e]))
    expect(persistedById.get(approvedPending.approval_id)?.status).toBe('approved')
    expect(persistedById.get(rejectedPending.approval_id)?.status).toBe('rejected')
    expect(persistedById.get(shutdownPending.approval_id)).toMatchObject({
      status: 'cancelled',
      resolved_by: 'shutdown',
      cancel_reason: 'shutdown',
    })
    bridge.dispose()
  })

  it('fails closed when persisting cancellation fails: cancelApproval throws, record stays pending, waiter not settled', async () => {
    const storeErrors: Array<{ operation: string; approvalId?: string }> = []
    const bridge = new CatsApprovalBridge({
      storePath: asksPath(),
      defaultTimeoutMs: 60_000,
      onStoreError: (_error, context) => storeErrors.push(context),
    })
    let settleCount = 0
    const approvalPromise = bridge.requestApproval(approvalParams()).then(record => {
      settleCount += 1
      return record
    })
    const [pending] = bridge.listPending('cat-1')

    fs.rmSync(asksPath(), { force: true })
    fs.mkdirSync(asksPath(), { recursive: true })

    expect(() => bridge.cancelApproval(pending.approval_id, 'user')).toThrow(
      /approval store|persist|failed/i
    )
    expect(storeErrors.some(e => e.operation === 'cancel')).toBe(true)
    await Promise.resolve()
    expect(settleCount).toBe(0)
    expect(bridge.get(pending.approval_id)?.status).toBe('pending')
    expect(bridge.get(pending.approval_id)?.cancel_reason).toBeUndefined()
    expect(bridge.listPending().map(p => p.approval_id)).toEqual([pending.approval_id])

    fs.rmSync(asksPath(), { recursive: true, force: true })
    bridge.dispose()
    const settled = await approvalPromise
    expect(settled.status).toBe('expired')
    expect(settled.expired_reason).toBe('interrupted')
  })

  it('clones tool_args and preserves approved updated_input through verifyAndConsume', async () => {
    const bridge = new CatsApprovalBridge({ storePath: asksPath() })
    const questions = [
      {
        question: 'Which environment?',
        header: 'Env',
        options: [
          { label: 'Staging', description: 'Stage environment' },
          { label: 'Prod', description: 'Production environment' },
        ],
        multiSelect: false,
      },
    ]
    const toolArgs: Record<string, unknown> = { questions }
    const toolArgsSnapshot = JSON.parse(JSON.stringify(toolArgs))

    const approvalPromise = bridge.requestApproval({
      run_id: 'run-ask',
      cat_id: 'cat-1',
      tool_call_id: 'call-ask',
      tool_name: 'AskUserQuestion',
      normalized_args_hash: computeArgsHash(toolArgs),
      workspace_path: fs.realpathSync(workspaceDir),
      permission_mode: 'controlled',
      args_preview: buildArgsPreview('AskUserQuestion', toolArgs),
      tool_args: toolArgs,
    })

    const [pending] = bridge.listPending('cat-1')
    expect(pending.tool_name).toBe('AskUserQuestion')
    expect(pending.tool_args).toEqual(toolArgsSnapshot)
    expect(pending.tool_args).not.toBe(toolArgs)
    expect(pending.tool_args?.questions).not.toBe(questions)

    // Mutating the caller-owned structures must not alter the stored record.
    questions[0].question = 'MUTATED'
    toolArgs.questions = []
    expect(bridge.listPending('cat-1')[0].tool_args).toEqual(toolArgsSnapshot)

    const updatedInput = {
      answers: { 'Which environment?': 'Staging' },
      annotations: { reason: 'use staging' },
    }
    const updatedInputSnapshot = JSON.parse(JSON.stringify(updatedInput))
    const decided = bridge.decideApproval({
      approval_id: pending.approval_id,
      decision: 'approve',
      updated_input: updatedInput,
    })
    expect(decided?.status).toBe('approved')
    expect(decided?.updated_input).toEqual(updatedInputSnapshot)
    expect(decided?.updated_input).not.toBe(updatedInput)
    expect(decided?.updated_input?.answers).not.toBe(updatedInput.answers)

    // Mutate the caller-owned updated_input after decide; the stored copy remains intact.
    updatedInput.answers['Which environment?'] = 'Prod'
    const settled = await approvalPromise
    expect(settled.status).toBe('approved')
    expect(settled.tool_args).toEqual(toolArgsSnapshot)
    expect(settled.updated_input).toEqual(updatedInputSnapshot)

    const verified = bridge.verifyAndConsume(pending.approval_id, {
      run_id: 'run-ask',
      cat_id: 'cat-1',
      tool_call_id: 'call-ask',
      tool_name: 'AskUserQuestion',
      normalized_args_hash: pending.normalized_args_hash,
      workspace_path: pending.workspace_path,
      permission_mode: 'controlled',
    })
    expect(verified.ok).toBe(true)
    if (verified.ok) {
      expect(verified.approval.status).toBe('consumed')
      expect(verified.approval.tool_args).toEqual(toolArgsSnapshot)
      expect(verified.approval.updated_input).toEqual(updatedInputSnapshot)
    }
    bridge.dispose()
  })

  it('does not persist updated_input when an approval is rejected', async () => {
    const bridge = new CatsApprovalBridge({ storePath: asksPath() })
    const approvalPromise = bridge.requestApproval({
      run_id: 'run-ask-reject',
      cat_id: 'cat-1',
      tool_call_id: 'call-ask-reject',
      tool_name: 'AskUserQuestion',
      normalized_args_hash: computeArgsHash({ questions: [{ question: 'Continue?' }] }),
      workspace_path: fs.realpathSync(workspaceDir),
      permission_mode: 'controlled',
      args_preview: '{"questions":[{"question":"Continue?"}]}',
      tool_args: { questions: [{ question: 'Continue?' }] },
    })

    const [pending] = bridge.listPending('cat-1')
    const rejected = bridge.decideApproval({
      approval_id: pending.approval_id,
      decision: 'reject',
      updated_input: { answers: { 'Continue?': 'yes' } },
    })
    expect(rejected?.status).toBe('rejected')
    expect(rejected?.updated_input).toBeUndefined()

    const settled = await approvalPromise
    expect(settled.status).toBe('rejected')
    expect(settled.updated_input).toBeUndefined()

    const verified = bridge.verifyAndConsume(pending.approval_id, {
      run_id: 'run-ask-reject',
      cat_id: 'cat-1',
      tool_call_id: 'call-ask-reject',
      tool_name: 'AskUserQuestion',
      normalized_args_hash: pending.normalized_args_hash,
      workspace_path: pending.workspace_path,
      permission_mode: 'controlled',
    })
    expect(verified.ok).toBe(false)
    if (!verified.ok) {
      expect(verified.code).toBe('approval_not_approved')
    }
    bridge.dispose()
  })

  it('F11/F2-03: decideApproval ignores a renderer-supplied cancel_run actor and never mislabels rejected as cancelled', async () => {
    const bridge = new CatsApprovalBridge({ storePath: asksPath() })
    const approvalPromise = bridge.requestApproval(
      approvalParams({ run_id: 'run-f2-03', tool_call_id: 'call-f2-03' })
    )
    const [pending] = bridge.listPending('cat-1')
    const rejected = bridge.decideApproval({
      approval_id: pending.approval_id,
      decision: 'reject',
      resolved_by: 'cancel_run',
    })
    expect(rejected?.status).toBe('rejected')
    expect(rejected?.resolved_by).toBe('user')
    expect(rejected?.cancel_reason).toBeUndefined()

    const settled = await approvalPromise
    expect(settled.status).toBe('rejected')
    expect(settled.resolved_by).toBe('user')
    expect(settled.cancel_reason).toBeUndefined()
    const persisted = readStoreFile().entries.find(entry => entry.approval_id === pending.approval_id)
    expect(persisted).toMatchObject({ status: 'rejected', resolved_by: 'user' })
    expect(persisted?.cancel_reason).toBeUndefined()
    bridge.dispose()
  })

  it('evaluates AskUserQuestion as allowed with approval required in all supported modes and fails closed otherwise', () => {
    const policy = new CatsPermissionPolicy()
    for (const mode of ['read_only', 'controlled', 'workspace_write'] as const) {
      expect(policy.evaluate(mode, 'AskUserQuestion')).toEqual({
        allowed: true,
        requiresApproval: true,
      })
    }
    for (const mode of ['denied', 'unknown', '']) {
      expect(policy.evaluate(mode, 'AskUserQuestion').allowed).toBe(false)
    }
  })

  it('persists answered (approved) vs delivered (consumed) separately across the approval lifecycle', async () => {
    const bridge = new CatsApprovalBridge({ storePath: asksPath() })
    const approvalPromise = bridge.requestApproval(approvalParams())

    const [pending] = bridge.listPending('cat-1')
    expect(pending.status).toBe('pending')
    expect(readStoreFile().entries[0]).toMatchObject({
      approval_id: pending.approval_id,
      status: 'pending',
    })
    expect(readStoreFile().entries[0].resolved_at).toBeUndefined()

    const approved = bridge.decideApproval({
      approval_id: pending.approval_id,
      decision: 'approve',
      updated_input: { answers: { 'proceed?': 'yes' } },
    })
    expect(approved?.status).toBe('approved')
    expect(approved?.resolved_by).toBe('user')
    expect(typeof approved?.resolved_at).toBe('number')
    expect(approved?.consumed_at).toBeUndefined()

    // 已答 ≠ 已投递：approved 已落盘，但 consumed 尚未发生。
    const afterApprove = readStoreFile().entries[0]
    expect(afterApprove.status).toBe('approved')
    expect(afterApprove.resolved_at).toBe(approved?.resolved_at)
    expect(afterApprove.resolved_by).toBe('user')
    expect(afterApprove.consumed_at).toBeUndefined()
    expect(afterApprove.updated_input).toEqual({ answers: { 'proceed?': 'yes' } })

    const settled = await approvalPromise
    expect(settled.status).toBe('approved')

    const verified = bridge.verifyAndConsume(pending.approval_id, expectedFor(pending))
    expect(verified.ok).toBe(true)
    const afterConsume = readStoreFile().entries[0]
    expect(afterConsume.status).toBe('consumed')
    expect(afterConsume.resolved_at).toBe(approved?.resolved_at)
    expect(afterConsume.consumed_at).toBe(verified.ok ? verified.approval.consumed_at : undefined)
    expect(typeof afterConsume.consumed_at).toBe('number')
    expect(afterConsume.consumed_at as number).toBeGreaterThanOrEqual(
      afterConsume.resolved_at as number
    )

    // 新实例只读历史：consumed 不会变成可再次投递。
    const reader = new CatsApprovalBridge({ storePath: asksPath() })
    expect(reader.listPending()).toHaveLength(0)
    expect(reader.get(pending.approval_id)?.status).toBe('consumed')
    const replay = reader.verifyAndConsume(pending.approval_id, expectedFor(pending))
    expect(replay.ok).toBe(false)
    if (!replay.ok) expect(replay.code).toBe('approval_replayed')

    bridge.dispose()
    reader.dispose()
  })

  it('marks leftover pending and approved-but-undelivered asks as expired/interrupted on restart and never auto-allows', async () => {
    const bridge1 = new CatsApprovalBridge({
      storePath: asksPath(),
      defaultTimeoutMs: 60_000,
    })
    const pendingPromise = bridge1.requestApproval(
      approvalParams({ tool_call_id: 'call-pending', run_id: 'run-crash' })
    )
    const approvedPromise = bridge1.requestApproval(
      approvalParams({ tool_call_id: 'call-approved', run_id: 'run-crash' })
    )
    const [p1, p2] = bridge1.listPending('cat-1')
    expect(p1.tool_call_id).toBe('call-pending')
    expect(p2.tool_call_id).toBe('call-approved')

    // 第二个 ask 已答（approved）但尚未投递（verifyAndConsume）。
    const decided = bridge1.decideApproval({ approval_id: p2.approval_id, decision: 'approve' })
    expect(decided?.status).toBe('approved')
    const settledApproved = await approvedPromise
    expect(settledApproved.status).toBe('approved')
    expect(readStoreFile().entries.map(e => e.status).sort()).toEqual(['approved', 'pending'])

    // 模拟主进程崩溃后重启：不调用 bridge1.dispose()，直接构造新实例加载同一 store。
    const bridge2 = new CatsApprovalBridge({ storePath: asksPath() })
    expect(bridge2.listPending()).toHaveLength(0)
    const recovered = bridge2.list()
    expect(recovered).toHaveLength(2)
    for (const entry of recovered) {
      expect(entry.status).toBe('expired')
      expect(entry.expired_reason).toBe('interrupted')
      expect(entry.resolved_by).toBe('restart')
      expect(typeof entry.resolved_at).toBe('number')
      expect(entry.consumed_at).toBeUndefined()
    }

    // 落盘结果：没有任何 approved/pending 幸存，也没有被机械改写成 approve/deny 结果。
    const onDisk = readStoreFile()
    expect(onDisk.version).toBe(CATS_APPROVAL_STORE_VERSION)
    expect(onDisk.entries).toHaveLength(2)
    for (const entry of onDisk.entries) {
      expect(entry.status).toBe('expired')
      expect(entry.expired_reason).toBe('interrupted')
      expect(entry.resolved_by).toBe('restart')
    }

    // 旧 pending：listPending 不可见，只读 list/get 可见 expired；verify/decide 都不会放行。
    expect(bridge2.get(p1.approval_id)?.status).toBe('expired')
    expect(bridge2.get(p2.approval_id)?.status).toBe('expired')
    const verifyOldPending = bridge2.verifyAndConsume(p1.approval_id, expectedFor(p1))
    expect(verifyOldPending.ok).toBe(false)
    if (!verifyOldPending.ok) expect(verifyOldPending.code).toBe('approval_expired')
    const verifyOldApproved = bridge2.verifyAndConsume(p2.approval_id, expectedFor(p2))
    expect(verifyOldApproved.ok).toBe(false)
    if (!verifyOldApproved.ok) expect(verifyOldApproved.code).toBe('approval_expired')
    const lateApprove = bridge2.decideApproval({
      approval_id: p1.approval_id,
      decision: 'approve',
    })
    expect(lateApprove?.status).toBe('expired')
    expect(readStoreFile().entries.every(e => e.status === 'expired')).toBe(true)

    // 再重启一次：已是 expired 的条目不被重写（resolved_at/resolved_by 保持不变）。
    const snapshot = bridge2.list()
    const bridge3 = new CatsApprovalBridge({ storePath: asksPath() })
    expect(bridge3.list()).toEqual(snapshot)
    expect(bridge3.listPending()).toHaveLength(0)

    // 清理：释放 bridge1 的 unref 定时器并兑现遗留 promise（此时才落盘 expired/dispose，断言已全部完成）。
    bridge3.dispose()
    bridge2.dispose()
    bridge1.dispose()
    const lateSettled = await pendingPromise
    expect(lateSettled.status).toBe('expired')
  })

  it('treats repeated resolve as idempotent: no extra writes, events, or promise settles', async () => {
    const store = new CatsApprovalStore(asksPath())
    const putSpy = vi.spyOn(store, 'put')
    const events: Array<{ pending: number; updated?: string }> = []
    const bridge = new CatsApprovalBridge({
      store,
      defaultTimeoutMs: 60_000,
      onUpdated: evt => events.push({ pending: evt.pending.length, updated: evt.updated?.status }),
    })
    let settleCount = 0
    const approvalPromise = bridge.requestApproval(approvalParams()).then(record => {
      settleCount += 1
      return record
    })
    expect(putSpy).toHaveBeenCalledTimes(1)
    const [pending] = bridge.listPending('cat-1')

    const first = bridge.decideApproval({ approval_id: pending.approval_id, decision: 'approve' })
    const settled = await approvalPromise
    expect(first?.status).toBe('approved')
    expect(settled.status).toBe('approved')
    expect(putSpy).toHaveBeenCalledTimes(2)
    expect(events).toHaveLength(2)
    const fileAfterFirstResolve = readStoreFile()

    // 重复 resolve（同决策/反决策）均不重写盘、不重发事件、不重复 settle。
    const second = bridge.decideApproval({ approval_id: pending.approval_id, decision: 'approve' })
    const conflicting = bridge.decideApproval({
      approval_id: pending.approval_id,
      decision: 'reject',
    })
    await Promise.resolve()
    expect(second?.status).toBe('approved')
    expect(conflicting?.status).toBe('approved')
    expect(conflicting?.resolved_at).toBe(first?.resolved_at)
    expect(conflicting?.resolved_by).toBe('user')
    expect(putSpy).toHaveBeenCalledTimes(2)
    expect(events).toHaveLength(2)
    expect(settleCount).toBe(1)
    expect(readStoreFile()).toEqual(fileAfterFirstResolve)

    putSpy.mockRestore()
    bridge.dispose()
  })

  it('persists timeout as expired (timeout) and never auto-allows afterwards', async () => {
    const bridge = new CatsApprovalBridge({ storePath: asksPath(), defaultTimeoutMs: 25 })
    const approvalPromise = bridge.requestApproval(approvalParams())
    const [pending] = bridge.listPending('cat-1')
    const settled = await approvalPromise
    expect(settled.status).toBe('expired')
    expect(settled.expired_reason).toBe('timeout')
    expect(settled.resolved_by).toBe('timeout')
    expect(typeof settled.resolved_at).toBe('number')

    const onDisk = readStoreFile().entries[0]
    expect(onDisk.status).toBe('expired')
    expect(onDisk.expired_reason).toBe('timeout')
    expect(onDisk.resolved_by).toBe('timeout')
    expect(bridge.listPending()).toHaveLength(0)
    expect(bridge.list()).toHaveLength(1)

    const verified = bridge.verifyAndConsume(pending.approval_id, expectedFor(pending))
    expect(verified.ok).toBe(false)
    if (!verified.ok) expect(verified.code).toBe('approval_expired')
    const lateDecide = bridge.decideApproval({
      approval_id: pending.approval_id,
      decision: 'approve',
    })
    expect(lateDecide?.status).toBe('expired')
    expect(bridge.cancelApproval(pending.approval_id)?.status).toBe('expired')
    expect(readStoreFile().entries[0].status).toBe('expired')
    expect(readStoreFile().entries[0].expired_reason).toBe('timeout')
    bridge.dispose()
  })

  it('dispose persists unanswered in-flight asks as interrupted rather than fabricating a rejection', async () => {
    const bridge = new CatsApprovalBridge({ storePath: asksPath(), defaultTimeoutMs: 60_000 })
    const approvalPromise = bridge.requestApproval(approvalParams())
    const [pending] = bridge.listPending('cat-1')
    bridge.dispose()
    const settled = await approvalPromise
    expect(settled.status).toBe('expired')
    expect(settled.expired_reason).toBe('interrupted')
    expect(settled.resolved_by).toBe('dispose')
    expect(readStoreFile().entries[0]).toMatchObject({
      approval_id: pending.approval_id,
      status: 'expired',
      expired_reason: 'interrupted',
      resolved_by: 'dispose',
    })

    // 重启后只读可见，保持 dispose 时的审计字段不被覆盖。
    const restarted = new CatsApprovalBridge({ storePath: asksPath() })
    expect(restarted.listPending()).toHaveLength(0)
    const history = restarted.get(pending.approval_id)
    expect(history?.status).toBe('expired')
    expect(history?.resolved_by).toBe('dispose')
    expect(history?.expired_reason).toBe('interrupted')
    restarted.dispose()
  })

  it('fails closed when the store rejects the initial put: requestApproval rejects and nothing is registered', async () => {
    const parentIsFile = path.join(tempRoot, 'not-a-directory')
    fs.writeFileSync(parentIsFile, 'blocker', 'utf8')
    const storeErrors: Array<{ operation: string; approvalId?: string }> = []
    const bridge = new CatsApprovalBridge({
      storePath: path.join(parentIsFile, 'asks.json'),
      onStoreError: (_error, context) => storeErrors.push(context),
    })

    await expect(bridge.requestApproval(approvalParams())).rejects.toThrow(/approval store|persist/i)
    expect(bridge.listPending()).toHaveLength(0)
    expect(bridge.list()).toHaveLength(0)
    expect(storeErrors.some(e => e.operation === 'put')).toBe(true)
    expect(bridge.decideApproval({ approval_id: 'approval_missing', decision: 'approve' })).toBeNull()
    bridge.dispose()
  })

  it('fails closed when persisting a decision fails: decideApproval throws, record stays pending and is never allowed', async () => {
    const storeErrors: Array<{ operation: string; approvalId?: string }> = []
    const bridge = new CatsApprovalBridge({
      storePath: asksPath(),
      defaultTimeoutMs: 60_000,
      onStoreError: (_error, context) => storeErrors.push(context),
    })
    const approvalPromise = bridge.requestApproval(approvalParams())
    const [pending] = bridge.listPending('cat-1')
    expect(pending).toBeDefined()
    expect(fs.existsSync(asksPath())).toBe(true)

    // 破坏落盘路径：删掉文件并在原路径放一个同名目录，让 rename(tmp -> asks.json) 必然失败。
    fs.rmSync(asksPath(), { force: true })
    fs.mkdirSync(asksPath(), { recursive: true })

    expect(() =>
      bridge.decideApproval({ approval_id: pending.approval_id, decision: 'approve' })
    ).toThrow(/approval store|persist|failed/i)
    expect(storeErrors.some(e => e.operation === 'decide')).toBe(true)
    // 内存仍为 pending：不可被 verify 放行，listPending 仍能看到。
    expect(bridge.listPending().map(p => p.approval_id)).toEqual([pending.approval_id])
    expect(bridge.get(pending.approval_id)?.status).toBe('pending')
    const verified = bridge.verifyAndConsume(pending.approval_id, expectedFor(pending))
    expect(verified.ok).toBe(false)
    if (!verified.ok) expect(verified.code).toBe('approval_not_approved')

    // 恢复可写后 dispose 落盘 expired/interrupted 并兑现 promise（不会变成 approved）。
    fs.rmSync(asksPath(), { recursive: true, force: true })
    bridge.dispose()
    const settled = await approvalPromise
    expect(settled.status).toBe('expired')
    expect(settled.expired_reason).toBe('interrupted')
    expect(readStoreFile().entries[0].status).toBe('expired')
  })

  it('fails closed when persisting delivery (consumed) fails: verifyAndConsume denies and keeps approved-undelivered', async () => {
    const storeErrors: Array<{ operation: string; approvalId?: string }> = []
    const bridge = new CatsApprovalBridge({
      storePath: asksPath(),
      defaultTimeoutMs: 60_000,
      onStoreError: (_error, context) => storeErrors.push(context),
    })
    const approvalPromise = bridge.requestApproval(approvalParams())
    const [pending] = bridge.listPending('cat-1')
    bridge.decideApproval({ approval_id: pending.approval_id, decision: 'approve' })
    await approvalPromise

    fs.rmSync(asksPath(), { force: true })
    fs.mkdirSync(asksPath(), { recursive: true })
    const denied = bridge.verifyAndConsume(pending.approval_id, expectedFor(pending))
    expect(denied.ok).toBe(false)
    if (!denied.ok) expect(denied.code).toBe('approval_store_write_failed')
    expect(storeErrors.some(e => e.operation === 'consume')).toBe(true)
    // 内存仍是 approved（已答未投递），磁盘未记录 consumed。
    expect(bridge.get(pending.approval_id)?.status).toBe('approved')
    expect(bridge.get(pending.approval_id)?.consumed_at).toBeUndefined()

    // 恢复可写：同一 approval_id 才能完成投递并落盘 consumed。
    fs.rmSync(asksPath(), { recursive: true, force: true })
    const delivered = bridge.verifyAndConsume(pending.approval_id, expectedFor(pending))
    expect(delivered.ok).toBe(true)
    expect(readStoreFile().entries[0].status).toBe('consumed')
    expect(typeof readStoreFile().entries[0].consumed_at).toBe('number')
    bridge.dispose()
  })
})

describe('CatsApprovalBridge P0D WP4: answered_undelivered / metadata / T30 / T31', () => {
  let tempRoot: string
  let workspaceDir: string
  const asksPath = (): string => path.join(tempRoot, 'cats', 'asks.json')
  const readStoreFile = (): PersistedStoreFile =>
    JSON.parse(fs.readFileSync(asksPath(), 'utf8')) as PersistedStoreFile
  const approvalParams = (overrides: Partial<RequestApprovalParams> = {}): RequestApprovalParams => ({
    run_id: 'run-wp4',
    cat_id: 'cat-1',
    tool_call_id: 'call-wp4',
    tool_name: 'Write',
    normalized_args_hash: computeArgsHash({ path: 'a.txt', content: 'hello' }),
    workspace_path: fs.realpathSync(workspaceDir),
    permission_mode: 'workspace_write',
    args_preview: 'path=a.txt (5 bytes)',
    ...overrides,
  })
  const expectedFor = (record: {
    run_id: string
    cat_id: string
    tool_call_id: string
    tool_name: string
    normalized_args_hash: string
    workspace_path: string
    permission_mode: string
  }) => ({
    run_id: record.run_id,
    cat_id: record.cat_id,
    tool_call_id: record.tool_call_id,
    tool_name: record.tool_name,
    normalized_args_hash: record.normalized_args_hash,
    workspace_path: record.workspace_path,
    permission_mode: record.permission_mode,
  })

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(resolveTestTempBase(), 'cats-approval-wp4-'))
    workspaceDir = path.join(tempRoot, 'workspace')
    fs.mkdirSync(workspaceDir, { recursive: true })
  })

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })

  it('T30: approve then inject clock past expires_at -> verifyAndConsume rejects timeout and emits answered_undelivered', async () => {
    let now = 2_000_000
    const observations: Array<Record<string, unknown>> = []
    const bridge = new CatsApprovalBridge({
      storePath: asksPath(),
      nowFn: () => now,
      defaultTimeoutMs: 60_000,
      onObservation: event => observations.push(event as unknown as Record<string, unknown>),
    })
    const promise = bridge.requestApproval(
      approvalParams({
        session_id: 'cats:cat-1:7',
        acts_for: 'member:m1',
        requested_mode: 'full-access',
      })
    )
    const [pending] = bridge.listPending('cat-1')
    expect(pending).toMatchObject({
      permission_mode: 'workspace_write',
      session_id: 'cats:cat-1:7',
      acts_for: 'member:m1',
      requested_mode: 'full-access',
    })
    const decided = bridge.decideApproval({ approval_id: pending.approval_id, decision: 'approve' })
    expect(decided?.status).toBe('approved')
    await promise
    expect(observations).toHaveLength(0)

    // Inject clock strictly past expires_at.
    now = pending.expires_at + 1
    const result = bridge.verifyAndConsume(pending.approval_id, expectedFor(pending))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('approval_expired')

    const after = bridge.get(pending.approval_id)
    expect(after).toMatchObject({
      status: 'expired',
      expired_reason: 'timeout',
      resolved_by: 'timeout',
    })
    expect(after?.consumed_at).toBeUndefined()
    expect(after?.session_id).toBe('cats:cat-1:7')
    expect(after?.acts_for).toBe('member:m1')
    expect(after?.requested_mode).toBe('full-access')
    expect(readStoreFile().entries[0]).toMatchObject({
      status: 'expired',
      expired_reason: 'timeout',
    })
    expect(readStoreFile().entries[0].consumed_at).toBeUndefined()
    expect(observations).toHaveLength(1)
    expect(observations[0]).toMatchObject({
      type: 'answered_undelivered',
      reason: 'delivery_timeout',
      status: 'expired',
      expired_reason: 'timeout',
      consumed: false,
      approval_id: pending.approval_id,
      session_id: 'cats:cat-1:7',
      acts_for: 'member:m1',
      requested_mode: 'full-access',
      permission_mode: 'workspace_write',
    })
    // A late retry still cannot consume or execute.
    const retry = bridge.verifyAndConsume(pending.approval_id, expectedFor(pending))
    expect(retry.ok).toBe(false)
    if (!retry.ok) expect(retry.code).toBe('approval_expired')
    bridge.dispose()
  })

  it('auto-expires an approved-but-undelivered ask at expires_at and never consumes it', async () => {
    const observations: Array<Record<string, unknown>> = []
    const bridge = new CatsApprovalBridge({
      storePath: asksPath(),
      defaultTimeoutMs: 30,
      onObservation: event => observations.push(event as unknown as Record<string, unknown>),
    })
    const promise = bridge.requestApproval(approvalParams())
    const [pending] = bridge.listPending('cat-1')
    bridge.decideApproval({ approval_id: pending.approval_id, decision: 'approve' })
    await promise

    const deadline = Date.now() + 1_500
    while (bridge.get(pending.approval_id)?.status !== 'expired' && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    const after = bridge.get(pending.approval_id)
    expect(after).toMatchObject({
      status: 'expired',
      expired_reason: 'timeout',
      resolved_by: 'timeout',
    })
    expect(after?.consumed_at).toBeUndefined()
    expect(observations.some(e => e.type === 'answered_undelivered' && e.reason === 'delivery_timeout')).toBe(true)
    expect(bridge.verifyAndConsume(pending.approval_id, expectedFor(pending))).toMatchObject({
      ok: false,
      code: 'approval_expired',
    })
    bridge.dispose()
  })

  it('reportApprovalDeliveryFailure emits answered_undelivered, keeps approved, blocks consume without writing disk', async () => {
    const observations: Array<Record<string, unknown>> = []
    const bridge = new CatsApprovalBridge({
      storePath: asksPath(),
      defaultTimeoutMs: 60_000,
      onObservation: event => observations.push(event as unknown as Record<string, unknown>),
    })
    const promise = bridge.requestApproval(
      approvalParams({ session_id: 'cats:cat-1:1', acts_for: 'owner', requested_mode: 'accept-edits' })
    )
    const [pending] = bridge.listPending('cat-1')
    bridge.decideApproval({ approval_id: pending.approval_id, decision: 'approve' })
    await promise
    const diskBefore = fs.readFileSync(asksPath(), 'utf8')

    const event = bridge.reportApprovalDeliveryFailure(pending.approval_id, {
      error: new Error('relay failed: Authorization: Bearer superSecretRelayValue at C:\\Users\\alice\\secret.txt'),
    })
    expect(event).toMatchObject({
      type: 'answered_undelivered',
      reason: 'redelivery_failed',
      status: 'approved',
      consumed: false,
      approval_id: pending.approval_id,
      session_id: 'cats:cat-1:1',
      acts_for: 'owner',
      requested_mode: 'accept-edits',
    })
    expect(event?.detail).toBeTruthy()
    expect(event?.detail).not.toContain('superSecretRelayValue')
    expect(event?.detail).not.toContain('alice')
    expect(event?.detail).not.toContain('C:\\Users')

    // No state/disk mutation; still approved without consumed_at.
    expect(fs.readFileSync(asksPath(), 'utf8')).toBe(diskBefore)
    const after = bridge.get(pending.approval_id)
    expect(after?.status).toBe('approved')
    expect(after?.consumed_at).toBeUndefined()
    // Duplicate report is deduplicated (one observational transition).
    expect(bridge.reportApprovalDeliveryFailure(pending.approval_id, { error: 'again' })).toBeNull()
    expect(observations).toHaveLength(1)

    // Consume is refused and stays unconsumed.
    const consumed = bridge.verifyAndConsume(pending.approval_id, expectedFor(pending))
    expect(consumed.ok).toBe(false)
    if (!consumed.ok) expect(consumed.code).toBe('approval_not_delivered')
    expect(bridge.get(pending.approval_id)?.status).toBe('approved')
    expect(bridge.get(pending.approval_id)?.consumed_at).toBeUndefined()

    // Rejected/cancelled decisions are not "answered approved" and must not emit.
    const otherPromise = bridge.requestApproval(approvalParams({ tool_call_id: 'call-reject' }))
    const other = bridge.listPending('cat-1').find(p => p.tool_call_id === 'call-reject')!
    bridge.decideApproval({ approval_id: other.approval_id, decision: 'reject' })
    await otherPromise
    expect(bridge.reportApprovalDeliveryFailure(other.approval_id, { error: 'boom' })).toBeNull()
    expect(observations).toHaveLength(1)
    bridge.dispose()
  })

  it('T31: repeated decide / cancel after terminal / args tampered consume are rejected', async () => {
    const store = new CatsApprovalStore(asksPath())
    const putSpy = vi.spyOn(store, 'put')
    const bridge = new CatsApprovalBridge({ store, defaultTimeoutMs: 60_000 })
    const promise = bridge.requestApproval(approvalParams())
    const [pending] = bridge.listPending('cat-1')
    const approved = bridge.decideApproval({ approval_id: pending.approval_id, decision: 'approve' })
    await promise
    expect(approved?.status).toBe('approved')
    const putsAfterApprove = putSpy.mock.calls.length

    // Repeated decides (same or opposite) are idempotent: no write, no change.
    expect(bridge.decideApproval({ approval_id: pending.approval_id, decision: 'approve' })?.status).toBe('approved')
    expect(bridge.decideApproval({ approval_id: pending.approval_id, decision: 'reject' })?.status).toBe('approved')
    expect(putSpy.mock.calls.length).toBe(putsAfterApprove)

    // Terminal cancel does not overwrite.
    const cancelled = bridge.cancelApproval(pending.approval_id, 'user')
    expect(cancelled?.status).toBe('approved')
    expect(putSpy.mock.calls.length).toBe(putsAfterApprove)

    // Tampered args hash is rejected without consuming.
    const tampered = bridge.verifyAndConsume(pending.approval_id, {
      ...expectedFor(pending),
      normalized_args_hash: computeArgsHash({ path: 'a.txt', content: 'TAMPERED' }),
    })
    expect(tampered.ok).toBe(false)
    if (!tampered.ok) expect(tampered.code).toBe('approval_binding_mismatch')
    expect(bridge.get(pending.approval_id)?.status).toBe('approved')
    expect(bridge.get(pending.approval_id)?.consumed_at).toBeUndefined()

    // Correct binding consumes exactly once; replay is rejected.
    const delivered = bridge.verifyAndConsume(pending.approval_id, expectedFor(pending))
    expect(delivered.ok).toBe(true)
    expect(bridge.get(pending.approval_id)?.status).toBe('consumed')
    const replay = bridge.verifyAndConsume(pending.approval_id, expectedFor(pending))
    expect(replay.ok).toBe(false)
    if (!replay.ok) expect(replay.code).toBe('approval_replayed')

    putSpy.mockRestore()
    bridge.dispose()
  })
})
