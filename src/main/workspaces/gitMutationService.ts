import { execFile } from 'node:child_process'
import { constants, lstatSync, realpathSync, renameSync, unlinkSync, type Stats } from 'node:fs'
import { access, copyFile, lstat, open, readFile, realpath } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { gitMutationSchema, type GitMutation, type GitMutationResult } from '../../shared/gitMutation'
import type { GitChange } from '../../shared/remoteGit'
import { registerChildProcess } from '../agent/runtime/ProcessSupervisor'
import { WorkspaceGitService } from '../remote/WorkspaceGitService'
import { filterOverrides } from './worktreeGit'
import { pathKey } from './routing'

function fail(code: string): never {
  throw Object.assign(new Error(code), { code })
}

const identity = (s: Stats) => [s.dev, s.ino].join(':')
const signature = (s: Stats) => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].join(':')
function version(file: string) {
  const current = lstatSync(file, { throwIfNoEntry: false })
  return current && signature(current)
}
function unchanged(file: string, expected: string | undefined) {
  if (version(file) !== expected) fail('CONFLICT')
}
function cleanup(file: string, owned?: string) {
  // Never delete another writer's replacement, even on the error path.
  try { if (owned && version(file) === owned) unlinkSync(file) } catch { /* best effort */ }
}
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const ordinary = /^(?:100644|100755)$/
async function optionalStat(file: string) {
  try { return await lstat(file) }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
}

type Options = { discovery?: boolean; optional?: boolean; index?: string; input?: string; overrides?: string[] }
function run(cwd: string, args: string[], options: Options = {}): Promise<Buffer> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  Object.assign(env, {
    GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '', GIT_LFS_SKIP_SMUDGE: '1', LC_ALL: 'C'
  })
  if (options.index) env.GIT_INDEX_FILE = options.index
  const flags = [
    '--no-pager', '--literal-pathspecs', '--no-replace-objects',
    '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false',
    '-c', 'submodule.recurse=false', '-c', 'gc.auto=0',
    ...(options.discovery ? [] : ['-c', 'core.hooksPath=/dev/null']),
    ...(options.overrides ?? [])
  ]
  return new Promise((resolve, reject) => {
    const child = execFile('git', [...flags, ...args], {
      cwd, env, windowsHide: true, encoding: 'buffer', timeout: 12000, maxBuffer: 16 * 1024 * 1024
    }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout)
      if (options.optional && error.code === 1) return resolve(Buffer.alloc(0))
      const detail = stderr.toString()
      const code = error.code === 'ENOENT' ? 'GIT_UNAVAILABLE'
        : error.killed || error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'GIT_LIMIT'
        : /not a git repository/.test(detail) ? 'NOT_REPOSITORY'
        : /identity unknown|unable to auto-detect email|empty ident|no email was given|no name was given/i.test(detail) ? 'GIT_IDENTITY'
        : /cannot lock ref/.test(detail) ? 'CONFLICT' : 'GIT_ERROR'
      reject(Object.assign(new Error(code), { code }))
    })
    child.stdin?.on('error', () => {}).end(options.input)
    registerChildProcess(child, { kind: 'task', taskId: 'workspace-git-mutation' })
  })
}

async function git(cwd: string, args: string[], options?: Options) {
  const out = await run(cwd, args, options)
  return new TextDecoder('utf-8', { fatal: true }).decode(out).replace(/\r?\n$/, '')
}

// Query the effective hooks path before disabling execution. Refuse operations
// that would otherwise silently bypass the user's scripts or signature policy.
async function policies(root: string, action: GitMutation['action']) {
  const names = action === 'commit'
    ? ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'reference-transaction', 'post-index-change']
    : action === 'restore' ? [] : ['post-index-change']
  if (!names.length) return
  const hooks = await git(root, ['rev-parse', '--git-path', 'hooks'], { discovery: true })
  for (const name of process.platform === 'win32' ? names.flatMap(name => [name, name + '.exe']) : names) {
    try { await access(resolve(root, hooks, name), constants.X_OK) }
    catch (e) {
      if (['ENOENT', 'ENOTDIR', 'EACCES'].includes((e as NodeJS.ErrnoException).code ?? '')) continue
      throw e
    }
    fail('GIT_HOOKS')
  }
  if (await git(root, ['config', '--name-only', '--get-regexp', String.raw`^hook\..*\.event$`], { optional: true })) fail('GIT_HOOKS')
  if (action === 'commit' && await git(root, ['config', '--bool', '--get', 'commit.gpgsign'], { optional: true }) === 'true') fail('GIT_SIGNING')
}

