import { describe, expect, it } from 'bun:test'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { fsSupportProbe } from '../src/main/automation/lock-primitive/pidLockDir'
import {
  acquireCronRegistryLock,
  releaseCronRegistryLock,
  automationTxnFile,
  reconcileAutomationTransactions,
} from '../src/main/agent/tools/cronTools'
import { createSkippedRun, recoverInterruptedRuns, startRun, loadRuns } from '../src/main/agent/tools/cronRuns'

function workspace(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-automation-p1-'))
}

describe('automation P1 recovery gates', () => {
  it('filesystem probe passes before registry lock acquisition', () => {
    const ws = workspace()
    try {
      expect(fsSupportProbe(ws).ok).toBe(true)
      const token = acquireCronRegistryLock(ws)
      expect(token.ok).toBe(true)
      if (token.ok) releaseCronRegistryLock(token.token)
    } finally {
      fs.rmSync(ws, { recursive: true, force: true })
    }
  })

  it('transaction recovery reads intent only after lock acquisition', () => {
    const ws = workspace()
    try {
      fs.mkdirSync(path.join(ws, '.nexus'), { recursive: true })
      const run = createSkippedRun('txn', 'cron-txn', new Date(Date.now() - 60_000).toISOString(), 'missed')
      fs.writeFileSync(automationTxnFile(ws), JSON.stringify({ version: 1, type: 'missed-one-shot', cronId: 'txn', scheduledAt: run.scheduledAt, reason: 'missed', run }), 'utf-8')
      const held = acquireCronRegistryLock(ws)
      expect(held.ok).toBe(true)
      expect(reconcileAutomationTransactions(ws)).toEqual([])
      expect(fs.existsSync(automationTxnFile(ws))).toBe(true)
      if (held.ok) releaseCronRegistryLock(held.token)
      expect(reconcileAutomationTransactions(ws)).toHaveLength(1)
      expect(fs.existsSync(automationTxnFile(ws))).toBe(false)
    } finally {
      fs.rmSync(ws, { recursive: true, force: true })
    }
  })

  it('current host epoch is never recovered as an interrupted run', () => {
    const ws = workspace()
    try {
      const run = startRun(ws, 'current', 'cron', 'cron-current', { ownerPid: 999999999, ownerEpoch: 'current-epoch' })
      expect(recoverInterruptedRuns(ws, Date.now(), 'current-epoch')).toEqual([])
      expect(loadRuns(ws)[0].runId).toBe(run.runId)
      expect(loadRuns(ws)[0].status).toBe('running')
    } finally {
      fs.rmSync(ws, { recursive: true, force: true })
    }
  })

  it('old host epoch with dead owner is recovered', () => {
    const ws = workspace()
    try {
      startRun(ws, 'old', 'cron', 'cron-old', { ownerPid: 999999999, ownerEpoch: 'old-epoch' })
      const recovered = recoverInterruptedRuns(ws, Date.now(), 'current-epoch')
      expect(recovered).toHaveLength(1)
      expect(loadRuns(ws)[0].status).toBe('failed')
    } finally {
      fs.rmSync(ws, { recursive: true, force: true })
    }
  })
})
