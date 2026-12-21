import { createHash, randomBytes } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { basename, isAbsolute, resolve } from 'node:path'
import type { ProjectRecord, WorkspaceCatalog, WorkspaceRecord } from '../../shared/workspaceCatalog'
import { CatalogStore, isolationSchema, sessionIdSchema, type StoredCatalog } from './catalogStore'
import { deriveProjectKey } from './projectKey'
import { legacyPathKey, pathKey } from './routing'

type WorkspaceInput = {
  projectId: string
  requestId: string
  name?: string
  path?: string
  isolation?: WorkspaceRecord['isolation']
  branch?: string
}
type LegacySession = { id: string; workspacePath: string; workspaceId?: string }

function label(value: string): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) throw new Error('Invalid workspace label')
  return value.trim()
}

function absolute(path: string): string {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) throw new Error('Invalid workspace path')
  return resolve(path)
}

async function requireDirectory(path: string) {
  try {
    if ((await stat(path)).isDirectory()) return
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
  }
  throw Object.assign(new Error('Workspace directory unavailable'), { code: 'WORKSPACE_PATH_MISSING' })
}

function byId<T extends { id: string }>(records: T[], id: string): T {
  const record = records.find(item => item.id === id)
  if (!record) throw new Error('Unknown project or workspace')
  return record
}

function active<T extends { archivedAt?: number }>(record: T): T {
  if (record.archivedAt != null) throw new Error('Project or workspace archived')
  return record
}

async function available(catalog: WorkspaceCatalog, workspaceId: string): Promise<WorkspaceRecord> {
  const space = active(byId(catalog.workspaces, workspaceId))
  active(byId(catalog.projects, space.projectId))
  await requireDirectory(space.path)
  return space
}

async function addProject(catalog: StoredCatalog, root: string, name?: string): Promise<ProjectRecord> {
  const project: ProjectRecord = {
    id: 'prj_' + randomBytes(8).toString('hex'),
    root, name: name ?? (basename(root) || root),
    projectKey: await deriveProjectKey(root), createdAt: Date.now()
  }
  catalog.projects.push(project)
  return project
}

function addWorkspace(catalog: StoredCatalog, placement: Omit<WorkspaceRecord, 'id' | 'createdAt'>): WorkspaceRecord {
  const workspace = { ...placement, id: 'wks_' + randomBytes(8).toString('hex'), createdAt: Date.now() }
  catalog.workspaces.push(workspace)
  return workspace
}

/** Host-owned placement metadata. No project directories or transcripts are created, moved or deleted here. */
export class WorkspaceRegistry {
  private readonly store: CatalogStore

  constructor(dataDir: string) {
    this.store = new CatalogStore(dataDir)
  }

  async snapshot(): Promise<WorkspaceCatalog> {
    const { hostId, projects, workspaces, sessionWorkspaces } = await this.store.snapshot()
    return { hostId, projects, workspaces, sessionWorkspaces }
  }

  async assertAvailable(workspaceId: string): Promise<WorkspaceRecord> {
    return available(await this.snapshot(), workspaceId)
  }

  ensureProject(root: string, name?: string): Promise<ProjectRecord> {
    return this.store.update(async catalog => {
      const path = absolute(root)
      await requireDirectory(path)
      const key = pathKey(path)
      const found = catalog.projects.find(p => pathKey(p.root) === key && p.archivedAt == null)
      return found ?? addProject(catalog, path, name === undefined ? undefined : label(name))
    })
  }

  createWorkspace(input: WorkspaceInput): Promise<WorkspaceRecord> {
    return this.store.update(async catalog => {
      const project = byId(catalog.projects, input.projectId)
      const requestId = label(input.requestId)
      const path = input.path === undefined ? project.root : absolute(input.path)
      const isolation = isolationSchema.parse(input.isolation ?? 'local')
      const name = input.name === undefined ? undefined : label(input.name)
      const branch = input.branch === undefined ? undefined : label(input.branch)
      const digestFor = (key: string) =>
        createHash('sha256').update(JSON.stringify([project.id, key, name, isolation, branch])).digest('hex')
      const digest = digestFor(pathKey(path))
      const legacyDigest = digestFor(legacyPathKey(path))
      const replay = catalog.workspaces.find(w => w.requestId === requestId)
      if (replay) {
        const storedDigest = catalog.requestHashes[replay.id]
        // Dual-read persisted request hashes: hashes written before J2I used the
        // legacy path formatting; keep accepting them without rewriting storage
        // so rolling back to an older build remains possible.
        if (storedDigest !== digest && storedDigest !== legacyDigest) throw new Error('Workspace request conflict')
        return replay
      }
      active(project)
      await requireDirectory(path)
      const space = addWorkspace(catalog, {
        projectId: project.id, path, name: name ?? branch ?? (basename(path) || path), isolation, requestId,
        ...(branch && { branch })
      })
      catalog.requestHashes[space.id] = digest
      return space
    })
  }

