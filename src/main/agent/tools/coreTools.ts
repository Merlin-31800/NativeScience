import * as fs from 'fs'
import * as path from 'path'
import { z } from 'zod'
import { AgentTool } from './ToolRegistry'
import { listTasks, replaceTasks, resetTaskStoreForTest, emitTodoUpdated } from './taskStore'

/**
 * R5 工具目录补齐（1:1 cc 核心工具）：TodoWrite / WebFetch / WebSearch。
 * 全部只读或内部状态写入，不触碰用户工作区文件。
 */

// ============ TodoWrite / TodoRead（任务清单，契约见 docs/契约-TodoWrite对齐Claude官方.md） ============
//
// 出处分层（勿再混称"官方"，2026-11-07 经三份探索核实）：
// - 【官方】code.claude.com/docs/en/agent-sdk/todo-tracking：四态生命周期
//   pending → in_progress → completed → deleted（Removed 由 status:"deleted" 表达）；
//   触发时机（3+ 步 / 用户给清单 / 长任务 / 显式请求；短任务跳过）。
// - 【官方】code.claude.com/docs/en/agent-sdk/modifying-system-prompts：存在 "Task list nudges"
//   提醒（模型多轮未触碰清单时注入），可由环境变量关闭——本仓实现在 AgentEngine。
// - 【系统提示转录·社区镜像，非官方文档】Piebald-AI/claude-code-system-prompts：
//   "mark complete IMMEDIATELY (don't batch)"、"when in doubt, use this tool"。
//   同源的 "exactly ONE task in_progress" 因无官方依据，已移除硬校验（仅保留描述层建议）。

const todoItemSchema = z.object({
  content: z.string().min(1).describe('The task description (imperative form, e.g. "Run tests")'),
  status: z
    .enum(['pending', 'in_progress', 'completed', 'deleted'])
    .describe('Task state: pending | in_progress | completed | deleted (deleted removes the task)'),
  activeForm: z
    .string()
    .min(1)
    .optional()
    .describe('Present-continuous form shown while the task is in_progress (e.g., "Running tests")'),
  // 官方 todo-tracking："Claude Code repairs `active_form` to `activeForm` before execution"——
  // 模型偶发 snake_case，这里同款兼容（执行前归一）。
  active_form: z.string().min(1).optional(),
})

/** 键名修复（官方 todo-tracking 明载）：active_form → activeForm。 */
function normalizeTodoInput(t: {
  content: string
  status: string
  activeForm?: string
  active_form?: string
}): { content: string; status: string; activeForm?: string } {
  return { content: t.content, status: t.status, activeForm: t.activeForm ?? t.active_form }
}

export interface SessionTodoItem {
  content: string
  status: 'pending' | 'in_progress' | 'completed'
  activeForm?: string
}

/** 当前会话清单（共享存储的 subject→content 视图）。 */
export function getSessionTodos(sessionId: string): SessionTodoItem[] {
  return listTasks(sessionId).map((t) => ({ content: t.subject, status: t.status, activeForm: t.activeForm }))
}

/** 测试隔离用：清空共享任务存储。 */
export function resetSessionTodosForTest(): void {
  resetTaskStoreForTest()
}

export const todoWriteTool: AgentTool = {
  name: 'TodoWrite',
  aliases: ['todo_write'],
  description:
    'MANDATORY for any task with 3 or more distinct steps: you MUST call TodoWrite BEFORE starting such work. ' +
    'This is not optional. When the user request involves 3+ steps (multiple files, searches, edits, builds, verifications), ' +
    'your FIRST action in the turn must be a TodoWrite call capturing every step as a task. ' +
    'Update the list as you work: mark a task in_progress BEFORE starting it, and IMMEDIATELY re-call TodoWrite to mark it ' +
    'completed after finishing it (do not batch completions at the end). If the plan changes, rewrite the list. ' +
    'Remove finished/irrelevant tasks with status "deleted" or by omitting them. ' +
    'Every TodoWrite call replaces the full list. Do NOT use for single-step or purely informational requests.',
  searchHint: 'task list todo planning progress tracking',
  isReadOnly: () => false,
  isConcurrencySafe: () => true,
  maxResultSizeChars: 5_000,
  parameters: z.object({
    todos: z.array(todoItemSchema).describe('The full replacement todo list (merge + update in one call)'),
  }),
  execute: async (
    { todos }: { todos: Array<{ content: string; status: string; activeForm?: string; active_form?: string }> },
    context
  ) => {
    const sessionId = context.sessionId ?? '_default_'
    // 键名修复(官方 active_form→activeForm)后,再过滤 deleted(官方 Removed 语义)
    const visible = todos
      .map(normalizeTodoInput)
      .filter((t) => t.status !== 'deleted')
    // 同一时刻只允许一个 in_progress:多个时只保留第一个,其余降回 pending(自动修复而非报错)
    let demoted = 0
    let keptInProgress: string | undefined
    let seenInProgress = false
    for (const item of visible) {
      if (item.status === 'in_progress') {
        if (seenInProgress) {
          item.status = 'pending'
          demoted += 1
        } else {
          seenInProgress = true
          keptInProgress = item.content
        }
      }
    }
    // 全量替换;显式空数组才清空清单。completed 项保留在实时 UI 中显示勾选,
    // 与 Task 四件套共用同一份存储。
    // 全量替换语义;id 由存储层分配(供 TaskGet/Update 寻址)。
    replaceTasks(sessionId, visible.map((t) => ({ subject: t.content, status: t.status as SessionTodoItem['status'], activeForm: t.activeForm })))
    // UI 实时面板经事件通道感知每一项状态变化。
    emitTodoUpdated(context)

    // 固定确认语(不回显列表,省上下文);发生修复时附一行说明让模型知悉
    return demoted > 0
      ? `Todos have been modified successfully. Note: only one task may be in_progress at a time - kept "${keptInProgress}" as in_progress and reset ${demoted} other task(s) to pending. Ensure that you continue to use the todo list to track your progress. Please proceed with the current tasks if applicable`
      : 'Todos have been modified successfully. Ensure that you continue to use the todo list to track your progress. Please proceed with the current tasks if applicable'
  },
}

