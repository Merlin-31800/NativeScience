import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  CatsAgentHostRunner,
  type AgentHostLike,
  type CatAgentRunEvent,
} from '../../src/main/cats/CatsAgentHostRunner'
import {
  CatsApprovalBridge,
  computeArgsHash,
  type CatsApprovalObservationEvent,
} from '../../src/main/cats/CatsApprovalBridge'
import type { HostEventEnvelope } from '../../src/shared/agentHostProtocol'
import type { ProviderConfig } from '../../src/shared/types'

/** 测试产物只落 D 盘：优先 TEMP（运行时已设 D:\Temp），否则显式 D:\Temp，最后才 os.tmpdir()。 */
function resolveTestTempBase(): string {
  const envTemp = process.env.TEMP
  if (envTemp && /^[Dd]:[\\/]/.test(envTemp)) return envTemp
  if (fs.existsSync('D:\\Temp')) return 'D:\\Temp'
  return os.tmpdir()
}

async function waitForCondition(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitForCondition timed out')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

const baseProviderConfig: ProviderConfig = {
  model: 'deepseek-chat',
  temperature: 0.2,
  providers: [
    {
      id: 'openai',
      name: 'OpenAI',
      group: 'preset',
      enabled: true,
      baseURL: 'https://api.openai.com/v1',
      apiKey: 'sk-test-openai',
      apiFormat: 'chat_completions',
      models: [{ id: 'gpt-4o', name: 'GPT-4o', enabled: true }],
    },
  ],
}

function createMockAgentHost(options: { approvalError?: Error | null; approvalSucceeds?: boolean } = {}) {
  const observers = new Set<(batch: HostEventEnvelope[]) => void>()
  const calls: Array<{ method: string; params: any }> = []
  const state = {
    approvalAttempts: 0,
    verdictDelivered: false,
    toolExecutions: 0,
    approvalError: options.approvalError ?? null,
    approvalSucceeds: options.approvalSucceeds ?? false,
  }
  const agentHost: AgentHostLike = {
    ensureStarted: async () => undefined,
    call: async (method: string, params?: unknown) => {
      calls.push({ method, params })
      if (method === 'send') {
        return {
          runId: 'host-run-1',
          userMessageId: 'u-1',
          assistantMessageId: 'a-1',
          timestamp: Date.now(),
        } as any
      }
      if (method === 'approval') {
        state.approvalAttempts += 1
        if (state.approvalError) {
          // 回投失败：Host 从未收到 verdict，绝不执行工具。
          throw state.approvalError
        }
        if (state.approvalSucceeds) {
          state.verdictDelivered = true
          const verdict = (params as any)?.verdict
          if (verdict?.approved) state.toolExecutions += 1
          return true as any
        }
        throw new Error('approval relay unavailable')
      }
      return true as any
    },
    subscribeEvents(observer) {
      observers.add(observer)
      return () => {
        observers.delete(observer)
      }
    },
  }
  return {
    agentHost,
    calls,
    state,
    emit(batch: HostEventEnvelope[]) {
      for (const observer of [...observers]) {
        observer(batch)
      }
    },
  }
}

const WRITE_ARGS = { path: 'a.txt', content: 'x' }

describe('P0D WP4 T29: answered_undelivered (approved but relay failed / timed out)', () => {
  let tempRoot: string

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(resolveTestTempBase(), 'cats-undelivered-'))
  })

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })

  it('T29: relay failure emits answered_undelivered, keeps approved without consumed_at, blocks consume/tool, then expires(timeout)', async () => {
    const storePath = path.join(tempRoot, 'cats', 'asks.json')
    let now = 5_000_000
    const observations: CatsApprovalObservationEvent[] = []
    const bridge = new CatsApprovalBridge({
      storePath,
      nowFn: () => now,
      defaultTimeoutMs: 60_000,
      onObservation: event => observations.push(event),
    })
    const mock = createMockAgentHost({
      approvalError: new Error(
        'relay failed: Authorization: Bearer superSecretRelayValue at C:\\Users\\alice\\private.txt'
      ),
    })
    const runner = new CatsAgentHostRunner({
      agentHost: mock.agentHost,
      approvalBridge: bridge,
      getProviderConfig: async () => baseProviderConfig,
    })

    const runEvents: CatAgentRunEvent[] = []
    const runPromise = runner.startRun(
      {
        runId: 'cat-run-u1',
        catId: 'cat-u1',
        generation: 2,
        workspacePath: 'D:\\repo',
        permissionMode: 'full-access',
        actsFor: 'member:m1',
        sessionId: 'client-session-hint',
        history: [],
        prompt: 'Write a.txt',
      },
      ev => runEvents.push(ev)
    )

    await waitForCondition(() => mock.calls.some(c => c.method === 'send'))
    const submission = mock.calls.find(c => c.method === 'send')!.params
    // full-access is downgraded at runtime; actsFor/sessionId only pass through as references.
    expect(submission.catsPermissionMode).toBe('workspace_write')
    expect(submission.actsFor).toBe('member:m1')
    expect(submission.sessionIdRef).toBe('client-session-hint')
    expect(submission.sessionId).toBe('cats:cat-u1:2')
    expect(submission.toolAllowlist).not.toContain('Bash')
    expect(submission.toolAllowlist).not.toContain('shell')

    mock.emit([
      {
        sessionId: 'cats:cat-u1:2',
        runId: 'host-run-1',
        hostEpoch: 'e1',
        seq: 1,
        event: {
          type: 'approval_required',
          request: {
            id: 'req-write-1',
            toolCallId: 'tc-write-1',
            toolName: 'Write',
            arguments: WRITE_ARGS,
            promptMessage: 'Allow write?',
            timestamp: now,
          },
        },
      },
    ])
    await waitForCondition(() => bridge.listPending('cat-u1').length === 1)
    const [pending] = bridge.listPending('cat-u1')
    expect(pending).toMatchObject({
      run_id: 'cat-run-u1',
      cat_id: 'cat-u1',
      tool_call_id: 'tc-write-1',
      tool_name: 'Write',
      permission_mode: 'workspace_write',
      requested_mode: 'full-access',
      acts_for: 'member:m1',
      session_id: 'cats:cat-u1:2',
      status: 'pending',
    })

    const approved = bridge.decideApproval({ approval_id: pending.approval_id, decision: 'approve' })
    expect(approved?.status).toBe('approved')
    expect(approved?.consumed_at).toBeUndefined()

    await waitForCondition(
      () =>
        mock.state.approvalAttempts === 1 &&
        observations.some(o => o.type === 'answered_undelivered' && o.reason === 'redelivery_failed')
    )

    // Host never received the verdict: no tool executed, record not consumed on disk or memory.
    expect(mock.state.verdictDelivered).toBe(false)
    expect(mock.state.toolExecutions).toBe(0)
    const live = bridge.get(pending.approval_id)
    expect(live).toMatchObject({ status: 'approved', resolved_by: 'user' })
    expect(live?.consumed_at).toBeUndefined()
    const diskAfterFailure = JSON.parse(fs.readFileSync(storePath, 'utf8')).entries[0]
    expect(diskAfterFailure).toMatchObject({
      approval_id: pending.approval_id,
      status: 'approved',
      session_id: 'cats:cat-u1:2',
      acts_for: 'member:m1',
      requested_mode: 'full-access',
    })
    expect(diskAfterFailure.consumed_at).toBeUndefined()

    const undelivered = observations.find(o => o.reason === 'redelivery_failed')!
    expect(undelivered).toMatchObject({
      type: 'answered_undelivered',
      approval_id: pending.approval_id,
      run_id: 'cat-run-u1',
      cat_id: 'cat-u1',
      tool_call_id: 'tc-write-1',
      tool_name: 'Write',
      session_id: 'cats:cat-u1:2',
      acts_for: 'member:m1',
      requested_mode: 'full-access',
      permission_mode: 'workspace_write',
      status: 'approved',
      consumed: false,
    })
    expect(undelivered.detail).toBeTruthy()
    expect(undelivered.detail).not.toContain('superSecretRelayValue')
    expect(undelivered.detail).not.toContain('alice')
    expect(undelivered.detail).not.toContain('C:\\Users')

    const expected = {
      run_id: 'cat-run-u1',
      cat_id: 'cat-u1',
      tool_call_id: 'tc-write-1',
      tool_name: 'Write',
      normalized_args_hash: computeArgsHash(WRITE_ARGS),
      workspace_path: 'D:\\repo',
      permission_mode: 'workspace_write',
    }
    const blocked = bridge.verifyAndConsume(pending.approval_id, expected)
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) expect(blocked.code).toBe('approval_not_delivered')
    expect(bridge.get(pending.approval_id)?.status).toBe('approved')
    expect(bridge.get(pending.approval_id)?.consumed_at).toBeUndefined()
    expect(mock.state.toolExecutions).toBe(0)

    // Finish the run with an error carrying secrets/paths: runner error text must be redacted.
    mock.emit([
      {
        sessionId: 'cats:cat-u1:2',
        runId: 'host-run-1',
        hostEpoch: 'e1',
        seq: 2,
        event: {
          type: 'status_change',
          status: 'error',
          message:
            'Agent Host failed: Authorization: Bearer superSecretRelayValue at C:\\Users\\alice\\private.txt',
        },
      },
    ])
    const result = await runPromise
    expect(result.status).toBe('failed')
    expect(result.error).toBeTruthy()
    expect(result.error).not.toContain('superSecretRelayValue')
    expect(result.error).not.toContain('alice')
    expect(result.error).not.toContain('C:\\Users')
    // Run failure only cancels pending approvals; the answered-undelivered record stays approved.
    expect(bridge.get(pending.approval_id)?.status).toBe('approved')
    expect(bridge.get(pending.approval_id)?.consumed_at).toBeUndefined()

    // Deadline passes: approved-but-undelivered converges to expired(timeout), still not consumed.
    now = pending.expires_at + 1
    bridge.listPending()
    const expired = bridge.get(pending.approval_id)
    expect(expired).toMatchObject({
      status: 'expired',
      expired_reason: 'timeout',
      resolved_by: 'timeout',
    })
    expect(expired?.consumed_at).toBeUndefined()
    expect(
      observations.some(
        o =>
          o.type === 'answered_undelivered' &&
          o.reason === 'delivery_timeout' &&
          o.status === 'expired' &&
          o.expired_reason === 'timeout' &&
          o.consumed === false
      )
    ).toBe(true)
    const expiredVerify = bridge.verifyAndConsume(pending.approval_id, expected)
    expect(expiredVerify.ok).toBe(false)
    if (!expiredVerify.ok) expect(expiredVerify.code).toBe('approval_expired')
    expect(mock.state.toolExecutions).toBe(0)
    const diskAfterTimeout = JSON.parse(fs.readFileSync(storePath, 'utf8')).entries[0]
    expect(diskAfterTimeout).toMatchObject({
      status: 'expired',
      expired_reason: 'timeout',
      resolved_by: 'timeout',
    })
    expect(diskAfterTimeout.consumed_at).toBeUndefined()

    bridge.dispose()
  })

  it('T29 restart: leftover approved-undelivered recovers as expired and never allows consume', async () => {
    const storePath = path.join(tempRoot, 'cats', 'asks-restart.json')
    let now = 10_000_000
    const bridgeA = new CatsApprovalBridge({
      storePath,
      nowFn: () => now,
      defaultTimeoutMs: 60_000,
    })
    const promise = bridgeA.requestApproval({
      run_id: 'run-restart-u2',
      cat_id: 'cat-u2',
      tool_call_id: 'call-restart',
      tool_name: 'Write',
      normalized_args_hash: computeArgsHash(WRITE_ARGS),
      workspace_path: 'D:\\repo',
      permission_mode: 'workspace_write',
      args_preview: 'path=a.txt (1 bytes)',
      session_id: 'cats:cat-u2:1',
      acts_for: 'owner',
      requested_mode: 'auto',
    })
    const [pending] = bridgeA.listPending('cat-u2')
    expect(bridgeA.decideApproval({ approval_id: pending.approval_id, decision: 'approve' })?.status).toBe(
      'approved'
    )
    await promise
    expect(bridgeA.get(pending.approval_id)?.consumed_at).toBeUndefined()

    // Simulate crash + restart after the deadline has already passed (no dispose on bridgeA).
    now = pending.expires_at + 5
    const restartedObservations: CatsApprovalObservationEvent[] = []
    const bridgeB = new CatsApprovalBridge({
      storePath,
      nowFn: () => now,
      onObservation: event => restartedObservations.push(event),
    })
    const recovered = bridgeB.get(pending.approval_id)
    expect(recovered).toMatchObject({
      status: 'expired',
      expired_reason: 'interrupted',
      resolved_by: 'restart',
      session_id: 'cats:cat-u2:1',
      acts_for: 'owner',
      requested_mode: 'auto',
    })
    expect(recovered?.consumed_at).toBeUndefined()
    expect(
      restartedObservations.some(
        o =>
          o.type === 'answered_undelivered' &&
          o.reason === 'restart_expired' &&
          o.status === 'expired' &&
          o.approval_id === pending.approval_id &&
          o.consumed === false
      )
    ).toBe(true)
    const verify = bridgeB.verifyAndConsume(pending.approval_id, {
      run_id: 'run-restart-u2',
      cat_id: 'cat-u2',
      tool_call_id: 'call-restart',
      tool_name: 'Write',
      normalized_args_hash: computeArgsHash(WRITE_ARGS),
      workspace_path: 'D:\\repo',
      permission_mode: 'workspace_write',
    })
    expect(verify.ok).toBe(false)
    if (!verify.ok) expect(verify.code).toBe('approval_expired')
    const onDisk = JSON.parse(fs.readFileSync(storePath, 'utf8')).entries[0]
    expect(onDisk.status).toBe('expired')
    expect(onDisk.consumed_at).toBeUndefined()

    bridgeB.dispose()
    bridgeA.dispose()
  })

  it('successful relay marks the approval consumed (delivered) and emits no answered_undelivered', async () => {
    const storePath = path.join(tempRoot, 'cats', 'asks-success.json')
    const observations: CatsApprovalObservationEvent[] = []
    const bridge = new CatsApprovalBridge({
      storePath,
      defaultTimeoutMs: 40,
      onObservation: event => observations.push(event),
    })
    const mock = createMockAgentHost({ approvalSucceeds: true })
    const runner = new CatsAgentHostRunner({
      agentHost: mock.agentHost,
      approvalBridge: bridge,
      getProviderConfig: async () => baseProviderConfig,
    })
    const runPromise = runner.startRun(
      {
        runId: 'cat-run-u3',
        catId: 'cat-u3',
        generation: 1,
        workspacePath: 'D:\\repo',
        permissionMode: 'accept-edits',
        history: [],
        prompt: 'Write a.txt',
      },
      () => undefined
    )
    await waitForCondition(() => mock.calls.some(c => c.method === 'send'))
    mock.emit([
      {
        sessionId: 'cats:cat-u3:1',
        runId: 'host-run-1',
        hostEpoch: 'e1',
        seq: 1,
        event: {
          type: 'approval_required',
          request: {
            id: 'req-u3',
            toolCallId: 'tc-u3',
            toolName: 'Write',
            arguments: WRITE_ARGS,
            promptMessage: 'Allow write?',
            timestamp: Date.now(),
          },
        },
      },
    ])
    await waitForCondition(() => bridge.listPending('cat-u3').length === 1)
    const [pending] = bridge.listPending('cat-u3')
    expect(pending).toMatchObject({
      permission_mode: 'controlled',
      requested_mode: 'accept-edits',
      session_id: 'cats:cat-u3:1',
    })
    bridge.decideApproval({ approval_id: pending.approval_id, decision: 'approve' })
    await waitForCondition(() => bridge.get(pending.approval_id)?.status === 'consumed')
    const consumed = bridge.get(pending.approval_id)
    expect(consumed?.status).toBe('consumed')
    expect(typeof consumed?.consumed_at).toBe('number')
    expect(mock.state.verdictDelivered).toBe(true)
    expect(mock.state.toolExecutions).toBe(1)

    // Wait past the approval timeout: delivered approvals must not emit false undelivered events.
    await new Promise(resolve => setTimeout(resolve, 70))
    bridge.listPending()
    expect(observations).toHaveLength(0)
    expect(bridge.get(pending.approval_id)?.status).toBe('consumed')

    mock.emit([
      {
        sessionId: 'cats:cat-u3:1',
        runId: 'host-run-1',
        hostEpoch: 'e1',
        seq: 2,
        event: { type: 'status_change', status: 'completed' },
      },
    ])
    expect((await runPromise).status).toBe('completed')
    bridge.dispose()
  })
})