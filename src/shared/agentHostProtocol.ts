import { z } from 'zod'
import type { AgentEvent, CronRun, ProviderConfig } from './types'

export const HOST_PROTOCOL_VERSION = 1
/** Bind a delayed mutation to the turn the caller actually observed. */
export interface HostRunTarget {
  sessionId?: string
  expectedRunId?: string
}
export interface AcceptedTurn {
  runId: string
  userMessageId: string
  assistantMessageId: string
  timestamp: number
}
export interface HostInit {
  sessionDir: string
  indexDir: string
  workspaceRoot: string
  providerConfig: ProviderConfig
  memoryConfigDir?: string
  composerHistoryPath?: string
}
export interface HostError { code: string; message: string; status?: number }
export interface HostEventEnvelope {
  prevSeq?: number
  sessionId: string
  runId?: string
  hostEpoch: string
  seq: number
  event: AgentEvent
}

export const hostRequestSchema = z.object({
  type: z.literal('request'),
  protocolVersion: z.literal(HOST_PROTOCOL_VERSION),
  hostEpoch: z.string().min(1),
  requestId: z.string().min(1),
  method: z.string().min(1),
  sessionId: z.string().optional(),
  runId: z.string().optional(),
  params: z.unknown().optional(),
})
export type HostRequest = z.infer<typeof hostRequestSchema>
export type HostMessage =
  | HostRequest
  | { type: 'response'; hostEpoch: string; requestId: string; result?: unknown; error?: HostError }
  | { type: 'events'; hostEpoch: string; batch: HostEventEnvelope[] }
  | { type: 'process'; hostEpoch: string; action: 'spawn' | 'exit'; pid: number }
  | { type: 'log'; hostEpoch: string; level: 'info' | 'error'; code: string; requestId?: string; sessionId?: string; runId?: string }
  | { type: 'cron-run'; hostEpoch: string; run: CronRun }

export function serializeHostError(error: unknown): HostError {
  const e = error as { code?: string; message?: string; status?: number }
  return {
    code: e?.code || (e?.status === 409 ? 'CONFLICT' : 'HOST_ERROR'),
    message: e?.message || String(error),
    ...(typeof e?.status === 'number' ? { status: e.status } : {}),
  }
}
