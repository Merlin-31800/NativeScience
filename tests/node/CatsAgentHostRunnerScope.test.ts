import { describe, expect, it, vi } from 'vitest'
import {
  CatsAgentHostRunner,
  buildCatAgentHostSessionId,
  normalizeSessionScope,
  type AgentHostLike,
} from '../../src/main/cats/CatsAgentHostRunner'
import { CatsApprovalBridge } from '../../src/main/cats/CatsApprovalBridge'
import type { HostEventEnvelope, HostTurnSubmission } from '../../src/shared/agentHostProtocol'
import type { ProviderConfig } from '../../src/shared/types'

const providerConfig: ProviderConfig = {
  model: 'deepseek-chat',
  temperature: 0.2,
  providers: [
    {
      id: 'deepseek',
      name: 'DeepSeek',
      group: 'preset',
      enabled: true,
      baseURL: 'https://api.deepseek.com',
      apiKey: 'sk-test',
      apiFormat: 'chat_completions',
      models: [{ id: 'deepseek-chat', name: 'DeepSeek', enabled: true }],
    },
  ],
}

function createHarness() {
  const observers = new Set<(batch: HostEventEnvelope[]) => void>()
  const calls: Array<{ method: string; params: unknown }> = []
  let runCounter = 0

  const agentHost: AgentHostLike = {
    ensureStarted: vi.fn(async () => undefined),
    call: vi.fn(async (method: string, params?: unknown) => {
      calls.push({ method, params })
      if (method !== 'send') return true as any
      const submission = params as HostTurnSubmission
      runCounter += 1
      const hostRunId = `host-run-${runCounter}`
      setTimeout(() => {
        for (const observer of [...observers]) {
          observer([
            {
              sessionId: submission.sessionId,
              runId: hostRunId,
              hostEpoch: 'e1',
              seq: 1,
              event: { type: 'status_change', status: 'idle' },
            },
          ])
        }
      }, 0)
      return {
        runId: hostRunId,
        userMessageId: `u-${runCounter}`,
        assistantMessageId: `a-${runCounter}`,
        timestamp: Date.now(),
      } as any
    }),
    subscribeEvents(observer) {
      observers.add(observer)
      return () => {
        observers.delete(observer)
      }
    },
  }

  const approvalBridge = new CatsApprovalBridge()
  const runner = new CatsAgentHostRunner({
    agentHost,
    approvalBridge,
    getProviderConfig: async () => providerConfig,
  })
  return { runner, approvalBridge, calls }
}

