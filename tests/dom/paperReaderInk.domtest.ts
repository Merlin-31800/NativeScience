import { test, expect, beforeAll, afterAll } from 'vitest'
import { PDFDocument, PDFName } from 'pdf-lib'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { PaperService } from '../../src/main/paperReader/service'
import { LibraryService } from '../../src/main/library/LibraryService'
import type { Page, Snapshot } from '../../src/shared/paperReader'

let root: string,
  svc: PaperService,
  scope: any = {}
const copies: string[] = []
const call = (op: string, args: any = {}) =>
  svc.invoke(
    { op, version: 1, requestId: randomUUID(), generation: 0, revision: '', ...scope, ...args },
    () => 'ink:1',
  )
async function ok(op: string, args: any = {}): Promise<any> {
  const res = await call(op, args)
  if (!res.ok) throw Error(op + ' ' + res.error.code)
  return res.result
}
async function open() {
  scope = {}
  const doc = await ok('open', await ok('authorize', { entry: 'ink.pdf' }))
  scope = { handle: doc.handle, revision: doc.revision, generation: doc.generation }
}
const page = (page0: number, scale = 1, rotation = 0): Promise<Page> => ok('getPage', { page0, scale, rotation })
const snap = (page0: number, blockId: string): Promise<Snapshot> =>
  ok('freeze', { parts: [{ kind: 'block', page0, blockId }], separator: '\n' })
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'reader-ink-'))
  const rootDir = join(root, 'library')
  await mkdir(rootDir)
  const d = await PDFDocument.create({ updateMetadata: false }),
    c = d.context
  const font = c.register(c.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica' }))
  const draw = (text: string, y = 350) => 'BT /H 16 Tf 60 ' + y + ' Td (' + text + ') Tj ET\n'
  const ink = draw('Phantom 432 g')
  const box = '45 325 280 65 re f\n'
  const blue = '0.2 0.4 0.6 rg '
  const thin = Array.from(
    { length: 19 },
    (_, n) => '42 ' + (342 + n * 1.5) + ' m 247 ' + (342 + n * 1.5) + ' l S\n',
  ).join('')
  const cases = [
    '1 g ' + ink,
    ink + '1 G 2.5 w ' + thin,
    blue + box + ink,
    '0 g ' + box + ink,
    '1 g ' + ink + '0 g ' + draw('Legible 900 g'),
    '1 g ' + ink + '0 g ' + draw('Nearby letters', 364) + '0 G 0.5 w 40 357 m 250 357 l S',
    '0.94 g ' + draw('Faint 45 g'),
    blue + box + '1 g ' + draw('White 23 g'),
    '50 310 250 100 re W n ' + draw('Inside 643 g'),
    'BT /H 16 Tf 60 350 Td (Keep) Tj 1 g (Phantom) Tj 0 g (Safe) Tj ET',
  ]
  for (const ops of cases) {
    const p = d.addPage([620, 800])
    p.node.set(PDFName.of('Resources'), c.obj({ Font: { H: font } }))
    p.node.set(PDFName.of('Contents'), c.register(c.stream(draw('Control 32 g', 615) + 'q ' + ops + '\nQ\n')))
  }
  await writeFile(join(rootDir, 'ink.pdf'), await d.save({ useObjectStreams: false }))
  svc = new PaperService({
    library: new LibraryService({ rootDir }),
    root: join(root, 'notes'),
    worker: process.env.PR001_WORKER!,
    write: (text) => copies.push(text),
  })
  await open()
})
afterAll(async () => {
  svc?.revoke()
  if (root) await rm(root, { recursive: true, force: true, maxRetries: 4 })
})
test('QA-06 final pixel contribution gates hit, freeze, copy, citations and summary on the same page', async () => {
  for (let i = 0; i < 4; i++) {
    const pg = await page(i)
    expect(pg.state).toBe('mixed')
    expect(pg.blocks.map((b) => b.text)).toEqual(['Control 32 g'])
    expect(await call('hit', { page0: i, u: 0.14, v: 0.445 })).toMatchObject({
      ok: false,
      error: { code: 'AMBIGUOUS' },
    })
    expect(
      await call('freeze', { parts: [{ kind: 'block', page0: i, blockId: 'b1' }], separator: ' ' }),
    ).toMatchObject({ ok: false, error: { code: 'NOT_READY' } })
    const h = await ok('hit', { page0: i, u: 0.14, v: 0.77 })
    const s = await snap(i, h.blockId)
    await ok('copy', { snapshotId: s.snapshotId, format: 'raw', userAction: true, opId: randomUUID() })
    expect(copies.at(-1)).toBe('Control 32 g')
    const ans = await ok('ask', { mode: 'lookup', question: '32 g', source: [s.snapshotId] })
    expect(ans.facts[0].references).toEqual([1])
    await page(i, 0.15, 90)
    const ref = await ok('resolve', { snapshotId: ans.citations[0].snapshot.snapshotId })
    expect(ref.fragments).toEqual(s.fragments)
    expect(ref.fragments[0].quad[0][0]).toBeCloseTo(60 / 620, 7)
  }
  for (const mode of ['lookup', 'summary']) {
    const r = await ok('ask', { mode, source: 'document', question: 'Phantom' })
    expect(r.facts).toEqual([])
    expect(r.citations).toEqual([])
    expect(r.complete).toBe(false)
  }
  const summary = await ok('ask', { mode: 'summary', source: 'document', question: '' })
  expect(summary.facts.length).toBeGreaterThan(0)
  expect(JSON.stringify(summary)).not.toContain('Phantom')
})
test('QA-06 other ink in or near the same box does not validate invisible text', async () => {
  for (const [page0, want] of [
    [4, 'Legible 900 g'],
    [5, 'Nearby letters'],
  ] as const) {
    const p = await page(page0)
    expect(p.blocks.map((b) => b.text)).toEqual(expect.arrayContaining(['Control 32 g', want]))
    expect(JSON.stringify(p.blocks)).not.toContain('Phantom')
  }
})
test('QA-06 faint foreground, inverse contrast and a containing clip remain usable and stable', async () => {
  for (const [page0, want] of [
    [6, 'Faint 45 g'],
    [7, 'White 23 g'],
    [8, 'Inside 643 g'],
  ] as const) {
    const p = await page(page0, 0.15, 270)
    const b = p.blocks.find((b) => b.text === want)!
    expect(b).toBeDefined()
    const s = await snap(page0, b.blockId)
    expect((await page(page0, 2)).blocks).toEqual(p.blocks)
    expect((await ok('resolve', { snapshotId: s.snapshotId })).raw).toBe(want)
  }
})
test('QA-06 separate draws merged into one PDF text item do not leak the middle draw', async () => {
  const p = await page(9)
  expect(p.blocks.map((b) => b.text)).toEqual(['Control 32 g', 'Keep', 'Safe'])
  expect((await call('hit', { page0: 9, u: 130 / 620, v: 354 / 800 })).ok).toBe(false)
  for (const b of p.blocks.slice(1)) {
    const s = await snap(9, b.blockId)
    expect(s.raw).toBe(b.text)
    expect(JSON.stringify(s)).not.toContain('Phantom')
  }
})
