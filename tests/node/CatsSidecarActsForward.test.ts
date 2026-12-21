import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import {
  CatsSidecarManager,
  parseCatsAgentRunReferences,
  type CatsChildProcessLike,
} from '../../src/main/cats/CatsSidecarManager'
import {
  CatsAgentHostRunner,
  type AgentHostLike,
  type CatAgentRunRequest,
} from '../../src/main/cats/CatsAgentHostRunner'
import { CatsApprovalBridge } from '../../src/main/cats/CatsApprovalBridge'
import type { HostEventEnvelope, HostTurnSubmission } from '../../src/shared/agentHostProtocol'
import type { ProviderConfig } from '../../src/shared/types'

class FakeChild extends EventEmitter implements CatsChildProcessLike {
  pid = 7373
  stdout = new Readable({ read() {} })
  stderr = new Readable({ read() {} })
  kill(): boolean {
    return true
  }
  pushStdout(line: string): void {
    this.stdout.push(`${line}\n`)
  }
}

function sessionOk(): Response {
  return new Response(
    JSON.stringify({ token: 'tok', csrf_token: 'csrf', session: { id: 'sess-1' } }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  )
}

async function startManagerWithRunner(agentHostRunner: unknown): Promise<{
  manager: CatsSidecarManager
  runUrl: string
  runToken: string
}> {
  const child = new FakeChild()
  let capturedEnv: NodeJS.ProcessEnv | undefined
  const spawnMock = vi.fn((_cmd: string, _args: string[], opts: { env: NodeJS.ProcessEnv }) => {
    capturedEnv = opts.env
    return child
  })
  const manager = new CatsSidecarManager({
    dataDir: baseTmpDir(),
    configPath: path.join(baseTmpDir(), 'agent-config.json'),
    scriptPath: 'D:\\repo\\sidecar\\cats_host.py',
    env: {},
    agentHostRunner: agentHostRunner as never,
    spawnFn: spawnMock,
    fetchFn: vi.fn(async () => sessionOk()) as unknown as typeof fetch,
    killTreeFn: vi.fn(async () => undefined),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  })
  const started = manager.ensureStarted()
  await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1))
  child.pushStdout(JSON.stringify({ event: 'cats_ready', port: 51999 }))
  const status = await started
  expect(status.state).toBe('ready')
  const env = capturedEnv!
  return { manager, runUrl: env.CATS_AGENT_RUN_URL!, runToken: env.CATS_AGENT_RUN_TOKEN! }
}

let currentTmp: string | undefined
function baseTmpDir(): string {
  return currentTmp!
}

async function postAgentRun(url: string, token: string, body: unknown): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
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

describe('B-SIDECAR-ACTS: parseCatsAgentRunReferences (reference-only passthrough)', () => {
  it('accepts camelCase and snake_case reference fields with camelCase precedence', () => {
    expect(parseCatsAgentRunReferences({ actsFor: 'owner', sessionId: ' client-hint ' })).toEqual({
      actsFor: 'owner',
      sessionId: 'client-hint',
    })
    expect(parseCatsAgentRunReferences({ acts_for: 'member:m1', session_id: 'hint-snake' })).toEqual({
      actsFor: 'member:m1',
      sessionId: 'hint-snake',
    })
    expect(
      parseCatsAgentRunReferences({
        actsFor: 'anyone',
        acts_for: 'owner',
        sessionId: 'camel',
        session_id: 'snake',
      })
    ).toEqual({ actsFor: 'anyone', sessionId: 'camel' })
    // Same precedence as Runner: an explicit camelCase key (even invalid) shadows snake_case.
    expect(parseCatsAgentRunReferences({ actsFor: 'admin', acts_for: 'owner' })).toEqual({})
    expect(parseCatsAgentRunReferences({ sessionId: 42, session_id: 'hint' })).toEqual({})
  })

  it('omits missing and malformed values instead of normalizing them', () => {
    expect(parseCatsAgentRunReferences({})).toEqual({})
    expect(parseCatsAgentRunReferences({ actsFor: undefined, sessionId: null })).toEqual({})
    const badCases: Array<Record<string, unknown>> = [
      { actsFor: 'owner ', sessionId: '   ' },
      { actsFor: 'admin', sessionId: '' },
      { actsFor: 'member:', sessionId: 'hint\u0000bad' },
      { actsFor: 'member:has space', sessionId: 's'.repeat(201) },
      { actsFor: `member:${'m'.repeat(129)}`, sessionId: { id: 'forged' } },
      { actsFor: ['owner'], sessionId: 12345 },
      { actsFor: { toString: () => 'owner' }, sessionId: 'line\nbreak' },
      { actsFor: '__proto__', sessionId: ['cats:forged:99'] },
    ]
    for (const raw of badCases) {
      expect(parseCatsAgentRunReferences(raw), JSON.stringify(raw)).toEqual({})
    }
  })

  it('never copies unknown/extra caller fields', () => {
    const raw = { actsFor: 'owner', sessionId: 'hint', permissionMode: 'full-access', __proto__x: 1 }
    expect(Object.keys(parseCatsAgentRunReferences(raw)).sort()).toEqual(['actsFor', 'sessionId'])
  })
})

