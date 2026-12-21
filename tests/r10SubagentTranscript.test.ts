import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { ToolRegistry } from '../src/main/agent/tools/ToolRegistry'
import { MockLLMProvider } from '../src/main/agent/providers/LLMProvider'
import { SubagentManager } from '../src/main/agent/subagents/SubagentManager'
import { loadBuiltInRolesOnly } from '../src/main/agent/subagents/roles'
import {
  listDiskSubagents,
  readSubagentMeta,
} from '../src/main/agent/subagents/transcript'
import type { LLMMessage } from '../src/main/agent/providers/LLMProvider'

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met within timeout')
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

function readTranscript(transcriptDir: string, sessionId: string, agentId: string): LLMMessage[] {
  const safe = (id: string) => id.replace(/[^a-zA-Z0-9_-]/g, '_')
  const file = path.join(transcriptDir, 'subagents', safe(sessionId), `agent-${safe(agentId)}.jsonl`)
  return fs
    .readFileSync(file, 'utf-8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as LLMMessage)
}

describe('R10 SubagentTranscript (契约-子代理系统R10 §5.2, B39–B44)', () => {
  let tempDir: string
  let registry: ToolRegistry

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-r10-tr-'))
    registry = new ToolRegistry()
  })

  afterEach(() => {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  })

  function makeManager(
    provider: MockLLMProvider,
    identity: { sessionId?: string; transcriptDir?: string } = {}
  ) {
    return new SubagentManager({
      workspaceRoot: tempDir,
      toolRegistry: registry,
      getProvider: () => provider,
      roles: loadBuiltInRolesOnly(),
      ...identity,
    })
  }

  it('B39: run persists a complete jsonl transcript + terminal meta sidecar', async () => {
    const mock = new MockLLMProvider()
    mock.queueResponse({ content: 'The answer is 42.' })
    const manager = makeManager(mock, { sessionId: 's1', transcriptDir: tempDir })
    const spawned = manager.spawn({ message: 'compute the answer' })
    const outcome = await manager.wait([spawned.agent_id], 5000)
    expect(outcome.results[0].status).toBe('completed')
    await waitFor(() => readSubagentMeta(tempDir, 's1', spawned.agent_id) !== undefined)
    const lines = readTranscript(tempDir, 's1', spawned.agent_id)
    expect(lines[0].role).toBe('system')
    expect(lines.some((m) => m.role === 'user' && String(m.content).includes('compute the answer'))).toBe(true)
    expect(lines[lines.length - 1].role).toBe('assistant')
    expect(lines[lines.length - 1].content).toBe('The answer is 42.')
    const meta = readSubagentMeta(tempDir, 's1', spawned.agent_id)!
    expect(meta.status).toBe('completed')
    expect(meta.session_id).toBe('s1')
    expect(meta.agent_type).toBe('general')
    expect(meta.final_message).toBe('The answer is 42.')
    expect(typeof meta.finished_at).toBe('number')
  })

  it('B40: without sessionId/transcriptDir nothing is written (zero behavior change)', async () => {
    const mock = new MockLLMProvider()
    mock.queueResponse({ content: 'done' })
    // transcriptDir alone is not enough — identity requires BOTH fields.
    const manager = makeManager(mock, { transcriptDir: tempDir })
    const spawned = manager.spawn({ message: 'go' })
    await manager.wait([spawned.agent_id], 5000)
    expect(fs.existsSync(path.join(tempDir, 'subagents'))).toBe(false)
    expect(listDiskSubagents(tempDir)).toEqual([])
  })

  it('B41: a failing transcript sink degrades the agent, not the run', async () => {
    const mock = new MockLLMProvider()
    mock.queueResponse({ content: 'still done' })
    // transcriptDir is an existing FILE — every mkdir/append under it fails.
    const fileAsDir = path.join(tempDir, 'not-a-dir')
    fs.writeFileSync(fileAsDir, 'x', 'utf-8')
    const manager = makeManager(mock, { sessionId: 's1', transcriptDir: fileAsDir })
    const spawned = manager.spawn({ message: 'go' })
    const outcome = await manager.wait([spawned.agent_id], 5000)
    expect(outcome.results[0].status).toBe('completed')
    expect(outcome.results[0].final_message).toBe('still done')
    expect(manager.inspect(spawned.agent_id)?.status).toBe('completed')
  })

  it('B42: after close() inspect() falls back to the persisted transcript (read-only)', async () => {
    const mock = new MockLLMProvider()
    mock.queueResponse({ content: 'The answer is 42.' })
    const manager = makeManager(mock, { sessionId: 's1', transcriptDir: tempDir })
    const spawned = manager.spawn({ message: 'compute the answer' })
    await manager.wait([spawned.agent_id], 5000)
    await waitFor(() => readSubagentMeta(tempDir, 's1', spawned.agent_id) !== undefined)
    await manager.close(spawned.agent_id)
    // In-memory record is gone; the disk copy restores the detail.
    const restored = manager.inspect(spawned.agent_id)
    expect(restored).toBeDefined()
    expect(restored?.status).toBe('completed')
    expect(restored?.final_message).toBe('The answer is 42.')
    expect(restored?.messages.length).toBe(3)
    expect(restored?.messages[2].content).toBe('The answer is 42.')
    // Unknown agents still return undefined.
    expect(manager.inspect('no-such-agent')).toBeUndefined()
  })

  it('B43: listDiskSubagents restores entries across sessions with original session ids', async () => {
    const mock = new MockLLMProvider()
    mock.queueResponse({ content: 'done' })
    const weirdSessionId = 'cron/session test'
    const manager = makeManager(mock, { sessionId: weirdSessionId, transcriptDir: tempDir })
    const spawned = manager.spawn({ message: 'go', taskName: 'disk-list' })
    await manager.wait([spawned.agent_id], 5000)
    await waitFor(() => listDiskSubagents(tempDir).length > 0)
    const metas = listDiskSubagents(tempDir)
    expect(metas.length).toBe(1)
    expect(metas[0].agent_id).toBe(spawned.agent_id)
    expect(metas[0].session_id).toBe(weirdSessionId)
    expect(metas[0].task_name).toBe('disk-list')
  })

  it('B44: follow-up runs append incrementally without rewriting the transcript', async () => {
    const mock = new MockLLMProvider()
    mock.queueResponse({ content: 'first answer' })
    mock.queueResponse({ content: 'second answer' })
    const manager = makeManager(mock, { sessionId: 's1', transcriptDir: tempDir })
    const spawned = manager.spawn({ message: 'first task' })
    await manager.wait([spawned.agent_id], 5000)
    await manager.send(spawned.agent_id, 'second task')
    await manager.wait([spawned.agent_id], 5000)
    const lines = readTranscript(tempDir, 's1', spawned.agent_id)
    // system, user(task), assistant(first) | user(follow-up), assistant(second)
    expect(lines.length).toBe(5)
    expect(lines[3].role).toBe('user')
    expect(String(lines[3].content)).toContain('second task')
    expect(lines[4].content).toBe('second answer')
  })
})
