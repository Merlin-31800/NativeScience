// @vitest-environment happy-dom
import React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { GitChangesPanel } from '../../src/renderer/src/components/GitChangesPanel'
import { useLayoutStore } from '../../src/renderer/src/workspace/layout-store'
import type { GitChange, GitDiff, GitStatus } from '../../src/shared/remoteGit'

vi.mock('../../src/renderer/src/i18n', () => ({ useI18n: () => ({ lang:'en' }) }))
const one: GitChange = {path:'one.ts',area:'working',status:'M',version:'v1'}
const two: GitChange = {...one,path:'two.ts',version:'v2'}
const patch = (file:GitChange, text='secret source'): GitDiff => ({
  path:file.path,area:file.area,kind:'patch',additions:1,deletions:1,
  patch:'@@ -9 +10 @@ private function\n-old\n+'+text+' '+file.path+'\n'
})
let changes: GitChange[]
const status = vi.fn(async ():Promise<GitStatus>=>({branch:'topic',changes,readOnly:true,limited:false,omitted:0}))
const diff = vi.fn(async (_workspace:string, file:GitChange)=>patch(file))
const capture = vi.fn((event:Event)=>{event.preventDefault()})
const panel = (workspaceId='A'):React.ReactElement => <GitChangesPanel workspace="same" workspaceId={workspaceId} active/>
const click = (name:string) => fireEvent.click(screen.getByRole('button',{name}))
const edit = (value:string) => fireEvent.change(screen.getByLabelText('Comment on these lines'),{target:{value}})
function save(text:string) {
  click('Add comment · New 10')
  edit(text)
  click('Save comment')
}
async function open(file=one) {
  fireEvent.click(await screen.findByText(file.path))
  await screen.findByTestId('git-diff-view')
}
function focus(sessionId:string) {
  const state=useLayoutStore.getState()
  state.openTab({kind:'chat',sessionId})
}
function records() {
  return Array.from({length:localStorage.length},(_,i)=>localStorage.key(i)!)
    .filter(key=>key.startsWith('ns.git.review.'))
    .map(key=>[key,localStorage.getItem(key)!])
}
beforeEach(()=>{
  changes=[one,two]
  vi.clearAllMocks()
  Object.defineProperty(window,'electronAPI',{configurable:true,value:{workspaceGit:{status,diff}}})
  useLayoutStore.setState({workspaceId:'A'})
  focus('session-a')
  window.addEventListener('nexus-review-draft',capture)
})
afterEach(()=>{
  window.removeEventListener('nexus-review-draft',capture)
  cleanup()
  vi.unstubAllGlobals()
  localStorage.clear()
  sessionStorage.clear()
  vi.restoreAllMocks()
})

it('restores comments and editor from durable storage after a Git index refresh, without persisting source',async()=>{
  const view=render(panel())
  await open()
  save('review first')
  click('Add comment · Old 9')
  edit('unfinished')
  view.unmount()
  const stored=JSON.stringify(records())
  expect(stored).toContain('review first')
  expect(stored).toContain('unfinished')
  expect(stored).not.toContain('secret source')
  expect(stored).not.toContain('private function')
  changes=[{...one,version:'refreshed-index'}]
  render(panel())
  await open()
  expect(screen.getByText('review first')).toBeTruthy()
  expect((screen.getByLabelText('Comment on these lines') as HTMLTextAreaElement).value).toBe('unfinished')
  click('Save comment')
  expect(screen.getByText('review first')).toBeTruthy()
  expect(screen.getByText('unfinished')).toBeTruthy()
  fireEvent.click(screen.getAllByLabelText('Edit comment')[1])
  edit('edited')
  click('Save comment')
  expect(JSON.stringify(records())).not.toContain('review first')
  fireEvent.click(screen.getAllByLabelText('Delete comment')[0])
  click('Delete comment')
  expect(records()).toHaveLength(0)
})

it('isolates sessions, comparison modes, workspaces on one path and staged changes',async()=>{
  const view=render(panel())
  await open()
  save('session A only')
  act(()=>focus('session-b'))
  expect(screen.queryByText('session A only')).toBeNull()
  act(()=>focus('session-a'))
  await screen.findByText('session A only')
  fireEvent.change(screen.getByTestId('git-change-mode'),{target:{value:'uncommitted'}})
  await open()
  expect(screen.queryByText('session A only')).toBeNull()
  view.rerender(panel('B'))
  await open()
  expect(screen.queryByText('session A only')).toBeNull()
  changes=[{...one,area:'staged'}]
  view.rerender(panel())
  fireEvent.change(screen.getByTestId('git-change-mode'),{target:{value:'all'}})
  await open()
  expect(screen.queryByText('session A only')).toBeNull()
})

