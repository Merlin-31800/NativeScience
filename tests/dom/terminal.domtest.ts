import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import headless from '@xterm/headless'
import { TerminalManager, installTerminalBridge } from '../../src/main/terminal/shellService'
import type { TerminalEvent } from '../../src/shared/types'

const cwd = process.cwd()
const size = { cols: 80, rows: 24 }
const drawer = { ...size, workspace: cwd, slot: 'drawer', viewId: 'drawer-1' }
const tab = { ...drawer, slot: 'tab:one', viewId: 'tab-1' }

function setup() {
  let workspace = cwd
  let workspaceId: string | undefined
  const events: TerminalEvent[] = []
  const processes: ReturnType<typeof fakePty>[] = []
  const spawn = vi.fn(() => {
    const pty = fakePty(1000 + processes.length)
    processes.push(pty)
    return pty
  })
  const manager = new TerminalManager(() => workspace, event => events.push(event), spawn, () => workspaceId)
  return { manager, processes, events, spawn, select: (path: string, id?: string) => { workspace = path; workspaceId = id } }
}

function fakePty(pid: number) {
  const emitter = new EventEmitter()
  return {
    pid, write: vi.fn(), resize: vi.fn(), clear: vi.fn(), kill: vi.fn(), resume: vi.fn(), pause: vi.fn(),
    onData: (fn: (data: string) => void) => {
      emitter.on('data', fn)
      return { dispose: () => emitter.off('data', fn) }
    },
    onExit: (fn: (exit: { exitCode: number }) => void) => {
      emitter.on('exit', fn)
      return { dispose: () => emitter.off('exit', fn) }
    },
    output: (data: string) => emitter.emit('data', data),
    exit: (exitCode: number) => emitter.emit('exit', { exitCode })
  }
}

describe('P4-14 terminal IPC', () => {
  it('pairs invokes with handlers, rejects foreign frames and removes handlers on shutdown', async () => {
    const handlers = new Map()
    const ipc = { handle: handlers.set.bind(handlers), removeHandler: handlers.delete.bind(handlers) }
    const sender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false })
    const dispose = installTerminalBridge(ipc as any, () => sender as any, () => cwd)
    for (const name of ['open', 'list', 'input', 'resize', 'clear', 'detach', 'terminate']) {
      const invoke = handlers.get('terminal:' + name)
      expect(invoke).toBeTypeOf('function')
      await expect(async () => invoke({ sender, senderFrame: {} }, drawer)).rejects.toThrow()
      await expect(async () => invoke({ sender: {}, senderFrame: sender.mainFrame }, drawer)).rejects.toThrow()
    }
    expect(await handlers.get('terminal:list')({ sender, senderFrame: sender.mainFrame }, cwd)).toEqual([])
    dispose()
    expect(handlers.size).toBe(0)
  })
})

