import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { AgentEngine } from '../../src/main/agent/core/AgentEngine'
import { viewFileTool } from '../../src/main/agent/tools/fileTools'
import { SubagentManager, createSubagentTools, loadBuiltInRolesOnly } from '../../src/main/agent/subagents'
import type { ILLMProvider, LLMMessage, LLMStreamChunk } from '../../src/main/agent/providers/LLMProvider'
import { MockLLMProvider } from '../../src/main/agent/providers/LLMProvider'
import { startServer } from '../../src/server/index'

/**
 * R9 子代理 E2E — 三条真实链路(非 mock 管理器直调):
 *   1. 引擎级:真实 AgentEngine + 真实 query/StreamingToolExecutor → 模型真实调用
 *      spawn_agent → 子代理真实跑 query 循环并真实执行 view_file → wait_agent
 *      取回结果 → 父回合完成。
 *   2. fork 链路:spawn_agent{fork_context:true} 经真实 getParentMessages 接线,
 *      子代理首轮请求含父历史副本 + 身份提示。
 *   3. 网关级:真实 startServer + 真实 WebSocket + createDefaultAgentEngine 装配
 *      (customProvider 接线)→ 模型经 WS 会话驱动 spawn/wait → turn 结束 dispose。
 *
 * 模型侧用"按消息内容路由"的调度器(而非静态脚本):父子共用同一 provider,
 * 读写交错下静态队列会乱序;按 system 提示词/工具结果路由是确定的。
 */

interface ScriptedReply {
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>
  content?: string
}

class DispatchProvider implements ILLMProvider {
  public calls: LLMMessage[][] = []
  constructor(private dispatch: (messages: LLMMessage[]) => ScriptedReply) {}
  async chatStream(
    messages: LLMMessage[],
    _tools: unknown,
    onChunk: (chunk: LLMStreamChunk) => void
  ) {
    this.calls.push([...messages])
    const reply = this.dispatch(messages)
    if (reply.content) onChunk({ content: reply.content })
    if (reply.toolCalls) {
      onChunk({
        toolCalls: reply.toolCalls.map((tc) => ({ id: tc.id, name: tc.name, arguments: JSON.stringify(tc.arguments) })),
        completedToolCalls: reply.toolCalls.map((tc) => ({ id: tc.id, name: tc.name, arguments: JSON.stringify(tc.arguments) })),
      })
    }
    return {
      fullThinking: '',
      fullContent: reply.content ?? '',
      toolCalls: reply.toolCalls ?? [],
    }
  }
}

function flat(messages: LLMMessage[]): string {
  return messages.map((m) => `${m.role}:${m.content ?? ''}`).join('\n')
}

function toolResults(messages: LLMMessage[]): string {
  return messages
    .filter((m) => m.role === 'tool')
    .map((m) => m.content ?? '')
    .join('\n')
}

/** Common parent-side routing: spawn → wait(dynamic agent_id) → final. */
function parentRoute(messages: LLMMessage[], spawnArgs: Record<string, unknown>, finalText: string): ScriptedReply {
  const results = toolResults(messages)
  if (!results.includes('agent_id')) {
    return { toolCalls: [{ id: 'p_spawn', name: 'spawn_agent', arguments: spawnArgs }] }
  }
  if (!results.includes('timed_out')) {
    const id = /"agent_id":"([0-9a-f-]+)"/.exec(results)?.[1]
    if (!id) throw new Error('e2e: cannot extract agent_id from spawn result: ' + results)
    return { toolCalls: [{ id: 'p_wait', name: 'wait_agent', arguments: { targets: [id], timeout_ms: 30000 } }] }
  }
  return { content: finalText }
}

