import { test, expect, beforeAll, afterAll } from 'vitest'
import { PDFDocument, PDFName } from 'pdf-lib'
import { mkdtemp, mkdir, rm, writeFile, copyFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { LibraryService } from '../../src/main/library/LibraryService'
import { PaperService } from '../../src/main/paperReader/service'
import { hash } from '../../src/main/paperReader/common'
import { Journal } from '../../src/main/paperReader/journal'
import type { Page, Snapshot, RequestFor } from '../../src/shared/paperReader'

let root: string,
  svc: PaperService,
  scope: any = {},
  lib: string,
  notes: string
const owner = 'offline:9'
const call = (op: string, args: any = {}, who = owner) =>
  svc.invoke(
    {
      version: 1,
      revision: '',
      generation: 0,
      requestId: randomUUID(),
      ...scope,
      op,
      ...args,
    },
    () => who,
  )
async function ok(op: string, args: any = {}): Promise<any> {
  const r = await call(op, args)
  if (!r.ok) throw Error(op + ' ' + r.error.code)
  return r.result
}
async function open(entry = 'a.pdf') {
  scope = {}
  const doc = await ok('open', await ok('authorize', { entry }))
  scope = {
    generation: doc.generation,
    revision: doc.revision,
    handle: doc.handle,
  }
  return doc
}
async function document() {
  const d = await PDFDocument.create({ updateMetadata: false }),
    c = d.context
  const font = c.register(c.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica' }))
  const line = (y: number, text: string) => 'BT /H 16 Tf 70 ' + y + ' Td (' + text + ') Tj ET\n'
  const hidden = line(440, 'Hazard 894 mg')
  const keep = line(620, 'Shown 32 mg')
  const pages = [
    'q 20 20 50 50 re W n ' + hidden + 'Q',
    'q 1 0 0 1 30 40 cm 0 0 25 25 re W* n ' + hidden + 'Q',
    hidden + 'q 0.8 g 1 0 0 1 20 30 cm 40 390 220 50 re f Q',
    hidden + 'q 0 g 280 470 -220 -50 re f* Q',
    'q 60 400 40 80 re W n ' + hidden + 'Q',
    hidden + 'q 1 G 40 w 60 445 m 290 445 l S Q',
    'q 50 410 210 70 re W n ' + line(440, 'Clipped but visible') + 'Q',
    'q 1 g 30 400 260 100 re f Q ' + line(440, 'Later ink'),
    hidden + 'q 20 20 10 10 re W n 0 0 550 780 re f Q',
  ]
  for (const [i, s] of pages.entries()) {
    const p = d.addPage([600, 800])
    p.node.set(PDFName.of('Resources'), c.obj({ Font: { H: font } }))
    p.node.set(
      PDFName.of('Contents'),
      c.register(
        c.stream(
          keep +
            s.replace('Hazard 894 mg', i === 8 ? 'Outside cover' : 'Hazard 894 mg') +
            '\n' +
            line(210, 'Restored 48 mg'),
        ),
      ),
    )
  }
  return d.save({ useObjectStreams: false, updateFieldAppearances: false })
}
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'history-'))
  lib = join(root, 'lib')
  notes = join(root, 'notes')
  await mkdir(lib)
  await writeFile(join(lib, 'a.pdf'), await document())
  svc = new PaperService({
    root: notes,
    library: new LibraryService({ rootDir: lib }),
    worker: process.env.PR001_WORKER!,
    write: () => {
      throw Error('unexpected clipboard')
    },
  })
})
afterAll(async () => {
  svc?.revoke()
  if (root) await rm(root, { recursive: true, force: true, maxRetries: 4 })
})
const page = (page0: number, scale = 1, rotation = 0): Promise<Page> => ok('getPage', { page0, scale, rotation })
const freeze = (page0: number, blockId: string): Promise<Snapshot> =>
  ok('freeze', { parts: [{ page0, blockId, kind: 'block' }], separator: '\n' })