describe('P4-15 terminal ownership', () => {
  it('isolates two workspaces pointing to the same local directory and tab', async () => {
    const { manager, select } = setup()
    select(cwd, 'alpha')
    const first = await manager.open({ ...tab, workspaceId: 'alpha' })
    select(cwd, 'beta')
    await expect(manager.open({ ...tab, workspaceId: 'alpha' })).rejects.toThrow()
    expect(() => manager.input(first, 'bad')).toThrow()
    const second = await manager.open({ ...tab, workspaceId: 'beta' })
    expect(first.id).not.toBe(second.id)
    expect(manager.list(cwd, 'beta').map(t => t.id)).toEqual([second.id])
    manager.dispose()
  })

  it('spawns only on demand, routes raw keys and resize to the right PTY and disposes live shells', async () => {
    const { manager, processes, events, spawn } = setup()
    expect(spawn).not.toHaveBeenCalled()
    const [a, b] = await Promise.all([manager.open(drawer), manager.open(tab)])
    expect(a.id).not.toBe(b.id)
    expect(a.pid).not.toBe(b.pid)
    expect(manager.hasActiveForPath(cwd)).toBe(true)
    manager.input(b, ' a \x03\x1b[A\r')
    await manager.resize(a, { cols: 130, rows: 50 })
    expect(processes[1].write).toHaveBeenCalledWith(' a \x03\x1b[A\r')
    expect(processes[0].write).not.toHaveBeenCalled()
    expect(processes[0].resize).toHaveBeenCalledWith(130, 50)
    expect(processes[1].resize).not.toHaveBeenCalled()
    processes[1].output('from-b')
    await vi.waitFor(() => expect(events).toHaveLength(1))
    expect(events[0]).toMatchObject({ id: b.id, viewId: b.viewId, data: 'from-b', seq: 1 })
    manager.dispose()
    for (const pty of processes) expect(pty.kill).toHaveBeenCalledTimes(1)
  })

  it('rejects untrusted workspace, stale attachment, invalid dimensions and simultaneous takeover', async () => {
    const { manager, processes, select } = setup()
    await expect(manager.open({ ...drawer, workspace: join(cwd, '..') })).rejects.toThrow()
    await expect(manager.open({ ...drawer, cols: 0 })).rejects.toThrow()
    await expect(manager.open({ ...drawer, target: 'missing' })).rejects.toThrow()
    expect(processes).toHaveLength(0)
    const first = await manager.open(drawer)
    await expect(manager.open({ ...tab, target: first.id })).rejects.toThrow()
    const next = await manager.open({ ...drawer, viewId: 'replacement' })
    manager.detach(first)
    expect(() => manager.input(first, 'bad')).toThrow()
    await expect(manager.resize(next, { cols: -1, rows: 12 })).rejects.toThrow()
    manager.input(next, 'ok')
    select(join(cwd, 'src'))
    expect(() => manager.input(next, 'wrong workspace')).toThrow()
    const other = await manager.open({ ...drawer, workspace: join(cwd, 'src') })
    expect(other.pid).not.toBe(first.pid)
    expect(manager.list(join(cwd, 'src')).map(item => item.id)).toEqual([other.id])
    expect(processes[0].write.mock.calls).toEqual([['ok']])
    manager.dispose()
  })

  it('switches and resumes detached shells, and distinguishes process exit from view close', async () => {
    const { manager, processes, events } = setup()
    const a = await manager.open(drawer)
    const b = await manager.open({ ...drawer, target: 'new', viewId: 'drawer-2' })
    expect(manager.list(cwd).find(item => item.id === a.id)?.attached).toBe(false)
    manager.detach(b)
    expect(processes[1].kill).not.toHaveBeenCalled()
    const c = await manager.open({ ...tab, target: b.id })
    expect(c.pid).toBe(b.pid)
    manager.terminate(c)
    expect(processes[1].kill).toHaveBeenCalledTimes(1)
    expect(() => manager.input(c, 'late')).toThrow()
    processes[1].exit(7)
    await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ id: c.id, exitCode: 7 }))
    manager.dispose()
    expect(processes[1].kill).toHaveBeenCalledTimes(1)
  })

  it('releases failed opens, fails closed on missing resources, and keeps the active slot on spawn errors', async () => {
    const { manager, select, spawn } = setup()
    const waiting = manager.open(tab)
    select(join(cwd, 'src'))
    await expect(waiting).rejects.toThrow()
    select(cwd)
    expect(manager.list(cwd)[0].attached).toBe(false)
    const first = await manager.open(tab)
    spawn.mockImplementationOnce(() => { throw new Error('EACCES') })
    await expect(manager.open({ ...tab, target: 'new', viewId: 'other' })).rejects.toThrow(/EACCES/)
    expect(manager.list(cwd)).toHaveLength(1)
    expect(() => manager.input(first, 'ok')).not.toThrow()
    manager.dispose()
    const missing = join(cwd, 'does-not-exist-pty-test')
    const noShell = new TerminalManager(() => missing, vi.fn())
    await expect(noShell.open({ ...tab, workspace: missing })).rejects.toThrow()
    expect(noShell.list(missing)).toEqual([])
    noShell.dispose()
  })

  it('handles a repeated new request and a simultaneous attach without a duplicate process or stale cleanup', async () => {
    const { manager, processes } = setup()
    const request = { ...drawer, target: 'new' }
    await Promise.all([manager.open(request), manager.open(request)])
    const attempt = manager.open({ ...drawer, viewId: 'early' })
    const latest = manager.open({ ...drawer, viewId: 'latest' })
    await expect(attempt).rejects.toThrow()
    const ref = await latest
    expect(processes).toHaveLength(1)
    expect(() => manager.input(ref, 'ok')).not.toThrow()
    manager.dispose()
  })
})

describe('P4-16 screen recovery', () => {
  it('replays the last 10k lines, cursor and input modes and delivers the next chunk exactly once', async () => {
    const { manager, processes, events } = setup()
    const first = await manager.open(drawer)
    manager.detach(first)
    const lines = Array.from({ length: 10060 }, (_, i) => 'line-' + i + '\r\n').join('')
    processes[0].output(lines + '\x1b[?2004h\x1b[?1h\x1b[4;9H')
    const open = manager.open({ ...drawer, viewId: 'restored' })
    processes[0].output('tail')
    const snapshot = await open
    expect(snapshot.pid).toBe(first.pid)
    expect(snapshot.data).toContain('line-10059')
    expect(snapshot.data).not.toContain('line-0\r\n')
    const term = new headless.Terminal({ ...size, scrollback: 10000, allowProposedApi: true })
    await new Promise<void>(resolve => term.write(snapshot.data, resolve))
    expect(term.buffer.active.length).toBe(10024)
    expect(term.buffer.active.cursorX).toBe(8)
    expect(term.buffer.active.cursorY).toBe(3)
    expect(term.modes.bracketedPasteMode).toBe(true)
    expect(term.modes.applicationCursorKeysMode).toBe(true)
    expect(events).toEqual([expect.objectContaining({ data: 'tail', seq: snapshot.seq + 1 })])
    await manager.clear(snapshot)
    const again = await manager.open({ ...drawer, viewId: 'after-clear' })
    expect(again.data).not.toContain('line-10059')
    processes[0].output('ending')
    processes[0].exit(0)
    await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ exitCode: 0 }))
    expect(events.at(-2)).toMatchObject({ data: 'ending' })
    expect(manager.hasActiveForPath(cwd)).toBe(false)
    term.dispose()
    manager.dispose()
  })
})
