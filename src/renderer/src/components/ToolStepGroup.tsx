import { useState } from 'react'
import { ActionStepRow } from './ActionStepRow'
import { formatToolStepsSummary } from '../utils/toolStepPresentation'

export interface ToolStepGroupItem {
  id: string
  name: string
  arguments: Record<string, unknown>
  status: 'running' | 'completed' | 'error'
  result?: { content: string; isError?: boolean }
  workedMs?: number
}

export interface ToolStepGroupProps {
  steps: ToolStepGroupItem[]
  className?: string
}

function toActionStepRow(step: ToolStepGroupItem, key: string) {
  return (
    <ActionStepRow
      key={key}
      className="ns-step"
      toolCall={{
        id: step.id,
        name: step.name,
        arguments: step.arguments,
      }}
      result={
        step.result
          ? {
              toolCallId: step.id,
              name: step.name,
              content: [{ type: 'text', text: step.result.content }],
              isError: Boolean(step.result.isError),
            }
          : undefined
      }
      status={step.status}
      workedMs={step.workedMs}
    />
  )
}

/**
 * Orca-style per-turn tool presentation:
 * - live running: one single-line "正在运行 N 条命令 <preview>" row;
 * - single completed tool: direct ActionStepRow with "完成 · 时长";
 * - multiple completed tools: collapsed aggregate summary (click to expand details).
 */
export function ToolStepGroup({ steps, className = '' }: ToolStepGroupProps) {
  const [expanded, setExpanded] = useState(false)
  if (steps.length === 0) return null

  const runningSteps = steps.filter(step => step.status === 'running')
  if (runningSteps.length > 0) {
    const active = runningSteps[runningSteps.length - 1]
    return (
      <div data-testid="tool-step-running-group" className={className}>
        <ActionStepRow
          className="ns-step"
          toolCall={{
            id: active.id,
            name: active.name,
            arguments: active.arguments,
          }}
          result={
            active.result
              ? {
                  toolCallId: active.id,
                  name: active.name,
                  content: [{ type: 'text', text: active.result.content }],
                  isError: Boolean(active.result.isError),
                }
              : undefined
          }
          status="running"
          runningCount={runningSteps.length}
        />
      </div>
    )
  }

  if (steps.length === 1) {
    return <div data-testid="tool-step-single" className={className}>{toActionStepRow(steps[0], steps[0].id)}</div>
  }

  const summary = formatToolStepsSummary(steps)
  return (
    <div data-testid="tool-step-summary" className={`my-1 min-w-0 ${className}`}>
      <button
        type="button"
        data-testid="tool-step-summary-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded(prev => !prev)}
        className="flex w-full min-w-0 items-center gap-1.5 rounded-md px-1.5 -ml-1.5 py-1 text-left text-[13px] leading-5 text-neutral-500 hover:bg-black/[0.04] hover:text-neutral-800 dark:text-neutral-400 dark:hover:bg-white/[0.05] dark:hover:text-neutral-200 transition-colors"
      >
        <span data-testid="tool-step-summary-text" className="min-w-0 flex-1 truncate">
          {summary}
        </span>
        <span aria-hidden className="shrink-0 text-[11px] leading-none">
          {expanded ? '⌃' : '⌄'}
        </span>
      </button>
      {expanded && (
        <div
          data-testid="tool-step-summary-details"
          className="mt-1 ml-3 pl-3 border-l border-neutral-300/60 dark:border-neutral-700/60 space-y-0.5"
        >
          {steps.map(step => toActionStepRow(step, step.id))}
        </div>
      )}
    </div>
  )
}