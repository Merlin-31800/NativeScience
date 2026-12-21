// @vitest-environment happy-dom
import React from 'react'
import {cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react'
import {afterEach, beforeEach, expect, it, vi} from 'vitest'
import {GitMutationControls} from '../../src/renderer/src/components/GitMutationControls'
import type {GitChange, GitStatus} from '../../src/shared/remoteGit'
const working:GitChange={path:'src/notes.ts',area:'working',version:'a'.repeat(64),status:'M'}
const staged:GitChange={...working,area:'staged',version:'b'.repeat(64)}
const extra:GitChange={...staged,path:'results.csv'}
const status:GitStatus={branch:'topic',changes:[working,staged,extra],readOnly:true,omitted:0,limited:false}
const mutate=vi.fn()
const refresh=vi.fn()
const renderBar=(selected:GitChange|undefined=working, page=status) =>
  <GitMutationControls workspace="dir" workspaceId="A" active status={page} selected={selected} refresh={refresh} />
const byId=(id:string)=>screen.getByTestId('git-'+id)
const click=(id:string)=>fireEvent.click(byId(id))
beforeEach(()=>{
  vi.resetAllMocks()
  mutate.mockResolvedValue({})
  Object.defineProperty(window,'electronAPI',{configurable:true,value:{workspaceGit:{mutate}}})
})
afterEach(cleanup)

it('confirms the exact file before restore, allows cancelling, and ignores stale selections',async()=>{
  const ui=render(renderBar())
  click('restore')
  expect(byId('confirm-files').textContent).toContain(working.path)
  click('cancel')
  expect(mutate).not.toHaveBeenCalled()
  click('restore')
  const changed={...working,version:'f'.repeat(64)}
  ui.rerender(renderBar(changed,{...status,changes:[changed]}))
  expect((byId('confirm') as HTMLButtonElement).disabled).toBe(true)
  click('cancel')
  click('restore')
  click('confirm')
  await waitFor(()=>expect(refresh).toHaveBeenCalledTimes(1))
  expect(mutate).toHaveBeenCalledWith({workspace:'dir',workspaceId:'A',action:'restore',
    change:{area:'working',path:working.path,version:changed.version}})
})

it('previews all staged paths, ignores unstaged content, requires a message and prevents double writes',async()=>{
  let finish!:(r:any)=>void
  mutate.mockImplementationOnce(()=>new Promise(r=>{finish=r}))
  render(renderBar())
  click('commit')
  expect(byId('confirm-files').textContent).toContain('results.csv')
  expect((byId('confirm') as HTMLButtonElement).disabled).toBe(true)
  fireEvent.change(byId('message'),{target:{value:'  Keep staging boundaries  '}})
  click('confirm')
  click('confirm')
  expect(mutate).toHaveBeenCalledOnce()
  expect(mutate).toHaveBeenCalledWith({workspace:'dir',workspaceId:'A',action:'commit',branch:'topic',
    message:'Keep staging boundaries',staged:[staged,extra].map(({path,version})=>({path,version}))})
  finish({commit:'0123456789'})
  await waitFor(()=>expect(refresh).toHaveBeenCalledOnce())
  expect(screen.getByRole('status').textContent).toContain('0123456')
})

it('keeps a failed commit message editable and locks confirmation on a branch change',async()=>{
  mutate.mockRejectedValueOnce(new Error('GIT_IDENTITY'))
  const ui=render(renderBar())
  click('commit')
  fireEvent.change(byId('message'),{target:{value:'Working message'}})
  click('confirm')
  await screen.findByRole('alert')
  expect((byId('message') as HTMLTextAreaElement).value).toBe('Working message')
  ui.rerender(renderBar(working,{...status,branch:'different'}))
  expect((byId('confirm') as HTMLButtonElement).disabled).toBe(true)
})

it('never offers restore for untracked or staged files, and sends only versioned path data',async()=>{
  const added={...working,area:'untracked' as const,status:'?'}
  const ui=render(renderBar(added,{...status,changes:[added]}))
  expect(screen.queryByTestId('git-restore')).toBeNull()
  click('stage')
  await waitFor(()=>expect(refresh).toHaveBeenCalledOnce())
  expect(mutate).toHaveBeenCalledWith(expect.objectContaining({action:'stage',change:{path:added.path,version:added.version,area:'untracked'}}))
  ui.rerender(renderBar(staged))
  expect(screen.queryByTestId('git-restore')).toBeNull()
  click('unstage')
  await waitFor(()=>expect(refresh).toHaveBeenCalledTimes(2))
  expect(mutate).toHaveBeenLastCalledWith(expect.objectContaining({action:'unstage'}))
})
