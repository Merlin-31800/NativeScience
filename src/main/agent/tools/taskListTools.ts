import { z } from 'zod'
import { AgentTool } from './ToolRegistry'
import {
  type StoredTask,
  listTasks,
  addTask,
  findTask,
  patchTask,
  removeTask,
  resetTaskStoreForTest,
  emitTodoUpdated,
} from './taskStore'
import type { AgentEvent, TodoItem } from '@shared/types'

/**
 * 官方 Task 四件套（code.claude.com/docs/en/agent-sdk/todo-tracking，逐条对齐）：
 * TaskCreate / TaskGet / TaskUpdate / TaskList。
 *
 * - 生命周期四态：Created(pending) → Activated(in_progress) → Completed；
 *   Removed = TaskUpdate 传 status:"deleted"（直接从会话任务表移除）。
 * - TaskCreate：入参 {subject, activeForm?}；**ID 由工具分配**（不在入参里），
 *   结构化输出 TaskCreateOutput = {task:{id, subject}}（经工具结果文本返回 JSON）。
 * - TaskUpdate：键名修复（官方明载 "Claude Code repairs id/task_id → taskId,
 *   active_form → activeForm before execution"）——taskId/id/task_id 三写任一可，
 *   active_form 同步兼容。
 * - 存储：会话级内存 Map（不入对话历史、不落工作区、host 重启即清，与 TodoWrite 同款）。
 * - UI：每次变更 emit todo_updated（subject→content 映射），TodoCard 面板零改动复用。
 * - 触发时机（描述层引导，官方原文）：3+ 步复杂任务/用户给清单/长任务/显式请求；
 *   短单步任务不建。
 */

export type SessionTask = StoredTask

export function getSessionTasks(sessionId: string): SessionTask[] {
  return listTasks(sessionId)
}

/** 测试隔离用：清空全部会话任务。 */
export function resetSessionTasksForTest(): void {
  resetTaskStoreForTest()
}

/** 官方键名修复：taskId ?? id ?? task_id */
function repairTaskId(input: { taskId?: string; id?: string; task_id?: string }): string | undefined {
  return input.taskId ?? input.id ?? input.task_id
}

export const taskItemCreateTool: AgentTool = {
  name: 'TaskCreate',
  description:
    'Create a single task in the session task list. MANDATORY for multi-step work (3 or more distinct steps): ' +
    'create every step as a task BEFORE starting, then drive TaskUpdate as you work. ' +
    'Skip task tracking for very short or single-step requests. ' +
    'The task is created as pending; a task ID is assigned by this tool and returned as {task:{id, subject}}.',
  searchHint: 'create task todo checklist item',
  isReadOnly: () => true, // 仅会话内存态,无文件/命令副作用
  isConcurrencySafe: () => true,
  parameters: z.object({
    subject: z.string().min(1).describe('The task summary (imperative form, e.g. "Run tests")'),
    activeForm: z.string().min(1).optional().describe('Present-continuous label shown while the task is in_progress (e.g. "Running tests")'),
    active_form: z.string().min(1).optional(), // 官方键名修复:active_form → activeForm
  }),
  execute: async (args: { subject: string; activeForm?: string; active_form?: string }, context) => {
    const sessionId = context.sessionId ?? '_default_'
    // 与 TodoWrite 共用同一份存储(第二轮审查:双存储会导致覆盖/静默清空)
    const created = addTask(sessionId, { subject: args.subject, activeForm: args.activeForm ?? args.active_form, status: 'pending' })
    emitTodoUpdated(context)
    // 官方 TaskCreateOutput = { task: { id, subject } }(结构化输出;此处经结果文本 JSON 交付)
    return JSON.stringify({ task: { id: created.id, subject: created.subject } })
  },
}

export const taskItemGetTool: AgentTool = {
  name: 'TaskGet',
  description: 'Read one task\'s full details by ID from the session task list.',
  searchHint: 'read task details by id',
  isReadOnly: () => true,
  isConcurrencySafe: () => true,
  parameters: z.object({
    taskId: z.string().min(1).optional(),
    id: z.string().min(1).optional(),
    task_id: z.string().min(1).optional(),
  }),
  execute: async (args: { taskId?: string; id?: string; task_id?: string }, context) => {
    const taskId = repairTaskId(args)
    const task = taskId ? findTask(context.sessionId ?? '_default_', taskId) : undefined
    if (!task) return `Error: task not found: ${taskId ?? '(missing id)'}`
    return JSON.stringify(task)
  },
}

export const taskItemUpdateTool: AgentTool = {
  name: 'TaskUpdate',
  description:
    'Update a task: set status pending|in_progress|completed (mark in_progress when starting work, ' +
    'completed when done), or update its label. Only ONE task may be in_progress at a time - starting a new one ' +
    'automatically resets any other in_progress task to pending. Set status "deleted" to remove a task. ' +
    'Accepts taskId (also id/task_id) and activeForm (also active_form).',
  searchHint: 'update task status complete remove',
  isReadOnly: () => true, // 仅会话内存态
  isConcurrencySafe: () => true,
  parameters: z.object({
    taskId: z.string().min(1).optional(),
    id: z.string().min(1).optional(),
    task_id: z.string().min(1).optional(),
    status: z.enum(['pending', 'in_progress', 'completed', 'deleted']).optional(),
    activeForm: z.string().min(1).optional(),
    active_form: z.string().min(1).optional(),
  }),
  execute: async (
    args: {
      taskId?: string; id?: string; task_id?: string
      status?: 'pending' | 'in_progress' | 'completed' | 'deleted'
      activeForm?: string; active_form?: string
    },
    context
  ) => {
    const taskId = repairTaskId(args)
    const sessionId = context.sessionId ?? '_default_'
    if (!taskId) return 'Error: taskId is required (accepts taskId/id/task_id)'
    const task = findTask(sessionId, taskId)
    if (!task) return `Error: task not found: ${taskId}`
    if (args.status === 'deleted') {
      removeTask(sessionId, taskId)
      emitTodoUpdated(context)
      return JSON.stringify({ deleted: true, id: taskId })
    }
    // 同一时刻只允许一个 in_progress:新任务设为 in_progress 时,其余进行中的自动降回 pending
    let demotedIds: string[] = []
    if (args.status === 'in_progress') {
      demotedIds = listTasks(sessionId)
        .filter((t) => t.status === 'in_progress' && t.id !== taskId)
        .map((t) => { patchTask(sessionId, t.id, { status: 'pending' }); return t.id })
    }
    const updated = patchTask(sessionId, taskId, {
      status: args.status,
      activeForm: args.activeForm ?? args.active_form,
    })
    emitTodoUpdated(context)
    return JSON.stringify(demotedIds.length > 0 ? { ...updated, demotedToPending: demotedIds } : updated)
  },
}

export const taskItemListTool: AgentTool = {
  name: 'TaskList',
  description: 'Read the session task list (all tasks with id, status and subject).',
  searchHint: 'list tasks todo checklist',
  isReadOnly: () => true,
  isConcurrencySafe: () => true,
  parameters: z.object({}),
  execute: async (_args: unknown, context) => {
    return JSON.stringify(listTasks(context.sessionId ?? '_default_'))
  },
}
