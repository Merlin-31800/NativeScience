import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'
import type { IpcMain, WebContents } from 'electron'
import { spawn, type IPty } from 'node-pty'
import headless from '@xterm/headless'
import { SerializeAddon } from '@xterm/addon-serialize'
import type {
  TerminalEvent, TerminalOpen, TerminalRef, TerminalSize, TerminalSnapshot, TerminalSummary
} from '../../shared/types'

type Shell = Pick<IPty, 'pid' | 'write' | 'onData' | 'onExit' | 'pause' | 'resume' | 'resize' | 'kill' | 'clear'>
type Session = {
  id: string
  workspace: string
  workspaceId?: string
  slot?: string
  viewId?: string
  ready: boolean
  pty: Shell
  screen: headless.Terminal
  serializer: SerializeAddon
  seq: number
  stopping: boolean
  exitCode: number | null
}

function checkSize({ cols, rows }: TerminalSize) {
  if (!Number.isInteger(cols) || cols < 2 || cols > 512 || !Number.isInteger(rows) || rows < 1 || rows > 256) {
    throw new Error('Invalid terminal size')
  }
}

function startShell(cwd: string, { cols, rows }: TerminalSize): Shell {
  if (!isAbsolute(cwd) || !statSync(cwd).isDirectory()) throw new Error('Workspace missing')
  const windows = process.platform === 'win32'
  const shell = windows ? process.env.COMSPEC || 'cmd.exe' : process.env.SHELL || '/bin/sh'
  return spawn(shell, windows ? ['/d'] : [], { name: 'xterm-256color', cols, rows, cwd })
}

// xterm parses asynchronously. Enqueue a fence in the same stream as the PTY bytes,
// so that a snapshot or resize cannot overtake input already handed to the parser.
function afterOutput<T>(session: Session, run: () => T): Promise<T> {
  return new Promise((resolve, reject) => {
    session.screen.write('', () => {
      try { resolve(run()) } catch (error) { reject(error) }
    })
  })
}

function summary(s: Session): TerminalSummary {
  return { id: s.id, pid: s.pty.pid, exitCode: s.exitCode, attached: !!s.viewId }
}

/** Electron owns the PTYs across renderer and Agent Host restarts. No shell history is written to disk. */
export class TerminalManager {
  private sessions = new Map<string, Session>()

  constructor(
    private getWorkspace: () => string,
    private send: (event: TerminalEvent) => void,
    private start: (cwd: string, size: TerminalSize) => Shell = startShell,
    private getWorkspaceId: () => string | undefined = () => undefined
  ) {}

  hasActiveForPath(path: string, workspaceId?: string): boolean {
    return [...this.sessions.values()].some(s => {
      if (workspaceId && s.workspaceId !== workspaceId) return false
      const rel = relative(path, s.workspace)
      return s.exitCode === null && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
    })
  }

  private current(s: Pick<Session, 'workspace' | 'workspaceId'>) {
    return !!s.workspace && s.workspace === this.getWorkspace() && s.workspaceId === this.getWorkspaceId()
  }

  private workspaceSessions(workspace: string, workspaceId?: string) {
    if (!this.current({ workspace, workspaceId })) throw new Error('Inactive workspace')
    return [...this.sessions.values()].filter(s => s.workspace === workspace && s.workspaceId === workspaceId)
  }

  list(workspace: string, workspaceId?: string): TerminalSummary[] {
    return this.workspaceSessions(workspace, workspaceId).map(summary)
  }

  private create(workspace: string, { cols, rows }: TerminalSize): Session {
    // Never evict a live shell. Reclaim disconnected, finished sessions first.
    for (const s of this.sessions.values()) {
      if (s.exitCode !== null && !s.viewId) {
        s.screen.dispose()
        this.sessions.delete(s.id)
      }
    }
    if (this.sessions.size >= 32) throw new Error('Too many terminals')
    const screen = new headless.Terminal({ cols, rows, scrollback: 10000, allowProposedApi: true })
    const serializer = new SerializeAddon()
    // The addon is typed for browser xterm but also supports its headless buffer API.
    screen.loadAddon(serializer as unknown as headless.ITerminalAddon)
    let pty: Shell
    try { pty = this.start(workspace, { cols, rows }) } catch (error) {
      screen.dispose()
      throw error
    }
    const s: Session = {
      id: randomUUID(), workspace, workspaceId: this.getWorkspaceId(), screen, serializer, pty,
      ready: false, seq: 0, exitCode: null, stopping: false
    }
    this.sessions.set(s.id, s)
    let pending = 0
    let paused = false
    const sending = () => s.ready && s.viewId && this.current(s)
    const output = pty.onData(data => {
      pending += data.length
      if (!paused && pending > 1024 * 1024) {
        paused = true
        pty.pause()
      }
      screen.write(data, () => {
        pending -= data.length
        if (paused && pending < 65536 && !s.stopping) {
          paused = false
          pty.resume()
        }
        s.seq++
        if (sending()) this.send({ id: s.id, viewId: s.viewId!, seq: s.seq, kind: 'output', data })
      })
    })
    // An unattended full-screen program can still request terminal status.
    screen.onData(reply => {
      if (!sending() && !s.stopping) pty.write(reply)
    })
    const exit = pty.onExit(({ exitCode }) => {
      s.stopping = true
      output.dispose()
      exit.dispose()
      screen.write('', () => {
        s.exitCode = exitCode
        s.seq++
        if (sending()) this.send({ id: s.id, viewId: s.viewId!, seq: s.seq, kind: 'exit', exitCode })
      })
    })
    return s
  }

