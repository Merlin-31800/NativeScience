// @vitest-environment happy-dom
import React from 'react'
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react'
import { it, expect, vi, afterEach } from 'vitest'
import { readDiffHunks, alignDiff } from '../../src/shared/gitDiffRows'
import { GitDiffView } from '../../src/renderer/src/components/GitDiffView'
import type { GitChange, GitDiff } from '../../src/shared/remoteGit'

vi.mock('../../src/renderer/src/i18n', () => ({ useI18n: () => ({ lang:'en' }) }))
const patch = [
  'diff --git a/one.ts b/two.ts','--- a/one.ts','+++ b/two.ts',
  '@@ -2,3 +8,4 @@ method',' before','---old','+++new','+extra',' after',
  '@@ -15 +31 @@','-deleted','\\ No newline at end of file','+added','\\ No newline at end of file',''
].join('\n')
const change: GitChange = {path:'two.ts',oldPath:'one.ts',area:'working',status:'R',version:'v1'}
const diff: GitDiff = {path:change.path, area:change.area, kind:'patch', patch, additions:3, deletions:2}
const view = (scopeKey:string, item=change) => <GitDiffView diff={diff} change={item} scopeKey={scopeKey}/>
const click = (name:string) => fireEvent.click(screen.getByRole('button',{name}))
const line = (name:string,shiftKey=false) => fireEvent.click(screen.getByRole('button',{name:'Add comment · '+name}),{shiftKey})
const edit = (value:string) => fireEvent.change(screen.getByRole('textbox'),{target:{value}})
afterEach(()=>{cleanup(); localStorage.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals()})

it('tracks real hunk offsets, signs inside code, uneven replacements and final newline markers',()=>{
  const hunks = readDiffHunks(patch)
  expect(hunks).toHaveLength(2)
  expect(hunks[0].lines.map(l=>[l.old,l.next,l.text])).toEqual([
    [2,8,'before'],[3,undefined,'--old'],[undefined,9,'++new'],[undefined,10,'extra'],[4,11,'after']
  ])
  expect(alignDiff(hunks[0].lines).map(([a,b])=>[a?.old,b?.next])).toEqual([[2,8],[3,9],[undefined,10],[4,11]])
  expect(alignDiff(hunks[1].lines)).toHaveLength(1)
  expect(hunks[1].lines.map(l=>l.noNewline)).toEqual([true,true])
  expect(readDiffHunks('--- /dev/null\n+++ b/z\n@@ -0,0 +1 @@\n+new\n')[0].lines[0].next).toBe(1)
  expect(alignDiff(readDiffHunks('@@ -9 +0,0 @@\n-only\n')[0].lines)[0][1]).toBeUndefined()
})

it('keeps in-progress text when an edited addition moves up a row in split mode',()=>{
  let resize!: (width:number)=>void
  vi.stubGlobal('ResizeObserver',class {
    constructor(callback:ResizeObserverCallback) {
      resize=width=>callback([{contentRect:{width}} as ResizeObserverEntry],this as unknown as ResizeObserver)
    }
    observe(){} disconnect(){}
  })
  render(view('mode'))
  act(()=>resize(840))
  line('New 10')
  edit('keep while I switch layouts')
  click('Split view')
  expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('keep while I switch layouts')
  act(()=>resize(325))
  expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('keep while I switch layouts')
  fireEvent.keyDown(screen.getByRole('textbox'),{key:'Enter',ctrlKey:true})
  expect(screen.getByText('keep while I switch layouts')).toBeTruthy()
})

it('shows both file names, preserves layout on narrow fallback and toggles wrapping',()=>{
  let resize!: (width:number)=>void
  vi.stubGlobal('ResizeObserver',class {
    constructor(callback:ResizeObserverCallback) {
      resize=width=>callback([{contentRect:{width}} as ResizeObserverEntry],this as unknown as ResizeObserver)
    }
    observe(){} disconnect(){}
  })
  const {container}=render(view('layout'))
  const panel=screen.getByTestId('git-diff-view')
  expect(panel.textContent).toContain('one.ts')
  expect(panel.textContent).toContain('two.ts')
  expect(panel.textContent).toContain('+3')
  expect(panel.textContent).toContain('−2')
  act(()=>resize(800))
  click('Split view')
  expect(panel.dataset.layout).toBe('split')
  expect(container.querySelectorAll('[data-diff-hunk]')).toHaveLength(2)
  const was=panel.dataset.wrap
  click('Wrap lines')
  expect(panel.dataset.wrap).not.toEqual(was)
  act(()=>resize(310))
  expect(panel.dataset.layout).toBe('unified')
  expect((screen.getByRole('button',{name:'Split view'}) as HTMLButtonElement).disabled).toBe(true)
  act(()=>resize(850))
  expect(panel.dataset.layout).toBe('split')
})

