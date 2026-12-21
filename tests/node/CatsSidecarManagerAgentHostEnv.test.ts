import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import {
  CatsSidecarManager,
  type CatsChildProcessLike,
} from '../../src/main/cats/CatsSidecarManager'

class FakeChild extends EventEmitter implements CatsChildProcessLike {
  pid = 6262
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

function loopbackUrl(env: NodeJS.ProcessEnv, pathName: string): string {
  const origin = new URL(env.CATS_AGENT_RUN_URL!).origin
  return `${origin}${pathName}`
}

describe('CatsSidecarManager AgentHost env fail-closed (audit F02)', () => {
  let tempRoot: string

  beforeEach(() => {
    const baseTmp = process.env.TEMP || os.tmpdir()
    tempRoot = fs.mkdtempSync(path.join(baseTmp, 'cats-sidecar-env-test-'))
  })

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })

  it('forces CATS_AGENT_HOST_MODE=1 when agentHostRunner exists even if env override is 0', async () => {
    const child = new FakeChild()
    let capturedEnv: NodeJS.ProcessEnv | undefined
    const spawnMock = vi.fn((_cmd: string, _args: string[], opts: { env: NodeJS.ProcessEnv }) => {
      capturedEnv = opts.env
      return child
    })
    const manager = new CatsSidecarManager({
      dataDir: tempRoot,
      configPath: path.join(tempRoot, 'agent-config.json'),
      scriptPath: 'D:\\repo\\sidecar\\cats_host.py',
      env: {
        CATS_AGENT_HOST_MODE: '0',
        // J2Y/NEW-01: inherited legacy tool RPC env must never survive into agentHost mode.
        CATS_TOOL_RPC_URL: 'http://127.0.0.1:1/internal/cats/tool-rpc',
        CATS_TOOL_RPC_TOKEN: 'seeded-tool-rpc-token',
        CATS_TOOL_RPC_CATALOG_URL: 'http://127.0.0.1:1/internal/cats/tool-catalog',
        CATS_AGENT_RUN_TOKEN: 'seeded-agent-run-token',
      },
      agentHostRunner: {} as never,
      spawnFn: spawnMock,
      fetchFn: vi.fn(async () => sessionOk()) as unknown as typeof fetch,
      killTreeFn: vi.fn(async () => undefined),
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    try {
      const started = manager.ensureStarted()
      await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1))
      child.pushStdout(JSON.stringify({ event: 'cats_ready', port: 51999 }))
      const status = await started
      expect(status.state).toBe('ready')
      expect(capturedEnv?.CATS_AGENT_HOST_MODE).toBe('1')
      expect(capturedEnv?.CATS_AGENT_RUN_URL).toMatch(
        /^http:\/\/127\.0\.0\.1:\d+\/internal\/cats\/agent-run$/
      )
      expect(capturedEnv?.CATS_AGENT_RUN_CANCEL_URL).toMatch(
        /^http:\/\/127\.0\.0\.1:\d+\/internal\/cats\/agent-run\/cancel$/
      )
      expect(capturedEnv?.CATS_AGENT_RUN_TOKEN).toMatch(/^[0-9a-f]{64}$/)
      expect(capturedEnv?.CATS_AGENT_RUN_TOKEN).not.toBe('seeded-agent-run-token')
      expect(capturedEnv?.CATS_TOOL_RPC_URL).toBeUndefined()
      expect(capturedEnv?.CATS_TOOL_RPC_TOKEN).toBeUndefined()
      expect(capturedEnv?.CATS_TOOL_RPC_CATALOG_URL).toBeUndefined()
      // Run token is an independent secret, never the legacy tool token.
      expect(capturedEnv?.CATS_AGENT_RUN_TOKEN).not.toBe('seeded-tool-rpc-token')
    } finally {
      await manager.stop()
    }
  })

