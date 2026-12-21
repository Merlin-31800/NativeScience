import { execFile } from 'node:child_process'
import treeKill from 'tree-kill'

/**
 * Best-effort process-tree kill that NEVER rejects — a rejection here used to
 * sever the host crash-restart chain via an unhandled cleanup promise.
 * Windows keeps the CIM-enhanced walk (a crashed UtilityProcess can already
 * have reaped the root shell while its grandchildren still carry the parent
 * PID, which plain `taskkill /T` misses); POSIX uses the tree-kill package,
 * matching upstream cc-haha (ShellCommand.ts:350-358, managedRuntime.ts:126-146).
 */

export type ExecFileFn = (
  file: string,
  args: string[],
  options: { windowsHide: boolean; timeout: number },
  callback: (error: NodeJS.ErrnoException | null, stdout: string) => void
) => void

type TreeKillFn = (pid: number, signal: string, callback: (error?: Error | null) => void) => void

export interface KillTreeOptions {
  platform?: NodeJS.Platform
  execFile?: ExecFileFn
  treeKillImpl?: TreeKillFn
}

export async function killProcessTree(pid: number, options: KillTreeOptions = {}): Promise<void> {
  const platform = options.platform ?? process.platform
  const exec = options.execFile ?? execFile
  try {
    if (platform === 'win32') {
      const rows = await new Promise<Array<{ ProcessId: number; ParentProcessId: number }>>(resolve => {
        exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId | ConvertTo-Json -Compress'], { windowsHide: true, timeout: 5000 }, (error, stdout) => {
          try {
            if (error) return resolve([])
            const parsed = JSON.parse(stdout)
            // ConvertTo-Json emits a bare object (not an array) when exactly
            // one process matches — the old code iterated it and threw.
            resolve(Array.isArray(parsed) ? parsed : [parsed])
          } catch { resolve([]) }
        })
      })
      const owned: number[] = []
      const seen = new Set<number>()
      const visit = (parent: number) => {
        if (seen.has(parent) || parent === process.pid) return
        seen.add(parent)
        for (const row of rows) if (row.ParentProcessId === parent) visit(row.ProcessId)
        owned.push(parent)
      }
      visit(pid)
      await Promise.all(owned.map(target => new Promise<void>(resolve => {
        exec('taskkill', ['/pid', String(target), '/t', '/f'], { windowsHide: true, timeout: 5000 }, () => resolve())
      })))
      return
    }
    const kill = options.treeKillImpl ?? ((id, signal, callback) => treeKill(id, signal, callback))
    await new Promise<void>(resolve => kill(pid, 'SIGKILL', () => resolve()))
  } catch {
    // Cleanup must stay non-fatal no matter what the platform helpers throw.
  }
}
