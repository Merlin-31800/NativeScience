import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  resolveCatsRuntimePaths,
  type CatsRuntimePathOptions,
} from '../../src/main/cats/catsRuntimePaths'
import { CatsSidecarManager } from '../../src/main/cats/CatsSidecarManager'

const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
const readRepo = (rel: string): string => fs.readFileSync(path.join(repoRoot, rel), 'utf8')

function touch(file: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, 'stub')
  return file
}

describe('resolveCatsRuntimePaths (pure dev/packaged runtime path resolution)', () => {
  let tempRoot: string

  beforeEach(() => {
    const baseTmp = process.env.TEMP || process.env.TMP || os.tmpdir()
    tempRoot = fs.mkdtempSync(path.join(baseTmp, 'cats-runtime-paths-test-'))
  })

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })

  function baseOptions(overrides: Partial<CatsRuntimePathOptions> = {}): CatsRuntimePathOptions {
    return {
      env: {},
      isPackaged: false,
      resourcesPath: path.join(tempRoot, 'resources'),
      appPath: path.join(tempRoot, 'app'),
      devDefaultRepoPath: path.join(tempRoot, 'dev-repo'),
      ...overrides,
    }
  }

  it('prefers CATS_HOST_SCRIPT / CATS_REPO_PATH / CATS_PYTHON env overrides in packaged and dev modes', () => {
    const resourcesPath = path.join(tempRoot, 'resources')
    touch(path.join(resourcesPath, 'cats-runtime', 'python', 'python.exe'))
    const envRepo = touch(path.join(tempRoot, 'env-repo', '.venv', 'Scripts', 'python.exe'))
    const envRepoRoot = path.join(tempRoot, 'env-repo')
    const envPython = path.join(tempRoot, 'custom-python', 'python.exe')
    const envScript = path.join(tempRoot, 'custom', 'cats_host.py')

    for (const isPackaged of [false, true]) {
      const resolved = resolveCatsRuntimePaths(
        baseOptions({
          isPackaged,
          resourcesPath,
          env: {
            CATS_HOST_SCRIPT: envScript,
            CATS_REPO_PATH: envRepoRoot,
            CATS_PYTHON: envPython,
          },
        })
      )
      expect(resolved).toEqual({
        catsRepoPath: envRepoRoot,
        pythonPath: envPython,
        scriptPath: envScript,
        source: 'env',
      })
      // CATS_PYTHON wins even when CATS_REPO_PATH has no python at all.
      const thinEnv = resolveCatsRuntimePaths(
        baseOptions({
          isPackaged,
          env: { CATS_PYTHON: envPython },
        })
      )
      expect(thinEnv.pythonPath).toBe(envPython)
      expect(thinEnv.catsRepoPath).toBe(
        isPackaged ? path.join(resourcesPath, 'cats-runtime') : path.join(tempRoot, 'dev-repo')
      )
      expect(thinEnv.source).toBe('env')
    }
    // env CATS_REPO_PATH with its own venv is honored and labelled env.
    const envRepoResolved = resolveCatsRuntimePaths(
      baseOptions({ isPackaged: true, resourcesPath, env: { CATS_REPO_PATH: envRepoRoot } })
    )
    expect(envRepoResolved.catsRepoPath).toBe(envRepoRoot)
    expect(envRepoResolved.pythonPath).toBe(envRepo)
    expect(envRepoResolved.source).toBe('env')
  })

  it('resolves packaged staged runtime under resourcesPath/cats-runtime (never app.asar)', () => {
    const resourcesPath = path.join(tempRoot, 'resources')
    const stagedPython = touch(path.join(resourcesPath, 'cats-runtime', 'python', 'python.exe'))
    const appPath = path.join(resourcesPath, 'app.asar')

    const resolved = resolveCatsRuntimePaths(baseOptions({ isPackaged: true, resourcesPath, appPath }))
    expect(resolved).toEqual({
      catsRepoPath: path.join(resourcesPath, 'cats-runtime'),
      pythonPath: stagedPython,
      scriptPath: path.join(resourcesPath, 'sidecar', 'cats_host.py'),
      source: 'packaged',
    })
    expect(resolved.scriptPath).not.toContain('app.asar')
    expect(resolved.pythonPath).not.toContain('app.asar')
  })

  it('marks source=missing with a platform-derived expected python path when nothing exists', () => {
    const resourcesPath = path.join(tempRoot, 'resources-empty')
    const resolved = resolveCatsRuntimePaths(
      baseOptions({ isPackaged: true, resourcesPath, appPath: path.join(resourcesPath, 'app.asar') })
    )
    const stagedRoot = path.join(resourcesPath, 'cats-runtime')
    expect(resolved.catsRepoPath).toBe(stagedRoot)
    expect(resolved.pythonPath).toBe(
      process.platform === 'win32'
        ? path.join(stagedRoot, 'python', 'python.exe')
        : path.join(stagedRoot, 'python', 'python')
    )
    expect(resolved.scriptPath).toBe(path.join(resourcesPath, 'sidecar', 'cats_host.py'))
    expect(resolved.source).toBe('missing')

    const devResolved = resolveCatsRuntimePaths(baseOptions({ isPackaged: false }))
    const devRepo = path.join(tempRoot, 'dev-repo')
    expect(devResolved.catsRepoPath).toBe(devRepo)
    expect(devResolved.pythonPath).toBe(
      process.platform === 'win32'
        ? path.join(devRepo, '.venv', 'Scripts', 'python.exe')
        : path.join(devRepo, '.venv', 'bin', 'python')
    )
    expect(devResolved.scriptPath).toBe(path.join(tempRoot, 'app', 'sidecar', 'cats_host.py'))
    expect(devResolved.source).toBe('missing')
  })

  it('resolves the dev layout: appPath script, devDefaultRepoPath, .venv python (source=dev)', () => {
    const devRepo = path.join(tempRoot, 'dev-repo')
    const venvPython = touch(path.join(devRepo, '.venv', 'Scripts', 'python.exe'))
    // A staged python under resources must NOT steal precedence from the dev venv.
    const resourcesPath = path.join(tempRoot, 'resources')
    touch(path.join(resourcesPath, 'cats-runtime', 'python', 'python.exe'))

    const resolved = resolveCatsRuntimePaths(baseOptions({ isPackaged: false, devDefaultRepoPath: devRepo }))
    expect(resolved).toEqual({
      catsRepoPath: devRepo,
      pythonPath: venvPython,
      scriptPath: path.join(tempRoot, 'app', 'sidecar', 'cats_host.py'),
      source: 'dev',
    })
  })

  it('falls back to resourcesPath/cats-runtime/python when dev repo has no venv (source=packaged)', () => {
    const resourcesPath = path.join(tempRoot, 'resources')
    const stagedPython = touch(path.join(resourcesPath, 'cats-runtime', 'python', 'python.exe'))
    const resolved = resolveCatsRuntimePaths(
      baseOptions({ isPackaged: false, resourcesPath, devDefaultRepoPath: path.join(tempRoot, 'empty-dev-repo') })
    )
    expect(resolved.catsRepoPath).toBe(path.join(tempRoot, 'empty-dev-repo'))
    expect(resolved.pythonPath).toBe(stagedPython)
    expect(resolved.source).toBe('packaged')
  })

  it('prefers <catsRepo>/.venv python over <catsRepo>/python/python.exe staged python', () => {
    const devRepo = path.join(tempRoot, 'dev-repo')
    const venvPython = touch(path.join(devRepo, '.venv', 'Scripts', 'python.exe'))
    touch(path.join(devRepo, 'python', 'python.exe'))
    const resolved = resolveCatsRuntimePaths(baseOptions({ devDefaultRepoPath: devRepo }))
    expect(resolved.pythonPath).toBe(venvPython)
  })

  it('falls back to the legacy dev repo constant when devDefaultRepoPath is omitted and env is empty', () => {
    const resolved = resolveCatsRuntimePaths(
      baseOptions({ isPackaged: false, devDefaultRepoPath: undefined, env: { CATS_REPO_PATH: '   ' } })
    )
    expect(resolved.catsRepoPath).toBe('D:\\workspace\\nexuscode\\cats')
    expect(['dev', 'missing']).toContain(resolved.source)
  })

  it('keeps CATS_HOST_SCRIPT parity with catsHostScriptPath: empty string falls through, any truthy value wins', () => {
    const resourcesPath = path.join(tempRoot, 'resources')
    const emptyScript = resolveCatsRuntimePaths(
      baseOptions({ isPackaged: true, resourcesPath, env: { CATS_HOST_SCRIPT: '' } })
    )
    expect(emptyScript.scriptPath).toBe(path.join(resourcesPath, 'sidecar', 'cats_host.py'))
    const override = path.join(tempRoot, 'override-cats_host.py')
    const customScript = resolveCatsRuntimePaths(
      baseOptions({ isPackaged: false, env: { CATS_HOST_SCRIPT: override } })
    )
    expect(customScript.scriptPath).toBe(override)
  })
})

