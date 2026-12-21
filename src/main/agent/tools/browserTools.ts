import { z } from 'zod'
import type { AgentTool, ToolContext } from './ToolRegistry'
import { runBrowserCommand } from '../runtime/desktopCapabilities'

const browserTaskParameters = z.object({
  goal: z
    .string()
    .min(1)
    .describe('Natural-language goal for the browser, including the result the user wants.'),
  mode: z
    .enum(['read', 'write'])
    .optional()
    .describe('read: observe/extract/compare only; write is reserved and currently rejected.'),
  allowedDomains: z
    .array(z.string())
    .optional()
    .describe(
      'Recorded as an audit signal for main-frame navigations; outside hosts are reported, not blocked, so login/CAPTCHA redirects still work.'
    ),
  maxSteps: z.number().int().min(1).max(100).optional(),
  timeoutSeconds: z.number().min(1).max(1800).optional(),
})

type BrowserTaskArgs = z.infer<typeof browserTaskParameters>

// The agent timeout starts after Chrome/warm-up; the wait must cover that.
const BROWSER_WAIT_SLACK_SECONDS = 90

async function cancelBrowserTask(context: ToolContext): Promise<void> {
  await runBrowserCommand('cancel', {}, context).catch(() => undefined)
}

/** A stopped chat turn must release the browser slot, not leave it running. */
function waitForBrowserResult<T>(promise: Promise<T>, context: ToolContext): Promise<T> {
  const signal = context.signal
  if (!signal) return promise
  if (signal.aborted) {
    void cancelBrowserTask(context)
    return Promise.reject(new Error('browser task cancelled'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort)
      void cancelBrowserTask(context).finally(() => reject(new Error('browser task cancelled')))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      }
    )
  })
}

export const browserTaskTool: AgentTool<BrowserTaskArgs> = {
  name: 'browser_task',
  aliases: ['browser'],
  description:
    'Open the AI browser, complete a web task from a natural-language goal, and return a structured result with evidence. ' +
    'Read mode only observes, extracts and compares; it must not submit forms or complete purchases. ' +
    'For a site search with a predictable search URL, put that exact URL (with query and sort parameters) in the goal: ' +
    'the browser agent then opens the result page directly instead of spending steps on navigation. ' +
    'Ask for exactly what the user needs (usually the top 3 items with the named fields); do not add extra candidates, pagination or filtering the user did not ask for. ' +
    'If the requested fields are not on the list page (ratings, region, year), open the detail page or use the site public API instead of looping filter clicks; for B站 film lists the hash filter URL (#...style_id=...) or api.bilibili.com/pgc/season/index/result are the reliable routes, and multi-category requests should be split into separate tasks. ' +
    'If the page needs login, a captcha or MFA, the task pauses for the user to take over.',
  searchHint: 'browser web page automate navigate extract compare',
  parameters: browserTaskParameters,
  isReadOnly: args => (args?.mode ?? 'read') === 'read',
  isConcurrencySafe: () => false,
  requiresApproval: args => (args?.mode ?? 'read') === 'write',
  validateInput: async args => {
    if ((args.mode ?? 'read') === 'write') {
      return { result: false, message: 'browser write mode is not available yet; use read mode' }
    }
    return { result: true }
  },
  execute: async (args, context) => {
    const mode = args.mode ?? 'read'
    const maxSteps = args.maxSteps ?? 30
    const timeoutSeconds = args.timeoutSeconds ?? 300
    const started = (await runBrowserCommand(
      'start',
      {
        goal: args.goal,
        mode,
        policy: {
          allowedDomains: args.allowedDomains,
          maxSteps,
          timeoutSeconds,
          readOnly: mode === 'read',
        },
        maxSteps,
        timeoutSeconds,
      },
      context
    )) as { runId: string }

    context.onProgress?.(`browser_task started: ${started.runId}`)
    const result = await waitForBrowserResult(
      runBrowserCommand(
        'wait',
        {
          runId: started.runId,
          timeoutMs: (timeoutSeconds + BROWSER_WAIT_SLACK_SECONDS) * 1000,
        },
        context
      ),
      context
    )
    return JSON.stringify(result, null, 2)
  },
}

