import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionStore } from '../src/main/session/sessionStore'
import { WorkspaceRegistry } from '../src/main/workspaces/WorkspaceRegistry'

let base: string, root: string, data: string, file: string, registry: WorkspaceRegistry

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'native-science-workspaces-'))
  data = join(base, 'data')
  file = join(data, 'workspace-catalog.json')
  root = join(base, 'research')
  await mkdir(join(root, 'nested'), { recursive: true })
  registry = new WorkspaceRegistry(data)
})

afterEach(async () => {
  await rm(base, { recursive: true, force: true })
})

describe('host workspace registry', () => {
  test('P1-01 exact resolved roots deduplicate concurrently while subdirectories remain independent', async () => {
    const peer = new WorkspaceRegistry(data)
    const [a, b, c] = await Promise.all([
      registry.ensureProject(root), peer.ensureProject(root + '/nested/..'), peer.ensureProject(join(root, 'nested'))
    ])
    expect(a.id).toMatch(/^prj_[a-f0-9]{16}$/)
    expect(a).toEqual(b)
    expect(c.id).not.toBe(a.id)
    const snapshot = await peer.snapshot()
    expect(snapshot.projects).toHaveLength(2)
    expect(snapshot.workspaces).toHaveLength(0)
    expect(await new WorkspaceRegistry(data).snapshot()).toEqual(snapshot)
  })

  test('P1-01 path matching follows platform case rules without resolving directory links', async () => {
    const project = await registry.ensureProject(root)
    const spelling = process.platform === 'win32' ? root.toUpperCase() : root
    expect((await registry.ensureProject(spelling)).id).toBe(project.id)
    const space = await registry.createWorkspace({ projectId: project.id, requestId: 'p' })
    await registry.reconcile([{ id: 'history', workspacePath: spelling }])
    expect((await registry.snapshot()).sessionWorkspaces.history).toBe(space.id)
    const alias = join(base, 'alias')
    await symlink(root, alias, process.platform === 'win32' ? 'junction' : 'dir')
    const linked = await registry.ensureProject(alias)
    expect(linked.id).not.toBe(project.id)
    expect(linked.root).toBe(alias)
  })

  test('P1-01 archived roots get fresh IDs without reviving old workspaces or reassigning sessions', async () => {
    const project = await registry.ensureProject(root)
    const space = await registry.createWorkspace({ projectId: project.id, requestId: 'a' })
    await registry.bindSession('s', space.id)
    await registry.setArchived(project.id, true)
    await expect(registry.assertAvailable(space.id)).rejects.toThrow()
    await expect(registry.createWorkspace({ projectId: project.id, requestId: 'b' })).rejects.toThrow()
    const replacement = await registry.ensureProject(root)
    expect(replacement.id).not.toBe(project.id)
    await expect(registry.setArchived(project.id, false)).rejects.toThrow()
    await registry.reconcile([{ id: 's', workspacePath: root }])
    expect((await registry.snapshot()).sessionWorkspaces).toEqual({ s: space.id })
  })

  test('P1-02 the stored grouping key normalizes SSH and HTTPS origins without credentials', async () => {
    const other = join(base, 'other', 'research')
    const different = join(base, 'third', 'research')
    for (const [path, remote] of [
      [root, 'https://person:private-token@example.org/lab/research.git?private-query'],
      [other, 'git@example.org:lab/research.git'],
      [different, 'ssh://git@example.org/another/research.git']
    ]) {
      await mkdir(path, { recursive: true })
      execFileSync('git', ['init', '-q', path], { windowsHide: true })
      execFileSync('git', ['config', '--local', 'remote.origin.url', remote], { cwd: path, windowsHide: true })
    }
    const peer = new WorkspaceRegistry(join(base, 'other-data'))
    const a = await registry.ensureProject(root)
    const b = await peer.ensureProject(other)
    const c = await peer.ensureProject(different)
    expect(a.id).not.toBe(b.id)
    expect((await registry.snapshot()).hostId).not.toBe((await peer.snapshot()).hostId)
    expect(a.projectKey).toBe(b.projectKey)
    expect(a.projectKey).not.toBe(c.projectKey)
    expect(await readFile(file, 'utf8')).not.toContain('private-')
    const space = await registry.createWorkspace({ projectId: a.id, requestId: '1' })
    await registry.updateProjectKey(a.id, 'custom-group')
    await registry.renameProject(a.id, 'My project')
    const reloaded = await new WorkspaceRegistry(data).snapshot()
    expect(reloaded.projects).toEqual([{ ...a, name: 'My project', projectKey: 'custom-group' }])
    expect(reloaded.workspaces).toEqual([space])
  })

  test('P1-03 same directory permits independent empty workspaces and durable idempotent retries', async () => {
    const project = await registry.ensureProject(root)
    const input = { projectId: project.id, name: 'Draft', requestId: 'first' }
    const [a, b, c] = await Promise.all([
      registry.createWorkspace(input), new WorkspaceRegistry(data).createWorkspace(input),
      registry.createWorkspace({ ...input, requestId: 'second' })
    ])
    expect(a).toEqual(b)
    expect(a.id).toMatch(/^wks_[a-f0-9]{16}$/)
    expect(c.id).not.toBe(a.id)
    expect(c.path).toBe(a.path)
    expect(a.requestId).toBe('first')
    await registry.renameWorkspace(a.id, 'Revised')
    expect((await new WorkspaceRegistry(data).createWorkspace(input)).name).toBe('Revised')
    await expect(registry.createWorkspace({ ...input, name: 'conflicting' })).rejects.toThrow()
    const snapshot = await registry.snapshot()
    expect(snapshot.workspaces).toHaveLength(2)
    expect(snapshot.workspaces.find(w => w.id === c.id)).toEqual(c)
    expect(snapshot.sessionWorkspaces).toEqual({})
  })

  test('P1-03 requests in separate host processes cannot overwrite concurrent changes', async () => {
    const project = await registry.ensureProject(root)
    const worker = "import {WorkspaceRegistry} from './src/main/workspaces/WorkspaceRegistry';" +
      "await new WorkspaceRegistry(process.env.DIR).createWorkspace({projectId: process.env.PROJECT_ID, requestId: process.env.REQ})"
    await Promise.all(['one', 'two', 'one'].map(async request => {
      const proc = Bun.spawn([process.execPath, '-e', worker], {
        cwd: join(import.meta.dir, '..'), env: { ...process.env, DIR: data, PROJECT_ID: project.id, REQ: request },
        stderr: 'pipe'
      })
      if (await proc.exited !== 0) throw new Error(await new Response(proc.stderr).text())
    }))
    expect((await registry.snapshot()).workspaces.map(w => w.requestId).sort()).toEqual(['one', 'two'])
  })

  test('P0-07 real legacy session, fork and no-directory history stay readable byte-for-byte after replay', async () => {
    const store = new SessionStore(data)
    const source = await store.createSession('Original', root)
    const message = { id: randomUUID(), role: 'user' as const, content: 'source', timestamp: Date.now() }
    await store.appendMessage(source.id, message)
    const fork = await store.forkSession(source.id, message.id)
    expect(fork).toBeTruthy()
    const withoutPath = await store.createSession('No folder')
    const old = await store.listSessions()
    const paths = await Promise.all(old.map(async s => (await store.findSessionFilePath(s.id))!))
    const bytes = () => Promise.all(paths.map(path => readFile(path, 'utf8')))
    const before = await bytes()
    await registry.reconcile([source])
    const initial = await registry.snapshot()
    await writeFile(join(data, '.workspace-catalog.json.interrupted.tmp'), '{"partial":')
    await new WorkspaceRegistry(data).reconcile(old)
    const replayed = await registry.snapshot()
    expect(replayed.workspaces).toHaveLength(1)
    expect(replayed.sessionWorkspaces).toEqual({
      [source.id]: initial.sessionWorkspaces[source.id], [fork!.id]: initial.sessionWorkspaces[source.id]
    })
    expect(replayed.sessionWorkspaces[withoutPath.id]).toBeUndefined()
    const stable = await readFile(file, 'utf8')
    await registry.reconcile(old)
    expect(await readFile(file, 'utf8')).toBe(stable)
    expect(await bytes()).toEqual(before)
    const rollback = new SessionStore(data)
    expect((await rollback.listSessions()).map(s => s.id).sort()).toEqual(old.map(s => s.id).sort())
    const restored = await rollback.getSession(fork!.id)
    expect(restored?.forkedFrom).toEqual({ sessionId: source.id, messageUuid: message.id })
    expect(restored?.messages[0]).toMatchObject(message)
    expect(restored?.activeLeafId).toBe(message.id)
  })

  test('P1-04 missing legacy directories retain history, invalid paths and ambiguous matches stay unassigned', async () => {
    const project = await registry.ensureProject(root)
    const first = await registry.createWorkspace({ projectId: project.id, requestId: 'first' })
    await registry.createWorkspace({ projectId: project.id, requestId: 'second' })
    const gone = join(base, 'gone')
    await registry.reconcile([
      { id: 'ambiguous', workspacePath: root },
      { id: 'unknown-id', workspacePath: root, workspaceId: 'unknown' },
      { id: 'no-path', workspacePath: '' },
      { id: 'relative', workspacePath: './bad' },
      { id: 'mismatched', workspacePath: join(root, 'nested'), workspaceId: first.id },
      { id: 'explicit', workspacePath: root, workspaceId: first.id },
      { id: 'missing', workspacePath: gone }
    ])
    const snapshot = await registry.snapshot()
    const missingId = snapshot.workspaces.find(w => w.path === gone)!.id
    expect(snapshot.sessionWorkspaces).toEqual({ explicit: first.id, missing: missingId })
    await expect(registry.assertAvailable(missingId)).rejects.toThrow()
    await expect(stat(gone)).rejects.toThrow()
  })

  test('P1-12 archive and restore retain history and require an existing checkout before use', async () => {
    const project = await registry.ensureProject(root)
    const workspace = await registry.createWorkspace({ projectId: project.id, requestId: 'w' })
    await registry.bindSession('s', workspace.id)
    const archived = await registry.setArchived(workspace.id, true)
    expect(await registry.setArchived(workspace.id, true)).toEqual(archived)
    await expect(registry.assertAvailable(workspace.id)).rejects.toThrow()
    const moved = join(base, 'moved')
    await rename(root, moved)
    await expect(registry.setArchived(workspace.id, false)).rejects.toThrow()
    const snapshot = await registry.snapshot()
    expect(snapshot.sessionWorkspaces.s).toBe(workspace.id)
    expect(snapshot.workspaces[0]).toEqual(archived)
    await expect(stat(root)).rejects.toThrow()
    await rename(moved, root)
    await registry.setArchived(workspace.id, false)
    expect(await registry.assertAvailable(workspace.id)).toEqual(workspace)
  })

  test('P1-14 moving a session survives stale session metadata and failed moves', async () => {
    const project = await registry.ensureProject(root)
    const a = await registry.createWorkspace({ projectId: project.id, requestId: 'a' })
    const b = await registry.createWorkspace({ projectId: project.id, requestId: 'b' })
    const c = await registry.createWorkspace({ projectId: project.id, requestId: 'c', path: join(root, 'nested'), isolation: 'existing' })
    await registry.bindSession('s', a.id)
    await registry.bindSession('s', b.id)
    await registry.reconcile([{ id: 's', workspacePath: root, workspaceId: a.id }])
    await expect(registry.bindSession('s', c.id)).rejects.toThrow()
    await registry.setArchived(a.id, true)
    await expect(registry.bindSession('s', a.id)).rejects.toThrow()
    await expect(registry.bindSession('s', 'not-found')).rejects.toThrow()
    expect((await new WorkspaceRegistry(data).snapshot()).sessionWorkspaces).toEqual({ s: b.id })
  })

  test('P1-14 rollback removes only the intended binding and retries safely after a restart', async () => {
    const project = await registry.ensureProject(root)
    const space = await registry.createWorkspace({ projectId: project.id, requestId: 'created' })
    await registry.bindSession('retained', space.id)
    await registry.bindSession('removed', space.id)
    await registry.unbindSession('removed')
    await new WorkspaceRegistry(data).unbindSession('removed')
    expect((await registry.snapshot()).sessionWorkspaces).toEqual({ retained: space.id })
  })

  test('P0-07 after a crashed writer, an abandoned lock and a partial file do not block a clean retry', async () => {
    const project = await registry.ensureProject(root)
    const worker = "import {createLockEngine} from './src/main/automation/lock-primitive/pidLockDir';" +
      "import {writeFileSync} from 'node:fs';" +
      "if(!createLockEngine().acquire(process.env.FILE + '.lock').ok) process.exit(1);" +
      "writeFileSync(process.env.FILE + '.interrupted.tmp', '{')"
    const child = Bun.spawn([process.execPath, '-e', worker], {
      cwd: join(import.meta.dir, '..'), env: { ...process.env, FILE: file },
    })
    expect(await child.exited).toBe(0)
    await new WorkspaceRegistry(data).reconcile([{ id: 'recovered', workspacePath: root }])
    const after = await registry.snapshot()
    expect(after.projects).toEqual([project])
    expect(after.sessionWorkspaces.recovered).toBe(after.workspaces[0].id)
  })

  test('invalid inputs never become workspaces and a rejected operation does not poison the queue', async () => {
    const project = await registry.ensureProject(root)
    const input = { projectId: project.id, requestId: 'req' }
    await expect(registry.ensureProject('')).rejects.toThrow()
    await expect(registry.ensureProject(file)).rejects.toThrow()
    await expect(registry.createWorkspace({ ...input, path: join(base, 'not-found') })).rejects.toThrow()
    await expect(registry.createWorkspace({ ...input, requestId: '' })).rejects.toThrow()
    await expect(registry.renameProject(project.id, '   ')).rejects.toThrow()
    const space = await registry.createWorkspace(input)
    await expect(registry.bindSession('__proto__', space.id)).rejects.toThrow()
    expect((await registry.snapshot()).workspaces).toEqual([space])
  })

  test('P0-07 unreadable or inconsistent state blocks writes and preserves the original bytes', async () => {
    const project = await registry.ensureProject(root)
    const original = await readFile(file, 'utf8')
    for (const invalid of ['{"broken":', '{}', JSON.stringify({ ...JSON.parse(original), sessionWorkspaces: { s: 'missing' } })]) {
      await writeFile(file, invalid)
      await expect(registry.renameProject(project.id, 'new name')).rejects.toThrow()
      expect(await readFile(file, 'utf8')).toBe(invalid)
    }
    await writeFile(file, original)
    expect((await registry.snapshot()).projects).toEqual([project])
  })
})
