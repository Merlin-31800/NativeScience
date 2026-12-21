import path from 'node:path'
import type { RestrictedForkRunner, MemoryForkRequest } from '../memory/MemoryHousekeeping'
import { assertMemoryBoundary, enqueueMemoryWrite } from '../memory/MemoryFileService'
import type { ILLMProvider } from '../providers/LLMProvider'
import { ToolRegistry, type AgentTool } from '../tools/ToolRegistry'
import { query } from '../../../agent/core/query'

// memories_list / memories_search: CM-1 记忆检索通道——抽取/整合 fork 需要
// 查现有记忆防重复(contract: 只读两个,memories_read 不进 fork,文件细读走 Read)。
const ALLOWED_TOOLS = new Set(['Read', 'Grep', 'Glob', 'Bash', 'Edit', 'Write', 'memories_list', 'memories_search'])

/** Conservative read-only shell forms. Expansion and chained commands require foreground approval. */
export function isMemoryReadOnlyCommand(command: unknown): boolean {
  if (typeof command !== 'string' || !command.trim() || /[;&<>`$\r\n(){}]/.test(command)) return false
  return command.split('|').every((part) => {
    // Quotes and POSIX escapes may split flag names (e.g. -de'lete'); inspect their decoded spelling.
    const text = part.trim().replace(/["'\\]/g, '')
    const executable = text.split(/\s+/)[0].toLowerCase()
    if (executable === 'git') return /^git\s+(status|diff|log|show|ls-files|rev-parse)\b/i.test(part.trim()) && !/\s(?:-c|--(?:config|ext|text|exec|out)\S*)(?:[=\s]|$)/i.test(text)
    if (executable === 'find') return !/\s-(?:exec|execdir|ok|okdir|delete|fprint0?|fprintf|fls)\b/i.test(text)
    if (['rg', 'grep'].includes(executable) && /\s--(?:pre|pre-glob)(?:[=\s]|$)/i.test(text)) return false
    return new Set(['ls', 'pwd', 'cat', 'head', 'tail', 'wc', 'stat', 'grep', 'rg', 'get-content', 'get-childitem', 'get-item', 'select-string', 'measure-object', 'test-path', 'resolve-path']).has(executable)
  })
}

export interface RestrictedMemoryForkOptions {
  getProvider: () => ILLMProvider
  getToolRegistry: () => ToolRegistry
  workspaceRoot: string
  sessionId: string
}

export function createRestrictedMemoryForkRunner(options: RestrictedMemoryForkOptions): RestrictedForkRunner {
  return async (request: MemoryForkRequest) => {
    const registry = new ToolRegistry()
    const written = new Set<string>()
    for (const original of options.getToolRegistry().getAllTools()) {
      if (!ALLOWED_TOOLS.has(original.name)) continue
      const write = original.name === 'Write' || original.name === 'Edit'
      const check = async (args: Record<string, unknown>): Promise<void> => {
        if (request.signal.aborted) throw new Error('Memory maintenance cancelled')
        if (original.name === 'Bash') {
          if (args.run_in_background || !isMemoryReadOnlyCommand(args.command)) throw new Error('Memory maintenance only permits read-only shell commands')
        }
        if (write) {
          const target = args.file_path ?? args.filePath
          if (typeof target !== 'string' || !target) throw new Error('Memory maintenance requires a file path')
          await assertMemoryBoundary(path.resolve(options.workspaceRoot, target), request.memoryDir)
        }
      }
      const wrapped: AgentTool = {
        ...original,
        // Background maintenance cannot fall back to user approval or large-output disk writes.
        shouldDefer: false,
        alwaysLoad: true,
        isConcurrencySafe: write ? () => false : original.isConcurrencySafe,
        requiresApproval: () => false,
        maxResultSizeChars: Infinity,
        checkPermissions: async (args) => {
          try { await check(args); return { behavior: 'allow' } }
          catch (error) { return { behavior: 'deny', message: error instanceof Error ? error.message : String(error) } }
        },
        execute: async (args, context) => {
          const execute = async () => {
            await check(args)
            const safeArgs = original.name === 'Bash' ? {
              ...args,
              command: String(args.command).split('|').map((part) => part
                .replace(/^(\s*git\s+(?:diff|log|show))\b/i, '$1 --no-ext-diff --no-textconv')
                // Even read commands can execute a repository's configured fsmonitor hook.
                .replace(/^(\s*)git\s+/i, '$1git --no-pager -c core.fsmonitor=false ')).join('|'),
            } : args
            const output = await original.execute(safeArgs, { ...context, fileHistoryTracker: undefined, emitAgentEvent: undefined, suppressOutputPersistence: true } as typeof context)
            if (write) written.add(path.resolve(options.workspaceRoot, String(args.file_path ?? args.filePath)))
            return output
          }
          if (!write) return execute()
          // Queue key MUST use the shared normalizeMemoryWriteKey scheme (same as
          // MemoryFileService/MemoryManager). The previous fs.realpath
          // pre-normalization split one physical file into two queues whenever the
          // configured path traversed a junction/symlink.
          const fullPath = path.resolve(options.workspaceRoot, String(args.file_path ?? args.filePath))
          return enqueueMemoryWrite(fullPath, execute)
        },
      }
      registry.registerTool(wrapped)
    }
    const stream = query({
      messages: [...structuredClone(request.messages), { role: 'user', content: request.prompt }],
      toolRegistry: registry,
      provider: options.getProvider(),
      workspaceRoot: options.workspaceRoot,
      sessionId: `${options.sessionId}:memory:${request.kind}`,
      permissionMode: 'bypass',
      maxTurns: Math.min(request.maxTurns, request.kind === 'extract' ? 5 : 25),
      signal: request.signal,
      onApprovalRequired: async () => false,
    })
    while (true) {
      const next = await stream.next()
      if (next.done) return { completed: next.value.reason === 'completed', writtenPaths: [...written] }
    }
  }
}
