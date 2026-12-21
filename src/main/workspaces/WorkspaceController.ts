import { isAbsolute } from 'node:path'
import { workspaceActionSchema } from '../../shared/workspaceCatalog'
import type { SessionStore } from '../session/sessionStore'
import { WorkspaceRegistry } from './WorkspaceRegistry'
import { WorktreeService } from './WorktreeService'
import { isActive, pathKey, routeSession, serializeWorkspaceOps } from './routing'

/** One admission queue for resource mutations. Session storage stays authoritative for transcripts. */
export class WorkspaceController {
  private readonly registry: WorkspaceRegistry
  private readonly git: WorktreeService
  private readonly enqueue = serializeWorkspaceOps()
  constructor(dataDir:string, private readonly store:SessionStore, private readonly running:(id:string)=>boolean) {
    this.registry = new WorkspaceRegistry(dataDir)
    this.git = new WorktreeService(dataDir)
  }
  async init(root:string) {
    await this.registry.reconcile(await this.store.listSessions())
    const state = await this.snapshot()
    if (!state.workspaces.some(w => pathKey(w.path) === pathKey(root))) {
      const project = await this.registry.ensureProject(root)
      await this.registry.createWorkspace({projectId:project.id,requestId:'default-'+project.id})
    }
  }
  snapshot() { return this.registry.snapshot() }
  withSession<T>(id:string, operation:()=>Promise<T>):Promise<T> {
    return this.enqueue(async()=>{
      await this.assertSession(id)
      return operation()
    })
  }
  async path(id:string) { return (await this.registry.assertAvailable(id)).path }
  async assertSession(sessionId:string, workspaceId?:string) {
    const state = await this.snapshot()
    const owner = state.sessionWorkspaces[sessionId]
    if (!owner || (workspaceId && owner !== workspaceId)) {
      throw Object.assign(new Error('Workspace membership changed'), {code:'FORBIDDEN'})
    }
    return this.registry.assertAvailable(owner)
  }
  private async resolveDirectory(path:string, id?:string, sessionId = '') {
    if (!path || !isAbsolute(path)) throw new Error('An absolute workspace directory is required')
    const current = await this.snapshot()
    const owner = routeSession(current,sessionId,path,id)
    if (owner) return this.registry.assertAvailable(owner)
    const project = await this.registry.ensureProject(path)
    return this.registry.createWorkspace({projectId:project.id,requestId:'default-'+project.id})
  }
  // Resolve ownership before the first fire without creating a placeholder session.
  resolveCronWorkspace(directory:string, sessionId:string, workspaceId?:string) {
    return this.enqueue(async()=> (await this.resolveDirectory(directory,workspaceId,sessionId)).id)
  }
  createSession(title:string|undefined, path:string, id?:string) {
    return this.enqueue(async()=>{
      const space = await this.resolveDirectory(path,id)
      const created = await this.store.createSession(title,space.path)
      await this.registry.bindSession(created.id,space.id)
      return {...created,workspaceId:space.id}
    })
  }
  admit(sessionId:string, directory:string, workspaceId?:string) {
    return this.enqueue(async()=>{
      const saved = await this.store.getSession(sessionId)
      if (saved && (!saved.workspacePath || !isAbsolute(saved.workspacePath) || pathKey(saved.workspacePath) !== pathKey(directory))) {
        throw new Error('Session directory changed')
      }
      const space = await this.resolveDirectory(directory, workspaceId, sessionId)
      if ((await this.snapshot()).sessionWorkspaces[sessionId] !== space.id) {
        await this.registry.bindSession(sessionId,space.id)
      }
      return saved
    })
  }
  fork(sessionId:string, fromMessageId:string, title?:string) {
    return this.enqueue(async()=>{
      const source = await this.assertSession(sessionId)
      const fork = await this.store.forkSession(sessionId,fromMessageId,title)
      if (!fork) return null
      await this.registry.bindSession(fork.id,source.id)
      return {...fork,workspaceId:source.id}
    })
  }
  remove(sessionId:string) {
    return this.enqueue(async()=>{
      const result = await this.store.deleteSession(sessionId)
      if (result) await this.registry.unbindSession(sessionId)
      return result
    })
  }
  action(input:unknown) {
    const a = workspaceActionSchema.parse(input)
    return this.enqueue(async()=>{
      const current = await this.snapshot()
      switch (a.type) {
        case 'project.add': await this.registry.ensureProject(a.root,a.name); break
        case 'project.rename': await this.registry.renameProject(a.projectId,a.name); break
        case 'project.archive': {
          if (!current.projects.some(p=>p.id===a.projectId)) throw new Error('Project not found')
          if (a.archived && current.workspaces.some(w=>w.projectId===a.projectId && !w.archivedAt)) {
            throw new Error('Archive project workspaces first')
          }
          await this.registry.setArchived(a.projectId,a.archived)
          break
        }
        case 'workspace.create': {
          const project = current.projects.find(p=>p.id===a.projectId && !p.archivedAt)
          if (!project) throw new Error('Project is unavailable')
          const isolation = a.isolation ?? 'local'
          const existing = current.workspaces.find(w=>w.requestId===a.requestId)
          if (existing && (existing.projectId!==a.projectId || existing.isolation!==isolation || existing.archivedAt)) {
            throw new Error('Workspace request conflict')
          }
          if (isolation==='local' && (a.branch || a.base || (a.path && pathKey(a.path)!==pathKey(project.root)))) {
            throw new Error('Invalid project checkout')
          }
          const checkout = isolation==='local' ? {path:project.root} :
            await this.git.prepare(project.root,{...a,isolation})
          await this.registry.createWorkspace({projectId:a.projectId,name:a.name,requestId:a.requestId,isolation,...checkout})
          break
        }
        case 'workspace.rename': await this.registry.renameWorkspace(a.workspaceId,a.name); break
        case 'workspace.archive': {
          const target = current.workspaces.find(w=>w.id===a.workspaceId)
          if (!target) throw new Error('Workspace not found')
          if (a.archived && !target.archivedAt) {
            const members = Object.entries(current.sessionWorkspaces)
            if (members.some(([id,owner])=>owner===target.id && this.running(id))) throw new Error('Workspace is busy')
            const project = current.projects.find(p=>p.id===target.projectId)!
            const others = current.workspaces.filter(w=>w.id!==target.id && isActive(current,w))
            await this.registry.setArchived(target.id,true)
            if (target.isolation!=='local') {
              try {
                await this.git.archive(project.root,target.path,others.map(w=>w.path))
              } catch (error) {
                // Preserve access after a rejected cleanup, never delete or reset user changes.
                await this.registry.setArchived(target.id,false)
                throw error
              }
            }
          } else if (!a.archived) await this.registry.setArchived(target.id,false)
          break
        }
        case 'session.move': {
          const saved = await this.store.getSession(a.sessionId)
          const target = await this.registry.assertAvailable(a.workspaceId)
          if (!saved || !saved.workspacePath || pathKey(saved.workspacePath)!==pathKey(target.path)) throw new Error('Session directory mismatch')
          if (this.running(a.sessionId)) throw new Error('Session is busy')
          await this.registry.bindSession(a.sessionId,target.id)
          break
        }
      }
      return this.snapshot()
    })
  }
}
