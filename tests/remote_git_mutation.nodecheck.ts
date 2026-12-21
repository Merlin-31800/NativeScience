import { afterEach, expect, it } from 'vitest'
import { lstatSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { chmod, mkdtemp, mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { WorkspaceGitService } from '../src/main/remote/WorkspaceGitService'
import { GitMutationService } from '../src/main/workspaces/gitMutationService'
import type { GitMutation } from '../src/shared/gitMutation'
import type { GitArea } from '../src/shared/remoteGit'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) {
    expect(resolve(root).startsWith(join(resolve(tmpdir()), 'ns-git-mutate-'))).toBe(true)
    await rm(root, { recursive: true, force: true, maxRetries: 4 })
  }
})

async function fixture(unborn = false) {
  const workspace = await mkdtemp(join(tmpdir(), 'ns-git-mutate-'))
  roots.push(workspace)
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args
  ], {
    cwd: workspace, windowsHide: true, stdio: 'pipe',
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  }).toString().trim()
  const save = (file: string, content: string) => writeFile(join(workspace, file), content)
  const read = (file: string) => readFile(join(workspace, file), 'utf8')
  git('init', '-b', 'main')
  git('config', 'user.name', 'QA')
  git('config', 'user.email', 'qa@example.invalid')
  git('config', 'commit.gpgsign', 'false')
  git('config', 'core.autocrlf', 'false')
  git('config', 'core.hooksPath', '.git/hooks')
  if (!unborn) {
    await save('a.txt', 'initial\n')
    git('add', '--', 'a.txt')
    git('commit', '-m', 'initial')
  }
  const reader = new WorkspaceGitService()
  const service = new GitMutationService()
  const mutate = (request: GitMutation, active = () => {}) => service.mutate(request, active)
  const row = async <A extends GitArea>(area: A, path = 'a.txt', dir = workspace) => {
    const change = (await reader.status({ workspace: dir })).changes.find(c => c.area === area && c.path === path)!
    return { area, path, version: change.version }
  }
  const commit = async (dir = workspace) => {
    const { changes, branch } = await reader.status({ workspace: dir })
    return {
      action: 'commit' as const, workspace: dir, branch, message: '  --amend\n\n中文 $(echo bad)  ',
      staged: changes.filter(c => c.area === 'staged').map(({ path, version }) => ({ path, version }))
    }
  }
  return { workspace, read, save, git, row, commit, mutate }
}

it('stages only the literal file, restores to its index version and unstages without losing work', async () => {
  const { workspace, read, save, git, row, mutate } = await fixture()
  await save('a.txt', 'staged\n')
  await save('other.txt', 'outside\n')
  await mutate({ workspace, action: 'stage', change: await row('working') })
  expect(git('diff', '--cached', '--name-only')).toBe('a.txt')
  await save('a.txt', 'working\n')
  await mutate({ workspace, action: 'restore', change: await row('working') })
  expect(await read('a.txt')).toBe('staged\n')
  expect(git('show', ':a.txt')).toBe('staged')
  await save('a.txt', 'newest\n')
  await mutate({ workspace, action: 'unstage', change: await row('staged') })
  expect(git('diff', '--cached', '--name-only')).toBe('')
  expect(await read('a.txt')).toBe('newest\n')
  expect(await read('other.txt')).toBe('outside\n')
})

