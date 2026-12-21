import { afterEach, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { cp, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { WorktreeService } from '../src/main/workspaces/WorktreeService'
import { getRuntimeProcesses } from '../src/main/agent/runtime/ProcessSupervisor'

const fixtures: string[] = []
const parent = resolve('.tmp')
afterEach(async () => {
  for (const dir of fixtures.splice(0)) {
    expect(dirname(await realpath(dir))).toBe(await realpath(parent))
    expect(dir.startsWith(join(parent, 'nexus-trees-'))).toBe(true)
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  }
  expect(getRuntimeProcesses().filter(p => p.taskId === 'workspace-worktree')).toEqual([])
})

function git(cwd: string, ...args: string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)))
  return execFileSync('git', [
    '-c', 'user.name=QA', '-c', 'user.email=qa@example.invalid',
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.autocrlf=false',
    '-c', 'commit.gpgSign=false', ...args
  ], { cwd, env, encoding: 'utf8', windowsHide: true, stdio: 'pipe' }).trim()
}

async function fixture() {
  await mkdir(parent, { recursive: true })
  const dir = await mkdtemp(join(parent, 'nexus-trees-'))
  fixtures.push(dir)
  const root = join(dir, '本地 git')
  const data = join(dir, 'app')
  const service = new WorktreeService(data)
  await mkdir(root)
  git(root, 'init', '-b', 'main')
  git(root, 'config', '--local', 'core.autocrlf', 'false')
  await writeFile(join(root, '.gitignore'), 'ignored.txt\n')
  await writeFile(join(root, 'same.txt'), 'base')
  git(root, 'add', '.')
  git(root, 'commit', '-m', 'base')
  return { root, data, dir, service }
}
const worktree = { requestId: 'one', isolation: 'worktree' as const }
const existing = { requestId: 'reuse', isolation: 'existing' as const }
const content = (dir: string) => readFile(join(dir, 'same.txt'), 'utf8')
const count = (root: string) => git(root, 'worktree', 'list', '--porcelain').split(/^worktree /gm).length - 1

it('creates independent worktrees at a chosen commit, deduplicates retries and rejects conflicting replays', async () => {
  const { root, service, data } = await fixture()
  const base = git(root, 'rev-parse', 'HEAD')
  await writeFile(join(root, 'same.txt'), 'new main')
  git(root, 'commit', '-am', 'follow-up')
  const input = { ...worktree, branch: 'testing/中文', base }
  const [a, b, retry] = await Promise.all([
    service.prepare(root, input),
    service.prepare(root, { ...worktree, requestId: 'two', base }),
    new WorktreeService(data).prepare(root, input)
  ])
  expect(count(root)).toBe(3)
  expect(retry).toEqual(a)
  expect(a.path).not.toBe(b.path)
  expect(a.branch).toBe(input.branch)
  expect(a.branch).not.toBe(b.branch)
  for (const tree of [a, b]) {
    expect(git(tree.path, 'rev-parse', 'HEAD')).toBe(base)
    expect(git(tree.path, 'branch', '--show-current')).toBe(tree.branch)
  }
  await writeFile(join(a.path, 'same.txt'), 'edit A')
  await writeFile(join(b.path, 'same.txt'), 'edit B')
  expect(await new WorktreeService(data).prepare(root, input)).toEqual(a)
  expect(await Promise.all([root, a.path, b.path].map(content))).toEqual(['new main', 'edit A', 'edit B'])
  expect(git(root, 'branch', '--show-current')).toBe('main')
  expect(git(root, 'status', '--porcelain')).toBe('')
  await expect(service.prepare(root, { ...input, base: 'main' })).rejects.toThrow()
  await expect(service.prepare(root, { ...input, branch: 'changed' })).rejects.toThrow()
  expect(count(root)).toBe(3)
})

