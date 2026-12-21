import * as fs from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

/**
 * 工作区路径边界唯一实现（J2I / F10）。
 *
 * 契约分层：
 * - 路径身份 key（展示/联动/工作区匹配）见 `src/shared/paths.ts:normalizeKeyPath`；
 * - 工作区边界（能否落到某个工作区根之下）统一走本文件的 `resolvePathBoundary` /
 *   `isPathWithinBoundary`：先输入校验，再词法 resolve，再按 policy 决定是否 realpath。
 *
 * 默认策略偏安全：拒绝 NUL、拒绝 UNC（`\\\\server\\share` / `//server/share`）、
 * 拒绝工作区根自身、防 `/a/b` 误匹配 `/a/bc` 前缀目录；Windows 比较时大小写归一。
 * 调用方必须显式选择 realpath policy：
 * - `none`：纯词法（不访问文件系统），如 workspace:reveal-path；
 * - `existing`：目标必须已存在，词法与 realpath 双重边界校验（Cats 读/改/删）；
 * - `parent-fallback`：目标可不存在，取最近存在祖先的 realpath 后拼回后缀，
 *   既支持新建文件/目录，也拦截通过已存在符号链接/断链的越界（Cats 写、market）。
 */

export type BoundaryFailureReason =
  | 'invalid'
  | 'unc'
  | 'escape'
  | 'not_found'
  | 'not_directory'
  | 'io_error'

export type BoundaryRealpathMode = 'none' | 'existing' | 'parent-fallback'

export interface PathBoundaryPolicy {
  /** 拒绝原始目标以双斜杠开头的 UNC 写法；默认 true。 */
  rejectUnc?: boolean
  /** 是否允许目标恰好等于工作区根自身；默认 false（根不是可定位文件）。 */
  allowRoot?: boolean
  /** 是否先 trim 目标首尾空白；默认 false（Cats 旧行为为 true）。 */
  trim?: boolean
  /** realpath 策略；默认 `none`。 */
  realpath?: BoundaryRealpathMode
}

export interface PathBoundaryOk {
  ok: true
  path: string
  lexicalPath: string
  relPath: string
  existed?: boolean
}

export interface PathBoundaryFail {
  ok: false
  reason: BoundaryFailureReason
  failedAt: 'input' | 'lexical' | 'real' | 'ancestor'
  lexicalPath?: string
}

export type PathBoundaryResult = PathBoundaryOk | PathBoundaryFail

function compareForm(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p
}

/**
 * 判断 target 是否位于 base 之内（含 `..` 段、跨盘符、前缀目录防护，Windows 大小写归一）。
 * 纯函数，不访问文件系统。
 */
export function isPathWithinBoundary(base: string, target: string, allowRoot = true): boolean {
  if (typeof base !== 'string' || typeof target !== 'string') return false
  if (!base || !target || base.includes('\0') || target.includes('\0')) return false
  const baseAbs = resolve(base)
  const targetAbs = resolve(target)
  const rel = relative(compareForm(baseAbs), compareForm(targetAbs))
  if (!rel) return allowRoot
  if (rel === '..' || rel.startsWith('..' + sep) || rel.startsWith('../') || isAbsolute(rel)) return false
  return true
}

type EntityResolution =
  | { ok: true; path: string; existed: boolean }
  | { ok: false; reason: 'io_error' | 'not_directory'; failedAt: 'real' | 'ancestor' }

/**
 * 解析最近存在祖先的真实路径（用于尚未创建的目标）。
 * 注意：若目标本身已存在但 realpath 失败（如悬空符号链接），必须 fail-closed，
 * 不能当成“新文件”回退，否则写操作可能经由断链落到工作区之外。
 */
function resolveWithParentFallback(abs: string): EntityResolution {
  let entryExists = false
  try {
    fs.lstatSync(abs)
    entryExists = true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      return { ok: false, reason: 'io_error', failedAt: 'real' }
    }
  }
  if (entryExists) {
    try {
      return { ok: true, path: fs.realpathSync(abs), existed: true }
    } catch {
      return { ok: false, reason: 'io_error', failedAt: 'real' }
    }
  }

  let ancestor = dirname(abs)
  for (;;) {
    let ancestorStat: fs.Stats | null = null
    try {
      ancestorStat = fs.lstatSync(ancestor)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return { ok: false, reason: 'io_error', failedAt: 'ancestor' }
      }
    }
    if (ancestorStat) {
      let realAncestor: string
      try {
        realAncestor = fs.realpathSync(ancestor)
      } catch {
        return { ok: false, reason: 'io_error', failedAt: 'ancestor' }
      }
      let stat: fs.Stats
      try {
        stat = fs.statSync(realAncestor)
      } catch {
        return { ok: false, reason: 'io_error', failedAt: 'ancestor' }
      }
      if (!stat.isDirectory()) {
        return { ok: false, reason: 'not_directory', failedAt: 'ancestor' }
      }
      return { ok: true, path: join(realAncestor, relative(ancestor, abs)), existed: false }
    }
    const parent = dirname(ancestor)
    if (parent === ancestor) return { ok: true, path: abs, existed: false }
    ancestor = parent
  }
}

