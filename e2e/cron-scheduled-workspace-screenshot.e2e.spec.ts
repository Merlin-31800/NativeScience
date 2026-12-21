import { test, expect } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchNexus } from './helpers'

test('scheduled task workspace matches task chat layout', async () => {
  const launched = await launchNexus({
    titleForLog: 'scheduled-workspace-layout',
    routes: [],
    prepare: (workspaceDir) => {
      const nexusDir = join(workspaceDir, '.nexus')
      mkdirSync(nexusDir, { recursive: true })
      writeFileSync(join(nexusDir, 'crons.json'), JSON.stringify({ crons: [{
        id: 'cron-layout-123',
        title: '123',
        prompt: '日程安排：每天 9:00',
        schedule: '0 9 * * *',
        createdAt: new Date().toISOString(),
        paused: false,
      }] }), 'utf-8')
    },
  })
  try {
    const { win } = launched
    await win.getByRole('button', { name: '自动化', exact: false }).first().click()
    await win.getByTestId('task-item-cron-layout-123').click()
    await expect(win.getByText('输出内容', { exact: true })).toHaveCount(0)
    await expect(win.getByText('来源', { exact: true })).toHaveCount(0)
    await win.screenshot({ path: join(process.cwd(), 'test-results', 'cron-scheduled-workspace.png') })
  } finally {
    await launched.cleanup()
  }
})
