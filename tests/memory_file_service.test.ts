import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import * as os from 'node:os'
import { MemoryFileService, MemoryApiError, MAX_MEMORY_FILE_BYTES } from '../src/main/agent/memory/MemoryFileService'
import { getProjectHash, sanitizeProjectPath, canonicalGitRoot, truncateEntrypointContent } from '../src/main/agent/memory/paths'
import { migrateLegacyMemory } from '../src/main/agent/memory/legacyMigration'
import { MemoryManager } from '../src/main/agent/memory/MemoryManager'

describe('memory file API: real filesystem boundaries and revisions', () => {
  let root: string, service: MemoryFileService, projectId: string, dir: string
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-memory-api-'))
    projectId = sanitizeProjectPath(root)
    dir = path.join(root, 'config', 'projects', projectId, 'memory')
    service = new MemoryFileService({ cwd: root, configDir: path.join(root, 'config') })
  })
  afterEach(async () => { await fs.rm(root, { recursive: true, force: true }) })
  it('lists current missing project, nested markdown, exact metadata and index first', async () => {
    expect((await service.projects())[0]).toMatchObject({ id: projectId, exists: false, isCurrent: true })
    await service.write({ projectId, path: 'topics/feedback.md', content: '---\nname: rule\ndescription: use real sqlite\ntype: feedback\n---\nhello' })
    await service.write({ projectId, path: 'MEMORY.md', content: '- [rule](topics/feedback.md)' })
    const files = await service.files(projectId)
    expect(files.map(f => f.path)).toEqual(['MEMORY.md', 'topics/feedback.md'])
    expect(files[1]).toMatchObject({ type: 'feedback', description: 'use real sqlite' })
    expect((await service.projects())[0].fileCount).toBe(2)
  })
  it('serializes concurrent revision writes so stale save cannot overwrite the winner', async () => {
    const first = await service.write({ projectId, path: 'MEMORY.md', content: 'original' })
    const input = { projectId, path: 'MEMORY.md', expectedUpdatedAt: first.updatedAt, expectedBytes: first.bytes }
    const results = await Promise.allSettled([service.write({ ...input, content: 'winner-longer' }), service.write({ ...input, content: 'loser' })])
    const winner = results.find(result => result.status === 'fulfilled') as PromiseFulfilledResult<{ content: string }>
    const loser = results.find(result => result.status === 'rejected') as PromiseRejectedResult
    expect(results.filter(result => result.status === 'fulfilled').length).toBe(1)
    expect(results.filter(result => result.status === 'rejected').length).toBe(1)
    expect(loser.reason.status).toBe(409)
    expect((await service.read(projectId, 'MEMORY.md')).content).toBe(winner.value.content)
    expect((await fs.readdir(dir)).some(f => f.endsWith('.tmp'))).toBe(false)
  })
  it('rejects traversal, control characters, absolute paths and malformed revisions', async () => {
    for (const target of ['../escape.md', 'C:/escape.md', 'a\x01.md', 'x/../../escape.md', 'x/.hidden/../a.md']) {
      await expect(service.write({ projectId, path: target, content: 'bad' })).rejects.toBeInstanceOf(MemoryApiError)
    }
    await expect(service.files('bad\x7fproject')).rejects.toMatchObject({ status: 400 })
    await expect(service.write({ projectId, path: 'x.md', content: '', expectedBytes: 0 })).rejects.toMatchObject({ status: 400 })
  })
  it('rejects directory junction escapes and leaves external data unchanged', async () => {
    const outside = path.join(root, 'outside')
    await fs.mkdir(outside); await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(outside, 'secret.md'), 'outside')
    await fs.symlink(outside, path.join(dir, 'jump'), 'junction')
    await expect(service.read(projectId, 'jump/secret.md')).rejects.toMatchObject({ status: 403 })
    await expect(service.write({ projectId, path: 'jump/secret.md', content: 'overwrite' })).rejects.toMatchObject({ status: 403 })
    expect(await fs.readFile(path.join(outside, 'secret.md'), 'utf8')).toBe('outside')
    expect((await service.files(projectId)).length).toBe(0)
  })
  it('manager rejects an escaping project junction before initialization or migration', async () => {
    const previous = process.env.NEXUS_CONFIG_DIR
    process.env.NEXUS_CONFIG_DIR = path.join(root, 'config')
    try {
      const outside = path.join(root, 'outside-project')
      await fs.mkdir(outside); await fs.mkdir(path.join(root, 'config', 'projects'), { recursive: true })
      await fs.symlink(outside, path.join(root, 'config', 'projects', projectId), 'junction')
      const manager = new MemoryManager({ workspaceRoot: root })
      await expect(manager.ensureMemoryDir()).rejects.toMatchObject({ status: 403 })
      expect(await fs.readdir(outside)).toEqual([])
    } finally { if (previous === undefined) delete process.env.NEXUS_CONFIG_DIR; else process.env.NEXUS_CONFIG_DIR = previous }
  })
  it('uses UTF-8 byte limit at API boundary and a 25000-character prompt cap', async () => {
    await expect(service.write({ projectId, path: 'large.md', content: '中'.repeat(Math.floor(MAX_MEMORY_FILE_BYTES / 3) + 1) })).rejects.toMatchObject({ status: 400 })
    const text = '中'.repeat(24000)
    expect(truncateEntrypointContent(text).content).toBe(text)
    expect(truncateEntrypointContent(text).wasByteTruncated).toBe(false)
  })
  it('caps file discovery at 500 while excluding hidden and non-markdown files', async () => {
    await fs.mkdir(dir, { recursive: true })
    await Promise.all(Array.from({ length: 505 }, (_, i) => fs.writeFile(path.join(dir, `topic-${i}.md`), 'x')))
    await fs.writeFile(path.join(dir, '.hidden.md'), 'hidden'); await fs.writeFile(path.join(dir, 'notes.txt'), 'text')
    const files = await service.files(projectId)
    expect(files.length).toBe(500)
    expect(files.some(file => file.name === '.hidden.md' || file.name === 'notes.txt')).toBe(false)
  })
  it('reserves the root index at the discovery cap before earlier names and nested topics', async () => {
    const nested = path.join(dir, '!topics')
    await fs.mkdir(nested, { recursive: true })
    await fs.writeFile(path.join(dir, 'MEMORY.md'), '- [topic](!000.md)')
    await Promise.all(Array.from({ length: 505 }, (_, i) => fs.writeFile(path.join(dir, `!${String(i).padStart(3, '0')}.md`), 'root topic')))
    await Promise.all(Array.from({ length: 505 }, (_, i) => fs.writeFile(path.join(nested, `!${String(i).padStart(3, '0')}.md`), 'nested topic')))
    const files = await service.files(projectId)
    expect(files.length).toBe(500)
    expect(files[0]).toMatchObject({ path: 'MEMORY.md', isIndex: true })
    expect(files.filter(file => file.isIndex)).toHaveLength(1)
  })
  it('trusted custom directory uses the same UI and manager location', async () => {
    const previous = process.env.NEXUS_MEMORY_DIR
    process.env.NEXUS_MEMORY_DIR = path.join(root, 'override')
    try {
      const custom = new MemoryFileService({ cwd: root, configDir: path.join(root, 'config') })
      await custom.write({ projectId, path: 'MEMORY.md', content: 'custom' })
      expect((await custom.projects())[0].memoryDir).toBe(process.env.NEXUS_MEMORY_DIR!)
      expect(await fs.readFile(path.join(root, 'override', 'MEMORY.md'), 'utf8')).toBe('custom')
    } finally { if (previous === undefined) delete process.env.NEXUS_MEMORY_DIR; else process.env.NEXUS_MEMORY_DIR = previous }
  })
  it('trusted user directory resolves identically for manager and UI and environment overrides both', async () => {
    const previous = process.env.NEXUS_MEMORY_DIR
    try {
      delete process.env.NEXUS_MEMORY_DIR
      const userDir = path.join(root, 'user-memory')
      const makeService = () => new MemoryFileService({ cwd: root, configDir: path.join(root, 'config'), autoMemoryDirectory: userDir })
      const makeManager = () => new MemoryManager({ workspaceRoot: root, autoMemoryDirectory: userDir })
      let custom = makeService(), manager = makeManager()
      await manager.ensureMemoryDir()
      expect(manager.getMemoryDir()).toBe(userDir)
      await custom.write({ projectId, path: 'MEMORY.md', content: 'trusted user location' })
      expect(manager.getEntrypointContent()).toBe('trusted user location')
      expect((await custom.projects())[0].memoryDir).toBe(userDir)
      process.env.NEXUS_MEMORY_DIR = path.join(root, 'environment-memory')
      custom = makeService(); manager = makeManager()
      await custom.write({ projectId, path: 'MEMORY.md', content: 'environment location' })
      expect(manager.getMemoryDir()).toBe(process.env.NEXUS_MEMORY_DIR!)
      expect(manager.getEntrypointContent()).toBe('environment location')
      expect(await fs.readFile(path.join(userDir, 'MEMORY.md'), 'utf8')).toBe('trusted user location')
    } finally { if (previous === undefined) delete process.env.NEXUS_MEMORY_DIR; else process.env.NEXUS_MEMORY_DIR = previous }
  })
  it('shares canonical repository identity through legitimate worktree metadata', async () => {
    const repo = path.join(root, 'repo'), worktree = path.join(root, 'worktree')
    const gitDir = path.join(repo, '.git', 'worktrees', 'branch')
    await fs.mkdir(gitDir, { recursive: true }); await fs.mkdir(worktree)
    await fs.writeFile(path.join(worktree, '.git'), `gitdir: ${gitDir}`)
    await fs.writeFile(path.join(gitDir, 'commondir'), '../..')
    await fs.writeFile(path.join(gitDir, 'gitdir'), path.join(worktree, '.git'))
    expect(canonicalGitRoot(worktree)).toBe(repo)
  })
  it('copy migration preserves original and conflicting files plus legacy index links', async () => {
    const previous = process.env.NEXUS_CONFIG_DIR
    process.env.NEXUS_CONFIG_DIR = path.join(root, 'config')
    const hash = getProjectHash(root)
    const old = path.join(root, 'config', 'projects', hash, 'memory')
    try {
      await fs.mkdir(old, { recursive: true }); await fs.mkdir(dir, { recursive: true })
      await fs.writeFile(path.join(old, 'topic.md'), 'legacy'); await fs.writeFile(path.join(old, 'MEMORY.md'), '- [old](topic.md)')
      await fs.writeFile(path.join(dir, 'topic.md'), 'current'); await fs.writeFile(path.join(dir, 'MEMORY.md'), '- [new](topic.md)')
      await migrateLegacyMemory(root, dir)
      expect(await fs.readFile(path.join(old, 'topic.md'), 'utf8')).toBe('legacy')
      expect(await fs.readFile(path.join(dir, 'topic.md'), 'utf8')).toBe('current')
      expect(await fs.readFile(path.join(dir, 'legacy', hash, 'topic.md'), 'utf8')).toBe('legacy')
      const index = await fs.readFile(path.join(dir, 'MEMORY.md'), 'utf8')
      expect(index).toContain(`- [old](legacy/${hash}/topic.md)`); expect(index).toContain('- [new](topic.md)')
      await migrateLegacyMemory(root, dir)
      expect(await fs.readFile(path.join(dir, 'MEMORY.md'), 'utf8')).toBe(index)
    } finally { if (previous === undefined) delete process.env.NEXUS_CONFIG_DIR; else process.env.NEXUS_CONFIG_DIR = previous }
  })
})
