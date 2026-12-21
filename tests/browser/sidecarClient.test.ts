import path from 'node:path'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'bun:test'
import { SidecarClient, resolveSidecarCommand } from '../../src/main/browser/SidecarClient'

class FakeStdin {
  written: any[] = []
  write(data: string): boolean {
    this.written.push(JSON.parse(data))
    return true
  }
}

class FakeChild extends EventEmitter {
  stdin = new FakeStdin()
  stdout = new PassThrough()
  stderr = new PassThrough()
  pid = 123
  killed = false

  kill(): void {
    this.killed = true
    this.emit('exit', 0, null)
  }
}

function respond(child: FakeChild, request: any, result: unknown): void {
  child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n')
}

describe('SidecarClient', () => {
  it('initializes over NDJSON and starts a task', async () => {
    const child = new FakeChild()
    const client = new SidecarClient({
      command: { command: 'sidecar', args: [] },
      spawn: () => child as any,
    })

    const start = client.start()
    const init = child.stdin.written[0]
    expect(init.method).toBe('initialize')
    respond(child, init, { ok: true, browserUseVersion: '1.0.2' })
    await start

    const task = client.taskStart({ goal: 'x', cdpUrl: 'http://127.0.0.1:1' })
    const request = child.stdin.written[1]
    expect(request.method).toBe('task.start')
    respond(child, request, { runId: 'run-1' })
    await expect(task).resolves.toEqual({ runId: 'run-1' })
  })

  it('emits task events and heartbeat notifications', async () => {
    const child = new FakeChild()
    const client = new SidecarClient({
      command: { command: 'sidecar', args: [] },
      spawn: () => child as any,
    })
    const start = client.start()
    respond(child, child.stdin.written[0], { ok: true })
    await start

    const events: any[] = []
    const heartbeats: any[] = []
    client.on('task.event', (event) => events.push(event))
    client.on('heartbeat', (event) => heartbeats.push(event))

    child.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      method: 'task.event',
      params: { runId: 'run-1', type: 'phase', phase: 'starting' },
    }) + '\n')
    child.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      method: 'heartbeat',
      params: { pid: 1, uptimeSeconds: 1 },
    }) + '\n')
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ runId: 'run-1', type: 'phase' })
    expect(heartbeats).toHaveLength(1)
  })

  it('rejects pending requests when the child exits (no restart)', async () => {
    const child = new FakeChild()
    const client = new SidecarClient({
      command: { command: 'sidecar', args: [] },
      spawn: () => child as any,
      maxRestarts: 0,
    })
    const start = client.start()
    respond(child, child.stdin.written[0], { ok: true })
    await start

    const pending = client.taskStatus('run-1')
    child.emit('exit', 1, null)
    await expect(pending).rejects.toThrow('sidecar exited')
  })

  it('rejects start immediately when spawn fails', async () => {
    const child = new FakeChild()
    const client = new SidecarClient({
      command: { command: 'sidecar', args: [] },
      spawn: () => child as any,
      maxRestarts: 0,
    })
    const start = client.start()
    child.emit('error', new Error('spawn uv ENOENT'))
    await expect(start).rejects.toThrow('spawn uv ENOENT')
  })
})

describe('resolveSidecarCommand', () => {
  const root = path.resolve('sidecar-fixture')
  const windows = process.platform === 'win32'
  const packagedExe = path.join(root, windows ? 'nexus-browser-service.exe' : 'nexus-browser-service')
  const runtimePython = path.join(root, 'runtime', windows ? 'python' : 'bin', windows ? 'python.exe' : 'python3')
  const venvPython = path.join(root, '.venv', windows ? 'Scripts' : 'bin', windows ? 'python.exe' : 'python')

  it('prefers an explicit executable', () => {
    const explicit = path.join(root, 'explicit-sidecar')
    const command = resolveSidecarCommand(root, { NEXUS_BROWSER_SIDECAR_EXE: explicit }, () => true)
    expect(command.command).toBe(explicit)
    expect(command.args).toEqual(['serve'])
  })

  it('uses the packaged executable when present', () => {
    const command = resolveSidecarCommand(root, {}, (file) => file === packagedExe)
    expect(command.command).toBe(packagedExe)
    expect(command.args).toEqual(['serve'])
  })

  it('prefers the bundled Python runtime over the packaged executable', () => {
    const pythonPath = path.join(root, 'additional-packages')
    const command = resolveSidecarCommand(
      root, { PYTHONPATH: pythonPath }, (file) => file === runtimePython || file === packagedExe
    )
    expect(command.command).toBe(runtimePython)
    expect(command.args).toEqual(['-m', 'nexus_browser_service', 'serve'])
    expect(command.env?.PYTHONPATH?.split(path.delimiter)).toEqual([
      path.join(root, 'runtime', 'site-packages'),
      path.join(root, 'runtime', 'src'),
      pythonPath,
    ])
  })

  it('prefers the sidecar venv Python in development', () => {
    const command = resolveSidecarCommand(root, {}, (file) => file === venvPython || file === runtimePython)
    expect(command.command).toBe(venvPython)
    expect(command.args).toEqual(['-m', 'nexus_browser_service', 'serve'])
  })

  it('falls back to uv in development', () => {
    const uv = path.join(root, 'uv')
    const command = resolveSidecarCommand(root, { UV: uv }, () => false)
    expect(command.command).toBe(uv)
    expect(command.args).toEqual(['run', '--project', root, 'python', '-m', 'nexus_browser_service', 'serve'])
  })
})