it('rebuilds all saved comments from fresh diffs and dispatches one draft, never an unfinished comment',async()=>{
  render(panel())
  await open()
  save('first')
  await open(two)
  save('second')
  click('Add comment · Old 9')
  edit('unfinished')
  expect(capture).not.toHaveBeenCalled()
  const before=diff.mock.calls.length
  click('Add all reviews to chat')
  await waitFor(()=>expect(capture).toHaveBeenCalledTimes(1))
  const text=(capture.mock.calls[0][0] as CustomEvent).detail.text
  expect(diff.mock.calls.slice(before).map(([,file])=>file.path)).toEqual([one.path,two.path])
  expect(text).toMatch(/one\.ts[\s\S]*New 10[\s\S]*first[\s\S]*secret source one\.ts[\s\S]*two\.ts[\s\S]*second[\s\S]*secret source two\.ts/)
  expect(text).not.toContain('unfinished')
})

it('blocks changed content before delivery, shows drift after reopening and restores the original version',async()=>{
  const view=render(panel())
  await open()
  save('version-bound')
  diff.mockResolvedValueOnce(patch(one,'content changed'))
  click('Add to chat')
  expect((await screen.findByRole('alert')).textContent).toContain('changed')
  expect(capture).not.toHaveBeenCalled()
  view.unmount()
  diff.mockResolvedValueOnce(patch(one,'content changed'))
  const changed=render(panel())
  await open()
  expect(screen.queryByRole('button',{name:'Add to chat'})).toBeNull()
  expect(screen.getByText(/earlier version/)).toBeTruthy()
  changed.unmount()
  render(panel())
  await open()
  expect(screen.getByText('version-bound')).toBeTruthy()
})

it('does not dispatch a delayed review after switching sessions or when a file is blocked',async()=>{
  render(panel())
  await open()
  save('keep private')
  let resolve!:(d:GitDiff)=>void
  diff.mockImplementationOnce(()=>new Promise(done=>{resolve=done}))
  click('Add to chat')
  await waitFor(()=>expect(resolve).toBeTypeOf('function'))
  act(()=>focus('session-b'))
  await act(async()=>resolve(patch(one)))
  expect(capture).not.toHaveBeenCalled()
  act(()=>focus('session-a'))
  await screen.findByText('keep private')
  diff.mockRejectedValueOnce(new Error('FORBIDDEN'))
  click('Add to chat')
  await screen.findByRole('alert')
  expect(capture).not.toHaveBeenCalled()
})

it('fails closed if the first of several files changes during validation and coalesces repeated clicks',async()=>{
  const copy=vi.spyOn(navigator.clipboard,'writeText').mockResolvedValue(undefined)
  render(panel())
  await open()
  save('first')
  await open(two)
  save('second')
  const before=diff.mock.calls.length
  changes=[{...one,version:'new version'},two]
  click('Copy all reviews')
  click('Copy all reviews')
  await screen.findByRole('alert')
  expect(diff.mock.calls.slice(before)).toHaveLength(2)
  expect(copy).not.toHaveBeenCalled()
  expect(capture).not.toHaveBeenCalled()
  changes=[one,two]
  click('Copy all reviews')
  await waitFor(()=>expect(copy).toHaveBeenCalledTimes(1))
  expect(copy.mock.calls[0][0]).toMatch(/first[\s\S]*second/)
})

it('rejects corrupt and out-of-range anchors instead of attaching comments to unrelated code',async()=>{
  const view=render(panel())
  await open()
  save('original text')
  view.unmount()
  const [[key,raw]]=records()
  const corrupt=JSON.parse(raw)
  corrupt.comments[0].from.hunk=7
  for (const value of [JSON.stringify(corrupt),'invalid JSON']) {
    localStorage.setItem(key,value)
    const reopened=render(panel())
    await open()
    expect(screen.queryByText('original text')).toBeNull()
    expect(screen.queryByRole('button',{name:'Add to chat'})).toBeNull()
    reopened.unmount()
  }
  expect(capture).not.toHaveBeenCalled()
})

it('warns about quota failure and permits editing and retry without losing the draft',async()=>{
  const view=render(panel())
  await open()
  vi.stubGlobal('localStorage',new Proxy(localStorage,{
    get:(store,property)=>property==='setItem' ? ()=>{throw new Error('quota')} : Reflect.get(store,property)
  }))
  save('window only')
  expect(screen.getByRole('alert').textContent).toContain('Local storage unavailable')
  view.unmount()
  vi.unstubAllGlobals()
  render(panel())
  await open()
  expect(screen.getByText('window only')).toBeTruthy()
  expect(screen.getByRole('alert').textContent).toContain('Local storage unavailable')
  click('Edit comment')
  edit('recovered')
  click('Save comment')
  expect(JSON.stringify(records())).toContain('recovered')
  expect(screen.queryByRole('alert')).toBeNull()
})

