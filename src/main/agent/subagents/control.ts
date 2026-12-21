import { z } from 'zod'

const target = {
  hostEpoch: z.string().min(1).max(200),
  sessionId: z.string().min(1).max(200),
  agentId: z.string().uuid(),
  runId: z.string().uuid(),
}

// This is an IPC contract. The renderer cannot choose a wider permission
// mode, supply a path, edit tool inputs or replace the provider.
export const subagentControlSchema = z.discriminatedUnion('action', [
  z.object({ ...target, action: z.literal('send'), message: z.string().trim().min(1).max(32000) }).strict(),
  z.object({ ...target, action: z.literal('subscribe'), subscribed: z.boolean() }).strict(),
  z.object({ ...target, action: z.literal('interrupt') }).strict(),
  z.object({ ...target, action: z.literal('approve'), requestId: z.string().uuid(), approved: z.boolean() }).strict(),
])
