import { z } from 'zod'
import type { AgentTool, ToolContext } from '../agent/tools/ToolRegistry'
import type { ToolRegistry } from '../agent/tools/ToolRegistry'

export const CATS_MAIL_TOOL_NAMES = ['ask_cat', 'handoff_cat', 'reply_cat'] as const
export type CatsMailToolName = (typeof CATS_MAIL_TOOL_NAMES)[number]

export type CatsMailAction = 'send' | 'reply'

export interface CatsMailContext {
  catId: string
  runId?: string
}

export type CatsMailCaller = (
  action: CatsMailAction,
  payload: Record<string, unknown>,
  context: CatsMailContext
) => Promise<unknown>

const askCatSchema = z.object({
  to_cat_id: z.string().min(1).max(160).describe('Target Cat cat_id or unique display_name to ask a question'),
  subject: z.string().min(1).max(240).describe('Short mail subject'),
  body: z.string().min(1).max(8000).describe('Question body for the target Cat'),
})

const handoffCatSchema = z.object({
  to_cat_id: z.string().min(1).max(160).describe('Target Cat cat_id or unique display_name receiving the handoff'),
  subject: z.string().min(1).max(240).describe('Short handoff subject'),
  body: z.string().min(1).max(8000).describe('Handoff details and expected work'),
})

const replyCatSchema = z.object({
  mail_id: z.string().min(1).max(200).describe('Mail id from the [Cat Mail] wake prompt'),
  body: z.string().min(1).max(8000).describe('Reply body for the original sender Cat'),
})

function resolveMailContext(context: ToolContext): CatsMailContext {
  let catId = typeof context.catId === 'string' ? context.catId.trim() : ''
  if (!catId && typeof context.sessionId === 'string' && context.sessionId.startsWith('cats:')) {
    const rest = context.sessionId.slice('cats:'.length)
    const sep = rest.indexOf(':')
    const candidate = sep >= 0 ? rest.slice(0, sep) : rest
    if (candidate) catId = candidate
  }
  if (!catId) {
    throw new Error('Cat mail tools are only available in an active Cat session')
  }
  const runId = typeof context.runId === 'string' && context.runId.trim() ? context.runId.trim() : undefined
  return { catId, runId }
}

function formatToolResult(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value ?? {})
  } catch {
    return String(value)
  }
}

export function createCatsMailTools(call: CatsMailCaller): AgentTool[] {
  return [
    {
      name: 'ask_cat',
      description:
        'Send an asynchronous question to another Cat and wake that Cat. ' +
        'Use this when you need information or a decision from a teammate Cat. ' +
        'When the teammate replies, you will be woken with a [Cat Mail Reply] message.',
      parameters: askCatSchema,
      searchHint: 'send cat mail question ask teammate',
      execute: async (args: z.infer<typeof askCatSchema>, context: ToolContext) => {
        const result = await call(
          'send',
          {
            to_cat_id: args.to_cat_id,
            kind: 'question',
            subject: args.subject,
            body: args.body,
          },
          resolveMailContext(context)
        )
        return formatToolResult(result)
      },
    },
    {
      name: 'handoff_cat',
      description:
        'Hand off work to another Cat with an asynchronous handoff mail and wake that Cat. ' +
        'Use this when transferring a task rather than asking for a reply.',
      parameters: handoffCatSchema,
      searchHint: 'hand off task to another cat',
      execute: async (args: z.infer<typeof handoffCatSchema>, context: ToolContext) => {
        const result = await call(
          'send',
          {
            to_cat_id: args.to_cat_id,
            kind: 'handoff',
            subject: args.subject,
            body: args.body,
          },
          resolveMailContext(context)
        )
        return formatToolResult(result)
      },
    },
    {
      name: 'reply_cat',
      description:
        'Reply to a pending [Cat Mail] message using its mail_id. ' +
        'For a question, this wakes the original sender Cat with your reply; ' +
        'for a handoff, it closes the mail without waking the sender.',
      parameters: replyCatSchema,
      searchHint: 'reply cat mail wake sender',
      execute: async (args: z.infer<typeof replyCatSchema>, context: ToolContext) => {
        const result = await call(
          'reply',
          {
            mail_id: args.mail_id,
            body: args.body,
          },
          resolveMailContext(context)
        )
        return formatToolResult(result)
      },
    },
  ]
}

export function registerCatsMailTools(registry: ToolRegistry, call: CatsMailCaller): void {
  for (const tool of createCatsMailTools(call)) {
    registry.registerTool(tool)
  }
}