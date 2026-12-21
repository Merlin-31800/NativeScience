// @vitest-environment happy-dom
import React from 'react'
import { cleanup, render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { GitChangesPanel } from '../../src/renderer/src/components/GitChangesPanel'
import type { GitChange, GitDiff, GitStatus } from '../../src/shared/remoteGit'

vi.mock('../../src/renderer/src/components/GitDiffView', () => ({
  GitDiffView: ({ diff, scopeKey }: {diff: GitDiff; scopeKey: string}) => <pre data-testid="diff" title={scopeKey}>{diff.patch}</pre>
}))

const rename: GitChange = { path: 'src/new.ts', oldPath: 'old.ts', status: 'R', area: 'staged', version: 'v1' }
const edited: GitChange = { path: 'src/new.ts', status: 'M', area: 'working', version: 'v2' }
const added: GitChange = { path: 'note.txt', status: '?', area: 'untracked', version: 'v3' }
const page = (...changes:GitChange[]):GitStatus => ({branch:'draft', changes, readOnly:true, limited:false, omitted:0})
const result = (change:GitChange):GitDiff => ({kind:'patch',patch:'patch-' + change.version,area:change.area,path:change.path, additions:1,deletions:1})
const status = vi.fn()
const diff = vi.fn()
const dispose = vi.fn()
const watch = vi.fn()
const panel = (id='A',active=true) => <GitChangesPanel workspace="same" workspaceId={id} active={active}/>

beforeEach(() => {
  vi.resetAllMocks()
  Object.defineProperty(window,'electronAPI',{configurable:true,value:{workspaceGit:{status,diff},sourceFiles:{watch}}})
  status.mockResolvedValue(page(rename,edited,added))
  diff.mockImplementation(async(_,change)=>result(change))
  watch.mockReturnValue(dispose)
})
afterEach(() => { cleanup(); sessionStorage.clear(); vi.restoreAllMocks() })

it('starts with all changes, keeps comparison choices local to this workspace and falls back for unborn repositories',async()=>{
  const view=render(panel())
  const mode = () => (screen.getByTestId('git-change-mode') as HTMLSelectElement)
  expect(mode().value).toBe('all')
  fireEvent.change(mode(),{target:{value:'base'}})
  status.mockRejectedValueOnce(new Error('GIT_BASE'))
  view.rerender(panel('B'))
  await waitFor(()=>expect(mode().value).toBe('uncommitted'))
  view.rerender(panel())
  await screen.findByText('note.txt')
  expect(mode().value).toBe('base')
})

it('groups staged and working edits independently, filters by old path, opens the new path and returns',async()=>{
  render(panel())
  fireEvent.change(screen.getByTestId('git-change-mode'),{target:{value:'uncommitted'}})
  const rows=await screen.findAllByTestId('git-change-row')
  expect(rows).toHaveLength(3)
  expect(status).toHaveBeenCalledWith('same','A','uncommitted',undefined)
  expect(screen.getAllByText('new.ts')).toHaveLength(2)
  fireEvent.change(screen.getByRole('searchbox'),{target:{value:'OLD.TS'}})
  expect(screen.getAllByTestId('git-change-row')).toHaveLength(1)
  fireEvent.click(screen.getByTestId('git-change-row'))
  expect((await screen.findByTestId('diff')).textContent).toBe('patch-v1')
  expect(diff).toHaveBeenCalledWith('same',rename,'A','uncommitted',undefined)
  const open=vi.fn()
  window.addEventListener('nexus-source-focus',open,{once:true})
  fireEvent.click(screen.getByTestId('git-open-source'))
  expect(open.mock.calls[0][0].detail).toMatchObject({workspace:'same',workspaceId:'A',path:'src/new.ts'})
  fireEvent.click(screen.getByTestId('git-changes-back'))
  expect(screen.queryByTestId('diff')).toBeNull()
  expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('OLD.TS')
})
it('only applies the base on submit, passes the selected mode and current version to the diff',async()=>{
  status.mockResolvedValue({...page(edited),baseBranch:'origin/default'})
  render(panel())
  fireEvent.change(screen.getByTestId('git-change-mode'),{target:{value:'base'}})
  await screen.findByTestId('git-change-row')
  expect(status).toHaveBeenLastCalledWith('same','A','base',undefined)
  const input = screen.getByTestId('git-base-input')
  fireEvent.change(input,{target:{value:' origin/next '}})
  expect(status).toHaveBeenCalledTimes(2)
  fireEvent.submit(input.closest('form')!)
  fireEvent.click(await screen.findByTestId('git-change-row'))
  expect((await screen.findByTestId('diff')).title).toContain('origin/next')
  expect(diff).toHaveBeenCalledWith('same',edited,'A','base','origin/next')
  fireEvent.change(screen.getByTestId('git-change-mode'),{target:{value:'all'}})
  await screen.findByTestId('git-change-row')
  expect(status).toHaveBeenLastCalledWith('same','A','all','origin/next')
  expect(screen.queryByTestId('diff')).toBeNull()
})
it('isolates a shared path by workspace ID and drops a late directory response',async()=>{
  let resolve!:(p:GitStatus)=>void
  status.mockImplementationOnce(()=>new Promise(r=>{resolve=r})).mockResolvedValueOnce(page(added))
  const view=render(panel())
  view.rerender(panel('B'))
  await screen.findByText('note.txt')
  await act(async()=>resolve(page(rename)))
  expect(screen.queryByText('new.ts')).toBeNull()
  expect(status).toHaveBeenLastCalledWith('same','B','all',undefined)
  view.rerender(panel('B',false))
  expect(dispose).toHaveBeenCalledTimes(2)
  fireEvent.focus(window)
  expect(status).toHaveBeenCalledTimes(2)
})
it('never renders a stale diff after a different file is chosen or the workspace changes',async()=>{
  let resolve!:(p:GitDiff)=>void
  diff.mockImplementationOnce(()=>new Promise(r=>{resolve=r}))
  const view=render(panel())
  const rows=await screen.findAllByTestId('git-change-row')
  fireEvent.click(rows[0])
  fireEvent.click(screen.getByText('note.txt'))
  await screen.findByText('patch-v3')
  await act(async()=>resolve(result(rename)))
  expect(screen.getByTestId('diff').textContent).toBe('patch-v3')
  view.rerender(panel('B'))
  expect(screen.queryByTestId('diff')).toBeNull()
  await screen.findByText('note.txt')
})
it('refreshes on watcher events and reads updated versions, clears preview for a clean checkout',async()=>{
  status.mockResolvedValueOnce(page(edited)).mockResolvedValueOnce(page({...edited,version:'v4'})).mockResolvedValueOnce(page())
  render(panel())
  fireEvent.click(await screen.findByText('new.ts'))
  await screen.findByText('patch-v2')
  await act(async()=>watch.mock.calls.at(-1)![1]())
  await screen.findByText('patch-v4')
  fireEvent.click(screen.getByTestId('git-changes-refresh'))
  await waitFor(()=>expect(screen.queryByTestId('diff')).toBeNull())
  expect(screen.queryByText('new.ts')).toBeNull()
  expect(screen.getByText('与基准分支相比没有变更。')).toBeDefined()
})
it('distinguishes repository errors, stale versions and protected paths, does not open a deleted file',async()=>{
  status.mockRejectedValueOnce(new Error('NOT_REPOSITORY')).mockResolvedValueOnce(page({...edited, status:'D'}))
  diff.mockRejectedValueOnce(new Error('CONFLICT'))
  render(panel())
  expect((await screen.findByRole('alert')).textContent).toContain('Git')
  fireEvent.click(screen.getByTestId('git-changes-refresh'))
  fireEvent.click(await screen.findByText('new.ts'))
  expect((await screen.findByRole('alert')).textContent).toContain('刷新')
  expect(screen.queryByTestId('git-open-source')).toBeNull()
  status.mockResolvedValueOnce(page({...edited,blocked:'restricted'}))
  fireEvent.click(screen.getByTestId('git-changes-refresh'))
  await waitFor(()=>expect((screen.getByTestId('git-change-row') as HTMLButtonElement).disabled).toBe(true))
  expect(screen.queryByTestId('git-open-source')).toBeNull()
  expect(diff).toHaveBeenCalledTimes(1)
})
