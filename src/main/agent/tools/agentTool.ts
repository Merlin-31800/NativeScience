import { z } from 'zod'
import type { AgentTool, ToolRegistry } from './ToolRegistry'
import { SubagentEngine } from '../subagents/SubagentEngine'
import type { SubagentManager } from '../subagents/SubagentManager'
import { buildSubagentExecutionContext, wrapSubagentApproval } from '../subagents/subagentTools'
import { LEGACY_SUBAGENT_TYPE_TO_ROLE } from '../subagents/roles'
import type { ILLMProvider } from '../providers/LLMProvider'

export interface AgentToolOptions {
  workspaceRoot: string
  provider?: ILLMProvider
  getProvider?: () => ILLMProvider
  toolRegistry: ToolRegistry
  /**
   * R9: when provided, delegation runs through the engine's SubagentManager
   * (async spawn + wait). Standalone construction (tests, CLI) keeps the
   * legacy direct SubagentEngine path unchanged.
   */
  getManager?: () => SubagentManager
}

export const agentToolSchema = z.object({
  subagent_type: z
    .enum(['Explore', 'Plan', 'General'])
    .describe('Type of subagent: Explore (fast read-only discovery), Plan (architecture planning), or General'),
  prompt: z.string().describe('Clear, actionable instructions for the subagent')
})

/**
 * Race a wait against the parent turn's abort signal. The abort listener is
 * always removed afterwards (a long turn with many delegations must not
 * accumulate listeners on the turn-level signal).
 */
async function raceWaitWithAbort(
  waitDone: Promise<{ timed_out: boolean; results: any[] }>,
  parentSignal: AbortSignal,
  onAbort: () => Promise<{ timed_out: boolean; results: any[] }>
): Promise<{ timed_out: boolean; results: any[] }> {
  let listener: (() => void) | undefined
  const aborted = new Promise<boolean>((resolve) => {
    listener = () => resolve(true)
    if (parentSignal.aborted) resolve(true)
    else parentSignal.addEventListener('abort', listener, { once: true })
  })
  try {
    const winner = await Promise.race([waitDone.then(() => 'done' as const), aborted.then(() => 'aborted' as const)])
    return winner === 'aborted' ? await onAbort() : await waitDone
  } finally {
    if (listener && !parentSignal.aborted) parentSignal.removeEventListener('abort', listener)
  }
}

export function createAgentTool(
  options: AgentToolOptions
): AgentTool<z.infer<typeof agentToolSchema>> {
  return {
    name: 'Agent',
    description:
      'Spawn an isolated subagent (blocks until it finishes, then returns its final report — the user does not see it, relay the result yourself). Brief it like a smart colleague who has not seen this conversation: give the goal, concrete file paths (with line numbers), and whether it should only research or also edit code. Use for multi-file exploration, planning, or self-contained subtasks; for a single-file lookup use Read/Glob/Grep directly.',
    parameters: agentToolSchema,
    requiresApproval: () => false,
    execute: async (args, context) => {
      // 1:1 Claude Code canUseTool propagation: the subagent inherits the
      // parent's permission engine, sandbox and approval callback. Approval
      // requests surface in the host UI via emitAgentEvent; without any
      // callback SubagentEngine fails closed (auto-deny).
      const onApprovalRequired = wrapSubagentApproval(context)

      if (options.getManager) {
        // Already-aborted parent turn: skip the cold start entirely.
        if (context.signal?.aborted) {
          return `[Subagent ${args.subagent_type} Response (aborted)]:\nParent turn aborted before delegation.`
        }
        // R9 path: async spawn via the engine manager, then wait to keep the
        // tool's synchronous contract (spawn + wait + implicit close).
        const manager = options.getManager()
        const roleName = LEGACY_SUBAGENT_TYPE_TO_ROLE[args.subagent_type] ?? 'general'
        const spawned = manager.spawn(
          {
            message: args.prompt,
            agentType: roleName,
            parentPath: context.agentPath,
            parentAgentId: context.agentId,
          },
          buildSubagentExecutionContext(context)
        )
        const waitDone = manager.wait([spawned.agent_id], 3600000)
        let outcome: Awaited<ReturnType<SubagentManager['wait']>>
        if (context.signal) {
          // Parent-turn abort must not strand the child: race the wait against
          // the parent signal and interrupt the child when it fires.
          const parentSignal = context.signal
          outcome = await raceWaitWithAbort(waitDone, parentSignal, async () => {
            await manager.interrupt(spawned.agent_id).catch(() => {})
            return manager.wait([spawned.agent_id], 5000).catch(() => ({ timed_out: true, results: [] }))
          })
        } else {
          outcome = await waitDone
        }
        const record = outcome.results[0]
        const reason =
          record?.status === 'completed'
            ? 'completed'
            : record?.status === 'interrupted'
              ? 'aborted'
              : 'error'
        if (reason !== 'completed') {
          // 中止/出错：立即释放槽位（B29 契约——中断的子代理无需回看）
          await manager.close(spawned.agent_id).catch(() => {})
        }
        // completed：不 close——记录保留到会话 dispose（侧栏"已结束(关闭前可见)"
        // 分区可回看详情 pane；spawn_agent 同款显式关闭语义）
        const summary =
          record?.status === 'completed'
            ? record.final_message || 'Subagent completed task with no textual summary.'
            : record?.error || `Subagent ${record?.status ?? 'unknown'}`
        // 附加 agent_id 元数据行：聊天流工具行据此解析并打开子代理详情 pane
        return `[Subagent ${args.subagent_type} Response (${reason})]:\n${summary}\n[subagent] {"agent_id": "${spawned.agent_id}", "status": "${reason}"}`
      }

      const activeProvider = options.getProvider ? options.getProvider() : options.provider
      if (!activeProvider) {
        throw new Error('No active LLM provider configured for Subagent delegation')
      }

      const subagent = new SubagentEngine({
        subagentType: args.subagent_type,
        workspaceRoot: context.workspaceRoot || options.workspaceRoot,
        provider: activeProvider,
        parentToolRegistry: options.toolRegistry,
        permissionMode: context.permissionMode,
        permissionEngine: context.permissionEngine,
        approvalStore: context.approvalStore,
        sandboxGuard: context.sandboxGuard,
        onApprovalRequired,
        promptCacheKey: context.sessionId ? `nexus:${context.sessionId}` : undefined,
        preservePromptPrefix: true,
      })

      const result = await subagent.run(args.prompt)
      return `[Subagent ${args.subagent_type} Response (${result.reason})]:\n${result.summary}`
    }
  }
}