describe('B-SIDECAR-ACTS: HTTP /internal/cats/agent-run forwards actsFor/sessionId references', () => {
  beforeEach(() => {
    const baseTmp = process.env.TEMP || os.tmpdir()
    currentTmp = fs.mkdtempSync(path.join(baseTmp, 'cats-sidecar-acts-test-'))
  })

  afterEach(() => {
    if (currentTmp) fs.rmSync(currentTmp, { recursive: true, force: true })
    currentTmp = undefined
  })

  it('forwards valid camelCase and snake_case references into CatAgentRunRequest', async () => {
    const startRun = vi.fn(async (_req: CatAgentRunRequest) => ({ status: 'completed', text: 'ok' }))
    const cancelRun = vi.fn(async () => true)
    const { manager, runUrl, runToken } = await startManagerWithRunner({ startRun, cancelRun })
    try {
      const camel = await postAgentRun(runUrl, runToken, {
        run_id: 'r-camel',
        cat_id: 'c1',
        prompt: 'hi',
        permission_mode: 'controlled',
        actsFor: 'owner',
        sessionId: 'client-hint-1',
      })
      expect(camel.status).toBe(200)
      await camel.text()
      expect(startRun).toHaveBeenCalledTimes(1)
      expect(startRun.mock.calls[0][0]).toMatchObject({
        runId: 'r-camel',
        actsFor: 'owner',
        sessionId: 'client-hint-1',
      })

      const snake = await postAgentRun(runUrl, runToken, {
        run_id: 'r-snake',
        cat_id: 'c1',
        permission_mode: 'controlled',
        acts_for: 'member:m1',
        session_id: '  hint-snake  ',
      })
      expect(snake.status).toBe(200)
      await snake.text()
      expect(startRun).toHaveBeenCalledTimes(2)
      expect(startRun.mock.calls[1][0]).toMatchObject({
        runId: 'r-snake',
        actsFor: 'member:m1',
        sessionId: 'hint-snake',
      })
    } finally {
      await manager.stop()
    }
  })

  it('does not inject reference keys when absent', async () => {
    const startRun = vi.fn(async (_req: CatAgentRunRequest) => ({ status: 'completed', text: 'ok' }))
    const cancelRun = vi.fn(async () => true)
    const { manager, runUrl, runToken } = await startManagerWithRunner({ startRun, cancelRun })
    try {
      const res = await postAgentRun(runUrl, runToken, {
        run_id: 'r-none',
        cat_id: 'c1',
        prompt: 'hi',
        permission_mode: 'read_only',
      })
      expect(res.status).toBe(200)
      await res.text()
      const req = startRun.mock.calls[0][0]
      expect(req).not.toHaveProperty('actsFor')
      expect(req).not.toHaveProperty('acts_for')
      expect(req).not.toHaveProperty('sessionId')
      expect(req).not.toHaveProperty('session_id')
    } finally {
      await manager.stop()
    }
  })

  it('omits malformed references instead of forwarding or coercing them', async () => {
    const startRun = vi.fn(async (_req: CatAgentRunRequest) => ({ status: 'completed', text: 'ok' }))
    const cancelRun = vi.fn(async () => true)
    const { manager, runUrl, runToken } = await startManagerWithRunner({ startRun, cancelRun })
    try {
      const cases: Array<Record<string, unknown>> = [
        { actsFor: 'owner ', sessionId: '   ' },
        { actsFor: 'admin', sessionId: 'hint\u0000bad' },
        { actsFor: ['owner'], sessionId: { id: 'cats:forged:99' } },
        { actsFor: `member:${'m'.repeat(129)}`, sessionId: 's'.repeat(201) },
      ]
      let index = 0
      for (const refs of cases) {
        index += 1
        const res = await postAgentRun(runUrl, runToken, {
          run_id: `r-bad-${index}`,
          cat_id: 'c1',
          prompt: 'hi',
          permission_mode: 'controlled',
          ...refs,
        })
        expect(res.status).toBe(200)
        await res.text()
        const req = startRun.mock.calls[index - 1][0]
        expect(req.runId).toBe(`r-bad-${index}`)
        expect(req).not.toHaveProperty('actsFor')
        expect(req).not.toHaveProperty('acts_for')
        expect(req).not.toHaveProperty('sessionId')
        expect(req).not.toHaveProperty('session_id')
      }
      expect(startRun).toHaveBeenCalledTimes(cases.length)
    } finally {
      await manager.stop()
    }
  })

  it('valid forwarded sessionId stays a reference and never overrides the Runner authoritative sessionId', async () => {
    const observers = new Set<(batch: HostEventEnvelope[]) => void>()
    const sendCalls: HostTurnSubmission[] = []
    const agentHost: AgentHostLike = {
      ensureStarted: vi.fn(async () => undefined),
      call: vi.fn(async (method: string, params?: unknown) => {
        if (method === 'send') {
          const submission = params as HostTurnSubmission
          sendCalls.push(submission)
          setTimeout(() => {
            for (const observer of [...observers]) {
              observer([
                {
                  sessionId: submission.sessionId,
                  runId: 'host-run-acts',
                  hostEpoch: 'e1',
                  seq: 1,
                  event: { type: 'message_delta', delta: 'done' },
                },
                {
                  sessionId: submission.sessionId,
                  runId: 'host-run-acts',
                  hostEpoch: 'e1',
                  seq: 2,
                  event: { type: 'status_change', status: 'completed' },
                },
              ])
            }
          }, 1)
          return {
            runId: 'host-run-acts',
            userMessageId: 'u-1',
            assistantMessageId: 'a-1',
            timestamp: Date.now(),
          } as never
        }
        return true as never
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
      getProviderConfig: async () => baseProviderConfig,
    })
    const { manager, runUrl, runToken } = await startManagerWithRunner(runner)
    try {
      const okRes = await postAgentRun(runUrl, runToken, {
        run_id: 'r-integ-ok',
        cat_id: 'cat-1',
        generation: 3,
        prompt: 'hi',
        permission_mode: 'ask',
        actsFor: 'owner',
        sessionId: 'cats:forged:99',
        history: [],
      })
      expect(okRes.status).toBe(200)
      const okText = await okRes.text()
      expect(okText).toContain('"status":"completed"')
      expect(sendCalls).toHaveLength(1)
      // Authoritative sessionId is derived by the Runner; the forwarded value is only sessionIdRef.
      expect(sendCalls[0].sessionId).toBe('cats:cat-1:3')
      expect((sendCalls[0] as any).sessionIdRef).toBe('cats:forged:99')
      expect((sendCalls[0] as any).actsFor).toBe('owner')
      expect(sendCalls[0].catsPermissionMode).toBe('controlled')

      const badRes = await postAgentRun(runUrl, runToken, {
        run_id: 'r-integ-bad',
        cat_id: 'cat-1',
        generation: 3,
        prompt: 'hi',
        permission_mode: 'controlled',
        actsFor: 'admin',
        sessionId: { forged: true },
        history: [],
      })
      expect(badRes.status).toBe(200)
      await badRes.text()
      expect(sendCalls).toHaveLength(2)
      expect(sendCalls[1].sessionId).toBe('cats:cat-1:3')
      expect(sendCalls[1]).not.toHaveProperty('sessionIdRef')
      expect(sendCalls[1]).not.toHaveProperty('actsFor')
    } finally {
      await manager.stop()
      approvalBridge.dispose()
    }
  })
})