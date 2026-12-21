// @vitest-environment happy-dom
import React from 'react'
import { cleanup, fireEvent, render, screen, act } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { RightAuxiliaryBar } from '../../src/renderer/src/components/RightAuxiliaryBar'

vi.mock('@genoffice/ui', () => ({ installScreenTips:vi.fn() }))

afterEach(()=>{
  cleanup()
  localStorage.clear()
  vi.restoreAllMocks()
})

it('switches between the real file editor and diff without discarding a local draft or showing placeholder changes',async()=>{
  const file = { path:'note.md',name:'note.md',kind:'file' }
  const sourceFiles = {
    list:vi.fn().mockResolvedValue({ok:true,value:{path:'',entries:[file],limited:false}}),
    read:vi.fn().mockResolvedValue({ok:true,value:{kind:'text',path:file.path,editable:true,content:'before\n',bytes:7,baseline:'1'}}),
    watch:vi.fn().mockReturnValue(vi.fn())
  }
  const change = {path:file.path,area:'working',status:'M',version:'1'}
  const workspaceGit = {
    status:vi.fn().mockResolvedValue({branch:'notes',changes:[change],readOnly:true,limited:false,omitted:0}),
    diff:vi.fn().mockResolvedValue({kind:'patch',area:change.area,path:change.path,additions:1,deletions:1,
      patch:'@@ -1 +1 @@\n-before\n+new-disk-version\n'})
  }
  Object.defineProperty(window,'electronAPI',{configurable:true,value:{sourceFiles,workspaceGit}})
  const props = {workspace:'A', onClose:vi.fn()}
  const view = render(<RightAuxiliaryBar {...props} isOpen/>)
  expect(view.container.textContent).not.toMatch(/QA Auditor|Implementation Plan|evidence-driven-engineering|Worked for 10m/)
  await act(async()=>{window.dispatchEvent(new Event('nexus-source-focus'))})
  fireEvent.click(await screen.findByText(file.name))
  const editor = await screen.findByTestId('source-file-editor') as HTMLTextAreaElement
  fireEvent.change(editor,{target:{value:'my draft'}})
  expect(workspaceGit.status).not.toHaveBeenCalled()
  fireEvent.click(screen.getByTestId('git-changes-tab'))
  fireEvent.click(await screen.findByTestId('git-change-row'))
  await screen.findByText('new-disk-version')
  expect(screen.queryByText('402')).toBeNull()
  fireEvent.click(screen.getByTestId('git-open-source'))
  expect(editor.value).toBe('my draft')
  expect(sourceFiles.read).toHaveBeenCalledTimes(1)
  view.rerender(<RightAuxiliaryBar {...props} isOpen={false}/>)
  view.rerender(<RightAuxiliaryBar {...props} isOpen/>)
  expect((screen.getByTestId('source-file-editor') as HTMLTextAreaElement).value).toBe('my draft')
  await act(async()=>{window.dispatchEvent(new CustomEvent('nexus-source-focus',{detail:{tab:'changes',workspace:'B'}}))})
  expect(screen.getByTestId('git-changes-tab').getAttribute('aria-pressed')).toBe('false')
  await act(async()=>{window.dispatchEvent(new CustomEvent('nexus-source-focus',{detail:{tab:'changes',workspace:'A'}}))})
  expect(screen.getByTestId('git-changes-tab').getAttribute('aria-pressed')).toBe('true')
})
