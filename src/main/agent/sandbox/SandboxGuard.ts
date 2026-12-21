import * as path from 'path'
import * as os from 'os'
import * as fs from 'fs'
import type { SandboxValidationResult } from './types'

export interface SandboxGuardOptions {
  workspaceRoot: string
  allowTempDirs?: boolean
  additionalAllowedPaths?: string[]
  /** J3A2: paths denied for both read and write before allow-list / readOnly handling. */
  deniedPaths?: string[]
}

const IS_WINDOWS = process.platform === 'win32'
const MAX_SUBSTITUTION_DEPTH = 8

/** Shell/PowerShell command-prefix keywords: the next word is still in command position. */
const SHELL_COMMAND_PREFIX_KEYWORDS: ReadonlySet<string> = new Set([
  'if',
  'then',
  'else',
  'elif',
  'do',
  'while',
  'until',
  'time',
  '!',
  '{',
  'for',
  'foreach',
  'case',
  'function',
  'select',
  'try',
])
/** Closing keywords / group end: finishes the current simple command and resets command position. */
const SHELL_COMMAND_END_KEYWORDS: ReadonlySet<string> = new Set(['fi', 'done', 'esac', '}'])

interface ShellRedirectTarget {
  target: string
  dynamic: boolean
  unclosedQuote: boolean
  empty: boolean
  /** Effective working directory for a relative target; null means unknown (fail-closed). */
  baseDir: string | null
}

interface ShellScanContext {
  targets: ShellRedirectTarget[]
  unverifiable: string[]
}

interface WordInfo {
  value: string
  dynamic: boolean
  unclosedQuote: boolean
  quoted: boolean
}

function isShellSpace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n'
}

/** Unquoted characters that terminate a redirect target / word. */
function isShellWordTerminator(ch: string): boolean {
  return (
    isShellSpace(ch) ||
    ch === '>' ||
    ch === '<' ||
    ch === '|' ||
    ch === '&' ||
    ch === ';' ||
    ch === '(' ||
    ch === ')'
  )
}

function isShellWordMetaEscape(ch: string): boolean {
  return (
    ch === '>' ||
    ch === '<' ||
    ch === '|' ||
    ch === '&' ||
    ch === ';' ||
    ch === '(' ||
    ch === ')' ||
    ch === "'" ||
    ch === '"' ||
    ch === '$' ||
    ch === '`'
  )
}

