import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveCatsHostScriptPath } from '../../src/main/cats/catsHostScriptPath'

const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
const readRepo = (rel: string): string => readFileSync(path.join(repoRoot, rel), 'utf8')

describe('Cats host script path (dev vs Electron packaged resources)', () => {
  it('uses appPath/sidecar/cats_host.py in development', () => {
    const appPath = path.join(repoRoot, 'dev-app')
    const resourcesPath = path.join(repoRoot, 'dev-resources')
    expect(
      resolveCatsHostScriptPath({
        isPackaged: false,
        appPath,
        resourcesPath,
      })
    ).toBe(path.join(appPath, 'sidecar', 'cats_host.py'))
  })

  it('uses resourcesPath/sidecar/cats_host.py when packaged instead of app.asar', () => {
    const resourcesPath = path.join(repoRoot, 'release', 'win-unpacked', 'resources')
    const appPath = path.join(resourcesPath, 'app.asar')
    const resolved = resolveCatsHostScriptPath({
      isPackaged: true,
      appPath,
      resourcesPath,
    })
    expect(resolved).toBe(path.join(resourcesPath, 'sidecar', 'cats_host.py'))
    expect(resolved).not.toContain('app.asar')
  })

  it('keeps explicit CATS_HOST_SCRIPT override in dev and packaged modes', () => {
    const override = path.join(repoRoot, 'custom', 'cats_host.py')
    for (const isPackaged of [false, true]) {
      expect(
        resolveCatsHostScriptPath({
          envScript: override,
          isPackaged,
          appPath: path.join(repoRoot, 'dev-app'),
          resourcesPath: path.join(repoRoot, 'resources'),
        })
      ).toBe(override)
    }
  })

  it('falls back to the default path when CATS_HOST_SCRIPT is empty', () => {
    const appPath = path.join(repoRoot, 'dev-app')
    expect(
      resolveCatsHostScriptPath({
        envScript: '',
        isPackaged: false,
        appPath,
        resourcesPath: path.join(repoRoot, 'resources'),
      })
    ).toBe(path.join(appPath, 'sidecar', 'cats_host.py'))
  })

  it('stages sidecar/cats_host.py as an electron-builder extraResource', () => {
    const pkg = JSON.parse(readRepo('package.json')) as {
      build?: { extraResources?: Array<{ from?: string; to?: string }> }
    }
    const extraResources = pkg.build?.extraResources ?? []
    expect(extraResources).toContainEqual({
      from: 'sidecar/cats_host.py',
      to: 'sidecar/cats_host.py',
    })
    expect(existsSync(path.join(repoRoot, 'sidecar', 'cats_host.py'))).toBe(true)
  })

  it('wires index.ts through resolveCatsRuntimePaths with Electron packaged fields (B-INDEX-W6-FOLLOWUP)', () => {
    const source = readRepo('src/main/index.ts')
    expect(source).toContain("import { resolveCatsRuntimePaths } from './cats/catsRuntimePaths'")
    expect(source).not.toContain("import { resolveCatsHostScriptPath } from './cats/catsHostScriptPath'")
    expect(source).toContain('const catsRuntimePaths = resolveCatsRuntimePaths({')
    expect(source).toContain('env: process.env,')
    expect(source).toContain('isPackaged: app.isPackaged,')
    expect(source).toContain('resourcesPath: process.resourcesPath,')
    expect(source).toContain('appPath: app.getAppPath(),')
    // All three resolved paths are passed explicitly into the sidecar manager.
    const sidecarCall = source.slice(
      source.indexOf('const catsRuntimePaths = resolveCatsRuntimePaths({'),
      source.indexOf('agentHostRunner: catsAgentHostRunner')
    )
    expect(sidecarCall).toContain('new CatsSidecarManager({')
    expect(sidecarCall).toContain('scriptPath: catsRuntimePaths.scriptPath,')
    expect(sidecarCall).toContain('catsRepoPath: catsRuntimePaths.catsRepoPath,')
    expect(sidecarCall).toContain('pythonPath: catsRuntimePaths.pythonPath,')
    expect(source).not.toContain('catsRepoPath: process.env.CATS_REPO_PATH || undefined')
    expect(source).not.toContain(
      "process.env.CATS_HOST_SCRIPT || join(app.getAppPath(), 'sidecar', 'cats_host.py')"
    )
  })
})