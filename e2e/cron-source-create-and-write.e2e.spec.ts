import { expect, test } from '@playwright/test'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchNexus } from './helpers'
import type { RecordedRequest } from './mock-llm-server'

test.setTimeout(180_000)

const createMarker = 'CRON-SOURCE-CREATE'
const writeMarker = 'CRON-SOURCE-WRITE'
const proofContent = 'CRON_SOURCE_CREATE_AND_WRITE_OK\n由 CronCreate 创建的真实一次性任务写入。\n'

const lastUserText = (req: RecordedRequest): string =>
  [...req.messages].reverse().find((m) => m.role === 'user')?.text ?? ''

test('cron source E2E: Agent creates a one-shot task, scheduler runs it, and Write persists a file', async () => {
  const launched = await launchNexus({
    titleForLog: 'cron-source-create-write',
    routes: [
      {
        name: 'cron-create',
        match: (req) => req.tools.includes('CronCreate') && lastUserText(req).includes(createMarker),
        respond: (req) => req.hasToolResult
          ? { content: `${createMarker}-DONE` }
          : {
              toolCalls: [{
                name: 'CronCreate',
                arguments: {
                  title: '源码 E2E 创建的一次性写文件任务',
                  prompt: `${writeMarker}：请使用 Write 工具把验证内容写入 outputs/cron-source-create-write-proof.txt。用户明确要求修改文件。`,
                  schedule: '* * * * *',
                  maxRuns: 1,
                  outputDir: 'outputs',
                  writeAccess: 'allow',
                  allowBasis: '用户明确要求修改文件',
                },
              }],
            },
      },
      {
        name: 'cron-write',
        match: (req) => req.tools.includes('Write') && lastUserText(req).includes(writeMarker),
        respond: (req) => req.hasToolResult
          ? { content: `${writeMarker}-DONE` }
          : {
              toolCalls: [{
                name: 'Write',
                arguments: {
                  file_path: 'outputs/cron-source-create-write-proof.txt',
                  content: proofContent,
                },
              }],
            },
      },
    ],
  })

  const { win, workspaceDir, mock, sendPrompt, cleanup } = launched
  const cronsPath = join(workspaceDir, '.nexus', 'crons.json')
  const runsPath = join(workspaceDir, '.nexus', 'runs.jsonl')
  const proofPath = join(workspaceDir, 'outputs', 'cron-source-create-write-proof.txt')
  const artifactDir = join(process.cwd(), 'test-results')
  let taskId = ''

  try {
    await sendPrompt(`${createMarker}：请创建一次性定时任务，${writeMarker}，用户明确要求修改文件。`)
    const approval = win.getByTestId('agent-permission-card')
    await approval.waitFor({ state: 'visible', timeout: 30_000 })
    await expect(approval).toContainText('CronCreate')
    await win.getByTestId('approval-option-allow').click()
    await win.getByTestId('cron-task-card').waitFor({ state: 'visible', timeout: 30_000 })

    const createdDeadline = Date.now() + 20_000
    while (Date.now() < createdDeadline && !existsSync(cronsPath)) await new Promise((resolve) => setTimeout(resolve, 200))
    const created = JSON.parse(readFileSync(cronsPath, 'utf-8')).crons.find((entry: Record<string, unknown>) => entry.title === '源码 E2E 创建的一次性写文件任务')
    expect(created).toBeTruthy()
    expect(created.maxRuns).toBe(1)
    expect(created.writeAccess).toBe('allow')
    taskId = String(created.id)

    const deadline = Date.now() + 120_000
    while (Date.now() < deadline && !existsSync(proofPath)) await new Promise((resolve) => setTimeout(resolve, 500))
    expect(existsSync(proofPath)).toBe(true)
    expect(readFileSync(proofPath, 'utf-8')).toBe(proofContent)

    const runs = readFileSync(runsPath, 'utf-8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
    const run = runs.find((entry) => entry.cronId === taskId)
    expect(run?.status).toBe('succeeded')
    expect(run?.trigger).toBe('cron')
    expect(run?.summary).toBe(`${writeMarker}-DONE`)

    const finalEntry = JSON.parse(readFileSync(cronsPath, 'utf-8')).crons.find((entry: Record<string, unknown>) => entry.id === taskId)
    expect(finalEntry.paused).toBe(true)
    expect(finalEntry.runCount).toBe(1)
    expect(finalEntry.disabledReason).toContain('一次性任务已执行')

    const writeRequest = mock.requests.find((request) => request.hasToolResult && request.lastToolText.includes('Successfully wrote'))
    expect(writeRequest).toBeTruthy()

    await win.getByRole('button', { name: '自动化', exact: false }).first().click()
    await win.getByText('新建任务', { exact: true }).waitFor({ state: 'visible', timeout: 15_000 })
    await expect(win.getByTestId(`task-item-${taskId}`)).toContainText('一次性任务已执行，自动停用')
  } finally {
    mkdirSync(artifactDir, { recursive: true })
    if (existsSync(proofPath)) copyFileSync(proofPath, join(artifactDir, 'cron-source-create-write-proof.txt'))
    if (existsSync(runsPath)) copyFileSync(runsPath, join(artifactDir, 'cron-source-create-write-runs.jsonl'))
    if (existsSync(cronsPath)) copyFileSync(cronsPath, join(artifactDir, 'cron-source-create-write-crons.json'))
    await cleanup()
  }
})
