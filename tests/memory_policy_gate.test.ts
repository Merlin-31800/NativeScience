import { describe, it, expect, afterEach } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import * as os from 'node:os'
import { AgentEngine } from '../src/main/agent/core/AgentEngine'
import { MockLLMProvider, type ILLMProvider, type LLMMessage, type LLMRequestOptions, type LLMStreamChunk } from '../src/main/agent/providers/LLMProvider'
import type { AgentTool } from '../src/main/agent/tools/ToolRegistry'
import { writeToFileTool } from '../src/main/agent/tools/fileTools'

class ForegroundMemoryProvider implements ILLMProvider {
  calls = 0
  target = ''
  async chatStream(_messages: LLMMessage[], _tools: AgentTool[], _onChunk: (chunk: LLMStreamChunk) => void, _signal?: AbortSignal, _options?: LLMRequestOptions) {
    this.calls++
    if (this.calls === 1) return { fullThinking: '', fullContent: '', toolCalls: [{ id: 'write-memory', name: 'Write', arguments: { file_path: this.target, content: '---\nname: Direct\ndescription: Direct write\ntype: feedback\n---\nForeground memory.' } }] }
    return { fullThinking: '', fullContent: 'Saved directly.', toolCalls: [] }
  }
}

describe('headless memory policy gate', () => {
  const roots: string[] = []
  afterEach(async () => { await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true }))) })

  async function create(policy: { autoMemoryEnabled: boolean; extractMemoriesEnabled: boolean }) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-headless-memory-'))
    roots.push(root)
    return new AgentEngine({
      workspaceRoot: root,
      customMemoryDir: path.join(root, '.nexus', 'memory'),
      customProvider: new MockLLMProvider(),
      memoryPolicy: policy,
    })
  }

  it('does not extract in headless mode when extractMemoriesEnabled is false', async () => {
    const engine = await create({ autoMemoryEnabled: true, extractMemoriesEnabled: false })
    await engine.run('Remember: never use python scripts in this repository')
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(await engine.getMemoryManager().listMemories()).toEqual([])
    await engine.dispose()
  })

  it('keeps extraction enabled when the policy explicitly allows it', async () => {
    const engine = await create({ autoMemoryEnabled: true, extractMemoriesEnabled: true })
    await engine.run('Remember: always run bun test before committing')
    const deadline = Date.now() + 2_000
    let items = await engine.getMemoryManager().listMemories()
    while (!items.length && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25))
      items = await engine.getMemoryManager().listMemories()
    }
    expect(items.length).toBeGreaterThan(0)
    await engine.dispose()
  })

  it('skips headless extraction after a foreground Write/Edit changed memory', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-headless-memory-write-'))
    roots.push(root)
    const provider = new ForegroundMemoryProvider()
    const memoryDir = path.join(root, '.nexus', 'memory')
    provider.target = path.join(memoryDir, 'direct.md')
    const engine = new AgentEngine({
      workspaceRoot: root,
      customMemoryDir: memoryDir,
      customProvider: provider,
      permissionMode: 'bypass',
      memoryPolicy: { autoMemoryEnabled: true, extractMemoriesEnabled: true },
    })
    engine.getToolRegistry().registerTool(writeToFileTool)
    let extractionCalls = 0
    engine.getMemoryExtractor().extractFromTurn = async () => { extractionCalls++; return [] }
    await engine.run('Remember this direct write.')
    expect(provider.calls).toBe(2)
    expect(extractionCalls).toBe(0)
    expect((await fs.readFile(provider.target, 'utf8'))).toContain('Foreground memory.')
    await engine.dispose()
  })
})
