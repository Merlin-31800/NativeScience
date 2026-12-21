import { expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WorkspaceController } from '../src/main/workspaces/WorkspaceController'
import type { SessionStore } from '../src/main/session/sessionStore'

it('keeps the session owner after a failed deletion and refuses an ambiguous legacy write',async()=>{
  const root = await mkdtemp(join(tmpdir(),'ns-placement-'))
  try {
    const records = [{id:'legacy',workspacePath:''},{id:'a',workspacePath:root}]
    const store = {
      listSessions:async()=>records,
      getSession:async(id:string)=>records.find(row=>row.id===id),
      deleteSession:async()=>false
    } as unknown as SessionStore
    const controller = new WorkspaceController(root,store,()=>false)
    await controller.init(root)
    const [a] = (await controller.snapshot()).workspaces
    const catalog = await controller.action({type:'workspace.create',projectId:a.projectId,requestId:'b'})
    const b = catalog.workspaces[1]
    await expect(controller.remove('a')).resolves.toBe(false)
    expect.soft((await controller.snapshot()).sessionWorkspaces.a).toBe(a.id)
    await expect.soft(controller.admit('legacy',root,b.id)).rejects.toThrow()
    expect((await controller.snapshot()).sessionWorkspaces.legacy).toBeUndefined()
    await expect(controller.assertSession('a',b.id)).rejects.toThrow()
    await expect(controller.assertSession('a',a.id)).resolves.toMatchObject({id:a.id})
  } finally { await rm(root,{recursive:true,force:true}) }
})
