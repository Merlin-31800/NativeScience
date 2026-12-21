import { expect, it } from 'vitest'
import { undoDepth } from '@tiptap/pm/history'
import type { DocRef } from '@shared/docxWriting'
import * as writing from '../../src/renderer/src/components/word/ai/writing'
import {
  snapshotRevisions,
  selectRevisionTargets,
} from '../../src/renderer/src/components/word/ai/story-review'
import { live, model } from './live-story'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'

it('QA fixed calls, R8-02/06: exact session and range, 14pt in persisted runs, no implicit authority', async () => {
  const { registry, base, editor, current, credentials, path, ctx, file } = await live(
    join(process.env.DW_TOOLS_DIR!, 'qa/shared/repeat.docx'),
  )
  const plan = JSON.parse('[{"op":"setFont","target":{"scope":"selection"},"fontSize":14,"bold":true}]')
  const frozen = () => {
    editor.commands.setTextSelection({ from: 31, to: 19 })
    return { kind: 'anchor' as const, anchor: writing.captureAnchor(editor, current())! }
  }
  const run = (command: string, args: Record<string, unknown>, toolCallId: string, sessionId = 's') =>
    registry.executeTool(
      'docx_' + command,
      { filePath: path, ...args },
      { workspaceRoot: base, sessionId, toolCallId },
    )
  const grant = (
    command: string,
    args: Record<string, unknown>,
    mode: 'ask' | 'dryRun' | 'execute',
  ) => {
    const i = { ...credentials(), command, args, mode, target: frozen() }
    expect(writing.authorizeWriting(editor, i)).toBeTruthy()
    return i.requestId
  }
  const doc = editor.state.doc,
    depth = undoDepth(editor.state),
    bytes = readFileSync(path)
  const args = { ops: plan }
  expect((await run('apply_ops', args, crypto.randomUUID())).error).toBe('GRANT_DENIED')
  const other = grant('apply_ops', args, 'execute')
  expect((await run('apply_ops', args, other, 'other')).error).toBe('GRANT_DENIED')
  const dry = { ...args, dryRun: true }
  expect((await run('apply_ops', dry, grant('apply_ops', dry, 'dryRun'))).output).toBe('planned')
  expect(editor.state.doc).toBe(doc)
  expect(undoDepth(editor.state)).toBe(depth)
  expect(readFileSync(path).equals(bytes)).toBe(true)
  const key = grant('apply_ops', args, 'execute')
  editor.commands.setTextSelection({ from: 4, to: 16 })
  for (let i = 0; i < 2; i++) expect((await run('apply_ops', args, key)).output).toBe('applied')
  expect(undoDepth(editor.state)).toBe(depth + 1)
  const ranges: number[][] = []
  editor.state.doc.descendants((n, pos) => {
    if (
      n.isText &&
      n.marks.some((m) => m.type.name === 'docTextStyle' && m.attrs.sizeHalfPoints === 28)
    ) {
      expect(n.marks.some((m) => m.type.name === 'bold')).toBe(true)
      ranges.push([pos, pos + n.nodeSize])
    }
  })
  expect(ranges[0][0]).toBe(19)
  expect(ranges.at(-1)![1]).toBe(31)
  const query = { startBlockIndex: 0, endBlockIndex: 0 }
  expect((await run('read_blocks', query, grant('read_blocks', query, 'ask'))).output).toBe(
    '反应时间为 24 ms。',
  )
  expect((await file.saveWriting(ctx, { mode: 'save', requestId: crypto.randomUUID() })).status).toBe(
    'saved',
  )
  const { parseDocx } = await import('@genoffice/docx-engine')
  const reopened = await parseDocx(readFileSync(path))
  const styled = reopened.blocks[0].runs
    .filter((r) => r.sizeHalfPoints === 28 && r.bold)
    .map((r) => r.text)
    .join('')
  expect(styled).toBe('反应时间为 24 ms。')
})
const ref: DocRef = {
  workspaceId: 'w',
  docId: 'test',
  sessionId: 's',
  generation: 1,
  revision: 0,
  sideRevision: 0,
  diskHash: null,
}
it('AI-21, R8-07: author and exact location, body index is not a story address', async () => {
  const { editor, stories } = await model()
  const snap = snapshotRevisions(editor, ref, stories)
  expect(snap.entries.map((e) => [e.area, e.author])).toEqual([
    ['body', '甲'],
    ['header', '乙'],
  ])
  const [first, second] = snap.entries
  expect(first.id).toMatch(/^body:/)
  expect(second.id).toMatch(/^header:/)
  expect(stories[0].story).toMatchObject({ partKey: 'id2', record: { id: '2' }, para: 0, runs: [0, 1] })
  const select = (s: Record<string, unknown>) => selectRevisionTargets(editor, ref, stories, snap, s)
  expect(select({ all: true })).toEqual({ all: true, body: [first.range], stories })
  expect(select({ author: '乙' })).toEqual({ all: false, body: [], stories })
  expect(select({ blockIndex: 0 })).toEqual({ all: false, body: [first.range], stories: [] })
  expect(select({ area: 'header', type: 'insertion' }).stories).toEqual(stories)
  for (const s of [
    { ids: [second.id, second.id] },
    { ids: ['r1'] },
    { ids: [first.id, 'missing'] },
    { ids: [stories[0].story.id] },
    { ids: [first.id, second.id], area: 'body' },
    { area: 'header', blockIndex: 0 },
    { all: true, author: '甲' },
    { all: true, typo: 1 },
  ]) {
    expect(() => select(s)).toThrow()
  }
  expect(undoDepth(editor.state)).toBe(1)
})
it('WR4 rejects old part, original record, session, PM object, side revision and tampered selection', async () => {
  const { editor, stories } = await model()
  const snap = snapshotRevisions(editor, ref, stories)
  const ids = snap.entries.map((e) => e.id)
  for (const change of [
    { sessionId: 'another' },
    { generation: 2 },
    { docId: 'other' },
    { sideRevision: 1 },
    { revision: 1 },
    { workspaceId: 'other' },
  ]) {
    const now = { ...ref, ...change }
    expect(() => selectRevisionTargets(editor, now, stories, snap, { all: true })).toThrow()
    expect(() =>
      selectRevisionTargets(editor, now, stories, snapshotRevisions(editor, now, stories), { ids }),
    ).toThrow()
  }
  for (const delta of [
    { partKey: 'id3' },
    { runs: [0, 2] as [number, number] },
    { record: { id: '7', author: '乙', date: stories[0].date } },
  ]) {
    const revised = structuredClone(stories)
    Object.assign(revised[0].story, delta)
    expect(() => selectRevisionTargets(editor, ref, revised, snap, { ids })).toThrow()
  }
  expect(() => snapshotRevisions(editor, ref, [...stories, ...stories])).toThrow()
  const duplicate = snapshotRevisions(editor, ref, stories)
  duplicate.entries[1].author = '甲'
  expect(() => selectRevisionTargets(editor, ref, stories, duplicate, { all: true })).toThrow()
  editor.commands.setContent(editor.getJSON())
  expect(() => selectRevisionTargets(editor, ref, stories, snap, { ids })).toThrow()
})

