import { resolve } from 'node:path'
import { normalizeKeyPath } from '../../shared/paths'
import type { WorkspaceAction, WorkspaceCatalog, WorkspaceRecord } from '../../shared/workspaceCatalog'

/**
 * 主进程工作区身份 key：先把输入绝对化（`resolve`），再走共享的 `normalizeKeyPath` 语义，
 * 从而与渲染层联动 key 完全一致（正斜杠、去 file URI、非 WSL 小写、WSL 保留大小写）。
 * 空/NUL 输入返回空串，不把空路径解析成 cwd。
 */
export function pathKey(path: string): string {
  if (typeof path !== 'string' || !path.trim()) return ''
  const normalized = normalizeKeyPath(path)
  if (!normalized || normalized.includes('\0')) return ''
  return normalizeKeyPath(resolve(normalized))
}

/**
 * J2I 之前 `pathKey` 的旧输出格式（`resolve` 后的平台原生分隔符，win32 小写）。
 * 仅用于兼容已持久化的 workspace catalog `requestHashes` 重放校验，不再用于新 key。
 */
export function legacyPathKey(path: string): string {
  const root = resolve(path)
  return process.platform === 'win32' ? root.toLowerCase() : root
}
export function isActive(catalog: WorkspaceCatalog, space: WorkspaceRecord) {
  return !space.archivedAt && catalog.projects.some(p => p.id === space.projectId && !p.archivedAt)
}

// A legacy path grant can become ambiguous through a symlink or a new checkout.
// ID-based subscriptions are independent of unrelated checkouts.
export function changesWorkspaceAccess(
  catalog: WorkspaceCatalog, action: WorkspaceAction,
  grants: {workspaces: string[]; workspaceIds?: string[]}
) {
  const ids = grants.workspaceIds ?? []
  const legacy = grants.workspaces.length > 0
  switch (action.type) {
    case 'workspace.create': return legacy
    case 'workspace.archive': return legacy || ids.includes(action.workspaceId)
    case 'project.archive':
      return legacy || catalog.workspaces.some(w => w.projectId === action.projectId && ids.includes(w.id))
    case 'session.move':
      return legacy || ids.includes(action.workspaceId) || ids.includes(catalog.sessionWorkspaces[action.sessionId])
    default: return false
  }
}
export function routeSession(catalog: WorkspaceCatalog, sessionId: string, directory: string, requested?: string): string | undefined {
  const owner = Object.hasOwn(catalog.sessionWorkspaces, sessionId) ? catalog.sessionWorkspaces[sessionId] : undefined
  if (owner && requested && owner !== requested) throw new Error('Session belongs to another workspace')
  const target = owner ?? requested
  const known = catalog.workspaces.filter(w => pathKey(w.path) === pathKey(directory))
  if (target) {
    const match = known.find(w => w.id === target)
    if (!match || !isActive(catalog,match)) throw new Error('Workspace is unavailable')
    return target
  }
  if (known.length > 1) throw new Error('Choose a workspace for this directory')
  if (known.length && !isActive(catalog,known[0])) throw new Error('Workspace is archived')
  return known[0]?.id
}

export function scopeSessions<T extends {id:string;workspacePath:string}>(catalog:WorkspaceCatalog,items:T[],workspaceId?:string) {
  return items.flatMap(item => {
    const id = catalog.sessionWorkspaces[item.id]
    if (workspaceId && id !== workspaceId) return []
    return [{...item, workspaceId:id}]
  })
}

// A write may touch the catalog, a Git checkout and a transcript. Keep the
// whole admission sequence ordered, without queuing long-running agent turns.
export function serializeWorkspaceOps() {
  let tail: Promise<unknown> = Promise.resolve()
  return <T>(task:()=>Promise<T>):Promise<T> => {
    const current = tail.then(task)
    tail = current.catch(()=>undefined)
    return current
  }
}
