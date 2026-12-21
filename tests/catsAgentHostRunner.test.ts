import { describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  CatsAgentHostRunner,
  deriveCatsToolAllowlist,
  normalizePermissionMode,
  resolveCatsPermissionMode,
  type AgentHostLike,
  type CatAgentRunEvent,
} from '../src/main/cats/CatsAgentHostRunner'
import { CatsApprovalBridge } from '../src/main/cats/CatsApprovalBridge'
import { PermissionEngine } from '../src/main/agent/permissions/PermissionEngine'
import type { HostEventEnvelope, HostTurnSubmission } from '../src/shared/agentHostProtocol'
import type { ProviderConfig } from '../src/shared/types'

function createMockAgentHost() {
  const observers = new Set<(batch: HostEventEnvelope[]) => void>()
  const calls: Array<{ method: string; params: unknown }> = []
  let nextSendHandler: (params: HostTurnSubmission) => Promise<{ runId: string; userMessageId: string; assistantMessageId: string; timestamp: number }> =
    async () => ({
      runId: 'host-run-1',
      userMessageId: 'u-1',
      assistantMessageId: 'a-1',
      timestamp: Date.now(),
    })

  const agentHost: AgentHostLike = {
    ensureStarted: vi.fn(async () => undefined),
    call: vi.fn(async (method: string, params?: unknown) => {
      calls.push({ method, params })
      if (method === 'send') {
        return nextSendHandler(params as HostTurnSubmission) as any
      }
      return true as any
    }),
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
    observers,
    setSendHandler(fn: typeof nextSendHandler) {
      nextSendHandler = fn
    },
    emit(batch: HostEventEnvelope[]) {
      for (const observer of [...observers]) {
        observer(batch)
      }
    },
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

describe('CatsAgentHostRunner', () => {
  it('1. Happy-path streaming turn: emits delta/thinking/tool_step/usage and passes external persistence + initialMessages', async () => {
    const mock = createMockAgentHost()
    const approvalBridge = new CatsApprovalBridge()
    const runner = new CatsAgentHostRunner({
      agentHost: mock.agentHost,
      approvalBridge,
      getProviderConfig: async () => baseProviderConfig,
    })

    const events: CatAgentRunEvent[] = []
    mock.setSendHandler(async () => {
      setTimeout(() => {
        // Noise from another run/session must be ignored.
        mock.emit([
          {
            sessionId: 'cats:other:1',
            runId: 'host-run-other',
            hostEpoch: 'e1',
            seq: 1,
            event: { type: 'message_delta', delta: 'SHOULD_IGNORE' },
          },
          {
            sessionId: 'cats:cat-1:2',
            runId: 'host-run-stale',
            hostEpoch: 'e1',
            seq: 2,
            event: { type: 'message_delta', delta: 'STALE_IGNORE' },
          },
          {
            sessionId: 'cats:cat-1:2',
            runId: 'host-run-1',
            hostEpoch: 'e1',
            seq: 3,
            event: { type: 'thinking_delta', delta: 'Let me check...' },
          },
          {
            sessionId: 'cats:cat-1:2',
            runId: 'host-run-1',
            hostEpoch: 'e1',
            seq: 4,
            event: {
              type: 'tool_call_start',
              toolCall: { id: 'tc-1', name: 'Read', arguments: { path: 'README.md' } },
            },
          },
          {
            sessionId: 'cats:cat-1:2',
            runId: 'host-run-1',
            hostEpoch: 'e1',
            seq: 5,
            event: {
              type: 'tool_call_complete',
              result: { toolCallId: 'tc-1', name: 'Read', output: 'hello', isError: false },
            },
          },
          {
            sessionId: 'cats:cat-1:2',
            runId: 'host-run-1',
            hostEpoch: 'e1',
            seq: 6,
            event: { type: 'message_delta', delta: 'Hello ' },
          },
          {
            sessionId: 'cats:cat-1:2',
            runId: 'host-run-1',
            hostEpoch: 'e1',
            seq: 7,
            event: { type: 'message_delta', delta: 'world!' },
          },
          {
            sessionId: 'cats:cat-1:2',
            runId: 'host-run-1',
            hostEpoch: 'e1',
            seq: 8,
            event: {
              type: 'token_usage',
              promptTokens: 120,
              completionTokens: 45,
              totalTokens: 165,
              cacheReadTokens: 30,
              cacheWriteTokens: 0,
            },
          },
          {
            sessionId: 'cats:cat-1:2',
            runId: 'host-run-1',
            hostEpoch: 'e1',
            seq: 9,
            event: { type: 'status_change', status: 'completed' },
          },
        ])
      }, 5)
      return {
        runId: 'host-run-1',
        userMessageId: 'u-1',
        assistantMessageId: 'a-1',
        timestamp: Date.now(),
      }
    })

    const result = await runner.startRun(
      {
        runId: 'cat-run-1',
        catId: 'cat-1',
        generation: 2,
        catName: 'ArchitectCat',
        soulPrompt: 'Be concise.',
        capabilitySummary: 'Code reviewer',
        workspacePath: 'D:\\repo',
        permissionMode: 'read_only',
        history: [
          { role: 'user', content: 'Previous question' },
          { role: 'assistant', content: 'Previous answer' },
          { role: 'user', content: 'Read README' },
        ],
        provider: 'openai',
        model: 'gpt-4o',
        effort: 'high',
      },
      ev => events.push(ev)
    )

    expect(result).toEqual({ status: 'completed', text: 'Hello world!' })
    expect(mock.observers.size).toBe(0)

    const sendCall = mock.calls.find(c => c.method === 'send')
    expect(sendCall).toBeDefined()
    const submission = sendCall!.params as HostTurnSubmission
    expect(submission.sessionId).toBe('cats:cat-1:2')
    expect(submission.executionScopeId).toBe('cat-1')
    expect(submission.sessionPersistence).toBe('external')
    expect(submission.sessionIndexing).toBe('disabled')
    expect(submission.workspaceContext).toBe('bound')
    expect(submission.workspace).toBe('D:\\repo')
    expect(submission.catsPermissionMode).toBe('read_only')
    expect(submission.systemPromptProfile).toEqual({
      kind: 'cats',
      catName: 'ArchitectCat',
      soulPrompt: 'Be concise.',
      capabilitySummary: 'Code reviewer',
    })
    expect(submission.toolAllowlist).toContain('AskUserQuestion')
    expect(submission.toolAllowlist).toContain('Read')
    expect(submission.toolAllowlist).not.toContain('Write')
    expect(submission.prompt).toBe('Read README')
    expect(submission.initialMessages).toEqual([
      { role: 'user', content: 'Previous question' },
      { role: 'assistant', content: 'Previous answer' },
    ])
    expect(submission.providerConfig?.model).toBe('gpt-4o')
    expect(submission.providerConfig?.apiKey).toBe('sk-test-openai')
    expect(submission.reasoningEffort).toBe('high')

    expect(events).toEqual([
      { type: 'thinking', delta: 'Let me check...' },
      { type: 'tool_step', step: { id: 'tc-1', name: 'Read', status: 'running', args: { path: 'README.md' } } },
      { type: 'tool_step', step: { id: 'tc-1', name: 'Read', status: 'completed', output: 'hello' } },
      { type: 'delta', delta: 'Hello ' },
      { type: 'delta', delta: 'world!' },
      { type: 'usage', usage: { input: 120, output: 45, cacheRead: 30, cacheWrite: 0 } },
    ])

    approvalBridge.dispose()
  })

  it('2. AskUserQuestion / approval_required bridge round-trip forwards updatedInput to agentHost.call("approval")', async () => {
    const mock = createMockAgentHost()
    const approvalBridge = new CatsApprovalBridge()
    const runner = new CatsAgentHostRunner({
      agentHost: mock.agentHost,
      approvalBridge,
      getProviderConfig: async () => baseProviderConfig,
    })

    const updatedPromise = new Promise<void>(resolve => {
      const unsub = approvalBridge.onUpdated(payload => {
        const pending = payload.pending.find(p => p.run_id === 'cat-run-2')
        if (pending) {
          unsub()
          approvalBridge.decideApproval({
            approval_id: pending.approval_id,
            decision: 'approve',
            updated_input: { answers: { q1: 'Option A' } },
          })
          resolve()
        }
      })
    })

    mock.setSendHandler(async () => {
      setTimeout(() => {
        mock.emit([
          {
            sessionId: 'cats:cat-2:1',
            runId: 'host-run-2',
            hostEpoch: 'e1',
            seq: 1,
            event: {
              type: 'approval_required',
              request: {
                id: 'req-ask-1',
                toolCallId: 'tc-ask-1',
                toolName: 'AskUserQuestion',
                arguments: { questions: [{ question: 'Which option?' }] },
                promptMessage: 'Ask user',
                timestamp: Date.now(),
              },
            },
          },
        ])
      }, 5)
      return { runId: 'host-run-2', userMessageId: 'u-2', assistantMessageId: 'a-2', timestamp: Date.now() }
    })

    const runPromise = runner.startRun(
      {
        runId: 'cat-run-2',
        catId: 'cat-2',
        generation: 1,
        workspacePath: null,
        permissionMode: 'controlled',
        allowedTools: ['Read', 'Write'],
        history: [],
        prompt: 'Help me choose',
      },
      () => undefined
    )

    await updatedPromise
    const sendCall = mock.calls.find(c => c.method === 'send')
    const submission = sendCall?.params as HostTurnSubmission | undefined
    expect(submission?.workspaceContext).toBe('none')
    // F5: hasWorkspace=false keeps the built-in Cats/automation allowlist only; Read/Write
    // (requested via allowedTools) are workspace tools and must be filtered out.
    const allowlist = submission?.toolAllowlist ?? []
    expect([...allowlist].sort()).toEqual(
      [
        'AskUserQuestion',
        'ask_cat',
        'handoff_cat',
        'reply_cat',
        'list_cat_mail',
        'list_my_handoff_items',
        'complete_handoff_item',
        'cat_todo_write',
        'todo_get',
        'send_feishu_message',
        'send_qq_email',
        'create_automation',
        'list_automations',
        'toggle_automation',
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
      ].sort()
    )
    expect(allowlist).toContain('AskUserQuestion')
    expect(allowlist).not.toContain('Read')
    expect(allowlist).not.toContain('Write')
    // Wait a tick for runner to call agentHost.call('approval', ...).
    await new Promise(r => setTimeout(r, 10))
    const approvalCall = mock.calls.find(c => c.method === 'approval')
    expect(approvalCall).toBeDefined()
    expect(approvalCall!.params).toEqual({
      sessionId: 'cats:cat-2:1',
      expectedRunId: 'host-run-2',
      requestId: 'req-ask-1',
      verdict: {
        approved: true,
        updatedInput: { answers: { q1: 'Option A' } },
      },
    })

    mock.emit([
      {
        sessionId: 'cats:cat-2:1',
        runId: 'host-run-2',
        hostEpoch: 'e1',
        seq: 2,
        event: { type: 'message_delta', delta: 'Selected Option A.' },
      },
      {
        sessionId: 'cats:cat-2:1',
        runId: 'host-run-2',
        hostEpoch: 'e1',
        seq: 3,
        event: { type: 'status_change', status: 'completed' },
      },
    ])

    const result = await runPromise
    expect(result).toEqual({ status: 'completed', text: 'Selected Option A.' })
    approvalBridge.dispose()
  })

  it('3. Cancellation: cancelRun calls agentHost.call("abort") and cancels pending approvals', async () => {
    const mock = createMockAgentHost()
    const approvalBridge = new CatsApprovalBridge()
    const runner = new CatsAgentHostRunner({
      agentHost: mock.agentHost,
      approvalBridge,
      getProviderConfig: async () => baseProviderConfig,
    })

    const approvalCreated = new Promise<void>(resolve => {
      const unsub = approvalBridge.onUpdated(payload => {
        if (payload.pending.some(p => p.run_id === 'cat-run-3')) {
          unsub()
          resolve()
        }
      })
    })

    mock.setSendHandler(async () => {
      setTimeout(() => {
        mock.emit([
          {
            sessionId: 'cats:cat-3:1',
            runId: 'host-run-3',
            hostEpoch: 'e1',
            seq: 1,
            event: {
              type: 'approval_required',
              request: {
                id: 'req-edit-1',
                toolCallId: 'tc-edit-1',
                toolName: 'Edit',
                arguments: { path: 'a.ts' },
                promptMessage: 'Allow edit?',
                timestamp: Date.now(),
              },
            },
          },
        ])
      }, 5)
      return { runId: 'host-run-3', userMessageId: 'u-3', assistantMessageId: 'a-3', timestamp: Date.now() }
    })

    const runPromise = runner.startRun(
      {
        runId: 'cat-run-3',
        catId: 'cat-3',
        generation: 1,
        workspacePath: 'D:\\repo',
        permissionMode: 'controlled',
        history: [],
        prompt: 'Edit a.ts',
      },
      () => undefined
    )

    await approvalCreated
    expect(approvalBridge.listPending('cat-3')).toHaveLength(1)

    const cancelled = await runner.cancelRun('cat-run-3')
    expect(cancelled).toBe(true)
    expect(approvalBridge.listPending('cat-3')).toHaveLength(0)

    const abortCall = mock.calls.find(c => c.method === 'abort')
    expect(abortCall?.params).toEqual({
      sessionId: 'cats:cat-3:1',
      expectedRunId: 'host-run-3',
    })

    mock.emit([
      {
        sessionId: 'cats:cat-3:1',
        runId: 'host-run-3',
        hostEpoch: 'e1',
        seq: 2,
        event: { type: 'status_change', status: 'idle' },
      },
    ])

    const result = await runPromise
    expect(result).toEqual({ status: 'cancelled', text: '' })
    expect(mock.observers.size).toBe(0)
    approvalBridge.dispose()
  })

  it('4. agentHost crash mid-run settles cleanly as failed ("agent_host_crashed") without hanging', async () => {
    const mock = createMockAgentHost()
    const approvalBridge = new CatsApprovalBridge()
    const runner = new CatsAgentHostRunner({
      agentHost: mock.agentHost,
      approvalBridge,
      getProviderConfig: async () => baseProviderConfig,
    })

    mock.setSendHandler(async () => {
      setTimeout(() => {
        mock.emit([
          {
            sessionId: 'cats:cat-4:1',
            runId: 'host-run-4',
            hostEpoch: 'e1',
            seq: 1,
            event: { type: 'message_delta', delta: 'Partial ' },
          },
          {
            sessionId: 'cats:cat-4:1',
            runId: 'host-run-4',
            hostEpoch: 'e1',
            seq: 2,
            event: {
              type: 'status_change',
              status: 'error',
              message: 'Agent Host exited. This turn was interrupted.',
            },
          },
        ])
      }, 5)
      return { runId: 'host-run-4', userMessageId: 'u-4', assistantMessageId: 'a-4', timestamp: Date.now() }
    })

    const result = await runner.startRun(
      {
        runId: 'cat-run-4',
        catId: 'cat-4',
        generation: 1,
        workspacePath: 'D:\\repo',
        permissionMode: 'read_only',
        history: [],
        prompt: 'Analyze repo',
      },
      () => undefined
    )

    expect(result).toEqual({
      status: 'failed',
      text: 'Partial ',
      error: 'agent_host_crashed',
    })
    expect(mock.observers.size).toBe(0)
    approvalBridge.dispose()
  })
})

function resolveTestTempBase(): string {
  const envTemp = process.env.TEMP
  if (envTemp && /^[Dd]:[\\/]/.test(envTemp)) return envTemp
  if (fs.existsSync('D:\\Temp')) return 'D:\\Temp'
  return os.tmpdir()
}

async function waitForCondition(cond: () => boolean, timeoutMs = 1500): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitForCondition timed out')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

describe('CatsAgentHostRunner P0D WP4 permission mapping (T8/T10/T11)', () => {
  it('maps the five permission tiers onto HostCatsPermissionMode and fails closed on unknown values', () => {
    // Legacy 3-tier values pass through untouched.
    expect(normalizePermissionMode('read_only')).toBe('read_only')
    expect(normalizePermissionMode('controlled')).toBe('controlled')
    expect(normalizePermissionMode('workspace_write')).toBe('workspace_write')

    // P0D §3.1: own/ask/accept-edits -> controlled; auto/full-access -> workspace_write.
    expect(normalizePermissionMode('own')).toBe('controlled')
    expect(normalizePermissionMode('ask')).toBe('controlled')
    expect(normalizePermissionMode('accept-edits')).toBe('controlled')
    expect(normalizePermissionMode('auto')).toBe('workspace_write')
    expect(normalizePermissionMode('full-access')).toBe('workspace_write')

    expect(resolveCatsPermissionMode('full-access')).toEqual({
      requested: 'full-access',
      effective: 'workspace_write',
      downgraded: true,
      reason: 'cats_full_access_runtime_downgrade',
    })
    expect(resolveCatsPermissionMode('own')).toMatchObject({
      requested: 'own',
      effective: 'controlled',
      downgraded: false,
      reason: 'own_config_default',
    })
    expect(resolveCatsPermissionMode('accept-edits')).toMatchObject({
      requested: 'accept-edits',
      effective: 'controlled',
      downgraded: false,
      reason: 'mapped',
    })
    expect(resolveCatsPermissionMode('auto')).toMatchObject({
      requested: 'auto',
      effective: 'workspace_write',
      downgraded: false,
      reason: 'mapped',
    })

    // Unknown / unsupported / malformed values fail closed to controlled (never full-access/yolo).
    const rejected = [
      '',
      '   ',
      'yolo',
      'bypass',
      'bypassPermissions',
      'full_access',
      'FULL-ACCESS',
      ' full-access',
      'full-access ',
      'read-only',
      'ask ',
      null,
      undefined,
      0,
      1,
      true,
      {},
      [],
      ['full-access'],
      '__proto__',
      'constructor',
      'toString',
      'hasOwnProperty',
    ]
    for (const value of rejected) {
      const resolution = resolveCatsPermissionMode(value)
      expect(resolution.effective, String(value)).toBe('controlled')
      expect(resolution.downgraded, String(value)).toBe(false)
      expect(resolution.reason, String(value)).toBe('unsupported_mode_fail_closed')
      expect(normalizePermissionMode(value), String(value)).toBe('controlled')
    }
    expect(resolveCatsPermissionMode('yolo').requested).toBe('yolo')
    expect(resolveCatsPermissionMode('bad\u0000mode').requested).toBeNull()
  })

  it('keeps toolAllowlist derivation invariant across the five tiers and never grants Bash/shell (T10)', async () => {
    const allowedTools = ['Bash', 'shell', 'exec', 'Write', 'Read', 'mcp__srv__tool']
    const legacyForTier: Record<string, 'controlled' | 'workspace_write'> = {
      own: 'controlled',
      ask: 'controlled',
      'accept-edits': 'controlled',
      auto: 'workspace_write',
      'full-access': 'workspace_write',
    }
    for (const [tier, legacy] of Object.entries(legacyForTier)) {
      expect(deriveCatsToolAllowlist(normalizePermissionMode(tier), true, allowedTools)).toEqual(
        deriveCatsToolAllowlist(legacy, true, allowedTools)
      )

      const mock = createMockAgentHost()
      const approvalBridge = new CatsApprovalBridge()
      const runner = new CatsAgentHostRunner({
        agentHost: mock.agentHost,
        approvalBridge,
        getProviderConfig: async () => baseProviderConfig,
      })
      mock.setSendHandler(async () => ({
        runId: `host-run-${tier}`,
        userMessageId: 'u-1',
        assistantMessageId: 'a-1',
        timestamp: Date.now(),
      }))
      const runPromise = runner.startRun(
        {
          runId: `cat-run-${tier}`,
          catId: 'cat-1',
          generation: 1,
          workspacePath: 'D:\\repo',
          permissionMode: tier as any,
          allowedTools,
          history: [],
          prompt: 'check allowlist',
        },
        () => undefined
      )
      await waitForCondition(() => mock.calls.some(c => c.method === 'send'))
      const submission = mock.calls.find(c => c.method === 'send')!.params as HostTurnSubmission
      expect(submission.catsPermissionMode, tier).toBe(legacy)
      expect(submission.toolAllowlist, tier).toEqual(
        deriveCatsToolAllowlist(legacy, true, allowedTools)
      )
      expect(submission.toolAllowlist).toContain('Write')
      expect(submission.toolAllowlist).toContain('Edit')
      expect(submission.toolAllowlist).toContain('AskUserQuestion')
      expect(submission.toolAllowlist).not.toContain('Bash')
      expect(submission.toolAllowlist).not.toContain('shell')
      expect(submission.toolAllowlist).not.toContain('exec')
      mock.emit([
        {
          sessionId: 'cats:cat-1:1',
          runId: `host-run-${tier}`,
          hostEpoch: 'e1',
          seq: 1,
          event: { type: 'status_change', status: 'completed' },
        },
      ])
      expect((await runPromise).status).toBe('completed')
      approvalBridge.dispose()
    }
  })

  it('T10/T11: full-access runtime downgrade still denies Shell and out-of-workspace writes while AskUserQuestion stays ask', () => {
    const workspace = fs.mkdtempSync(path.join(resolveTestTempBase(), 'cats-wp4-perm-'))
    const outside = fs.mkdtempSync(path.join(resolveTestTempBase(), 'cats-wp4-out-'))
    try {
      fs.writeFileSync(path.join(workspace, 'inside.txt'), 'inside', 'utf8')
      const effective = normalizePermissionMode('full-access')
      expect(effective).toBe('workspace_write')
      const engine = new PermissionEngine({
        catsPermissionMode: effective,
        toolAllowlist: new Set(deriveCatsToolAllowlist(effective, true)),
      })
      engine.setWorkspaceRoot(workspace)

      // Shell is denied in every mode, even when the host asks with bypass.
      for (const tool of ['Bash', 'Shell', 'powershell', 'run_command']) {
        expect(engine.evaluate(tool, {}, 'bypass'), tool).toMatchObject({
          allowed: false,
          requiresApproval: false,
          behavior: 'deny',
        })
      }
      // Out-of-workspace write is denied; in-workspace write is allowed.
      expect(engine.evaluate('Write', { file_path: path.join(outside, 'evil.txt') }, 'bypass')).toMatchObject({
        allowed: false,
        requiresApproval: false,
        behavior: 'deny',
      })
      expect(engine.evaluate('Write', { file_path: 'new-inside.txt' }, 'bypass')).toMatchObject({
        allowed: true,
        requiresApproval: false,
        behavior: 'allow',
      })
      // T11: AskUserQuestion always asks, even in workspace_write.
      expect(engine.evaluate('AskUserQuestion', {}, 'bypass')).toMatchObject({
        allowed: true,
        requiresApproval: true,
        behavior: 'ask',
      })
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true })
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })

  it('passes request-body actsFor/sessionId references without trusting client actsFor', async () => {
    const mock = createMockAgentHost()
    const approvalBridge = new CatsApprovalBridge()
    const runner = new CatsAgentHostRunner({
      agentHost: mock.agentHost,
      approvalBridge,
      getProviderConfig: async () => baseProviderConfig,
    })

    const cases: Array<{
      runId: string
      permissionMode: string
      actsFor: unknown
      sessionId: unknown
      expectedActsFor?: string
      expectedSessionIdRef?: string
      expectedMode: string
    }> = [
      {
        runId: 'ref-1',
        permissionMode: 'ask',
        actsFor: 'owner',
        sessionId: 'client-hint-1',
        expectedActsFor: 'owner',
        expectedSessionIdRef: 'client-hint-1',
        expectedMode: 'controlled',
      },
      {
        runId: 'ref-2',
        permissionMode: 'full-access',
        actsFor: 'member:m1',
        sessionId: 'cats:forged:99',
        expectedActsFor: 'member:m1',
        expectedSessionIdRef: 'cats:forged:99',
        expectedMode: 'workspace_write',
      },
      {
        runId: 'ref-3',
        permissionMode: 'ask',
        actsFor: 'owner ', // invalid shape: trailing space must be dropped, never normalized into owner
        sessionId: 'hint\u0000bad',
        expectedActsFor: undefined,
        expectedSessionIdRef: undefined,
        expectedMode: 'controlled',
      },
      {
        runId: 'ref-4',
        permissionMode: 'controlled',
        actsFor: 'admin',
        sessionId: '   ',
        expectedActsFor: undefined,
        expectedSessionIdRef: undefined,
        expectedMode: 'controlled',
      },
      {
        runId: 'ref-5',
        permissionMode: 'controlled',
        actsFor: `member:${'m'.repeat(129)}`,
        sessionId: 's'.repeat(201),
        expectedActsFor: undefined,
        expectedSessionIdRef: undefined,
        expectedMode: 'controlled',
      },
    ]

    for (const entry of cases) {
      mock.setSendHandler(async () => ({
        runId: `host-${entry.runId}`,
        userMessageId: 'u',
        assistantMessageId: 'a',
        timestamp: Date.now(),
      }))
      const runPromise = runner.startRun(
        {
          runId: entry.runId,
          catId: 'cat-1',
          generation: 3,
          workspacePath: 'D:\\repo',
          permissionMode: entry.permissionMode as any,
          actsFor: entry.actsFor,
          sessionId: entry.sessionId,
          history: [],
          prompt: 'refs',
        },
        () => undefined
      )
      await waitForCondition(() => mock.calls.some(c => c.method === 'send' && (c.params as any).executionRunId === entry.runId))
      const submission = mock.calls.find(
        c => c.method === 'send' && (c.params as any).executionRunId === entry.runId
      )!.params as any
      // The authoritative sessionId is always derived from catId/generation; body hint never overrides it.
      expect(submission.sessionId, entry.runId).toBe('cats:cat-1:3')
      expect(submission.catsPermissionMode, entry.runId).toBe(entry.expectedMode)
      if (entry.expectedActsFor === undefined) {
        expect(submission).not.toHaveProperty('actsFor')
      } else {
        expect(submission.actsFor, entry.runId).toBe(entry.expectedActsFor)
      }
      if (entry.expectedSessionIdRef === undefined) {
        expect(submission).not.toHaveProperty('sessionIdRef')
      } else {
        expect(submission.sessionIdRef, entry.runId).toBe(entry.expectedSessionIdRef)
      }
      // acts_for must never escalate tool grants (no Bash/shell anywhere).
      expect(submission.toolAllowlist).not.toContain('Bash')
      expect(submission.toolAllowlist).not.toContain('shell')
      mock.emit([
        {
          sessionId: 'cats:cat-1:3',
          runId: `host-${entry.runId}`,
          hostEpoch: 'e1',
          seq: 1,
          event: { type: 'status_change', status: 'completed' },
        },
      ])
      expect((await runPromise).status).toBe('completed')
    }
    approvalBridge.dispose()
  })
})
