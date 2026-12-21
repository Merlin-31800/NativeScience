import type { AgentEvent, TodoItem } from '@shared/types'

/**
 * 任务清单的**唯一存储**（TodoWrite 与 Task 四件套共用）。
 *
 * 第二轮审查发现：两套独立存储各自发 `todo_updated` → ①后写覆盖前写的显示分叉
 * ②上一轮为修 ① 加的"互斥清空"会**静默销毁另一族的全部数据**（不可恢复）。
 * 根因是双存储本身；本模块把它收敛为一份，两个工具族只是同一份数据的不同视图：
 * - TodoWrite = 全量替换（legacy 语义，无 id 寻址）
 * - TaskCreate/Update/Get/List = 按条 CRUD（官方 Task 语义，id 寻址）
 * 二者操作同一列表，因此不再存在覆盖/清空问题。
 */

export interface StoredTask {
  id: string
  subject: string
  activeForm?: string
  status: 'pending' | 'in_progress' | 'completed'
}

let counter = 0
export function nextTaskId(): string {
  counter += 1
  return `task_${Date.now().toString(36)}_${counter}`
}

const sessionTasks = new Map<string, StoredTask[]>()
/** 上一轮已完成任务：仍可通过 TaskList/TaskGet 查询，但新一轮开始后不再占当前 UI 清单。 */
const archivedCompletedTaskIds = new Map<string, Set<string>>()

export function listTasks(sessionId: string): StoredTask[] {
  return sessionTasks.get(sessionId) ?? []
}

function write(sessionId: string, tasks: StoredTask[]): void {
  if (tasks.length === 0) {
    sessionTasks.delete(sessionId)
    archivedCompletedTaskIds.delete(sessionId)
  }
  else {
    if (sessionTasks.size >= 1000) {
      // 有界防泄漏：超限按插入序淘汰最旧会话键
      const oldest = sessionTasks.keys().next().value
      if (oldest !== undefined) {
        sessionTasks.delete(oldest)
        archivedCompletedTaskIds.delete(oldest)
      }
    }
    sessionTasks.set(sessionId, tasks)
  }
}

/** 全量替换（TodoWrite 语义）；无 id 的项自动分配 id。 */
export function replaceTasks(sessionId: string, tasks: Array<Omit<StoredTask, 'id'> & { id?: string }>): StoredTask[] {
  const stored: StoredTask[] = tasks.map((t) => ({ id: t.id ?? nextTaskId(), subject: t.subject, activeForm: t.activeForm, status: t.status }))
  archivedCompletedTaskIds.delete(sessionId)
  write(sessionId, stored)
  return stored
}

export function addTask(sessionId: string, task: Omit<StoredTask, 'id'>): StoredTask {
  const stored: StoredTask = { ...task, id: nextTaskId() }
  write(sessionId, [...listTasks(sessionId), stored])
  return stored
}

export function findTask(sessionId: string, id: string): StoredTask | undefined {
  return listTasks(sessionId).find((t) => t.id === id)
}

export function patchTask(sessionId: string, id: string, patch: Partial<Omit<StoredTask, 'id'>>): StoredTask | undefined {
  const tasks = listTasks(sessionId)
  const target = tasks.find((t) => t.id === id)
  if (!target) return undefined
  if (patch.subject !== undefined) target.subject = patch.subject
  if (patch.activeForm !== undefined) target.activeForm = patch.activeForm
  if (patch.status !== undefined) target.status = patch.status
  if (patch.status !== undefined && patch.status !== 'completed') {
    archivedCompletedTaskIds.get(sessionId)?.delete(id)
  }
  write(sessionId, tasks)
  return target
}

export function removeTask(sessionId: string, id: string): boolean {
  const tasks = listTasks(sessionId)
  const next = tasks.filter((t) => t.id !== id)
  if (next.length === tasks.length) return false
  archivedCompletedTaskIds.get(sessionId)?.delete(id)
  write(sessionId, next)
  return true
}

export function clearTasks(sessionId: string): void {
  sessionTasks.delete(sessionId)
  archivedCompletedTaskIds.delete(sessionId)
}

/** 测试隔离用。 */
export function resetTaskStoreForTest(): void {
  sessionTasks.clear()
  archivedCompletedTaskIds.clear()
}

/**
 * 唯一发射点：subject→content 映射后整表推给 UI。
 * 每次状态变化都把完整列表发给 UI，包括 completed 项；因此完成项会先显示勾选，
 * 下一项可同时切换为 in_progress。显式空列表/删除最后一项会发出空数组；
 * 新一轮任务开始时，上一轮已完成项从当前 UI 清单归档，但仍可被查询。
 */
export function emitTodoUpdated(context: { sessionId?: string; emitAgentEvent?: (e: AgentEvent) => void }): void {
  const sessionId = context.sessionId ?? '_default_'
  const tasks = listTasks(sessionId)
  const allCompleted = tasks.length > 0 && tasks.every((t) => t.status === 'completed')
  if (allCompleted) archivedCompletedTaskIds.set(sessionId, new Set(tasks.map((t) => t.id)))
  const archived = archivedCompletedTaskIds.get(sessionId)
  const visibleTasks = allCompleted ? tasks : tasks.filter((t) => !(archived?.has(t.id) && t.status === 'completed'))
  const todos: TodoItem[] = visibleTasks.map((t) => ({ content: t.subject, status: t.status, activeForm: t.activeForm }))
  context.emitAgentEvent?.({ type: 'todo_updated', todos } as AgentEvent)
}
