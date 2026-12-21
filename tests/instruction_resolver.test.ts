import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import {
  InstructionResolver,
  MAX_IMPORT_DEPTH,
  globToRegExp,
  matchesAnyGlob,
  projectDirChain
} from '../src/main/agent/memory/InstructionResolver'

describe('InstructionResolver (CM-2.3 Claude Code alignment)', () => {
  let root: string
  let configDir: string
  let prevConfigDir: string | undefined

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-instr-resolver-'))
    configDir = path.join(root, 'config-home')
    fs.mkdirSync(configDir, { recursive: true })
    prevConfigDir = process.env.NEXUS_CONFIG_DIR
    process.env.NEXUS_CONFIG_DIR = configDir
    delete process.env.NEXUS_MANAGED_INSTRUCTIONS
    delete process.env.NEXUS_CLAUDE_MD_EXCLUDES
  })

  afterEach(() => {
    if (prevConfigDir === undefined) delete process.env.NEXUS_CONFIG_DIR
    else process.env.NEXUS_CONFIG_DIR = prevConfigDir
    fs.rmSync(root, { recursive: true, force: true })
  })

  function write(file: string, content: string): string {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content, 'utf-8')
    return file
  }

  it('globToRegExp supports *, **, ? within the safe subset', () => {
    expect(globToRegExp('*.md').test('a.md')).toBe(true)
    expect(globToRegExp('*.md').test('a/b.md')).toBe(false)
    expect(globToRegExp('**/vendor/**').test('a/vendor/b/c')).toBe(true)
    expect(globToRegExp('**/vendor/**').test('vendor/x')).toBe(true)
    expect(globToRegExp('a/**/b').test('a/x/y/b')).toBe(true)
    expect(globToRegExp('a/**/b').test('a/b')).toBe(true)
    // `**/` 是"任意层级(可空)"，不吞分隔符 → 不得匹配 a/xb
    expect(globToRegExp('a/**/b').test('a/xb')).toBe(false)
    expect(globToRegExp('a?c.md').test('abc.md')).toBe(true)
    // 元字符被转义，不解释为正则
    expect(globToRegExp('a.md').test('axmd')).toBe(false)
    expect(matchesAnyGlob('a/vendor/b.md', ['**/vendor/**'])).toBe(true)
    expect(matchesAnyGlob('a/b.md', ['**/vendor/**'])).toBe(false)
    // 连续 `**` 折叠，避免 `.*.*…` 回溯爆炸
    expect(globToRegExp('**/**/**/x').test('a/b/x')).toBe(true)
  })

  it('resolves the managed > user > project > local hierarchy in order', () => {
    const managedDir = path.join(root, 'managed')
    write(path.join(managedDir, 'NEXUS.md'), 'MANAGED-CONTENT')
    write(path.join(configDir, 'NEXUS.md'), 'USER-CONTENT')
    const ws = path.join(root, 'ws')
    fs.mkdirSync(path.join(ws, '.git'), { recursive: true })
    write(path.join(ws, 'NEXUS.md'), 'PROJECT-CONTENT')
    write(path.join(ws, 'NEXUS.local.md'), 'LOCAL-CONTENT')

    const resolved = new InstructionResolver({ workspaceRoot: ws, managedDir }).resolve()
    expect(resolved.map((r) => r.level)).toEqual(['managed', 'user', 'project', 'local'])
    expect(resolved[0].content).toContain('MANAGED-CONTENT')
    expect(resolved[1].content).toContain('USER-CONTENT')
    expect(resolved[2].content).toContain('PROJECT-CONTENT')
    expect(resolved[3].content).toContain('LOCAL-CONTENT')
  })

  it('walks upward from the workspace to the repository root', () => {
    fs.mkdirSync(path.join(root, '.git'), { recursive: true })
    write(path.join(root, 'AGENTS.md'), 'ROOT-LEVEL')
    const ws = path.join(root, 'pkg', 'sub')
    fs.mkdirSync(ws, { recursive: true })
    write(path.join(ws, 'NEXUS.md'), 'INNER-LEVEL')

    const chain = projectDirChain(ws)
    expect(chain[0]).toBe(root)
    expect(chain[chain.length - 1]).toBe(ws)

    const resolved = new InstructionResolver({ workspaceRoot: ws }).resolve()
    const projectContents = resolved.filter((r) => r.level === 'project').map((r) => r.content)
    expect(projectContents.join('\n')).toContain('ROOT-LEVEL')
    expect(projectContents.join('\n')).toContain('INNER-LEVEL')
  })

  it('expands @import recursively up to MAX_IMPORT_DEPTH and blocks the overflow', () => {
    const ws = path.join(root, 'ws')
    fs.mkdirSync(path.join(ws, '.git'), { recursive: true })
    // NEXUS → a → b → c → d → e : 允许 4 次 import (a..d), e 被深度限制挡下
    write(path.join(ws, 'a.md'), 'A\n@b.md')
    write(path.join(ws, 'b.md'), 'B\n@c.md')
    write(path.join(ws, 'c.md'), 'C\n@d.md')
    write(path.join(ws, 'd.md'), 'D\n@e.md')
    write(path.join(ws, 'e.md'), 'E-SHOULD-NOT-APPEAR')
    write(path.join(ws, 'NEXUS.md'), '@a.md')

    const resolved = new InstructionResolver({ workspaceRoot: ws }).resolve()
    const content = resolved[0].content
    for (const marker of ['A', 'B', 'C', 'D']) expect(content).toContain(marker)
    expect(content).not.toContain('E-SHOULD-NOT-APPEAR')
    expect(content).toContain(`depth limit (${MAX_IMPORT_DEPTH}) reached`)
  })

  it('skips cyclic @import chains instead of looping', () => {
    const ws = path.join(root, 'ws')
    fs.mkdirSync(path.join(ws, '.git'), { recursive: true })
    write(path.join(ws, 'a.md'), 'A-BODY\n@b.md')
    write(path.join(ws, 'b.md'), 'B-BODY\n@a.md')
    write(path.join(ws, 'NEXUS.md'), '@a.md')

    const resolved = new InstructionResolver({ workspaceRoot: ws }).resolve()
    expect(resolved[0].content).toContain('A-BODY')
    expect(resolved[0].content).toContain('B-BODY')
    expect(resolved[0].content).toContain('cycle skipped')
  })

  it('honours claudeMdExcludes globs', () => {
    const ws = path.join(root, 'ws')
    fs.mkdirSync(path.join(ws, '.git'), { recursive: true })
    write(path.join(ws, 'NEXUS.md'), 'KEEP-ME')

    const excluded = new InstructionResolver({ workspaceRoot: ws, excludes: ['**/NEXUS.md'] }).resolve()
    expect(excluded.length).toBe(0)

    const kept = new InstructionResolver({ workspaceRoot: ws, excludes: ['**/other.md'] }).resolve()
    expect(kept[0].content).toContain('KEEP-ME')
  })

  it('caps imported on-demand files at the character budget', () => {
    const ws = path.join(root, 'ws')
    fs.mkdirSync(path.join(ws, '.git'), { recursive: true })
    write(path.join(ws, 'big.md'), 'HEAD\n' + 'Z'.repeat(50_000) + '\nTAIL')
    write(path.join(ws, 'NEXUS.md'), '@big.md')

    const resolved = new InstructionResolver({ workspaceRoot: ws }).resolve()
    expect(resolved[0].content).toContain('HEAD')
    expect(resolved[0].content).not.toContain('TAIL')
    expect(resolved[0].content).toContain('truncated to 40000 chars')
  })

  // CM-2.4：`.nexus/instructions/*.md` 规则文件（.claude/rules 的 nexus 等价物）
  it('loads .nexus/instructions rule files with frontmatter stripped', () => {
    const ws = path.join(root, 'ws')
    fs.mkdirSync(path.join(ws, '.git'), { recursive: true })
    write(path.join(ws, 'NEXUS.md'), 'BASE')
    write(
      path.join(ws, '.nexus', 'instructions', 'testing.md'),
      '---\ndescription: how to run tests\nglobs: ["**/*.test.ts"]\n---\nAlways run bun test before committing.'
    )

    const resolved = new InstructionResolver({ workspaceRoot: ws }).resolve()
    const rules = resolved.filter((r) => r.level === 'rules')
    expect(rules.length).toBe(1)
    expect(rules[0].name).toBe('testing.md')
    expect(rules[0].description).toBe('how to run tests')
    expect(rules[0].content).toContain('Always run bun test before committing.')
    expect(rules[0].content).not.toContain('description:')
    expect(rules[0].content).not.toContain('globs:')
  })

  it('loads user-level ~/.nexus/instructions rules too', () => {
    const ws = path.join(root, 'ws')
    fs.mkdirSync(path.join(ws, '.git'), { recursive: true })
    write(path.join(ws, 'NEXUS.md'), 'BASE')
    write(path.join(configDir, 'instructions', 'personal.md'), 'Prefer concise Chinese responses.')

    const resolved = new InstructionResolver({ workspaceRoot: ws }).resolve()
    const rules = resolved.filter((r) => r.level === 'rules')
    expect(rules.some((r) => r.content.includes('Prefer concise Chinese responses.'))).toBe(true)
  })

  // 审查修复：安全边界 / 去重 / frontmatter 健壮性
  it('refuses @import targets outside the allowed roots', () => {
    const ws = path.join(root, 'ws')
    fs.mkdirSync(path.join(ws, '.git'), { recursive: true })
    const outside = write(path.join(root, 'outside-secret.md'), 'TOP-SECRET-OUTSIDE')
    write(path.join(ws, 'NEXUS.md'), `@${outside}`)

    const resolved = new InstructionResolver({ workspaceRoot: ws }).resolve()
    expect(resolved[0].content).not.toContain('TOP-SECRET-OUTSIDE')
    expect(resolved[0].content).toContain('outside allowed roots')
  })

  it('expands a diamond @import only once (global dedupe)', () => {
    const ws = path.join(root, 'ws')
    fs.mkdirSync(path.join(ws, '.git'), { recursive: true })
    write(path.join(ws, 'd.md'), 'D-UNIQUE-BODY')
    write(path.join(ws, 'b.md'), 'B\n@d.md')
    write(path.join(ws, 'c.md'), 'C\n@d.md')
    write(path.join(ws, 'NEXUS.md'), 'ROOT\n@b.md\n@c.md')

    const resolved = new InstructionResolver({ workspaceRoot: ws }).resolve()
    const occurrences = resolved[0].content.split('D-UNIQUE-BODY').length - 1
    expect(occurrences).toBe(1)
  })

  it('handles malformed rule frontmatter without leaking fences', () => {
    const ws = path.join(root, 'ws')
    fs.mkdirSync(path.join(ws, '.git'), { recursive: true })
    write(path.join(ws, 'NEXUS.md'), 'BASE')
    write(path.join(ws, '.nexus', 'instructions', 'unclosed.md'), '---\ndescription: broken\nBODY-KEPT')
    write(path.join(ws, '.nexus', 'instructions', 'empty.md'), '---\ndescription: only frontmatter\n---\n')

    const resolved = new InstructionResolver({ workspaceRoot: ws }).resolve()
    const rules = resolved.filter((r) => r.level === 'rules')
    const unclosed = rules.find((r) => r.name === 'unclosed.md')
    expect(unclosed?.content).toContain('BODY-KEPT')
    expect(unclosed?.content).not.toContain('---')
    // 纯 frontmatter（正文为空）不应产生空 rules 条目
    expect(rules.some((r) => r.name === 'empty.md')).toBe(false)
  })

  it('does not let an empty description swallow the next line', () => {
    const ws = path.join(root, 'ws')
    fs.mkdirSync(path.join(ws, '.git'), { recursive: true })
    write(path.join(ws, 'NEXUS.md'), 'BASE')
    write(path.join(ws, '.nexus', 'instructions', 'r.md'), '---\ndescription:\nglobs: ["**/*.ts"]\n---\nRULE-BODY')

    const resolved = new InstructionResolver({ workspaceRoot: ws }).resolve()
    const rule = resolved.find((r) => r.level === 'rules')
    expect(rule?.description).toBeUndefined()
    expect(rule?.content).toBe('RULE-BODY')
  })

  // 对比审查修复：代码围栏 / 跨顶层文件去重 / excludes 作用面
  it('does not expand @import inside fenced code blocks', () => {
    const ws = path.join(root, 'ws')
    fs.mkdirSync(path.join(ws, '.git'), { recursive: true })
    write(path.join(ws, 'fenced.md'), 'FENCED-TARGET-BODY')
    write(path.join(ws, 'NEXUS.md'), 'REAL\n\n```\n@fenced.md\n```\n')

    const resolved = new InstructionResolver({ workspaceRoot: ws }).resolve()
    expect(resolved[0].content).toContain('@fenced.md')
    expect(resolved[0].content).not.toContain('FENCED-TARGET-BODY')
  })

  it('dedupes an @import shared across two top-level instruction files', () => {
    const ws = path.join(root, 'ws')
    fs.mkdirSync(path.join(ws, '.git'), { recursive: true })
    write(path.join(ws, 'shared.md'), 'SHARED-UNIQUE-BODY')
    write(path.join(ws, 'NEXUS.md'), 'ROOT\n@shared.md')
    // user 层用绝对路径指向同一物理文件
    write(path.join(configDir, 'NEXUS.md'), `USER\n@${path.join(ws, 'shared.md')}`)

    const resolved = new InstructionResolver({ workspaceRoot: ws }).resolve()
    const occurrences = resolved.map((r) => r.content).join('\n').split('SHARED-UNIQUE-BODY').length - 1
    expect(occurrences).toBe(1)
  })

  it('applies claudeMdExcludes to imported files and rule files', () => {
    const ws = path.join(root, 'ws')
    fs.mkdirSync(path.join(ws, '.git'), { recursive: true })
    write(path.join(ws, 'vendor', 'noisy.md'), 'VENDOR-BODY')
    write(path.join(ws, 'NEXUS.md'), '@vendor/noisy.md')
    write(path.join(ws, '.nexus', 'instructions', 'skipme.md'), 'RULE-SKIP-BODY')

    const resolved = new InstructionResolver({ workspaceRoot: ws, excludes: ['**/vendor/**', '**/skipme.md'] }).resolve()
    const all = resolved.map((r) => r.content).join('\n')
    expect(all).not.toContain('VENDOR-BODY')
    expect(all).not.toContain('RULE-SKIP-BODY')
  })
})
