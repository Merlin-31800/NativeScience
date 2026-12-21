import { spawn, ChildProcess } from 'child_process'
import { z } from 'zod'
import { AgentTool } from './ToolRegistry'
import { registerChildProcess, terminateProcessTree } from '../runtime/ProcessSupervisor'
import { buildShellEnvironment } from './shellEnvironment'

/**
 * 后台 shell 任务系列（BackgroundTaskCreate/List/Output/Stop）：进程独立于 query 信号
 * 存活，输出环形缓冲（carry 半行缓冲）可回读。
 *
 * 命名说明（2026-11-07 更正）：本组工具**不是** Claude Code 的任务清单原语
 * （官方 todo-tracking 的四件套 TaskCreate/TaskGet/TaskUpdate/TaskList 是 pending/
 * in_progress/completed/deleted 的任务项，跨会话持久化）。本组是**后台进程运行时管理**，
 * 原先借用 cc 的 Task* 名字属同名异义，已正名为 BackgroundTask*；旧名保留为 alias 过渡。
 * 任务清单能力由 TodoWrite/TodoRead（coreTools.ts）承担。
 */

interface BackgroundTask {
  id: string
  description: string
  command: string
  timeoutMs?: number
  proc?: ChildProcess
  output: string[]
  status: 'running' | 'completed' | 'failed' | 'stopped'
  exitCode: number | null
  createdAt: string
  timeoutTimer?: ReturnType<typeof setTimeout>
}

const MAX_LINES = 1000
const tasks = new Map<string, BackgroundTask>()

function clearTaskTimeout(task: BackgroundTask): void {
  if (task.timeoutTimer !== undefined) {
    clearTimeout(task.timeoutTimer)
    task.timeoutTimer = undefined
  }
}

let taskCounter = 0
function nextTaskId(): string {
  taskCounter += 1
  return `bg_${Date.now().toString(36)}_${taskCounter}`
}

function listTasks(): string {
  if (tasks.size === 0) return 'No background tasks.'
  return Array.from(tasks.values())
    .map(
      (t) =>
        `${t.id} [${t.status}] (exit=${t.exitCode ?? '—'}) ${t.description || t.command}`
    )
    .join('\n')
}

/** 启动后台 shell 任务（BackgroundTaskCreate 与 Bash.run_in_background 共用） */
export function startBackgroundTask(
  command: string,
  workspaceRoot: string,
  description?: string,
  sessionId?: string,
  timeoutMs?: number
): { id: string } {
  const id = nextTaskId()
  const isWindows = process.platform === 'win32'
  const shell = isWindows ? 'powershell.exe' : '/bin/bash'
  const shellArgs = isWindows
    ? ['-NoProfile', '-NonInteractive', '-Command', command]
    : ['-c', command]

  const task: BackgroundTask = {
    id,
    description: description || command.slice(0, 60),
    command,
    timeoutMs,
    output: [],
    status: 'running',
    exitCode: null,
    createdAt: new Date().toISOString(),
  }

  const child = spawn(shell, shellArgs, {
    cwd: workspaceRoot,
    env: buildShellEnvironment(process.env, { PAGER: 'cat' }),
    windowsHide: true,
  })
  task.proc = child
  registerChildProcess(child, { kind: 'task', taskId: id, sessionId })
  child.on('error', (error) => {
    clearTaskTimeout(task)
    task.status = 'failed'
    task.output.push(`Failed to start background task: ${error.message}`)
  })

  // Line-buffered push with carry：split 尾段跨 chunk 保留、\r 剥离。
  // 无 carry 时每个以换行结尾的 chunk 会把尾随空段推入环形缓冲，
  // 有效容量减半（复核发现）。
  let carry = ''
  const pushLine = (line: string) => {
    if (task.output.length >= MAX_LINES) task.output.shift()
    task.output.push(line)
  }
  const push = (chunk: Buffer | string) => {
    carry += chunk.toString()
    const parts = carry.split(/\r?\n/)
    carry = parts.pop() ?? ''
    for (const part of parts) {
      pushLine(part.replace(/\r$/, ''))
    }
  }
  const flush = () => {
    if (carry !== '') {
      pushLine(carry.replace(/\r$/, ''))
      carry = ''
    }
  }
  child.stdout?.on('data', push)
  child.stderr?.on('data', push)
  child.on('exit', (code) => {
    clearTaskTimeout(task)
    flush()
    task.exitCode = code
    if (task.status === 'running') task.status = code === 0 ? 'completed' : code === null ? 'stopped' : 'failed'
  })

  // Explicit timeout mirrors Codex one-shot completion_timeout. Interactive/background
  // tasks without an explicit timeout remain long-lived, like Codex interactive exec.
  if (timeoutMs !== undefined) {
    task.timeoutTimer = setTimeout(() => {
      if (task.status !== 'running') return
      task.status = 'failed'
      task.output.push(`Background task timed out after ${timeoutMs}ms`)
      clearTaskTimeout(task)
      if (child.pid) void terminateProcessTree(child.pid)
    }, timeoutMs)
  }

  tasks.set(id, task)
  return { id }
}

