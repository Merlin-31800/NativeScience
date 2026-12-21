import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import path from 'node:path'

export interface SidecarCommand {
  command: string
  args: string[]
  cwd?: string
  env?: NodeJS.ProcessEnv
}

export type SidecarSpawnFn = (
  command: string,
  args: string[],
  options: {
    cwd?: string
    env?: NodeJS.ProcessEnv
    stdio: ['pipe', 'pipe', 'pipe']
    windowsHide: boolean
  }
) => ChildProcessWithoutNullStreams

export interface SidecarClientOptions {
  command: SidecarCommand
  spawn?: SidecarSpawnFn
  timeoutMs?: number
  maxRestarts?: number
}

export function resolveSidecarCommand(
  sidecarRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  exists: (file: string) => boolean = existsSync
): SidecarCommand {
  const explicit = env.NEXUS_BROWSER_SIDECAR_EXE
  if (explicit) return { command: explicit, args: ['serve'], cwd: sidecarRoot, env }

  // Development: the sidecar owns a uv-managed venv; source edits must win
  // over any staged runtime copy used for packaging.
  const venvPython = path.join(
    sidecarRoot,
    '.venv',
    process.platform === 'win32' ? 'Scripts' : 'bin',
    process.platform === 'win32' ? 'python.exe' : 'python'
  )
  if (exists(venvPython)) {
    return {
      command: venvPython,
      args: ['-m', 'nexus_browser_service', 'serve'],
      cwd: sidecarRoot,
      env,
    }
  }

  // Packaged runtime: a real CPython + site-packages travels with the app, so
  // browser-harness can spawn its daemon with the same interpreter.
  const runtimePython = path.join(
    sidecarRoot,
    'runtime',
    process.platform === 'win32' ? 'python' : 'bin',
    process.platform === 'win32' ? 'python.exe' : 'python3'
  )
  if (exists(runtimePython)) {
    const pythonPath = [
      path.join(sidecarRoot, 'runtime', 'site-packages'),
      path.join(sidecarRoot, 'runtime', 'src'),
      env.PYTHONPATH,
    ]
      .filter(Boolean)
      .join(path.delimiter)
    return {
      command: runtimePython,
      args: ['-m', 'nexus_browser_service', 'serve'],
      cwd: sidecarRoot,
      env: { ...env, PYTHONPATH: pythonPath },
    }
  }

  // Packaged layout: electron-builder copies the onedir bundle to resources/sidecar.
  const rootExecutable = path.join(
    sidecarRoot,
    process.platform === 'win32' ? 'nexus-browser-service.exe' : 'nexus-browser-service'
  )
  if (exists(rootExecutable)) return { command: rootExecutable, args: ['serve'], cwd: sidecarRoot, env }

  const executable = path.join(
    sidecarRoot,
    'dist',
    'nexus-browser-service',
    process.platform === 'win32' ? 'nexus-browser-service.exe' : 'nexus-browser-service'
  )
  if (exists(executable)) return { command: executable, args: ['serve'], cwd: sidecarRoot, env }

  return {
    command: env.UV ?? 'uv',
    args: ['run', '--project', sidecarRoot, 'python', '-m', 'nexus_browser_service', 'serve'],
    cwd: sidecarRoot,
    env,
  }
}

export class SidecarClient extends EventEmitter {
  private child: ChildProcessWithoutNullStreams | undefined
  private buffer = ''
  private nextId = 1
  private readonly pending = new Map<
    number,
    { resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
  >()
  private stopping = false
  private restarts = 0

  constructor(private readonly options: SidecarClientOptions) {
    super()
  }

  async start(): Promise<void> {
    this.spawnChild()
    await this.request('initialize', { protocolVersion: 1 })
  }

  async request<T = any>(method: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> {
    const child = this.child
    if (!child) return Promise.reject(new Error('sidecar is not running'))
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`sidecar timeout: ${method}`))
      }, timeoutMs ?? this.options.timeoutMs ?? 15_000)
      this.pending.set(id, { resolve, reject, timer })
      try {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  taskStart(params: Record<string, unknown>): Promise<{ runId: string }> {
    return this.request('task.start', params)
  }

  prewarm(cdpUrl: string): Promise<{ ok: boolean; ready: boolean; error?: string }> {
    return this.request('browser.prewarm', { cdpUrl }, 240_000)
  }

  browserReady(): Promise<{ ready: boolean; starting: boolean }> {
    return this.request('browser.ready', {}, 10_000)
  }

  taskCancel(runId: string): Promise<{ ok: boolean; status?: string }> {
    return this.request('task.cancel', { runId })
  }

  taskStatus(runId: string): Promise<Record<string, unknown>> {
    return this.request('task.status', { runId })
  }

  health(): Promise<Record<string, unknown>> {
    return this.request('health')
  }

  async shutdown(): Promise<void> {
    this.stopping = true
    try {
      await this.request('shutdown', {}, 2000)
    } catch {
      // the process may already be gone
    }
    try {
      this.child?.kill()
    } catch {
      // ignore
    }
    this.child = undefined
    this.failAll(new Error('sidecar stopped'))
  }

  private spawnChild(): void {
    const { command, args, cwd, env } = this.options.command
    const child = (this.options.spawn ?? (spawn as unknown as SidecarSpawnFn))(command, args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.child = child
    child.stdout.on('data', (chunk: Buffer | string) => this.onData(chunk))
    child.stderr.on('data', (chunk: Buffer | string) => this.emit('stderr', String(chunk)))
    child.on('exit', (code, signal) => this.onExit(code, signal))
    child.on('error', (error) => {
      this.emitError(error)
      this.failAll(error instanceof Error ? error : new Error(String(error)))
      if (this.child === child) this.child = undefined
    })
  }

  private onData(chunk: Buffer | string): void {
    this.buffer += chunk.toString()
    let index = this.buffer.indexOf('\n')
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim()
      this.buffer = this.buffer.slice(index + 1)
      if (line) this.handleLine(line)
      index = this.buffer.indexOf('\n')
    }
  }

  private handleLine(line: string): void {
    let message: any
    try {
      message = JSON.parse(line)
    } catch {
      this.emit('stderr', `invalid sidecar line: ${line.slice(0, 200)}`)
      return
    }
    if (message?.id !== undefined) {
      const entry = this.pending.get(message.id)
      if (!entry) return
      this.pending.delete(message.id)
      clearTimeout(entry.timer)
      if (message.error) entry.reject(new Error(String(message.error.message ?? 'sidecar error')))
      else entry.resolve(message.result ?? {})
      return
    }
    if (typeof message?.method === 'string') {
      this.emit(message.method, message.params ?? {})
    }
  }

  private onExit(code: number | null, signal: NodeJS.Signals | null): void {
    this.failAll(new Error(`sidecar exited (code ${code ?? 'null'}, signal ${signal ?? 'null'})`))
    this.emit('exit', { code, signal })
    if (this.stopping) return
    if (this.restarts >= (this.options.maxRestarts ?? 1)) return

    this.restarts += 1
    this.emit('restarting', { attempt: this.restarts })
    this.spawnChild()
    void this.request('initialize', { protocolVersion: 1 })
      .then(() => this.emit('restarted', { attempt: this.restarts }))
      .catch((error) => this.emitError(error))
  }

  private emitError(error: unknown): void {
    if (this.listenerCount('error') > 0) this.emit('error', error)
  }

  private failAll(error: Error): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.pending.clear()
  }
}