async function ready(root: string, admin: string) {
  for (const name of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD', 'BISECT_START', 'rebase-apply', 'rebase-merge', 'sequencer', 'HEAD.lock']) {
    if (await optionalStat(join(admin, name))) fail('GIT_UNSUPPORTED')
  }
  if (await git(root, ['ls-files', '--unmerged', '-z'])) fail('GIT_UNSUPPORTED')
}

async function checkedPaths(root: string, paths: string[]) {
  // Check both sources: checkout and check-in may consult different copies
  // of .gitattributes. These conversions are not part of a file's row version.
  const names = ['filter', 'working-tree-encoding']
  const input = paths.join('\0') + '\0'
  const results = await Promise.all([[], ['--cached']].map(flags =>
    git(root, ['check-attr', ...flags, '-z', '--stdin', ...names], { input })))
  for (const attrs of results) {
    const tokens = attrs.split('\0')
    if (tokens.length !== 3 * names.length * paths.length + 1) fail('GIT_ERROR')
    for (let i = 2; i < tokens.length; i += 3) {
      if (!['unspecified', 'unset'].includes(tokens[i])) fail('GIT_FILTER')
    }
  }
}

// Compare the exact immutable tree to be committed against its parent, from
// the repository root. Workspace status may omit siblings and submodules.
async function checkTree(root: string, head: string, tree: string, paths: string[]) {
  const base = head || await git(root, ['hash-object', '-w', '-t', 'tree', '--stdin'])
  if (!oid.test(base)) fail('GIT_ERROR')
  const raw = await git(root, [
    'diff-tree', '-r', '--no-commit-id', '--raw', '-z', '--no-renames', '--ignore-submodules=none',
    '--no-relative', '--no-ext-diff', '--no-textconv', base, tree, '--'
  ])
  const parts = raw.split('\0')
  const expected = new Set(paths)
  for (let i = 0; i < parts.length - 1; i += 2) {
    if (!expected.delete(parts[i + 1])) fail('GIT_STAGED_MISMATCH')
    const [oldMode, newMode] = parts[i].slice(1).split(' ')
    if ([oldMode, newMode].some(mode => mode !== '000000' && !ordinary.test(mode))) fail('GIT_UNSUPPORTED')
  }
  if (expected.size) fail('GIT_STAGED_MISMATCH')
}

type FileAction = Exclude<GitMutation, { action: 'commit' }>
function supported(action: FileAction['action'], change: GitChange) {
  if (change.blocked || change.oldPath) return false
  if (action === 'unstage') return change.area === 'staged' && /^[AMD]$/.test(change.status)
  if (action === 'stage' && change.area === 'untracked') return change.status === '?'
  return change.area === 'working' && /^[MD]$/.test(change.status)
}

async function fileEntry(root: string, index: string, path: string, head?: string) {
  const raw = await git(root, head
    ? ['ls-tree', '-z', head, '--', path]
    : ['ls-files', '--stage', '-z', '--', path], { index })
  if (!raw) return
  const [header, name] = raw.split('\t')
  const fields = header.split(' ')
  const hash = fields[head ? 2 : 1]
  if (name !== path + '\0' || !ordinary.test(fields[0]) || !oid.test(hash)) fail('GIT_UNSUPPORTED')
  return { mode: fields[0], hash }
}