function resolveExisting(abs: string): { ok: true; path: string } | { ok: false; reason: 'not_found' | 'io_error' } {
  try {
    fs.lstatSync(abs)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return { ok: false, reason: code === 'ENOENT' || code === 'ENOTDIR' ? 'not_found' : 'io_error' }
  }
  try {
    return { ok: true, path: fs.realpathSync(abs) }
  } catch {
    return { ok: false, reason: 'io_error' }
  }
}

/**
 * 统一工作区边界解析。失败时返回结构化原因，由调用方适配为各自旧 API 的错误形态。
 */
export function resolvePathBoundary(
  baseInput: string,
  rawInput: unknown,
  policy: PathBoundaryPolicy = {}
): PathBoundaryResult {
  const rejectUnc = policy.rejectUnc ?? true
  const allowRoot = policy.allowRoot ?? false
  const trim = policy.trim ?? false
  const realpathMode = policy.realpath ?? 'none'

  if (typeof baseInput !== 'string' || !baseInput || baseInput.includes('\0')) {
    return { ok: false, reason: 'invalid', failedAt: 'input' }
  }
  if (typeof rawInput !== 'string') return { ok: false, reason: 'invalid', failedAt: 'input' }
  const raw = trim ? rawInput.trim() : rawInput
  if (!raw || raw.includes('\0')) return { ok: false, reason: 'invalid', failedAt: 'input' }
  if (rejectUnc && /^[\\/]{2}/.test(raw)) return { ok: false, reason: 'unc', failedAt: 'input' }

  const baseAbs = resolve(baseInput)
  const lexicalPath = resolve(isAbsolute(raw) ? raw : join(baseAbs, raw))
  if (!isPathWithinBoundary(baseAbs, lexicalPath, allowRoot)) {
    return { ok: false, reason: 'escape', failedAt: 'lexical', lexicalPath }
  }

  if (realpathMode === 'none') {
    const relPath = relative(baseAbs, lexicalPath).replace(/\\/g, '/') || '.'
    return { ok: true, path: lexicalPath, lexicalPath, relPath }
  }

  let basePath: string
  let baseExisted: boolean
  if (realpathMode === 'existing') {
    const resolvedBase = resolveExisting(baseAbs)
    if (!resolvedBase.ok) {
      return {
        ok: false,
        reason: resolvedBase.reason === 'not_found' ? 'not_found' : 'io_error',
        failedAt: 'input',
        lexicalPath
      }
    }
    basePath = resolvedBase.path
    baseExisted = true
  } else {
    const resolvedBase = resolveWithParentFallback(baseAbs)
    if (!resolvedBase.ok) {
      return { ok: false, reason: resolvedBase.reason, failedAt: 'input', lexicalPath }
    }
    basePath = resolvedBase.path
    baseExisted = resolvedBase.existed
  }

  if (baseExisted) {
    try {
      if (!fs.statSync(basePath).isDirectory()) {
        return { ok: false, reason: 'not_directory', failedAt: 'input', lexicalPath }
      }
    } catch {
      return { ok: false, reason: 'io_error', failedAt: 'input', lexicalPath }
    }
  }

  if (realpathMode === 'existing') {
    const resolvedTarget = resolveExisting(lexicalPath)
    if (!resolvedTarget.ok) {
      return {
        ok: false,
        reason: resolvedTarget.reason,
        failedAt: 'real',
        lexicalPath
      }
    }
    if (!isPathWithinBoundary(basePath, resolvedTarget.path, allowRoot)) {
      return { ok: false, reason: 'escape', failedAt: 'real', lexicalPath }
    }
    const relPath = relative(basePath, resolvedTarget.path).replace(/\\/g, '/') || '.'
    return { ok: true, path: resolvedTarget.path, lexicalPath, relPath, existed: true }
  }

  const resolvedTarget = resolveWithParentFallback(lexicalPath)
  if (!resolvedTarget.ok) {
    return {
      ok: false,
      reason: resolvedTarget.reason,
      failedAt: resolvedTarget.failedAt === 'real' ? 'real' : 'ancestor',
      lexicalPath
    }
  }
  if (!isPathWithinBoundary(basePath, resolvedTarget.path, allowRoot)) {
    return {
      ok: false,
      reason: 'escape',
      failedAt: resolvedTarget.existed ? 'real' : 'ancestor',
      lexicalPath
    }
  }
  const relPath = relative(basePath, resolvedTarget.path).replace(/\\/g, '/') || '.'
  return {
    ok: true,
    path: resolvedTarget.path,
    lexicalPath,
    relPath,
    existed: resolvedTarget.existed
  }
}

/**
 * 把「chat 里引用到的路径」解析为**当前工作区内**的绝对路径；越界一律返回 null。
 *
 * 抽成纯函数是为了可测：第二轮审查指出 `workspace:reveal-path` 的边界判定
 * （本轮最重要的安全修复之一）此前**零自动化覆盖**。
 *
 * 策略：纯词法（`realpath: 'none'`，不触盘，兼容不存在文件），
 * 拒绝 NUL / UNC（`\\server\share` 与 `//server/share`，showItemInFolder 会触发 SMB 认证）、
 * `..` 穿越、跨盘符、`\\?\` 前缀、工作区根自身。
 */
export function resolveWithinWorkspace(rawPath: string, workspace: string): string | null {
  const result = resolvePathBoundary(workspace, rawPath, {
    rejectUnc: true,
    allowRoot: false,
    trim: false,
    realpath: 'none'
  })
  return result.ok ? result.path : null
}