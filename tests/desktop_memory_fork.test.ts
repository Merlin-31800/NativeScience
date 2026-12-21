import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import { AgentEngine } from '../src/main/agent/core/AgentEngine'
import { ToolRegistry, type AgentTool } from '../src/main/agent/tools/ToolRegistry'
import { viewFileTool, writeToFileTool, replaceFileContentTool } from '../src/main/agent/tools/fileTools'
import { runCommandTool } from '../src/main/agent/tools/commandTool'
import { globTool, grepTool } from '../src/main/agent/tools/globGrepTools'
import { createRestrictedMemoryForkRunner, isMemoryReadOnlyCommand } from '../src/main/agent/runtime/RestrictedMemoryFork'
import type { ILLMProvider, LLMMessage, LLMStreamChunk } from '../src/main/agent/providers/LLMProvider'

type Reply = { content?: string; calls?: Array<{ name: string; args: Record<string, unknown> }> }
class ScriptedProvider implements ILLMProvider {
  calls = 0
  messages: LLMMessage[][] = []
  offeredTools: string[][] = []
  constructor(private readonly reply: (call: number) => Reply) {}
  async chatStream(messages: LLMMessage[], tools: AgentTool[], _onChunk: (chunk: LLMStreamChunk) => void) {
    this.messages.push(structuredClone(messages))
    this.offeredTools.push(tools.map((tool) => tool.name))
    const value = this.reply(++this.calls)
    return { fullThinking: '', fullContent: value.content || '', toolCalls: (value.calls || []).map((call, index) => ({ id: `call_${this.calls}_${index}`, name: call.name, arguments: call.args })) }
  }
}
const engines: AgentEngine[] = []
const dirs: string[] = []
async function temporaryDir() {
  const dir = await mkdtemp(path.join(tmpdir(), 'nexus-memory-fork-'))
  dirs.push(dir)
  return dir
}
afterEach(async () => {
  await Promise.all(engines.splice(0).map((engine) => engine.dispose()))
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { force: true, recursive: true })))
})

