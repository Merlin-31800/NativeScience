import { z } from 'zod'
import type { AgentTool, ToolContext } from '../tools/ToolRegistry'
import type { ApprovalRequest } from '@shared/types'
import type { LLMMessage } from '../providers/LLMProvider'
import type { SubagentExecutionContext, SubagentManager } from './SubagentManager'
import { buildSpawnRolesDescription, type AgentRoleConfig } from './roles'

export interface SubagentToolsOptions {
  getManager: () => SubagentManager
  roles: Map<string, AgentRoleConfig>
  /** Access to the parent conversation for fork_context (Codex full-history fork). */
  getParentMessages?: () => LLMMessage[]
}

/**
 * Approval uplift shared by every subagent entry point: the child cannot show
 * UI, so asks surface in the host turn via emitAgentEvent before being handed
 * to the parent's approval callback (1:1 Claude Code canUseTool propagation).
 */
export function wrapSubagentApproval(
  context: ToolContext
): ((request: ApprovalRequest) => Promise<boolean | any>) | undefined {
  if (!context.onApprovalRequired) return undefined
  return async (request: ApprovalRequest) => {
    context.emitAgentEvent?.({
      type: 'status_change',
      status: 'awaiting_confirmation',
      message: `Awaiting user confirmation for ${request.toolName} (subagent)...`,
    })
    context.emitAgentEvent?.({ type: 'approval_required', request })
    return await context.onApprovalRequired!(request)
  }
}

/**
 * Thread the parent ToolContext into a child run (Codex apply_spawn_agent_
 * runtime_overrides + the legacy Agent tool's approval uplift): permission
 * five-piece set passes through; without an approval callback every ask in
 * the child FAILS CLOSED (auto-deny).
 */
export function buildSubagentExecutionContext(context: ToolContext): SubagentExecutionContext {
  return {
    permissionMode: context.getPermissionMode ? context.getPermissionMode() : context.permissionMode,
    permissionEngine: context.permissionEngine,
    sandboxGuard: context.sandboxGuard,
    approvalStore: context.approvalStore,
    onApprovalRequired: wrapSubagentApproval(context),
    onProgress: (message) => context.onProgress?.(message),
  }
}

/**
 * R9 multi-agent tool family (Codex MAv1 surface). spawn is async: it returns
 * an agent_id immediately; results are collected via wait_agent. Completed
 * agents hold their concurrency slot until close_agent (Codex v1 semantics).
 */
