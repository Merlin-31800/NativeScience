import { describe, it, expect } from 'bun:test'
import {
  getProjectHash,
  getAutoMemPath,
  resolveMemoryDirectoryOverride,
  buildMemoryDirectorySources,
  validateMemoryPath,
  truncateEntrypointContent,
  MAX_ENTRYPOINT_LINES,
  MAX_ENTRYPOINT_BYTES
} from '../src/main/agent/memory/paths'
import { MemoryManager } from '../src/main/agent/memory/MemoryManager'
import * as os from 'os'
import * as path from 'path'

describe('Memory Paths & Security', () => {
  it('should generate consistent project hash regardless of path casing or trailing slashes on Windows', () => {
    const hash1 = getProjectHash('D:\\Agent')
    const hash2 = getProjectHash('d:\\agent\\')
    const hash3 = getProjectHash('D:/Agent')
    if (process.platform === 'win32') expect(hash1).toBe(hash2)
    else expect(hash1).not.toBe(hash2)
    expect(getProjectHash('D:\\Agent\\')).toBe(hash1)
    expect(hash1).toBe(hash3)
    expect(hash1.length).toBeGreaterThan(8)
  })

  it('should resolve default auto memory path under ~/.nexus/projects/{hash}/memory', () => {
    const memPath = getAutoMemPath('d:\\Agent')
    const expectedBase = path.join(os.homedir(), '.nexus', 'projects')
    expect(memPath.startsWith(expectedBase)).toBe(true)
    expect(memPath.endsWith(path.join('memory', '')) || memPath.endsWith('memory')).toBe(true)
  })

  it('should respect custom memory path override if provided', () => {
    const custom = path.join(os.tmpdir(), 'nexus-custom-memory')
    const memPath = getAutoMemPath('d:\\Agent', { customDir: custom })
    expect(memPath).toBe(custom)
  })

  it('uses only trusted source precedence and gives the absolute environment override highest priority', () => {
    const previous = process.env.NEXUS_MEMORY_DIR
    const directory = (name: string) => path.join(os.tmpdir(), 'nexus-source-tests', name)
    const sources = { policySettings: { autoMemoryDirectory: directory('policy') }, flagSettings: { autoMemoryDirectory: directory('flag') },
      localSettings: { autoMemoryDirectory: directory('local') }, userSettings: { autoMemoryDirectory: directory('user') },
      projectSettings: { autoMemoryDirectory: directory('untrusted-project') } }
    try {
      process.env.NEXUS_MEMORY_DIR = directory('environment')
      expect(resolveMemoryDirectoryOverride({ sources, customDir: directory('explicit-flag') })).toBe(directory('environment'))
      delete process.env.NEXUS_MEMORY_DIR
      expect(resolveMemoryDirectoryOverride({ sources, customDir: directory('explicit-flag') })).toBe(directory('policy'))
      delete (sources as Partial<typeof sources>).policySettings
      expect(resolveMemoryDirectoryOverride({ sources, customDir: directory('explicit-flag') })).toBe(directory('explicit-flag'))
      expect(resolveMemoryDirectoryOverride({ sources })).toBe(directory('flag'))
      delete (sources as Partial<typeof sources>).flagSettings
      expect(resolveMemoryDirectoryOverride({ sources })).toBe(directory('local'))
      delete (sources as Partial<typeof sources>).localSettings
      expect(resolveMemoryDirectoryOverride({ sources })).toBe(directory('user'))
      delete (sources as Partial<typeof sources>).userSettings
      expect(resolveMemoryDirectoryOverride({ sources })).toBeUndefined()
    } finally { if (previous === undefined) delete process.env.NEXUS_MEMORY_DIR; else process.env.NEXUS_MEMORY_DIR = previous }
  })

  it('expands trusted setting tilde, rejects home-wide and unsafe roots, and never expands environment tilde', () => {
    const previous = process.env.NEXUS_MEMORY_DIR
    try {
      delete process.env.NEXUS_MEMORY_DIR
      expect(resolveMemoryDirectoryOverride({ autoMemoryDirectory: '~/nexus-memory-fixture/topics' })).toBe(path.join(os.homedir(), 'nexus-memory-fixture', 'topics'))
      for (const candidate of ['~', '~/', '~/.', '~/..', '~/a/..', '../relative', path.parse(os.tmpdir()).root, '\\\\server\\share', 'bad\x01path']) {
        expect(resolveMemoryDirectoryOverride({ autoMemoryDirectory: candidate })).toBeUndefined()
      }
      process.env.NEXUS_MEMORY_DIR = '~/environment-must-be-absolute'
      expect(resolveMemoryDirectoryOverride({ autoMemoryDirectory: '~/trusted-fallback' })).toBe(path.join(os.homedir(), 'trusted-fallback'))
      expect(resolveMemoryDirectoryOverride({ sources: { policySettings: { autoMemoryDirectory: '/' }, userSettings: { autoMemoryDirectory: '~/lower-priority' } } })).toBeUndefined()
    } finally { if (previous === undefined) delete process.env.NEXUS_MEMORY_DIR; else process.env.NEXUS_MEMORY_DIR = previous }
  })

  it('CM-2.4 buildMemoryDirectorySources maps config to the policy layer and feeds MemoryManager', () => {
    expect(buildMemoryDirectorySources(undefined)).toBeUndefined()
    const policyDir = path.join(os.tmpdir(), 'nexus-src-policy')
    expect(buildMemoryDirectorySources(policyDir)).toEqual({ policySettings: { autoMemoryDirectory: policyDir } })

    const previous = process.env.NEXUS_MEMORY_DIR
    try {
      delete process.env.NEXUS_MEMORY_DIR
      const manager = new MemoryManager({ workspaceRoot: os.tmpdir(), sources: buildMemoryDirectorySources(policyDir) })
      expect(manager.getMemoryDir()).toBe(policyDir)
    } finally {
      if (previous === undefined) delete process.env.NEXUS_MEMORY_DIR
      else process.env.NEXUS_MEMORY_DIR = previous
    }
  })

  it('should validate memory paths and reject dangerous paths', () => {
    // Valid path
    expect(validateMemoryPath(path.join(os.tmpdir(), 'safe', 'project', '.nexus', 'memory'))).toBe(true)
    expect(validateMemoryPath(path.join(os.homedir(), '.nexus', 'projects', 'abc', 'memory'))).toBe(true)

    // Dangerous / invalid paths
    expect(validateMemoryPath('')).toBe(false)
    expect(validateMemoryPath('../relative/path')).toBe(false)
    expect(validateMemoryPath(path.parse(os.tmpdir()).root)).toBe(false)
    expect(validateMemoryPath('/')).toBe(false)
    expect(validateMemoryPath('/a')).toBe(false)
    expect(validateMemoryPath('\\\\server\\share\\memory')).toBe(false)
    expect(validateMemoryPath(path.join(os.tmpdir(), 'test\0hidden'))).toBe(false)

    // Strict containment against base directory
    const base = path.join(os.tmpdir(), 'projects', 'memory')
    expect(validateMemoryPath(path.join(base, 'topic.md'), base)).toBe(true)
    expect(validateMemoryPath(path.join(base, '..', 'other', 'evil.md'), base)).toBe(false)
    expect(validateMemoryPath(path.join(base, '../../../../Windows/System32/evil.dll'), base)).toBe(false)
  })
})

