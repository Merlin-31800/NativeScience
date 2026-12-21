import { describe, it, expect, afterAll } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { execSync } from 'child_process'
import { SandboxGuard } from '../../src/main/agent/sandbox/SandboxGuard'
import { isCommandToolName } from '../../src/main/agent/utils/toolSchemas'
import { ToolRegistry } from '../../src/main/agent/tools/ToolRegistry'
import { runCommandTool } from '../../src/main/agent/tools/commandTool'
import { taskCreateTool } from '../../src/main/agent/tools/taskTools'

const IS_WINDOWS = process.platform === 'win32'

// Synthetic paths for pure lexical/scan tests (never written to disk).
const WS = IS_WINDOWS ? 'D:\\Temp\\j2am-memory-workspace' : '/tmp/j2am-memory-workspace'
const DENIED = IS_WINDOWS ? 'D:\\Temp\\j2am-memory-denied' : '/tmp/j2am-memory-denied'
const DENIED_DIR = IS_WINDOWS ? 'D:\\Temp\\j2am-memory-denied dir' : '/tmp/j2am-memory-denied dir'
const DFILE = path.join(DENIED, 'a.txt')
const AFILE = path.join(WS, 'allowed.txt')
const toPosix = (p: string) => p.replace(/\\/g, '/')

function mkGuard(denied = DENIED) {
  return new SandboxGuard({
    workspaceRoot: WS,
    allowTempDirs: false,
    deniedPaths: [denied],
  })
}

function expectBlocked(guard: SandboxGuard, cmd: string): void {
  const verdict = guard.validateCommand(cmd)
  expect(verdict.passed, `expected BLOCK for: ${cmd}`).toBe(false)
  expect(verdict.violation, `expected DANGEROUS_COMMAND for: ${cmd}`).toBe('DANGEROUS_COMMAND')
  expect(verdict.reason ?? '').toContain('denied path')
}

function expectFailClosed(guard: SandboxGuard, cmd: string): void {
  expectBlocked(guard, cmd)
  const verdict = guard.validateCommand(cmd)
  expect(verdict.reason ?? '', `expected fail-closed reason for: ${cmd}`).toMatch(/fail-closed|fails closed/i)
}

function expectAllowed(guard: SandboxGuard, cmd: string): void {
  const verdict = guard.validateCommand(cmd)
  expect(verdict.passed, `expected ALLOW for: ${cmd} (${verdict.reason ?? ''})`).toBe(true)
}

// Real temp fixture for symlink/junction + 8.3 short-name tests.
// On Windows prefer C:\Temp (may have 8.3 generation enabled) and fall back to os.tmpdir().
function mkFixtureRoot(): string {
  const candidates = IS_WINDOWS ? [path.join('C:\\', 'Temp'), os.tmpdir()] : [os.tmpdir()]
  for (const base of candidates) {
    if (!fs.existsSync(base)) continue
    try {
      return fs.mkdtempSync(path.join(base, 'j2am-guard-'))
    } catch {}
  }
  return fs.mkdtempSync(path.join(os.tmpdir(), 'j2am-guard-'))
}
const tmpRoot = mkFixtureRoot()
const realWs = path.join(tmpRoot, 'ws')
const realDenied = path.join(tmpRoot, 'deniedlongdir')
const realLink = path.join(realWs, 'link')
fs.mkdirSync(realWs, { recursive: true })
fs.mkdirSync(realDenied, { recursive: true })
let symlinkCreated = false
try {
  if (IS_WINDOWS) fs.symlinkSync(realDenied, realLink, 'junction')
  else fs.symlinkSync(realDenied, realLink, 'dir')
  symlinkCreated = true
} catch {
  symlinkCreated = false
}

afterAll(() => {
  try {
    if (fs.existsSync(realLink)) fs.unlinkSync(realLink)
  } catch {
    try {
      fs.rmdirSync(realLink)
    } catch {}
  }
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  } catch {}
})

