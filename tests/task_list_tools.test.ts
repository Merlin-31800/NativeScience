import { describe, it, expect, beforeEach } from 'bun:test'
import {
  taskItemCreateTool,
  taskItemGetTool,
  taskItemUpdateTool,
  taskItemListTool,
  getSessionTasks,
  resetSessionTasksForTest,
} from '../src/main/agent/tools/taskListTools'
import { SUBAGENT_EXCLUDED_TOOLS } from '../src/main/agent/subagents/roles'
import { READ_ONLY_TOOLS } from '../src/main/agent/permissions/PermissionEngine'
import type { ToolContext } from '../src/main/agent/tools/ToolRegistry'

/**
 * 官方 Task 四件套（code.claude.com/docs/en/agent-sdk/todo-tracking）：
 * 生命周期四态 + TaskCreateOutput + 键名修复 + deleted 移除 + todo_updated 事件。
 */
function ctx(sessionId: string, events: unknown[] = []): ToolContext {
  return { workspaceRoot: '.', sessionId, emitAgentEvent: (e) => events.push(e) } as ToolContext
}

describe('Task 四件套（官方 todo-tracking 语义）', () => {
  beforeEach(() => resetSessionTasksForTest())

  it('生命周期:TaskCreate(pending) → Update(in_progress/completed) → List/Get 全程可读', async () => {
    const events: unknown[] = []
    const created = JSON.parse(await taskItemCreateTool.execute(
      { subject: 'Run tests', activeForm: 'Running tests' } as never, ctx('s1', events)
    )) as { task: { id: string; subject: string } }
    // 官方 TaskCreateOutput = { task: { id, subject } },ID 由工具分配
    expect(created.task.subject).toBe('Run tests')
    expect(created.task.id).toMatch(/^task_/)
    expect(getSessionTasks('s1')[0]).toMatchObject({ status: 'pending', subject: 'Run tests' })

    await taskItemUpdateTool.execute({ taskId: created.task.id, status: 'in_progress' } as never, ctx('s1', events))
    await taskItemUpdateTool.execute({ taskId: created.task.id, status: 'completed' } as never, ctx('s1', events))

    expect((events[events.length - 1] as { todos: Array<{ content: string; status: string; activeForm?: string }> }).todos).toEqual([
      { content: 'Run tests', status: 'completed', activeForm: 'Running tests' },
    ])

    const list = JSON.parse(await taskItemListTool.execute({} as never, ctx('s1')))
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ id: created.task.id, status: 'completed', subject: 'Run tests' })

    const got = JSON.parse(await taskItemGetTool.execute({ taskId: created.task.id } as never, ctx('s1')))
    expect(got).toMatchObject({ id: created.task.id, activeForm: 'Running tests' })
    // 每次变更都推 todo_updated(UI 面板):create + 2 次 update = 3 次
    expect(events.filter((e) => (e as { type: string }).type === 'todo_updated')).toHaveLength(3)
  })

  it('Removed 语义:TaskUpdate status:"deleted" 直接移除,Get 报不存在', async () => {
    const created = JSON.parse(await taskItemCreateTool.execute({ subject: 'A' } as never, ctx('s1')))
    const events: unknown[] = []
    const res = JSON.parse(await taskItemUpdateTool.execute(
      { taskId: created.task.id, status: 'deleted' } as never, ctx('s1', events)
    ))
    expect(res).toEqual({ deleted: true, id: created.task.id })
    expect(getSessionTasks('s1')).toHaveLength(0)
    expect(events).toEqual([{ type: 'todo_updated', todos: [] }])
    expect(await taskItemGetTool.execute({ taskId: created.task.id } as never, ctx('s1'))).toMatch(/task not found/)
  })

  it('键名修复(官方明载):taskId/id/task_id 与 active_form 均可', async () => {
    const created = JSON.parse(await taskItemCreateTool.execute(
      { subject: 'A', active_form: 'Doing A' } as never, ctx('s1')
    )) as { task: { id: string } }
    expect(getSessionTasks('s1')[0].activeForm).toBe('Doing A')

    await taskItemUpdateTool.execute({ id: created.task.id, status: 'in_progress' } as never, ctx('s1'))
    expect(getSessionTasks('s1')[0].status).toBe('in_progress')
    await taskItemUpdateTool.execute({ task_id: created.task.id, active_form: 'Still doing A' } as never, ctx('s1'))
    expect(getSessionTasks('s1')[0].activeForm).toBe('Still doing A')
  })

  it('负向:缺 id / 未知 id 报错文本;会话隔离', async () => {
    expect(await taskItemUpdateTool.execute({ status: 'completed' } as never, ctx('s1'))).toMatch(/taskId is required/)
    expect(await taskItemUpdateTool.execute({ taskId: 'task_nope' } as never, ctx('s1'))).toMatch(/task not found/)
    await taskItemCreateTool.execute({ subject: 'A' } as never, ctx('s1'))
    expect(getSessionTasks('s2')).toHaveLength(0)
  })

  it('UI 映射:todo_updated 载荷 subject→content,与 TodoCard 共用面板', async () => {
    const events: unknown[] = []
    await taskItemCreateTool.execute({ subject: 'Run tests', activeForm: 'Running tests' } as never, ctx('s1', events))
    const payload = (events[0] as { todos: Array<{ content: string; status: string; activeForm?: string }> }).todos
    expect(payload).toEqual([{ content: 'Run tests', status: 'pending', activeForm: 'Running tests' }])
  })

  it('单进行中约束:TaskUpdate 设新任务 in_progress 时,其余进行中自动降回 pending', async () => {
    const a = JSON.parse(await taskItemCreateTool.execute({ subject: 'A' } as never, ctx('s1'))) as { task: { id: string } }
    const b = JSON.parse(await taskItemCreateTool.execute({ subject: 'B' } as never, ctx('s1'))) as { task: { id: string } }
    await taskItemUpdateTool.execute({ taskId: a.task.id, status: 'in_progress' } as never, ctx('s1'))
    const res = JSON.parse(await taskItemUpdateTool.execute({ taskId: b.task.id, status: 'in_progress' } as never, ctx('s1'))) as { demotedToPending: string[] }
    expect(res.demotedToPending).toEqual([a.task.id])
    const statuses = Object.fromEntries(getSessionTasks('s1').map((t) => [t.subject, t.status]))
    expect(statuses).toEqual({ A: 'pending', B: 'in_progress' })
  })

  it('两族共用一份存储:TaskCreate 建的清单不会被后续 TodoWrite 清空(第二轮审查 P1 回归锚)', async () => {
    const { todoWriteTool, getSessionTodos } = await import('../src/main/agent/tools/coreTools')
    // 先 TaskCreate 建 3 条
    for (const subject of ['A', 'B', 'C']) {
      await taskItemCreateTool.execute({ subject } as never, ctx('s1'))
    }
    expect(getSessionTasks('s1')).toHaveLength(3)
    // 再用 TodoWrite 全量替换(旧实现在这里会静默清空 Task 存储)
    await todoWriteTool.execute({ todos: [{ content: 'X', status: 'in_progress', activeForm: 'Doing X' }] } as never, ctx('s1'))
    // 共享存储:TodoWrite 全量替换后就是这 1 条,TaskList/TodoRead 读数一致(不分叉、不丢另一族)
    expect(getSessionTasks('s1').map((t) => t.subject)).toEqual(['X'])
    expect(getSessionTodos('s1').map((t) => t.content)).toEqual(['X'])
  })

  it('两族共用一份存储:TaskUpdate 可按 id 修改 TodoWrite 写入的项(同一列表,id 由存储层分配)', async () => {
    const { todoWriteTool } = await import('../src/main/agent/tools/coreTools')
    await todoWriteTool.execute({ todos: [{ content: 'P', status: 'pending', activeForm: 'Doing P' }] } as never, ctx('s1'))
    const id = getSessionTasks('s1')[0].id
    expect(id).toMatch(/^task_/)
    await taskItemUpdateTool.execute({ taskId: id, status: 'in_progress' } as never, ctx('s1'))
    expect(getSessionTasks('s1')[0]).toMatchObject({ subject: 'P', status: 'in_progress' })
  })

  it('完成后新建任务只显示新一轮,但历史完成任务仍可查询', async () => {
    const events: unknown[] = []
    const created = JSON.parse(await taskItemCreateTool.execute({ subject: 'Old task' } as never, ctx('s1', events))) as { task: { id: string } }
    await taskItemUpdateTool.execute({ taskId: created.task.id, status: 'completed' } as never, ctx('s1', events))
    expect((events.at(-1) as { todos: unknown[] }).todos).toEqual([
      { content: 'Old task', status: 'completed', activeForm: undefined },
    ])

    events.length = 0
    await taskItemCreateTool.execute({ subject: 'New task' } as never, ctx('s1', events))
    expect((events.at(-1) as { todos: Array<{ content: string }> }).todos).toEqual([{ content: 'New task', status: 'pending' }])
    expect(getSessionTasks('s1').map((task) => task.subject)).toEqual(['Old task', 'New task'])
  })

  it('接线:四件套在 READ_ONLY(会话内存态)且被子代理结构性排除', () => {
    for (const name of ['TaskCreate', 'TaskGet', 'TaskUpdate', 'TaskList']) {
      expect(READ_ONLY_TOOLS.has(name)).toBe(true)
      expect(SUBAGENT_EXCLUDED_TOOLS.has(name)).toBe(true)
    }
  })
})