/** 测试/清理钩子：终止全部在跑任务并清空注册表 */
export function stopAllBackgroundTasks(): void {
  for (const task of tasks.values()) {
    if (task.status === 'running' && task.proc?.pid) {
      task.status = 'stopped'
      clearTaskTimeout(task)
      void terminateProcessTree(task.proc.pid)
    }
  }
  tasks.clear()
}

export const taskCreateTool: AgentTool = {
  name: 'BackgroundTaskCreate',
  // 旧名 alias 过渡（原名借用了 cc 任务清单原语的名字，属同名异义）
  aliases: ['task_create', 'run_in_background'],
  description:
    'Start a long-running shell command in the BACKGROUND (dev servers, watchers, builds, test suites). Returns a task ID immediately; poll with BackgroundTaskOutput and stop with BackgroundTaskStop. The process keeps running across turns.',
  searchHint: 'background task long running server watcher dev server',
  isReadOnly: () => false,
  requiresApproval: () => true,
  isConcurrencySafe: () => true,
  maxResultSizeChars: 5_000,
  parameters: z.object({
    command: z.string().describe('The shell command to run in the background'),
    description: z.string().optional().describe('Short human-readable description, e.g. "dev server"'),
  }),
  execute: async ({ command, description }: { command: string; description?: string }, context) => {
    if (context.signal?.aborted) throw new Error('Background task cancelled before invocation')
    const started = startBackgroundTask(command, context.workspaceRoot, description, context.sessionId)
    return [
      `Background task started: ${started.id}`,
      `Command: ${command}`,
      `Use BackgroundTaskOutput with taskId "${started.id}" to read output, BackgroundTaskStop to terminate, BackgroundTaskList to see all tasks.`,
    ].join('\n')
  },
}

export const taskListTool: AgentTool = {
  name: 'BackgroundTaskList',
  aliases: ['task_list'],
  description: 'List all background tasks with their IDs and statuses.',
  searchHint: 'list background tasks status',
  isReadOnly: () => true,
  isConcurrencySafe: () => true,
  maxResultSizeChars: 5_000,
  parameters: z.object({}),
  execute: async () => listTasks(),
}

export const taskOutputTool: AgentTool = {
  name: 'BackgroundTaskOutput',
  aliases: ['task_output'],
  description:
    'Read the output of a background task. Returns the last N lines and the current status. Use BackgroundTaskList first if you do not know the task ID.',
  searchHint: 'read background task output logs',
  isReadOnly: () => true,
  isConcurrencySafe: () => true,
  maxResultSizeChars: 50_000,
  parameters: z.object({
    taskId: z.string().describe('The task ID returned by BackgroundTaskCreate'),
    lastLines: z.number().int().positive().max(500).default(100).describe('How many trailing lines to return'),
  }),
  execute: async ({ taskId, lastLines }: { taskId: string; lastLines: number }) => {
    const task = tasks.get(taskId)
    if (!task) {
      return `Task not found: ${taskId}.\n${listTasks()}`
    }
    const tail = task.output.slice(-lastLines).join('\n')
    return `Task ${taskId} [${task.status}] (exit=${task.exitCode ?? '—'})\n--- output (last ${Math.min(lastLines, task.output.length)} lines) ---\n${tail || '(no output yet)'}`
  },
}

export const taskStopTool: AgentTool = {
  name: 'BackgroundTaskStop',
  aliases: ['task_stop'],
  description: 'Stop a running background task by its task ID.',
  searchHint: 'stop kill background task terminate',
  isReadOnly: () => false,
  isConcurrencySafe: () => false,
  maxResultSizeChars: 2_000,
  parameters: z.object({
    taskId: z.string().describe('The task ID to stop'),
  }),
  execute: async ({ taskId }: { taskId: string }) => {
    const task = tasks.get(taskId)
    if (!task) return `Task not found: ${taskId}.\n${listTasks()}`
    if (task.status !== 'running') {
      return `Task ${taskId} is not running (status: ${task.status}, exit=${task.exitCode ?? '—'}).`
    }
    task.status = 'stopped'
    clearTaskTimeout(task)
    if (task.proc?.pid) await terminateProcessTree(task.proc.pid)
    return `Stop signal sent to task ${taskId} (${task.command}).`
  },
}
