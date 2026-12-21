// @vitest-environment happy-dom
import React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { SourceFileApi } from '../../src/shared/sourceFiles'
import type { RemoteFileEntry } from '../../src/shared/remoteFiles'
import { SourceFilePanel } from '../../src/renderer/src/components/SourceFilePanel'

const api: SourceFileApi = { list: vi.fn(), watch: vi.fn(), read: vi.fn(), save: vi.fn(), copy: vi.fn() }
const ok = <T,>(value:T) => ({ok:true as const,value})
function entry(path:string,kind:RemoteFileEntry['kind']='file',locked=false):RemoteFileEntry {
  return { path,name:path.split('/').at(-1)!,kind,protected:locked }
}
const page = (path:string,entries:RemoteFileEntry[],nextCursor?:string) => ok({ path, entries, limited:false,nextCursor })
const query = (value:string) => fireEvent.change(screen.getByRole('searchbox'),{target:{value}})
const text = 'one\ntwo\nthree'
beforeEach(()=>{
  vi.resetAllMocks()
  Object.defineProperty(window,'electronAPI',{configurable:true,value:{sourceFiles:api}})
  vi.mocked(api.watch).mockReturnValue(()=>{})
  vi.mocked(api.list).mockImplementation(async ({path='',cursor})=>{
    if (!path) return page('',[entry('notes','directory'),entry('other','directory'),entry('sample.md'),entry('plot.png')])
    if (path==='notes') return page(path,[entry('notes/sub','directory'),entry('notes/draft.md')])
    if(path==='notes/sub') return page(path,[entry('notes/sub/deep.md')])
    return page(path,[entry('other/one.md')],cursor)
  })
  vi.mocked(api.read).mockImplementation(async ({path})=>ok({kind:'text',path,content:text,editable:true,baseline:'revision',bytes:text.length}))
})
afterEach(()=>{cleanup();vi.restoreAllMocks()})

it('loads folders lazily, retaining expanded siblings and pruning a collapsed branch',async()=>{
  render(<SourceFilePanel active workspace="A"/>)
  fireEvent.click(await screen.findByText('notes'))
  fireEvent.click(await screen.findByText('sub'))
  expect(await screen.findByText('deep.md')).toBeTruthy()
  expect(screen.getByText('deep.md').closest('button')?.getAttribute('data-depth')).toBe('2')
  expect(vi.mocked(api.list).mock.calls.map(([input])=>input.path)).not.toContain('other')
  fireEvent.click(screen.getByText('other'))
  expect(await screen.findByText('one.md')).toBeTruthy()
  expect(screen.getByText('deep.md')).toBeTruthy()
  fireEvent.click(screen.getByText('notes'))
  expect(screen.queryByText('deep.md')).toBeNull()
  expect(screen.getByText('one.md')).toBeTruthy()
})

it('finds unopened files by name across pages, skips blocked trees and opens the exact path',async()=>{
  vi.mocked(api.list).mockImplementation(async ({path='',cursor})=>{
    if (!path) return page('',[entry('blocked','directory',true),entry('link','symlink'),entry('node_modules','directory'),entry('folder','directory'),entry('target.md','file',true)])
    if (path==='folder' && !cursor) return page(path,[],'next')
    return page(path,[entry('folder/Target.md')])
  })
  render(<SourceFilePanel active workspace="A"/>)
  query('TARGET')
  const hit = await screen.findByText('Target.md')
  expect(hit.textContent).toBe('Target.md')
  expect(hit.closest('button')?.title).toBe('folder/Target.md')
  fireEvent.click(hit)
  await screen.findByTestId('source-file-editor')
  expect(api.read).toHaveBeenCalledWith({workspace:'A',path:'folder/Target.md'})
  expect(vi.mocked(api.list).mock.calls.every(([input])=>!input.path || input.path==='folder')).toBe(true)
  expect(api.read).toHaveBeenCalledTimes(1)
})

it('does not continue a cancelled traversal or show stale results after the query changes',async()=>{
  let finish!: (value:ReturnType<typeof page>)=>void
  render(<SourceFilePanel active workspace="A"/>)
  await screen.findByText('sample.md')
  vi.mocked(api.list).mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}))
  query('old')
  await waitFor(()=>expect(finish).toBeTypeOf('function'))
  query('deep')
  expect(await screen.findByText('deep.md')).toBeTruthy()
  await act(async()=>finish(page('',[entry('old.md'),entry('unexpected','directory')])))
  expect(screen.queryByText('old.md')).toBeNull()
  expect(vi.mocked(api.list).mock.calls.map(([input])=>input.path)).not.toContain('unexpected')
  fireEvent.keyDown(screen.getByRole('searchbox'),{key:'Escape'})
  await screen.findByText('sample.md')
  expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('')
})

it('bounds total directory requests and concurrency and indicates incomplete search results',async()=>{
  let inflight=0, high=0
  vi.mocked(api.list).mockImplementation(async ({path=''})=>{
    high=Math.max(high,++inflight)
    await Promise.resolve()
    inflight--
    return page(path,path?[]:Array.from({length:180},(_,i)=>entry('dir'+i,'directory')))
  })
  render(<SourceFilePanel active workspace="A"/>)
  query('missing')
  await screen.findByTestId('source-search-limited')
  expect(vi.mocked(api.list).mock.calls.length).toBeLessThanOrEqual(130)
  expect(high).toBeLessThanOrEqual(3)
})
it('switches from fit to pixel zoom and back for a workspace image',async()=>{
  vi.mocked(api.read).mockResolvedValue(ok({kind:'image',path:'plot.png',bytes:12,data:'AA==',mime:'image/png',width:320,height:210,updatedAt:0}))
  render(<SourceFilePanel active workspace="A"/>)
  fireEvent.click(await screen.findByText('plot.png'))
  fireEvent.click(await screen.findByTestId('source-image-zoom-in'))
  expect(screen.getByRole('img').style.width).toBe('400px')
  fireEvent.click(screen.getByTestId('source-image-fit'))
  expect(screen.getByRole('img').style.width).toBe('')
})
it('jumps from preview to the selected line, toggles wrap and adds a path to the chat draft without sending',async()=>{
  const {rerender}=render(<SourceFilePanel active workspace="A"/>)
  fireEvent.click(await screen.findByText('sample.md'))
  fireEvent.click(await screen.findByTestId('source-file-preview'))
  rerender(<SourceFilePanel active workspace="A" selection={{workspace:'A',path:'sample.md',directory:false,line:2}}/>)
  const area=screen.getByTestId('source-file-editor') as HTMLTextAreaElement
  await waitFor(()=>expect(area.value.slice(area.selectionStart,area.selectionEnd)).toBe('two'))
  expect(area.hidden).toBe(false)
  expect(screen.getByTestId('source-file-gutter').textContent).toContain('2')
  fireEvent.click(screen.getByTestId('source-file-wrap'))
  expect(area.getAttribute('wrap')).toBe('soft')
  expect(area.style.whiteSpace).toBe('pre-wrap')
  fireEvent.click(screen.getByTestId('source-file-chat'))
  expect(await screen.findByRole('alert')).toBeTruthy()
  const draft=vi.fn((e:Event)=>e.preventDefault())
  window.addEventListener('nexus-review-draft',draft,{once:true})
  fireEvent.click(screen.getByTestId('source-file-chat'))
  expect((draft.mock.calls[0][0] as CustomEvent).detail).toEqual({text:'sample.md'})
  expect(api.save).not.toHaveBeenCalled()
})