it('orders reverse selections and comments, edits, copies and stages feedback without sending',async()=>{
  const copy=vi.fn().mockResolvedValue(undefined)
  vi.spyOn(navigator.clipboard,'writeText').mockImplementation(copy)
  const capture=vi.fn()
  window.addEventListener('nexus-review-draft',capture)
  try {
    render(view('feedback'))
    line('Old 15');edit('later');click('Save comment')
    line('New 10');line('New 9',true);edit('first');click('Save comment')
    expect(capture).not.toHaveBeenCalled()
    fireEvent.click(screen.getAllByRole('button',{name:'Edit comment'})[0])
    edit('edited');click('Save comment')
    click('Copy review')
    await waitFor(()=>expect(copy).toHaveBeenCalledTimes(1))
    const text=copy.mock.calls[0][0]
    expect(text).toContain('two.ts')
    expect(text).toContain('New 9–10')
    expect(text).toContain('Old 15')
    expect(text).toContain('@@ -2,3 +8,4 @@ method')
    expect(text).toContain('+++new')
    expect(text).toContain('edited')
    expect(text.indexOf('edited')).toBeLessThan(text.indexOf('later'))
    expect(text).not.toContain('first')
    click('Add to chat')
    expect(capture.mock.calls[0][0].detail).toEqual({text})
    expect(screen.getByText('Open a chat and try again, or copy the review.')).toBeTruthy()
    window.addEventListener('nexus-review-draft',e=>e.preventDefault(),{once:true})
    click('Add to chat')
    expect(screen.getByText('Added to the draft')).toBeTruthy()
    fireEvent.click(screen.getAllByRole('button',{name:'Delete comment'})[0])
    expect(screen.queryByText('edited')).toBeNull()
    click('Delete comment')
    expect(screen.queryByRole('button',{name:'Copy review'})).toBeNull()
  } finally {window.removeEventListener('nexus-review-draft',capture)}
})

it('only reveals actual new-file coordinates, never deleted lines',()=>{
  const open=vi.fn()
  render(<GitDiffView diff={diff} change={change} scopeKey="source" onOpenLine={open}/>)
  click('Open source line 8')
  click('Open source line 10')
  expect(open.mock.calls).toEqual([[8],[10]])
  expect(screen.queryByRole('button',{name:'Open source line 3'})).toBeNull()
  expect(screen.queryByRole('button',{name:'Open source line 15'})).toBeNull()
})

it('keeps saved and unfinished comments scoped to file version, area and workspace',()=>{
  const {rerender,unmount}=render(view('workspaceA'))
  line('Old 3');edit('old draft');click('Save comment')
  line('New 10');edit('not done')
  for (const other of [view('workspaceB'),view('workspaceA',{...change,version:'v2'}),view('workspaceA',{...change,area:'staged'})]) {
    rerender(other)
    expect(screen.queryByText('old draft')).toBeNull()
    expect(screen.queryByRole('textbox')).toBeNull()
  }
  unmount()
  render(view('workspaceA'))
  expect(screen.getByText('old draft')).toBeTruthy()
  expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('not done')
  click('Cancel')
  expect(screen.queryByRole('textbox')).toBeNull()
})

it('does not comment on binary or rename-only patches and never renders raw HTML as markup',()=>{
  const {rerender,container}=render(<GitDiffView diff={{...diff,kind:'unavailable',reason:'Binary file'}} change={change} scopeKey="blocked"/>)
  expect(screen.getByText('Binary file')).toBeTruthy()
  expect(screen.queryByRole('button',{name:/Add comment/})).toBeNull()
  rerender(<GitDiffView diff={{...diff,patch:'rename from one.ts\nrename to two.ts\n'}} change={change} scopeKey="rename"/>)
  expect(screen.getByText('No text changes')).toBeTruthy()
  rerender(<GitDiffView diff={{...diff,patch:'@@ -0,0 +1 @@\n+<img src="x">\n'}} change={change} scopeKey="markup"/>)
  expect(container.querySelector('img')).toBeNull()
  expect(container.textContent).toContain('<img src="x">')
})
