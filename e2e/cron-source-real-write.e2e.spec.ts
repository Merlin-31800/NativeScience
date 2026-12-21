import { expect, test } from '@playwright/test'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchNexus } from './helpers'
import type { RecordedRequest } from './mock-llm-server'

test.setTimeout(120_000)

const marker = 'CRON-SOURCE-REAL-WRITE'
const taskId = 'e2e-source-real-write-once'
const proofContent = 'CRON_SOURCE_REAL_WRITE_OK\n由真实定时任务 Agent 写入。\n'

const lastUserText = (req: RecordedRequest): string =>
  [...req.messages].reverse().find((m) => m.role === 'user')?.text ?? ''

test('cron source E2E: one-shot task runs Agent Write and persists the proof file', async () => {
  const launched = await launchNexus({
    titleForLog: 'cron-source-real-write',
    routes: [
      {
        name: 'cron-source-write',
        match: (req) => lastUserText(req).includes(marker),
        respond: (req) => req.hasToolResult
          ? { content: `${marker}-DONE` }
          : {
              toolCalls: [{
                name: 'Write',
                arguments: {
                  file_path: 'outputs/cron-source-real-write-proof.txt',
                  content: proofContent,
                },
              }],
            },
      },
    ],
    prepare: (workspaceDir) => {
      const nexusDir = join(workspaceDir, '.nexus')
      mkdirSync(nexusDir, { recursive: true })
      writeFileSync(join(nexusDir, 'crons.json'), JSON.stringify({ crons: [{
        id: taskId,
        title: '源码 E2E 一次性真实写文件',
        prompt: `${marker}：请使用 Write 工具把验证内容写入 outputs/cron-source-real-write-proof.txt。`,
        schedule: '* * * * *',
        // Keep the one-shot eligible for the live minute. A stale createdAt
        // would intentionally trigger the startup missed-window policy before
        // the scheduler gets a chance to execute this real-write scenario.
        createdAt: new Date().toISOString(),
        paused: false,
        maxRuns: 1,
        outputDir: 'outputs',
        writeAccess: 'allow',
        mailNotify: false,
      }] }, null, 2), 'utf-8')
    },
  })

  const { win, workspaceDir, mock, cleanup } = launched
  const proofPath = join(workspaceDir, 'outputs', 'cron-source-real-write-proof.txt')
  const runsPath = join(workspaceDir, '.nexus', 'runs.jsonl')
  const cronsPath = join(workspaceDir, '.nexus', 'crons.json')
  const artifactDir = join(process.cwd(), 'test-results')
  const deadline = Date.now() + 45_000

  try {
    while (Date.now() < deadline && !existsSync(proofPath)) {
      await new Promise((resolve) => setTimeout(resolve, 200))
    }

    expect(existsSync(proofPath), 'Agent Write should create the proof file').toBe(true)
    expect(readFileSync(proofPath, 'utf-8')).toBe(proofContent)

    const runs = existsSync(runsPath)
      ? readFileSync(runsPath, 'utf-8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
      : []
    const run = runs.find((item) => item.cronId === taskId)
    expect(run?.status).toBe('succeeded')
    expect(run?.trigger).toBe('cron')
    expect(run?.sessionId).toBe(`cron-${taskId}`)

    const entry = JSON.parse(readFileSync(cronsPath, 'utf-8')).crons.find((item: Record<string, unknown>) => item.id === taskId)
    expect(entry.paused).toBe(true)
    expect(entry.runCount).toBe(1)
    expect(entry.disabledReason).toContain('一次性任务已执行')

    const writeRequest = mock.requests.find((request) => request.hasToolResult && request.lastToolText.includes('Successfully wrote'))
    expect(writeRequest, 'the tool result must return to the Agent model').toBeTruthy()

    await win.getByRole('button', { name: '自动化', exact: false }).first().click()
    await win.getByText('新建任务', { exact: true }).waitFor({ state: 'visible', timeout: 15_000 })
    await expect(win.getByTestId(`task-item-${taskId}`)).toContainText('一次性任务已执行，自动停用')
  } finally {
    mkdirSync(artifactDir, { recursive: true })
    if (existsSync(proofPath)) copyFileSync(proofPath, join(artifactDir, 'cron-source-real-write-proof.txt'))
    if (existsSync(runsPath)) copyFileSync(runsPath, join(artifactDir, 'cron-source-real-write-runs.jsonl'))
    if (existsSync(cronsPath)) copyFileSync(cronsPath, join(artifactDir, 'cron-source-real-write-crons.json'))
    await cleanup()
  }
})