describe('MEMORY.md Entrypoint Truncation', () => {
  it('should keep content intact if within line and byte limits', () => {
    const content = `- [User Role](user_role.md) — Senior full stack engineer\n- [Test Policy](feedback_test.md) — Always run bun test`
    const res = truncateEntrypointContent(content)
    expect(res.wasLineTruncated).toBe(false)
    expect(res.wasByteTruncated).toBe(false)
    expect(res.content).toBe(content)
    expect(res.lineCount).toBe(2)
  })

  it('should truncate lines if exceeding MAX_ENTRYPOINT_LINES (200)', () => {
    const lines: string[] = []
    for (let i = 1; i <= 250; i++) {
      lines.push(`- [Entry ${i}](entry_${i}.md) — Description for item ${i}`)
    }
    const raw = lines.join('\n')
    const res = truncateEntrypointContent(raw)
    expect(res.wasLineTruncated).toBe(true)
    expect(res.content.split('\n').filter(l => l.startsWith('- [Entry')).length).toBe(MAX_ENTRYPOINT_LINES)
    expect(res.content).toContain('WARNING: MEMORY.md is')
  })

  it('should truncate bytes if exceeding MAX_ENTRYPOINT_BYTES (25,000)', () => {
    // 100 lines but each line has 300 characters -> ~30,000 bytes
    const lines: string[] = []
    for (let i = 1; i <= 100; i++) {
      lines.push(`- [Entry ${i}](entry_${i}.md) — ${'A'.repeat(280)}`)
    }
    const raw = lines.join('\n')
    const res = truncateEntrypointContent(raw)
    expect(res.wasByteTruncated).toBe(true)
    expect(res.byteCount).toBeGreaterThan(MAX_ENTRYPOINT_BYTES)
    expect(res.content.length).toBeLessThan(MAX_ENTRYPOINT_BYTES + 300)
    expect(res.content).toContain('WARNING: MEMORY.md is')
  })
})
