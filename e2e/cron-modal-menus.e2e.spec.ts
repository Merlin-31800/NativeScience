import { test, expect } from '@playwright/test'
import { join } from 'node:path'
import { launchNexus } from './helpers'

test('cron modal matches recurrence and time menus', async () => {
  const launched = await launchNexus({ routes: [], titleForLog: 'cron-modal-menus' })
  try {
    const { win } = launched
    await win.getByRole('button', { name: '自动化', exact: false }).first().click()
    await win.getByText('新建任务', { exact: true }).click()
    await win.getByRole('button', { name: '打开重复频率' }).click()
    await expect(win.getByText('运行频率', { exact: true })).toBeVisible()
    await expect(win.getByRole('button', { name: '工作日', exact: true })).toBeVisible()
    await expect(win.getByRole('button', { name: '每周', exact: true })).toBeVisible()
    await win.screenshot({ path: join(process.cwd(), 'test-results', 'cron-modal-frequency-menu.png') })
    await win.getByRole('button', { name: '每周', exact: true }).click()
    await expect(win.getByText('开启', { exact: true })).toBeVisible()
    await win.getByRole('button', { name: '打开时间选择' }).click()
    await expect(win.getByRole('button', { name: '0:00', exact: true })).toBeVisible()
    await expect(win.getByRole('button', { name: '0:15', exact: true })).toBeVisible()
    await win.screenshot({ path: join(process.cwd(), 'test-results', 'cron-modal-time-menu.png') })
    await win.getByRole('button', { name: '0:15', exact: true }).click()
    await expect(win.getByText('中国时间 00:15', { exact: true })).toBeVisible()
    await win.getByRole('button', { name: '打开重复频率' }).click()
    await win.locator('form').getByRole('button', { name: '自定义', exact: true }).click()
    await expect(win.getByText('每隔', { exact: true })).toBeVisible()
    await expect(win.getByText('开始时间', { exact: true })).toBeVisible()
  } finally {
    await launched.cleanup()
  }
})