it('handles deleted files without deleting untracked files or using wildcards', async () => {
  const { workspace, read, save, git, row, mutate } = await fixture()
  await unlink(join(workspace, 'a.txt'))
  await mutate({ workspace, action: 'stage', change: await row('working') })
  expect(git('diff', '--cached', '--name-status')).toBe('D\ta.txt')
  await mutate({ workspace, action: 'unstage', change: await row('staged') })
  await mutate({ workspace, action: 'restore', change: await row('working') })
  expect(await read('a.txt')).toBe('initial\n')
  await save('-[ab].txt', 'literal')
  await save('-a.txt', 'other')
  const change = await row('untracked', '-[ab].txt')
  await expect(mutate({ workspace, action: 'restore', change } as unknown as GitMutation)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  await mutate({ workspace, action: 'stage', change })
  expect(git('diff', '--cached', '--name-only')).toBe('-[ab].txt')
})

it('unstages before the first commit and commits only the reviewed snapshot, with a literal message', async () => {
  const { workspace, save, git, row, mutate, commit } = await fixture(true)
  await save('a.txt', 'one\n')
  await mutate({ workspace, action: 'stage', change: await row('untracked') })
  await mutate({ workspace, action: 'unstage', change: await row('staged') })
  expect(git('ls-files')).toBe('')
  await mutate({ workspace, action: 'stage', change: await row('untracked') })
  await save('a.txt', 'two\n')
  const request = await commit()
  const result = await mutate(request)
  expect(result.commit).toBe(git('rev-parse', 'HEAD'))
  expect(git('log', '-1', '--format=%B')).toBe(request.message.trim())
  expect(git('show', 'HEAD:a.txt')).toBe('one')
  expect(git('diff', '--name-only')).toBe('a.txt')
  await expect(mutate(request)).rejects.toThrow()
  expect(git('rev-list', '--count', 'HEAD')).toBe('1')
})

it('rejects changed or forged rows, revoked authorization, stale locks and concurrent duplicates', async () => {
  const { workspace, read, save, git, row, mutate } = await fixture()
  await save('a.txt', 'previous\n')
  const request = { workspace, action: 'restore' as const, change: await row('working') }
  await save('a.txt', 'latest\n')
  await expect(mutate(request)).rejects.toMatchObject({ code: 'CONFLICT' })
  await expect(mutate({ ...request, change: { ...request.change, path: '../outside' } })).rejects.toThrow()
  await expect(mutate({ ...request, action: 'clean' } as unknown as GitMutation)).rejects.toThrow()
  const fresh = { ...request, change: await row('working') }
  let count = 0
  await expect(mutate(fresh, () => {
    if (++count >= 2) throw Object.assign(new Error('FORBIDDEN'), { code: 'FORBIDDEN' })
  })).rejects.toMatchObject({ code: 'FORBIDDEN' })
  await save('.git/index.lock', 'busy')
  await expect(mutate(fresh)).rejects.toMatchObject({ code: 'GIT_BUSY' })
  expect(await read('.git/index.lock')).toBe('busy')
  await unlink(join(workspace, '.git/index.lock'))
  expect(await read('a.txt')).toBe('latest\n')
  const results = await Promise.allSettled([mutate(fresh), mutate(fresh)])
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
  expect(git('status', '--porcelain')).toBe('')
})

it('compares against the whole repository even for subdirectory workspaces and rejects incomplete or stale commits', async () => {
  const { workspace, save, git, commit, mutate } = await fixture()
  const inside = join(workspace, 'sub')
  await mkdir(inside)
  await save('sub/文件.txt', 'inside\n')
  await save('a.txt', 'outside\n')
  git('add', '-A')
  const head = git('rev-parse', 'HEAD')
  await expect(mutate(await commit(inside))).rejects.toMatchObject({ code: 'GIT_STAGED_MISMATCH' })
  const request = await commit()
  await expect(mutate({ ...request, staged: request.staged.slice(1) })).rejects.toMatchObject({ code: 'GIT_STAGED_MISMATCH' })
  await expect(mutate({ ...request, message: ' \n' })).rejects.toThrow()
  git('checkout', '-b', 'other')
  await expect(mutate(request)).rejects.toMatchObject({ code: 'CONFLICT' })
  const stale = await commit()
  await save('a.txt', 'new index\n')
  git('add', '--', 'a.txt')
  await expect(mutate(stale)).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(git('rev-parse', 'HEAD')).toBe(head)
  const { commit: hash } = await mutate(await commit())
  expect(hash).toBe(git('rev-parse', 'HEAD'))
  expect(git('rev-parse', 'HEAD^')).toBe(head)
  expect(git('show', 'HEAD:sub/文件.txt')).toBe('inside')
})

it('blocks repository operations in progress and rejects custom hooks, signing and attributes without executing them', async () => {
  const { workspace, read, save, git, row, commit, mutate } = await fixture()
  await save('a.txt', 'modified\n')
  git('add', '--', 'a.txt')
  const request = await commit()
  await save('.git/MERGE_HEAD', git('rev-parse', 'HEAD') + '\n')
  await expect(mutate(request)).rejects.toMatchObject({ code: 'GIT_UNSUPPORTED' })
  await unlink(join(workspace, '.git/MERGE_HEAD'))
  git('config', 'commit.gpgsign', 'true')
  await expect(mutate(request)).rejects.toMatchObject({ code: 'GIT_SIGNING' })
  git('config', 'commit.gpgsign', 'false')
  await save('.git/hooks/pre-commit', '#!/bin/sh\necho ran > hook-ran\n')
  await chmod(join(workspace, '.git/hooks/pre-commit'), 0o755)
  await expect(mutate(request)).rejects.toMatchObject({ code: 'GIT_HOOKS' })
  await expect(read('hook-ran')).rejects.toMatchObject({ code: 'ENOENT' })
  await unlink(join(workspace, '.git/hooks/pre-commit'))
  await save('a.txt', 'work\n')
  await save('.gitattributes', 'a.txt filter=check\n')
  git('config', 'filter.check.clean', 'echo ran > filter-ran')
  git('config', 'filter.check.smudge', 'echo ran > filter-ran')
  const change = await row('working')
  await expect(mutate({ workspace, action: 'stage', change })).rejects.toMatchObject({ code: 'GIT_FILTER' })
  await expect(mutate({ workspace, action: 'restore', change })).rejects.toMatchObject({ code: 'GIT_FILTER' })
  await expect(read('filter-ran')).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await read('a.txt')).toBe('work\n')
})

