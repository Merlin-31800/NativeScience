import { beforeAll, expect, it } from 'vitest'
import { join } from 'node:path'
import { readFileSync, writeFileSync } from 'node:fs'
import { undoDepth } from '@tiptap/pm/history'
import JSZip from 'jszip'
import { live } from '../../../dw001-tools/live-story'
import { isDocDirty } from '../../../../src/renderer/src/components/word/doc-dirty'
import * as writing from '../../../../src/renderer/src/components/word/ai/writing'
import { selectRevisionTargets } from '../../../../src/renderer/src/components/word/ai/story-review'
import { applyRevisionSelection } from '../../../../src/renderer/src/components/word/ai/revision-ops'
import fixture from './fixture.cjs'
const root = process.env.DW_TOOLS_DIR
const describe = (x) =>
  writing.writingRevisions(x.editor).entries.map((e) => [e.area, e.author, e.text])
const all = [
  ['body', 'A', 'bodyA'],
  ['footnote', 'A', 'footA'],
  ['footnote', 'B', 'footB'],
  ['endnote', 'B', 'endB'],
]
const left = all.slice(2)
beforeAll(async () => {
  writeFileSync(join(root, 'story.docx'), await fixture())
  writeFileSync(join(root, 'dup.docx'), await fixture(true))
})

it.each(['accept', 'reject'])(
  '%s via registry changes only A in body + footnote, undo/redo, save and reopen',
  async (mode) => {
    const x = await live()
    const { editor, call, credentials, file, path, ctx } = x
    const depth = () => undoDepth(editor.state)
    const before = depth()
    const original = readFileSync(path)
    expect(isDocDirty(ctx)).toBe(false)
    expect(describe(x)).toEqual(all)
    const listed = await call('read_revisions', {})
    expect(listed.error).toBeUndefined()
    expect(JSON.parse(listed.output).entries.map((e) => e.area)).toEqual(all.map((e) => e[0]))
    expect(listed.output).not.toMatch(/bodyA|footB|endB/)
    const start = performance.now()
    const result = await call(mode + '_changes', { author: 'A' })
    const applied = performance.now()
    expect(result.error).toBeUndefined()
    expect(describe(x)).toEqual(left)
    expect(depth()).toBe(before + 1)
    const history = (action) => writing.history(editor, { ...credentials(), action })
    expect((await history('undo')).status).toBe('applied')
    expect(describe(x)).toEqual(all)
    expect(depth()).toBe(before)
    expect(ctx.notesDirty).toBe(false)
    expect((await history('redo')).status).toBe('applied')
    expect(depth()).toBe(before + 1)
    expect(describe(x)).toEqual(left)
    expect(ctx.notesDirty).toBe(true)
    expect(isDocDirty(ctx)).toBe(true)
    expect(readFileSync(path).equals(original)).toBe(true)
    const saving = performance.now()
    const saved = await file.saveWriting(ctx, { mode: 'save', requestId: crypto.randomUUID() })
    const done = performance.now()
    expect(saved.status, saved.code).toBe('saved')
    const bytes = readFileSync(path)
    const after = await JSZip.loadAsync(bytes, { checkCRC32: true })
    const prior = await JSZip.loadAsync(original)
    for (const part of Object.keys(prior.files)) {
      if (prior.files[part].dir || ['word/document.xml', 'word/footnotes.xml'].includes(part))
        continue
      expect(await after.file(part).async('string'), part).toBe(
        await prior.file(part).async('string'),
      )
    }
    const body = await after.file('word/document.xml').async('string')
    const foot = await after.file('word/footnotes.xml').async('string')
    expect(body).not.toContain('<w:ins ')
    expect(body.includes('bodyA')).toBe(mode === 'accept')
    expect(foot.includes('footA')).toBe(mode === 'accept')
    expect(foot).toContain('footB')
    expect(foot.match(/<w:ins\b/g)).toHaveLength(1)
    const reopened = await live(path)
    expect(describe(reopened)).toEqual(left)
    writeFileSync(
      join(root, mode + '.json'),
      JSON.stringify({ path, toolMs: applied - start, saveMs: done - saving }),
    )
  },
)

it('ambiguous XML record must be rejected before preview or execution', async () => {
  const x = await live(join(root, 'dup.docx'))
  const { editor, context, current, call } = x
  const snapshot = writing.writingRevisions(editor)
  const stories = context.storyRevisions()
  const initial = editor.state.doc
  const before = undoDepth(editor.state)
  const selector = { author: 'A' }
  expect(describe(x)).toEqual(all)
  expect(() => selectRevisionTargets(editor, current(), stories, snapshot, selector)).toThrow(
    'STALE_RANGE',
  )
  let attempted = false
  const tryWrite = () => {
    attempted = true
    return 2
  }
  const picked = applyRevisionSelection(editor, selector, 'accept', {
    list: () => stories,
    applyBatch: tryWrite,
    apply: tryWrite,
  })
  expect(picked.error).toBeTruthy()
  expect(attempted).toBe(false)
  expect((await call('accept_changes', selector)).error).toBeTruthy()
  expect(editor.state.doc).toBe(initial)
  expect(undoDepth(editor.state)).toBe(before)
  expect(describe(x)).toEqual(all)
})
