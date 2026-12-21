import { appendFileSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { replaceDurably } from '../../session/durableFile'
import type { LLMMessage } from '../providers/LLMProvider'
import type { SubagentStatus } from './types'
import type { SubagentTrace, SubagentUiActivity } from '@shared/types'

/**
 * R10 (O2) 子代理转录持久化(对标 Claude Code sidechain JSONL):
 * <transcriptDir>/subagents/<safe(sessionId)>/agent-<safe(agentId)>.jsonl
 * + 同名 .meta.json(sidecar,含原始 sessionId——目录名 sanitize 有损,反查靠它)。
 *
 * 写入为纯 fs 操作(抛错),best-effort 吞错归 SubagentManager(同 notifyTerminal
 * 惯例);读取为容错操作(坏行/缺失返回空),供 UI 只读还原,绝不影响模型面。
 */

export interface SubagentTranscriptMeta extends SubagentTrace {
  recent_activity?: SubagentUiActivity[]
  agent_id: string
  /** Original (unsanitized) session id — the directory name is lossy. */
  session_id: string
  agent_type: string
  task_name?: string
  status: SubagentStatus
  created_at: number
  finished_at?: number
  final_message?: string
  error?: string
}

/** Same lossy sanitize as SessionStore safeId (sessionStore.ts). */
function safeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, '_')
}

export function subagentTranscriptDir(transcriptDir: string, sessionId: string): string {
  return join(transcriptDir, 'subagents', safeId(sessionId))
}

function transcriptFilePath(dir: string, agentId: string): string {
  return join(dir, `agent-${safeId(agentId)}.jsonl`)
}

function metaFilePath(dir: string, agentId: string): string {
  return join(dir, `agent-${safeId(agentId)}.meta.json`)
}

/** Append the not-yet-persisted tail of a conversation; returns the new
 * written count (thread through the caller — append-only, never rewrite). */
export function appendSubagentMessages(
  transcriptDir: string,
  sessionId: string,
  agentId: string,
  messages: LLMMessage[],
  writtenCount: number
): number {
  const fresh = messages.slice(writtenCount)
  if (fresh.length === 0) return writtenCount
  const dir = subagentTranscriptDir(transcriptDir, sessionId)
  mkdirSync(dir, { recursive: true })
  appendFileSync(
    transcriptFilePath(dir, agentId),
    fresh.map((m) => JSON.stringify(m)).join('\n') + '\n',
    'utf-8'
  )
  return writtenCount + fresh.length
}

/** Durable sidecar replacement (temp+sync+rename via session replaceDurably). */
export async function writeSubagentMeta(
  transcriptDir: string,
  sessionId: string,
  meta: SubagentTranscriptMeta
): Promise<void> {
  const dir = subagentTranscriptDir(transcriptDir, sessionId)
  mkdirSync(dir, { recursive: true })
  await replaceDurably(metaFilePath(dir, meta.agent_id), JSON.stringify(meta))
}

export function readSubagentMeta(
  transcriptDir: string,
  sessionId: string,
  agentId: string
): SubagentTranscriptMeta | undefined {
  try {
    const raw = readFileSync(metaFilePath(subagentTranscriptDir(transcriptDir, sessionId), agentId), 'utf-8')
    const meta = JSON.parse(raw) as SubagentTranscriptMeta
    return meta.agent_id === agentId && meta.session_id === sessionId ? meta : undefined
  } catch {
    return undefined
  }
}

export function readSubagentTranscript(
  transcriptDir: string,
  sessionId: string,
  agentId: string
): LLMMessage[] {
  try {
    const raw = readFileSync(transcriptFilePath(subagentTranscriptDir(transcriptDir, sessionId), agentId), 'utf-8')
    const out: LLMMessage[] = []
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      try {
        const parsed = JSON.parse(line) as LLMMessage
        if (parsed && typeof parsed.role === 'string') out.push(parsed)
      } catch {
        // torn/corrupt line — skip, keep the readable prefix
      }
    }
    return out
  } catch {
    return []
  }
}

/** Disk-only detail for UI restore (host subagents.detail fallback). Null when
 * nothing was persisted for this agent. */
export function readSubagentDetail(
  transcriptDir: string,
  sessionId: string,
  agentId: string
):
  | (SubagentTranscriptMeta & { messages: LLMMessage[] })
  | null {
  const meta = readSubagentMeta(transcriptDir, sessionId, agentId)
  if (!meta) return null
  return { ...asTranscript(meta), messages: readSubagentTranscript(transcriptDir, sessionId, agentId) }
}

// Only used after a live lookup misses. A snapshot cannot attest to a still
// running process and must never enable commands, even if copied from a host.
function asTranscript(meta: SubagentTranscriptMeta): SubagentTranscriptMeta {
  return {
    ...meta, source: 'transcript', read_only: true, host_epoch: undefined,
    status: meta.status === 'running' || meta.status === 'pending' ? 'interrupted' : meta.status,
  }
}

/** Scan every persisted subagent meta across sessions (host subagents.list
 * merge for entries whose engine no longer exists). Best-effort. */
export function listDiskSubagents(transcriptDir: string): SubagentTranscriptMeta[] {
  const root = join(transcriptDir, 'subagents')
  const out: SubagentTranscriptMeta[] = []
  let sessionDirs: string[]
  try {
    sessionDirs = readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
  } catch {
    return out
  }
  for (const dirName of sessionDirs) {
    let files: string[] = []
    try {
      files = readdirSync(join(root, dirName)).filter((f) => f.endsWith('.meta.json'))
    } catch {
      continue
    }
    for (const file of files) {
      try {
        const meta = JSON.parse(readFileSync(join(root, dirName, file), 'utf-8')) as SubagentTranscriptMeta
        if (typeof meta.agent_id === 'string' && typeof meta.session_id === 'string' &&
          safeId(meta.session_id) === dirName && file === `agent-${safeId(meta.agent_id)}.meta.json`) {
          out.push(asTranscript(meta))
        }
      } catch {
        // corrupt sidecar — skip
      }
    }
  }
  return out
}