const browserPlanParameters = z.object({
  goal: z.string().min(1).describe('Natural-language goal that requires form filling or a submission.'),
  attachments: z
    .array(z.string())
    .max(5)
    .optional()
    .describe(
      'Absolute local file paths the user explicitly asked to attach. The plan may use upload steps for exactly these files.'
    ),
  allowedDomains: z.array(z.string()).optional(),
  maxSteps: z.number().int().min(1).max(100).optional(),
  timeoutSeconds: z.number().min(1).max(1800).optional(),
})

type BrowserPlanArgs = z.infer<typeof browserPlanParameters>

export const browserPlanTool: AgentTool<BrowserPlanArgs> = {
  name: 'browser_plan',
  aliases: ['browser_write_plan'],
  description:
    'Produce a write-mode ActionPlan only for forms that create/modify/submit a real transaction (booking, purchase, sending a message). ' +
    'Never use for search, opening pages, login, or reading/extracting content — use browser_task for those read-only actions. ' +
    'The browser explores read-only and returns steps with selectors; nothing is submitted. Pass the returned data object to browser_execute_plan after the user approves it.',
  searchHint: 'browser plan form submit approval write',
  parameters: browserPlanParameters,
  isReadOnly: () => true,
  isConcurrencySafe: () => false,
  execute: async (args, context) => {
    const maxSteps = args.maxSteps ?? 30
    const timeoutSeconds = args.timeoutSeconds ?? 300
    const attachmentNote = args.attachments?.length
      ? `\n\nUser-provided local files (use their exact paths in upload steps; never choose other files):\n${args.attachments.join('\n')}`
      : ''
    const started = (await runBrowserCommand(
      'start',
      {
        goal: `${args.goal}${attachmentNote}`,
        mode: 'write',
        policy: {
          allowedDomains: args.allowedDomains,
          maxSteps,
          timeoutSeconds,
          readOnly: true,
        },
        maxSteps,
        timeoutSeconds,
      },
      context
    )) as { runId: string }

    context.onProgress?.(`browser_plan started: ${started.runId}`)
    const result = await waitForBrowserResult(
      runBrowserCommand('wait', { runId: started.runId, timeoutMs: (timeoutSeconds + BROWSER_WAIT_SLACK_SECONDS) * 1000 }, context),
      context
    )
    return JSON.stringify(result, null, 2)
  },
}

const executePlanParameters = z.object({
  planJson: z
    .string()
    .min(1)
    .describe('The data object returned by browser_plan, serialized as JSON. It must include steps and submit.'),
})

type ExecutePlanArgs = z.infer<typeof executePlanParameters>

export const browserExecutePlanTool: AgentTool<ExecutePlanArgs> = {
  name: 'browser_execute_plan',
  description:
    'Execute a plan previously returned by browser_plan. Requires explicit user approval; the submit step is executed last. ' +
    'Never call this without showing the plan to the user.',
  searchHint: 'browser execute plan submit approval',
  parameters: executePlanParameters,
  requiresApproval: () => true,
  isReadOnly: () => false,
  isDestructive: () => true,
  isConcurrencySafe: () => false,
  validateInput: async ({ planJson }) => {
    try {
      const plan = JSON.parse(planJson)
      if (!plan || typeof plan !== 'object') return { result: false, message: 'plan must be a JSON object' }
      return { result: true }
    } catch {
      return { result: false, message: 'planJson is not valid JSON' }
    }
  },
  execute: async ({ planJson }, context) => {
    const plan = JSON.parse(planJson)
    const result = await runBrowserCommand('executePlan', { plan, approved: true }, context)
    return JSON.stringify(result, null, 2)
  },
}