it('refuses copied administrative pointers and accepts registered linked checkouts', async () => {
  const { workspace, save, git, row, mutate } = await fixture()
  git('worktree', 'add', '-b', 'linked', 'linked')
  const linked = join(workspace, 'linked')
  await save('linked/a.txt', 'linked\n')
  await mutate({ workspace: linked, action: 'stage', change: await row('working', 'a.txt', linked) })
  expect(git('-C', linked, 'show', ':a.txt')).toBe('linked')
  const copied = join(workspace, 'copied')
  await mkdir(copied)
  await save('copied/.git', 'gitdir: ' + join(workspace, '.git').replace(/\\/g, '/') + '\n')
  await save('copied/a.txt', 'must stay outside index\n')
  const change = await row('working', 'a.txt', copied)
  await expect(mutate({ workspace: copied, action: 'stage', change })).rejects.toMatchObject({ code: 'FORBIDDEN' })
  expect(git('show', ':a.txt')).toBe('initial')
})

it('refuses unmerged indexes without MERGE_HEAD and catches a hidden staged gitlink', async () => {
  const { workspace, save, git, row, mutate, commit } = await fixture()
  git('checkout', '-b', 'other')
  await save('a.txt', 'other\n')
  git('commit', '-am', 'other')
  git('checkout', 'main')
  await save('a.txt', 'main\n')
  git('commit', '-am', 'main')
  expect(() => git('merge', 'other')).toThrow()
  await unlink(join(workspace, '.git/MERGE_HEAD'))
  await save('other.txt', 'test\n')
  const change = await row('untracked', 'other.txt')
  await expect(mutate({ workspace, action: 'stage', change })).rejects.toMatchObject({ code: 'GIT_UNSUPPORTED' })
  git('add', '--', 'a.txt')
  const head = git('rev-parse', 'HEAD')
  git('update-index', '--add', '--cacheinfo', '160000,' + head + ',hidden')
  const request = await commit()
  expect(request.staged.map(c => c.path)).toEqual(['a.txt'])
  await expect(mutate(request)).rejects.toMatchObject({ code: 'GIT_STAGED_MISMATCH' })
  expect(git('rev-parse', 'HEAD')).toBe(head)
})

it('protects a later edit during restore and does not leave an index lock on rejection', async () => {
  const { workspace, save, git, read, row, mutate } = await fixture()
  await save('a.txt', 'reviewed\n')
  const request = { workspace, action: 'restore' as const, change: await row('working') }
  await expect(mutate(request, () => {
    if (readdirSync(workspace).some(file => file.startsWith('.git-restore-'))) {
      writeFileSync(join(workspace, 'a.txt'), 'later edit\n')
    }
  })).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(await read('a.txt')).toBe('later edit\n')
  expect(git('show', ':a.txt')).toBe('initial')
  await expect(read('.git/index.lock')).rejects.toMatchObject({ code: 'ENOENT' })
})

it('commits a reviewed rename as an exact pair, while rejecting a two-path unstage and missing identity', async () => {
  const { workspace, git, row, mutate, commit } = await fixture()
  git('mv', '--', 'a.txt', 'moved.txt')
  const change = await row('staged', 'moved.txt')
  await expect(mutate({ workspace, action: 'unstage', change })).rejects.toMatchObject({ code: 'GIT_UNSUPPORTED' })
  git('config', 'user.name', '')
  const request = await commit()
  await expect(mutate(request)).rejects.toMatchObject({ code: 'GIT_IDENTITY' })
  git('config', 'user.name', 'QA')
  await mutate(request)
  expect(git('show', 'HEAD:moved.txt')).toBe('initial')
  expect(git('status', '--porcelain')).toBe('')
})

