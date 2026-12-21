import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { AgentEngine } from '../src/main/agent/core/AgentEngine'
import { MockLLMProvider } from '../src/main/agent/providers/LLMProvider'
import type { AgentEvent } from '../src/shared/types'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'

describe('AgentEngine Memory Architecture E2E', () => {
  let tempWorkspace: string
  let customMemDir: string

  beforeEach(() => {
    tempWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-agent-e2e-ws-'))
    customMemDir = path.join(tempWorkspace, '.nexus', 'memory')
  })

  afterEach(() => {
    try {
      fs.rmSync(tempWorkspace, { recursive: true, force: true })
    } catch {
      // ignore
    }
  })

  it('should discover NEXUS.md and inject into system prompt on run', async () => {
    fs.writeFileSync(
      path.join(tempWorkspace, 'NEXUS.md'),
      '# Team Guideline\n- Always use bun test\n- Never skip linting',
      'utf-8'
    )

    const engine = new AgentEngine({
      workspaceRoot: tempWorkspace,
      customMemoryDir: customMemDir,
      customProvider: new MockLLMProvider()
    })

    const terminal = await engine.run('Hello agent!')
    expect(terminal.reason).toBe('completed')

    const history = engine.getConversationHistory()
    const systemMsg = history.find((m) => m.role === 'system')
    expect(systemMsg).toBeDefined()
    expect(systemMsg?.content).toContain('# Project Instructions (from NEXUS.md)')
    expect(systemMsg?.content).toContain('Always use bun test')
    expect(systemMsg?.content).toContain('# Auto Memory')
  })

  it('should trigger silent memory extraction and persist memory item upon turn completion', async () => {
    const emittedEvents: AgentEvent[] = []
    const engine = new AgentEngine({
      workspaceRoot: tempWorkspace,
      customMemoryDir: customMemDir,
      customProvider: new MockLLMProvider()
    })

    engine.on('event', (evt: AgentEvent) => {
      emittedEvents.push(evt)
    })

    const userPrompt = 'Remember: never touch package-lock.json directly, always use bun install'
    const terminal = await engine.run(userPrompt)
    expect(terminal.reason).toBe('completed')

    // 轮询等待后台异步抽取(固定 100ms 在全量套件负载下偶发不足,曾致 memoryUpdatedEvt 未到)
    const deadline = Date.now() + 2000
    let memoryUpdatedEvt = emittedEvents.find((e) => e.type === 'memory_updated')
    while (!memoryUpdatedEvt && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25))
      memoryUpdatedEvt = emittedEvents.find((e) => e.type === 'memory_updated')
    }
    expect(memoryUpdatedEvt).toBeDefined()

    // Verify file on disk
    const memManager = engine.getMemoryManager()
    const items = await memManager.listMemories()
    expect(items.length).toBeGreaterThan(0)
    expect(items[0].type).toBe('feedback')
    expect(items[0].content).toContain('bun install')

    // Run another turn and check that the saved memory is now in the system prompt
    await engine.run('How should I install packages?')
    const history = engine.getConversationHistory()
    const systemMsg = history.find((m) => m.role === 'system')
    expect(systemMsg?.content).toContain(items[0].name)
  })

  it('should inject bounded summary (not full index) when memory_summary.md exists', async () => {
    fs.mkdirSync(customMemDir, { recursive: true })
    fs.writeFileSync(
      path.join(customMemDir, 'MEMORY.md'),
      '# Memory Index\n\n- [Legacy Topic](feedback_legacy.md) — legacy-index-line-should-not-inject\n',
      'utf-8'
    )
    fs.writeFileSync(
      path.join(customMemDir, 'memory_summary.md'),
      '# Memory Summary\n\n## User Profile\n- data scientist, prefers concise answers\n',
      'utf-8'
    )

    const engine = new AgentEngine({
      workspaceRoot: tempWorkspace,
      customMemoryDir: customMemDir,
      customProvider: new MockLLMProvider()
    })
    await engine.run('Hello agent!')

    const systemMsg = engine.getConversationHistory().find((m) => m.role === 'system')
    expect(systemMsg?.content).toContain('# Auto Memory')
    expect(systemMsg?.content).toContain('========= MEMORY_SUMMARY BEGINS =========')
    expect(systemMsg?.content).toContain('prefers concise answers')
    // read_path 决策边界提示注入,全量索引不再注入
    expect(systemMsg?.content).toContain('Skip memory ONLY when the request is clearly self-contained')
    expect(systemMsg?.content).not.toContain('## Current MEMORY.md Index')
    expect(systemMsg?.content).not.toContain('legacy-index-line-should-not-inject')
  })

  it('should compact conversation history when message tokens exceed threshold', async () => {
    const emittedEvents: AgentEvent[] = []
    const engine = new AgentEngine({
      workspaceRoot: tempWorkspace,
      customMemoryDir: customMemDir,
      customProvider: new MockLLMProvider()
    })

    // Set a very low compaction threshold for test（Codex 语义：autoCompactTokenLimit = min(配置, 90%×窗口)）
    const compactor = engine.getCompactor() as any
    compactor.autoCompactTokenLimit = 150

    engine.on('event', (evt: AgentEvent) => {
      emittedEvents.push(evt)
    })

    // Seed historical messages
    const initial = [
      { role: 'user' as const, content: 'Long request 1: ' + 'X'.repeat(300) },
      { role: 'assistant' as const, content: 'Long response 1: ' + 'Y'.repeat(300) }
    ]

    await engine.run('What is next?', { initialMessages: initial })

    const compactedEvt = emittedEvents.find((e) => e.type === 'compacted')
    expect(compactedEvt).toBeDefined()

    const history = engine.getConversationHistory()
    // Codex 对齐：摘要以 user 角色带 SUMMARY_PREFIX 注入（旧 [compact_boundary] 已移除）
    const hasCodexSummary = history.some(
      (m) => m.role === 'user' && m.content?.includes('Another language model started to solve this problem')
    )
    expect(hasCodexSummary).toBe(true)
  })

  // CM-2.1（Claude Code v2.1.311 对齐）：压缩重写历史后，system prompt 必须
  // 反映磁盘上的最新记忆/指令，而非压缩前的陈旧快照。
  it('refreshes the system prompt after compaction so memory is not stale', async () => {
    fs.mkdirSync(customMemDir, { recursive: true })
    fs.writeFileSync(
      path.join(customMemDir, 'MEMORY.md'),
      '# Memory Index\n\n- [Old](old.md) — stale-before-compaction\n',
      'utf-8'
    )

    const provider = new MockLLMProvider()
    const originalChat = provider.chatStream.bind(provider)
    let rewrote = false
    // 压缩摘要的 provider 调用发生在"压缩后重刷"之前——在此改写记忆文件，
    // 模拟 turn 进行中记忆被更新（后台抽取/主 Agent 写入）。
    provider.chatStream = (async (messages: any, tools: any, onChunk: any) => {
      if (!rewrote) {
        rewrote = true
        fs.writeFileSync(
          path.join(customMemDir, 'MEMORY.md'),
          '# Memory Index\n\n- [New](new.md) — fresh-after-compaction\n',
          'utf-8'
        )
      }
      return originalChat(messages, tools, onChunk)
    }) as any

    const engine = new AgentEngine({
      workspaceRoot: tempWorkspace,
      customMemoryDir: customMemDir,
      customProvider: provider
    })
    ;(engine.getCompactor() as any).autoCompactTokenLimit = 150

    const initial = [
      { role: 'user' as const, content: 'Long request 1: ' + 'X'.repeat(300) },
      { role: 'assistant' as const, content: 'Long response 1: ' + 'Y'.repeat(300) }
    ]
    await engine.run('What is next?', { initialMessages: initial })

    const systemMsg = engine.getConversationHistory().find((m) => m.role === 'system')
    expect(systemMsg?.content).toContain('fresh-after-compaction')
    expect(systemMsg?.content).not.toContain('stale-before-compaction')
  })

  it('does not re-refresh the system prompt when no compaction happened', async () => {
    const engine = new AgentEngine({
      workspaceRoot: tempWorkspace,
      customMemoryDir: customMemDir,
      customProvider: new MockLLMProvider()
    })
    let calls = 0
    const original = engine.refreshSystemPrompt.bind(engine)
    engine.refreshSystemPrompt = async () => {
      calls++
      return original()
    }

    await engine.run('Hello agent!')
    expect(calls).toBe(1)
  })

  it('replaces a caller-supplied system message with the freshly built prompt', async () => {
    const engine = new AgentEngine({
      workspaceRoot: tempWorkspace,
      customMemoryDir: customMemDir,
      customProvider: new MockLLMProvider()
    })

    await engine.run('hello', {
      initialMessages: [
        { role: 'system', content: 'STALE-CALLER-SYSTEM' },
        { role: 'user', content: 'prior turn' }
      ]
    })

    const systems = engine.getConversationHistory().filter((m) => m.role === 'system')
    expect(systems.length).toBe(1)
    expect(systems[0].content).toContain('# Auto Memory')
    expect(systems[0].content).not.toContain('STALE-CALLER-SYSTEM')
  })
})
