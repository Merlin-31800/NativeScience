import { existsSync } from 'node:fs'
import type { CdpMirror } from './cdpMirror'

export interface PlanTarget {
  selector?: string
  role?: string
  name?: string
  backendNodeId?: number
}

export interface PlanAction {
  action: string
  target?: PlanTarget
  value?: string | null
  description?: string
}

export interface ActionPlan {
  steps?: PlanAction[]
  submit?: PlanAction | null
  expected_effect?: string
  warnings?: string[]
}

export interface PlanExecutionResult {
  executed: number
  submitExecuted: boolean
  warnings: string[]
}

function selectorOf(step: PlanAction): string {
  const selector = step.target?.selector
  if (typeof selector === 'string' && selector.trim()) return selector
  throw new Error(`plan step "${step.action}" has no selector target; the plan must use a stable CSS selector`)
}

async function clickTarget(mirror: CdpMirror, selector: string): Promise<void> {
  const point = await mirror.resolveSelector(selector)
  if (!point) throw new Error(`target not found: ${selector}`)
  await mirror.dispatchInput({ type: 'click', x: point.x, y: point.y })
}

async function runStep(mirror: CdpMirror, step: PlanAction): Promise<void> {
  switch (step.action) {
    case 'click':
    case 'submit': {
      await clickTarget(mirror, selectorOf(step))
      return
    }
    case 'type': {
      const selector = selectorOf(step)
      await mirror.assertSafeToType(selector)
      await clickTarget(mirror, selector)
      if (step.value) await mirror.dispatchInput({ type: 'text', text: String(step.value) })
      return
    }
    case 'select': {
      await mirror.selectOption(selectorOf(step), String(step.value ?? ''))
      return
    }
    case 'scroll': {
      await mirror.dispatchInput({ type: 'wheel', x: 640, y: 400, deltaY: 600 })
      return
    }
    case 'upload': {
      const path = String(step.value ?? '').trim()
      if (!path) throw new Error('upload step has no file path')
      if (!existsSync(path)) throw new Error(`upload file not found: ${path}`)
      await mirror.setFileInputFiles(selectorOf(step), [path])
      return
    }
    default:
      throw new Error(`unsupported plan action: ${step.action}`)
  }
}

/** Execute a plan only after explicit approval; submit is always the final step. */
export async function executeActionPlan(
  mirror: CdpMirror,
  plan: ActionPlan,
  options: { approved: boolean; deadline?: number }
): Promise<PlanExecutionResult> {
  if (!options.approved) throw new Error('action plan requires approval')

  const steps = Array.isArray(plan.steps) ? plan.steps : []
  if (steps.length + (plan.submit ? 1 : 0) > 100) throw new Error('action plan has too many steps')
  if (steps.some((step) => step.action === 'submit')) {
    throw new Error('submit must be the explicit plan.submit step, not an ordinary step')
  }

  const checkDeadline = () => {
    if (options.deadline && Date.now() > options.deadline) {
      throw new Error('action plan execution deadline exceeded')
    }
  }

  for (const step of steps) {
    checkDeadline()
    await runStep(mirror, step)
  }
  checkDeadline()
  if (plan.submit) await runStep(mirror, plan.submit)

  return {
    executed: steps.length,
    submitExecuted: Boolean(plan.submit),
    warnings: plan.warnings ?? [],
  }
}