describe('J2AI-01: command-tool name / canonical detection cannot be bypassed by aliases or BackgroundTaskCreate', () => {
  it('isCommandToolName covers Bash aliases, BackgroundTaskCreate and legacy names; negatives stay false', () => {
    const positives = [
      'Bash',
      'run_command',
      'bash',
      'PowerShell',
      'powershell',
      'exec',
      'sh',
      'BackgroundTaskCreate',
      'TaskCreate',
      'task_create',
      'run_in_background',
      'BASH',
      'backgroundtaskcreate',
    ]
    for (const name of positives) {
      expect(isCommandToolName(name), name).toBe(true)
    }
    for (const name of ['Read', 'view_file', 'Write', 'LS', 'shell', '', 'bashful', 'exec2', 'BackgroundTaskList', 'task_list']) {
      expect(isCommandToolName(name), name).toBe(false)
    }
  })

  it('every registered alias resolves to a canonical tool that isCommandToolName also accepts', () => {
    const registry = new ToolRegistry()
    registry.registerTool(runCommandTool)
    registry.registerTool(taskCreateTool)
    const names = [
      runCommandTool.name,
      ...(runCommandTool.aliases ?? []),
      taskCreateTool.name,
      ...(taskCreateTool.aliases ?? []),
    ]
    expect(names).toEqual(
      expect.arrayContaining(['Bash', 'run_command', 'bash', 'powershell', 'exec', 'sh', 'BackgroundTaskCreate', 'task_create', 'run_in_background'])
    )
    for (const alias of names) {
      const resolved = registry.getTool(alias)
      expect(resolved, `registry alias ${alias}`).toBeDefined()
      expect(isCommandToolName(alias), `alias ${alias}`).toBe(true)
      expect(isCommandToolName(resolved!.name), `canonical ${resolved!.name}`).toBe(true)
    }
    // Shared canonical objects (aliases do not create distinct tools).
    expect(registry.getTool('exec')).toBe(registry.getTool('Bash'))
    expect(registry.getTool('run_in_background')).toBe(registry.getTool('BackgroundTaskCreate'))
  })

  it('query.ts sandbox gates check both invoked alias and resolved canonical tool (3 sites)', () => {
    const querySrc = fs.readFileSync(path.resolve(process.cwd(), 'src/agent/core/query.ts'), 'utf8')
    const canonicalGate = "isCommandToolName(spec.name) || isCommandToolName(tool?.name ?? '')"
    expect(querySrc.split(canonicalGate).length - 1).toBe(3)
    expect(querySrc).not.toMatch(/if \(isCommandToolName\(spec\.name\)\) \{/)
    // BackgroundTaskCreate carries the shell text in `.command`; every gate must read it.
    const commandArgChecks = querySrc.match(/CommandLine \|\| (?:observableArgs|edited|updatedInput)\.command \|\| ''/g) ?? []
    expect(commandArgChecks.length).toBeGreaterThanOrEqual(3)
  })
})

describe('J2AI-02: cwd changes are tracked; relative redirects fail closed when cwd is unknown', () => {
  const guard = mkGuard()

  it('blocks relative redirects after cd/chdir/pushd/Set-Location/subshell into denied dir', () => {
    expectBlocked(guard, `cd ${DENIED} && echo x > a.txt`)
    expectBlocked(guard, `cd "${DENIED}" && echo x > a.txt`)
    expectBlocked(guard, `chdir ${DENIED} && echo x > a.txt`)
    expectBlocked(guard, `pushd ${DENIED} && echo x > a.txt`)
    expectBlocked(guard, `cd ${DENIED}; echo x >> a.txt`)
    expectBlocked(guard, `(cd ${DENIED}; echo x > a.txt)`)
    expectBlocked(guard, `Set-Location -Path '${DENIED}'; echo x > a.txt`)
    expectBlocked(guard, `set-location ${DENIED} && echo x > a.txt`)
    expectBlocked(guard, `cd ${DENIED} && echo x > a.txt 2>&1`)
    expectBlocked(guard, `cd ${WS} && cd ../j2am-memory-denied && echo x > a.txt`)
    if (IS_WINDOWS) {
      expectBlocked(guard, `cd /d ${DENIED} && echo x > a.txt`)
      expectBlocked(guard, `cd /d ${DENIED} > nul && echo x > a.txt`)
    }
  })

  it('resolves relative targets against the new cwd, not always workspaceRoot', () => {
    expectBlocked(guard, `cd ${WS} && echo x > ../j2am-memory-denied/a.txt`)
    expectAllowed(guard, `cd ${WS} && echo x > allowed.txt`)
    expectAllowed(guard, `cd .. && echo x > outside-allowed.txt`)
    expectAllowed(guard, `cd ${WS} && echo x > a.txt`)
    expectAllowed(guard, `cd ${DENIED} && echo x > ${AFILE}`)
    expectAllowed(guard, `pushd ${DENIED} && popd && echo x > allowed.txt`)
  })

  it('fails closed for relative redirects when cwd cannot be determined', () => {
    expectFailClosed(guard, `cd $TARGET_DIR && echo x > a.txt`)
    expectFailClosed(guard, `cd && echo x > a.txt`)
    expectFailClosed(guard, `popd && echo x > a.txt`)
    expectFailClosed(guard, `Set-Location -Path $env:TEMP; echo x > a.txt`)
    expectFailClosed(guard, `cd ~otheruser && echo x > a.txt`)
    expectFailClosed(guard, `pushd +1 && echo x > a.txt`)
    // Absolute targets remain verifiable even with unknown cwd.
    expectAllowed(guard, `cd $TARGET_DIR && echo x > ${AFILE}`)
  })

  it('handles denied dir with spaces when quoted', () => {
    const spacedGuard = mkGuard(DENIED_DIR)
    const spacedCmd = IS_WINDOWS ? `cd "${DENIED_DIR}" && echo x > a.txt` : `cd '${DENIED_DIR}' && echo x > a.txt`
    expectBlocked(spacedGuard, spacedCmd)
    expectAllowed(spacedGuard, `cd ${WS} && echo x > "allowed file.txt"`)
  })

  it('tracks cwd commands behind keywords, brace groups and PowerShell location cmdlets', () => {
    expectBlocked(guard, `if true; then cd ${DENIED}; fi; echo x > a.txt`)
    expectBlocked(guard, `{ cd ${DENIED}; echo x > a.txt; }`)
    expectBlocked(guard, `for x in a; do cd ${DENIED}; done; echo x > a.txt`)
    expectBlocked(guard, `Push-Location '${DENIED}'; echo x > a.txt`)
    expectBlocked(guard, `& { Set-Location '${DENIED}'; echo x > a.txt }`)
    expectBlocked(guard, '`cd ' + DENIED + '; echo x > a.txt`')
    expectBlocked(guard, 'echo a`cd ' + DENIED + '; echo x > a.txt`')
    expectBlocked(guard, `echo $(cd ${DENIED}; echo x > a.txt)`)
    expectAllowed(guard, `Push-Location '${DENIED}'; Pop-Location; echo x > allowed.txt`)
    expectAllowed(guard, 'echo `echo allowed`')
  })
})

describe('J2AI-03: command substitution inside double quotes is scanned recursively', () => {
  const guard = mkGuard()

  it('blocks $(...) and backtick substitutions inside double quotes', () => {
    expectBlocked(guard, `echo "$(echo x > ${DFILE})"`)
    expectBlocked(guard, 'echo "`echo x > ' + DFILE + '`"')
    expectBlocked(guard, `echo "prefix $(echo "x" > ${DFILE}) suffix"`)
    expectBlocked(guard, `echo "$(echo "$(echo x > ${DFILE})")"`)
    expectBlocked(guard, `echo "outer $(cd ${DENIED} && echo x > a.txt) tail"`)
    expectBlocked(guard, `echo "$(echo allowed > ${DFILE})"`)
  })

  it('fails closed on unterminated substitutions', () => {
    expectFailClosed(guard, `echo "$(echo hi"`)
    expectFailClosed(guard, 'echo "`echo hi"')
    expectFailClosed(guard, `echo "$((1 + 2)"`)
  })

  it('still allows quoted literals and non-redirect substitutions (no false positives)', () => {
    expectAllowed(guard, 'echo "a > b"')
    expectAllowed(guard, `echo "> ${DFILE}"`)
    expectAllowed(guard, `echo '$(echo x > ${DFILE})'`)
    expectAllowed(guard, 'echo "$(echo allowed)"')
    expectAllowed(guard, 'printf \'%s\\n\' "x > denied"')
    // PowerShell backtick escapes inside double quotes are not command substitutions.
    expectAllowed(guard, 'Write-Output "line1`nline2`tvalue"')
    expectAllowed(guard, 'Write-Output "say `"hi`""')
    // Escaped $ inside double quotes is literal text.
    expectAllowed(guard, `echo "\\$(echo x > ${DFILE})"`)
  })
})

describe('J2AI-04: heredoc / here-string boundaries skip bodies and do not hide following redirects', () => {
  const guard = mkGuard()

  it('quoted heredoc bodies with lone quotes no longer swallow later redirects', () => {
    expectBlocked(guard, `cat <<'EOF'\n"\nEOF\necho x > ${DFILE}`)
    expectBlocked(guard, `cat <<'EOF'\n'\nEOF\necho x > ${DFILE}`)
    expectBlocked(guard, `cat <<"EOF"\n"\nEOF\necho x > ${DFILE}`)
    expectBlocked(guard, `cat <<\\EOF\n"\nEOF\necho x > ${DFILE}`)
    expectBlocked(guard, `cat <<-'EOF'\n\t"\n\tEOF\necho x > ${DFILE}`)
    expectBlocked(guard, `cat <<'A' <<'B'\n"\nA\n'\nB\necho x > ${DFILE}`)
    expectBlocked(guard, `cat <<'EOF' > ${DFILE}\nhello\nEOF`)
  })

  it('quoted and unquoted heredoc bodies containing > denied are data, not redirects', () => {
    expectAllowed(guard, `cat <<'EOF'\n> ${DFILE}\nEOF\necho ok`)
    expectAllowed(guard, `cat <<EOF\n> ${DFILE}\nEOF\necho ok`)
    expectAllowed(guard, `cat <<'EOF'\n$(echo x > ${DFILE})\nEOF\necho ok`)
  })

  it('unquoted heredoc bodies still scan command substitutions', () => {
    expectBlocked(guard, `cat <<EOF\n$(echo x > ${DFILE})\nEOF`)
    expectBlocked(guard, 'cat <<EOF\n`echo x > ' + DFILE + '`\nEOF')
    expectAllowed(guard, `cat <<EOF\n$(echo allowed)\nEOF\necho ok`)
  })

  it('fails closed on unterminated or dynamic heredocs', () => {
    expectFailClosed(guard, `cat <<'EOF'\necho hi > ${AFILE}`)
    expectFailClosed(guard, `cat <<$X\nbody\nX\necho ok`)
    expectFailClosed(guard, `echo hi <<`)
  })

  it('PowerShell here-strings skip literal bodies but scan expandable substitutions', () => {
    expectAllowed(guard, `@'\n> ${DFILE}\n'@\necho ok`)
    expectBlocked(guard, `@'\n"\n'@\necho x > ${DFILE}`)
    expectAllowed(guard, `@'\n$(echo x > ${DFILE})\n'@\necho ok`)
    expectBlocked(guard, `@"\n$(echo x > ${DFILE})\n"@`)
    expectAllowed(guard, `@"\n> ${DFILE}\n"@\necho ok`)
    expectAllowed(guard, '@"\nfoo`nbar\n"@\necho ok')
    expectFailClosed(guard, `@'\nhello\necho x > ${AFILE}`)
  })

  it('bash <<< here-string scans quoted substitutions only', () => {
    expectBlocked(guard, `cat <<< "$(echo x > ${DFILE})"`)
    expectAllowed(guard, `cat <<< "> ${DFILE}"`)
    expectAllowed(guard, 'cat <<< "hello"')
  })

  it('arithmetic shifts do not masquerade as heredocs', () => {
    expectAllowed(guard, 'echo $((1 << 2))')
    expectAllowed(guard, `echo $((1 << 2)) > ${AFILE}`)
    expectAllowed(guard, 'echo "$((1 << 2))"')
    expectBlocked(guard, `echo $(( $(echo x > ${DFILE}) + 1 ))`)
  })
})

describe('J2AI-05: Windows path spellings are normalized or fail closed', () => {
  const guard = mkGuard()

  it('extended / device namespaces and trailing dots/spaces cannot bypass denied roots', () => {
    if (!IS_WINDOWS) return
    expectBlocked(guard, `echo x > \\\\?\\${DENIED}\\a.txt`)
    expectBlocked(guard, `echo x > //?/${toPosix(DENIED)}/a.txt`)
    expectBlocked(guard, `echo x > \\\\.\\${DENIED}\\a.txt`)
    expectBlocked(guard, `echo x > //./${toPosix(DENIED)}/a.txt`)
    expectBlocked(guard, `echo x > ${DENIED}.\\a.txt`)
    expectBlocked(guard, `echo x > "${DENIED} \\a.txt"`)
    expectBlocked(guard, `echo x > ${DENIED}\\a.`)
    expectBlocked(guard, `echo x > /${DENIED[0].toLowerCase()}/${toPosix(DENIED).slice(3)}/a.txt`)
    // Local admin share alias of the same drive (\\localhost\D$\... -> D:\...)
    expectBlocked(guard, `echo x > \\\\localhost\\${DENIED[0]}$\\${DENIED.slice(3)}\\a.txt`)
    expectAllowed(guard, `echo x > /dev/null`)
    expectAllowed(guard, `echo x > ${DENIED}2\\a.txt`)
  })

  it('unmappable Windows spellings fail closed', () => {
    if (!IS_WINDOWS) return
    expectFailClosed(guard, `echo x > C:relative\\a.txt`)
    expectFailClosed(guard, `echo x > \\\\?\\Volume{01234567-89ab-cdef-0123-456789abcdef}\\a.txt`)
    expectFailClosed(guard, `echo x > \\\\.\\pipe\\evil`)
  })

  it('symlink / junction inside workspace pointing at denied root is blocked', () => {
    expect(symlinkCreated).toBe(true)
    const realGuard = new SandboxGuard({
      workspaceRoot: realWs,
      allowTempDirs: false,
      deniedPaths: [realDenied],
    })
    expectBlocked(realGuard, `echo x > ${path.join(realLink, 'a.txt')}`)
    const fileVerdict = realGuard.validateFileTarget(path.join(realLink, 'a.txt'))
    expect(fileVerdict.passed).toBe(false)
    expect(fileVerdict.reason ?? '').toContain('denied path')
    expect(realGuard.validateFileTarget(path.join(realWs, 'allowed.txt')).passed).toBe(true)
  })

  it('8.3 short names resolve through realpath to the denied root', () => {
    if (!IS_WINDOWS) return
    let shortDenied = realDenied
    try {
      const out = execSync(`cmd /d /c "for %I in ("${realDenied}") do @echo %~sI"`, {
        encoding: 'utf8',
        windowsHide: true,
      })
        .trim()
        .replace(/^"+|"+$/g, '')
      if (out && out.length > 0) shortDenied = out
    } catch {}
    if (shortDenied === realDenied) {
      // 8.3 generation disabled on this volume: nothing to exercise, but keep behavior explicit.
      expect(shortDenied).toBe(realDenied)
      return
    }
    const realGuard = new SandboxGuard({
      workspaceRoot: realWs,
      allowTempDirs: false,
      deniedPaths: [realDenied],
    })
    expectBlocked(realGuard, `echo x > ${path.join(shortDenied, 'a.txt')}`)
    const fileVerdict = realGuard.validateFileTarget(path.join(shortDenied, 'a.txt'))
    expect(fileVerdict.passed).toBe(false)
    expect(fileVerdict.reason ?? '').toContain('denied path')
  })

  it('validateFileTarget normalizes aliases and fails closed on unresolvable spellings', () => {
    if (!IS_WINDOWS) return
    for (const p of [
      `\\\\?\\${DENIED}\\MEMORY.md`,
      `//?/${toPosix(DENIED)}/MEMORY.md`,
      `\\\\.\\${DENIED}\\MEMORY.md`,
      `${DENIED}.\\MEMORY.md`,
      `${DENIED}\\..\\j2am-memory-denied\\MEMORY.md`,
    ]) {
      const verdict = guard.validateFileTarget(p)
      expect(verdict.passed, p).toBe(false)
      expect(verdict.reason ?? '').toContain('denied path')
    }
    const badDriveRelative = guard.validateFileTarget('C:relative\\a.txt')
    expect(badDriveRelative.passed).toBe(false)
    const badDevice = guard.validateFileTarget('\\\\?\\Volume{01234567-89ab-cdef-0123-456789abcdef}\\x.txt')
    expect(badDevice.passed).toBe(false)
    expect(guard.validateFileTarget(`${WS}\\allowed.txt`).passed).toBe(true)
    expect(guard.validateFileTarget('allowed.txt').passed).toBe(true)
  })
})

describe('J2AM regression: existing validation behavior preserved', () => {
  const guard = mkGuard()

  it('keeps fork bomb / rm -rf / format checks and normal allowed commands', () => {
    expect(guard.validateCommand(':(){ :|:& };:').violation).toBe('DANGEROUS_COMMAND')
    expect(guard.validateCommand('rm -rf /').passed).toBe(false)
    expect(guard.validateCommand('format C:').passed).toBe(false)
    expectAllowed(guard, 'echo hi > /dev/null 2>&1')
    expectAllowed(guard, 'echo hi 2>&1 | tee out.log')
    expectAllowed(guard, 'echo hi # > denied')
    expectAllowed(guard, 'cat < denied')
    expectAllowed(guard, 'echo x > ../outside-allowed.txt')
  })

  it('native (no deniedPaths) keeps prior permissive behavior', () => {
    const nativeGuard = new SandboxGuard({ workspaceRoot: WS })
    expectAllowed(nativeGuard, `echo x > ${DFILE}`)
    expectAllowed(nativeGuard, `cd ${DENIED} && echo x > a.txt`)
  })
})