  it('fails closed without spawning when agentHostRunner exists but loopback URLs/token are missing', async () => {
    const spawnMock = vi.fn()
    const manager = new CatsSidecarManager({
      dataDir: tempRoot,
      configPath: path.join(tempRoot, 'agent-config.json'),
      scriptPath: 'D:\\repo\\sidecar\\cats_host.py',
      env: { CATS_AGENT_HOST_MODE: '0' },
      agentHostRunner: {} as never,
      spawnFn: spawnMock as never,
      fetchFn: vi.fn(async () => sessionOk()) as unknown as typeof fetch,
      killTreeFn: vi.fn(async () => undefined),
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    // Simulate the loopback RPC server failing to populate run URLs/token
    // (e.g. an ordering regression or partial startup) without touching spawn.
    vi.spyOn(manager as unknown as { startToolRpcServer: () => Promise<void> }, 'startToolRpcServer')
      .mockResolvedValue(undefined)

    try {
      const status = await manager.ensureStarted()
      expect(status.state).toBe('error')
      expect(status.error).toMatch(/CATS_AGENT_HOST_MODE=1 requires/)
      expect(spawnMock).not.toHaveBeenCalled()
    } finally {
      await manager.stop()
    }
  })

  it('J2Y: ignores a passed legacy toolBroker in agentHost mode, mints only the agent-run token, and never routes tool-rpc/tool-catalog to the broker', async () => {
    const child = new FakeChild()
    let capturedEnv: NodeJS.ProcessEnv | undefined
    const spawnMock = vi.fn((_cmd: string, _args: string[], opts: { env: NodeJS.ProcessEnv }) => {
      capturedEnv = opts.env
      return child
    })
    const broker = {
      execute: vi.fn(async () => ({ status: 'ok' })),
      listMcpTools: vi.fn(async () => []),
    }
    const listSkills = vi.fn(async () => [])
    const startRun = vi.fn(async (_req: { runId?: string; catId?: string }) => ({ status: 'completed', text: 'ok' }))
    const cancelRun = vi.fn(async () => true)
    const manager = new CatsSidecarManager({
      dataDir: tempRoot,
      configPath: path.join(tempRoot, 'agent-config.json'),
      scriptPath: 'D:\\repo\\sidecar\\cats_host.py',
      env: {
        CATS_TOOL_RPC_URL: 'http://127.0.0.1:1/internal/cats/tool-rpc',
        CATS_TOOL_RPC_TOKEN: 'seeded-tool-rpc-token',
      },
      toolBroker: broker as never,
      skillCatalogBridge: { listSkills },
      agentHostRunner: { startRun, cancelRun } as never,
      spawnFn: spawnMock,
      fetchFn: vi.fn(async () => sessionOk()) as unknown as typeof fetch,
      killTreeFn: vi.fn(async () => undefined),
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    try {
      const started = manager.ensureStarted()
      await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1))
      child.pushStdout(JSON.stringify({ event: 'cats_ready', port: 51999 }))
      expect((await started).state).toBe('ready')
      const env = capturedEnv!
      const runToken = env.CATS_AGENT_RUN_TOKEN!
      expect(runToken).toMatch(/^[0-9a-f]{64}$/)
      expect(runToken).not.toBe('seeded-agent-run-token')
      expect(env.CATS_TOOL_RPC_URL).toBeUndefined()
      expect(env.CATS_TOOL_RPC_TOKEN).toBeUndefined()
      expect(env.CATS_TOOL_RPC_CATALOG_URL).toBeUndefined()

      const toolRpcUrl = loopbackUrl(env, '/internal/cats/tool-rpc')
      const toolCatalogUrl = loopbackUrl(env, '/internal/cats/tool-catalog')
      const agentRunUrl = env.CATS_AGENT_RUN_URL!

      // Legacy routes are not registered in agentHost mode: 404 with any bearer.
      for (const [url, token, body] of [
        [toolRpcUrl, runToken, { run_id: 'r1', cat_id: 'c1', tool_id: 'write_file', workspace_path: tempRoot }],
        [toolRpcUrl, 'seeded-tool-rpc-token', { run_id: 'r1', cat_id: 'c1', tool_id: 'write_file', workspace_path: tempRoot }],
        [toolCatalogUrl, runToken, { permission_mode: 'read_only' }],
        [toolCatalogUrl, 'seeded-tool-rpc-token', { permission_mode: 'read_only' }],
      ] as Array<[string, string, unknown]>) {
        const res = await fetch(url, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
        expect(res.status).toBe(404)
        await res.text()
      }
      expect(broker.execute).not.toHaveBeenCalled()
      expect(broker.listMcpTools).not.toHaveBeenCalled()
      expect(listSkills).not.toHaveBeenCalled()

      // Agent-run channel requires its own token.
      const noAuth = await fetch(agentRunUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ run_id: 'r1', cat_id: 'c1', prompt: 'hi' }),
      })
      expect(noAuth.status).toBe(401)
      await noAuth.text()
      const toolTokenAttempt = await fetch(agentRunUrl, {
        method: 'POST',
        headers: { authorization: 'Bearer seeded-tool-rpc-token', 'content-type': 'application/json' },
        body: JSON.stringify({ run_id: 'r1', cat_id: 'c1', prompt: 'hi' }),
      })
      expect(toolTokenAttempt.status).toBe(401)
      await toolTokenAttempt.text()
      expect(startRun).not.toHaveBeenCalled()

      const okRes = await fetch(agentRunUrl, {
        method: 'POST',
        headers: { authorization: `Bearer ${runToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ run_id: 'r1', cat_id: 'c1', prompt: 'hi', permission_mode: 'read_only' }),
      })
      expect(okRes.status).toBe(200)
      const ndjson = await okRes.text()
      expect(ndjson).toContain('"type":"result"')
      expect(startRun).toHaveBeenCalledTimes(1)
      expect(startRun.mock.calls[0][0]).toMatchObject({ runId: 'r1', catId: 'c1' })
    } finally {
      await manager.stop()
    }
  })
})