function isPowerShellBacktickEscape(ch: string): boolean {
  return /^[nrtabfv0"'$`uNU\r\n]$/.test(ch)
}

/**
 * Find the matching `)` for a `$(` / `$((` substitution starting at `openIdx` (which must point at `(`).
 * Skips nested parentheses, single/double quoted spans and backslash escapes. Unbalanced input is
 * reported as unterminated so callers can fail closed.
 */
function findMatchingParen(
  text: string,
  openIdx: number
): { close: number; end: number; unterminated: boolean } {
  let depth = 0
  let j = openIdx
  const len = text.length
  while (j < len) {
    const c = text[j]
    if (c === '\\' && j + 1 < len) {
      j += 2
      continue
    }
    if (c === "'") {
      const e = text.indexOf("'", j + 1)
      if (e === -1) return { close: -1, end: len, unterminated: true }
      j = e + 1
      continue
    }
    if (c === '"') {
      j++
      while (j < len) {
        if (text[j] === '\\' && j + 1 < len) {
          j += 2
          continue
        }
        if (text[j] === '"') {
          j++
          break
        }
        j++
      }
      continue
    }
    if (c === '(') depth++
    else if (c === ')') {
      depth--
      if (depth === 0) return { close: j, end: j + 1, unterminated: false }
    }
    j++
  }
  return { close: -1, end: len, unterminated: true }
}

function findClosingBacktick(text: string, start: number): { close: number; end: number } {
  let j = start
  const len = text.length
  while (j < len) {
    const c = text[j]
    if (c === '\\' && j + 1 < len) {
      j += 2
      continue
    }
    if (c === '`') return { close: j, end: j + 1 }
    j++
  }
  return { close: -1, end: len }
}

// ---------------------------------------------------------------------------
// J2AM-05: Windows path spelling normalization + realpath best effort
// ---------------------------------------------------------------------------

/** Strip `\\?\`, `//?/`, `\\.\`, `//./`, `\??\` namespaces; flag unresolvable device paths. */
function stripWindowsExtendedPrefix(raw: string): { path: string; unsupportedDevice: boolean } {
  const normalized = raw.replace(/\//g, '\\')
  if (!/^\\\\[?.]\\/.test(normalized) && !/^\\\\\?\?\\/.test(normalized)) {
    return { path: raw, unsupportedDevice: false }
  }
  let m = /^\\\\\?\\UNC\\(.+)$/i.exec(normalized)
  if (m) return { path: '\\\\' + m[1], unsupportedDevice: false }
  m = /^\\\\\.\\UNC\\(.+)$/i.exec(normalized)
  if (m) return { path: '\\\\' + m[1], unsupportedDevice: false }
  m = /^\\\\\?\?\\UNC\\(.+)$/i.exec(normalized)
  if (m) return { path: '\\\\' + m[1], unsupportedDevice: false }
  m = /^\\\\[?.]\\([a-zA-Z]:.*)$/.exec(normalized)
  if (m) return { path: m[1], unsupportedDevice: false }
  m = /^\\\\\?\?\\([a-zA-Z]:.*)$/.exec(normalized)
  if (m) return { path: m[1], unsupportedDevice: false }
  // Volume GUIDs, physical devices, pipes, GLOBALROOT...: cannot be mapped lexically.
  return { path: normalized, unsupportedDevice: true }
}

/** Git-Bash / MSYS drive paths (`/c/...`, `/cygdrive/c/...`) -> `C:\...` on Windows. */
function convertMsysDrivePath(p: string): string | null {
  if (!IS_WINDOWS) return null
  let m = /^\/([a-zA-Z])(?:\/(.*))?$/.exec(p)
  if (m) return `${m[1].toUpperCase()}:\\` + (m[2] ? m[2].replace(/\//g, '\\') : '')
  m = /^\/cygdrive\/([a-zA-Z])(?:\/(.*))?$/.exec(p)
  if (m) return `${m[1].toUpperCase()}:\\` + (m[2] ? m[2].replace(/\//g, '\\') : '')
  return null
}

/**
 * Win32 lexical normalization: forward slashes, `.`/`..`, trailing dots/spaces in every component
 * (Win32 strips them, so `denied.\a.txt` and `"denied \a.txt"` land in `denied\a.txt`).
 */
function normalizeWindowsLexical(absPath: string): string {
  const p = absPath.replace(/\//g, '\\')
  let root = ''
  let rest = ''
  if (/^[a-zA-Z]:/.test(p)) {
    root = p.slice(0, 2) + '\\'
    rest = p.slice(2).replace(/^\\+/, '')
  } else if (p.startsWith('\\\\')) {
    const segs = p.slice(2).split('\\').filter(s => s.length > 0)
    if (segs.length >= 2) {
      root = '\\\\' + segs[0] + '\\' + segs[1] + '\\'
      rest = segs.slice(2).join('\\')
    } else {
      root = '\\\\' + segs.join('\\')
      rest = ''
    }
  } else {
    return absPath
  }

  const out: string[] = []
  for (const rawSeg of rest.split('\\')) {
    if (rawSeg.length === 0) continue
    const trimmed = rawSeg.replace(/[ .]+$/, '')
    if (trimmed === '') {
      // All-dots segment: `..` (optionally padded with dots/spaces) climbs, `.`/`...` is current dir.
      const noTrailSpaces = rawSeg.replace(/ +$/, '')
      if (noTrailSpaces === '..') {
        if (out.length > 0) out.pop()
      }
      continue
    }
    if (trimmed === '.') continue
    if (trimmed === '..') {
      if (out.length > 0) out.pop()
      continue
    }
    out.push(trimmed)
  }
  const joined = root + out.join('\\')
  if (joined.length > root.length && joined.endsWith('\\')) return joined.slice(0, -1)
  if (out.length === 0 && root.startsWith('\\\\')) return root.replace(/\\+$/, '')
  return joined
}

/**
 * Lexically resolve a raw target against `baseDir`.
 * Returns `unverifiable` when the path cannot be resolved safely (unknown cwd, unresolvable Windows
 * namespace, drive-relative spelling).
 */
function lexicalAbsolutePath(
  raw: string,
  baseDir: string | null
): { abs?: string; unverifiable?: string } {
  if (raw.includes('\0')) return { unverifiable: 'contains a null byte' }
  if (!IS_WINDOWS) {
    let t = raw
    if (!path.posix.isAbsolute(t)) {
      if (baseDir == null) return { unverifiable: 'is relative while the working directory is unknown' }
      t = path.posix.join(baseDir, t)
    }
    return { abs: path.posix.resolve(t) }
  }

  const stripped = stripWindowsExtendedPrefix(raw)
  if (stripped.unsupportedDevice) {
    return { unverifiable: `uses an unsupported Windows device path "${raw}"` }
  }
  let t = stripped.path
  const msys = convertMsysDrivePath(t)
  if (msys != null) t = msys
  // Local admin shares (`\\localhost\C$\...`, `\\127.0.0.1\C$\...`) alias a local drive.
  const localShare = /^\\\\(?:localhost|127\.0\.0\.1)\\([a-zA-Z])\$(?:\\(.*))?$/i.exec(
    t.replace(/\//g, '\\')
  )
  if (localShare) {
    t = `${localShare[1].toUpperCase()}:\\` + (localShare[2] ? localShare[2].replace(/\//g, '\\') : '')
  }
  if (/^[a-zA-Z]:(?![\\/])/.test(t)) {
    return { unverifiable: `is a drive-relative Windows path "${raw}"` }
  }
  if (/^\\[^\\]/.test(t)) {
    // "\foo": root-relative to the current drive; only resolvable when baseDir carries a drive.
    const drive = baseDir && /^[a-zA-Z]:/.test(baseDir) ? baseDir.slice(0, 2) : null
    if (!drive) return { unverifiable: `is a drive-less root path "${raw}"` }
    t = drive + t
  }
  let absolute: string
  if (path.win32.isAbsolute(t)) {
    absolute = t
  } else {
    if (baseDir == null) return { unverifiable: 'is relative while the working directory is unknown' }
    absolute = path.win32.join(baseDir, t)
  }
  return { abs: normalizeWindowsLexical(path.win32.resolve(absolute)) }
}

/** realpath of the nearest existing ancestor + remaining suffix (best effort; falls back to input). */
function resolveRealPathBestEffort(absPath: string): string {
  try {
    return fs.realpathSync.native(absPath)
  } catch {
    // target itself does not exist yet
  }
  let current = absPath
  const suffix: string[] = []
  for (let guard = 0; guard < 64; guard++) {
    const parent = path.dirname(current)
    if (parent === current) break
    suffix.unshift(path.basename(current))
    current = parent
    try {
      const real = fs.realpathSync.native(current)
      return suffix.length > 0 ? path.join(real, ...suffix) : real
    } catch {
      // keep climbing
    }
  }
  return absPath
}

/** Canonical comparison candidates: lexical-normalized absolute path + realpath (symlink/junction/8.3). */
function boundaryCandidates(absPath: string): string[] {
  const out = new Set<string>()
  out.add(absPath)
  const real = resolveRealPathBestEffort(absPath)
  if (real) {
    let canonical = real
    if (IS_WINDOWS) {
      const st = stripWindowsExtendedPrefix(canonical)
      if (!st.unsupportedDevice) {
        const msys = convertMsysDrivePath(st.path)
        canonical = normalizeWindowsLexical(path.win32.resolve(msys ?? st.path))
      } else {
        canonical = absPath
      }
    } else {
      canonical = path.posix.resolve(canonical)
    }
    out.add(canonical)
  }
  return [...out]
}

// ---------------------------------------------------------------------------
// J2AM-02: cwd tracking (`cd`, `chdir`, `pushd`, `popd`, `Set-Location`)
// ---------------------------------------------------------------------------

function normalizeCwdCommandName(word: string): string | null {
  const lower = word.toLowerCase()
  if (lower === 'push-location') return 'pushd'
  if (lower === 'pop-location') return 'popd'
  if (
    lower === 'cd' ||
    lower === 'chdir' ||
    lower === 'pushd' ||
    lower === 'popd' ||
    lower === 'set-location'
  ) {
    return lower
  }
  return null
}

function resolveCwdTargetWord(kind: string, args: WordInfo[]): WordInfo | null {
  let endOfFlags = false
  let expectNamedPath = false
  for (let idx = 0; idx < args.length; idx++) {
    const arg = args[idx]
    const v = arg.value
    if (expectNamedPath) return arg
    if (!endOfFlags && v === '--' && !arg.quoted) {
      endOfFlags = true
      continue
    }
    if (!endOfFlags && !arg.quoted) {
      // PowerShell `-Path:C:\foo` / `-LiteralPath:C:\foo`
      const colon = /^-(?:literal)?path:(.+)$/i.exec(v)
      if (colon) {
        return { value: colon[1], dynamic: false, unclosedQuote: false, quoted: true }
      }
      if (v.startsWith('-') && v.length > 1) {
        if (/^-(?:literal)?path$/i.test(v)) expectNamedPath = true
        continue
      }
      // cmd.exe `cd /d <dir>` / `chdir /d <dir>`: only when another argument follows.
      if ((kind === 'cd' || kind === 'chdir') && IS_WINDOWS && /^\/[ds]$/i.test(v)) {
        const hasLaterArg = args.slice(idx + 1).some(a => a.value.length > 0)
        if (hasLaterArg) continue
      }
    }
    return arg
  }
  return null
}

function applyCwdCommand(
  kind: string,
  args: WordInfo[],
  currentCwd: string | null,
  pushdStack: Array<string | null>
): string | null {
  if (kind === 'popd') {
    return pushdStack.length > 0 ? pushdStack.pop()! : null
  }
  if (kind === 'pushd') {
    const target = resolveCwdTargetWord(kind, args)
    if (!target || target.dynamic || target.unclosedQuote || target.value === '') return null
    let t = target.value
    if (/^[+-]\d+$/.test(t)) return null
    if (t === '~' || t.startsWith('~/') || t.startsWith('~\\')) t = os.homedir() + t.slice(1)
    else if (t.startsWith('~')) return null
    const lex = lexicalAbsolutePath(t, currentCwd)
    if (!lex.abs) return null
    pushdStack.push(currentCwd)
    return lex.abs
  }
  const target = resolveCwdTargetWord(kind, args)
  if (!target) return null
  if (target.dynamic || target.unclosedQuote || target.value === '') return null
  let t = target.value
  if (t === '-') return null
  if (/^[+-]\d+$/.test(t)) return null
  if (t === '~' || t.startsWith('~/') || t.startsWith('~\\')) t = os.homedir() + t.slice(1)
  else if (t.startsWith('~')) return null
  const lex = lexicalAbsolutePath(t, currentCwd)
  return lex.abs ?? null
}

// ---------------------------------------------------------------------------
// J2AD/J2AM: shell redirection / substitution / heredoc scanner
// ---------------------------------------------------------------------------

/**
 * J2AD/J2AM: extract real shell redirection write targets outside quotes.
 *
 * Deliberately a small linear scanner, not a full shell parser. It covers `>`, `>>`, `>|`,
 * `N>`, `N>>`, `N>|`, `&>`, `&>>`, `>&file`, skips fd duplications (`2>&1`, `>&-`) and input
 * redirection, honours quotes/escapes and tracks simple cwd changes (`cd`/`chdir`/`pushd`/`popd`/
 * `Set-Location`) so relative targets are resolved against the actual cwd instead of always the
 * workspace root (unknown cwd => fail-closed for relative targets).
 *
 * J2AM additions:
 *  - Command substitution inside double quotes (`"$(...)"`, bash backticks) is scanned recursively;
 *    unterminated substitutions are recorded as unverifiable (fail-closed).
 *  - POSIX heredocs (`<<EOF`, `<<'EOF'`, `<<-EOF`, multiple per line) and bash here-strings (`<<<`)
 *    plus PowerShell here-strings (`@'...'@`, `@"..."@`) have their bodies skipped as data; quoted
 *    bodies are literal, unquoted/expandable bodies are scanned for command substitutions only.
 *  - Unbalanced/unknown syntax is recorded as unverifiable instead of silently passing.
 */
function scanShellCommand(
  commandLine: string,
  initialCwd: string | null,
  ctx: ShellScanContext
): void {
  const workspaceRoot = initialCwd
  scanShellLevel(commandLine, initialCwd, workspaceRoot, ctx, 0)
}

function scanShellLevel(
  commandLine: string,
  initialCwd: string | null,
  workspaceRoot: string | null,
  ctx: ShellScanContext,
  depth: number
): void {
  if (depth > MAX_SUBSTITUTION_DEPTH) {
    ctx.unverifiable.push('command substitution nesting is too deep')
    return
  }
  const n = commandLine.length
  let i = 0
  let cwd: string | null = initialCwd
  const parenCwdStack: Array<string | null> = []
  const pushdStack: Array<string | null> = []
  let cmdPos = true
  let atWordStart = true

  interface PendingCwd {
    kind: string
    args: WordInfo[]
  }
  let pendingCwd: PendingCwd | null = null

  interface PendingHeredoc {
    delimiter: string
    stripTabs: boolean
    expand: boolean
  }
  const pendingHeredocs: PendingHeredoc[] = []

  const finishSimpleCommand = (): void => {
    if (!pendingCwd) return
    const { kind, args } = pendingCwd
    pendingCwd = null
    if (kind === 'unknown-dynamic') {
      cwd = null
      return
    }
    cwd = applyCwdCommand(kind, args, cwd, pushdStack)
  }

  /** Scan raw text (heredoc body / PS expandable here-string / arithmetic) for substitutions only. */
  const scanSubstitutionsInText = (
    text: string,
    baseCwd: string | null,
    allowBackticks: boolean
  ): void => {
    let j = 0
    const len = text.length
    while (j < len) {
      const c = text[j]
      if (c === '\\' && j + 1 < len) {
        j += 2
        continue
      }
      if (c === '$' && text[j + 1] === '(') {
        const m = findMatchingParen(text, j + 1)
        if (m.unterminated) {
          ctx.unverifiable.push('unterminated $( command substitution in expanded text')
          return
        }
        scanShellLevel(text.slice(j + 2, m.close), baseCwd, workspaceRoot, ctx, depth + 1)
        j = m.end
        continue
      }
      if (allowBackticks && c === '`') {
        const m = findClosingBacktick(text, j + 1)
        if (m.close === -1) {
          ctx.unverifiable.push('unterminated backtick command substitution in expanded text')
          return
        }
        scanShellLevel(text.slice(j + 1, m.close), baseCwd, workspaceRoot, ctx, depth + 1)
        j = m.end
        continue
      }
      j++
    }
  }

  const readWord = (start: number): { end: number; word: WordInfo } => {
    let j = start
    let out = ''
    let dynamic = false
    let unclosedQuote = false
    let quoted = false

    while (j < n) {
      const c = commandLine[j]
      if (isShellWordTerminator(c)) break

      if (c === "'") {
        quoted = true
        const end = commandLine.indexOf("'", j + 1)
        if (end === -1) {
          out += commandLine.slice(j + 1)
          unclosedQuote = true
          j = n
          break
        }
        out += commandLine.slice(j + 1, end)
        j = end + 1
        continue
      }

      if (c === '"') {
        quoted = true
        j++
        let closed = false
        while (j < n) {
          const d = commandLine[j]
          if (d === '\\' && j + 1 < n) {
            const next = commandLine[j + 1]
            if (next === '"' || next === '$' || next === '`') {
              out += next
              j += 2
              continue
            }
            if (next === '\n') {
              j += 2
              continue
            }
            // Preserve Windows path backslashes; ordinary escapes keep the backslash verbatim.
            out += d
            j++
            continue
          }
          if (d === '"') {
            closed = true
            j++
            break
          }
          if (d === '$') {
            if (commandLine[j + 1] === '(') {
              dynamic = true
              if (commandLine[j + 2] === '(') {
                // Arithmetic expansion `$((...))`: only substitutions inside may execute.
                const m = findMatchingParen(commandLine, j + 1)
                if (m.unterminated) {
                  ctx.unverifiable.push('unterminated $(( arithmetic expansion inside double quotes')
                  out += commandLine.slice(j)
                  j = n
                  break
                }
                const inner =
                  m.close > 0 && commandLine[m.close - 1] === ')'
                    ? commandLine.slice(j + 3, m.close - 1)
                    : commandLine.slice(j + 2, m.close)
                scanSubstitutionsInText(inner, cwd, true)
                out += commandLine.slice(j, m.end)
                j = m.end
                continue
              }
              const m = findMatchingParen(commandLine, j + 1)
              if (m.unterminated) {
                ctx.unverifiable.push('unterminated $( command substitution inside double quotes')
                out += commandLine.slice(j)
                j = n
                break
              }
              scanShellLevel(commandLine.slice(j + 2, m.close), cwd, workspaceRoot, ctx, depth + 1)
              out += commandLine.slice(j, m.end)
              j = m.end
              continue
            }
            dynamic = true
            out += d
            j++
            continue
          }
          if (d === '`') {
            dynamic = true
            const m = findClosingBacktick(commandLine, j + 1)
            if (m.close === -1) {
              const nextCh = commandLine[j + 1]
              // A lone backtick in front of a PowerShell escape character (e.g. "`n", "`t")
              // is an escape, not an unterminated command substitution. If any later backtick
              // exists the pairing is ambiguous and we fail closed.
              if (nextCh !== undefined && isPowerShellBacktickEscape(nextCh)) {
                out += d + nextCh
                j += 2
                continue
              }
              ctx.unverifiable.push('unterminated backtick command substitution inside double quotes')
              out += commandLine.slice(j)
              j = n
              break
            }
            scanShellLevel(commandLine.slice(j + 1, m.close), cwd, workspaceRoot, ctx, depth + 1)
            out += commandLine.slice(j, m.end)
            j = m.end
            continue
          }
          out += d
          j++
        }
        if (!closed) unclosedQuote = true
        continue
      }

      if (c === '\\' && j + 1 < n) {
        const next = commandLine[j + 1]
        if (next === '\n') {
          j += 2
          continue
        }
        if (isShellSpace(next) || isShellWordMetaEscape(next)) {
          out += next
          j += 2
          continue
        }
        // Keep Windows path separators (e.g. C:\Temp\denied\file) intact.
        out += c
        j++
        continue
      }

      if (c === '`') break
      if (c === '$' || c === '`') dynamic = true
      out += c
      j++
    }

    if (/%[A-Za-z_][A-Za-z0-9_]*%/.test(out)) dynamic = true
    return { end: j, word: { value: out, dynamic, unclosedQuote, quoted } }
  }

  const parseHeredocOperator = (): void => {
    // commandLine[i] === '<' && [i+1] === '<' && [i+2] !== '<'
    let j = i + 2
    let stripTabs = false
    if (commandLine[j] === '-') {
      stripTabs = true
      j++
    }
    while (j < n && (commandLine[j] === ' ' || commandLine[j] === '\t')) j++
    if (j >= n || isShellWordTerminator(commandLine[j])) {
      ctx.unverifiable.push('heredoc operator without a delimiter')
      i = j
      return
    }
    let delimiter = ''
    let quoted = false
    let dynamicDelimiter = false
    let k = j
    while (k < n && !isShellWordTerminator(commandLine[k])) {
      const c = commandLine[k]
      if (c === "'") {
        quoted = true
        const e = commandLine.indexOf("'", k + 1)
        if (e === -1) {
          ctx.unverifiable.push('unterminated quoted heredoc delimiter')
          k = n
          break
        }
        delimiter += commandLine.slice(k + 1, e)
        k = e + 1
        continue
      }
      if (c === '"') {
        quoted = true
        k++
        let closed = false
        while (k < n) {
          if (commandLine[k] === '\\' && k + 1 < n) {
            delimiter += commandLine[k + 1]
            k += 2
            continue
          }
          if (commandLine[k] === '"') {
            closed = true
            k++
            break
          }
          delimiter += commandLine[k]
          k++
        }
        if (!closed) {
          ctx.unverifiable.push('unterminated quoted heredoc delimiter')
          break
        }
        continue
      }
      if (c === '\\' && k + 1 < n) {
        quoted = true
        delimiter += commandLine[k + 1]
        k += 2
        continue
      }
      if (c === '$' || c === '`') dynamicDelimiter = true
      delimiter += c
      k++
    }
    if (delimiter.length === 0) {
      ctx.unverifiable.push('empty heredoc delimiter')
    } else if (dynamicDelimiter && !quoted) {
      ctx.unverifiable.push('heredoc delimiter uses shell expansion and cannot be verified')
      pendingHeredocs.push({ delimiter, stripTabs, expand: false })
    } else {
      pendingHeredocs.push({ delimiter, stripTabs, expand: !quoted })
    }
    i = k
  }

  const consumeHeredocBodies = (startAfterNewline: number): number => {
    let pos = startAfterNewline
    for (const hd of pendingHeredocs) {
      const bodyStart = pos
      let found = false
      let bodyEnd = n
      let nextPos = n
      while (pos < n) {
        const nl = commandLine.indexOf('\n', pos)
        const lineEnd = nl === -1 ? n : nl
        let line = commandLine.slice(pos, lineEnd)
        if (line.endsWith('\r')) line = line.slice(0, -1)
        const candidate = hd.stripTabs ? line.replace(/^\t+/, '') : line
        if (candidate === hd.delimiter) {
          bodyEnd = pos
          found = true
          nextPos = nl === -1 ? n : nl + 1
          break
        }
        if (nl === -1) {
          pos = n
          break
        }
        pos = nl + 1
      }
      if (!found) {
        ctx.unverifiable.push(`unterminated heredoc (delimiter "${hd.delimiter}")`)
        pendingHeredocs.length = 0
        return n
      }
      if (hd.expand) {
        scanSubstitutionsInText(commandLine.slice(bodyStart, bodyEnd), cwd, true)
      }
      pos = nextPos
    }
    pendingHeredocs.length = 0
    return pos
  }

  const consumePowerShellHereString = (): boolean => {
    const quote = commandLine[i + 1]
    let j = i + 2
    while (j < n && (commandLine[j] === ' ' || commandLine[j] === '\t' || commandLine[j] === '\r')) j++
    if (j >= n || commandLine[j] !== '\n') return false
    const bodyStart = j + 1
    let pos = bodyStart
    while (pos < n) {
      const nl = commandLine.indexOf('\n', pos)
      const lineEnd = nl === -1 ? n : nl
      let line = commandLine.slice(pos, lineEnd)
      if (line.endsWith('\r')) line = line.slice(0, -1)
      if (line.startsWith(quote + '@')) {
        if (quote === '"') {
          // Expandable here-string: only $(...) executes; backticks are PowerShell escapes here.
          scanSubstitutionsInText(commandLine.slice(bodyStart, pos), cwd, false)
        }
        i = nl === -1 ? n : nl + 1
        return true
      }
      if (nl === -1) break
      pos = nl + 1
    }
    ctx.unverifiable.push(`unterminated PowerShell here-string (@${quote})`)
    i = n
    return true
  }

  const recordRedirectTarget = (opEnd: number): number => {
    let j = opEnd
    while (j < n && isShellSpace(commandLine[j])) j++
    if (j >= n || isShellWordTerminator(commandLine[j])) {
      ctx.targets.push({
        target: '',
        dynamic: false,
        unclosedQuote: false,
        empty: true,
        baseDir: cwd,
      })
      return j
    }
    const r = readWord(j)
    ctx.targets.push({
      target: r.word.value,
      dynamic: r.word.dynamic,
      unclosedQuote: r.word.unclosedQuote,
      empty: r.word.value.length === 0,
      baseDir: cwd,
    })
    return r.end
  }

  while (i < n) {
    const ch = commandLine[i]

    if (ch === '\n') {
      finishSimpleCommand()
      i++
      if (pendingHeredocs.length > 0) i = consumeHeredocBodies(i)
      cmdPos = true
      atWordStart = true
      continue
    }

    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i++
      atWordStart = true
      continue
    }

    if (ch === '#' && atWordStart) {
      // Comment runs to end of line only.
      const newline = commandLine.indexOf('\n', i + 1)
      if (newline === -1) {
        i = n
        break
      }
      i = newline
      continue
    }

    // PowerShell here-string: @' ... '@ / @" ... "@
    if (ch === '@' && (commandLine[i + 1] === "'" || commandLine[i + 1] === '"')) {
      if (consumePowerShellHereString()) {
        atWordStart = false
        cmdPos = false
        continue
      }
    }

    // `$((...))` arithmetic expansion at top level: only inner substitutions may execute.
    if (ch === '$' && commandLine[i + 1] === '(' && commandLine[i + 2] === '(') {
      const m = findMatchingParen(commandLine, i + 1)
      if (m.unterminated) {
        ctx.unverifiable.push('unterminated $(( arithmetic expansion')
        i = n
        break
      }
      const inner =
        m.close > 0 && commandLine[m.close - 1] === ')'
          ? commandLine.slice(i + 3, m.close - 1)
          : commandLine.slice(i + 2, m.close)
      scanSubstitutionsInText(inner, cwd, true)
      i = m.end
      atWordStart = false
      cmdPos = false
      continue
    }

    // `<`, `<<` heredoc, `<<<` here-string
    if (ch === '<') {
      if (commandLine[i + 1] === '<') {
        if (commandLine[i + 2] === '<') {
          // bash here-string: the operand is data, but substitutions inside it execute.
          i += 3
          while (i < n && (commandLine[i] === ' ' || commandLine[i] === '\t')) i++
          if (i < n && !isShellWordTerminator(commandLine[i])) {
            const r = readWord(i)
            i = r.end
          }
          atWordStart = false
          continue
        }
        parseHeredocOperator()
        atWordStart = false
        continue
      }
      // Input redirection: not a write target (explicit fd dup syntax `<&N` is skipped too).
      i++
      if (commandLine[i] === '&') {
        i++
        if (commandLine[i] === '-') i++
        else while (i < n && commandLine[i] >= '0' && commandLine[i] <= '9') i++
      }
      atWordStart = false
      continue
    }

    // N> / N>> / N>| / N< at a word boundary (fd prefix).
    if (atWordStart && ch >= '0' && ch <= '9') {
      let j = i
      while (j < n && commandLine[j] >= '0' && commandLine[j] <= '9') j++
      if (commandLine[j] === '>') {
        let opEnd = j + 1
        if (commandLine[opEnd] === '>' || commandLine[opEnd] === '|') opEnd++
        if (commandLine[opEnd] === '&') {
          let k = opEnd + 1
          const digitsStart = k
          while (k < n && commandLine[k] >= '0' && commandLine[k] <= '9') k++
          const after = k < n ? commandLine[k] : ''
          const atEnd = k >= n || isShellSpace(after) || after === ';' || after === '|' || after === '&' || after === '(' || after === ')'
          if (k > digitsStart && atEnd) {
            i = k
            atWordStart = false
            continue
          }
          if (
            commandLine[opEnd + 1] === '-' &&
            (opEnd + 2 >= n ||
              isShellSpace(commandLine[opEnd + 2]) ||
              commandLine[opEnd + 2] === ';' ||
              commandLine[opEnd + 2] === '|' ||
              commandLine[opEnd + 2] === '&' ||
              commandLine[opEnd + 2] === '(' ||
              commandLine[opEnd + 2] === ')')
          ) {
            i = opEnd + 2
            atWordStart = false
            continue
          }
          opEnd += 1
        }
        i = recordRedirectTarget(opEnd)
        atWordStart = false
        continue
      }
      if (commandLine[j] === '<') {
        i = j // let the `<` handler above see it
        continue
      }
    }

    // `&>` / `&>>` redirect both streams.
    if (ch === '&' && commandLine[i + 1] === '>') {
      let opEnd = i + 2
      if (commandLine[opEnd] === '>') opEnd++
      i = recordRedirectTarget(opEnd)
      atWordStart = false
      continue
    }

    // Bare `>` / `>>` / `>|` / `>&file`.
    if (ch === '>') {
      let opEnd = i + 1
      if (commandLine[opEnd] === '>' || commandLine[opEnd] === '|') opEnd++
      if (commandLine[opEnd] === '&') {
        let k = opEnd + 1
        const digitsStart = k
        while (k < n && commandLine[k] >= '0' && commandLine[k] <= '9') k++
        const after = k < n ? commandLine[k] : ''
        const atEnd = k >= n || isShellSpace(after) || after === ';' || after === '|' || after === '&' || after === '(' || after === ')'
        if (k > digitsStart && atEnd) {
          i = k
          atWordStart = false
          continue
        }
        if (
          commandLine[opEnd + 1] === '-' &&
          (opEnd + 2 >= n ||
            isShellSpace(commandLine[opEnd + 2]) ||
            commandLine[opEnd + 2] === ';' ||
            commandLine[opEnd + 2] === '|' ||
            commandLine[opEnd + 2] === '&' ||
            commandLine[opEnd + 2] === '(' ||
            commandLine[opEnd + 2] === ')')
        ) {
          i = opEnd + 2
          atWordStart = false
          continue
        }
        opEnd += 1
      }
      i = recordRedirectTarget(opEnd)
      atWordStart = false
      continue
    }

    if (ch === ';' || ch === '|' || ch === '&') {
      finishSimpleCommand()
      cmdPos = true
      atWordStart = true
      i++
      continue
    }

    if (ch === '(') {
      finishSimpleCommand()
      parenCwdStack.push(cwd)
      cmdPos = true
      atWordStart = true
      i++
      continue
    }

    if (ch === ')') {
      finishSimpleCommand()
      cwd = parenCwdStack.length > 0 ? parenCwdStack.pop()! : cwd
      cmdPos = true
      atWordStart = true
      i++
      continue
    }

    // Top-level backtick command substitution (bash-style). Scan the inner command
    // recursively with the current cwd; the substitution itself may be a dynamic word.
    if (ch === '`') {
      const tickStart = i
      const m = findClosingBacktick(commandLine, i + 1)
      if (m.close === -1) {
        ctx.unverifiable.push('unterminated backtick command substitution')
        i = n
        break
      }
      scanShellLevel(commandLine.slice(i + 1, m.close), cwd, workspaceRoot, ctx, depth + 1)
      i = m.end
      atWordStart = false
      const substWord: WordInfo = {
        value: '`' + commandLine.slice(tickStart + 1, m.close) + '`',
        dynamic: true,
        unclosedQuote: false,
        quoted: true,
      }
      if (cmdPos) {
        cmdPos = false
        pendingCwd = { kind: 'unknown-dynamic', args: [] }
      } else if (pendingCwd) {
        pendingCwd.args.push(substWord)
      }
      continue
    }

    // Ordinary word: command word, argument, or cwd-command argument.
    const r = readWord(i)
    const word = r.word
    if (cmdPos) {
      const lowerWord = word.value.toLowerCase()
      if (!word.quoted && !word.dynamic && SHELL_COMMAND_PREFIX_KEYWORDS.has(lowerWord)) {
        // `if`/`then`/`do`/`{`... keep command position for the following word.
        atWordStart = false
        i = r.end
        continue
      }
      if (!word.quoted && !word.dynamic && SHELL_COMMAND_END_KEYWORDS.has(lowerWord)) {
        finishSimpleCommand()
        cmdPos = true
        atWordStart = false
        i = r.end
        continue
      }
      cmdPos = false
      pendingCwd = null
      if (word.dynamic && !word.unclosedQuote) {
        // Unknown command name: it could be a cwd-changing builtin alias/expansion -> unknown cwd.
        pendingCwd = { kind: 'unknown-dynamic', args: [] }
      } else {
        const kind = normalizeCwdCommandName(word.value)
        if (kind) pendingCwd = { kind, args: [] }
      }
    } else if (pendingCwd) {
      pendingCwd.args.push(word)
    }
    atWordStart = false
    i = r.end
  }

  finishSimpleCommand()
  if (pendingHeredocs.length > 0) {
    ctx.unverifiable.push(`unterminated heredoc (delimiter "${pendingHeredocs[0].delimiter}")`)
  }
}

const extraAllowedRoots = new Set<string>()
const documentAllowedRoots = new Set<string>()

/** Replace the Main-owned document grants when a desktop snapshot arrives. */
export function setDocumentAllowedRoots(roots: readonly string[]): void {
  documentAllowedRoots.clear()
  for (const root of roots) {
    if (typeof root === 'string' && path.isAbsolute(root)) documentAllowedRoots.add(path.resolve(root))
  }
}

/**
 * 动态放行目录(R14):用户在工作区外打开的文档目录。
 * docsBridge 注册文档实例时调用;全部引擎实例共享(集中管理)。
 */
export function allowDocRoot(dir: string): void {
  try {
    extraAllowedRoots.add(path.resolve(dir))
  } catch {}
}

/**
 * 自动化任务产出目录动态放行（Batch 6）：cron 会话需写入用户指定的
 * outputDir（可为工作区外绝对路径）时，由 host 在回合提交时放行、结束时移除。
 * 与 allowDocRoot 共享 extraAllowedRoots（全部引擎实例集中生效）。
 */
export function allowCronRoot(dir: string): void {
  try {
    if (dir) extraAllowedRoots.add(path.resolve(dir))
  } catch {}
}

export function removeCronRoot(dir: string): void {
  try {
    if (dir) extraAllowedRoots.delete(path.resolve(dir))
  } catch {}
}

export class SandboxGuard {
  private workspaceRoot: string
  private allowedRoots: string[]
  private deniedRoots: string[]

  constructor(options: SandboxGuardOptions) {
    this.workspaceRoot = path.resolve(options.workspaceRoot)
    this.allowedRoots = [this.workspaceRoot]
    this.deniedRoots = []

    if (options.allowTempDirs !== false) {
      this.allowedRoots.push(path.resolve(os.tmpdir()))
    }
    // Allow user nexus home for memory and config
    this.allowedRoots.push(path.resolve(path.join(os.homedir(), '.nexus')))

    if (options.additionalAllowedPaths) {
      for (const p of options.additionalAllowedPaths) {
        this.allowedRoots.push(path.resolve(p))
      }
    }
    if (options.deniedPaths) {
      for (const p of options.deniedPaths) {
        if (typeof p === 'string' && p.length > 0 && !p.includes('\0') && path.isAbsolute(p)) {
          this.deniedRoots.push(path.resolve(p))
        }
      }
    }
  }

  /**
   * Validates if a file target path is safe and inside the sandbox jail.
   * readOnly=true 跳过工作区牢（对齐 Codex 沙箱读语义：受限模式下读不设限），
   * 但保留 null 字节与敏感文件保护（.ssh/id_rsa/.git-hooks，nexus 附加层）。
   */
  public validateFileTarget(rawPath: string, options?: { readOnly?: boolean }): SandboxValidationResult {
    if (!rawPath || typeof rawPath !== 'string') {
      return {
        passed: false,
        violation: 'PATH_OUTSIDE_WORKSPACE',
        reason: 'Empty or invalid file path'
      }
    }

    if (rawPath.includes('\0')) {
      return {
        passed: false,
        violation: 'PATH_OUTSIDE_WORKSPACE',
        reason: 'Path contains null byte injection'
      }
    }

    // Resolve absolute path; relative paths stay anchored at the workspace root.
    const lexical = lexicalAbsolutePath(rawPath, this.workspaceRoot)
    if (!lexical.abs) {
      return {
        passed: false,
        violation: 'PATH_OUTSIDE_WORKSPACE',
        reason: `Path "${rawPath}" cannot be verified against denied path boundary (${lexical.unverifiable ?? 'unresolvable path'})`,
      }
    }
    const candidatePaths = boundaryCandidates(lexical.abs)
    const forwardVariants = candidatePaths.map(p => (IS_WINDOWS ? p.toLowerCase() : p).replace(/\\/g, '/'))

    // 0. Denied roots reject both reads and writes, before readOnly early-return
    // and regardless of workspace/temp/~/.nexus allow-list membership.
    if (this.matchesDeniedCandidates(candidatePaths)) {
      return {
        passed: false,
        violation: 'PATH_OUTSIDE_WORKSPACE',
        reason: `Path "${rawPath}" is inside a denied path (native project memory denied)`,
      }
    }

    // 1. Check for sensitive files (even inside workspace!)
    if (
      forwardVariants.some(
        forwardSlashes =>
          forwardSlashes.includes('/.git/hooks/') ||
          forwardSlashes.endsWith('/.git/hooks') ||
          forwardSlashes.includes('/.ssh/') ||
          forwardSlashes.endsWith('/id_rsa') ||
          forwardSlashes.endsWith('/id_ed25519')
      )
    ) {
      return {
        passed: false,
        violation: 'SENSITIVE_FILE_PROTECTION',
        reason: `Target path "${rawPath}" is protected against unauthorized tampering`
      }
    }

    // Codex 沙箱读语义：读不设工作区牢（read-only 与 workspace-write 模式下读全盘）
    if (options?.readOnly) {
      return { passed: true }
    }

    // 2. Check if inside any allowed root (lexical or realpath form).
    let isInsideAllowedRoot = false
    const allowedCandidates = [
      ...this.allowedRoots,
      ...extraAllowedRoots,
      ...documentAllowedRoots,
    ].flatMap(root => boundaryCandidates(root))
    for (const root of allowedCandidates) {
      const normalizedRoot = IS_WINDOWS ? root.toLowerCase() : root
      for (const candidate of candidatePaths) {
        const normalizedResolved = IS_WINDOWS ? candidate.toLowerCase() : candidate
        if (
          normalizedResolved === normalizedRoot ||
          normalizedResolved.startsWith(normalizedRoot + path.sep) ||
          normalizedResolved.startsWith(normalizedRoot + '/')
        ) {
          isInsideAllowedRoot = true
          break
        }
      }
      if (isInsideAllowedRoot) break
    }

    if (!isInsideAllowedRoot) {
      return {
        passed: false,
        violation: 'PATH_OUTSIDE_WORKSPACE',
        reason: `Path "${rawPath}" is outside the workspace sandbox jail`,
        jailEscalable: true,
      }
    }

    return { passed: true }
  }

  /**
   * Inspects shell command line for catastrophic or destructive patterns.
   */
  public validateCommand(commandLine: string): SandboxValidationResult {
    const trimmed = commandLine.trim()

    // 1. Fork bomb
    if (trimmed.includes(':(){ :|:& };:')) {
      return {
        passed: false,
        violation: 'DANGEROUS_COMMAND',
        reason: 'Fork bomb execution blocked'
      }
    }

    // 2. Root recursive wipe
    if (
      /\brm\s+-[a-zA-Z]*[rf][a-zA-Z]*\s+(\/|\/\*)(?:\s|$)/i.test(trimmed) ||
      /\brm\s+(-rf|-fr|-r\s+-f|-f\s+-r)\s+(\/|\/\*)(?:\s|$)/i.test(trimmed)
    ) {
      return {
        passed: false,
        violation: 'DANGEROUS_COMMAND',
        reason: 'Recursive deletion of root filesystem blocked'
      }
    }

    // 3. Disk format / partition wiping
    if (
      /\bformat\s+[a-zA-Z]:/i.test(trimmed) ||
      /\bmkfs\b/i.test(trimmed) ||
      /\bdel\s+\/s\s+\/q\s+[a-zA-Z]:\\(\*|system32)/i.test(trimmed)
    ) {
      return {
        passed: false,
        violation: 'DANGEROUS_COMMAND',
        reason: 'Destructive drive format / system wipe command blocked'
      }
    }

    // 4. J2AD/J2AM: deny shell redirection writes into deniedPaths (only when denied
    // roots are configured, so native runs with no denied roots are unchanged).
    if (this.deniedRoots.length > 0) {
      const redirectVerdict = this.validateShellRedirectTargets(commandLine)
      if (redirectVerdict) return redirectVerdict
    }

    return { passed: true }
  }

  private getDeniedCandidates(): string[] {
    const out = new Set<string>()
    for (const root of this.deniedRoots) {
      let lexicalRoot = root
      if (IS_WINDOWS) {
        const stripped = stripWindowsExtendedPrefix(root)
        if (stripped.unsupportedDevice) {
          out.add(root.toLowerCase())
          continue
        }
        const msys = convertMsysDrivePath(stripped.path)
        lexicalRoot = normalizeWindowsLexical(path.win32.resolve(msys ?? stripped.path))
      }
      for (const candidate of boundaryCandidates(lexicalRoot)) {
        out.add(IS_WINDOWS ? candidate.toLowerCase() : candidate)
      }
    }
    return [...out]
  }

  private matchesDeniedCandidates(
    candidates: string[],
    deniedCandidates?: string[]
  ): boolean {
    if (this.deniedRoots.length === 0) return false
    const denied = deniedCandidates ?? this.getDeniedCandidates()
    for (const candidate of candidates) {
      const norm = (IS_WINDOWS ? candidate.toLowerCase() : candidate).replace(/\\/g, '/')
      for (const deniedPath of denied) {
        let root = deniedPath.replace(/\\/g, '/').replace(/\/+$/, '')
        if (root === '') root = '/'
        if (root === '/') {
          if (norm.startsWith('/')) return true
          continue
        }
        if (norm === root || norm.startsWith(root + '/')) return true
      }
    }
    return false
  }

  private validateShellRedirectTargets(commandLine: string): SandboxValidationResult | null {
    const ctx: ShellScanContext = { targets: [], unverifiable: [] }
    scanShellCommand(commandLine, this.workspaceRoot, ctx)

    if (ctx.unverifiable.length > 0) {
      return {
        passed: false,
        violation: 'DANGEROUS_COMMAND',
        reason: `Shell command cannot be verified against denied path boundary (fail-closed): ${ctx.unverifiable[0]}`,
      }
    }

    const deniedCandidates = this.getDeniedCandidates()
    for (const entry of ctx.targets) {
      if (entry.empty || entry.dynamic || entry.unclosedQuote) {
        const shown = entry.target || '(empty/unparsable)'
        return {
          passed: false,
          violation: 'DANGEROUS_COMMAND',
          reason: `Shell redirection target "${shown}" cannot be verified against denied path boundary (fail-closed)`,
        }
      }

      let target = entry.target
      if (target.startsWith('~')) {
        if (target === '~' || target.startsWith('~/') || target.startsWith('~\\')) {
          target = os.homedir() + target.slice(1)
        } else {
          // ~user expansion cannot be verified safely.
          return {
            passed: false,
            violation: 'DANGEROUS_COMMAND',
            reason: `Shell redirection target "${entry.target}" uses unverified ~user expansion; denied path boundary fails closed`,
          }
        }
      }

      if (target.includes('\0')) {
        return {
          passed: false,
          violation: 'DANGEROUS_COMMAND',
          reason: `Shell redirection target "${entry.target}" contains a null byte; denied path boundary fails closed`,
        }
      }

      const lexical = lexicalAbsolutePath(target, entry.baseDir)
      if (!lexical.abs) {
        return {
          passed: false,
          violation: 'DANGEROUS_COMMAND',
          reason: `Shell redirection target "${entry.target}" ${lexical.unverifiable ?? 'cannot be resolved'}; denied path boundary fails closed`,
        }
      }
      const candidates = boundaryCandidates(lexical.abs)
      if (this.matchesDeniedCandidates(candidates, deniedCandidates)) {
        return {
          passed: false,
          violation: 'DANGEROUS_COMMAND',
          reason: `Shell redirection target "${entry.target}" is inside a denied path (native project memory denied)`,
        }
      }
    }
    return null
  }
}