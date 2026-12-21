// Real Tiptap document, renderer save and DocxStorage. Only the UI host and IPC are simulated.
import { it, expect, vi, afterAll } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { resolve, join } from 'node:path'
import { undoDepth } from '@tiptap/pm/history'
import { blankDocument, closeDocument, openDocument, saveDocument } from '../../../../src/main/docx/headless/headlessDocument'

vi.mock('electron', () => ({ app: { isPackaged: false } }))
const root = resolve('.tmp/edauto')
mkdirSync(root, { recursive: true })
const dir = mkdtempSync(join(root, 'run-'))
vi.stubEnv('DW_TOOLS_DIR', dir)
const { live } = await import('../../../dw001-tools/live-story')
const doc = await blankDocument()
doc.editor.commands.setContent('<p>Seed</p>')
writeFileSync(join(dir, 'story.docx'), await saveDocument(doc), { flag: 'wx' })
closeDocument(doc)
afterAll(() => {
  console.log('Native draft evidence', dir)
  vi.unstubAllEnvs()
})
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex')
async function fixture() {
  // Mirror docxIpc.activate, which supplies lease expiry on top of the broker result.
  const { DocxStorage } = await import('../../../../src/main/docx/storage')
  const activate = DocxStorage.prototype.activate
  const adapter = vi.spyOn(DocxStorage.prototype, 'activate').mockImplementation(async function (wc, q) {
    const result = await activate.call(this, wc, q)
    const lease = this.get(wc)
    if (result.ok && q.action === 'activate' && lease?.grantId === q.grantId)
      return { ...result, expiresAt: lease.expires }
    return result
  })
  const x = await live().finally(() => adapter.mockRestore())
  expect(x.file.isWritingReadOnly(x.ctx)).toBe(false)
  const { createNativeDraftSave } = await import('../../../../src/renderer/src/components/word/native-draft-save')
  x.editor.view.dom.parentElement.classList.add('app')
  x.owner = true
  const host = {
    context: () => x.ctx,
    capture: (w, s) => () => w === 'w' && s === 's' && x.owner,
    settled: async () => {},
    unknown: vi.fn(),
  }
  const draft = createNativeDraftSave(host)
  const sha = hash(x.path)
  expect(x.current().diskHash).toBe(sha)
  return { x, draft, sha, host }
}
it('persists two turns to the same file, keeps undo and reopens the second save', async () => {
  const { x, draft, sha } = await fixture()
  let expected = sha
  const initialDepth = undoDepth(x.editor.state)
  for (const word of ['Alpha', 'Beta']) {
    expect(draft.beginDraft('s', expected)).toBe(true)
    expect(draft.beginDraft('s', expected)).toBe(false)
    x.editor.commands.insertContent(word)
    x.ctx.dirtyRef.current = true
    const next = await draft.saveDraft(expected)
    draft.endDraft()
    expect(next).not.toBe(expected)
    expect(hash(x.path)).toBe(next)
    expect(x.ctx.dirtyRef.current).toBe(false)
    expect(x.file.canLeaveWriting(x.ctx, x.current())).toBe(true)
    expected = next
  }
  expect(undoDepth(x.editor.state)).toBeGreaterThan(initialDepth)
  const before = x.editor.getText()
  expect(x.editor.commands.undo()).toBe(true)
  expect(x.editor.getText()).not.toBe(before)
  const reopened = await openDocument(readFileSync(x.path))
  try {
    expect(reopened.editor.getText()).toBe(before)
  } finally { closeDocument(reopened) }
})
it('rejects stale hash, different session, detached owner, dirty and composing inputs', async () => {
  const { x, draft, sha } = await fixture()
  expect(draft.beginDraft('other', sha)).toBe(false)
  expect(draft.beginDraft('s', 'wrong')).toBe(false)
  x.owner = false
  expect(draft.beginDraft('s', sha)).toBe(false)
  x.owner = true
  x.ctx.dirtyRef.current = true
  expect(draft.beginDraft('s', sha)).toBe(false)
  x.ctx.dirtyRef.current = false
  x.ctx.pendingInput = () => true
  expect(draft.beginDraft('s', sha)).toBe(false)
  expect(hash(x.path)).toBe(sha)
})
it.each(['typing', 'owner', 'external', 'queued'])('prevents a competing %s edit from being overwritten', async mode => {
  const { x, draft, sha } = await fixture()
  expect(draft.beginDraft('s', sha)).toBe(true)
  x.editor.commands.insertContent('Tool')
  x.ctx.dirtyRef.current = true
  if (mode === 'owner') x.owner = false
  if (mode === 'typing') x.editor.view.dom.dispatchEvent(new window.Event('beforeinput'))
  if (mode === 'external') writeFileSync(x.path, 'Changed externally')
  if (mode === 'queued') window.addEventListener('ai-docs-commit-tables', () => {
    x.editor.commands.insertContent('Competing')
  }, { once: true })
  const expected = hash(x.path)
  await expect(draft.saveDraft(sha)).rejects.toThrow(mode === 'external' ? 'EXTERNAL_MODIFIED' : 'STALE_RANGE')
  draft.endDraft()
  expect(hash(x.path)).toBe(expected)
  expect(x.ctx.dirtyRef.current).toBe(true)
})
