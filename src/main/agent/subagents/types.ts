export type SubagentType = 'Explore' | 'Plan' | 'General'

export interface SubagentRunResult {
  reason: 'completed' | 'aborted' | 'error'
  summary: string
}

/** R9: lifecycle status of a spawned subagent (Codex AgentStatus, simplified). */
export type SubagentStatus = 'pending' | 'running' | 'completed' | 'errored' | 'interrupted'

export interface SubagentSpawnRequest {
  message: string
  agentType?: string
  /** Display label for the task (Codex task_name). */
  taskName?: string
  /** Copy the parent conversation history into the child (Codex fork_context). */
  forkContext?: boolean
  /** Codex V2 fork mode: none, all, or a positive number of inherited turns. */
  forkTurns?: string
  /** Explicit model override; role.model (locked) wins over this. */
  model?: string
  providerId?: string
  reasoningEffort?: string
  /** Canonical parent task path used to build the child AgentPath. */
  parentPath?: string
  parentAgentId?: string
  /** Parent history snapshot used when forkContext is true. */
  forkedMessages?: import('../providers/LLMProvider').LLMMessage[]
}

export interface SubagentWaitResult {
  agent_id: string
  agent_type: string
  task_name?: string
  agent_path?: string
  status: SubagentStatus
  final_message?: string
  error?: string
}

export interface SubagentListEntry {
  agent_id: string
  agent_type: string
  task_name?: string
  agent_path?: string
  status: SubagentStatus
  created_at: number
  finished_at?: number
  /** R10 (O1): in-flight tool activity; cleared once the tool settles. */
  current_activity?: SubagentActivity
}

/**
 * R10 (O1): one tool activity inside a subagent run. `start` marks a tool
 * beginning (becomes the record's current activity); `complete` closes it out
 * with outcome and duration. Wire-format (snake_case) — passes through IPC
 * and list_agents JSON unchanged.
 */
export interface SubagentActivity {
  tool_call_id?: string
  run_id?: string
  phase: 'start' | 'complete'
  tool_name: string
  /** Short argument digest, e.g. `src/agent/core/query.ts`. */
  summary: string
  is_error?: boolean
  duration_ms?: number
  at: number
}
