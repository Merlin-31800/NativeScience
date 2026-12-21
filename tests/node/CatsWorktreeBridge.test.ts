import { afterEach, describe, expect, it, vi } from 'vitest'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { CatsWorktreeBridge } from '../../src/main/cats/CatsWorktreeBridge'

const fsHook = vi.hoisted(() => ({
  failOwnerJsonWrite: false,
  failOwnerJsonRename: false,
  dirtyBeforeOwnerFailure: false,
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      const target = String(args[0])
      if (
        fsHook.failOwnerJsonWrite &&
        target.includes('nexus-cats-worktree-') &&
        target.endsWith('.json')
      ) {
        fsHook.failOwnerJsonWrite = false
        if (fsHook.dirtyBeforeOwnerFailure) {
          fsHook.dirtyBeforeOwnerFailure = false
          const worktreeDir = target.replace(/\.json\.[^.]+\.tmp\.json$/, '')
          if (worktreeDir !== target) {
            await actual.mkdir(worktreeDir, { recursive: true })
            await actual.writeFile(
              join(worktreeDir, 'dirty-before-failure.txt'),
              'dirty before owner failure\n',
              'utf8'
            )
          }
        }
        throw new Error('simulated owner json write failure')
      }
      return actual.writeFile(...args)
    },
    rename: async (...args: Parameters<typeof actual.rename>) => {
      const target = String(args[0])
      if (
        fsHook.failOwnerJsonRename &&
        target.includes('nexus-cats-worktree-') &&
        target.endsWith('.tmp.json')
      ) {
        fsHook.failOwnerJsonRename = false
        throw new Error('simulated owner json rename failure')
      }
      return actual.rename(...args)
    },
  }
})

const execFileAsync = promisify(execFile)

const cleanupDirs: string[] = []

