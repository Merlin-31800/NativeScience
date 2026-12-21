import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, realpath, rename, rmdir, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { filterOverrides, git, repository, worktrees } from './worktreeGit'

type WorktreeInput = {
  requestId: string
  isolation: 'existing' | 'worktree'
  path?: string
  branch?: string
  base?: string
}
type Checkout = { path: string; branch: string }
type Owner = Checkout & { root: string; request: string; token: string; directoryId: string }
type Repo = Awaited<ReturnType<typeof repository>>

const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const marker = 'nexus-worktree-owner'

function contains(parent: string, child: string) {
  const path = relative(parent, child)
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)
}

async function optional<T>(value: Promise<T>) {
  try {
    return await value
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

// Also serialize direct calls across service instances. Workspace catalog updates
// hold the host's cross-process lock while reading live references and calling us.
const pending = new Map<string, Promise<unknown>>()
function serialize<T>(key: string, run: () => Promise<T>) {
  const job = (pending.get(key) ?? Promise.resolve()).then(run, run)
  pending.set(key, job)
  return job.finally(() => {
    if (pending.get(key) === job) pending.delete(key)
  })
}

async function registered(repo: Repo, path: string, branch?: string) {
  const rows = await worktrees(repo.root)
  const row = rows.find(item => !relative(item.path, path))
  if (!row || row.stale || (branch !== undefined && row.branch !== branch)) {
    throw new Error('Worktree is missing or its branch does not match')
  }
  const current = await repository(path)
  if (relative(repo.common, current.common)) throw new Error('Worktree belongs to another repository')
  return { path, branch: row.branch, admin: current.admin, locked: row.locked }
}

async function ownerFile(path: string): Promise<Owner | undefined> {
  const file = path + '.json'
  const info = await optional(lstat(file))
  if (!info) return
  if (!info.isFile()) throw new Error('Invalid worktree ownership file')
  const owner: Owner = JSON.parse(await readFile(file, 'utf8'))
  if (owner?.path !== path || !owner.token || !owner.branch) throw new Error('Invalid worktree ownership')
  return owner
}

function checkAdmin(repo: Repo, admin: string) {
  if (relative(join(repo.common, 'worktrees'), dirname(admin))) {
    throw new Error('Unexpected Git worktree administration directory')
  }
}

// A copied .git pointer can still lead to the original administrative token.
async function directoryId(path: string) {
  const stat = await lstat(path, { bigint: true })
  if (!stat.isDirectory() || relative(path, await realpath(path))) {
    throw new Error('Managed worktree location changed')
  }
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':')
}

async function verifyOwner(repo: Repo, owner: Owner) {
  const { path, branch, root, token } = owner
  if (root !== repo.root || await directoryId(path) !== owner.directoryId) {
    throw new Error('Worktree ownership changed')
  }
  const tree = await registered(repo, path, branch)
  checkAdmin(repo, tree.admin)
  const stamp = join(tree.admin, marker)
  if (!(await optional(lstat(stamp)))?.isFile() || await readFile(stamp, 'utf8') !== token) {
    throw new Error('Worktree ownership changed')
  }
  return tree
}

async function ensureClean(path: string, admin: string, filters: string[]) {
  const busy = /^(?:.*\.lock|MERGE_HEAD|REBASE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|BISECT_START|rebase-apply|rebase-merge|sequencer)$/
  if ((await readdir(admin)).some(file => busy.test(file))) throw new Error('Git operation in progress')
  // Ordinary status hides assume-unchanged, skip-worktree and ignored files.
  const files = await git(path, ['ls-files', '-v', '-z'])
  if (files.split('\0').some(file => file && !file.startsWith('H '))) {
    throw new Error('Worktree has hidden or unresolved index entries')
  }
  const changes = await git(path, [
    ...filters, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored', '--ignore-submodules=none'
  ])
  if (changes) throw new Error('Worktree has uncommitted, untracked or ignored files')
}

export class WorktreeService {
  constructor(private readonly dataDir: string) {}

  private storage(root: string) {
    return resolve(this.dataDir, 'worktrees', digest(root).slice(0, 16))
  }

  async prepare(root: string, input: WorktreeInput): Promise<Checkout> {
    if (!input.requestId?.trim() || !isAbsolute(root)) throw new Error('Invalid worktree request')
    const source = await realpath(root)
    return serialize(source, async () => {
      const repo = await repository(source)
      if (input.isolation === 'existing') {
        if (input.base !== undefined || (input.path !== undefined && !isAbsolute(input.path))) {
          throw new Error('Invalid existing worktree selection')
        }
        const path = await realpath(input.path ?? source)
        const { branch } = await registered(repo, path, input.branch)
        return { path, branch }
      }
      if (input.isolation !== 'worktree' || input.path !== undefined) {
        throw new Error('Managed worktree destinations are host-selected')
      }
      return this.create(repo, input)
    })
  }

  private async create(repo: Repo, input: WorktreeInput): Promise<Checkout> {
    const { root } = repo
    const storage = this.storage(root)
    if (contains(root, storage)) throw new Error('Worktree storage must be outside the source checkout')
    const request = digest(JSON.stringify([input.requestId, input.branch, input.base]))
    const id = digest(input.requestId).slice(0, 20)
    const path = join(storage, id)
    const branch = input.branch ?? 'nexus/' + id
    const base = input.base ?? 'HEAD'
    if (/^(-|refs\/|HEAD$)/.test(branch) || !base || base.startsWith('-')) {
      throw new Error('Invalid worktree branch or base')
    }
    await git(root, ['check-ref-format', 'refs/heads/' + branch])
    if (base !== 'HEAD') await git(root, ['check-ref-format', 'refs/heads/' + base])

    const createdDirs: string[] = []
    let destinationExisted = false
    let addedWorktree = false
    let markerPath: string | undefined
    let markerWritten = false
    let ownerPath: string | undefined
    let ownerTempPath: string | undefined
    let ownerWritten = false
    try {
      for (const dir of [dirname(storage), storage]) {
        const existed = Boolean(await optional(lstat(dir)))
        await mkdir(dir, { recursive: true })
        if (!existed) createdDirs.push(dir)
        if (!(await lstat(dir)).isDirectory() || relative(dir, await realpath(dir))) {
          throw new Error('Redirected worktree storage is not supported')
        }
      }
      const owner = await ownerFile(path)
      if (owner) {
        if (owner.request !== request || owner.branch !== branch) throw new Error('Worktree request conflict')
        await verifyOwner(repo, owner)
        return { path, branch }
      }
      destinationExisted = Boolean(await optional(lstat(path)))
      if (destinationExisted) throw new Error('Worktree destination already exists')

      let args: string[] | undefined
      if (input.branch && input.base === undefined) {
        const checkout = (await worktrees(root)).find(row => row.branch === branch)
        if (checkout) {
          const existing = await realpath(checkout.path)
          await registered(repo, existing, branch)
          return { path: existing, branch }
        }
        if (await git(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', 'refs/heads/' + branch], true)) {
          args = ['--no-guess-remote', '--', path, branch]
        }
      }
      if (!args) {
        const commit = await git(root, ['rev-parse', '--verify', '--end-of-options', base + '^{commit}'])
        args = ['--no-track', '-b', branch, '--', path, commit]
      }
      const filters = await filterOverrides(root)
      await git(root, [...filters, 'worktree', 'add', ...args])
      addedWorktree = true

      // A token in Git's per-checkout metadata disappears when another tool
      // removes and recreates this same branch at the very same path.
      const { admin } = await registered(repo, path, branch)
      checkAdmin(repo, admin)
      const record: Owner = { path, branch, root, request, token: randomUUID(), directoryId: await directoryId(path) }
      markerPath = join(admin, marker)
      await writeFile(markerPath, record.token, { flag: 'wx', mode: 0o600 })
      markerWritten = true
      ownerPath = path + '.json'
      // R-E: write the ownership record to a same-directory temp file and
      // atomically rename it into place, so a partial write can never leave a
      // half-written owner json that would block future prepare calls.
      ownerTempPath = `${ownerPath}.${randomUUID()}.tmp.json`
      await writeFile(ownerTempPath, JSON.stringify(record), { flag: 'wx', mode: 0o600 })
      await rename(ownerTempPath, ownerPath)
      ownerTempPath = undefined
      ownerWritten = true
      return { path, branch }
    } catch (error) {
      // Never force-remove anything: clean up only artifacts created by this
      // prepare attempt, and only remove a freshly added worktree when Git
      // confirms it is clean.
      if (ownerTempPath) {
        await unlink(ownerTempPath).catch(() => undefined)
        ownerTempPath = undefined
      }
      let worktreeRetained = false
      if (addedWorktree) {
        try {
          const worktreeFilters = await filterOverrides(path)
          const changes = await git(path, [
            ...worktreeFilters, 'status', '--porcelain=v1', '-z',
            '--untracked-files=all', '--ignored', '--ignore-submodules=none'
          ]).catch(() => 'dirty')
          if (!changes) {
            await git(root, [...worktreeFilters, 'worktree', 'remove', '--', path]).catch(() => undefined)
          }
        } catch {
          // Leave non-pristine worktrees untouched for Owner inspection.
        }
        // R-E: if the worktree survives cleanup (dirty or removal failed),
        // keep its owner marker/json so it does not become an unowned orphan.
        worktreeRetained = Boolean(
          await optional(lstat(path)).catch(() => undefined)
        )
      }
      if (!worktreeRetained) {
        if (ownerWritten && ownerPath) {
          await unlink(ownerPath).catch(() => undefined)
        }
        if (markerWritten && markerPath) {
          await unlink(markerPath).catch(() => undefined)
        }
      }
      // rmdir removes only empty directories; non-empty destinations survive.
      if (!destinationExisted && !worktreeRetained) await rmdir(path).catch(() => undefined)
      for (const dir of [...createdDirs].reverse()) {
        await rmdir(dir).catch(() => undefined)
      }
      throw error
    }
  }

  async archive(root: string, path: string, others: string[]): Promise<void> {
    if (!isAbsolute(path) || !/^[a-f0-9]{20}$/.test(basename(path))) return
    const source = await realpath(root)
    return serialize(source, async () => {
      const storage = this.storage(source)
      if (dirname(path) !== storage || contains(source, path)) return
      for (const ref of others) {
        if (contains(path, ref) || contains(path, (await optional(realpath(ref))) ?? ref)) return
      }
      const owner = await ownerFile(path)
      if (!owner) return
      const repo = await repository(source)
      const { admin, locked } = await verifyOwner(repo, owner)
      if (locked) throw new Error('Worktree is locked')
      const filters = await filterOverrides(path)
      await ensureClean(path, admin, filters)
      if (await directoryId(path) !== owner.directoryId) throw new Error('Worktree ownership changed')
      // Git gets the final cleanliness check. Never force removal or delete a branch.
      await git(source, [...filters, 'worktree', 'remove', '--', path])
      await unlink(path + '.json')
    })
  }
}
