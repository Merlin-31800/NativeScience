import { randomBytes } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname, isAbsolute, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { z } from 'zod'
import { createLockEngine } from '../automation/lock-primitive/pidLockDir'
import { replaceDurably } from '../session/durableFile'
import { pathKey } from './routing'

const text = z.string().min(1)
const absolute = text.refine(p => isAbsolute(p) && p === resolve(p) && !p.includes('\0'))
const common = {
  id: text, name: text, createdAt: z.number().int().nonnegative(),
  archivedAt: z.number().int().nonnegative().optional()
}
export const isolationSchema = z.enum(['local', 'existing', 'worktree'])
export const sessionIdSchema = text.refine(id =>
  !!id.trim() && !Object.hasOwn(Object.prototype, id) && !id.includes('\0')
)

const schema = z.object({
  hostId: text,
  projects: z.array(z.object({ ...common, root: absolute, projectKey: text }).strict()),
  workspaces: z.array(z.object({
    ...common, projectId: text, path: absolute, isolation: isolationSchema,
    branch: text.optional(), requestId: text.optional()
  }).strict()),
  sessionWorkspaces: z.record(sessionIdSchema, text),
  // Original input hashes stay private and survive later renames/archives.
  requestHashes: z.record(text, text)
}).strict()

export type StoredCatalog = z.infer<typeof schema>

function decode(raw: string): StoredCatalog {
  const catalog = schema.parse(JSON.parse(raw))
  const projects = new Set<string>(), roots = new Set<string>()
  const workspaces = new Set<string>(), requests = new Set<string>()
  for (const project of catalog.projects) {
    if (projects.has(project.id)) throw new Error('Duplicate project id')
    projects.add(project.id)
    if (project.archivedAt == null) {
      const key = pathKey(project.root)
      if (roots.has(key)) throw new Error('Duplicate active project root')
      roots.add(key)
    }
  }
  for (const space of catalog.workspaces) {
    if (!projects.has(space.projectId) || projects.has(space.id) || workspaces.has(space.id)) {
      throw new Error('Invalid workspace membership')
    }
    if (space.requestId) {
      if (requests.has(space.requestId) || !Object.hasOwn(catalog.requestHashes, space.id)) {
        throw new Error('Invalid workspace request')
      }
      requests.add(space.requestId)
    }
    workspaces.add(space.id)
  }
  if (Object.values(catalog.sessionWorkspaces).some(id => !workspaces.has(id))) {
    throw new Error('Unknown session workspace')
  }
  return catalog
}

// Queue locally to preserve invocation order, then acquire the host's existing
// cross-process lock. Always read inside the lock, including after a failure.
const pending = new Map<string, Promise<unknown>>()
const locks = createLockEngine()

async function lock(file: string) {
  const deadline = Date.now() + 15_000
  for (;;) {
    const result = locks.acquire(file + '.lock')
    if (result.ok) return result.token
    if (Date.now() >= deadline || !['self', 'fresh-dir', 'holder-alive', 'budget-exhausted'].includes(result.reason)) {
      throw new Error('Workspace catalog lock unavailable: ' + result.reason)
    }
    await wait(20)
  }
}

async function read(file: string) {
  try {
    return decode(await readFile(file, 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  }
}

export class CatalogStore {
  private readonly file: string

  constructor(dataDir: string) {
    this.file = resolve(dataDir, 'workspace-catalog.json')
  }

  async snapshot(): Promise<StoredCatalog> {
    // Atomic replacement makes a committed snapshot readable without taking a lock.
    return (await read(this.file)) ?? this.update(catalog => catalog)
  }

  update<T>(edit: (catalog: StoredCatalog) => T | Promise<T>): Promise<T> {
    const run = async () => {
      await mkdir(dirname(this.file), { recursive: true })
      const token = await lock(this.file)
      try {
        const previous = await read(this.file)
        const before = previous && JSON.stringify(previous)
        const catalog = previous ?? {
          hostId: 'srv_' + randomBytes(16).toString('base64url'),
          projects: [], workspaces: [], sessionWorkspaces: {}, requestHashes: {}
        }
        const result = await edit(catalog)
        const after = JSON.stringify(catalog)
        if (before !== after) {
          decode(after)
          await replaceDurably(this.file, after)
        }
        return result
      } finally {
        locks.release(token)
      }
    }
    const job = (pending.get(this.file) ?? Promise.resolve()).then(run, run)
    pending.set(this.file, job)
    return job.finally(() => {
      if (pending.get(this.file) === job) pending.delete(this.file)
    })
  }
}
