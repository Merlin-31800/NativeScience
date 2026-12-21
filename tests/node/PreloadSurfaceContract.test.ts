import { describe, expect, it } from 'vitest'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT_URL = new URL('../../', import.meta.url)
const SRC_ROOT = fileURLToPath(new URL('../../src/', import.meta.url))

function readRepoFile(relativePath: string): string {
  return readFileSync(new URL(relativePath, REPO_ROOT_URL), 'utf8')
}

function sliceBetween(source: string, startNeedle: string, endNeedle: string): string {
  const start = source.indexOf(startNeedle)
  expect(start).toBeGreaterThanOrEqual(0)
  const end = source.indexOf(endNeedle, start)
  expect(end).toBeGreaterThan(start)
  return source.slice(start, end)
}

function collectSourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) collectSourceFiles(full, out)
    else if (/\.(ts|tsx|js|mjs|cjs)$/.test(name)) out.push(full)
  }
  return out
}

const CATS_BRIDGE_KEYS = [
  'cats',
  'catsMeta',
  'catsRelay',
  'catsApproval',
  'catsAutomation',
  'catsWorktree',
] as const

describe('B-09: preload declaration surface is single-sourced', () => {
  it('removes the stale declaration-only src/preload/index.d.ts shadow file', () => {
    expect(existsSync(fileURLToPath(new URL('src/preload/index.d.ts', REPO_ROOT_URL)))).toBe(false)
    expect(
      readdirSync(fileURLToPath(new URL('src/preload/', REPO_ROOT_URL))).filter(name => name.endsWith('.d.ts'))
    ).toEqual([])
  })

  it('implements all six Cats bridge properties on the single IElectronAPI preload object', () => {
    const preloadSource = readRepoFile('src/preload/index.ts')
    const apiBlock = sliceBetween(preloadSource, 'const api: IElectronAPI = {', '\nconst docsApi = {')
    for (const key of CATS_BRIDGE_KEYS) {
      expect(apiBlock).toMatch(new RegExp(`^\\s{2}${key}:\\s*\\{`, 'm'))
    }
  })

  it('maintains the Cats IElectronAPI module augmentation only in shared/catsBridgeTypes.ts', () => {
    const bridgeTypes = readRepoFile('src/shared/catsBridgeTypes.ts')
    const augmentBlock = sliceBetween(bridgeTypes, "declare module './types' {", '\n}')
    expect(augmentBlock).toContain('cats?: CatsBridge')
    expect(augmentBlock).toContain('catsMeta?: CatsMetaBridge')
    expect(augmentBlock).toContain('catsRelay?: CatsRelayBridgeWithEvents')
    expect(augmentBlock).toContain('catsApproval?: CatsApprovalBridgeApi')
    expect(augmentBlock).toContain('catsAutomation?: CatsAutomationBridgeApi')
    expect(augmentBlock).toContain('catsWorktree?: CatsWorktreeBridgeApi')

    const preloadSource = readRepoFile('src/preload/index.ts')
    expect(preloadSource).not.toContain("declare module '../shared/types'")
    expect(preloadSource).not.toContain("declare module './types'")
  })
})

