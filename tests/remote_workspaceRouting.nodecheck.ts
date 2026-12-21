import { describe, it, expect } from 'vitest'
import { resolve } from 'node:path'
import { workspaceActionSchema } from '../src/shared/workspaceCatalog'
import { changesWorkspaceAccess, routeSession, scopeSessions, serializeWorkspaceOps } from '../src/main/workspaces/routing'

const path = resolve('same')
const catalog = {
  hostId: 'h', projects: [{ id:'p', root:path, projectKey:'p', name:'project', createdAt:0 }],
  workspaces: ['A','B'].map(id => ({id, projectId:'p', path, name:id, createdAt:0, isolation:'local' as const})),
  sessionWorkspaces: { one:'A', two:'B' }
}
describe('workspace routing', () => {
  it('keeps unrelated phones attached when another workspace is created or archived', () => {
    const grants = {workspaces:[],workspaceIds:['A']}
    const create = {type:'workspace.create' as const, projectId:'p', requestId:'new'}
    const archive = {type:'workspace.archive' as const, workspaceId:'B', archived:true}
    expect(changesWorkspaceAccess(catalog,create,grants)).toBe(false)
    expect(changesWorkspaceAccess(catalog,archive,grants)).toBe(false)
    expect(changesWorkspaceAccess(catalog,{...archive,workspaceId:'A'},grants)).toBe(true)
    expect(changesWorkspaceAccess(catalog,create,{workspaces:[path]})).toBe(true)
    expect(changesWorkspaceAccess(catalog,{type:'project.archive',projectId:'p',archived:true},grants)).toBe(true)
    expect(changesWorkspaceAccess(catalog,{type:'project.rename',projectId:'p',name:'new'},grants)).toBe(false)
  })
  it('invalidates source and destination access for moved conversations', () => {
    const move = {type:'session.move' as const, sessionId:'one',workspaceId:'B'}
    const changes = (id:string) => changesWorkspaceAccess(catalog,move,{workspaces:[],workspaceIds:[id]})
    expect(changes('A')).toBe(true)
    expect(changes('B')).toBe(true)
    expect(changes('C')).toBe(false)
  })
  it('does not infer a sibling from the same path', () => {
    expect(routeSession(catalog,'one',path)).toBe('A')
    expect(() => routeSession(catalog,'one',path,'B')).toThrow()
    expect(() => routeSession(catalog,'new',path)).toThrow()
    expect(routeSession(catalog,'new',path,'B')).toBe('B')
    expect(() => routeSession(catalog,'new',resolve('elsewhere'),'A')).toThrow()
  })
  it('preserves old unassigned sessions while isolating scoped views', () => {
    const sessions = ['one','two','unknown'].map(id=>({id,workspacePath:path}))
    expect(scopeSessions(catalog,sessions,'A').map(s=>s.id)).toEqual(['one'])
    expect(scopeSessions(catalog,sessions).map(s=>s.id)).toEqual(['one','two','unknown'])
    const archived = {...catalog,workspaces:catalog.workspaces.map(w=>({...w,archivedAt:1}))}
    expect(() => routeSession(archived,'one',path)).toThrow()
  })
  it('rejects missing request identity and injected arguments', () => {
    const create = {type:'workspace.create', projectId:'p'}
    expect(workspaceActionSchema.safeParse(create).success).toBe(false)
    expect(workspaceActionSchema.safeParse({...create,requestId:'req',command:'test'}).success).toBe(false)
    expect(workspaceActionSchema.safeParse({...create,requestId:'req'}).success).toBe(true)
  })
  it('serializes concurrent writes and releases a failed request',async()=>{
    const enqueue = serializeWorkspaceOps()
    const order:string[] = []
    const a = enqueue(async()=>{order.push('a');await Promise.resolve();order.push('failure');throw new Error('failed')})
    const b = enqueue(async()=>{order.push('b');return 2})
    await expect(a).rejects.toThrow('failed')
    await expect(b).resolves.toBe(2)
    expect(order).toEqual(['a','failure','b'])
  })
})
