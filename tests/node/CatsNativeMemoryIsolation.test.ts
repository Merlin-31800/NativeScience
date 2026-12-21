import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { AgentEngine } from '../../src/main/agent/core/AgentEngine'
import { createDefaultAgentEngine } from '../../src/main/agent'
import { MemoryHousekeeping } from '../../src/main/agent/memory/MemoryHousekeeping'
import { MockLLMProvider } from '../../src/main/agent/providers/LLMProvider'
import type { LLMMessage } from '../../src/main/agent/providers/LLMProvider'

/**
 * J3A: Cats run memory single-owner contract.
 *
 * For systemPromptProfile.kind === 'cats', native project memory must not be
 * injected, created, extracted, housekept, exposed as tools, or granted by the
 * sandbox. Native profile behavior must remain unchanged. All temp data lives
 * under D:\Temp (never the C: temp dir) and is removed after each test.
 */
const TEMP_ROOT = 'D:\\Temp'
const CATS_PROFILE = { kind: 'cats' as const, catName: 'J3A Cat' }
const NATIVE_PROFILE = { kind: 'native' as const }

const tempRoots: string[] = []
const engines: AgentEngine[] = []

function makeTempRoot(label: string): string {
  mkdirSync(TEMP_ROOT, { recursive: true })
  const dir = mkdtempSync(join(TEMP_ROOT, `nexus-j3a-${label}-`))
  tempRoots.push(dir)
  return dir
}

function makeWorkspace(root: string, name = 'workspace'): string {
  const ws = join(root, name)
  mkdirSync(ws, { recursive: true })
  return ws
}

function trackEngine(engine: AgentEngine): AgentEngine {
  engines.push(engine)
  return engine
}

function systemPrompt(engine: AgentEngine): string {
  return engine.getConversationHistory().find((m) => m.role === 'system')?.content ?? ''
}

function expectNativeMemoryDenied(engine: AgentEngine, file: string): void {
  for (const readOnly of [false, true]) {
    const decision = engine.getSandboxGuard().validateFileTarget(file, { readOnly })
    expect(decision.passed).toBe(false)
    expect(decision.violation).toBe('PATH_OUTSIDE_WORKSPACE')
    expect(decision.reason).toContain('native project memory denied')
  }
}