describe('B-12: preload cancellation surface has a single abort(sessionId?) entry', () => {
  it('preload exposes abort(sessionId?) and no legacy no-arg duplicate', () => {
    const preloadSource = readRepoFile('src/preload/index.ts')
    const apiBlock = sliceBetween(preloadSource, 'const api: IElectronAPI = {', '\nconst docsApi = {')
    expect(apiBlock).not.toContain('abortAgent')
    expect(apiBlock.match(/^\s{2}abort:/gm) ?? []).toHaveLength(1)
    expect(apiBlock).toMatch(/^\s{2}abort:\s*\(sessionId\?:\s*string\)\s*=>\s*\{/m)
    expect(apiBlock).toContain("ipcRenderer.invoke('agent:abort', sessionId)")
  })

  it('IElectronAPI declares abort as a required field and no longer declares the legacy field', () => {
    const typesSource = readRepoFile('src/shared/types.ts')
    const apiInterface = sliceBetween(typesSource, 'export interface IElectronAPI {', '\n}\n\ndeclare global')
    expect(apiInterface).not.toContain('abortAgent')
    expect(apiInterface).toMatch(/^\s{2}abort:\s*\(sessionId\?:\s*string\)\s*=>\s*Promise<void>/m)
    expect(apiInterface).not.toMatch(/^\s{2}abort\?:/m)
  })

  it('corpus script calls abort() and preserves its catch handling', () => {
    const script = readRepoFile('scripts/ai-browser-corpus-run.mjs')
    expect(script).not.toContain('abortAgent')
    expect(script).toContain('window.electronAPI.abort()')
    expect(script).toContain("window.electronAPI.abort()).catch(() => undefined)")
  })

  it('contains no legacy cancellation symbol in production src files', () => {
    const legacySymbol = ['abort', 'Agent'].join('')
    const offenders = collectSourceFiles(SRC_ROOT)
      .filter(file => readFileSync(file, 'utf8').includes(legacySymbol))
      .map(file => relative(SRC_ROOT, file))
    expect(offenders).toEqual([])
  })
})

describe('Wave 6A B-PRELOAD-UI: cats tidy / memory / host / permission bridge surface', () => {
  it('extends the existing preload cats bridge with tidy, memory, host and setCatPermissionMode', () => {
    const preloadSource = readRepoFile('src/preload/index.ts')
    const apiBlock = sliceBetween(preloadSource, 'const api: IElectronAPI = {', '\nconst docsApi = {')
    const catsBlock = sliceBetween(apiBlock, '  cats: {', '\n  catsWorktree: {')

    // Existing cats bridge contract stays intact.
    expect(catsBlock).toContain("ipcRenderer.invoke('cats:status')")
    expect(catsBlock).toContain("ipcRenderer.invoke('cats:ensure-started')")
    expect(catsBlock).toContain("ipcRenderer.invoke('cats:request', req)")
    expect(catsBlock).toContain("ipcRenderer.invoke('cats:sse-open', params)")
    expect(catsBlock).toContain("ipcRenderer.on('cats:sse-event', handler)")

    // New sub-bridges live under cats (never a new top-level preload surface).
    expect(catsBlock).toMatch(/^\s{4}tidy:\s*\{/m)
    expect(catsBlock).toMatch(/^\s{4}memory:\s*\{/m)
    expect(catsBlock).toMatch(/^\s{4}host:\s*\{/m)
    expect(catsBlock).toContain("ipcRenderer.invoke('cats-tidy:get', catId, limit)")
    expect(catsBlock).toContain("ipcRenderer.invoke('cats-tidy:runs', catId, limit)")
    expect(catsBlock).toContain("ipcRenderer.invoke('cats-tidy:now', catId, payload)")
    expect(catsBlock).toContain("ipcRenderer.invoke('cats-tidy:undo', catId, payload)")
    expect(catsBlock).toContain("ipcRenderer.invoke('cats-memory:history', catId, limit)")
    expect(catsBlock).toContain("ipcRenderer.invoke('cats-memory:undo', catId, payload)")
    expect(catsBlock).toContain("ipcRenderer.invoke('cats-host:status')")
    expect(catsBlock).toContain("ipcRenderer.on('cats-host:status-changed', handler)")
    expect(catsBlock).toContain("ipcRenderer.removeListener('cats-host:status-changed', handler)")
    expect(catsBlock).toContain("ipcRenderer.invoke('cats-meta:set-cat-permission-mode', catId, permissionMode)")

    // Still exactly one top-level cats entry; the new surface does not add
    // competing top-level bridge objects.
    expect(apiBlock.match(/^\s{2}cats:\s*\{/gm) ?? []).toHaveLength(1)
  })

  it('declares the new sub-bridge types in shared/catsBridgeTypes.ts as the single source', () => {
    const sharedSource = readRepoFile('src/shared/catsBridgeTypes.ts')
    expect(sharedSource).toContain('export interface CatsTidyBridge')
    expect(sharedSource).toContain('export interface CatsMemoryBridge')
    expect(sharedSource).toContain('export interface CatsHostBridge')
    expect(sharedSource).toContain('export interface CatsHostRuntimeStatus')
    expect(sharedSource).toContain('export interface CatsHostPassthroughEnvelope')
    expect(sharedSource).toContain('export interface CatsSetCatPermissionModeResult')
    expect(sharedSource).toMatch(/^\s{2}tidy:\s*CatsTidyBridge$/m)
    expect(sharedSource).toMatch(/^\s{2}memory:\s*CatsMemoryBridge$/m)
    expect(sharedSource).toMatch(/^\s{2}host:\s*CatsHostBridge$/m)
    expect(sharedSource).toMatch(/^\s{2}setCatPermissionMode:/m)
  })

  it('keeps renderer-side channel names behind the preload bridge', () => {
    const rendererApi = readRepoFile('src/renderer/src/services/catsApi.ts')
    expect(rendererApi).toContain('export const catsTidyApi')
    expect(rendererApi).toContain('export const catsMemoryApi')
    expect(rendererApi).toContain('export const catsHostApi')
    expect(rendererApi).not.toContain('cats-tidy:now')
    expect(rendererApi).not.toContain('cats-memory:history')
    expect(rendererApi).not.toContain('cats-host:status')
    expect(rendererApi).not.toContain('cats-meta:set-cat-permission-mode')
    expect(rendererApi).not.toContain('ipcRenderer')
  })
})