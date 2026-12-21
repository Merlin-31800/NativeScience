import { join } from 'node:path'

export interface ResolveCatsHostScriptPathOptions {
  /** Explicit CATS_HOST_SCRIPT override; truthy values always win (legacy behavior). */
  envScript?: string
  /** Electron app.isPackaged */
  isPackaged: boolean
  /** Electron app.getAppPath(): repo root in dev, resources/app.asar when packaged. */
  appPath: string
  /** Electron process.resourcesPath: <app>/resources when packaged. */
  resourcesPath: string
}

/**
 * Resolve the Cats sidecar script path without requiring Electron.
 *
 * Development keeps the legacy `<appPath>/sidecar/cats_host.py` path.
 * Packaged builds read electron-builder extraResources from
 * `<resourcesPath>/sidecar/cats_host.py` instead of inside app.asar.
 */
export function resolveCatsHostScriptPath(
  options: ResolveCatsHostScriptPathOptions
): string {
  if (options.envScript) return options.envScript
  return options.isPackaged
    ? join(options.resourcesPath, 'sidecar', 'cats_host.py')
    : join(options.appPath, 'sidecar', 'cats_host.py')
}