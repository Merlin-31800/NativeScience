/**
 * 真实 Electron + Agent Host 崩溃恢复验收。
 *
 * 真实链路：UI 进程通过 preload 调用 cron.runNow → Host 原子写入 running
 * ledger → 测试专用 crash seam 杀掉真实 utility host → AgentHostClient 自动
 * 重启 Host → 新 epoch 启动恢复旧 owner 的 running run 为 failed。
 * LLM 请求故意挂起，确保 run 在 host 崩溃时仍处于 running。
 */
import { expect, test } from '@playwright/test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchNexus } from './helpers'

test.setTimeout(120_000)

test('cron host restart: real in-flight run is recovered to failed', async () => {
  const launched = await launchNexus({
    routes: [{ name: 'hang-cron', match: req => req.text.includes('E2E-HOST-CRASH'), respond: { hang: true } }],
    titleForLog: 'cron-host-restart',
    env: { NEXUS_TEST_CRASH_HOST_ON_CRON_RUNNING: '1' },
  })
  const { app, win, workspaceDir, cleanup } = launched
  const nexusDir = join(workspaceDir, '.nexus')
  const cronsFile = join(nexusDir, 'crons.json')
  const runsFile = join(nexusDir, 'runs.jsonl')
  mkdirSync(nexusDir, { recursive: true })
  writeFileSync(cronsFile, JSON.stringify({ crons: [{
    id: 'real-host-crash-task',
    title: 'real-host-crash-task',
    prompt: 'E2E-HOST-CRASH：保持请求挂起，等待真实 Host 崩溃恢复。',
    schedule: '0 3 31 2 *',
    createdAt: new Date().toISOString(),
    paused: false,
    mailNotify: false,
    timeoutMs: 60_000,
  }] }, null, 2), 'utf-8')

  const result = await win.evaluate(async () => {
    const api = (window as unknown as { electronAPI: { runCronTaskNow: (id: string) => Promise<unknown> } }).electronAPI
    return api.runCronTaskNow('real-host-crash-task')
  })
  expect(result).toMatchObject({ ok: true })

  const deadline = Date.now() + 45_000
  let recovered: Record<string, unknown> | undefined
  while (Date.now() < deadline) {
    if (existsSync(runsFile)) {
      const runs = readFileSync(runsFile, 'utf-8').split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
      recovered = runs.find(run => run.runId && run.cronId === 'real-host-crash-task')
      if (recovered?.status === 'failed') break
    }
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  expect(recovered?.status).toBe('failed')
  expect(recovered?.error).toContain('host exited')
  expect(recovered?.ownerEpoch).toBeTruthy()
  expect(recovered?.finishedAt).toBeTruthy()

  await app.close()
  await cleanup()
})