test('QA-05 clip, transformed fill, partial masking, graphics restore, same-page positive and return', async () => {
  await open()
  for (let i = 0; i < 6; i++) {
    const p = await page(i)
    expect(p.state).toBe('mixed')
    expect(p.blocks.map((b) => b.text)).toEqual(['Shown 32 mg', 'Restored 48 mg'])
    expect((await call('hit', { page0: i, u: 0.15, v: 0.556 })).ok).toBe(false)
    const h = await ok('hit', { page0: i, u: 71 / 600, v: 622 / 800 })
    const s = await freeze(i, h.blockId)
    expect(s.raw).toBe('Shown 32 mg')
    const answer = await ok('ask', {
      mode: 'lookup',
      question: '32 mg',
      source: [s.snapshotId],
    })
    expect(answer.facts[0].references).toEqual([1])
    await page(i, 0.15, 90)
    const target = await ok('resolve', {
      snapshotId: answer.citations[0].snapshot.snapshotId,
    })
    expect(target.fragments).toEqual(s.fragments)
    expect(target.fragments[0].quad[0][0]).toBeCloseTo(70 / 600)
  }
  for (const mode of ['lookup', 'summary']) {
    const answer = await ok('ask', {
      mode,
      question: '894',
      source: 'document',
    })
    expect(answer.facts).toEqual([])
    expect(answer.citations).toEqual([])
    expect(answer.complete).toBe(false)
  }
  const all = await ok('ask', {
    mode: 'summary',
    question: '',
    source: 'document',
  })
  expect(all.facts.length).toBeGreaterThan(0)
  expect(JSON.stringify(all)).not.toContain('894 mg')
  await ok('close')
})
test('QA-05 normal clipping, foreground over fill and clipped cover preserve visible text', async () => {
  await open()
  for (const [n, want] of ['Clipped but visible', 'Later ink', 'Outside cover'].entries()) {
    const p = await page(n + 6)
    const b = p.blocks.find((b) => b.text === want)!
    expect(b).toBeDefined()
    const s = await freeze(n + 6, b.blockId)
    expect((await ok('resolve', { snapshotId: s.snapshotId })).raw).toBe(want)
  }
  await ok('close')
})
test('native3 is display-only, isolated by version, owner, path and content, explicit rebind preserves history', async () => {
  const doc = await open()
  const p = await page(0)
  const s = await freeze(0, p.blocks[0].blockId)
  const revision = hash([doc.sha256, doc.parser, 'native3', doc.segmenter].join(':'))
  const prior = { ...s, layout: 'native3', revision, snapshotId: randomUUID() }
  const journal = new Journal(notes, prior)
  const save: RequestFor<'saveNote'> = {
    ...scope,
    version: 1,
    requestId: randomUUID(),
    op: 'saveNote',
    opId: 'old',
    snapshotId: prior.snapshotId,
    noteId: 'old-note',
    expectedNoteRev: 0,
    body: 'historical',
  }
  await journal.save(
    save,
    prior,
    async () => {},
    () => {},
  )
  const dir = join(notes, hash(s.workspaceId + ':' + s.libraryId))
  const file = join(dir, revision + '.jsonl')
  const bytes = await readFile(file)
  const q = { previousRevision: revision, previousNoteId: 'old-note' }
  expect((await ok('listNotes', { history: true })).notes).toEqual([])
  const a = await ok('readHistory', q)
  expect(a).toMatchObject({
    status: 'available',
    trusted: false,
    body: 'historical',
    excerpt: s.raw,
    pages0: [0],
    revision,
  })
  expect(a.snapshotId).toBeUndefined()
  expect(await call('readHistory', q, 'offline:8')).toMatchObject({
    error: { code: 'DENIED' },
  })
  expect(await ok('readHistory', { ...q, previousNoteId: 'unknown' })).toMatchObject({ status: 'missing' })
  expect(await ok('readHistory', { ...q, previousRevision: doc.revision })).toMatchObject({
    reason: 'CURRENT_REVISION',
  })
  expect(await call('readHistory', { ...q, revision })).toMatchObject({
    error: { code: 'EXPIRED' },
  })
  for (const [op, data] of [
    ['ask', { mode: 'lookup', source: [prior.snapshotId], question: '32' }],
    ['resolve', { snapshotId: prior.snapshotId }],
    [
      'copy',
      {
        snapshotId: prior.snapshotId,
        format: 'raw',
        opId: 'copy',
        userAction: true,
      },
    ],
  ] as const)
    expect(await call(op, data)).toMatchObject({
      error: { code: 'NOT_READY' },
    })
  const input = {
    ...q,
    opId: 'rebind',
    noteId: 'new',
    expectedNoteRev: 0,
    confirmed: true,
    body: 'new',
    snapshotId: s.snapshotId,
  }
  expect(await call('rebind', { ...input, confirmed: false })).toMatchObject({
    error: { code: 'INVALID' },
  })
  expect(await call('rebind', { ...input, snapshotId: prior.snapshotId })).toMatchObject({
    error: { code: 'NOT_READY' },
  })
  expect((await ok('listNotes')).notes).toEqual([])
  expect((await ok('rebind', input)).previous.revision).toBe(revision)
  expect(await readFile(file)).toEqual(bytes)
  await ok('close')
  await copyFile(join(lib, 'a.pdf'), join(lib, 'b.pdf'))
  await open('b.pdf')
  expect(await ok('readHistory', q)).toMatchObject({ status: 'missing' })
  await ok('close')
  await writeFile(
    join(lib, 'a.pdf'),
    Buffer.concat([await readFile(join(lib, 'b.pdf')), Buffer.from('\n% substitution')]),
  )
  await open()
  expect(await ok('readHistory', q)).toEqual({
    status: 'restricted',
    reason: 'DOCUMENT_CHANGED',
  })
  await ok('close')
  await copyFile(join(lib, 'b.pdf'), join(lib, 'a.pdf'))
  await open()
  await writeFile(file, Buffer.concat([bytes, Buffer.from('damaged')]))
  expect(await ok('readHistory', q)).toEqual({
    status: 'restricted',
    reason: 'UNVERIFIED',
  })
  expect((await ok('listNotes', { history: true })).historyIssues).toEqual([{ revision, reason: 'UNVERIFIED' }])
  expect((await readFile(file)).length).toBe(bytes.length + 7)
  await ok('close')
})
