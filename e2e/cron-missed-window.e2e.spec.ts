import { expect, test } from '@playwright/test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchNexus } from './helpers'

test.setTimeout(60_000)

test('cron missed one-shot: startup immediately records skipped and updates UI', async () => {
  const target = new Date(Date.now() - 120_000)
  const schedule = `${target.getMinutes()} ${target.getHours()} ${target.getDate()} ${target.getMonth() + 1} *`
  const taskId = 'e2e-missed-one-shot'

  const launched = await launchNexus({
    routes: [],
    titleForLog: 'cron-missed-window',
    prepare: (workspaceDir) => {
      const nexusDir = join(workspaceDir, '.nexus')
      mkdirSync(nexusDir, { recursive: true })
      writeFileSync(join(nexusDir, 'crons.json'), JSON.stringify({ crons: [{
        id: taskId,
        title: 'E2E missed one-shot',
        prompt: 'This prompt must never reach the model',
        schedule,
        createdAt: new Date(Date.now() - 300_000).toISOString(),
        paused: false,
        maxRuns: 1,
        mailNotify: false,
      }] }, null, 2), 'utf-8')
    },
  })
  const { win, workspaceDir, cleanup } = launched
  const runsFile = join(workspaceDir, '.nexus', 'runs.jsonl')
  const deadline = Date.now() + 30_000
  let skipped: Record<string, unknown> | undefined
  while (Date.now() < deadline) {
    if (existsSync(runsFile)) {
      const runs = readFileSync(runsFile, 'utf-8').split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
      skipped = runs.find(run => run.cronId === taskId)
      if (skipped?.status === 'skipped') break
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }

  expect(skipped?.status).toBe('skipped')
  expect(skipped?.scheduledAt).toBeTruthy()
  expect(skipped?.error).toContain('错过执行窗口')

  await win.getByRole('button', { name: '自动化', exact: false }).first().click()
  await win.getByText('新建任务', { exact: true }).waitFor({ state: 'visible', timeout: 15_000 })
  await expect(win.getByTestId(`task-item-${taskId}`)).toContainText('一次性任务错过执行窗口')
  await win.getByTestId(`task-item-${taskId}`).click()
  await expect(win.getByText('一次性任务错过执行窗口，已跳过', { exact: true }).last()).toBeVisible()

  await cleanup()
})
