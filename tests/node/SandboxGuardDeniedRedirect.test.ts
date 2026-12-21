import { describe, expect, it } from 'vitest'
import path from 'node:path'
import { homedir } from 'node:os'
import { SandboxGuard } from '../../src/main/agent/sandbox/SandboxGuard'

/**
 * J2AD: command-level deniedPaths redirection guard.
 *
 * All paths are synthetic under D:\Temp and never written to disk.
 */
const IS_WIN = process.platform === 'win32'
const BASE = IS_WIN ? 'D:\\Temp' : '/tmp'
const WORKSPACE = path.join(BASE, 'j2ad-memory-workspace')
const DENIED = path.join(BASE, 'j2ad-memory-denied')
const SPACED_DENIED = path.join(BASE, 'j2ad-memory-denied dir')
const guard = new SandboxGuard({
  workspaceRoot: WORKSPACE,
  deniedPaths: [DENIED],
})
const spacedGuard = new SandboxGuard({
  workspaceRoot: WORKSPACE,
  deniedPaths: [SPACED_DENIED],
})
const nativeGuard = new SandboxGuard({ workspaceRoot: WORKSPACE })

const deniedFile = (name = 'MEMORY.md'): string => path.join(DENIED, name)
const spacedFile = (name = 'MEMORY.md'): string => path.join(SPACED_DENIED, name)

function expectBlocked(command: string): void {
  const verdict = guard.validateCommand(command)
  expect(verdict.passed, command).toBe(false)
  expect(verdict.violation, command).toBe('DANGEROUS_COMMAND')
  expect(verdict.reason, command).toContain('denied path')
}

function expectSpacedBlocked(command: string): void {
  const verdict = spacedGuard.validateCommand(command)
  expect(verdict.passed, command).toBe(false)
  expect(verdict.violation, command).toBe('DANGEROUS_COMMAND')
  expect(verdict.reason, command).toContain('denied path')
}

