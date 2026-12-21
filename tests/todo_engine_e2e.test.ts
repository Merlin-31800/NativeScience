import { describe, it, expect } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { createDefaultAgentEngine, AgentEngine } from '../src/main/agent'
import { MockLLMProvider } from '../src/main/agent/providers/LLMProvider'
import { getSessionTodos, resetSessionTodosForTest } from '../src/main/agent/tools/coreTools'
import { getSessionTasks, resetSessionTasksForTest } from '../src/main/agent/tools/taskListTools'
import type { AgentEvent, TodoItem } from '../src/shared/types'

/**
 * TodoWrite 生产同构链路 E2E(唯一 mock 是 LLM):
 * 真实 AgentEngine + 真实 query 循环 + 真实 StreamingToolExecutor 门控 + 真实工具执行。
 * 模型(mock)真实发起 TodoWrite tool_use → 工具真实落存储 → todo_updated 经真实 emit
 * 管道发布。区别于 GUI 脚本的注入式演示:这里证明"模型调用 → 工具执行 → 事件发布"
 * 整段;GUI 脚本则证明"事件 → UI"。两段合起来才是完整链路。
 */
describe('TodoWrite 引擎级真链路(真实 query 循环,唯一 mock 是 LLM)', () => {
  it('turn1 模型发起 TodoWrite → 事件真实 emit + 存储可见;turn2 全部完成 → 勾选可见;turn3 TodoRead 同链路', async () => {
    resetSessionTodosForTest()
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-todo-engine-'))
    try {
      const provider = new MockLLMProvider()
      provider.queueResponse({
        content: '我先建任务清单跟踪进度:',
        toolCalls: [
          {
            id: 'call_todo_1',
            name: 'TodoWrite',
            arguments: {
              todos: [
                { content: 'Inspect codebase', status: 'completed', activeForm: 'Inspecting codebase' },
                { content: 'Implement panel', status: 'in_progress', activeForm: 'Implementing panel' },
                { content: 'Run tests', status: 'pending', activeForm: 'Running tests' },
              ],
            },
          },
        ],
      })
      provider.queueResponse({ content: '任务清单已建立,开始执行。' })

      // 生产同构装配:与主进程同一 createDefaultAgentEngine(完整默认工具目录);
      // 记忆抽取显式 regex——否则 llm 模式的后台抽取子循环会消费 mock 队列并挂起回合
      const engine = createDefaultAgentEngine({ workspaceRoot: workspace, customProvider: provider, memoryExtraction: 'regex' })
      const events: AgentEvent[] = []
      engine.on('event', (e: AgentEvent) => events.push(e))

      const sessionId = 'todo-e2e-session'
      const terminal = await engine.run('帮我实现任务清单面板', { sessionId })
      expect(terminal.reason).toBe('completed')

      // 1) 工具调用在真实流里出现且执行成功
      const start = events.find((e) => e.type === 'tool_call_start' && e.toolCall.name === 'TodoWrite')
      expect(start).toBeDefined()
      const complete = events.find((e) => e.type === 'tool_call_complete' && (e as any).result.name === 'TodoWrite')
      expect(complete).toBeDefined()
      expect((complete as any).result.isError).toBeFalsy()

      // 2) todo_updated 经真实 emit 管道发布,载荷=模型写入的清单
      const todoEvt = events.find((e) => e.type === 'todo_updated') as any
      expect(todoEvt).toBeDefined()
      expect(todoEvt.todos.map((t: TodoItem) => t.content)).toEqual(['Inspect codebase', 'Implement panel', 'Run tests'])
      expect(todoEvt.todos[1].status).toBe('in_progress')

      // 3) 会话级存储真实可读(TodoRead 同源)
      expect(getSessionTodos(sessionId).length).toBe(3)

      // 4) turn2:全部完成 → 事件保留 completed 勾选,存储仍可读
      provider.queueResponse({
        content: '收尾:',
        toolCalls: [
          {
            id: 'call_todo_2',
            name: 'TodoWrite',
            arguments: {
              todos: [
                { content: 'Inspect codebase', status: 'completed', activeForm: 'Inspecting codebase' },
                { content: 'Implement panel', status: 'completed', activeForm: 'Implementing panel' },
                { content: 'Run tests', status: 'completed', activeForm: 'Running tests' },
              ],
            },
          },
        ],
      })
      provider.queueResponse({ content: '全部完成。' })
      const clearedEvents: AgentEvent[] = []
      const onCleared = (e: AgentEvent) => { if (e.type === 'todo_updated') clearedEvents.push(e) }
      engine.on('event', onCleared)
      const t2 = await engine.run('继续收尾', { sessionId })
      expect(t2.reason).toBe('completed')
      engine.off('event', onCleared)
      expect(clearedEvents.length).toBe(1)
      expect((clearedEvents[0] as any).todos).toEqual([
        { content: 'Inspect codebase', status: 'completed', activeForm: 'Inspecting codebase' },
        { content: 'Implement panel', status: 'completed', activeForm: 'Implementing panel' },
        { content: 'Run tests', status: 'completed', activeForm: 'Running tests' },
      ])
      // 完成态仍保留在 UI 与存储中,后续显式空列表才隐藏面板
      expect(getSessionTodos(sessionId)).toHaveLength(3)
      expect(getSessionTodos(sessionId).every((t) => t.status === 'completed')).toBe(true)

      // 5) turn3:TodoRead 同链路可被模型调用,返回当前清单(3 条已完成,存储保留)
      provider.queueResponse({
        content: '查一下清单:',
        toolCalls: [{ id: 'call_read_1', name: 'TodoRead', arguments: {} }],
      })
      provider.queueResponse({ content: '清单为空,无需继续。' })
      await engine.run('现在清单是什么状态', { sessionId })
      const read = events.find((e) => e.type === 'tool_call_complete' && (e as any).result.name === 'TodoRead') as any
      expect(read).toBeDefined()
      expect(read.result.isError).toBeFalsy()
      expect(JSON.parse(String(read.result.content ?? read.result.output))).toHaveLength(3)
    } finally {
      await fs.rm(workspace, { recursive: true, force: true })
      resetSessionTodosForTest()
      resetSessionTasksForTest()
    }
  })

  it('官方 Task 四件套同链路:Create(取ID) → Update(in_progress) → List → Update(deleted 移除) → 面板事件', async () => {
    resetSessionTodosForTest()
    resetSessionTasksForTest()
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-task-engine-'))
    try {
      const provider = new MockLLMProvider()
      const engine = createDefaultAgentEngine({ workspaceRoot: workspace, customProvider: provider, memoryExtraction: 'regex' })
      const events: AgentEvent[] = []
      engine.on('event', (e: AgentEvent) => events.push(e))

      const sessionId = 'task-e2e-session'
      // 回合1:Create → 从结果取 ID → Update in_progress → 收尾
      provider.queueResponse({ content: '建任务:', toolCalls: [{ id: 'tc1', name: 'TaskCreate', arguments: { subject: 'Run tests', activeForm: 'Running tests' } }] })
      provider.queueResponse({ content: '开工:', toolCalls: [] })
      await engine.run('建任务并开工', { sessionId })

      const createDone = events.find((e) => e.type === 'tool_call_complete' && (e as any).result.name === 'TaskCreate') as any
      expect(createDone?.result.isError).toBeFalsy()
      const created = JSON.parse(String(createDone.result.content ?? createDone.result.output)) as { task: { id: string } }
      expect(created.task.id).toMatch(/^task_/)

      // 面板事件:TaskCreate → todo_updated(content=subject)
      const evt1 = events.find((e) => e.type === 'todo_updated') as any
      expect(evt1.todos).toEqual([{ content: 'Run tests', status: 'pending', activeForm: 'Running tests' }])

      // 回合2:Update(in_progress,键名修复用 id) → List → Update(deleted 移除)
      provider.queueResponse({ content: '推进:', toolCalls: [{ id: 'tu1', name: 'TaskUpdate', arguments: { id: created.task.id, status: 'in_progress' } }] })
      provider.queueResponse({ content: '清点:', toolCalls: [{ id: 'tl1', name: 'TaskList', arguments: {} }] })
      provider.queueResponse({ content: '移除:', toolCalls: [{ id: 'tu2', name: 'TaskUpdate', arguments: { task_id: created.task.id, status: 'deleted' } }] })
      provider.queueResponse({ content: '完成。' })
      await engine.run('推进、清点然后移除', { sessionId })

      const listDone = events.find((e) => e.type === 'tool_call_complete' && (e as any).result.name === 'TaskList') as any
      const list = JSON.parse(String(listDone.result.content ?? listDone.result.output)) as Array<{ id: string; status: string }>
      expect(list).toHaveLength(1)
      expect(list[0]).toMatchObject({ id: created.task.id, status: 'in_progress' })

      // 删除后面板事件携带空列表
      const todoEvents = events.filter((e) => e.type === 'todo_updated') as any[]
      expect(todoEvents[todoEvents.length - 1].todos).toEqual([])
      expect(getSessionTasks(sessionId)).toHaveLength(0)
    } finally {
      await fs.rm(workspace, { recursive: true, force: true })
      resetSessionTodosForTest()
      resetSessionTasksForTest()
    }
  })
})