it('reuses same-repository external checkouts, keeps them and their branches after the last archive', async () => {
  const { root, dir, service } = await fixture()
  const path = join(dir, '用户已有目录')
  git(root, 'worktree', 'add', '-b', 'user/feature', path)
  const target = { path, branch: 'user/feature' }
  expect(await service.prepare(root, { ...existing, path })).toEqual(target)
  expect(await service.prepare(root, { ...worktree, branch: target.branch })).toEqual(target)
  expect(await service.prepare(root, existing)).toEqual({ path: root, branch: 'main' })
  await service.archive(root, path, [path])
  await service.archive(root, path, [])
  await service.archive(root, root, [])
  expect(await content(path)).toBe('base')
  expect(git(path, 'branch', '--show-current')).toBe(target.branch)
  expect(count(root)).toBe(2)
})

it('checks out an existing unoccupied local branch and retains its commits after final archive', async () => {
  const { root, data, service } = await fixture()
  git(root, 'branch', 'feature/local')
  const tree = await service.prepare(root, { ...worktree, branch: 'feature/local' })
  await writeFile(join(tree.path, 'same.txt'), 'new')
  git(tree.path, 'commit', '-am', 'new commit')
  const head = git(tree.path, 'rev-parse', 'HEAD')
  const reused = await service.prepare(root, { ...existing, path: tree.path })
  expect(reused).toEqual(tree)
  await service.archive(root, tree.path, [reused.path])
  await service.archive(root, tree.path, [join(reused.path, 'subfolder')])
  expect(await content(tree.path)).toBe('new')
  await Promise.all([service.archive(root, tree.path, []), new WorktreeService(data).archive(root, tree.path, [])])
  await expect(lstat(tree.path)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(git(root, 'rev-parse', 'feature/local')).toBe(head)
  expect(count(root)).toBe(1)
})

it('rejects another repository, subdirectory, impostor and mismatched branch without writing to them', async () => {
  const { root, dir, service } = await fixture()
  const other = await fixture()
  const copy = join(dir, 'copied')
  const child = join(root, 'sub')
  await mkdir(copy)
  await mkdir(child)
  const tree = await service.prepare(root, worktree)
  await writeFile(join(copy, '.git'), await readFile(join(tree.path, '.git')))
  for (const path of [other.root, copy, child, join(dir, 'missing')]) {
    await expect(service.prepare(root, { ...existing, path })).rejects.toThrow()
  }
  await expect(service.prepare(root, { ...existing, path: tree.path, branch: 'wrong' })).rejects.toThrow()
  await expect(service.prepare(root, { ...worktree, path: other.root })).rejects.toThrow()
  expect(await content(other.root)).toBe('base')
  expect(count(root)).toBe(2)
})

it('refuses malformed branch names, bad bases and attempts to reset a checked-out branch', async () => {
  const { root, service } = await fixture()
  for (const fields of [
    { branch: '--force' }, { branch: '../bad' }, { branch: '@{-1}' },
    { branch: 'main', base: 'HEAD' }, { base: '--help' }, { base: 'not-a-commit' },
    { requestId: '' }
  ]) {
    await expect(service.prepare(root, { ...worktree, ...fields })).rejects.toThrow()
  }
  expect(count(root)).toBe(1)
  expect(git(root, 'branch', '--format=%(refname:short)')).toBe('main')
})

it('protects ignored, untracked, staged, hidden-index and locked work, allowing retry once clean', async () => {
  const { root, service } = await fixture()
  const { path } = await service.prepare(root, worktree)
  const archive = () => service.archive(root, path, [])
  for (const file of ['untracked.txt', 'ignored.txt']) {
    const name = join(path, file)
    await writeFile(name, 'private')
    await service.archive(root, path, [path])
    await expect(archive()).rejects.toThrow(/untracked or ignored/)
    expect(await readFile(name, 'utf8')).toBe('private')
    await unlink(name)
  }
  git(path, 'update-index', '--assume-unchanged', 'same.txt')
  await writeFile(join(path, 'same.txt'), 'hidden')
  expect(git(path, 'status', '--porcelain')).toBe('')
  await expect(archive()).rejects.toThrow(/hidden/)
  expect(await content(path)).toBe('hidden')
  git(path, 'update-index', '--no-assume-unchanged', 'same.txt')
  git(path, 'add', 'same.txt')
  await expect(archive()).rejects.toThrow()
  expect(git(path, 'show', ':same.txt')).toBe('hidden')
  git(path, 'commit', '-m', 'preserved change')
  git(root, 'worktree', 'lock', path)
  await expect(archive()).rejects.toThrow()
  expect(await content(path)).toBe('hidden')
  git(root, 'worktree', 'unlock', path)
  await archive()
  expect(count(root)).toBe(1)
})

it('does not remove a replaced checkout even if the path and branch match a previous managed checkout', async () => {
  const { root, service } = await fixture()
  const tree = await service.prepare(root, worktree)
  git(root, 'worktree', 'remove', tree.path)
  git(root, 'worktree', 'add', tree.path, tree.branch)
  await expect(service.archive(root, tree.path, [])).rejects.toThrow(/ownership/)
  expect(await content(tree.path)).toBe('base')
  expect(count(root)).toBe(2)
})

it('resolves live aliases and refuses redirected managed storage or a different host', async () => {
  const { root, data, dir, service } = await fixture()
  const tree = await service.prepare(root, worktree)
  const alias = join(dir, 'alias')
  await symlink(tree.path, alias, 'junction')
  await service.archive(root, tree.path, [alias])
  await new WorktreeService(join(dir, 'different-host')).archive(root, tree.path, [])
  expect(await content(tree.path)).toBe('base')
  const storage = join(dir, 'other-data')
  await mkdir(storage)
  await symlink(data, join(storage, 'worktrees'), 'junction')
  await expect(new WorktreeService(storage).prepare(root, { ...worktree, requestId: 'other' })).rejects.toThrow()
  expect(count(root)).toBe(2)
})

it('never runs checkout hooks or smudge filters during local creation, and skips project setup commands', async () => {
  const { root, service } = await fixture()
  await writeFile(join(root, '.gitattributes'), 'same.txt filter=example\n')
  await writeFile(join(root, 'paseo.json'), JSON.stringify({ worktree: { setup: 'echo side-effect > setup.txt' } }))
  git(root, 'add', '.')
  git(root, 'commit', '-m', 'fixtures')
  await writeFile(join(root, '.git', 'hooks', 'post-checkout'), '#!/bin/sh\necho side-effect > hook.txt\n', { mode: 0o755 })
  git(root, 'config', 'filter.example.smudge', 'echo side-effect > smudge.txt; cat')
  const tree = await service.prepare(root, worktree)
  expect(await content(tree.path)).toBe('base')
  for (const file of ['hook.txt', 'smudge.txt', 'setup.txt']) {
    await expect(lstat(join(tree.path, file))).rejects.toMatchObject({ code: 'ENOENT' })
  }
  await service.archive(root, tree.path, [])
})

it('creates a requested named branch from HEAD, skips interrupted Git operations and preserves switched branches', async () => {
  const { root, service } = await fixture()
  const { path } = await service.prepare(root, { ...worktree, branch: 'new-topic' })
  expect(git(path, 'branch', '--show-current')).toBe('new-topic')
  expect(git(path, 'rev-parse', 'HEAD')).toBe(git(root, 'rev-parse', 'HEAD'))
  const lock = join(git(path, 'rev-parse', '--absolute-git-dir'), 'index.lock')
  await writeFile(lock, '')
  await expect(service.archive(root, path, [])).rejects.toThrow(/progress/)
  await unlink(lock)
  git(path, 'checkout', '-b', 'changed-topic')
  await expect(service.archive(root, path, [])).rejects.toThrow(/branch/)
  expect(git(path, 'branch', '--show-current')).toBe('changed-topic')
})

it('protects a directory copied into the old location with the same linked .git file', async () => {
  const { root, dir, service } = await fixture()
  const tree = await service.prepare(root, worktree)
  const backup = join(dir, 'moved')
  await rename(tree.path, backup)
  await cp(backup, tree.path, { recursive: true })
  expect(git(tree.path, 'status', '--porcelain')).toBe('')
  await expect(service.archive(root, tree.path, [])).rejects.toThrow(/ownership/)
  expect(await content(tree.path)).toBe('base')
  expect(await content(backup)).toBe('base')
})