describe('J2AD SandboxGuard deniedPaths redirect guard', () => {
  it('leaves behavior unchanged when deniedPaths is empty (native default)', () => {
    for (const command of [
      'echo x > anything/file.txt',
      'echo x >> anything/file.txt',
      'echo x 2> anything/err.txt',
      'cmd &> anything/all.txt',
      'echo x 1>| anything/clobber.txt',
      'echo x > $VAR',
      'echo x > /dev/null 2>&1',
    ]) {
      expect(nativeGuard.validateCommand(command).passed, command).toBe(true)
    }
    expect(nativeGuard.validateCommand('rm -rf /').passed).toBe(false)
    expect(nativeGuard.validateCommand('format C: /y').passed).toBe(false)
    expect(nativeGuard.validateCommand(':(){ :|:& };:').passed).toBe(false)
  })

  it('blocks every supported write redirection operator into a denied path', () => {
    const f = deniedFile()
    expectBlocked(`echo x > ${f}`)
    expectBlocked(`echo x >> ${f}`)
    expectBlocked(`echo x >| ${f}`)
    expectBlocked(`echo x 2> ${f}`)
    expectBlocked(`echo x 2>> ${f}`)
    expectBlocked(`echo x 1>| ${f}`)
    expectBlocked(`echo x >${f}`)
    expectBlocked(`echo x >>${f}`)
    expectBlocked(`echo x 2>${f}`)
    expectBlocked(`echo x 1>|${f}`)
    expectBlocked(`cmd &> ${f}`)
    expectBlocked(`cmd &>> ${f}`)
    expectBlocked(`cmd &>${f}`)
    expectBlocked(`cmd &>>${f}`)
    expectBlocked(`cmd >& ${f}`)
  })

  it('handles quoted, spaced, relative, absolute, and ../ targets', () => {
    expectSpacedBlocked(`echo x > "${spacedFile('with space.txt')}"`)
    expectSpacedBlocked(`echo x >> '${spacedFile('with space.txt')}'`)
    expectSpacedBlocked(`echo x > ${SPACED_DENIED.replace(' ', '\\ ')}/escaped.txt`)
    expectSpacedBlocked(`echo x > "${SPACED_DENIED}"`)
    expectSpacedBlocked(`echo x 2> "${spacedFile('err log.txt')}"`)

    expectBlocked(`echo x > ${deniedFile('plain.txt')}`)
    expectBlocked(`echo x > "${DENIED}"`)
    // Relative traversal from the workspace root into a sibling denied root.
    expectBlocked('echo x > ../j2ad-memory-denied/MEMORY.md')
    expectBlocked('echo x > "../j2ad-memory-denied/MEMORY.md"')
    expectBlocked('echo x >> ../j2ad-memory-denied/sub/../MEMORY.md')

    // Denied directory nested inside the workspace via relative and absolute paths.
    const innerDenied = path.join(WORKSPACE, '.j3a-denied-memory')
    const innerGuard = new SandboxGuard({ workspaceRoot: WORKSPACE, deniedPaths: [innerDenied] })
    for (const command of [
      'echo x > .j3a-denied-memory/topic.md',
      'echo x > ./.j3a-denied-memory/topic.md',
      `echo x > ${path.join(innerDenied, 'topic.md')}`,
    ]) {
      expect(innerGuard.validateCommand(command).passed, command).toBe(false)
    }
    expect(innerGuard.validateCommand('echo x > .j3a-allowed/topic.md').passed).toBe(true)
  })

  it('normalizes Windows slashes and case-insensitively matches denied roots on win32', () => {
    if (!IS_WIN) return
    expectBlocked(`echo x > ${DENIED.replace(/\\/g, '/')}/fwd.txt`)
    expectBlocked(`echo x > ${DENIED}\\back.txt`)
    expectBlocked(`echo x > ${DENIED.toUpperCase()}\\UPPER.txt`)
    expectBlocked(`echo x >> ${DENIED.toLowerCase()}/lower.txt`)
    expectBlocked(`echo x > "${DENIED.toUpperCase()}\\Q U O T E D.txt"`)
    expectBlocked(`echo x > ${WORKSPACE}\\..\\j2ad-memory-denied\\rel.txt`)
  })

  it('expands leading ~ before matching denied roots', () => {
    const homeDenied = path.join(homedir(), '.nexus', 'projects', 'j2ad-probe', 'memory')
    const homeGuard = new SandboxGuard({ workspaceRoot: WORKSPACE, deniedPaths: [homeDenied] })
    const rel = path.relative(homedir(), path.join(homeDenied, 'MEMORY.md')).replace(/\\/g, '/')
    const verdict = homeGuard.validateCommand(`echo x > ~/${rel}`)
    expect(verdict.passed).toBe(false)
    expect(verdict.reason).toContain('denied path')
  })

  it('blocks denied targets in multi-redirect and chained commands but allows the allowed redirect', () => {
    expectBlocked(`echo a > allowed.txt 2> ${deniedFile()}`)
    expectBlocked(`echo a > allowed.txt && echo b >> ${deniedFile()}`)
    expectBlocked(`echo a > allowed.txt; echo b > ${deniedFile()}`)
    expectBlocked(`echo a | tee out.txt 2> ${deniedFile()}`)
    expect(guard.validateCommand('echo a > allowed.txt 2>&1').passed).toBe(true)
    expect(guard.validateCommand('echo a && echo b > allowed.txt').passed).toBe(true)
  })

  it('fails closed for dynamic, empty, process-substitution, and unclosed-quote redirect targets', () => {
    for (const command of [
      'echo x > $VAR',
      'echo x >> "$OUT_FILE"',
      'echo x > ${OUT_FILE}.txt',
      'echo x > $(printf evil)',
      'echo x > `printf evil`',
      'echo x > %TEMP%\\evil.txt',
      'echo x > >(cat)',
      'echo x > ~otheruser/evil.txt',
      'echo x >',
      'echo x > ""',
      `echo x > "${deniedFile()}`,
    ]) {
      const verdict = guard.validateCommand(command)
      expect(verdict.passed, command).toBe(false)
      expect(verdict.violation, command).toBe('DANGEROUS_COMMAND')
      expect(verdict.reason, command).toContain('denied path')
    }
  })

  it('does not misclassify quoted/escaped arguments or safe redirect targets', () => {
    for (const command of [
      'echo "a > b"',
      `echo "> ${deniedFile()}"`,
      `echo '>> ${deniedFile()}'`,
      `echo a \\> ${deniedFile()}`,
      `printf '%s\\n' "x > ${deniedFile()}"`,
      `echo x > allowed/file.txt`,
      `echo x > "${path.join(WORKSPACE, 'dir with space', 'file.txt')}"`,
      `echo x > allowed\\ file.txt`,
      'echo x > ../outside-allowed.txt',
      'echo x > /dev/null',
      'echo hi > /dev/null 2>&1',
      'cmd 2>&1 | tee out.log',
      'cmd >&2',
      'cmd >&-',
      `echo hi # > ${deniedFile()}`,
      `cat < ${deniedFile()}`,
    ]) {
      const verdict = guard.validateCommand(command)
      expect(verdict.passed, `${command} -> ${verdict.reason}`).toBe(true)
    }
  })

  it('keeps prior catastrophic-command blocks and messages intact when deniedPaths is set', () => {
    const fork = guard.validateCommand(':(){ :|:& };:')
    expect(fork).toMatchObject({ passed: false, violation: 'DANGEROUS_COMMAND' })
    expect(fork.reason).toBe('Fork bomb execution blocked')

    const rm = guard.validateCommand('rm -rf /')
    expect(rm.passed).toBe(false)
    expect(rm.reason).toBe('Recursive deletion of root filesystem blocked')

    const fmt = guard.validateCommand('format C: /y')
    expect(fmt.passed).toBe(false)
    expect(fmt.reason).toBe('Destructive drive format / system wipe command blocked')
  })
})