  async open(request: TerminalOpen): Promise<TerminalSnapshot> {
    checkSize(request)
    const { slot, viewId, workspace, target } = request
    if (typeof slot !== 'string' || !/^(drawer|tab:.{1,160})$/.test(slot) ||
      typeof viewId !== 'string' || !viewId || viewId.length > 128) throw new Error('Invalid terminal view')
    const sessions = this.workspaceSessions(workspace, request.workspaceId)
    const previous = sessions.find(s => s.slot === slot)
    let s = previous
    if (target === 'new' && previous?.viewId !== viewId) {
      s = undefined
    } else if (target && target !== 'new') {
      s = sessions.find(item => item.id === target)
      if (!s || (s.viewId && s.slot !== slot)) throw new Error('Terminal missing or in use')
    }
    const session = s ?? this.create(workspace, request)
    if (previous && previous !== session) {
      previous.viewId = undefined
      previous.slot = undefined
    }
    session.slot = slot
    session.viewId = viewId
    session.ready = false
    return afterOutput(session, () => {
      if (session.viewId !== viewId || !this.current(session)) throw new Error('Terminal view changed')
      const data = session.serializer.serialize()
      session.ready = true
      return { ...summary(session), viewId, data, seq: session.seq, cols: session.screen.cols, rows: session.screen.rows }
    }).catch(error => {
      this.detach({ id: session.id, viewId })
      throw error
    })
  }

  private attached(ref: TerminalRef, live = true): Session {
    const s = this.sessions.get(ref.id)
    if (!s?.ready || !s.viewId || s.viewId !== ref.viewId || !this.current(s) ||
      (live && s.stopping)) throw new Error('Terminal unavailable')
    return s
  }

  input(ref: TerminalRef, data: string) {
    if (typeof data !== 'string' || data.length > 1048576) throw new Error('Invalid terminal input')
    this.attached(ref).pty.write(data)
  }

  async resize(ref: TerminalRef, size: TerminalSize) {
    checkSize(size)
    const s = this.attached(ref)
    return afterOutput(s, () => {
      this.attached(ref)
      if (s.screen.cols === size.cols && s.screen.rows === size.rows) return
      s.pty.resize(size.cols, size.rows)
      s.screen.resize(size.cols, size.rows)
    })
  }

  async clear(ref: TerminalRef) {
    const s = this.attached(ref, false)
    return afterOutput(s, () => {
      this.attached(ref, false)
      if (!s.stopping) s.pty.clear()
      s.screen.clear()
    })
  }

  detach(ref: TerminalRef) {
    const s = this.sessions.get(ref.id)
    if (s && s.viewId === ref.viewId) s.viewId = undefined
  }

  detachAll() {
    for (const s of this.sessions.values()) s.viewId = undefined
  }

  terminate(ref: TerminalRef) {
    const s = this.attached(ref)
    s.pty.kill()
    s.stopping = true
  }

  dispose() {
    this.detachAll()
    for (const s of this.sessions.values()) {
      if (!s.stopping) {
        s.stopping = true
        try { s.pty.kill() } catch { /* already closed */ }
      }
      s.screen.dispose()
    }
    this.sessions.clear()
  }
}

let terminals: TerminalManager | undefined

export function hasActiveTerminalForPath(path: string, workspaceId?: string): boolean {
  return terminals?.hasActiveForPath(path, workspaceId) ?? false
}

export function installTerminalBridge(
  ipc: Pick<IpcMain, 'handle' | 'removeHandler'>,
  getWindow: () => WebContents | undefined,
  getWorkspace: () => string,
  getWorkspaceId?: () => string | undefined
): () => void {
  let owner: WebContents | undefined
  const manager = new TerminalManager(getWorkspace, event => {
    if (owner && !owner.isDestroyed() && owner === getWindow()) owner.send('terminal:data', event)
  }, startShell, getWorkspaceId)
  terminals = manager
  const disconnect = () => manager.detachAll()
  const onNavigate = (event: { isMainFrame: boolean; isSameDocument: boolean }) => {
    if (event.isMainFrame && !event.isSameDocument) disconnect()
  }
  const unbind = () => {
    owner?.removeListener('did-start-navigation', onNavigate)
    owner?.removeListener('render-process-gone', disconnect)
    owner?.removeListener('destroyed', disconnect)
    disconnect()
  }
  const channels = new Set<string>()
  function handle<T extends unknown[]>(name: string, fn: (...args: T) => unknown) {
    const channel = 'terminal:' + name
    channels.add(channel)
    ipc.handle(channel, (event, ...args: T) => {
      const sender = getWindow()
      if (!sender || sender.isDestroyed() || event.sender !== sender || event.senderFrame !== sender.mainFrame) {
        throw new Error('Terminal access denied')
      }
      if (owner !== sender) {
        unbind()
        owner = sender
        owner.on('did-start-navigation', onNavigate)
        owner.on('render-process-gone', disconnect)
        owner.on('destroyed', disconnect)
      }
      return fn(...args)
    })
  }
  handle('open', manager.open.bind(manager))
  handle('list', manager.list.bind(manager))
  handle('input', manager.input.bind(manager))
  handle('resize', manager.resize.bind(manager))
  handle('clear', manager.clear.bind(manager))
  handle('detach', manager.detach.bind(manager))
  handle('terminate', manager.terminate.bind(manager))
  return () => {
    for (const channel of channels) ipc.removeHandler(channel)
    unbind()
    manager.dispose()
    terminals = undefined
  }
}
