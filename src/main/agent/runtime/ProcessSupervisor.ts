import { execFile, type ChildProcess } from 'node:child_process'

export interface RuntimeProcessInfo {
  pid: number
  kind: 'shell' | 'task' | 'mcp'
  sessionId?: string
  taskId?: string
  serverName?: string
}
export type RuntimeProcessEvent = { type: 'spawn' | 'exit'; process: RuntimeProcessInfo }
type Registration = { info: RuntimeProcessInfo; terminate: () => Promise<void> }
const processes = new Map<number, Registration>()
const observers = new Set<(event: RuntimeProcessEvent) => void>()

function emit(event: RuntimeProcessEvent): void {
  for (const observer of observers) {
    try { observer(event) } catch { /* process cleanup must survive observer failure */ }
  }
}

export function subscribeRuntimeProcesses(observer: (event: RuntimeProcessEvent) => void): () => void {
  observers.add(observer)
  for (const registration of processes.values()) observer({ type: 'spawn', process: registration.info })
  return () => { observers.delete(observer) }
}

export function getRuntimeProcesses(): RuntimeProcessInfo[] {
  return [...processes.values()].map(({ info }) => ({ ...info }))
}

export function registerRuntimeProcess(pid: number, metadata: Omit<RuntimeProcessInfo, 'pid'>, terminate?: () => Promise<void>): () => void {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Invalid runtime process PID')
  const registration = { info: { pid, ...metadata }, terminate: terminate ?? (() => terminateProcessTree(pid)) }
  processes.set(pid, registration)
  emit({ type: 'spawn', process: registration.info })
  return () => {
    if (processes.get(pid) !== registration) return
    processes.delete(pid)
    emit({ type: 'exit', process: registration.info })
  }
}

function runFile(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => execFile(file, args, { windowsHide: true, timeout: 5000 }, (error, stdout) => error ? reject(error) : resolve(stdout)))
}

/** Kill descendants before their parent. Windows taskkill /T includes shell grandchildren. */
export async function terminateProcessTree(pid: number): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return
  if (process.platform === 'win32') {
    await runFile('taskkill.exe', ['/PID', String(pid), '/T', '/F']).catch(() => undefined)
    return
  }
  const rows = await runFile('ps', ['-eo', 'pid=,ppid=']).catch(() => '')
  const children = new Map<number, number[]>()
  for (const row of rows.split('\n')) {
    const [child, parent] = row.trim().split(/\s+/).map(Number)
    if (child > 0 && parent > 0) children.set(parent, [...(children.get(parent) ?? []), child])
  }
  const visited = new Set<number>()
  function killTree(target: number): void {
    if (visited.has(target) || target === process.pid) return
    visited.add(target)
    for (const child of children.get(target) ?? []) killTree(child)
    try { process.kill(target, 'SIGKILL') } catch { /* already exited */ }
  }
  killTree(pid)
}

export function registerChildProcess(child: ChildProcess, metadata: Omit<RuntimeProcessInfo, 'pid'>): void {
  let unregister: (() => void) | undefined
  const register = () => {
    if (child.pid && !unregister) unregister = registerRuntimeProcess(child.pid, metadata)
  }
  register()
  child.once('spawn', register)
  child.once('exit', () => unregister?.())
  child.once('error', () => { if (!child.pid) unregister?.() })
}

export async function closeRuntimeProcesses(sessionId?: string): Promise<void> {
  const owned = [...processes.values()].filter(({ info }) => sessionId === undefined || info.sessionId === sessionId)
  await Promise.allSettled(owned.map(({ terminate }) => terminate()))
  for (const registration of owned) {
    if (processes.get(registration.info.pid) !== registration) continue
    processes.delete(registration.info.pid)
    emit({ type: 'exit', process: registration.info })
  }
}
