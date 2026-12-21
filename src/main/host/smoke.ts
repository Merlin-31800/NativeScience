import fs from 'node:fs/promises'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import type { AgentHostClient } from './AgentHostClient'
import { RemoteBridge } from '../remote/RemoteBridge'
import { runRemoteModelSmoke } from './remoteModelSmoke'

/** Runs the real shipping Host through its normal request transport with isolated user data. */
export async function runHostSmoke(host: AgentHostClient, userData: string): Promise<object> {
  const health = await host.call('health')
  assert.equal(health.versions.electron, '34.5.8')
  assert.notEqual(health.pid, process.pid)
  const runtime = await host.call('test.runtime')
  assert.ok((await fs.stat(runtime.filePath)).size > 100)
  const session = await host.call('session.create', { title: 'Host smoke', workspace: userData })
  const remoteCommandId = randomUUID()
  const remoteInput = { sessionId: session.id, prompt: '__perf Host smoke', workspace: userData, remoteCommandId }
  const first = await host.call('send', remoteInput)
  assert.deepEqual(await host.call('send', remoteInput), first)
  await assert.rejects(host.call('send', { ...remoteInput, prompt: 'changed command' }), /different input/)
  assert.ok(first.runId && first.assistantMessageId)
  await assert.rejects(host.call('send', { sessionId: session.id, prompt: '__perf overlap', workspace: userData }), /busy/)
  const streamingDeadline = Date.now() + 10000
  while (Date.now() < streamingDeadline) {
    const streaming = await host.call('session.get', { id: session.id })
    if (streaming.messages.some((m: any) => m.id === first.assistantMessageId && m.blocks?.length)) break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  const remoteReplies: any[] = []
  const bridge = new RemoteBridge(host, () => [userData], reply => remoteReplies.push(reply))
  const fileRpc = async (method: string, params: object) => {
    const id = randomUUID()
    await bridge.receive({ version: 1, id, request: { method, params } })
    const response = remoteReplies.find(reply => reply.id === id)
    assert.ok(response, `Missing file RPC response: ${method}`)
    return response
  }
  assert.equal((await fileRpc('capabilities.get', {})).result.files.readOnly, true)
  await fs.mkdir(join(userData, 'mobile-files'), { recursive: true })
  await fs.writeFile(join(userData, 'mobile-files', 'README.md'), '# Real UtilityProcess preview\n')
  await fs.writeFile(join(userData, 'mobile-files', 'pixel.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/ZAAAAABJRU5ErkJggg==', 'base64'))
  const directory = await fileRpc('file.list', { workspace: userData, path: 'mobile-files' })
  assert.deepEqual(directory.result.entries.map((entry: any) => entry.name), ['pixel.png', 'README.md'])
  const preview = await fileRpc('file.read', { workspace: userData, path: 'mobile-files/README.md' })
  assert.equal(preview.result.content, '# Real UtilityProcess preview\n')
  const imagePreview = await fileRpc('file.read', { workspace: userData, path: 'mobile-files/pixel.png' })
  assert.equal(imagePreview.result.kind, 'image')
  assert.equal(imagePreview.result.width, 1)
  assert.ok((await fileRpc('file.read', { workspace: join(userData, 'mobile-files'), path: 'README.md' })).error)
  assert.ok((await fileRpc('file.read', { workspace: userData, path: '../escape' })).error)
  assert.ok((await fileRpc('file.write', { workspace: userData, path: 'mobile-files/README.md', content: 'changed' })).error)
  assert.equal(await fs.readFile(join(userData, 'mobile-files', 'README.md'), 'utf8'), '# Real UtilityProcess preview\n')
  await bridge.receive({ version: 1, id: randomUUID(), request: { method: 'session.subscribe', params: { sessionId: session.id } } })
  assert.ok(remoteReplies.find(reply => reply.type === 'response' && reply.result?.session)?.result.session.messages.some((m: any) => m.id === first.assistantMessageId))
  await bridge.receive({ version: 1, id: randomUUID(), request: { method: 'turn.abort', params: { sessionId: session.id } } })
  assert.ok(remoteReplies.some(reply => reply.type === 'response' && reply.result === true))
  assert.equal((await fileRpc('capabilities.get', {})).result.git.readOnly, true)
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=QA', '-c', 'user.email=qa@example.invalid', '-c', 'core.autocrlf=false', ...args], { cwd: userData, windowsHide: true, stdio: 'pipe' })
  git('init', '-b', 'main'); git('add', '--', 'mobile-files/README.md'); git('commit', '-m', 'Host Git baseline')
  await fs.writeFile(join(userData, 'mobile-files/README.md'), '# Staged from real Host\n'); git('add', '--', 'mobile-files/README.md')
  await fs.writeFile(join(userData, 'mobile-files/README.md'), '# Working from real Host\n')
  const gitIndex = await fs.readFile(join(userData, '.git/index'))
  const gitStatus = (await fileRpc('git.status', { workspace: userData })).result
  assert.ok(gitStatus.changes.some((c: any) => c.path === 'mobile-files/README.md' && c.area === 'staged'))
  for (const area of ['staged', 'working']) {
    const entry = gitStatus.changes.find((c: any) => c.path === 'mobile-files/README.md' && c.area === area)
    const result = await fileRpc('git.diff', { workspace: userData, path: entry.path, area, version: entry.version })
    assert.equal(result.result.kind, 'patch')
    assert.ok(result.result.patch.includes(area === 'staged' ? '+# Staged from real Host' : '+# Working from real Host'))
  }
  assert.ok((await fileRpc('git.status', { workspace: join(userData, 'mobile-files') })).error)
  assert.ok((await fileRpc('git.commit', { workspace: userData })).error)
  assert.deepEqual(await fs.readFile(join(userData, '.git/index')), gitIndex)
  bridge.close()
  assert.deepEqual(await host.call('send', remoteInput), first)
  const remoteSnapshot = await host.call('remote.snapshot', { id: session.id })
  assert.equal(remoteSnapshot.session.id, session.id)
  assert.ok(remoteSnapshot.hostEpoch && remoteSnapshot.seq > 0)
  const second = await host.call('send', { sessionId: session.id, prompt: '__perf after cancel', workspace: userData })
  await host.call('abort', { sessionId: session.id })
  const saved = await host.call('session.get', { id: session.id })
  assert.ok(saved.messages.some((m: any) => m.id === first.assistantMessageId && m.blocks.length))
  assert.ok(saved.messages.some((m: any) => m.id === second.assistantMessageId))
  const list = await host.call('session.list', { workspace: userData })
  assert.ok(list.some((s: any) => s.id === session.id))
  const search = await host.call('session.search', { query: 'cancel', workspace: userData })
  assert.ok(search.some((s: any) => s.sessionId === session.id))
  const projects = await host.call('memory.projects', { cwd: userData })
  const current = projects.find((p: any) => p.isCurrent)
  assert.ok(current)
  const file = await host.call('memory.write', { projectId: current.id, path: 'smoke.md', content: '---\nname: smoke\ndescription: integration\ntype: project\n---\nSmoke' })
  await host.call('memory.write', { projectId: current.id, path: 'smoke.md', content: 'changed' })
  await assert.rejects(host.call('memory.write', { projectId: current.id, path: 'smoke.md', content: 'stale', expectedUpdatedAt: file.updatedAt, expectedBytes: file.bytes }), (e: any) => e.status === 409)
  await assert.rejects(host.call('memory.read', { projectId: current.id, path: '../escape.md' }), (e: any) => e.status === 400)
  const previousPid = health.pid
  const approvals = new Map<string, string>()
  const batches: any[] = []
  const unsubscribe = host.subscribeEvents(batch => {
    batches.push(...batch)
    for (const item of batch) if (item.event.type === 'approval_required') approvals.set(item.sessionId, item.event.request.id)
  })
  const approvedSession = await host.call('session.create', { title: 'Approval isolation A', workspace: userData })
  const deniedSession = await host.call('session.create', { title: 'Approval isolation B', workspace: userData })
  await Promise.all([approvedSession, deniedSession].map(s => host.call('send', { sessionId: s.id, workspace: userData, prompt: 'Approval smoke', smokeScenario: 'approval' })))
  const approvalDeadline = Date.now() + 10000
  while (approvals.size < 2 && Date.now() < approvalDeadline) await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(approvals.size, 2)
  assert.notEqual(approvals.get(approvedSession.id), approvals.get(deniedSession.id))
  await host.call('approval', { requestId: approvals.get(approvedSession.id), verdict: { approved: false } })
  assert.equal(await host.call('approval', { requestId: approvals.get(approvedSession.id), verdict: { approved: true } }), false)
  await host.call('approval', { requestId: approvals.get(deniedSession.id), verdict: { approved: false } })
  const completionDeadline = Date.now() + 10000
  while ((await host.call('health')).active && Date.now() < completionDeadline) await new Promise(resolve => setTimeout(resolve, 50))
  await assert.rejects(fs.stat(join(userData, 'approval-side-effect.txt')), /ENOENT/)
  assert.ok(batches.some(item => item.sessionId === approvedSession.id && item.event.type === 'tool_call_complete'))
  assert.ok(batches.some(item => item.sessionId === deniedSession.id && item.event.type === 'tool_call_complete'))
  const processSession = await host.call('session.create', { title: 'Process cleanup', workspace: userData })
  await host.call('send', { sessionId: processSession.id, workspace: userData, prompt: 'Supervised process smoke', smokeScenario: 'process' })
  const processApprovalDeadline = Date.now() + 10000
  while (!approvals.has(processSession.id) && Date.now() < processApprovalDeadline) await new Promise(resolve => setTimeout(resolve, 50))
  assert.ok(approvals.has(processSession.id))
  await host.call('approval', { requestId: approvals.get(processSession.id), verdict: { approved: true } })
  let owned: number[] = [], grandchild = 0
  const processDeadline = Date.now() + 10000
  while (Date.now() < processDeadline) {
    const running = await host.call('health')
    owned = running.processes.map((p: any) => p.pid)
    const terminal = batches.filter(item => item.sessionId === processSession.id && item.event.type === 'terminal_output').map(item => item.event.chunk).join('')
    grandchild = Number(terminal.match(/grandchild:(\d+)/)?.[1] ?? 0)
    if (owned.length && grandchild) break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.ok(owned.length && grandchild, 'Real shell and grandchild must be running before crash')
  const interrupted = await host.call('send', { sessionId: session.id, prompt: '__perf crash recovery', workspace: userData })
  await new Promise(resolve => setTimeout(resolve, 180))
  await assert.rejects(host.call('test.crash'), /exited/)
  const deadline = Date.now() + 20000
  let restarted: any
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 500))
    try { restarted = await host.call('health'); if (restarted.pid !== previousPid) break } catch {}
  }
  assert.ok(restarted && restarted.pid !== previousPid)
  assert.equal(restarted.active, 0)
  assert.deepEqual(await host.call('send', remoteInput), first)
  for (const pid of [...owned, grandchild]) assert.throws(() => process.kill(pid, 0), `Process ${pid} must be reaped after Host crash`)
  const recovered = await host.call('session.get', { id: session.id })
  assert.equal(recovered.messages.length, saved.messages.length + 2)
  assert.ok(recovered.messages.find((m: any) => m.id === interrupted.assistantMessageId)?.content.includes('Interrupted'))
  // Automation smoke: cron.runNow 驱动真实 per-task 会话回合 + run 记录落盘 + 忙时 skipped
  const cronEntry = { id: 'cron_smoke_1', title: 'Smoke automation', prompt: '__perf cron smoke', schedule: '0 9 * * 1', createdAt: new Date().toISOString() }
  await fs.mkdir(join(userData, '.nexus'), { recursive: true })
  await fs.writeFile(join(userData, '.nexus', 'crons.json'), JSON.stringify({ crons: [cronEntry] }), 'utf8')
  const cronAccepted = await host.call('cron.runNow', { id: cronEntry.id, workspace: userData })
  assert.equal(cronAccepted.ok, true)
  // 同任务上一轮仍在执行：第二次触发被拒（409）并记为 skipped run
  const cronBusy = await host.call('cron.runNow', { id: cronEntry.id, workspace: userData })
  assert.equal(cronBusy.ok, false)
  assert.match(String(cronBusy.error), /busy/i)
  const cronDeadline = Date.now() + 20000
  let cronRuns: any[] = []
  while (Date.now() < cronDeadline) {
    cronRuns = await host.call('cron.runs', { workspace: userData, cronId: cronEntry.id })
    const succeeded = cronRuns.find((r: any) => r.status === 'succeeded')
    const skipped = cronRuns.find((r: any) => r.status === 'skipped')
    if (succeeded && skipped) break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  const cronSucceeded = cronRuns.find((r: any) => r.status === 'succeeded')
  const cronSkipped = cronRuns.find((r: any) => r.status === 'skipped')
  assert.ok(cronSucceeded, 'manual cron run must reach succeeded')
  assert.equal(cronSucceeded.sessionId, `cron-${cronEntry.id}`)
  assert.ok(cronSucceeded.durationMs >= 0)
  assert.ok(cronSkipped, 'concurrent trigger must be recorded as skipped')
  assert.equal(cronSkipped.cronId, cronEntry.id)
  const cronSession = await host.call('session.get', { id: cronSucceeded.sessionId })
  assert.ok(cronSession.messages.length >= 2, 'per-task session must hold the executed turn')
  assert.ok(cronSession.messages.some((m: any) => (m.content || '').includes('cron smoke')))
  // 会话命名同步（2026-11-01 反馈）：cron 会话标题 = 任务标题，而非 displayPrompt 截断
  assert.equal(cronSession.title, 'Smoke automation')
  // 占位符标题自动命名：'New Task' 会话首条消息后标题变为消息截断
  const placeholderSession = await host.call('session.create', { title: 'New Task', workspace: userData })
  await host.call('send', { sessionId: placeholderSession.id, workspace: userData, prompt: '__perf placeholder title check' })
  const renamed = await host.call('session.get', { id: placeholderSession.id })
  assert.equal(renamed.title, '__perf placeholder title check'.slice(0, 60))
  unsubscribe()
  const remoteModels = await runRemoteModelSmoke(host, userData)
  await host.shutdown()
  return { passed: true, remoteModels, remoteIdempotencySurvivesRestart: true, remoteSnapshot: true, duplicateApprovalRejected: true, runtime, previousPid, restartedPid: restarted.pid, sessionId: session.id, messages: saved.messages.length, approvalsIsolated: true, interruptedTurnRecovered: true, cleanedProcessIds: [...owned, grandchild], cronRunRecorded: true, cronSkippedRecorded: true, sqlite: join(userData, 'session-index', 'sessions.sqlite') }
}