function makeEngine(provider: ILLMProvider, workspaceRoot: string) {
  const engine = new AgentEngine({
    workspaceRoot,
    customProvider: provider,
    memoryExtraction: 'regex',
  })
  const registry = engine.getToolRegistry()
  registry.registerTool(viewFileTool)
  const roles = loadBuiltInRolesOnly()
  const manager = new SubagentManager({
    workspaceRoot,
    toolRegistry: registry,
    getProvider: () => engine.getProvider(),
    roles,
    // 与 createDefaultAgentEngine 同款接线:指令段继承 + 终态通知入队引擎
    getInheritedInstructions: () => engine.getSubagentContextSections(),
    notifyTerminal: (n) => {
      engine.queueSubagentNotification(
        `[subagent_notification] ${JSON.stringify(n)} (collect results with wait_agent)`
      )
    },
  })
  for (const tool of createSubagentTools({
    getManager: () => manager,
    roles,
    getParentMessages: () => engine.getConversationHistory(),
  })) {
    registry.registerTool(tool)
  }
  return { engine, manager }
}

describe('E2E — 子代理引擎级链路(真实 AgentEngine + 真实 query 循环)', () => {
  let workspace: string

  beforeAll(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-r9-e2e-'))
  })

  afterAll(() => {
    try {
      fs.rmSync(workspace, { recursive: true, force: true })
    } catch {
      // ignore
    }
  })

  it('真实回合:spawn_agent → 子代理真实执行 view_file → wait_agent 取回结果', async () => {
    const answerFile = path.join(workspace, 'answer.txt')
    fs.writeFileSync(answerFile, 'The secret code is 4242.')

    const provider = new DispatchProvider((messages) => {
      const system = messages.find((m) => m.role === 'system')?.content ?? ''
      if (system.includes('exploration subagent')) {
        if (messages.some((m) => m.role === 'tool')) {
          return { content: 'The secret code is 4242.' }
        }
        return {
          toolCalls: [{ id: 'sub_read', name: 'view_file', arguments: { path: answerFile } }],
        }
      }
      return parentRoute(
        messages,
        { message: 'Find the secret code in the file you can read', agent_type: 'explore', task_name: 'e2e_scan' },
        'Subagent reported: The secret code is 4242.'
      )
    })
    const { engine, manager } = makeEngine(provider, workspace)
    try {
      const terminal = await engine.run('Find the secret code', { sessionId: 'r9-e2e-engine' })
      expect(terminal.reason).toBe('completed')
      const lastAssistant = [...terminal.messages].reverse().find((m) => m.role === 'assistant' && m.content)
      expect(lastAssistant?.content).toContain('4242')

      // 子代理真的执行了 read-only 工具(其历史含 view_file 的 tool 结果)
      const childCalls = provider.calls.filter((c) =>
        (c[0]?.content ?? '').includes('exploration subagent')
      )
      expect(childCalls.length).toBeGreaterThanOrEqual(1)
      const childTurn = provider.calls.find((c) => flat(c).includes('The secret code is 4242') && c.some((m) => m.role === 'tool'))
      expect(childTurn).toBeDefined()

      // wait_agent 的结果真实回到了父上下文(工具结果含 FINAL 消息)
      const waitResult = toolResults(terminal.messages)
      expect(waitResult).toContain('timed_out')
      expect(waitResult).toContain('completed')
      expect(waitResult).toContain('4242')
      expect(manager.list().length).toBe(1) // 完成后仍占额度(契约语义)
    } finally {
      await engine.dispose()
    }
  })

  it('fork 链路:spawn_agent{fork_context} → 子代理首轮含父历史副本与身份提示', async () => {
    const provider = new DispatchProvider((messages) => {
      const system = messages.find((m) => m.role === 'system')?.content ?? ''
      if (system.includes('autonomous subagent')) {
        return { content: 'Handshake confirmed.' }
      }
      return parentRoute(
        messages,
        { message: 'Confirm the handshake you inherited', fork_context: true, task_name: 'e2e_fork' },
        'Fork child confirmed the handshake.'
      )
    })
    const { engine } = makeEngine(provider, workspace)
    try {
      const terminal = await engine.run('The secret handshake is ALPHA', { sessionId: 'r9-e2e-fork' })
      expect(terminal.reason).toBe('completed')

      // 子代理首轮请求(system 即 general role 提示):含父用户消息副本与身份提示,
      // 且 system 槽位只有一个——父 system 不混入。
      const childFirstCall = provider.calls.find(
        (c) => (c[0]?.content ?? '').includes('autonomous subagent')
      )
      expect(childFirstCall).toBeDefined()
      const childFlat = flat(childFirstCall!)
      expect(childFlat).toContain('secret handshake is ALPHA') // 父历史副本
      expect(childFlat).toContain('newly spawned child agent') // 身份提示
      const systemMessages = childFirstCall!.filter((m) => m.role === 'system')
      expect(systemMessages.length).toBe(1)
      expect(systemMessages[0]?.content).toContain('autonomous subagent')
    } finally {
      await engine.dispose()
    }
  })

  it('终态通知链路:turn1 fire-and-forget spawn → 子代理完成 → turn2 父模型可见通知', async () => {
    const provider = new DispatchProvider((messages) => {
      const system = messages.find((m) => m.role === 'system')?.content ?? ''
      if (system.includes('autonomous subagent')) {
        return { content: 'Background job done.' }
      }
      if (messages.some((m) => m.role === 'user' && (m.content ?? '').includes('What happened while I was away'))) {
        // turn 2:通知必须已冲刷进历史,否则回错答案 → 断言失败
        return flat(messages).includes('subagent_notification')
          ? { content: 'NOTIFIED: subagent completed.' }
          : { content: 'NOT SEEN YET.' }
      }
      const results = toolResults(messages)
      if (!results.includes('agent_id')) {
        return {
          toolCalls: [{ id: 'n_spawn', name: 'spawn_agent', arguments: { message: 'Background job', task_name: 'notify_e2e' } }],
        }
      }
      return { content: 'Spawned, moving on.' } // fire-and-forget:不 wait,turn 1 结束
    })
    const { engine, manager } = makeEngine(provider, workspace)
    try {
      const t1 = await engine.run('Start a background job', { sessionId: 'r9-e2e-notify' })
      expect(t1.reason).toBe('completed')

      // 子代理在后台完成;wait 落定后通知必然已入队(finally 同步段先于 waiter)
      const id = manager.list()[0].agent_id
      const outcome = await manager.wait([id], 5000)
      expect(outcome.results[0].status).toBe('completed')

      const t2 = await engine.run('What happened while I was away?', { sessionId: 'r9-e2e-notify' })
      expect(t2.reason).toBe('completed')
      const lastAssistant = [...t2.messages].reverse().find((m) => m.role === 'assistant' && m.content)
      expect(lastAssistant?.content).toContain('NOTIFIED: subagent completed.')

      // turn 2 的模型请求真实含通知消息(冲刷发生在新 user 消息之前)
      const turn2Call = provider.calls.find((c) => flat(c).includes('What happened while I was away'))
      expect(turn2Call).toBeDefined()
      const turn2Flat = flat(turn2Call!)
      expect(turn2Flat).toContain('subagent_notification')
      expect(turn2Flat).toContain('"status":"completed"')
      expect(turn2Flat.indexOf('subagent_notification')).toBeLessThan(turn2Flat.indexOf('What happened while I was away'))
    } finally {
      await engine.dispose()
    }
  })
})

