import { describe, it, expect, beforeEach } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import * as os from 'node:os'
import {
  todoWriteTool,
  todoReadTool,
  getSessionTodos,
  resetSessionTodosForTest,
} from '../src/main/agent/tools/coreTools'
import { SUBAGENT_EXCLUDED_TOOLS } from '../src/main/agent/subagents/roles'
import type { ToolContext } from '../src/main/agent/tools/ToolRegistry'

function ctx(sessionId: string, events: unknown[] = [], workspaceRoot = '.'): ToolContext {
  return {
    workspaceRoot,
    sessionId,
    emitAgentEvent: (e) => events.push(e),
  } as ToolContext
}

describe('TodoWrite/TodoRead 官方语义对齐(契约 docs/契约-TodoWrite对齐Claude官方.md)', () => {
  beforeEach(() => resetSessionTodosForTest())

  it('写入+读取:固定确认语、事件携带清单、TodoRead 空会话返回 []', async () => {
    const events: unknown[] = []
    const out = await todoWriteTool.execute(
      { todos: [{ content: 'Run tests', status: 'in_progress', activeForm: 'Running tests' }] },
      ctx('s1', events)
    )
    expect(out).toBe(
      'Todos have been modified successfully. Ensure that you continue to use the todo list to track your progress. Please proceed with the current tasks if applicable'
    )
    expect(getSessionTodos('s1')).toEqual([{ content: 'Run tests', status: 'in_progress', activeForm: 'Running tests' }])
    expect(events).toEqual([
      { type: 'todo_updated', todos: [{ content: 'Run tests', status: 'in_progress', activeForm: 'Running tests' }] },
    ])
    expect(JSON.parse(await todoReadTool.execute({}, ctx('s1')))).toHaveLength(1)
    expect(JSON.parse(await todoReadTool.execute({}, ctx('other')))).toEqual([])
  })

  it('会话级隔离:两个会话互不共享清单', async () => {
    await todoWriteTool.execute({ todos: [{ content: 'A', status: 'pending', activeForm: 'Doing A' }] }, ctx('s1'))
    await todoWriteTool.execute({ todos: [{ content: 'B', status: 'pending', activeForm: 'Doing B' }] }, ctx('s2'))
    expect(getSessionTodos('s1').map(t => t.content)).toEqual(['A'])
    expect(getSessionTodos('s2').map(t => t.content)).toEqual(['B'])
  })

  it('单进行中约束(自动修复):多个 in_progress 只保留第一个,其余降回 pending', async () => {
    const events: unknown[] = []
    const out = await todoWriteTool.execute(
      { todos: [
        { content: 'A', status: 'in_progress', activeForm: 'Doing A' },
        { content: 'B', status: 'in_progress', activeForm: 'Doing B' },
        { content: 'C', status: 'pending', activeForm: 'Doing C' },
      ] },
      ctx('s1', events)
    )
    expect(getSessionTodos('s1').map(t => `${t.content}:${t.status}`)).toEqual(['A:in_progress', 'B:pending', 'C:pending'])
    expect(String(out)).toContain('only one task may be in_progress')
    expect((events[0] as { todos: Array<{ status: string }> }).todos.map(t => t.status)).toEqual(['in_progress', 'pending', 'pending'])
  })

  it('deleted 第四态:该项不进存储/事件(官方 Removed 语义);全 deleted → 清空', async () => {
    const events: unknown[] = []
    await todoWriteTool.execute(
      { todos: [
        { content: 'A', status: 'in_progress', activeForm: 'Doing A' },
        { content: 'B', status: 'deleted', activeForm: 'Doing B' },
        { content: 'C', status: 'pending', activeForm: 'Doing C' },
      ] },
      ctx('s1', events)
    )
    expect(getSessionTodos('s1').map(t => t.content)).toEqual(['A', 'C'])
    expect((events[0] as { todos: Array<{ content: string }> }).todos.map(t => t.content)).toEqual(['A', 'C'])

    // 全部 deleted → 过滤后为空 → 清空
    await todoWriteTool.execute({ todos: [{ content: 'A', status: 'deleted', activeForm: 'Doing A' }] }, ctx('s1'))
    expect(getSessionTodos('s1')).toEqual([])
  })

  it('键名修复:active_form → activeForm(官方 todo-tracking 明载的修复)', async () => {
    await todoWriteTool.execute(
      { todos: [{ content: 'A', status: 'in_progress', active_form: 'Doing A' }] as never },
      ctx('s1')
    )
    expect(getSessionTodos('s1')).toEqual([{ content: 'A', status: 'in_progress', activeForm: 'Doing A' }])
  })

  it('activeForm 可省略(官方 Task 侧为可选);省略时 UI 回退显示 content', async () => {
    await todoWriteTool.execute({ todos: [{ content: 'A', status: 'pending' }] as never }, ctx('s1'))
    expect(getSessionTodos('s1')).toEqual([{ content: 'A', status: 'pending', activeForm: undefined }])
  })

  it('全部 completed 保留勾选:事件携带 completed 项;显式空数组才清空面板', async () => {
    await todoWriteTool.execute({ todos: [{ content: 'A', status: 'in_progress', activeForm: 'Doing A' }] }, ctx('s1'))
    const events: unknown[] = []
    await todoWriteTool.execute(
      { todos: [{ content: 'A', status: 'completed', activeForm: 'Doing A' }] },
      ctx('s1', events)
    )
    // 最后一项完成后仍把 completed 项发给 UI,让勾选可见
    expect(events).toEqual([{ type: 'todo_updated', todos: [{ content: 'A', status: 'completed', activeForm: 'Doing A' }] }])
    expect(getSessionTodos('s1')).toEqual([{ content: 'A', status: 'completed', activeForm: 'Doing A' }])
    // 显式空数组才是真删除存储
    await todoWriteTool.execute({ todos: [] }, ctx('s1'))
    expect(getSessionTodos('s1')).toEqual([])
  })

  it('显式空数组清空清单', async () => {
    await todoWriteTool.execute({ todos: [{ content: 'A', status: 'pending', activeForm: 'Doing A' }] }, ctx('s1'))
    await todoWriteTool.execute({ todos: [] }, ctx('s1'))
    expect(getSessionTodos('s1')).toEqual([])
  })

  it('不再向工作区写 .nexus/todos.json(cc 存会话级内存态)', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'todo-ws-'))
    try {
      await todoWriteTool.execute(
        { todos: [{ content: 'A', status: 'pending', activeForm: 'Doing A' }] },
        ctx('s1', [], root)
      )
      expect(await fs.stat(path.join(root, '.nexus', 'todos.json')).catch(() => null)).toBeNull()
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it('子代理结构性禁用 todo 工具(cc 子会话语义)', () => {
    expect(SUBAGENT_EXCLUDED_TOOLS.has('TodoWrite')).toBe(true)
    expect(SUBAGENT_EXCLUDED_TOOLS.has('TodoRead')).toBe(true)
  })
})