async function initRepo(): Promise<{ root: string; dataDir: string }> {
  const base = await mkdtemp(join(tmpdir(), 'nexus-cats-worktree-'))
  cleanupDirs.push(base)
  const root = join(base, 'repo')
  const dataDir = join(base, 'data')
  await mkdir(root, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  await execFileAsync('git', ['init', '-q'], { cwd: root })
  await execFileAsync('git', ['config', 'user.email', 'cats-test@example.com'], { cwd: root })
  await execFileAsync('git', ['config', 'user.name', 'Cats Test'], { cwd: root })
  await writeFile(join(root, 'README.md'), 'initial\n', 'utf8')
  await execFileAsync('git', ['add', 'README.md'], { cwd: root })
  await execFileAsync('git', ['commit', '-q', '-m', 'initial'], { cwd: root })
  return { root, dataDir }
}

afterEach(async () => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('CatsWorktreeBridge', () => {
  it('prepares an isolated branch/dir, reports dirty status, archives clean, and rejects dirty archive', async () => {
    const { root, dataDir } = await initRepo()
    const bridge = new CatsWorktreeBridge(dataDir)

    const prepared = await bridge.prepare({ repoRoot: root, requestId: 'req-w1-test' })
    expect(existsSync(prepared.path)).toBe(true)
    expect(prepared.path).not.toBe(root)
    expect(prepared.branch).toMatch(/^nexus\/[a-f0-9]{20}$/)
    expect(prepared.repoRoot).toBe(root)

    const cleanStatus = await bridge.status({ worktreePath: prepared.path })
    expect(cleanStatus.clean).toBe(true)

    await writeFile(join(prepared.path, 'README.md'), 'dirty change\n', 'utf8')
    const dirtyStatus = await bridge.status({ worktreePath: prepared.path })
    expect(dirtyStatus.clean).toBe(false)
    expect(dirtyStatus.summary).toContain('README.md')

    await expect(
      bridge.archive({ repoRoot: root, worktreePath: prepared.path })
    ).rejects.toThrow(/uncommitted|untracked|ignored/i)
    expect(existsSync(prepared.path)).toBe(true)

    await execFileAsync('git', ['checkout', '--', 'README.md'], { cwd: prepared.path })
    const restored = await bridge.status({ worktreePath: prepared.path })
    expect(restored.clean).toBe(true)

    await expect(
      bridge.archive({ repoRoot: root, worktreePath: prepared.path })
    ).resolves.toEqual({ archived: true })
    expect(existsSync(prepared.path)).toBe(false)
  }, 20_000)

  it('rejects invalid inputs', async () => {
    const { dataDir } = await initRepo()
    const bridge = new CatsWorktreeBridge(dataDir)
    await expect(
      bridge.prepare({ repoRoot: 'relative/path', requestId: 'req-1' })
    ).rejects.toThrow(/absolute path required/)
    await expect(
      bridge.prepare({ repoRoot: '', requestId: 'req-1' })
    ).rejects.toThrow(/Invalid repoRoot/)
  })

  it('merges a clean worktree branch with --no-ff and leaves a merge commit', async () => {
    const { root, dataDir } = await initRepo()
    const bridge = new CatsWorktreeBridge(dataDir)
    const prepared = await bridge.prepare({ repoRoot: root, requestId: 'req-merge-clean' })

    await writeFile(join(prepared.path, 'feature.txt'), 'feature\n', 'utf8')
    await execFileAsync('git', ['add', 'feature.txt'], { cwd: prepared.path })
    await execFileAsync('git', ['commit', '-q', '-m', 'feature commit'], { cwd: prepared.path })

    const result = await bridge.mergeWorktree({
      repoRoot: root,
      worktreePath: prepared.path,
      branch: prepared.branch,
    })
    expect(result).toEqual({ ok: true, status: 'merged' })
    expect(existsSync(join(root, 'feature.txt'))).toBe(true)
    const log = await execFileAsync('git', ['log', '--merges', '--format=%s', '-1'], { cwd: root })
    expect(log.stdout).toContain(`Merge branch '${prepared.branch}'`)
    const status = await execFileAsync('git', ['status', '--porcelain'], { cwd: root })
    expect(status.stdout.trim()).toBe('')
  }, 30_000)

  it('aborts a conflicted merge immediately, reports conflictFiles, and leaves main clean', async () => {
    const { root, dataDir } = await initRepo()
    const bridge = new CatsWorktreeBridge(dataDir)
    const prepared = await bridge.prepare({ repoRoot: root, requestId: 'req-merge-conflict' })

    await writeFile(join(prepared.path, 'README.md'), 'worktree branch change\n', 'utf8')
    await execFileAsync('git', ['add', 'README.md'], { cwd: prepared.path })
    await execFileAsync('git', ['commit', '-q', '-m', 'branch change'], { cwd: prepared.path })

    await writeFile(join(root, 'README.md'), 'main branch change\n', 'utf8')
    await execFileAsync('git', ['add', 'README.md'], { cwd: root })
    await execFileAsync('git', ['commit', '-q', '-m', 'main change'], { cwd: root })

    const result = await bridge.mergeWorktree({
      repoRoot: root,
      worktreePath: prepared.path,
      branch: prepared.branch,
    })
    expect(result.ok).toBe(false)
    expect(result.status).toBe('conflict')
    expect(result.conflictFiles).toContain('README.md')
    expect(existsSync(join(root, '.git', 'MERGE_HEAD'))).toBe(false)
    expect((await readFile(join(root, 'README.md'), 'utf8')).trim()).toBe('main branch change')
    const status = await execFileAsync('git', ['status', '--porcelain'], { cwd: root })
    expect(status.stdout.trim()).toBe('')

    // Dirty worktrees are rejected before Git can start a merge.
    await writeFile(join(prepared.path, 'README.md'), 'uncommitted\n', 'utf8')
    const dirty = await bridge.mergeWorktree({
      repoRoot: root,
      worktreePath: prepared.path,
      branch: prepared.branch,
    })
    expect(dirty).toMatchObject({ ok: false, status: 'dirty' })
  }, 30_000)

  it('cleans up orphan owner files, worktree registration, and empty dirs when prepare fails midway', async () => {
    const { root, dataDir } = await initRepo()
    const bridge = new CatsWorktreeBridge(dataDir)
    fsHook.failOwnerJsonWrite = true
    await expect(
      bridge.prepare({ repoRoot: root, requestId: 'req-fail-after-add' })
    ).rejects.toThrow(/simulated owner json write failure/)
    expect(fsHook.failOwnerJsonWrite).toBe(false)

    const worktreesList = await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: root })
    const entries = worktreesList.stdout
      .split(/\r?\n/)
      .filter(line => line.startsWith('worktree '))
    expect(entries).toHaveLength(1)
    expect(existsSync(join(dataDir, 'worktrees'))).toBe(false)

    // No stale admin marker remains in .git/worktrees.
    const adminDir = join(root, '.git', 'worktrees')
    if (existsSync(adminDir)) {
      const { readdir } = await import('node:fs/promises')
      const adminEntries = await readdir(adminDir)
      expect(adminEntries).toHaveLength(0)
    }
  }, 30_000)

  it('merges when only gitignored build artifacts are present', async () => {
    const { root, dataDir } = await initRepo()
    await writeFile(join(root, '.gitignore'), 'node_modules/\nignored-cache/\n', 'utf8')
    await execFileAsync('git', ['add', '.gitignore'], { cwd: root })
    await execFileAsync('git', ['commit', '-q', '-m', 'add gitignore'], { cwd: root })
    const bridge = new CatsWorktreeBridge(dataDir)
    const prepared = await bridge.prepare({ repoRoot: root, requestId: 'req-ignored-merge' })

    await mkdir(join(prepared.path, 'node_modules', 'pkg'), { recursive: true })
    await writeFile(join(prepared.path, 'node_modules', 'pkg', 'index.js'), 'ignored\n', 'utf8')
    await mkdir(join(root, 'node_modules', 'pkg'), { recursive: true })
    await writeFile(join(root, 'node_modules', 'pkg', 'index.js'), 'ignored\n', 'utf8')

    await writeFile(join(prepared.path, 'feature.txt'), 'feature\n', 'utf8')
    await execFileAsync('git', ['add', 'feature.txt'], { cwd: prepared.path })
    await execFileAsync('git', ['commit', '-q', '-m', 'feature commit'], { cwd: prepared.path })

    const result = await bridge.mergeWorktree({
      repoRoot: root,
      worktreePath: prepared.path,
      branch: prepared.branch,
    })
    expect(result).toEqual({ ok: true, status: 'merged' })
    expect(existsSync(join(root, 'feature.txt'))).toBe(true)
    expect(existsSync(join(root, 'node_modules', 'pkg', 'index.js'))).toBe(true)
    expect(existsSync(join(prepared.path, 'node_modules', 'pkg', 'index.js'))).toBe(true)
  }, 30_000)

  it('O3G-4 rejects a merge that would overwrite a locally ignored file tracked on the branch, while unrelated node_modules still merges', async () => {
    const { root, dataDir } = await initRepo()
    await writeFile(join(root, '.gitignore'), 'node_modules/\nignored-cache/\n', 'utf8')
    await execFileAsync('git', ['add', '.gitignore'], { cwd: root })
    await execFileAsync('git', ['commit', '-q', '-m', 'add gitignore'], { cwd: root })

    await mkdir(join(root, 'ignored-cache'), { recursive: true })
    await writeFile(join(root, 'ignored-cache', 'local.txt'), 'local-original\n', 'utf8')
    await mkdir(join(root, 'node_modules', 'pkg'), { recursive: true })
    await writeFile(join(root, 'node_modules', 'pkg', 'index.js'), 'local-ignored\n', 'utf8')

    const bridge = new CatsWorktreeBridge(dataDir)
    const prepared = await bridge.prepare({ repoRoot: root, requestId: 'req-ignored-collision' })
    await mkdir(join(prepared.path, 'ignored-cache'), { recursive: true })
    await writeFile(join(prepared.path, 'ignored-cache', 'local.txt'), 'branch-overwrite\n', 'utf8')
    await execFileAsync('git', ['add', '-f', 'ignored-cache/local.txt'], { cwd: prepared.path })
    await writeFile(join(prepared.path, 'feature.txt'), 'feature\n', 'utf8')
    await execFileAsync('git', ['add', 'feature.txt'], { cwd: prepared.path })
    await execFileAsync('git', ['commit', '-q', '-m', 'track ignored collision'], { cwd: prepared.path })

    const blocked = await bridge.mergeWorktree({
      repoRoot: root,
      worktreePath: prepared.path,
      branch: prepared.branch,
    })
    expect(blocked.ok).toBe(false)
    expect(blocked.status).toBe('dirty')
    expect(blocked.message).toContain('ignored-cache/local.txt')
    expect(await readFile(join(root, 'ignored-cache', 'local.txt'), 'utf8')).toBe('local-original\n')
    expect(existsSync(join(root, 'feature.txt'))).toBe(false)

    // Removing only the colliding local file lets the same merge succeed;
    // unrelated ignored node_modules on the target must not block it.
    await rm(join(root, 'ignored-cache', 'local.txt'))
    const merged = await bridge.mergeWorktree({
      repoRoot: root,
      worktreePath: prepared.path,
      branch: prepared.branch,
    })
    expect(merged).toEqual({ ok: true, status: 'merged' })
    expect((await readFile(join(root, 'ignored-cache', 'local.txt'), 'utf8')).trim()).toBe('branch-overwrite')
    expect(await readFile(join(root, 'node_modules', 'pkg', 'index.js'), 'utf8')).toBe('local-ignored\n')
    expect(existsSync(join(root, 'feature.txt'))).toBe(true)
  }, 30_000)

  it('restores the original branch after a targetBranch conflict abort', async () => {
    const { root, dataDir } = await initRepo()
    const originalBranch = (await execFileAsync(
      'git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root }
    )).stdout.trim()
    await execFileAsync('git', ['branch', 'release'], { cwd: root })
    const bridge = new CatsWorktreeBridge(dataDir)
    const prepared = await bridge.prepare({ repoRoot: root, requestId: 'req-target-conflict' })

    await writeFile(join(prepared.path, 'README.md'), 'worktree branch change\n', 'utf8')
    await execFileAsync('git', ['add', 'README.md'], { cwd: prepared.path })
    await execFileAsync('git', ['commit', '-q', '-m', 'worktree change'], { cwd: prepared.path })

    await execFileAsync('git', ['checkout', 'release'], { cwd: root })
    await writeFile(join(root, 'README.md'), 'release branch change\n', 'utf8')
    await execFileAsync('git', ['add', 'README.md'], { cwd: root })
    await execFileAsync('git', ['commit', '-q', '-m', 'release change'], { cwd: root })
    await execFileAsync('git', ['checkout', originalBranch], { cwd: root })

    const result = await bridge.mergeWorktree({
      repoRoot: root,
      worktreePath: prepared.path,
      branch: prepared.branch,
      targetBranch: 'release',
    })
    expect(result.ok).toBe(false)
    expect(result.status).toBe('conflict')
    expect(result.branchRestored).toBe(true)
    expect(result.originalBranch).toBe(originalBranch)
    expect(result.currentBranch).toBe(originalBranch)
    expect(result.conflictFiles).toContain('README.md')
    expect(existsSync(join(root, '.git', 'MERGE_HEAD'))).toBe(false)
    const head = (await execFileAsync(
      'git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root }
    )).stdout.trim()
    expect(head).toBe(originalBranch)
    const status = await execFileAsync('git', ['status', '--porcelain'], { cwd: root })
    expect(status.stdout.trim()).toBe('')
  }, 30_000)

  it('writes the owner json atomically without leaving temp files', async () => {
    const { root, dataDir } = await initRepo()
    const bridge = new CatsWorktreeBridge(dataDir)
    const prepared = await bridge.prepare({ repoRoot: root, requestId: 'req-atomic-owner' })
    const storageDir = dirname(prepared.path)
    const entries = await readdir(storageDir)
    expect(entries.sort()).toEqual(
      [basename(prepared.path), basename(prepared.path) + '.json'].sort()
    )
    const owner = JSON.parse(await readFile(prepared.path + '.json', 'utf8'))
    expect(owner.path).toBe(prepared.path)
    expect(owner.branch).toBe(prepared.branch)
  }, 20_000)

  it('cleans the temp owner json and worktree when atomic rename fails', async () => {
    const { root, dataDir } = await initRepo()
    const bridge = new CatsWorktreeBridge(dataDir)
    fsHook.failOwnerJsonRename = true
    await expect(
      bridge.prepare({ repoRoot: root, requestId: 'req-rename-fail' })
    ).rejects.toThrow(/simulated owner json rename failure/)
    expect(fsHook.failOwnerJsonRename).toBe(false)
    expect(existsSync(join(dataDir, 'worktrees'))).toBe(false)
    const worktreesList = await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: root })
    const entries = worktreesList.stdout
      .split(/\r?\n/)
      .filter(line => line.startsWith('worktree '))
    expect(entries).toHaveLength(1)
  }, 30_000)

  it('keeps owner marker and dirty worktree when prepare fails after worktree add', async () => {
    const { root, dataDir } = await initRepo()
    const bridge = new CatsWorktreeBridge(dataDir)
    fsHook.failOwnerJsonWrite = true
    fsHook.dirtyBeforeOwnerFailure = true
    await expect(
      bridge.prepare({ repoRoot: root, requestId: 'req-dirty-retain' })
    ).rejects.toThrow(/simulated owner json write failure/)
    expect(fsHook.failOwnerJsonWrite).toBe(false)
    expect(fsHook.dirtyBeforeOwnerFailure).toBe(false)

    const worktreesRoot = join(dataDir, 'worktrees')
    const hashDirs = await readdir(worktreesRoot)
    expect(hashDirs).toHaveLength(1)
    const storageDir = join(worktreesRoot, hashDirs[0])
    const ids = await readdir(storageDir)
    expect(ids).toHaveLength(1)
    const worktreePath = join(storageDir, ids[0])
    expect(existsSync(join(worktreePath, 'dirty-before-failure.txt'))).toBe(true)
    expect(existsSync(worktreePath + '.json')).toBe(false)

    const adminDir = join(root, '.git', 'worktrees')
    const adminEntries = await readdir(adminDir)
    expect(adminEntries).toHaveLength(1)
    expect(existsSync(join(adminDir, adminEntries[0], 'nexus-worktree-owner'))).toBe(true)
  }, 30_000)
})