it('R8-07 reads the merged metadata through ToolRegistry without revision text', async () => {
  const { call, editor } = await live()
  const snap = writing.writingRevisions(editor)!
  const result = await call('read_revisions', {})
  expect(result.error).toBeUndefined()
  expect(JSON.parse(result.output).entries.map((e: any) => [e.id, e.author])).toEqual(
    snap.entries.map((e) => [e.id, e.author]),
  )
  expect(result.output).not.toMatch(/正文插入|页眉插入/)
})

it.each(['accept', 'reject'] as const)(
  'R8-08/09 %s one author, undo, all and rollback both regions atomically',
  async (action) => {
    const { editor, call, credentials, ctx } = await live()
    const authors = () => writing.writingRevisions(editor)!.entries.map((e) => e.author)
    const history = (action: 'undo' | 'rollback' | 'undoRollback', replyId?: string) =>
      writing.history(editor, { ...credentials(), action, replyId })
    const depth = undoDepth(editor.state)
    const changes: string[] = []
    editor.on('transaction', ({ transaction }) => {
      if (transaction.docChanged) changes.push(transaction.getMeta('writingTurnId'))
    })
    const initial = writing.writingRevisions(editor)!
    expect(authors()).toEqual(['甲', '乙'])
    const one = await call(action + '_changes', { author: '乙' })
    expect(one.error).toBeUndefined()
    expect(authors()).toEqual(['甲'])
    expect(ctx.header.text).toBe(action === 'accept' ? '页眉插入' : '')
    expect((await call(action + '_changes', { ids: [initial.entries[0].id] })).isError).toBe(true)
    expect(changes).toHaveLength(1)
    expect(undoDepth(editor.state)).toBe(depth + 1)
    expect((await history('undo')).status).toBe('applied')
    expect(authors()).toEqual(['甲', '乙'])
    const all = await call(action + '_changes', { all: true })
    expect(all.error).toBeUndefined()
    expect(authors()).toEqual([])
    expect(changes).toHaveLength(3)
    expect(editor.state.doc.textContent).toBe(action === 'accept' ? '正文插入' : '')
    expect((await history('rollback', all.toolCallId)).status).toBe('applied')
    expect(authors()).toEqual(['甲', '乙'])
    expect(changes).toHaveLength(4)
    expect(writing.rolledBackReplies(editor)).toEqual([all.toolCallId])
    expect((await history('undoRollback', all.toolCallId)).status).toBe('applied')
    expect(authors()).toEqual([])
    expect(changes).toHaveLength(5)
  },
)
it('AI-14/15 refuses side conflict, wrong turn, concurrent change and multi-token rollback', async () => {
  const { editor, context, credentials, call, ctx } = await live()
  const stale = credentials()
  const first = await call('accept_changes', { author: '乙' })
  expect(first.error).toBeUndefined()
  const second = await call('accept_changes', { author: '甲' })
  expect(second.error).toBeUndefined()
  const before = editor.state.doc
  const attempt = (replyId: string) =>
    writing.history(editor, { ...credentials(), action: 'rollback', replyId })
  expect((await attempt(first.toolCallId)).code).toBe('UNSAFE_ROUNDTRIP')
  expect(
    (await writing.review(editor, { ...stale, selector: { all: true }, action: 'reject' })).status,
  ).toBe('failed')
  expect(editor.state.doc).toBe(before)
  expect((await attempt(second.toolCallId)).status).toBe('applied')
  const rolled = editor.state.doc
  expect(
    (
      await writing.history(editor, {
        ...credentials(),
        action: 'undoRollback',
        replyId: first.toolCallId,
      })
    ).status,
  ).toBe('failed')
  expect(editor.state.doc).toBe(rolled)
  editor.view.dispatch(editor.state.tr.insertText('X', 1))
  const changed = editor.state.doc
  expect(
    (
      await writing.history(editor, {
        ...credentials(),
        action: 'undoRollback',
        replyId: second.toolCallId,
      })
    ).status,
  ).toBe('failed')
  expect(editor.state.doc).toBe(changed)
  context.locked = true
  expect(
    (await writing.review(editor, { ...credentials(), selector: { all: true }, action: 'reject' }))
      .code,
  ).toBe('PROTECTED')
  expect(ctx.headerDirty).toBe(true)
})
it('WR4 refuses commit if an unrelated side field or body changes after a story decision', async () => {
  const { editor, credentials, call, ctx } = await live()
  const r = await call('reject_changes', { all: true })
  expect(r.error).toBeUndefined()
  ctx.commentsDirty = true
  ctx.comments = [{ id: '87', text: 'unrelated', author: 'other' }]
  const before = editor.state.doc
  const depth = undoDepth(editor.state)
  expect(
    (await writing.history(editor, { ...credentials(), action: 'rollback', replyId: r.toolCallId }))
      .status,
  ).toBe('failed')
  expect(editor.state.doc).toBe(before)
  expect(undoDepth(editor.state)).toBe(depth)
  expect(ctx.header.text).toBe('')
})

