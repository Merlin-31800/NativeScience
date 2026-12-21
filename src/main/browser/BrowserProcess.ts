import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process'
import { access, mkdir, readFile, rm } from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { killProcessTree } from '../host/killTree'

export type BrowserExecutableExists = (file: string) => Promise<boolean>
export type BrowserSpawnFn = (
  command: string,
  args: string[],
  options: { stdio: 'ignore'; windowsHide: boolean; env?: NodeJS.ProcessEnv }
) => ChildProcess

export interface FindBrowserOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  exists?: BrowserExecutableExists
}

export function browserCandidates(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string[] {
  if (platform === 'win32') {
    const programFiles = env.ProgramFiles ?? 'C:\\Program Files'
    const programFilesX86 = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
    const localAppData = env.LOCALAPPDATA ?? ''
    return [
      path.win32.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.win32.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ...(localAppData ? [path.win32.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe')] : []),
      path.win32.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.win32.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    ]
  }
  if (platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ]
  }
  return ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge']
}

export async function findBrowserExecutable(options: FindBrowserOptions = {}): Promise<string> {
  const exists: BrowserExecutableExists =
    options.exists ??
    (async (file) => {
      try {
        await access(file)
        return true
      } catch {
        return false
      }
    })

  for (const candidate of browserCandidates(options.platform, options.env)) {
    if (await exists(candidate)) return candidate
  }
  throw new Error('No Chrome or Edge installation found')
}

export interface ChromeArgsOptions {
  profileDir: string
  proxyPort?: number
  windowSize?: string
}

export function buildChromeArgs(options: ChromeArgsOptions): string[] {
  const args = [
    '--headless=new',
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${options.profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-sync',
    '--disable-background-networking',
    `--window-size=${options.windowSize ?? '1280,800'}`,
  ]
  if (options.proxyPort !== undefined) {
    args.push(`--proxy-server=http://127.0.0.1:${options.proxyPort}`)
  }
  args.push('about:blank')
  return args
}

export interface StartedBrowser {
  cdpUrl: string
  port: number
}

export interface BrowserProcessOptions {
  executable?: string
  profileDir: string
  proxyPort?: number
  spawn?: BrowserSpawnFn
  readFile?: (file: string) => Promise<string>
  exists?: BrowserExecutableExists
  mkdir?: (dir: string) => Promise<void>
  removeFile?: (file: string) => Promise<void>
  probeCdp?: (port: number, timeoutMs: number) => Promise<boolean>
  killTree?: (pid: number) => Promise<void>
  portTimeoutMs?: number
  pollMs?: number
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function probeCdpPort(port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const request = http.get(
      { host: '127.0.0.1', port, path: '/json/version', timeout: timeoutMs },
      (response) => {
        response.resume()
        resolve(response.statusCode === 200)
      }
    )
    request.on('timeout', () => {
      request.destroy()
      resolve(false)
    })
    request.on('error', () => resolve(false))
  })
}

export class BrowserProcess {
  private child: ChildProcess | undefined
  private readonly spawnFn: BrowserSpawnFn
  private readonly readFileFn: (file: string) => Promise<string>
  private readonly mkdirFn: (dir: string) => Promise<void>
  private readonly removeFileFn: (file: string) => Promise<void>
  private readonly probeCdpFn: (port: number, timeoutMs: number) => Promise<boolean>
  private readonly killTreeFn: (pid: number) => Promise<void>
  private readonly portTimeoutMs: number
  private readonly pollMs: number

  constructor(private readonly options: BrowserProcessOptions) {
    this.spawnFn = options.spawn ?? (nodeSpawn as unknown as BrowserSpawnFn)
    this.readFileFn = options.readFile ?? ((file) => readFile(file, 'utf8'))
    this.mkdirFn = options.mkdir ?? (async (dir) => { await mkdir(dir, { recursive: true }) })
    this.removeFileFn = options.removeFile ?? ((file) => rm(file, { force: true }))
    this.probeCdpFn = options.probeCdp ?? probeCdpPort
    this.killTreeFn = options.killTree ?? killProcessTree
    this.portTimeoutMs = options.portTimeoutMs ?? 25_000
    this.pollMs = options.pollMs ?? 100
  }

  async start(): Promise<StartedBrowser> {
    const executable = this.options.executable ?? (await findBrowserExecutable({ exists: this.options.exists }))
    await this.mkdirFn(this.options.profileDir)
    // A previous Chrome may have left its port behind; reading it before the
    // new process binds would pin the host to a dead endpoint.
    const portFile = path.join(this.options.profileDir, 'DevToolsActivePort')
    await this.removeFileFn(portFile).catch(() => undefined)
    this.child = this.spawnFn(
      executable,
      buildChromeArgs({ profileDir: this.options.profileDir, proxyPort: this.options.proxyPort }),
      { stdio: 'ignore', windowsHide: true }
    )
    const port = await this.waitForPort(portFile)
    await this.waitForCdp(port)
    return { cdpUrl: `http://127.0.0.1:${port}`, port }
  }

  isAlive(): boolean {
    return this.child !== undefined && this.child.exitCode === null && !this.child.killed
  }

  async stop(): Promise<void> {
    const pid = this.child?.pid
    this.child = undefined
    if (pid) await this.killTreeFn(pid)
  }

  private async waitForPort(file: string): Promise<number> {
    const deadline = Date.now() + this.portTimeoutMs
    while (Date.now() < deadline) {
      try {
        const text = await this.readFileFn(file)
        const first = text.split(/\r?\n/)[0]?.trim() ?? ''
        if (/^\d+$/.test(first)) return Number(first)
      } catch {
        // Chrome writes the file after it binds; retry until the deadline.
      }
      await sleep(this.pollMs)
    }
    throw new Error(`DevToolsActivePort did not appear within ${this.portTimeoutMs}ms`)
  }

  private async waitForCdp(port: number): Promise<void> {
    const deadline = Date.now() + this.portTimeoutMs
    while (Date.now() < deadline) {
      if (await this.probeCdpFn(port, 1000)) return
      await sleep(this.pollMs)
    }
    throw new Error(`CDP endpoint did not respond on port ${port} within ${this.portTimeoutMs}ms`)
  }
}