  renameWorkspace(id: string, name: string): Promise<WorkspaceRecord> {
    return this.store.update(catalog => {
      const space = byId(catalog.workspaces, id)
      space.name = label(name)
      return space
    })
  }

  renameProject(id: string, name: string): Promise<ProjectRecord> {
    return this.store.update(catalog => {
      const project = byId(catalog.projects, id)
      project.name = label(name)
      return project
    })
  }

  updateProjectKey(id: string, projectKey: string): Promise<ProjectRecord> {
    return this.store.update(catalog => {
      const project = byId(catalog.projects, id)
      project.projectKey = label(projectKey)
      return project
    })
  }

  setArchived(id: string, archived: boolean): Promise<ProjectRecord | WorkspaceRecord> {
    return this.store.update(async catalog => {
      if (typeof archived !== 'boolean') throw new Error('Invalid archive state')
      const record = catalog.projects.find(p => p.id === id) ?? byId(catalog.workspaces, id)
      if (archived) {
        record.archivedAt ??= Date.now()
      } else if (record.archivedAt != null) {
        if ('root' in record) {
          if (catalog.projects.some(p => pathKey(p.root) === pathKey(record.root) && p.archivedAt == null)) {
            throw new Error('An active project already uses this root')
          }
          await requireDirectory(record.root)
        } else {
          active(byId(catalog.projects, record.projectId))
          await requireDirectory(record.path)
        }
        delete record.archivedAt
      }
      return record
    })
  }

  bindSession(sessionId: string, workspaceId: string): Promise<void> {
    return this.store.update(async catalog => {
      sessionIdSchema.parse(sessionId)
      const workspace = await available(catalog, workspaceId)
      const previous = catalog.sessionWorkspaces[sessionId]
      if (previous && pathKey(byId(catalog.workspaces, previous).path) !== pathKey(workspace.path)) {
        throw new Error('Cannot change the session execution directory')
      }
      catalog.sessionWorkspaces[sessionId] = workspace.id
    })
  }

  unbindSession(sessionId: string): Promise<void> {
    return this.store.update(catalog => {
      sessionIdSchema.parse(sessionId)
      delete catalog.sessionWorkspaces[sessionId]
    })
  }

  /** Backfill only. Persisted moves take precedence over stale transcript metadata.
   * Never guess between siblings, even if one has since been archived. */
  reconcile(sessions: LegacySession[]): Promise<void> {
    return this.store.update(async catalog => {
      const known = new Map<string, string>()
      const paths = new Map<string, string | null>()
      for (const w of catalog.workspaces) {
        const key = pathKey(w.path)
        known.set(w.id, key)
        paths.set(key, paths.has(key) ? null : w.id)
      }
      const activeRoots = new Map(catalog.projects.filter(p => p.archivedAt == null).map(p => [pathKey(p.root), p]))
      for (const session of sessions) {
        const { id, workspaceId, workspacePath } = session
        if (!sessionIdSchema.safeParse(id).success || Object.hasOwn(catalog.sessionWorkspaces, id)) continue
        if (typeof workspacePath !== 'string' || !isAbsolute(workspacePath) || workspacePath.includes('\0')) continue
        const key = pathKey(workspacePath)
        if (workspaceId) {
          if (known.get(workspaceId) === key) catalog.sessionWorkspaces[id] = workspaceId
          continue
        }
        let candidate = paths.get(key)
        if (candidate === undefined) {
          // Retain unavailable legacy checkouts without creating directories.
          const path = resolve(workspacePath)
          const project = activeRoots.get(key) ?? await addProject(catalog, path)
          candidate = addWorkspace(catalog, {
            projectId: project.id, path, name: basename(path) || path, isolation: 'local'
          }).id
          paths.set(key, candidate)
        }
        if (candidate) catalog.sessionWorkspaces[id] = candidate
      }
    })
  }
}