export const todoReadTool: AgentTool = {
  name: 'TodoRead',
  aliases: ['todo_read'],
  description:
    'Read the current todo list for this session. Returns an empty array when no tasks are being tracked. ' +
    'Use it to check task states before planning the next step.',
  searchHint: 'read task list todos current state',
  isReadOnly: () => true,
  isConcurrencySafe: () => true,
  maxResultSizeChars: 5_000,
  parameters: z.object({}),
  execute: async (_args: unknown, context) => {
    return JSON.stringify(getSessionTodos(context.sessionId ?? '_default_'))
  },
}

// ============ WebFetch（1:1 cc WebFetch，最小实现：抓取+正文提取） ============

export const webFetchTool: AgentTool = {
  name: 'WebFetch',
  aliases: ['web_fetch', 'read_url_content', 'fetch_url'],
  description:
    'Fetch a URL over HTTP(S) and return its content as readable text (HTML stripped, whitespace collapsed). Use for static public documents, docs, and JSON/API endpoints. Do not use it for pages that need interaction, login, or JavaScript-rendered results. Read-only.',
  searchHint: 'fetch url http page content read web',
  isReadOnly: () => true,
  isConcurrencySafe: () => true,
  maxResultSizeChars: 30_000,
  parameters: z.object({
    url: z.string().url().describe('The http(s) URL to fetch'),
    maxChars: z
      .number()
      .int()
      .positive()
      .max(100_000)
      .default(20_000)
      .describe('Max characters of extracted text to return'),
  }),
  execute: async ({ url, maxChars }: { url: string; maxChars: number }) => {
    if (!/^https?:\/\//i.test(url)) {
      throw new Error(`WebFetch only supports http(s) URLs, got: ${url}`)
    }
    const response = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; NexusAgent/0.1; +https://github.com/Soulboycs/nexus-agent)' },
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) {
      throw new Error(`WebFetch failed (${response.status}) for ${url}`)
    }
    const contentType = response.headers.get('content-type') || ''
    let body = await response.text()

    if (contentType.includes('html') || /^\s*<(!doctype|html)/i.test(body)) {
      body = body
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/gi, "'")
        .replace(/\s+/g, ' ')
        .trim()
    }

    if (body.length > maxChars) {
      return `Content from ${url} (truncated to ${maxChars} of ${body.length} chars):\n\n${body.slice(0, maxChars)}\n\n[truncated — fetch again with a higher maxChars if needed]`
    }
    return `Content from ${url}:\n\n${body}`
  },
}

// ============ WebSearch（1:1 cc WebSearch；DuckDuckGo HTML 后端，尽力而为） ============

export const webSearchTool: AgentTool = {
  name: 'WebSearch',
  aliases: ['web_search', 'search_web'],
  description:
    'Search the web (DuckDuckGo) and return ranked result titles with URLs. Use for current events, docs lookup, and error-message research. Read-only. Best-effort: parsing may fail if the upstream layout changes. ' +
    '- After answering from results, end with a "Sources:" list of the URLs you used as markdown links.',
  searchHint: 'search web internet query duckduckgo',
  isReadOnly: () => true,
  isConcurrencySafe: () => true,
  maxResultSizeChars: 10_000,
  parameters: z.object({
    query: z.string().min(1).describe('The search query'),
    maxResults: z.number().int().positive().max(15).default(8).describe('Max results to return'),
  }),
  execute: async ({ query, maxResults }: { query: string; maxResults: number }) => {
    const response = await fetch('https://html.duckduckgo.com/html/', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': 'Mozilla/5.0 (compatible; NexusAgent/0.1)',
      },
      body: new URLSearchParams({ q: query }).toString(),
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) {
      throw new Error(`WebSearch failed (${response.status}) for query: ${query}`)
    }
    const html = await response.text()

    // DDG html 结果形如 <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=<encoded>">title</a>
    const results: Array<{ title: string; url: string }> = []
    const linkRe = /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi
    let m: RegExpExecArray | null
    while ((m = linkRe.exec(html)) && results.length < maxResults) {
      let href = m[1]
      const uddg = /[?&]uddg=([^&]+)/.exec(href)
      if (uddg) href = decodeURIComponent(uddg[1])
      if (href.startsWith('//')) href = 'https:' + href
      // GenOffice packages/ai-search (Apache-2.0), Copyright 2026 Mainfunc, Inc.
      // Decode ampersands last so &amp;lt; stays &lt;.
      const title = m[2]
        .replace(/<[^>]+>/g, '')
        .replace(/&quot;/g, '"')
        .replace(/&#x27;|&#39;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&')
        .replace(/\s+/g, ' ')
        .trim()
      if (title && href.startsWith('http')) results.push({ title, url: href })
    }

    if (results.length === 0) {
      return `No results parsed for query: ${query} (upstream layout may have changed, or the query returned nothing).`
    }
    const lines = results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}`)
    return `Web search results for "${query}" (${results.length}):\n\n${lines.join('\n')}`
  },
}
