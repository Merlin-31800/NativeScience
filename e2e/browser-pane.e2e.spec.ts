import { test, expect } from '@playwright/test'
import { join } from 'node:path'
import { launchNexus } from './helpers'

test('AI browser pane opens when a browser task starts', async () => {  const launched = await launchNexus({
    titleForLog: 'browser-pane',
    env: { NEXUS_BROWSER_MODEL: 'e2e-mock-model' },
    routes: [{ name: 'browser-pane-noop', match: () => true, respond: { content: 'ok' } }],
  })

  try {
    const { win } = launched
    await expect(win.getByRole('button', { name: 'AI 浏览器' }).first()).toBeVisible({ timeout: 10_000 })
    // The sidecar starts asynchronously after the window; wait for it to settle.
    await win.waitForTimeout(1500)

    const before = await win.evaluate(() => ((window as any).electronAPI)?.browser?.state())
    expect(before).toBeTruthy()
    expect((before as any).error ?? '').toBe('')

    const started = await win.evaluate(() =>
      ((window as any).electronAPI)?.browser?.start({
        goal: '打开 about:blank，并告诉我页面标题。',
        mode: 'read',
        policy: { maxSteps: 2, timeoutSeconds: 20 },
      })
    )
    expect((started as any)?.runId).toBeTruthy()

    await expect(win.getByTestId('browser-agent-pane')).toBeVisible({ timeout: 20_000 })
    await win.waitForTimeout(600)

    const chatPane = win.locator('[data-testid^="chat-pane-"]').first()
    await expect(chatPane).toBeVisible({ timeout: 10_000 })
    const chatBox = await chatPane.boundingBox()
    const browserBox = await win.getByTestId('browser-agent-pane').boundingBox()
    expect(chatBox?.width ?? 0).toBeGreaterThan(200)
    expect(browserBox?.x ?? 0).toBeGreaterThan((chatBox?.x ?? 0) + 100)
    const layout = await win.evaluate(() => localStorage.getItem('nexus_workspace_layout'))
    expect(layout).toContain('browser_agent')
    expect(layout).toContain('"kind":"chat"')
    await win.screenshot({ path: join(process.cwd(), 'test-results', 'browser-pane.png') })

    const after = await win.evaluate(() => ((window as any).electronAPI)?.browser?.state())
    expect(['starting', 'running', 'failed', 'partial', 'completed']).toContain((after as any).status)

    await win.evaluate(() => ((window as any).electronAPI)?.browser?.cancel())
  } finally {
    await launched.cleanup()
  }
})

test('AI browser manual UI has an address bar, home and new-page button', async () => {
  const launched = await launchNexus({
    titleForLog: 'browser-manual-ui',
    routes: [{ name: 'browser-manual-noop', match: () => true, respond: { content: 'ok' } }],
  })

  try {
    const { win } = launched
    await win.evaluate(() => localStorage.setItem('nexus_browser_homepage', 'about:blank'))
    await win.getByRole('button', { name: 'AI 浏览器' }).first().click()

    const pane = win.getByTestId('browser-agent-pane')
    await expect(pane).toBeVisible({ timeout: 20_000 })
    const address = pane.locator('input[placeholder*="输入网址"]')
    await expect(address).toBeVisible()
    await expect(address).toHaveValue('about:blank', { timeout: 20_000 })
    await expect(win.getByTestId('new-browser-tab').first()).toBeVisible()
  } finally {
    await launched.cleanup()
  }
})

test('browser control settings expose the custom homepage', async () => {
  const launched = await launchNexus({
    titleForLog: 'browser-settings',
    routes: [{ name: 'browser-settings-noop', match: () => true, respond: { content: 'ok' } }],
  })

  try {
    const { win } = launched
    await win.getByRole('button', { name: '自定义' }).first().click()
    await win.getByRole('button', { name: '浏览器控制' }).first().click()

    const input = win.getByTestId('browser-homepage-input')
    await expect(input).toBeVisible({ timeout: 10_000 })
    await input.fill('https://example.com')
    await win.getByTestId('browser-homepage-save').click()
    await expect(win.getByText('已保存')).toBeVisible()
  } finally {
    await launched.cleanup()
  }
})