describe('CatsSidecarManager runtime path integration (no state machine changes)', () => {
  let tempRoot: string

  beforeEach(() => {
    const baseTmp = process.env.TEMP || process.env.TMP || os.tmpdir()
    tempRoot = fs.mkdtempSync(path.join(baseTmp, 'cats-manager-runtime-test-'))
  })

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })

  it('uses packaged resources/cats-runtime when isPackaged/resourcesPath/appPath are supplied', () => {
    const resourcesPath = path.join(tempRoot, 'resources')
    const stagedPython = touch(path.join(resourcesPath, 'cats-runtime', 'python', 'python.exe'))
    const stagedScript = touch(path.join(resourcesPath, 'sidecar', 'cats_host.py'))
    const manager = new CatsSidecarManager({
      dataDir: path.join(tempRoot, 'data'),
      configPath: path.join(tempRoot, 'agent-config.json'),
      isPackaged: true,
      resourcesPath,
      appPath: path.join(resourcesPath, 'app.asar'),
      env: {},
      spawnFn: vi.fn() as never,
      fetchFn: vi.fn() as unknown as typeof fetch,
      killTreeFn: vi.fn(async () => undefined),
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    expect(manager.getResolvedRuntimePaths()).toEqual({
      catsRepoPath: path.join(resourcesPath, 'cats-runtime'),
      pythonPath: stagedPython,
      scriptPath: stagedScript,
      source: 'packaged',
    })
  })

  it('keeps legacy dev behaviour when packaging options are omitted (explicit paths win)', () => {
    const explicitPython = path.join(tempRoot, 'explicit-python.exe')
    const explicitScript = path.join(tempRoot, 'explicit', 'cats_host.py')
    const explicitRepo = path.join(tempRoot, 'explicit-repo')
    const manager = new CatsSidecarManager({
      dataDir: path.join(tempRoot, 'data'),
      configPath: path.join(tempRoot, 'agent-config.json'),
      scriptPath: explicitScript,
      catsRepoPath: explicitRepo,
      pythonPath: explicitPython,
      env: {},
      spawnFn: vi.fn() as never,
      fetchFn: vi.fn() as unknown as typeof fetch,
      killTreeFn: vi.fn(async () => undefined),
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    expect(manager.getResolvedRuntimePaths()).toEqual({
      catsRepoPath: explicitRepo,
      pythonPath: explicitPython,
      scriptPath: explicitScript,
      source: 'env',
    })
  })

  it('keeps the legacy derived venv path in dev when only scriptPath is supplied', () => {
    const scriptPath = path.join(tempRoot, 'repo', 'sidecar', 'cats_host.py')
    const catsRepoPath = path.join(tempRoot, 'missing-repo')
    const manager = new CatsSidecarManager({
      dataDir: path.join(tempRoot, 'data'),
      configPath: path.join(tempRoot, 'agent-config.json'),
      scriptPath,
      catsRepoPath,
      env: {},
      spawnFn: vi.fn() as never,
      fetchFn: vi.fn() as unknown as typeof fetch,
      killTreeFn: vi.fn(async () => undefined),
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    expect(manager.getResolvedRuntimePaths()).toEqual({
      catsRepoPath,
      pythonPath: path.join(catsRepoPath, '.venv', 'Scripts', 'python.exe'),
      scriptPath,
      source: 'missing',
    })
  })

  it('derives the dev script path from appPath when scriptPath is omitted', () => {
    const appPath = path.join(tempRoot, 'app')
    const manager = new CatsSidecarManager({
      dataDir: path.join(tempRoot, 'data'),
      configPath: path.join(tempRoot, 'agent-config.json'),
      appPath,
      devDefaultRepoPath: path.join(tempRoot, 'dev-repo'),
      env: {},
      spawnFn: vi.fn() as never,
      fetchFn: vi.fn() as unknown as typeof fetch,
      killTreeFn: vi.fn(async () => undefined),
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    expect(manager.getResolvedRuntimePaths().scriptPath).toBe(
      path.join(appPath, 'sidecar', 'cats_host.py')
    )
  })

  it('exposes the staged runtime root and site-packages on the child PYTHONPATH (preserving inherited entries)', async () => {
    const resourcesPath = path.join(tempRoot, 'resources')
    touch(path.join(resourcesPath, 'cats-runtime', 'python', 'python.exe'))
    touch(path.join(resourcesPath, 'sidecar', 'cats_host.py'))
    let capturedEnv: NodeJS.ProcessEnv | undefined
    const spawnMock = vi.fn((_cmd: string, _args: string[], opts: { env: NodeJS.ProcessEnv }) => {
      capturedEnv = opts.env
      throw new Error('stop-after-capture')
    })
    const manager = new CatsSidecarManager({
      dataDir: path.join(tempRoot, 'data'),
      configPath: path.join(tempRoot, 'agent-config.json'),
      isPackaged: true,
      resourcesPath,
      appPath: path.join(resourcesPath, 'app.asar'),
      env: { PYTHONPATH: 'inherited-entry' },
      spawnFn: spawnMock as never,
      fetchFn: vi.fn() as unknown as typeof fetch,
      killTreeFn: vi.fn(async () => undefined),
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    const status = await manager.ensureStarted()
    expect(status.state).toBe('error')
    const runtimeRoot = path.join(resourcesPath, 'cats-runtime')
    expect(capturedEnv?.CATS_REPO_PATH).toBe(runtimeRoot)
    expect(capturedEnv?.PYTHONPATH).toBe(
      [runtimeRoot, path.join(runtimeRoot, 'site-packages'), 'inherited-entry'].join(path.delimiter)
    )
  })

  it('includes resolved paths (and no secrets) in spawn failure errors', async () => {
    const resourcesPath = path.join(tempRoot, 'resources')
    const stagedPython = touch(path.join(resourcesPath, 'cats-runtime', 'python', 'python.exe'))
    const stagedScript = touch(path.join(resourcesPath, 'sidecar', 'cats_host.py'))
    const manager = new CatsSidecarManager({
      dataDir: path.join(tempRoot, 'data'),
      configPath: path.join(tempRoot, 'agent-config.json'),
      isPackaged: true,
      resourcesPath,
      appPath: path.join(resourcesPath, 'app.asar'),
      env: { SECRET_SUPER_TOKEN: 'super-secret-value' },
      spawnFn: vi.fn(() => {
        throw new Error('spawn ENOENT')
      }) as never,
      fetchFn: vi.fn() as unknown as typeof fetch,
      killTreeFn: vi.fn(async () => undefined),
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    const status = await manager.ensureStarted()
    expect(status.state).toBe('error')
    expect(status.error).toContain('failed to spawn cats sidecar')
    expect(status.error).toContain(stagedPython)
    expect(status.error).toContain(stagedScript)
    expect(status.error).toContain('source=packaged')
    expect(status.error).not.toContain('super-secret-value')
  })
})

describe('B-PACKAGE packaging manifest contract', () => {
  it('wires stage-cats-runtime into prepackage/prepackage:portable and ships it as an extraResource', () => {
    const pkg = JSON.parse(readRepo('package.json')) as {
      scripts?: Record<string, string>
      build?: { extraResources?: Array<{ from?: string; to?: string }> }
    }
    expect(pkg.scripts?.['stage:cats-runtime']).toBe('node scripts/stage-cats-runtime.mjs')
    expect(pkg.scripts?.['prepackage']).toContain('stage:cats-runtime')
    expect(pkg.scripts?.['prepackage:portable']).toContain('stage:cats-runtime')
    expect(pkg.scripts?.['prepackage']).toContain('stage:sidecar-runtime')
    expect(pkg.scripts?.['prepackage:portable']).toContain('stage:sidecar-runtime')
    expect(pkg.build?.extraResources ?? []).toContainEqual({
      from: 'sidecar/cats-runtime',
      to: 'cats-runtime',
    })
    // Existing resources must not be dropped by the minimal edit.
    expect(pkg.build?.extraResources ?? []).toContainEqual({
      from: 'sidecar/runtime',
      to: 'sidecar/runtime',
    })
    expect(pkg.build?.extraResources ?? []).toContainEqual({
      from: 'sidecar/cats_host.py',
      to: 'sidecar/cats_host.py',
    })
    // cats_host.py imports nexus_browser_service.secret_redaction relative to
    // its own directory (resources/sidecar/src); ship that source tree too.
    expect(pkg.build?.extraResources ?? []).toContainEqual({
      from: 'sidecar/src',
      to: 'sidecar/src',
    })
  })
})