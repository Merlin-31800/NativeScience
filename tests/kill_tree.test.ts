import { describe, expect, it } from 'bun:test'
import { killProcessTree, type ExecFileFn } from '../src/main/host/killTree'

/**
 * P2 回归(审查发现):Windows 清理链上 ConvertTo-Json 对单进程返回"对象"而非数组,
 * 旧实现 for...of 直接 TypeError → cleanup promise 未处理拒绝 → 宿主重启链断裂。
 * 契约:killProcessTree 任何情况下都不 reject;能杀到的进程尽力杀。
 */

function trackingExec(calls: Array<{ file: string; args: string[] }>, behavior: (file: string) => { error: Error | null; stdout: string } | 'throw'): ExecFileFn {
  return (file, args, _options, callback) => {
    calls.push({ file, args })
    const result = behavior(file)
    if (result === 'throw') throw new Error('exec exploded')
    queueMicrotask(() => callback(result.error, result.stdout))
  }
}

describe('killProcessTree — never rejects, best-effort kill', () => {
  it('win32: single-object JSON from ConvertTo-Json is tolerated (old code threw TypeError)', async () => {
    const calls: Array<{ file: string; args: string[] }> = []
    const exec = trackingExec(calls, file =>
      file === 'powershell.exe'
        ? { error: null, stdout: JSON.stringify({ ProcessId: 4242, ParentProcessId: 1 }) } // 单对象,非数组
        : { error: null, stdout: '' }
    )
    await expect(killProcessTree(4242, { platform: 'win32', execFile: exec })).resolves.toBeUndefined()
    expect(calls.some(call => call.file === 'taskkill' && call.args.includes('4242'))).toBe(true)
  })

  it('win32: powershell failure still resolves and falls back to a direct taskkill on the pid', async () => {
    const calls: Array<{ file: string; args: string[] }> = []
    const exec = trackingExec(calls, file =>
      file === 'powershell.exe' ? { error: new Error('PS locked') as any, stdout: '' } : { error: null, stdout: '' }
    )
    await expect(killProcessTree(777, { platform: 'win32', execFile: exec })).resolves.toBeUndefined()
    expect(calls.some(call => call.file === 'taskkill' && call.args.includes('777'))).toBe(true)
  })

  it('posix: resolves even when tree-kill reports an error (already-dead pid)', async () => {
    await expect(killProcessTree(123, {
      platform: 'linux',
      treeKillImpl: (_pid, _signal, callback) => queueMicrotask(() => callback(new Error('ESRCH')))
    } as any)).resolves.toBeUndefined()
  })

  it('a synchronously throwing exec still never rejects', async () => {
    const exec = trackingExec([], () => 'throw')
    await expect(killProcessTree(1, { platform: 'win32', execFile: exec })).resolves.toBeUndefined()
  })
})
