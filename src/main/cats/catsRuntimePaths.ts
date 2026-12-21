import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { resolveCatsHostScriptPath } from './catsHostScriptPath'

/**
 * Pure (Electron-free) resolver for the Cats sidecar runtime paths.
 *
 * Packaged builds consume the `cats-runtime` staging directory produced by
 * `scripts/stage-cats-runtime.mjs` and shipped through electron-builder
 * `extraResources`:
 *   <resourcesPath>/cats-runtime/cats            Python package source
 *   <resourcesPath>/cats-runtime/python/python.exe
 *   <resourcesPath>/cats-runtime/site-packages   third-party dependencies
 *
 * Development keeps the legacy `<catsRepo>/.venv/Scripts/python.exe` layout.
 */
export interface CatsRuntimePathOptions {
  env?: NodeJS.ProcessEnv
  isPackaged: boolean
  resourcesPath: string
  appPath: string
  devDefaultRepoPath?: string
}

export interface CatsRuntimePaths {
  catsRepoPath: string
  pythonPath: string
  scriptPath: string
  source: 'env' | 'packaged' | 'dev' | 'missing'
}

/** Legacy development checkout default (read-only upstream cats repo). */
const DEFAULT_DEV_CATS_REPO_PATH = 'D:\\workspace\\nexuscode\\cats'

function nonEmpty(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

export function resolveCatsRuntimePaths(options: CatsRuntimePathOptions): CatsRuntimePaths {
  const env = options.env ?? {}
  const envRepo = nonEmpty(env.CATS_REPO_PATH)
  const envPython = nonEmpty(env.CATS_PYTHON)
  // Keep byte-for-byte parity with resolveCatsHostScriptPath: any truthy
  // CATS_HOST_SCRIPT wins in both dev and packaged modes.
  const envScript = typeof env.CATS_HOST_SCRIPT === 'string' ? env.CATS_HOST_SCRIPT : undefined
  const scriptPath = resolveCatsHostScriptPath({
    envScript,
    isPackaged: options.isPackaged,
    appPath: options.appPath,
    resourcesPath: options.resourcesPath,
  })

  const devRepoPath = nonEmpty(options.devDefaultRepoPath) ?? DEFAULT_DEV_CATS_REPO_PATH
  const catsRepoPath =
    envRepo ?? (options.isPackaged ? join(options.resourcesPath, 'cats-runtime') : devRepoPath)

  const venvPython = join(catsRepoPath, '.venv', 'Scripts', 'python.exe')
  const stagedRepoPython = join(catsRepoPath, 'python', 'python.exe')
  const resourcesRoot = nonEmpty(options.resourcesPath)
  const stagedResourcesPython = resourcesRoot
    ? join(resourcesRoot, 'cats-runtime', 'python', 'python.exe')
    : undefined

  const expectedMissingPath =
    process.platform === 'win32'
      ? options.isPackaged
        ? stagedRepoPython
        : venvPython
      : options.isPackaged
        ? join(catsRepoPath, 'python', 'python')
        : join(catsRepoPath, '.venv', 'bin', 'python')

  if (envPython) {
    return { catsRepoPath, pythonPath: envPython, scriptPath, source: 'env' }
  }

  if (existsSync(venvPython)) {
    return {
      catsRepoPath,
      pythonPath: venvPython,
      scriptPath,
      source: envRepo ? 'env' : options.isPackaged ? 'packaged' : 'dev',
    }
  }

  if (existsSync(stagedRepoPython)) {
    return {
      catsRepoPath,
      pythonPath: stagedRepoPython,
      scriptPath,
      source: envRepo ? 'env' : options.isPackaged ? 'packaged' : 'dev',
    }
  }

  if (stagedResourcesPython && existsSync(stagedResourcesPython)) {
    return {
      catsRepoPath,
      pythonPath: stagedResourcesPython,
      scriptPath,
      source: envRepo ? 'env' : 'packaged',
    }
  }

  return { catsRepoPath, pythonPath: expectedMissingPath, scriptPath, source: 'missing' }
}