describe('E2E — 子代理网关链路(真实 startServer + 真实 WS + createDefaultAgentEngine 装配)', () => {
  const PORT = 3579
  const SESSION = 'r9-e2e-gateway'
  let server: any
  let patched: any = null
  const originalChatStream = (MockLLMProvider.prototype as any).chatStream

  beforeAll(() => {
    // 按消息内容路由的原型补丁(server 内部 new MockLLMProvider())。网关路径
    // 直接驱动 query、不经 engine.run,记忆抽取旁路实际不可达;未匹配任何
    // 分支的形状会落入最末兜底分支(返回纯文本)。
    patched = async function (this: any, messages: LLMMessage[], _t: unknown, onChunk: (c: LLMStreamChunk) => void) {
      const system = messages.find((m) => m.role === 'system')?.content ?? ''
      const results = messages.filter((m) => m.role === 'tool').map((m) => m.content ?? '').join('\n')
      const firstUser = messages.find((m) => m.role === 'user')?.content ?? ''
      let reply: ScriptedReply
      if (system.includes('autonomous subagent')) {
        // 子代理:'OMEGA' 只经 fork 副本的父 user 消息到达,'BETA' 只经 fork
        // 副本的父工具结果到达——两者同时在场才证明 live 快照(而非初值兜底)
        // 真正投递了 turn 内累积上下文。
        if (messages.some((m) => (m.content ?? '').includes('OMEGA'))) {
          reply = messages.some((m) => (m.content ?? '').includes('BETA'))
            ? { content: 'Handshake confirmed: OMEGA and BETA.' }
            : { content: 'I see OMEGA only.' }
        } else if (messages.some((m) => (m.content ?? '').includes('stage-one'))) {
          reply = { content: 'The stage-one code is BETA.' }
        } else {
          reply = { content: 'The gateway code is 777.' }
        }
      } else if (firstUser.includes('handshake passphrase')) {
        // fork 场景父回合:spawn(非 fork,收 BETA)→ wait → spawn(fork)→
        // wait → final。spawn/wait 结果计数驱动状态机("status":"running" 仅
        // 出现于 spawn 结果,timed_out 仅出现于 wait 结果)。
        const spawnCount = (results.match(/"status":"running"/g) ?? []).length
        const waitCount = (results.match(/"timed_out"/g) ?? []).length
        const lastId = [...results.matchAll(/"agent_id":"([0-9a-f-]+)"/g)].map((m) => m[1]).pop()
        if (spawnCount === 0) {
          reply = {
            toolCalls: [
              { id: 'f_spawn1', name: 'spawn_agent', arguments: { message: 'Report the stage-one code', task_name: 'e2e_gateway_stage1' } },
            ],
          }
        } else if (waitCount === 0) {
          reply = { toolCalls: [{ id: 'f_wait1', name: 'wait_agent', arguments: { targets: [lastId], timeout_ms: 30000 } }] }
        } else if (spawnCount === 1) {
          reply = {
            toolCalls: [
              { id: 'f_spawn2', name: 'spawn_agent', arguments: { message: 'Confirm everything you inherited', fork_context: true, task_name: 'e2e_gateway_fork' } },
            ],
          }
        } else if (waitCount === 1) {
          reply = { toolCalls: [{ id: 'f_wait2', name: 'wait_agent', arguments: { targets: [lastId], timeout_ms: 30000 } }] }
        } else {
          reply = { content: 'Fork child confirmed everything.' }
        }
      } else if (!results.includes('agent_id')) {
        reply = {
          toolCalls: [
            { id: 'g_spawn', name: 'spawn_agent', arguments: { message: 'Report the gateway code', task_name: 'e2e_gateway' } },
          ],
        }
      } else if (!results.includes('timed_out')) {
        const id = /"agent_id":"([0-9a-f-]+)"/.exec(results)?.[1]
        reply = { toolCalls: [{ id: 'g_wait', name: 'wait_agent', arguments: { targets: [id], timeout_ms: 30000 } }] }
      } else {
        reply = { content: 'Gateway subagent reported: The gateway code is 777.' }
      }
      if (reply.content) onChunk({ content: reply.content })
      return { fullThinking: '', fullContent: reply.content ?? '', toolCalls: reply.toolCalls ?? [] }
    }
    ;(MockLLMProvider.prototype as any).chatStream = patched
    server = startServer(PORT, '127.0.0.1')
  })

  afterAll(() => {
    server?.stop(true)
    // 赋值覆盖了原型自有属性;delete 会永久丢方法,必须还原为原引用
    ;(MockLLMProvider.prototype as any).chatStream = originalChatStream
  })

  function waitFor(messages: any[], timeoutMs: number, pred: (m: any) => boolean): Promise<any> {
    return new Promise((resolve, reject) => {
      const started = Date.now()
      const timer = setInterval(() => {
        const found = messages.find(pred)
        if (found) {
          clearInterval(timer)
          resolve(found)
        } else if (Date.now() - started > timeoutMs) {
          clearInterval(timer)
          reject(new Error('waitFor timeout | received: ' + messages.map((m) => m.type).join(',')))
        }
      }, 50)
    })
  }

  it('WS 会话驱动 spawn/wait 全链路,子代理结果回到父回合', async () => {
    const messages: any[] = []
    const ws = await new Promise<WebSocket>((resolve, reject) => {
      const sock = new WebSocket(`ws://127.0.0.1:${PORT}/ws/${SESSION}`)
      sock.onopen = () => resolve(sock)
      sock.onerror = (e) => reject(new Error('ws connect failed: ' + String(e)))
      sock.onmessage = (ev) => messages.push(JSON.parse(String(ev.data)))
    })
    try {
      ws.send(JSON.stringify({ type: 'user_message', content: 'ask the subagent for the code' }))

      const spawnDone = await waitFor(messages, 20000, (m) => m.type === 'tool_use_complete' && m.toolName === 'spawn_agent')
      expect(spawnDone).toBeDefined()
      await waitFor(messages, 20000, (m) => m.type === 'tool_use_complete' && m.toolName === 'wait_agent')

      // wait_agent 的工具结果广播中含子代理最终消息。谓词锁定 wait 结果专属的
      // timed_out 字段——不能只用 '777'(spawn 结果的随机 UUID 可能恰好含 777,
      // 曾致偶发假失败)。
      const waitResult = await waitFor(
        messages,
        20000,
        (m) => m.type === 'tool_result' && String(m.content ?? '').includes('timed_out')
      )
      expect(String(waitResult.content)).toContain('completed')
      expect(String(waitResult.content)).toContain('777')

      await waitFor(messages, 20000, (m) => m.type === 'message_complete')
    } finally {
      ws.close()
    }
  })

  it('WS fork_context:子代理继承 turn 内累积的父上下文(onMessagesUpdated 网关接线)', async () => {
    const messages: any[] = []
    const ws = await new Promise<WebSocket>((resolve, reject) => {
      const sock = new WebSocket(`ws://127.0.0.1:${PORT}/ws/${SESSION}-fork`)
      sock.onopen = () => resolve(sock)
      sock.onerror = (e) => reject(new Error('ws connect failed: ' + String(e)))
      sock.onmessage = (ev) => messages.push(JSON.parse(String(ev.data)))
    })
    try {
      ws.send(JSON.stringify({ type: 'user_message', content: 'The handshake passphrase is OMEGA; ask the children to confirm it' }))

      // 第一段:非 fork 子代理报出 BETA(此暗语只存在于它的任务结果里)
      await waitFor(
        messages,
        20000,
        (m) => m.type === 'tool_result' && String(m.content ?? '').includes('The stage-one code is BETA')
      )

      // 第二段:fork 子代理必须同时看到 OMEGA(父 user 消息)与 BETA(父
      // 工具结果)才确认——任一缺失都说明 live 快照没有真正投递 turn 内
      // 累积上下文(只有初值兜底时会退化成 'I see OMEGA only.')
      const forkSpawn = await waitFor(
        messages,
        20000,
        (m) =>
          m.type === 'tool_use_complete' &&
          m.toolName === 'spawn_agent' &&
          String((m as any).input?.fork_context) === 'true'
      )
      expect(forkSpawn).toBeDefined()
      const waitResult = await waitFor(
        messages,
        20000,
        (m) => m.type === 'tool_result' && String(m.content ?? '').includes('Handshake confirmed: OMEGA and BETA')
      )
      expect(String(waitResult.content)).toContain('"status":"completed"')

      await waitFor(messages, 20000, (m) => m.type === 'message_complete')
    } finally {
      ws.close()
    }
  })
})