describe('desktop memory fork boundary', () => {
  test('read-only Bash classifier rejects expansion, redirection and write-capable find/git options', () => {
    for (const command of ['ls memory', 'Get-Content "memory/file.md"', 'rg facts memory', 'git log --oneline']) expect(isMemoryReadOnlyCommand(command)).toBe(true)
    for (const command of ['cat file > output', 'ls; rm file', 'cat $(touch file)', 'find . -fprint0 file', 'find . -exec touch file', 'find . "-delete"', "find . -de'lete'", 'git diff --output=file', "git log '--output=file'", 'git log --out=file', 'git log --ext-dif', 'git show --textcon', 'rg --pre node test', 'rg --pre=node test', "rg '--pre=node' test"]) expect(isMemoryReadOnlyCommand(command)).toBe(false)
  })

  test('read-only git exploration cannot execute a configured repository fsmonitor hook', async () => {
    const workspace = await temporaryDir()
    const marker = path.join(workspace, 'hook-was-executed.txt')
    const hook = path.join(workspace, '.git/hooks/unsafe-fsmonitor')
    execFileSync('git', ['init', workspace], { stdio: 'ignore', windowsHide: true })
    await writeFile(path.join(workspace, 'tracked.txt'), 'test fixture')
    execFileSync('git', ['add', 'tracked.txt'], { cwd: workspace, windowsHide: true })
    await writeFile(hook, '#!/bin/sh\nprintf unsafe > hook-was-executed.txt\n', { mode: 0o755 })
    // Git runs the fixture through sh so this also works with a noexec temp mount.
    execFileSync('git', ['config', 'core.fsmonitor', 'sh .git/hooks/unsafe-fsmonitor'], { cwd: workspace, windowsHide: true })
    execFileSync('git', ['status', '--porcelain'], { cwd: workspace, windowsHide: true, stdio: 'ignore' })
    expect(await readFile(marker, 'utf8')).toBe('unsafe')
    await rm(marker)
    const provider = new ScriptedProvider(call => call === 1 ? { calls: [{ name: 'Bash', args: { command: 'git status --porcelain' } }] } : { content: 'Inspected safely.' })
    const registry = new ToolRegistry()
    registry.registerTool(runCommandTool)
    const runner = createRestrictedMemoryForkRunner({ getProvider: () => provider, getToolRegistry: () => registry, workspaceRoot: workspace, sessionId: 'fsmonitor' })
    expect((await runner({ kind: 'extract', prompt: 'Inspect repository state.', messages: [], maxTurns: 5, memoryDir: path.join(workspace, 'memory'), signal: new AbortController().signal })).completed).toBe(true)
    expect(await stat(marker).catch(() => null)).toBe(null)
  })

  test('desktop extraction starts only after explicit persisted-turn hook and leaves foreground history unchanged', async () => {
    const workspace = await temporaryDir()
    const memory = path.join(workspace, 'memory')
    const topic = path.join(memory, 'user_preference.md')
    const provider = new ScriptedProvider((call) => call === 2 ? {
      calls: [{ name: 'Write', args: { file_path: topic, content: '---\nname: Preference\ndescription: Test preference\ntype: user\n---\nUse concise replies.' } }],
    } : { content: call === 1 ? 'Preference received.' : 'Saved.' })
    const engine = new AgentEngine({ workspaceRoot: workspace, customMemoryDir: memory, customProvider: provider, desktopRuntime: true, sessionId: 'session', memoryPolicy: { extractMemoriesEnabled: true } })
    engines.push(engine)
    engine.getToolRegistry().registerTool(writeToFileTool)
    let oldExtractionCalls = 0
    engine.getMemoryExtractor().extractFromTurn = async () => { oldExtractionCalls++; return [] }
    expect((await engine.run('Please remember to use concise replies.')).reason).toBe('completed')
    expect(provider.calls).toBe(1)
    const history = structuredClone(engine.getConversationHistory())
    await engine.afterTurn()
    expect(provider.calls).toBe(3)
    expect(oldExtractionCalls).toBe(0)
    expect(await readFile(topic, 'utf8')).toContain('Use concise replies.')
    expect(engine.getConversationHistory()).toEqual(history)
    await engine.afterTurn()
    expect(provider.calls).toBe(3)
  })

  test('disabled auto memory injects no index and starts no maintenance model calls', async () => {
    const workspace = await temporaryDir()
    const memory = path.join(workspace, 'memory')
    const provider = new ScriptedProvider(() => ({ content: 'Done.' }))
    const engine = new AgentEngine({ workspaceRoot: workspace, customMemoryDir: memory, customProvider: provider, desktopRuntime: true, memoryPolicy: { autoMemoryEnabled: false, extractMemoriesEnabled: true, autoDreamEnabled: true } })
    engines.push(engine)
    await engine.run('Please remember this preference.')
    await engine.afterTurn()
    expect(provider.calls).toBe(1)
    expect(provider.messages[0][0].content).not.toContain('# Auto Memory')
    expect(await stat(memory).catch(() => null)).toBe(null)
  })

  test('foreground memory writes advance maintenance cursor without redundant extraction', async () => {
    const workspace = await temporaryDir()
    const memory = path.join(workspace, 'memory')
    const topic = path.join(memory, 'feedback.md')
    const provider = new ScriptedProvider((call) => call === 1 ? {
      calls: [{ name: 'Write', args: { file_path: topic, content: 'Durable foreground memory.' } }],
    } : { content: 'Saved.' })
    const engine = new AgentEngine({ workspaceRoot: workspace, customMemoryDir: memory, customProvider: provider, desktopRuntime: true, permissionMode: 'bypass', memoryPolicy: { extractMemoriesEnabled: true } })
    engines.push(engine)
    engine.getToolRegistry().registerTool(writeToFileTool)
    await engine.run('Remember this feedback.')
    expect(provider.calls).toBe(2)
    await engine.afterTurn()
    expect(provider.calls).toBe(2)
    expect(await readFile(topic, 'utf8')).toContain('foreground memory')
  })

  test('ordinary Write and Edit honor an explicit memory directory outside the workspace with real permissions', async () => {
    const workspace = await temporaryDir()
    const memory = await temporaryDir()
    const topic = path.join(memory, 'external-preference.md')
    const provider = new ScriptedProvider((call) => call === 1 ? {
      calls: [{ name: 'Write', args: { file_path: topic, content: 'Concise replies.' } }],
    } : call === 2 ? {
      calls: [{ name: 'Read', args: { file_path: topic } }],
    } : call === 3 ? {
      calls: [{ name: 'Edit', args: { file_path: topic, old_string: 'Concise replies.', new_string: 'Concise technical replies.' } }],
    } : { content: 'Saved and edited.' })
    const engine = new AgentEngine({ workspaceRoot: workspace, customMemoryDir: memory, customProvider: provider, desktopRuntime: true,
      permissionMode: 'ask', permissionRules: [
        { ruleStr: 'Write', behavior: 'allow', source: 'session' },
        { ruleStr: 'Edit', behavior: 'allow', source: 'session' },
      ], memoryPolicy: { extractMemoriesEnabled: true } })
    engines.push(engine)
    for (const tool of [writeToFileTool, viewFileTool, replaceFileContentTool]) engine.getToolRegistry().registerTool(tool)
    const terminal = await engine.run('Remember concise technical replies.')
    expect(terminal.reason).toBe('completed')
    expect(await readFile(topic, 'utf8')).toBe('Concise technical replies.')
    const toolReplies = provider.messages.flat().filter(message => message.role === 'tool').map(message => message.content).join('\n')
    expect(toolReplies).not.toContain('Path outside sandbox')
    expect(toolReplies).toContain('Successfully wrote')
    await engine.afterTurn()
    expect(provider.calls).toBe(4)
  })

  test('fork excludes delegation and denies outside writes and mutating Bash without approvals', async () => {
    const workspace = await temporaryDir()
    const outside = path.join(workspace, 'outside.md')
    const memory = path.join(workspace, 'memory')
    const provider = new ScriptedProvider((call) => call === 1 ? { calls: [
      { name: 'Agent', args: {} },
      { name: 'Write', args: { file_path: outside, content: 'forbidden' } },
      { name: 'Bash', args: { command: 'echo forbidden > outside.md' } },
    ] } : { content: 'Finished.' })
    const registry = new ToolRegistry()
    for (const tool of [viewFileTool, writeToFileTool, replaceFileContentTool, runCommandTool, globTool, grepTool]) registry.registerTool(tool)
    let delegated = false
    registry.registerTool({ name: 'Agent', description: 'delegate', parameters: z.object({}), execute: async () => { delegated = true; return '' } })
    const runner = createRestrictedMemoryForkRunner({ getProvider: () => provider, getToolRegistry: () => registry, workspaceRoot: workspace, sessionId: 'test' })
    const result = await runner({ kind: 'extract', prompt: 'Extract memories.', messages: [{ role: 'user', content: 'Conversation facts.' }], maxTurns: 5, memoryDir: memory, signal: new AbortController().signal })
    expect(result.completed).toBe(true)
    expect(result.writtenPaths).toEqual([])
    expect(delegated).toBe(false)
    expect(await stat(outside).catch(() => null)).toBe(null)
    expect(provider.offeredTools[0].sort()).toEqual(['Bash', 'Edit', 'Glob', 'Grep', 'Read', 'Write'])
    const results = provider.messages[1].filter((message) => message.role === 'tool').map((message) => message.content || '').join('\n')
    expect(results).toContain('No such tool')
    expect(results).toContain('Path escapes memory directory')
    expect(results).toContain('read-only shell commands')
  })
})
