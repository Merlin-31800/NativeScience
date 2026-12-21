import { z } from 'zod'
import type { AgentTool, ToolContext } from '../agent/tools/ToolRegistry'
import type { ToolRegistry } from '../agent/tools/ToolRegistry'

/**
 * Batch O2-Backend: Cat-scoped connector + automation tools.
 *
 * Pure tool factory only: nothing here wires the tools into AgentEngine / entry —
 * that wiring belongs to a later batch. Every tool validates its arguments with
 * zod and fails closed when the call does not come from an active Cat session.
 */
export const CATS_CONNECTOR_TOOL_NAMES = [
  'send_feishu_message',
  'send_qq_email',
  'create_automation',
  'list_automations',
  'toggle_automation',
] as const
export type CatsConnectorToolName = (typeof CATS_CONNECTOR_TOOL_NAMES)[number]

export type CatsConnectorAction =
  | 'feishu_send'
  | 'qq_mail_send'
  | 'automation_create'
  | 'automation_list'
  | 'automation_toggle'

export interface CatsConnectorContext {
  catId: string
  runId?: string
}

export type CatsConnectorCaller = (
  action: CatsConnectorAction,
  payload: Record<string, unknown>,
  context: CatsConnectorContext
) => Promise<unknown>

const sendFeishuSchema = z.object({
  title: z.string().min(1).max(240).describe('Short message title shown in the Feishu group'),
  content: z.string().min(1).max(8000).describe('Plain text message body'),
})

const emailRecipientSchema = z.string().email().max(320)

const sendQqEmailSchema = z.object({
  to: z
    .union([emailRecipientSchema, z.array(emailRecipientSchema).min(1).max(20)])
    .describe('Recipient mailbox address, or a list of addresses'),
  subject: z.string().min(1).max(240).describe('Email subject'),
  body: z.string().min(1).max(8000).describe('Plain text email body'),
})

const createAutomationSchema = z.object({
  name: z.string().min(1).max(160).describe('Human readable automation name'),
  schedule_expr: z
    .string()
    .min(1)
    .max(240)
    .describe('Schedule expression, e.g. "0 9 * * *" for cron or "0 3 * * *" for daily'),
  prompt: z.string().min(1).max(8000).describe('Task prompt sent to this Cat on every run'),
})

const listAutomationsSchema = z.object({})

const toggleAutomationSchema = z.object({
  automation_id: z.string().min(1).max(200).describe('Automation id returned by list_automations'),
  enabled: z.boolean().describe('true to enable the automation, false to disable it'),
})

export function resolveCatsConnectorContext(context: ToolContext): CatsConnectorContext {
  let catId = typeof context.catId === 'string' ? context.catId.trim() : ''
  if (!catId && typeof context.sessionId === 'string' && context.sessionId.startsWith('cats:')) {
    const rest = context.sessionId.slice('cats:'.length)
    const sep = rest.indexOf(':')
    const candidate = sep >= 0 ? rest.slice(0, sep) : rest
    if (candidate) catId = candidate
  }
  if (!catId) {
    throw new Error('Cat connector tools are only available in an active Cat session')
  }
  const runId =
    typeof context.runId === 'string' && context.runId.trim() ? context.runId.trim() : undefined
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

export function createCatsConnectorTools(call: CatsConnectorCaller): AgentTool[] {
  return [
    {
      name: 'send_feishu_message',
      description:
        'Send a text message to the Feishu group bound to this Cat through its Feishu connector. ' +
        'Requires a configured and enabled Feishu webhook connector for this Cat.',
      parameters: sendFeishuSchema,
      searchHint: 'send feishu lark group message',
      execute: async (args: z.infer<typeof sendFeishuSchema>, context: ToolContext) => {
        const parsed = sendFeishuSchema.parse(args)
        const result = await call(
          'feishu_send',
          { title: parsed.title, content: parsed.content },
          resolveCatsConnectorContext(context)
        )
        return formatToolResult(result)
      },
    },
    {
      name: 'send_qq_email',
      description:
        'Send an email from the QQ Mail connector bound to this Cat. ' +
        'Requires a configured and enabled QQ Mail connector for this Cat.',
      parameters: sendQqEmailSchema,
      searchHint: 'send qq email mail message',
      execute: async (args: z.infer<typeof sendQqEmailSchema>, context: ToolContext) => {
        const parsed = sendQqEmailSchema.parse(args)
        const result = await call(
          'qq_mail_send',
          { to: parsed.to, subject: parsed.subject, body: parsed.body },
          resolveCatsConnectorContext(context)
        )
        return formatToolResult(result)
      },
    },
    {
      name: 'create_automation',
      description:
        'Create a scheduled automation for this Cat. The prompt is sent to the Cat as a ' +
        '[Automation: <name>] task message every time the schedule fires.',
      parameters: createAutomationSchema,
      searchHint: 'create schedule automation cron task',
      execute: async (args: z.infer<typeof createAutomationSchema>, context: ToolContext) => {
        const parsed = createAutomationSchema.parse(args)
        const result = await call(
          'automation_create',
          {
            name: parsed.name,
            schedule_expr: parsed.schedule_expr,
            prompt: parsed.prompt,
          },
          resolveCatsConnectorContext(context)
        )
        return formatToolResult(result)
      },
    },
    {
      name: 'list_automations',
      description:
        'List the automations of this Cat, including the built-in memory maintenance task ' +
        'and the last run status of each automation.',
      parameters: listAutomationsSchema,
      searchHint: 'list automations schedule status',
      isReadOnly: () => true,
      execute: async (args: z.infer<typeof listAutomationsSchema>, context: ToolContext) => {
        listAutomationsSchema.parse(args ?? {})
        const result = await call('automation_list', {}, resolveCatsConnectorContext(context))
        return formatToolResult(result)
      },
    },
    {
      name: 'toggle_automation',
      description: 'Enable or disable one automation of this Cat by automation_id.',
      parameters: toggleAutomationSchema,
      searchHint: 'enable disable automation toggle',
      execute: async (args: z.infer<typeof toggleAutomationSchema>, context: ToolContext) => {
        if (!args || typeof (args as { enabled?: unknown }).enabled !== 'boolean') {
          throw new Error('invalid_enabled: enabled must be a strict boolean')
        }
        const parsed = toggleAutomationSchema.parse(args)
        const result = await call(
          'automation_toggle',
          { automation_id: parsed.automation_id, enabled: parsed.enabled },
          resolveCatsConnectorContext(context)
        )
        return formatToolResult(result)
      },
    },
  ]
}

export function registerCatsConnectorTools(
  registry: ToolRegistry,
  call: CatsConnectorCaller
): void {
  for (const tool of createCatsConnectorTools(call)) {
    registry.registerTool(tool)
  }
}
