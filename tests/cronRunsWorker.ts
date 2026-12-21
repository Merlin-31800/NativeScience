import { startRun, finishRun } from '../src/main/agent/tools/cronRuns'

const [workspace, prefix, countRaw] = process.argv.slice(2)
const count = Number(countRaw)
for (let i = 0; i < count; i++) {
  const run = startRun(workspace, `${prefix}-${i}`, 'cron', `cron-${prefix}-${i}`, { ownerPid: process.pid, ownerEpoch: prefix })
  finishRun(workspace, run.runId, 'succeeded', undefined, `${prefix}-${i}`)
}