// Write the complete converted blob before the final version check. A missing
// file uses checkout-index without force, so a late recreation cannot be replaced.
async function restore(root: string, index: string, path: string, entry: { mode: string; hash: string },
  overrides: string[], verify: () => Promise<void>, assertActive: () => void) {
  const file = join(root, path)
  const before = await optionalStat(file)
  if (!before) {
    await verify()
    await git(root, ['checkout-index', '--', path], { index, overrides })
    return
  }
  if (!before.isFile() || before.nlink !== 1) fail('GIT_UNSUPPORTED')
  const data = await run(root, ['cat-file', '--filters', '--path=' + path, entry.hash], { index, overrides })
  const temp = join(dirname(file), '.git-restore-' + randomUUID())
  assertActive()
  if (pathKey(realpathSync(dirname(file))) !== pathKey(dirname(file))) fail('FORBIDDEN')
  const handle = await open(temp, 'wx', 0o600)
  let prepared: string | undefined
  try {
    try {
      await handle.writeFile(data)
      const mode = (before.mode & 0o666) | (entry.mode === '100755' ? (before.mode & 0o444) >> 2 : 0)
      await handle.chmod(mode)
      await handle.sync()
    } finally {
      try { prepared = signature(await handle.stat()) } finally { await handle.close() }
    }
    await verify()
    if (pathKey(realpathSync(dirname(file))) !== pathKey(dirname(file))) fail('FORBIDDEN')
    unchanged(file, signature(before))
    unchanged(temp, prepared)
    renameSync(temp, file)
    prepared = undefined
  } finally {
    cleanup(temp, prepared)
  }
}

/** Called after checking the local window or phone workspace grant. Writes are prepared
 * on the exclusive index lock, leaving the real index untouched until publish. */
export class GitMutationService {
  private readonly reader = new WorkspaceGitService()

  private async reviewed(input: GitMutation, workspace: string) {
    const status = await this.reader.status({ workspace })
    if (input.action === 'commit') {
      if (input.branch !== status.branch) fail('CONFLICT')
      const staged = status.changes.filter(c => c.area === 'staged')
      if (status.limited || status.omitted || staged.length !== input.staged.length) fail('GIT_STAGED_MISMATCH')
      const supplied = new Map(input.staged.map(c => [c.path, c.version]))
      for (const change of staged) {
        if (!supplied.has(change.path)) fail('GIT_STAGED_MISMATCH')
        if (change.version !== supplied.get(change.path)) fail('CONFLICT')
        if (change.blocked || !/^[AMDR]$/.test(change.status)) fail('GIT_UNSUPPORTED')
      }
      return staged.flatMap(c => c.oldPath ? [c.path, c.oldPath] : [c.path])
    }
    const change = status.changes.find(c => c.path === input.change.path && c.area === input.change.area)
    if (!change || change.version !== input.change.version) fail('CONFLICT')
    if (!supported(input.action, change)) fail('GIT_UNSUPPORTED')
    return [change.path]
  }

  async mutate(raw: GitMutation, assertActive: () => void): Promise<GitMutationResult> {
    const parsed = gitMutationSchema.safeParse(raw)
    if (!parsed.success) fail('INVALID_INPUT')
    const input = parsed.data
    assertActive()
    if (!isAbsolute(input.workspace)) fail('FORBIDDEN')
    const cwd = await realpath(input.workspace)
    const repo = await git(cwd, [
      'rev-parse', '--path-format=absolute', '--show-toplevel', '--absolute-git-dir', '--git-common-dir'
    ], { discovery: true })
    const fields = repo.split(/\r?\n/)
    if (fields.length !== 3 || fields.some(value => !isAbsolute(value))) fail('GIT_UNSUPPORTED')
    const [root, admin, common] = await Promise.all(fields.map(value => realpath(value)))
    const prefix = relative(root, cwd).split(sep).join('/')
    if (isAbsolute(prefix) || prefix === '..' || prefix.startsWith('../') || pathKey(cwd) !== pathKey(input.workspace)) fail('FORBIDDEN')
    // A copied .git file may point at a different checkout's index. A linked
    // worktree has its own administrative directory and reciprocal gitdir file.
    const marker = join(root, '.git')
    const markerStat = await lstat(marker)
    const markerVersion = identity(markerStat)
    if (markerStat.isDirectory()) {
      if (relative(marker, admin) || relative(common, admin)) fail('FORBIDDEN')
    } else {
      if (!markerStat.isFile() || relative(dirname(admin), join(common, 'worktrees'))) fail('FORBIDDEN')
      const backlink = (await readFile(join(admin, 'gitdir'), 'utf8')).trimEnd()
      if (relative(resolve(admin, backlink), marker)) fail('FORBIDDEN')
    }
    const index = join(admin, 'index')
    const lock = index + '.lock'
    assertActive()
    const handle = await open(lock, 'wx', 0o600).catch(e => {
      if (e.code === 'EEXIST') fail('GIT_BUSY')
      throw e
    })
    let owned: string | undefined
    try {
      try { owned = signature(await handle.stat()) } finally { await handle.close() }
      await ready(root, admin)
      await policies(root, input.action)
      const head = await git(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], { optional: true })
      if (head && !oid.test(head)) fail('GIT_ERROR')
      const paths = (await this.reviewed(input, cwd)).map(p => prefix ? prefix + '/' + p : p)
      if (paths.some(p => /(^|\/)\.git(\/|$)/i.test(p))) fail('FORBIDDEN')
      await checkedPaths(root, paths)
      const original = await optionalStat(index)
      if (original && (!original.isFile() || original.nlink !== 1)) fail('GIT_UNSUPPORTED')
      const initial = original && signature(original)
      assertActive()
      unchanged(lock, owned)
      unchanged(index, initial)
      if (original) await copyFile(index, lock)
      else await git(root, ['read-tree', '--empty'], { index: lock })
      owned = signature(lstatSync(lock))
      const verify = async () => {
        assertActive()
        unchanged(index, initial)
        unchanged(lock, owned)
        await ready(root, admin)
        if (await git(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], { optional: true }) !== head) fail('CONFLICT')
        await this.reviewed(input, cwd)
        await checkedPaths(root, paths)
        assertActive()
        if (pathKey(realpathSync(input.workspace)) !== pathKey(cwd) ||
            identity(lstatSync(marker)) !== markerVersion) fail('FORBIDDEN')
        unchanged(index, initial)
        unchanged(lock, owned)
      }