export function createSubagentTools(options: SubagentToolsOptions): AgentTool<any>[] {
  const spawnAgentTool: AgentTool<any> = {
    name: 'spawn_agent',
    description: () =>
      `Spawn a subagent (a background worker with its own isolated context — it has NOT seen this conversation) and get an agent_id back immediately.\n` +
      `When to delegate: multi-file research, broad exploration, or a self-contained subtask that would bloat this conversation. Do NOT delegate a single-file lookup or a 2-3 file read — use Read/Glob/Grep directly.\n` +
      `How to write \`message\`: brief it like a smart colleague who just walked in. State the goal, whether it is read-only research or a code-change task, and give concrete file paths (with line numbers) and exact steps. Never write "based on your findings" or "as discussed" — the agent cannot see any of this conversation, and never delegate understanding.\n` +
      `Parallelism: fire several spawn_agent calls in ONE message when the tasks are independent; collect them with wait_agent.\n` +
      `Lifecycle: a [subagent_notification] arrives when an agent settles — harvest its result with wait_agent then; do NOT poll list_agents in a loop. Send extra input with send_message; stop or release with interrupt_agent / close_agent (completed agents hold their concurrency slot until closed).\n` +
      `${buildSpawnRolesDescription(options.roles)}`,
    parameters: z.object({
      message: z.string().describe('Initial plain-text task for the new agent.'),
      agent_type: z
        .string()
        .optional()
        .describe('Role for the new agent. Omit for the default general-purpose role.'),
      task_name: z
        .string()
        .min(1)
        .describe('Required canonical task label used to build the agent path.'),
      fork_context: z
        .boolean()
        .optional()
        .describe('True forks the current conversation history into the new agent; false or omitted starts with only the initial prompt.'),
      fork_turns: z
        .string()
        .optional()
        .describe('Codex V2 fork mode: none, all, or a positive number of inherited turns.'),
      model: z
        .string()
        .optional()
        .describe('Model override for the new agent. A role-locked model wins over this argument.'),
      provider_id: z.string().min(1).optional().describe('Configured provider ID for an explicit model override.'),
      reasoning_effort: z
        .string()
        .optional()
        .describe('Reasoning effort override for the selected model.'),
    }),
    requiresApproval: () => false,
    execute: async (args: {
      message: string
      agent_type?: string
      task_name: string
      fork_context?: boolean
      fork_turns?: string
      model?: string
      provider_id?: string
      reasoning_effort?: string
    }, context) => {
      const manager = options.getManager()
      const result = manager.spawn(
        {
          message: args.message,
          agentType: args.agent_type,
          taskName: args.task_name,
          // Compatibility alias: V2 receives only fork_turns internally.
          // This keeps old clients working while preserving Codex's
          // fail-closed manager contract (fork_context is V1-only).
          forkTurns: args.fork_turns ?? (args.fork_context === true ? 'all' : undefined),
          forkContext: undefined,
          model: args.model,
          providerId: args.provider_id,
          reasoningEffort: args.reasoning_effort,
          parentPath: context.agentPath,
          parentAgentId: context.agentId,
          forkedMessages: (args.fork_context === true || args.fork_turns?.trim().toLowerCase() === 'all')
            ? options.getParentMessages?.() ?? []
            : undefined,
        },
        buildSubagentExecutionContext(context)
      )
      return JSON.stringify(result)
    }
  }

  const sendMessageTool: AgentTool<any> = {
    name: 'send_message',
    description:
      'Send a message to an existing subagent. Delivered while the agent is running (queued until its next model request) or as a follow-up task when it has finished (triggers a new run continuing the same history).',
    parameters: z.object({
      target: z.string().describe('Agent id from spawn_agent.'),
      message: z.string().describe('Message body to deliver.')
    }),
    requiresApproval: () => false,
    execute: async (args: { target: string; message: string }, context) => {
      const manager = options.getManager()
      return JSON.stringify(await manager.send(args.target, args.message, context.agentId ?? 'parent', buildSubagentExecutionContext(context)))
    }
  }

  const waitAgentTool: AgentTool<any> = {
    name: 'wait_agent',
    description:
      'Wait for subagents to reach a terminal status (completed/errored/interrupted) and return their results. Pass multiple ids to wait for whichever finishes first.',
    parameters: z.object({
      targets: z.array(z.string()).describe('Agent ids to wait on.'),
      timeout_ms: z
        .number()
        .int()
        .positive()
        .optional()
        .describe('Timeout in milliseconds (default 30000, clamped to [10000, 3600000]).')
    }),
    requiresApproval: () => false,
    execute: async (args: { targets: string[]; timeout_ms?: number }) => {
      const manager = options.getManager()
      // Codex multi_agents_common.rs: default 30s, clamped to [10s, 1h].
      const timeout = Math.min(Math.max(args.timeout_ms ?? 30000, 10000), 3600000)
      const outcome = await manager.wait(args.targets, timeout)
      return JSON.stringify(outcome)
    }
  }

  const interruptAgentTool: AgentTool<any> = {
    name: 'interrupt_agent',
    description:
      "Interrupt a subagent's current run. The agent remains available for follow-up messages; its status becomes interrupted.",
    parameters: z.object({
      target: z.string().describe('Agent id from spawn_agent.')
    }),
    requiresApproval: () => false,
    execute: async (args: { target: string }) => {
      const manager = options.getManager()
      return JSON.stringify(await manager.interrupt(args.target))
    }
  }

  const closeAgentTool: AgentTool<any> = {
    name: 'close_agent',
    description:
      'Close a subagent and free its concurrency slot (completed agents count toward the limit until closed). Interrupts it first if still running.',
    parameters: z.object({
      target: z.string().describe('Agent id from spawn_agent.')
    }),
    requiresApproval: () => false,
    execute: async (args: { target: string }) => {
      const manager = options.getManager()
      return JSON.stringify(await manager.close(args.target))
    }
  }

  const listAgentsTool: AgentTool<any> = {
    name: 'list_agents',
    description: 'List subagents spawned in this session with their current status.',
    parameters: z.object({}),
    requiresApproval: () => false,
    execute: async () => {
      const manager = options.getManager()
      return JSON.stringify(manager.list())
    }
  }

  return [spawnAgentTool, sendMessageTool, waitAgentTool, interruptAgentTool, closeAgentTool, listAgentsTool]
}
