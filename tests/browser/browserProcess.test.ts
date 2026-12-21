import { describe, expect, it } from 'bun:test'
import { BrowserProcess, buildChromeArgs, findBrowserExecutable } from '../../src/main/browser/BrowserProcess'

describe('BrowserProcess', () => {
  it('builds headless args with profile, proxy and about:blank', () => {
    const args = buildChromeArgs({ profileDir: 'C:\\tmp\\profile', proxyPort: 8123 })
    expect(args).toContain('--headless=new')
    expect(args).toContain('--remote-debugging-port=0')
    expect(args).toContain('--remote-debugging-address=127.0.0.1')
    expect(args).toContain('--user-data-dir=C:\\tmp\\profile')
    expect(args).toContain('--proxy-server=http://127.0.0.1:8123')
    expect(args[args.length - 1]).toBe('about:blank')
  })

  it('finds Edge when Chrome is absent', async () => {
    const env = {
      ProgramFiles: 'C:\\PF',
      'ProgramFiles(x86)': 'C:\\PF86',
      LOCALAPPDATA: 'C:\\LA',
    }
    const edge = 'C:\\PF86\\Microsoft\\Edge\\Application\\msedge.exe'
    const found = await findBrowserExecutable({
      platform: 'win32',
      env,
      exists: async (file) => file === edge,
    })
    expect(found).toBe(edge)
  })

  it('throws when no supported browser exists', async () => {
    await expect(
      findBrowserExecutable({ platform: 'win32', env: {}, exists: async () => false })
    ).rejects.toThrow('No Chrome or Edge installation found')
  })

  it('starts, reads DevToolsActivePort and kills the tree on stop', async () => {
    let killed = 0
    const fakeChild = { pid: 123, exitCode: null, killed: false } as any
    const process = new BrowserProcess({
      executable: 'C:\\chrome.exe',
      profileDir: 'C:\\tmp\\profile',
      spawn: () => fakeChild,
      readFile: async () => '9222\n/devtools/browser/abc\n',
      mkdir: async () => undefined,
      probeCdp: async () => true,
      killTree: async (pid) => {
        killed = pid
      },
      portTimeoutMs: 100,
      pollMs: 1,
    })

    const started = await process.start()
    expect(started).toEqual({ cdpUrl: 'http://127.0.0.1:9222', port: 9222 })
    expect(process.isAlive()).toBe(true)

    await process.stop()
    expect(killed).toBe(123)
    expect(process.isAlive()).toBe(false)
  })

  it('removes a stale DevToolsActivePort before spawning Chrome', async () => {
    const removed: string[] = []
    const process = new BrowserProcess({
      executable: 'C:\\chrome.exe',
      profileDir: 'C:\\tmp\\profile',
      spawn: () => ({ pid: 1, exitCode: null, killed: false }) as any,
      readFile: async () => '9222\n/devtools/browser/abc\n',
      mkdir: async () => undefined,
      removeFile: async (file) => {
        removed.push(file)
      },
      probeCdp: async () => true,
      killTree: async () => undefined,
      portTimeoutMs: 100,
      pollMs: 1,
    })

    await process.start()
    expect(removed).toHaveLength(1)
    expect(removed[0]).toContain('DevToolsActivePort')
  })

  it('fails when Chrome writes a port but its CDP endpoint never answers', async () => {
    const process = new BrowserProcess({
      executable: 'C:\\chrome.exe',
      profileDir: 'C:\\tmp\\profile',
      spawn: () => ({ pid: 1, exitCode: null, killed: false }) as any,
      readFile: async () => '9222\n/devtools/browser/abc\n',
      mkdir: async () => undefined,
      removeFile: async () => undefined,
      probeCdp: async () => false,
      killTree: async () => undefined,
      portTimeoutMs: 150,
      pollMs: 5,
    })

    await expect(process.start()).rejects.toThrow('CDP endpoint did not respond')
  })

  it('retries until DevToolsActivePort appears', async () => {
    let calls = 0
    const process = new BrowserProcess({
      executable: 'C:\\chrome.exe',
      profileDir: 'C:\\tmp\\profile',
      spawn: () => ({ pid: 1, exitCode: null, killed: false }) as any,
      readFile: async () => {
        calls += 1
        if (calls < 3) throw new Error('not yet')
        return '9333\n/devtools/browser/abc\n'
      },
      mkdir: async () => undefined,
      removeFile: async () => undefined,
      probeCdp: async () => true,
      killTree: async () => undefined,
      portTimeoutMs: 500,
      pollMs: 1,
    })

    const started = await process.start()
    expect(started.port).toBe(9333)
    expect(calls).toBeGreaterThanOrEqual(3)
  })
})
