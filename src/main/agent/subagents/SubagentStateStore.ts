import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { LLMMessage } from '../providers/LLMProvider'
import type { SubagentActivity, SubagentStatus } from './types'

export interface PersistedSubagentRecord {
  provider_id?: string
  run_id?: string
  subscribed?: boolean
  recent_activity?: SubagentActivity[]
  agent_id: string
  agent_type: string
  task_name?: string
  agent_path?: string
  status: SubagentStatus
  final_message?: string
  error?: string
  model?: string
  reasoning_effort?: string
  service_tier?: string
  mailbox?: Array<{ sender: string; message: string }>
  created_at: number
  finished_at?: number
  messages: LLMMessage[]
}

export interface PersistedSubagentGraphEdge {
  parent_agent_id?: string
  child_agent_id: string
  parent_path?: string
  child_path?: string
  status: 'open' | 'closed'
  created_at: number
  closed_at?: number
}

export interface PersistedSubagentBudget {
  limit?: number
  used: number
  sampling_token_weight: number
  prefill_token_weight: number
}

interface PersistedSubagentFile {
  version: 1 | 2
  records: PersistedSubagentRecord[]
  graph?: PersistedSubagentGraphEdge[]
  budget?: PersistedSubagentBudget
}

const validId = (id: string) => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,200}$/.test(id)

/** Small atomic JSON store for terminal subagent metadata and conversation history. */
export class SubagentStateStore {
  constructor(private readonly filePath: string) {}

  transcriptPath(agentId: string): string {
    if (!validId(agentId)) throw new Error('Invalid subagent identifier')
    return path.join(path.dirname(this.filePath), 'rollouts', `${agentId}.json`)
  }

  saveTranscript(agentId: string, payload: { agent_id: string; status: SubagentStatus; messages: LLMMessage[] }): string {
    const target = this.transcriptPath(agentId)
    const dir = path.dirname(target)
    fs.mkdirSync(dir, { recursive: true })
    const temp = path.join(dir, `.${path.basename(target)}.${randomUUID()}.tmp`)
    const handle = fs.openSync(temp, 'wx')
    try {
      fs.writeFileSync(handle, JSON.stringify({ version: 1, ...payload }), 'utf8')
      fs.fsyncSync(handle)
    } finally {
      fs.closeSync(handle)
    }
    try {
      fs.renameSync(temp, target)
    } finally {
      try { fs.unlinkSync(temp) } catch {}
    }
    return target
  }

  load(): PersistedSubagentRecord[] {
    return this.loadSnapshot().records
  }

  loadSnapshot(): { records: PersistedSubagentRecord[]; graph: PersistedSubagentGraphEdge[]; budget?: PersistedSubagentBudget } {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<PersistedSubagentFile>
      if ((parsed.version !== 1 && parsed.version !== 2) || !Array.isArray(parsed.records)) return { records: [], graph: [] }
      const records = parsed.records.filter((record): record is PersistedSubagentRecord =>
        Boolean(record && validId(record.agent_id) && typeof record.agent_type === 'string' && Array.isArray(record.messages) &&
          ['pending', 'running', 'completed', 'errored', 'interrupted'].includes(record.status) &&
          (record.mailbox === undefined || Array.isArray(record.mailbox)) &&
          (record.recent_activity === undefined || Array.isArray(record.recent_activity)))
      )
      return { records, graph: Array.isArray(parsed.graph) ? parsed.graph : [], budget: parsed.budget }
    } catch {
      return { records: [], graph: [] }
    }
  }

  save(records: PersistedSubagentRecord[], graph: PersistedSubagentGraphEdge[] = [], budget?: PersistedSubagentBudget): void {
    const dir = path.dirname(this.filePath)
    fs.mkdirSync(dir, { recursive: true })
    const temp = path.join(dir, `.${path.basename(this.filePath)}.${randomUUID()}.tmp`)
    const handle = fs.openSync(temp, 'wx')
    try {
      fs.writeFileSync(handle, JSON.stringify({ version: 2, records, graph, budget } satisfies PersistedSubagentFile), 'utf8')
      fs.fsyncSync(handle)
    } finally {
      fs.closeSync(handle)
    }
    try {
      fs.renameSync(temp, this.filePath)
    } finally {
      try { fs.unlinkSync(temp) } catch {}
    }
  }
}
