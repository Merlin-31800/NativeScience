// @vitest-environment happy-dom
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { SubagentPane } from '../../src/renderer/src/workspace/pane-content/SubagentPane'
import { SubagentsView } from '../../src/renderer/src/components/SubagentsView'
import { useSubagentsStore } from '../../src/renderer/src/stores/subagentsStore'
import type { SubagentUiDetail } from '../../src/shared/types'

const target = { kind: 'subagent' as const, sessionId: 's', agentId: 'a' }
const detail: SubagentUiDetail = {
  agent_id: 'a', session_id: 's', agent_type: 'general', source: 'host', run_id: 'r', host_epoch: 'h',
  subscribed: true, read_only: false, status: 'completed', created_at: 1, messages: [{ role: 'assistant', content: 'result' }],
}
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  useSubagentsStore.setState({ agents: [], liveCount: 0 })
})

describe('subagent panels', () => {
  it('opens the corresponding workspace on row click, and merges concurrent reload attempts', async () => {
    const listSubagents = vi.fn(async () => [{ ...detail, task_name: 'task-row' }])
    Object.assign(window, { electronAPI: { listSubagents } })
    const back = vi.fn()
    render(<SubagentsView onBackToChat={back} />)
    await act(async () => { await useSubagentsStore.getState().load() })
    expect(listSubagents).toHaveBeenCalledTimes(1)
    fireEvent.click(await screen.findByText('task-row'))
    expect(back).toHaveBeenCalledTimes(1)
  })

  it('avoids overlapping polls and stale replies after retargeting, suspends background tabs', async () => {
    vi.useFakeTimers()
    let release!: (detail: SubagentUiDetail) => void
    const first = new Promise<SubagentUiDetail>(resolve => { release = resolve })
    const subagentDetail = vi.fn(async (_: string, id: string) => id === 'a' ? first : { ...detail, agent_id: id, messages: [{ role: 'assistant', content: 'result for ' + id }] })
    Object.assign(window, { electronAPI: { subagentDetail } })
    const view = render(<SubagentPane target={target} active />)
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    expect(subagentDetail).toHaveBeenCalledTimes(1)
    view.rerender(<SubagentPane target={{ ...target, agentId: 'second' }} active />)
    await act(async () => { release(detail); await vi.advanceTimersByTimeAsync(10) })
    expect(screen.queryByText('result')).toBeNull()
    expect(screen.getByText('result for second')).toBeTruthy()
    view.rerender(<SubagentPane target={{ ...target, agentId: 'second' }} active={false} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(30000) })
    expect(subagentDetail).toHaveBeenCalledTimes(2)
  })

  it('sends a follow-up only to a live host child, refreshes and disables all actions for transcripts', async () => {
    let snapshot = detail
    const subagentControl = vi.fn(async () => { snapshot = { ...detail, source: 'transcript', read_only: true } })
    const subagentDetail = vi.fn(async () => snapshot)
    Object.assign(window, { electronAPI: { subagentControl, subagentDetail } })
    render(<SubagentPane target={target} active />)
    const input = await screen.findByRole('textbox')
    fireEvent.change(input, { target: { value: 'next step' } })
    fireEvent.submit(input.closest('form')!)
    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull())
    expect(subagentControl).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's', agentId: 'a', hostEpoch: 'h', runId: 'r', action: 'send', message: 'next step' }))
    expect(subagentDetail).toHaveBeenCalledTimes(2)
  })

  it('shows nested structured tool results in read-only mode and retains history during a failed refresh', async () => {
    const subagentDetail = vi.fn().mockResolvedValueOnce({
      ...detail, source: 'transcript', read_only: true,
      messages: [
        { role: 'assistant', tool_calls: [{ id: 'call-1', function: { name: 'LiteratureSearch', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'call-1', content: 'paper result' },
      ],
    }).mockRejectedValue(new Error('temporary'))
    Object.assign(window, { electronAPI: { subagentDetail, subagentControl: vi.fn() } })
    render(<SubagentPane target={target} active />)
    expect((await screen.findByText('LiteratureSearch')).closest('details')).toBeTruthy()
    expect(screen.getAllByText('paper result')).toHaveLength(1)
    expect(screen.queryByRole('textbox')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /reload|刷新/i }))
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(screen.getAllByText('paper result')).toHaveLength(1)
  })

  it('binds approvals, subscription and interrupt to the current run and never stops an agent on tab close', async () => {
    const subagentControl = vi.fn(async () => undefined)
    const subagentDetail = vi.fn(async () => ({
      ...detail, status: 'running',
      pending_approvals: [{ id: 'approval-a', toolName: 'ReviewStudy', arguments: {}, expires_at: Date.now() + 30000 }],
    }))
    Object.assign(window, { electronAPI: { subagentControl, subagentDetail } })
    const view = render(<SubagentPane target={target} active />)
    const scope = { sessionId: 's', agentId: 'a', hostEpoch: 'h', runId: 'r' }
    fireEvent.click(await screen.findByRole('button', { name: /拒绝|Deny/ }))
    await waitFor(() => expect(subagentDetail).toHaveBeenCalledTimes(2))
    expect(subagentControl).toHaveBeenLastCalledWith({ ...scope, action: 'approve', requestId: 'approval-a', approved: false })
    fireEvent.click(screen.getByRole('checkbox'))
    await waitFor(() => expect(subagentDetail).toHaveBeenCalledTimes(3))
    expect(subagentControl).toHaveBeenLastCalledWith({ ...scope, action: 'subscribe', subscribed: false })
    fireEvent.click(screen.getByRole('button', { name: /中断任务|Stop task/ }))
    await waitFor(() => expect(subagentDetail).toHaveBeenCalledTimes(4))
    expect(subagentControl).toHaveBeenLastCalledWith({ ...scope, action: 'interrupt' })
    view.unmount()
    expect(subagentControl).toHaveBeenCalledTimes(3)
  })
})