      if (input.action === 'commit') {
        const branch = await git(root, ['symbolic-ref', '--quiet', 'HEAD'], { optional: true })
        if (!branch.startsWith('refs/heads/')) fail('GIT_UNSUPPORTED')
        if (branch !== 'refs/heads/' + input.branch) fail('CONFLICT')
        unchanged(lock, owned)
        const tree = await git(root, ['write-tree'], { index: lock })
        owned = signature(lstatSync(lock))
        if (!oid.test(tree)) fail('GIT_ERROR')
        await checkTree(root, head, tree, paths)
        assertActive()
        const commit = await git(root, [
          '-c', 'commit.gpgsign=false', 'commit-tree', tree, ...(head ? ['-p', head] : [])
        ], { input: input.message + '\n' })
        if (!oid.test(commit)) fail('GIT_ERROR')
        await verify()
        // Pin both the local branch and its old object. An unrelated HEAD or
        // an intervening commit can never be overwritten by this update.
        await git(root, ['update-ref', '--no-deref', '-m', 'commit: ' + input.message.split(/\r?\n/)[0],
          branch, commit, head || '0'.repeat(commit.length)])
        return { commit }
      }

      const [path] = paths
      const entry = await fileEntry(root, lock, path)
      const overrides = await filterOverrides(root)
      if (overrides.join('').length > 16000) fail('GIT_LIMIT')
      if (input.action === 'restore') {
        if (!entry) fail('GIT_UNSUPPORTED')
        await restore(root, lock, path, entry, overrides, verify, assertActive)
        return {}
      }
      if (input.action === 'stage') {
        unchanged(lock, owned)
        await git(root, ['update-index', '--add', '--remove', '--', path], { index: lock, overrides })
      } else {
        const old = head && await fileEntry(root, lock, path, head)
        const args = old ? ['--add', '--cacheinfo', [old.mode, old.hash, path].join(',')] : ['--force-remove', '--', path]
        unchanged(lock, owned)
        await git(root, ['update-index', ...args], { index: lock, overrides })
      }
      // Git may replace the temporary index atomically. Pin its post-command
      // version before waiting for policy checks and a new status snapshot.
      owned = signature(lstatSync(lock))
      if (input.action === 'stage') await fileEntry(root, lock, path)
      await verify()
      unchanged(index, initial)
      unchanged(lock, owned)
      renameSync(lock, index)
      owned = undefined
      return {}
    } finally {
      cleanup(lock, owned)
    }
  }
}