it('AI-21 missing side reader or batch adapter cannot silently resolve the body only', async () => {
  const { editor, credentials, context } = await live()
  const before = editor.state.doc,
    depth = undoDepth(editor.state)
  const run = () =>
    writing.review(editor, { ...credentials(), action: 'accept', selector: { all: true } })
  context.applyRevisionBatch = undefined
  expect((await run()).code).toBe('UNSUPPORTED_RANGE')
  context.storyRevisions = undefined
  expect(writing.writingRevisions(editor)).toBeNull()
  expect((await run()).code).toBe('UNSUPPORTED_RANGE')
  expect(editor.state.doc).toBe(before)
  expect(undoDepth(editor.state)).toBe(depth)
})
it('R8-08/09 only the selected author is resolved on disk; raw header or body remains untouched', async () => {
  const { readFileSync } = await import('node:fs')
  const JSZip = (await import('jszip')).default
  const { parseDocx } = await import('@genoffice/docx-engine')
  const x = await live()
  const before = await JSZip.loadAsync(readFileSync(x.path))
  expect((await x.call('accept_changes', { author: '乙' })).error).toBeUndefined()
  const saved = await x.file.saveWriting(x.ctx, { mode: 'save', requestId: crypto.randomUUID() })
  expect(saved.status, 'code' in saved ? saved.code : 'save').toBe('saved')
  const bytes = readFileSync(x.path)
  const after = await JSZip.loadAsync(bytes)
  expect(await after.file('word/document.xml')!.async('string')).toBe(
    await before.file('word/document.xml')!.async('string'),
  )
  const again = await parseDocx(bytes)
  expect(again.headerParas?.[0].runs[0].ins).toBeUndefined()
  expect(again.headerParas?.[0].runs[0].text).toBe('页眉插入')
  expect(again.blocks[0].runs[0].ins?.author).toBe('甲')
})