afterEach(async () => {
  vi.restoreAllMocks()
  for (const engine of engines.splice(0)) {
    await engine.dispose().catch(() => undefined)
  }
  for (const dir of tempRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('J3A: Cats profile native project memory isolation', () => {
  it('cats refreshSystemPrompt neither creates native memory dir nor injects memory prompt', async () => {
    const root = makeTempRoot('prompt-empty')
    const workspace = makeWorkspace(root)
    const memoryDir = join(root, 'native-memory')
    writeFileSync(
      join(workspace, 'NEXUS.md'),
      '# Team Guideline\n- J3A_CATS_INSTRUCTION_TOKEN keep project instructions',
      'utf-8'
    )

    const engine = trackEngine(new AgentEngine({
      workspaceRoot: workspace,
      customMemoryDir: memoryDir,
      customProvider: new MockLLMProvider(),
      systemPromptProfile: CATS_PROFILE,
      memoryPolicy: { autoMemoryEnabled: true, extractMemoriesEnabled: true, autoDreamEnabled: true },
    }))
    const manager = engine.getMemoryManager()
    const ensureSpy = vi.spyOn(manager, 'ensureMemoryDir')
    const buildSpy = vi.spyOn(manager, 'buildMemoryPrompt')

    await engine.refreshSystemPrompt()

    expect(ensureSpy).not.toHaveBeenCalled()
    expect(buildSpy).not.toHaveBeenCalled()
    expect(existsSync(memoryDir)).toBe(false)

    const prompt = systemPrompt(engine)
    // Base persona + project instructions remain intact.
    expect(prompt).toContain('CAT IDENTITY & PERSONA')
    expect(prompt).toContain('Name: J3A Cat')
    expect(prompt).toContain('J3A_CATS_INSTRUCTION_TOKEN')
    // Native memory section/path must be absent from system prompt and subagents.
    expect(prompt).not.toContain('# Auto Memory')
    expect(prompt).not.toContain('MEMORY_SUMMARY_BEGINS')
    expect(prompt).not.toContain('## Current MEMORY.md Index')
    expect(prompt).not.toContain(memoryDir)
    expect((engine as any).lastPromptSections.memory).toBe('')
    expect(engine.getSubagentContextSections()).toContain('J3A_CATS_INSTRUCTION_TOKEN')
    expect(engine.getSubagentContextSections()).not.toContain(memoryDir)
    expect(engine.getSubagentContextSections()).not.toContain('# Auto Memory')
  })

  it('cats ignores pre-existing native MEMORY.md; native profile still injects it', async () => {
    const root = makeTempRoot('prompt-existing')
    const workspace = makeWorkspace(root)
    const memoryDir = join(root, 'native-memory')
    mkdirSync(memoryDir, { recursive: true })
    const memoryToken = 'J3A_NATIVE_PREEXISTING_MEMORY_TOKEN_DO_NOT_INJECT'
    const memoryIndex = `# Memory Index\n\n- [Native Topic](native_topic.md) — ${memoryToken}\n`
    writeFileSync(join(memoryDir, 'MEMORY.md'), memoryIndex, 'utf-8')
    writeFileSync(join(memoryDir, 'native_topic.md'), `# Native Topic\n${memoryToken}\n`, 'utf-8')
    const filesBefore = readdirSync(memoryDir).sort()

    const catsEngine = trackEngine(new AgentEngine({
      workspaceRoot: workspace,
      customMemoryDir: memoryDir,
      customProvider: new MockLLMProvider(),
      systemPromptProfile: CATS_PROFILE,
    }))
    await catsEngine.refreshSystemPrompt()

    const catsPrompt = systemPrompt(catsEngine)
    expect(catsPrompt).not.toContain('# Auto Memory')
    expect(catsPrompt).not.toContain(memoryToken)
    expect(catsPrompt).not.toContain(memoryDir)
    expect((catsEngine as any).lastPromptSections.memory).toBe('')
    expect(readdirSync(memoryDir).sort()).toEqual(filesBefore)
    expect(readFileSync(join(memoryDir, 'MEMORY.md'), 'utf-8')).toBe(memoryIndex)

    const nativeEngine = trackEngine(new AgentEngine({
      workspaceRoot: workspace,
      customMemoryDir: memoryDir,
      customProvider: new MockLLMProvider(),
      systemPromptProfile: NATIVE_PROFILE,
    }))
    const ensureSpy = vi.spyOn(nativeEngine.getMemoryManager(), 'ensureMemoryDir')
    await nativeEngine.refreshSystemPrompt()

    const nativePrompt = systemPrompt(nativeEngine)
    expect(ensureSpy).toHaveBeenCalledTimes(1)
    expect(nativePrompt).toContain('# Auto Memory')
    expect(nativePrompt).toContain(memoryToken)
    expect(nativePrompt).toContain(memoryDir)
    expect((nativeEngine as any).lastPromptSections.memory.length).toBeGreaterThan(0)
  })

  it('createDefaultAgentEngine omits native memory tools for cats but keeps them for native', async () => {
    const root = makeTempRoot('tools')
    const workspace = makeWorkspace(root)
    const catsEngine = trackEngine(createDefaultAgentEngine({
      workspaceRoot: workspace,
      customProvider: new MockLLMProvider(),
      customMemoryDir: join(root, 'cats-unused-native-memory'),
      systemPromptProfile: CATS_PROFILE,
    }))
    const nativeEngine = trackEngine(createDefaultAgentEngine({
      workspaceRoot: workspace,
      customProvider: new MockLLMProvider(),
      customMemoryDir: join(root, 'native-unused-memory'),
      systemPromptProfile: NATIVE_PROFILE,
    }))

    const catsTools = new Set(catsEngine.getToolRegistry().getAllTools().map((t) => t.name))
    const nativeTools = new Set(nativeEngine.getToolRegistry().getAllTools().map((t) => t.name))
    for (const name of ['memories_list', 'memories_read', 'memories_search']) {
      expect(catsTools.has(name)).toBe(false)
      expect(nativeTools.has(name)).toBe(true)
    }
    // Standard tools still present for cats.
    expect(catsTools.has('Read')).toBe(true)
    expect(catsTools.has('Write')).toBe(true)
  })

  it('cats desktopRuntime run and afterTurn never build housekeeping or touch native memory/job store', async () => {
    const root = makeTempRoot('desktop-afterturn')
    const workspace = makeWorkspace(root)
    const workspace2 = makeWorkspace(root, 'workspace2')
    const memoryDir = join(root, 'native-memory')
    mkdirSync(memoryDir, { recursive: true })
    const memoryToken = 'J3A_DESKTOP_NATIVE_MEMORY_UNCHANGED'
    writeFileSync(join(memoryDir, 'MEMORY.md'), `# Memory Index\n\n- ${memoryToken}\n`, 'utf-8')
    const filesBefore = readdirSync(memoryDir).sort()
    const jobStorePath = join(root, 'jobs', 'memory-jobs.json')
    const jobDir = join(root, 'jobs')

    const afterTurnSpy = vi.spyOn(MemoryHousekeeping.prototype, 'afterTurn')
    const recoverSpy = vi.spyOn(MemoryHousekeeping.prototype, 'recoverPendingJobs')

    const engine = trackEngine(new AgentEngine({
      workspaceRoot: workspace,
      customMemoryDir: memoryDir,
      customProvider: new MockLLMProvider(),
      desktopRuntime: true,
      sessionId: 'j3a-cats-desktop',
      memoryPolicy: { autoMemoryEnabled: true, extractMemoriesEnabled: true, autoDreamEnabled: true },
      memoryJobStorePath: jobStorePath,
      systemPromptProfile: CATS_PROFILE,
    }))
    expect((engine as any).housekeeping).toBeUndefined()
    expect(afterTurnSpy).not.toHaveBeenCalled()
    expect(recoverSpy).not.toHaveBeenCalled()

    const terminal = await engine.run('Remember: desktop cats must never write native project memory')
    expect(terminal.reason).toBe('completed')
    expect((engine as any).pendingAfterTurn).toBeUndefined()

    await engine.afterTurn()
    expect(afterTurnSpy).not.toHaveBeenCalled()
    expect(recoverSpy).not.toHaveBeenCalled()
    expect((engine as any).housekeeping).toBeUndefined()
    expect(existsSync(jobStorePath)).toBe(false)
    expect(existsSync(jobDir)).toBe(false)
    expect(readdirSync(memoryDir).sort()).toEqual(filesBefore)
    expect(readFileSync(join(memoryDir, 'MEMORY.md'), 'utf-8')).toContain(memoryToken)

    // setWorkspaceRoot rebuilds dependencies; cats still must not construct housekeeping
    // or re-enable native memory injection.
    engine.setWorkspaceRoot(workspace2)
    expect((engine as any).housekeeping).toBeUndefined()
    await engine.afterTurn()
    await engine.refreshSystemPrompt()
    expect(existsSync(jobStorePath)).toBe(false)
    expect(readdirSync(memoryDir).sort()).toEqual(filesBefore)
    expect(systemPrompt(engine)).not.toContain(memoryToken)
    expect(systemPrompt(engine)).not.toContain('# Auto Memory')
  })

  it('cats sandbox denies native memoryDir for reads and writes; native sandbox still allows it (incl. after setWorkspaceRoot)', async () => {
    const root = makeTempRoot('sandbox')
    const workspace = makeWorkspace(root)
    const workspace2 = makeWorkspace(root, 'workspace2')
    const probeMemoryDir = join('D:\\', `nexus-j3a-sandbox-probe-${randomUUID()}`)
    const probeFile = join(probeMemoryDir, 'topic.md')

    const catsEngine = trackEngine(new AgentEngine({
      workspaceRoot: workspace,
      customMemoryDir: probeMemoryDir,
      customProvider: new MockLLMProvider(),
      systemPromptProfile: CATS_PROFILE,
    }))
    const nativeEngine = trackEngine(new AgentEngine({
      workspaceRoot: workspace,
      customMemoryDir: probeMemoryDir,
      customProvider: new MockLLMProvider(),
      systemPromptProfile: NATIVE_PROFILE,
    }))

    // Denied before readOnly early-return / allow-list: both read and write blocked.
    expectNativeMemoryDenied(catsEngine, probeFile)
    for (const readOnly of [false, true]) {
      expect(nativeEngine.getSandboxGuard().validateFileTarget(probeFile, { readOnly }).passed).toBe(true)
    }

    catsEngine.setWorkspaceRoot(workspace2)
    expectNativeMemoryDenied(catsEngine, probeFile)
    expect(existsSync(probeMemoryDir)).toBe(false)
  })

  it('cats sandbox denies default ~/.nexus/projects/<hash>/memory, workspace memoryDir, and temp memoryDir (deny precedes allow-list)', async () => {
    const root = makeTempRoot('sandbox-denied-priority')
    const workspace = makeWorkspace(root)

    // 1) Default native path form under ~/.nexus (constructed via homedir; never written).
    const defaultMemoryDir = join(homedir(), '.nexus', 'projects', `j3a-probe-${randomUUID()}`, 'memory')
    const defaultProbe = join(defaultMemoryDir, 'MEMORY.md')
    const defaultCats = trackEngine(new AgentEngine({
      workspaceRoot: workspace,
      customMemoryDir: defaultMemoryDir,
      customProvider: new MockLLMProvider(),
      systemPromptProfile: CATS_PROFILE,
    }))
    const defaultNative = trackEngine(new AgentEngine({
      workspaceRoot: workspace,
      customMemoryDir: defaultMemoryDir,
      customProvider: new MockLLMProvider(),
      systemPromptProfile: NATIVE_PROFILE,
    }))
    expectNativeMemoryDenied(defaultCats, defaultProbe)
    for (const readOnly of [false, true]) {
      expect(defaultNative.getSandboxGuard().validateFileTarget(defaultProbe, { readOnly }).passed).toBe(true)
    }
    expect(existsSync(defaultMemoryDir)).toBe(false)

    // 2) memoryDir inside workspaceRoot must still be denied for cats (workspace allow cannot win).
    const workspaceMemoryDir = join(workspace, '.j3a-denied-memory')
    const workspaceProbe = join(workspaceMemoryDir, 'topic.md')
    const wsCats = trackEngine(new AgentEngine({
      workspaceRoot: workspace,
      customMemoryDir: workspaceMemoryDir,
      customProvider: new MockLLMProvider(),
      systemPromptProfile: CATS_PROFILE,
    }))
    const wsNative = trackEngine(new AgentEngine({
      workspaceRoot: workspace,
      customMemoryDir: workspaceMemoryDir,
      customProvider: new MockLLMProvider(),
      systemPromptProfile: NATIVE_PROFILE,
    }))
    expectNativeMemoryDenied(wsCats, workspaceProbe)
    for (const readOnly of [false, true]) {
      expect(wsNative.getSandboxGuard().validateFileTarget(workspaceProbe, { readOnly }).passed).toBe(true)
    }
    expect(existsSync(workspaceMemoryDir)).toBe(false)

    // 3) memoryDir inside D:\Temp (os.tmpdir baseline) must still be denied for cats.
    const tempMemoryDir = join(root, 'temp-memory')
    const tempProbe = join(tempMemoryDir, 'topic.md')
    const tempCats = trackEngine(new AgentEngine({
      workspaceRoot: workspace,
      customMemoryDir: tempMemoryDir,
      customProvider: new MockLLMProvider(),
      systemPromptProfile: CATS_PROFILE,
    }))
    expectNativeMemoryDenied(tempCats, tempProbe)
    expect(existsSync(tempMemoryDir)).toBe(false)
  })

  it('cats run blocks /memory (and parameterized /memory) before SlashCommandDispatcher; native /memory unchanged; /help hides cats /memory', async () => {
    const root = makeTempRoot('slash-memory')
    const workspace = makeWorkspace(root)
    const memoryDir = join(root, 'native-memory')
    mkdirSync(memoryDir, { recursive: true })
    const secretToken = 'J3A2_SLASH_MEMORY_SECRET_SHOULD_NOT_LEAK'
    writeFileSync(join(memoryDir, 'MEMORY.md'), `# Memory Index\n\n- ${secretToken}\n`, 'utf-8')

    const catsEngine = trackEngine(new AgentEngine({
      workspaceRoot: workspace,
      customMemoryDir: memoryDir,
      customProvider: new MockLLMProvider(),
      systemPromptProfile: CATS_PROFILE,
    }))
    const catsManager = catsEngine.getMemoryManager()
    const listSpy = vi.spyOn(catsManager, 'listMemories')
    const entryContentSpy = vi.spyOn(catsManager, 'getEntrypointContent')
    const entryPathSpy = vi.spyOn(catsManager, 'getEntrypointPath')
    const catsDispatchSpy = vi.spyOn(catsEngine.getSlashDispatcher(), 'dispatch')

    for (const input of ['/memory', '/memory inspect', '/MEMORY inspect']) {
      const terminal = await catsEngine.run(input)
      expect(terminal.reason).toBe('completed')
      const assistant = [...terminal.messages].reverse().find((m) => m.role === 'assistant')
      expect(assistant?.content).toBe('Native project memory is disabled in Cats sessions.')
      expect(assistant?.content).not.toContain(secretToken)
    }
    expect(catsDispatchSpy).not.toHaveBeenCalled()
    expect(listSpy).not.toHaveBeenCalled()
    expect(entryContentSpy).not.toHaveBeenCalled()
    expect(entryPathSpy).not.toHaveBeenCalled()
    expect(readFileSync(join(memoryDir, 'MEMORY.md'), 'utf-8')).toContain(secretToken)

    // /help in cats omits the unavailable /memory entry but still runs normally.
    const catsHelp = await catsEngine.run('/help')
    const catsHelpReply = [...catsHelp.messages].reverse().find((m) => m.role === 'assistant')?.content ?? ''
    expect(catsHelpReply).toContain('### Available Slash Commands')
    expect(catsHelpReply).not.toContain('`/memory`')
    expect(catsHelpReply).toContain('`/clear`')

    // Native profile /memory behavior and help listing are unchanged.
    const nativeEngine = trackEngine(new AgentEngine({
      workspaceRoot: workspace,
      customMemoryDir: memoryDir,
      customProvider: new MockLLMProvider(),
      systemPromptProfile: NATIVE_PROFILE,
    }))
    const nativeManager = nativeEngine.getMemoryManager()
    const nativeListSpy = vi.spyOn(nativeManager, 'listMemories')
    const nativeEntryContentSpy = vi.spyOn(nativeManager, 'getEntrypointContent')
    const nativeEntryPathSpy = vi.spyOn(nativeManager, 'getEntrypointPath')
    const nativeDispatchSpy = vi.spyOn(nativeEngine.getSlashDispatcher(), 'dispatch')

    const nativeMemoryResult = await nativeEngine.run('/memory inspect')
    expect(nativeMemoryResult.reason).toBe('completed')
    const nativeReply = [...nativeMemoryResult.messages].reverse().find((m) => m.role === 'assistant')?.content ?? ''
    expect(nativeReply).toContain('Persistent Project Memory')
    expect(nativeReply).toContain(secretToken)
    expect(nativeDispatchSpy).toHaveBeenCalledTimes(1)
    expect(nativeListSpy).toHaveBeenCalledTimes(1)
    expect(nativeEntryContentSpy).toHaveBeenCalled()
    expect(nativeEntryPathSpy).toHaveBeenCalled()

    const nativeHelp = await nativeEngine.run('/help')
    const nativeHelpReply = [...nativeHelp.messages].reverse().find((m) => m.role === 'assistant')?.content ?? ''
    expect(nativeHelpReply).toContain('`/memory`')
  })

  it('cats non-desktop run never calls memoryExtractor; native control still does', async () => {
    const root = makeTempRoot('headless-extract')
    const workspace = makeWorkspace(root)
    const catsMemoryDir = join(root, 'cats-native-memory')
    const nativeMemoryDir = join(root, 'native-memory')
    const prompt = 'Remember: always use bun install for package changes'
    const catsJobStore = join(root, 'cats-jobs', 'memory-jobs.json')

    const catsEngine = trackEngine(new AgentEngine({
      workspaceRoot: workspace,
      customMemoryDir: catsMemoryDir,
      customProvider: new MockLLMProvider(),
      memoryExtraction: 'regex',
      memoryPolicy: { autoMemoryEnabled: true, extractMemoriesEnabled: true },
      memoryJobStorePath: catsJobStore,
      systemPromptProfile: CATS_PROFILE,
    }))
    const catsExtractSpy = vi.spyOn((catsEngine as any).memoryExtractor, 'extractFromTurn').mockResolvedValue([])

    const catsTerminal = await catsEngine.run(prompt)
    expect(catsTerminal.reason).toBe('completed')
    expect(catsExtractSpy).not.toHaveBeenCalled()
    expect(existsSync(catsMemoryDir)).toBe(false)
    expect(existsSync(catsJobStore)).toBe(false)

    const nativeEngine = trackEngine(new AgentEngine({
      workspaceRoot: workspace,
      customMemoryDir: nativeMemoryDir,
      customProvider: new MockLLMProvider(),
      memoryExtraction: 'regex',
      memoryPolicy: { autoMemoryEnabled: true, extractMemoriesEnabled: true },
      systemPromptProfile: NATIVE_PROFILE,
    }))
    const nativeExtractSpy = vi.spyOn((nativeEngine as any).memoryExtractor, 'extractFromTurn').mockResolvedValue([])

    const nativeTerminal = await nativeEngine.run(prompt)
    expect(nativeTerminal.reason).toBe('completed')
    expect(nativeExtractSpy).toHaveBeenCalledTimes(1)
    expect((nativeExtractSpy.mock.calls[0]?.[0] as LLMMessage[] | undefined)?.some((m) => m.role === 'user')).toBe(true)
  })
})