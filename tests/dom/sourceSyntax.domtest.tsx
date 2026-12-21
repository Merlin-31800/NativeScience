// @vitest-environment happy-dom
import React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import * as engine from '@getpaseo/highlight'
import { SourceFileEditor } from '../../src/renderer/src/components/SourceFileEditor'
import { GitDiffView } from '../../src/renderer/src/components/GitDiffView'
import type { GitChange, GitDiff } from '../../src/shared/remoteGit'

vi.mock('../../src/renderer/src/i18n', () => ({ useI18n: () => ({ lang:'en' }) }))
vi.mock('@getpaseo/highlight', async original => ({ ...await original<typeof engine>() }))
afterEach(() => { cleanup(); localStorage.clear(); vi.restoreAllMocks() })

const draft = '/* 标题\n\t中文 */\nconst a = "<img src=x>"\n'
const props: React.ComponentProps<typeof SourceFileEditor> = {
  path:'notes/DEMO.ts', draft, change:vi.fn(), hidden:false, numbers:true, wrap:false, readOnly:false
}
const editor = () => screen.getByTestId('source-file-editor') as HTMLTextAreaElement
const overlay = () => screen.queryByTestId('source-file-highlight')

it('keeps the native selection and exact text, including tabs, line breaks and markup', async () => {
  const {container,rerender} = render(<SourceFileEditor {...props} jump={{line:3}}/>)
  const area = editor()
  await waitFor(() => expect(overlay()?.querySelector('[data-syntax=keyword]')?.textContent).toBe('const'))
  expect(overlay()?.getAttribute('aria-hidden')).toBe('true')
  expect(overlay()?.textContent).toBe(draft)
  expect(overlay()?.querySelectorAll('[data-syntax=comment]')).toHaveLength(2)
  expect(container.querySelector('img')).toBeNull()
  expect(area.value.slice(area.selectionStart,area.selectionEnd)).toBe(draft.split('\n')[2])
  expect(screen.getByTestId('source-file-gutter').textContent).toContain('3')
  area.scrollLeft=38
  area.scrollTop=21
  fireEvent.scroll(area)
  expect(overlay()?.scrollLeft).toBe(38)
  expect(overlay()?.scrollTop).toBe(21)
  rerender(<SourceFileEditor {...props} wrap numbers={false} readOnly/>)
  expect(editor()).toBe(area)
  expect(area.readOnly).toBe(true)
  expect(overlay()?.style.whiteSpace).toBe('pre-wrap')
  expect(overlay()?.textContent).toBe(area.value)
  expect(screen.queryByTestId('source-file-gutter')).toBeNull()
})

it('uses native IME feedback, preserves the input and never paints stale source over an edit', async () => {
  const onCompositionEnd = vi.fn()
  const value = (text:string) => <div onCompositionEnd={onCompositionEnd}><SourceFileEditor {...props} draft={text}/></div>
  const {rerender} = render(value(draft))
  const area=editor()
  await screen.findByTestId('source-file-highlight')
  fireEvent.compositionStart(area)
  expect(overlay()).toBeNull()
  fireEvent.change(area,{target:{value:'let 名字 = 1'}})
  expect(props.change).toHaveBeenCalledWith('let 名字 = 1')
  rerender(value('let 名字 = 1'))
  fireEvent.compositionEnd(area)
  expect(onCompositionEnd).toHaveBeenCalledOnce()
  rerender(value('return 2'))
  expect(overlay()?.textContent ?? area.value).toBe('return 2')
  await waitFor(() => expect(overlay()?.textContent).toBe('return 2'))
  expect(editor()).toBe(area)
})

