import { expect, test } from '@playwright/test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchNexus } from './helpers'

test.setTimeout(120_000)

const taskId = 'e2e-runtime-composer'
const marker = 'CRON-RUNTIME-COMPOSER-INPUT'
const sessionId = `cron-${taskId}`
const neverSchedule = '0 3 31 2 *'

const sanitizeProjectPath = (workspaceDir: string): string => workspaceDir.replace(/[^a-zA-Z0-9]/g, '-')

test('scheduled task runtime composer sends on Enter, opens its session, and persists the message', async () => {
  const launched = await launchNexus({
    titleForLog: 'cron-runtime-composer',
    env: { NEXUS_HOST_SMOKE: '1' },
    routes: [
      {
        name: 'runtime-composer',
        match: (req) => req.text.includes(marker),
        respond: { content: 'RUNTIME-COMPOSER-ACK' },
      },
    ],
    prepare: (workspaceDir) => {
      const nexusDir = join(workspaceDir, '.nexus')
      mkdirSync(nexusDir, { recursive: true })
      writeFileSync(join(nexusDir, 'crons.json'), JSON.stringify({ crons: [{
        id: taskId,
        title: 'E2E 任务输入框',
        prompt: '仅用于打开任务会话，不自动执行',
        schedule: neverSchedule,
        createdAt: new Date().toISOString(),
        paused: false,
        mailNotify: false,
      }] }, null, 2), 'utf-8')
    },
  })

  const { win, userDataDir, workspaceDir, cleanup } = launched
  const sessionFile = join(
    userDataDir,
    'sessions',
    'projects',
    sanitizeProjectPath(workspaceDir),
    `${sessionId}.jsonl`
  )

  try {
    await win.getByRole('button', { name: '自动化', exact: false }).first().click()
    await win.getByTestId(`task-item-${taskId}`).click()

    const input = win.getByLabel('任务对话输入')
    await expect(input).toBeVisible()
    await input.fill(marker)
    await input.press('Enter')

    // onOpenSession switches back to the workspace and opens cron-<taskId>.
    await expect(win.getByTestId(`chat-pane-${sessionId}`)).toBeVisible({ timeout: 30_000 })

    // The real Host turn is asynchronous. Wait for the durable session snapshot,
    // then verify the rendered conversation contains the submitted user message.
    await expect.poll(async () => {
      const session = await win.evaluate(async (id) => {
        return await (window as any).electronAPI.getSession(id)
      }, sessionId)
      return session?.messages?.some((message: { role?: string; content?: string }) =>
        message.role === 'user' && message.content?.includes(marker)
      ) ?? false
    }, { timeout: 60_000 }).toBe(true)
    await expect(win.getByText(marker, { exact: true })).toBeVisible({ timeout: 30_000 })

    // The same user turn must be present in the Host-owned JSONL transcript.
    await expect.poll(() => existsSync(sessionFile), { timeout: 30_000 }).toBe(true)
    const transcript = readFileSync(sessionFile, 'utf-8')
    expect(transcript).toContain(marker)
  } finally {
    await cleanup()
  }
})