describe('Batch O3-A G2: AgentHost sessionScope isolation', () => {
  it('normalizes known safe scopes and fails closed to private for missing/invalid values', () => {
    expect(normalizeSessionScope(undefined)).toBe('private')
    expect(normalizeSessionScope(null)).toBe('private')
    expect(normalizeSessionScope('')).toBe('private')
    expect(normalizeSessionScope('   ')).toBe('private')
    expect(normalizeSessionScope('private')).toBe('private')
    expect(normalizeSessionScope('mail')).toBe('mail')
    // F7: exact connector scope (Feishu/QQ connector wake payloads) must survive normalization.
    expect(normalizeSessionScope('connector')).toBe('connector')
    expect(normalizeSessionScope('  connector  ')).toBe('connector')
    expect(normalizeSessionScope('  group:g1  ')).toBe('group:g1')
    expect(normalizeSessionScope('group:g2')).toBe('group:g2')
    expect(normalizeSessionScope('group:g1.nested')).toBe('group:g1.nested')
    expect(normalizeSessionScope('auto:a1')).toBe('auto:a1')
    expect(normalizeSessionScope('auto:automation_123.part-1')).toBe('auto:automation_123.part-1')

    // F1: legal but non-ASCII / space / over-long ids get a stable hash instead
    // of silently collapsing into `private`. Frozen hashes are shared with the
    // Python sidecar test (byte-for-byte cross-language contract).
    expect(normalizeSessionScope('group:g 1')).toBe('group:h_136c8832aa05975f')
    expect(normalizeSessionScope('group:研发 1号')).toBe('group:h_4990afc1f9a81394')
    expect(normalizeSessionScope(`group:${'x'.repeat(200)}`)).toBe(
      'group:h_aa20c23e32018340'
    )
    expect(normalizeSessionScope(`auto:${'a'.repeat(200)}`)).toBe(
      'auto:h_c2a908d98f5df987'
    )
    expect(normalizeSessionScope('auto:auto 中文')).toBe('auto:h_7c1d729274617d9b')
    expect(normalizeSessionScope('  group:研发 1号  ')).toBe('group:h_4990afc1f9a81394')

    // Malicious / malformed / unknown scopes must never become a session suffix.
    for (const bad of [
      'group:',
      'auto:',
      'group:../etc/passwd',
      'group:g1/../../x',
      'group:g1\\..\\x',
      'group:g1\u0000mail',
      'group:g1;rm -rf',
      'group:g1\nmail',
      'group:g1\tmail',
      'unknown:x',
      'mail:extra',
      'private:extra',
      'connector:x',
      'connector:',
      'CONNECTOR',
      'x'.repeat(129),
    ]) {
      expect(normalizeSessionScope(bad), bad).toBe('private')
    }
  })

  it('keeps legacy private sessionId and gives every non-private scope a distinct sessionId', () => {
    expect(buildCatAgentHostSessionId('cat-1', 2)).toBe('cats:cat-1:2')
    expect(buildCatAgentHostSessionId('cat-1', 2, 'private')).toBe('cats:cat-1:2')
    expect(buildCatAgentHostSessionId('cat-1', 2, 'group:g1')).toBe('cats:cat-1:2:group:g1')
    expect(buildCatAgentHostSessionId('cat-1', 2, 'group:g2')).toBe('cats:cat-1:2:group:g2')
    expect(buildCatAgentHostSessionId('cat-1', 2, 'mail')).toBe('cats:cat-1:2:mail')
    expect(buildCatAgentHostSessionId('cat-1', 2, 'connector')).toBe('cats:cat-1:2:connector')
    expect(buildCatAgentHostSessionId('cat-1', 2, 'connector:x')).toBe('cats:cat-1:2')
    expect(buildCatAgentHostSessionId('cat-1', 2, 'auto:a1')).toBe('cats:cat-1:2:auto:a1')
    expect(buildCatAgentHostSessionId('cat-1', 2, 'group:研发 1号')).toBe(
      'cats:cat-1:2:group:h_4990afc1f9a81394'
    )
    expect(buildCatAgentHostSessionId('cat-1', 2, 'bad scope')).toBe('cats:cat-1:2')

    const ids = [
      'private',
      'group:g1',
      'group:研发 1号',
      'mail',
      'connector',
      'auto:a1',
    ].map(scope => buildCatAgentHostSessionId('cat-1', 2, scope))
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('passes the scoped sessionId into AgentHost send submissions', async () => {
    const { runner, approvalBridge, calls } = createHarness()
    const cases: Array<{ scope?: string; expected: string }> = [
      { scope: undefined, expected: 'cats:cat-1:3' },
      { scope: 'private', expected: 'cats:cat-1:3' },
      { scope: 'group:g1', expected: 'cats:cat-1:3:group:g1' },
      { scope: 'group:g2', expected: 'cats:cat-1:3:group:g2' },
      { scope: 'mail', expected: 'cats:cat-1:3:mail' },
      { scope: 'connector', expected: 'cats:cat-1:3:connector' },
      { scope: 'connector:x', expected: 'cats:cat-1:3' },
      { scope: 'auto:a1', expected: 'cats:cat-1:3:auto:a1' },
      { scope: 'group:../escape', expected: 'cats:cat-1:3' },
    ]
    for (let i = 0; i < cases.length; i += 1) {
      const entry = cases[i]
      const result = await runner.startRun(
        {
          runId: `cat-run-scope-${i}`,
          catId: 'cat-1',
          generation: 3,
          sessionScope: entry.scope,
          permissionMode: 'controlled',
          history: [],
          prompt: `scope ${i}`,
        },
        () => undefined
      )
      expect(result.status).toBe('completed')
    }
    const sends = calls
      .filter(c => c.method === 'send')
      .map(c => (c.params as HostTurnSubmission).sessionId)
    expect(sends).toEqual(cases.map(c => c.expected))
    approvalBridge.dispose()
  })
})