it('removing an outdated review does not remove current comments',async()=>{
  const view=render(panel())
  await open()
  save('earlier')
  view.unmount()
  diff.mockResolvedValueOnce(patch(one,'next content'))
  render(panel())
  await open()
  expect(screen.queryByText('earlier')).toBeNull()
  click('Show earlier comments')
  expect(screen.getByText('earlier')).toBeTruthy()
  save('current')
  vi.spyOn(window,'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
  click('Delete old comments')
  expect(records()).toHaveLength(2)
  click('Delete old comments')
  expect(records()).toHaveLength(1)
  expect(JSON.stringify(records())).toContain('current')
  expect(JSON.stringify(records())).not.toContain('earlier')
  expect(screen.queryByTestId('git-review-stale')).toBeNull()
})

it('requires a decision before delivering a saved comment with unsaved edits',async()=>{
  render(panel())
  await open()
  save('saved')
  click('Edit comment')
  edit('unsaved replacement')
  click('Add to chat')
  expect((await screen.findByRole('alert')).textContent).toContain('Save or cancel')
  expect(capture).not.toHaveBeenCalled()
  click('Save comment')
  click('Add to chat')
  await waitFor(()=>expect(capture).toHaveBeenCalledTimes(1))
  expect((capture.mock.calls[0][0] as CustomEvent).detail.text).toContain('unsaved replacement')
})

it('does not share the original range after an unsaved Shift-click with unchanged body',async()=>{
  render(panel())
  await open()
  save('same body')
  click('Edit comment')
  fireEvent.click(screen.getByRole('button',{name:'Add comment · Old 9'}),{shiftKey:true})
  expect((screen.getByLabelText('Comment on these lines') as HTMLTextAreaElement).value).toBe('same body')
  click('Add to chat')
  expect((await screen.findByRole('alert')).textContent).toContain('Save or cancel')
  expect(capture).not.toHaveBeenCalled()
  click('Save comment')
  click('Add to chat')
  await waitFor(()=>expect(capture).toHaveBeenCalledTimes(1))
  expect((capture.mock.calls[0][0] as CustomEvent).detail.text).toContain('Old 9 → New 10')
})

it('cancels an in-flight review when typing while the final status check is pending',async()=>{
  render(panel())
  await open()
  save('original message')
  click('Edit comment')
  let resolve!:(result:GitStatus)=>void
  status.mockImplementationOnce(()=>new Promise(done=>{resolve=done}))
  click('Add to chat')
  await waitFor(()=>expect(resolve).toBeTypeOf('function'))
  edit('revised message')
  await act(async()=>resolve({branch:'topic',changes,readOnly:true,limited:false,omitted:0}))
  expect(capture).not.toHaveBeenCalled()
  click('Save comment')
  click('Add to chat')
  await waitFor(()=>expect(capture).toHaveBeenCalledTimes(1))
  const text=(capture.mock.calls[0][0] as CustomEvent).detail.text
  expect(text).toContain('revised message')
  expect(text).not.toContain('original message')
})

it('never persists IME preedit on unmount and persists the confirmed text only',async()=>{
  const view=render(panel())
  await open()
  click('Add comment · New 10')
  edit('原文')
  const input=()=>screen.getByLabelText('Comment on these lines') as HTMLTextAreaElement
  fireEvent.compositionStart(input())
  edit('原文ni')
  expect(input().value).toBe('原文ni')
  view.unmount()
  render(panel())
  await open()
  expect(input().value).toBe('原文')
  fireEvent.compositionStart(input())
  edit('原文ni')
  edit('原文你')
  expect(JSON.stringify(records())).not.toContain('原文你')
  fireEvent.compositionEnd(input())
  expect(JSON.stringify(records())).toContain('原文你')
  click('Save comment')
  expect(screen.getByText('原文你')).toBeTruthy()
})

it('blocks saving and sharing during IME input, cancels pending bundles, and unlocks after remount',async()=>{
  render(panel())
  await open()
  save('first')
  await open(two)
  save('second')
  click('Edit comment')
  const input=screen.getByLabelText('Comment on these lines')
  let resolve!:(result:GitStatus)=>void
  status.mockImplementationOnce(()=>new Promise(done=>{resolve=done}))
  click('Add all reviews to chat')
  await waitFor(()=>expect(resolve).toBeTypeOf('function'))
  fireEvent.compositionStart(input)
  await act(async()=>resolve({branch:'topic',changes,readOnly:true,limited:false,omitted:0}))
  expect(capture).not.toHaveBeenCalled()
  edit('ni')
  fireEvent.keyDown(input,{key:'Enter',ctrlKey:true})
  expect(input.isConnected).toBe(true)
  for (const name of ['Save comment','Copy review','Add to chat','Copy all reviews','Add all reviews to chat']) {
    expect((screen.getByRole('button',{name}) as HTMLButtonElement).disabled).toBe(true)
  }
  await open()
  click('Add all reviews to chat')
  await waitFor(()=>expect(capture).toHaveBeenCalledTimes(1))
  expect((capture.mock.calls[0][0] as CustomEvent).detail.text).toContain('second')
})