it('ignores git replace blob substitutions in both the preview and the actual restore', async () => {
  const { workspace, save, read, git, row, mutate } = await fixture()
  await save('a.txt', 'substitute\n')
  const replacement = git('hash-object', '-w', '--', 'a.txt')
  git('replace', git('rev-parse', ':a.txt'), replacement)
  await save('a.txt', 'working\n')
  expect(git('show', ':a.txt')).toBe('substitute')
  expect(git('--no-replace-objects', 'show', ':a.txt')).toBe('initial')
  const change = await row('working')
  const diff = await new WorkspaceGitService().diff({ workspace, ...change })
  expect(diff.patch).toContain('-initial\n+working')
  await mutate({ workspace, action: 'restore', change })
  expect(await read('a.txt')).toBe('initial\n')
  expect(git('show', ':a.txt')).toBe('substitute')
})

it('ignores git replace commits that would hide a staged path from the reviewed list', async () => {
  const { save, git, mutate, commit } = await fixture()
  const head = git('rev-parse', 'HEAD')
  await save('a.txt', 'staged\n')
  git('add', '--', 'a.txt')
  const substitute = git('commit-tree', git('write-tree'), '-m', 'substitute')
  git('replace', head, substitute)
  expect(git('diff', '--cached', '--name-only')).toBe('')
  const request = await commit()
  expect(request.staged.map(c => c.path)).toEqual(['a.txt'])
  await mutate(request)
  expect(git('--no-replace-objects', 'rev-parse', 'HEAD^')).toBe(head)
  expect(git('--no-replace-objects', 'show', 'HEAD:a.txt')).toBe('staged')
})

it.each(['stage', 'restore'] as const)('rejects encoding changes after preview before %s', async action => {
  const { workspace, save, read, git, row, mutate } = await fixture()
  await save('a.txt', 'hello\n')
  const change = await row('working')
  expect((await new WorkspaceGitService().diff({ workspace, ...change })).patch).toContain('+hello')
  await save('.gitattributes', 'a.txt working-tree-encoding=UTF-16LE\n')
  expect(await row('working')).toEqual(change)
  await expect(mutate({ workspace, action, change })).rejects.toMatchObject({ code: 'GIT_FILTER' })
  expect(await read('a.txt')).toBe('hello\n')
  expect(git('show', ':a.txt')).toBe('initial')
})

it('rechecks encoding changes during restore before publishing the prepared content', async () => {
  const { workspace, save, read, row, mutate } = await fixture()
  await save('a.txt', 'hello\n')
  const change = await row('working')
  let changed = false
  await expect(mutate({ workspace, action: 'restore', change }, () => {
    if (!changed && readdirSync(workspace).some(file => file.startsWith('.git-restore-'))) {
      changed = true
      writeFileSync(join(workspace, '.gitattributes'), 'a.txt working-tree-encoding=UTF-16LE\n')
    }
  })).rejects.toMatchObject({ code: 'GIT_FILTER' })
  expect(changed).toBe(true)
  expect(await read('a.txt')).toBe('hello\n')
})

it('refuses to publish or remove a modified prepared restore file', async () => {
  const { workspace, save, read, row, mutate } = await fixture()
  await save('a.txt', 'reviewed\n')
  const change = await row('working')
  let other = ''
  await expect(mutate({ workspace, action: 'restore', change }, () => {
    const temp = readdirSync(workspace).find(file => file.startsWith('.git-restore-'))
    if (!other && temp) {
      other = temp
      writeFileSync(join(workspace, temp), 'sync-conflict\n')
    }
  })).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(await read('a.txt')).toBe('reviewed\n')
  expect(await read(other)).toBe('sync-conflict\n')
})

it('does not publish or unlink a replacement index lock owned by a different writer', async () => {
  const { workspace, save, read, git, row, mutate } = await fixture()
  await save('a.txt', 'reviewed\n')
  const change = await row('working')
  const lock = join(workspace, '.git/index.lock')
  const moved = join(workspace, '.git/moved-index')
  let swapped = false
  await expect(mutate({ workspace, action: 'stage', change }, () => {
    if (!swapped && lstatSync(lock, { throwIfNoEntry: false })?.size) {
      swapped = true
      renameSync(lock, moved)
      writeFileSync(lock, '')
    }
  })).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(swapped).toBe(true)
  expect(git('show', ':a.txt')).toBe('initial')
  expect(await read('.git/index.lock')).toBe('')
})