it('R8-08 accept body author while preserving original header insertion on disk', async () => {
  const { readFileSync } = await import('node:fs')
  const JSZip = (await import('jszip')).default
  const { parseDocx } = await import('@genoffice/docx-engine')
  const x = await live()
  const original = await JSZip.loadAsync(readFileSync(x.path))
  const header = Object.keys(original.files).find((k) => /^word\/header\d+\.xml$/.test(k))!
  expect((await x.call('accept_changes', { author: '甲' })).error).toBeUndefined()
  expect(
    (await x.file.saveWriting(x.ctx, { mode: 'save', requestId: crypto.randomUUID() })).status,
  ).toBe('saved')
  const bytes = readFileSync(x.path)
  const after = await JSZip.loadAsync(bytes)
  expect(await after.file(header)!.async('string')).toBe(await original.file(header)!.async('string'))
  const again = await parseDocx(bytes)
  expect(again.headerParas?.[0].runs[0].ins?.author).toBe('乙')
  expect(again.blocks[0].runs[0].ins).toBeUndefined()
  expect(again.blocks[0].runs[0].text).toBe('正文插入')
})

it('R8-09 rejecting a deletion restores B, retains other insertions, undo restores only the decision', async () => {
  const { readFileSync, writeFileSync, mkdtempSync } = await import('node:fs')
  const { join } = await import('node:path')
  const JSZip = (await import('jszip')).default
  const root = process.env.DW_TOOLS_DIR!
  const z = await JSZip.loadAsync(readFileSync(join(root, 'story.docx')))
  const src = join(mkdtempSync(join(root, 'del-')), 'del.docx')
  const body = 'word/document.xml'
  z.file(
    body,
    (await z.file(body)!.async('string')).replace(
      '</w:p>',
      '<w:del w:author="乙" w:id="4" w:date="2026-12-20T00:00:00Z"><w:r><w:delText>B</w:delText></w:r></w:del></w:p>',
    ),
  )
  writeFileSync(src, await z.generateAsync({ type: 'nodebuffer' }), { flag: 'wx' })
  const { call, editor, credentials } = await live(src)
  const before = editor.state.doc.toJSON()
  const records = () => writing.writingRevisions(editor)!.entries.map((e) => [e.area, e.author, e.type])
  expect(records()).toHaveLength(3)
  const depth = undoDepth(editor.state)
  expect((await call('reject_changes', { area: 'body', author: '乙' })).error).toBeUndefined()
  expect(records()).toEqual([
    ['body', '甲', 'insertion'],
    ['header', '乙', 'insertion'],
  ])
  expect(editor.state.doc.textContent).toContain('正文插入B')
  expect(undoDepth(editor.state)).toBe(depth + 1)
  await writing.history(editor, { ...credentials(), action: 'undo' })
  expect(editor.state.doc.toJSON()).toEqual(before)
  expect(undoDepth(editor.state)).toBe(depth)
})

it.each(['missing', 'reparse', 'after-click'] as const)(
  'WR8 %s source invalidates a mixed batch before a single body transaction',
  async (reason) => {
    const { editor, context, credentials, ctx, path } = await live()
    const { parseDocx } = await import('@genoffice/docx-engine')
    const { readFileSync } = await import('node:fs')
    const original = writing.writingRevisions(editor)!
    const doc = editor.state.doc
    const rev = credentials().ref
    const depth = undoDepth(editor.state)
    const fresh = await parseDocx(readFileSync(path))
    const source = ctx.doc.parsed.hfParts.id2.paras[0].reviewSource
    expect(source).toBeTruthy()
    expect(fresh.hfParts!.id2.paras[0].reviewSource).not.toBe(source)
    const decide = () =>
      writing.review(editor, { ...credentials(), selector: { all: true }, action: 'reject' })
    const clicked = reason === 'after-click' ? decide() : null
    if (reason === 'missing') delete ctx.doc.parsed.hfParts.id2.paras[0].reviewSource
    else ctx.doc.parsed = fresh
    expect(() =>
      selectRevisionTargets(editor, rev, context.storyRevisions!(), original, { all: true }),
    ).toThrow('STALE_RANGE')
    const result = clicked
      ? await clicked
      : reason === 'missing'
        ? await decide()
        : await writing.review(editor, {
            ...credentials(),
            selector: { ids: original.entries.map((e) => e.id) },
            action: 'accept',
          })
    expect(result.code).toBe('STALE_RANGE')
    expect(editor.state.doc).toBe(doc)
    expect(undoDepth(editor.state)).toBe(depth)
    expect(ctx.headerDirty).toBe(false)
    expect(credentials().ref).toEqual(rev)
    if (reason !== 'missing') expect((await decide()).status).toBe('applied')
  },
)
