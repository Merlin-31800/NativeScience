import { describe, expect, it, mock } from 'bun:test'

const calls: Array<{ command: string; payload: any }> = []

mock.module('../../src/main/agent/runtime/desktopCapabilities', () => ({
  runBrowserCommand: async (command: string, payload: any) => {
    calls.push({ command, payload })
    if (command === 'start') return { runId: 'run-1' }
    if (command === 'wait') {
      if (payload.timeoutMs === 91000) return new Promise(() => undefined)
      if (payload.timeoutMs === 92000) return { status: 'blocked', summary: 'captcha wall' }
      return { status: 'partial', data: { steps: [], submit: null } }
    }
    if (command === 'cancel') return { ok: true, status: 'cancelled' }
    if (command === 'executePlan') return { executed: 0, submitExecuted: false, warnings: [] }
    return {}
  },
}))

const { browserTaskTool, browserPlanTool, browserExecutePlanTool } = await import(
  '../../src/main/agent/tools/browserTools'
)

const context = { workspaceRoot: '.', onProgress: () => undefined } as any

describe('browser tools', () => {
  it('starts and waits for a read task', async () => {
    calls.length = 0
    const output = await browserTaskTool.execute({ goal: 'tell me the price', mode: 'read' }, context)
    expect(JSON.parse(output as string).status).toBe('partial')
    expect(calls.map((call) => call.command)).toEqual(['start', 'wait'])
    expect(calls[0].payload).toMatchObject({ goal: 'tell me the price', mode: 'read', maxSteps: 30 })
  })

  it('releases the browser slot when the chat turn is aborted', async () => {
    calls.length = 0
    const controller = new AbortController()
    const pending = browserTaskTool.execute(
      { goal: 'slow task', timeoutSeconds: 1 },
      { ...context, signal: controller.signal }
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    controller.abort()
    await expect(pending).rejects.toThrow('browser task cancelled')
    expect(calls.some((call) => call.command === 'cancel')).toBe(true)
  })

  it('rejects write mode on browser_task', async () => {
    const validation = await browserTaskTool.validateInput!({ goal: 'x', mode: 'write' }, context)
    expect(validation.result).toBe(false)
    expect(validation.message).toContain('write mode')
  })

  it('browser_plan starts a write-mode planning task', async () => {
    calls.length = 0
    const output = await browserPlanTool.execute({ goal: 'fill the form' }, context)
    expect(JSON.parse(output as string).status).toBe('partial')
    expect(calls[0].payload).toMatchObject({ mode: 'write', policy: { readOnly: true } })
  })

  it('passes explicitly attached local files to the planner', async () => {
    calls.length = 0
    await browserPlanTool.execute(
      { goal: 'submit the form', attachments: ['C:\\tmp\\resume.pdf'] },
      context
    )
    expect(calls[0].payload.goal).toContain('C:\\tmp\\resume.pdf')
    expect(calls[0].payload.goal).toContain('upload steps')
  })

  it('returns a blocked browser task result untouched', async () => {
    calls.length = 0
    const output = await browserTaskTool.execute({ goal: 'captcha task', timeoutSeconds: 2 }, context)
    const result = JSON.parse(output as string)
    expect(result.status).toBe('blocked')
    expect(result.summary).toContain('captcha')
  })

  it('browser_execute_plan validates JSON and sends the plan', async () => {
    calls.length = 0
    expect((await browserExecutePlanTool.validateInput!({ planJson: '{bad' }, context)).result).toBe(false)

    const plan = { steps: [{ action: 'click', target: { selector: '#x' } }], submit: null }
    const output = await browserExecutePlanTool.execute({ planJson: JSON.stringify(plan) }, context)
    expect(JSON.parse(output as string)).toMatchObject({ executed: 0 })
    expect(calls[0]).toEqual({ command: 'executePlan', payload: { plan, approved: true } })
  })
})