it('falls back to plain editable text for unknown, too long, line-dense and token-dense inputs', async () => {
  const parse = vi.spyOn(engine,'highlightCodeWithBudget')
  const {rerender} = render(<SourceFileEditor {...props}/>)
  await screen.findByTestId('source-file-highlight')
  for (const [path,text] of [
    ['file.unknown',draft], ['file.ts','const x = ' + 'x'.repeat(4100)],
    ['file.ts','\n'.repeat(5001)],
    ['file.ts','a'.repeat(1024 * 1024)]
  ]) {
    rerender(<SourceFileEditor {...props} path={path} draft={text}/>)
    await act(() => vi.dynamicImportSettled())
    expect(overlay()).toBeNull()
    expect(editor().value).toBe(text)
    expect(editor().readOnly).toBe(false)
  }
  expect(parse).toHaveBeenCalledOnce()
  const dense = 'a+'.repeat(1500).concat('\n').repeat(5)
  rerender(<SourceFileEditor {...props} draft={dense}/>)
  await waitFor(() => expect(parse).toHaveBeenCalledTimes(2))
  await act(async () => { await parse.mock.results[1].value })
  expect(overlay()).toBeNull()
  expect(editor().value).toBe(dense)
})

it('aborts obsolete parsing, tolerates parser errors and recovers with a new language', async () => {
  let finish!: (value: engine.HighlightToken[][]) => void
  const parse = vi.spyOn(engine,'highlightCodeWithBudget')
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    .mockRejectedValueOnce(new Error('parser unavailable'))
  const {rerender} = render(<SourceFileEditor {...props}/>)
  await waitFor(() => expect(parse).toHaveBeenCalledOnce())
  rerender(<SourceFileEditor {...props} draft="let b"/>)
  expect(parse.mock.calls[0][2].signal?.aborted).toBe(true)
  await waitFor(() => expect(parse).toHaveBeenCalledTimes(2))
  expect(overlay()).toBeNull()
  expect(editor().value).toBe('let b')
  rerender(<SourceFileEditor {...props} draft="# 标题" path="readme.md"/>)
  await screen.findByTestId('source-file-highlight')
  await act(async () => finish(engine.highlightCode(draft,props.path)))
  expect(overlay()?.textContent).toBe('# 标题')
  expect(overlay()?.querySelector('[data-syntax=heading]')?.textContent).toBe('#')
})

const change:GitChange = {path:'demo.ts',area:'working',status:'M',version:'v2'}
const patch = '@@ -1,3 +1,3 @@\n-/* start\n+const first = 1\n const value = "<b>"\n-*/\n+return value\n@@ -15 +15 @@\n-let old\n+let latest\n\\ No newline at end of file\n'
const diff:GitDiff = {path:change.path,area:'working',kind:'patch',patch,additions:3,deletions:3}

it('parses each side of each hunk independently and preserves review numbering and markers', async () => {
  localStorage.setItem('ns.diff.layout','split')
  vi.spyOn(HTMLElement.prototype,'clientWidth','get').mockReturnValue(850)
  const {container} = render(<GitDiffView diff={diff} change={change} scopeKey="syntax-review"/>)
  const context = () => [...container.querySelectorAll('.ns-diff-cell[data-kind=context] code')]
  await waitFor(() => expect(context()[0]?.querySelector('[data-syntax=comment]')?.textContent).toBe('const value = "<b>"'))
  expect(context()[1].querySelector('[data-syntax=keyword]')?.textContent).toBe('const')
  expect(context()[1].textContent).toBe(context()[0].textContent)
  expect(context()[1].querySelector('b')).toBeNull()
  expect(screen.getByRole('button',{name:'Add comment · New 15'})).toBeTruthy()
  expect(container.querySelector('code small')).toBeTruthy()
  fireEvent.click(screen.getByRole('button',{name:'Unified view'}))
  expect(context()).toHaveLength(1)
  expect(context()[0].querySelector('[data-syntax=keyword]')?.textContent).toBe('const')
})

it('uses the old extension only for removed lines of a rename', async () => {
  const renamed = {...change, oldPath:'demo.py', status:'R'}
  const patch = '@@ -1 +1 @@\n-# original\n+const n = 1\n'
  const {container} = render(<GitDiffView diff={{...diff,patch}} change={renamed} scopeKey="syntax-rename"/>)
  const role = (side:string, name:string) => container.querySelector(
    '.ns-diff-cell[data-kind='+side+'] code [data-syntax='+name+']'
  )?.textContent
  await waitFor(() => expect(role('delete','comment')).toBe('# original'))
  expect(role('add','keyword')).toBe('const')
})
