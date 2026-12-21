// @vitest-environment happy-dom
import React from 'react'
import { cleanup, render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SourceFilePanel } from '../../src/renderer/src/components/SourceFilePanel'
import type { SourceFileApi, SourceResult, SourceText } from '../../src/shared/sourceFiles'

const text = (content = 'one\r\ntwo\r\n', path = 'file.md'): SourceText =>
  ({ kind:'text', path, editable:true, baseline:'abc', bytes:content.length,content })
const ok = <T,>(value:T) => ({ok:true as const,value})
const page = (name:string) => ok({path:'', limited:false, entries:[{path:name, name, kind:'file' as const}]})
const dispose = vi.fn()
const api: SourceFileApi = {
  list: vi.fn(), read: vi.fn(), save: vi.fn(), copy: vi.fn(), watch:vi.fn()
}
beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('electronAPI',{ sourceFiles:api })
  Object.defineProperty(window, 'electronAPI', { value: {sourceFiles:api},configurable:true })
  vi.mocked(api.list).mockResolvedValue(page('file.md'))
  vi.mocked(api.read).mockResolvedValue(ok(text()))
  vi.mocked(api.watch).mockReturnValue(dispose)
})
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals() })
async function edit() {
  fireEvent.click(await screen.findByText('file.md'))
  const area = await screen.findByTestId('source-file-editor') as HTMLTextAreaElement
  fireEvent.change(area,{target:{value:'draft\ntext'}})
  return area
}
it('opens from a filtered list, preserves CRLF on shortcut save, and stops the watcher on hide',async () => {
  vi.mocked(api.save).mockResolvedValue(ok(text('draft\r\ntext')))
  const { rerender } = render(<SourceFilePanel workspace="A" active />)
  fireEvent.change(screen.getByRole('searchbox'),{target:{value:'md'}})
  const area = await edit()
  fireEvent.keyDown(area,{key:'s',ctrlKey:true})
  await waitFor(()=>expect(api.save).toHaveBeenCalledWith({workspace:'A',path:'file.md',content:'draft\r\ntext',baseline:'abc'}))
  rerender(<SourceFilePanel workspace="A" active={false}/>)
  expect(dispose).toHaveBeenCalledTimes(1)
})
it('keeps a dirty draft on conflict, supports comparison, and asks before closing or reloading',async () => {
  vi.mocked(api.save).mockResolvedValue({ok:false,error:'CONFLICT'})
  const confirm = vi.spyOn(window,'confirm').mockReturnValue(false)
  render(<SourceFilePanel workspace="A" active />)
  const area = await edit()
  vi.mocked(api.read).mockResolvedValue(ok(text('external')))
  fireEvent.keyDown(area,{key:'s',metaKey:true})
  await screen.findByText('external')
  expect(area.value).toBe('draft\ntext')
  fireEvent.click(screen.getByTestId('source-file-close'))
  fireEvent.click(screen.getByTestId('source-file-reload'))
  expect(confirm).toHaveBeenCalledTimes(2)
  expect(area.value).toBe('draft\ntext')
  confirm.mockReturnValue(true)
  fireEvent.click(screen.getByTestId('source-file-reload'))
  await waitFor(()=>expect(area.value).toBe('external'))
})
it('retains a draft while switching workspaces and ignores late directory data',async () => {
  const { rerender } = render(<SourceFilePanel workspace="A" active />)
  await edit()
  let complete!: (value: ReturnType<typeof page>) => void
  vi.mocked(api.list).mockImplementationOnce(()=>new Promise(resolve=>{complete=resolve}))
  rerender(<SourceFilePanel workspace="B" active />)
  expect(screen.queryByTestId('source-file-editor')).toBeNull()
  rerender(<SourceFilePanel workspace="A" active />)
  await act(async()=>{complete(page('wrong.md'))})
  expect(screen.queryByText('wrong.md')).toBeNull()
  expect((screen.getByTestId('source-file-editor') as HTMLTextAreaElement).value).toBe('draft\ntext')
})
it('does not enable saving when the service returns read-only text',async () => {
  const readonly: SourceResult<SourceText> = ok({...text(),editable:false})
  vi.mocked(api.read).mockResolvedValue(readonly)
  render(<SourceFilePanel workspace="A" active />)
  fireEvent.click(await screen.findByText('file.md'))
  const area = await screen.findByTestId('source-file-editor') as HTMLTextAreaElement
  expect(area.readOnly).toBe(true)
  fireEvent.keyDown(area,{key:'s',ctrlKey:true})
  expect(api.save).not.toHaveBeenCalled()
})
it('keeps local drafts separate for two workspace IDs sharing a disk directory', async () => {
  const { rerender } = render(<SourceFilePanel workspace="A" workspaceId="1" active />)
  await edit()
  rerender(<SourceFilePanel workspace="A" workspaceId="2" active />)
  expect(screen.queryByTestId('source-file-editor')).toBeNull()
  await act(async () => { rerender(<SourceFilePanel workspace="A" workspaceId="1" active />) })
  expect((screen.getByTestId('source-file-editor') as HTMLTextAreaElement).value).toBe('draft\ntext')
})
it('renders HTML as a sandboxed document without external resources, scripts or links',async () => {
  vi.mocked(api.list).mockResolvedValue(page('index.html'))
  vi.mocked(api.read).mockResolvedValue(ok(text('<p>ok</p><script>bad()</script><img src="https://outside/"><a href="file:///x">read</a>','index.html')))
  render(<SourceFilePanel workspace="A" active />)
  fireEvent.click(await screen.findByText('index.html'))
  fireEvent.click(await screen.findByTestId('source-file-preview'))
  const frame = screen.getByTestId('source-file-frame')
  expect(frame.getAttribute('sandbox')).toBe('')
  const html = frame.getAttribute('srcdoc')!
  expect(html).toContain('<p>ok</p>')
  expect(html).not.toMatch(/<script|https:|file:|<img|href=/i)
})
