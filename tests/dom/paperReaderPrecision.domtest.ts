import { PDFDocument, PDFName } from 'pdf-lib'
import { beforeAll, afterAll, test, expect } from 'vitest'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { PaperService } from '../../src/main/paperReader/service'
import { LibraryService } from '../../src/main/library/LibraryService'
import { hash } from '../../src/main/paperReader/common'
import { answer, verified, whitelist } from '../../src/main/paperReader/answer'
import type { Block, Page, Snapshot } from '../../src/shared/paperReader'

// Native Type3 outlines + an explicit ToUnicode map, no installed fonts required.
// Horizontal origins, widths and grid edges below are independent PDF design coordinates.
async function makeDocument() {
  const doc = await PDFDocument.create({ updateMetadata: false }),
    c = doc.context
  const stream = (s: string) => c.register(c.stream(s))
  const names = ['one', 'two', 'three', 'ten', 'lig']
  const shapes = [
    '50 360 900 50 re',
    '50 140 900 50 re 120 620 760 50 re',
    '50 80 900 50 re 120 640 760 50 re 180 360 640 50 re',
    '50 360 900 50 re 470 0 60 780 re',
    '60 0 60 700 re 60 640 220 60 re 0 400 220 60 re 320 0 60 500 re 320 610 60 90 re',
  ]
  const proc = Object.fromEntries(
    shapes.map((s, i) => [names[i], stream((i === 4 ? 500 : 1000) + ' 0 d0 ' + s + ' f')]),
  )
  const unicode = stream(
    '/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n1 begincodespacerange\n<00> <ff>\nendcodespacerange\n5 beginbfchar\n<41> <4e00>\n<42> <4e8c>\n<43> <4e09>\n<44> <5341>\n<45> <00660069>\nendbfchar\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend',
  )
  const type3 = c.register(
    c.obj({
      Type: 'Font',
      Subtype: 'Type3',
      FontBBox: [0, 0, 1000, 800],
      FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
      CharProcs: proc,
      Encoding: { Type: 'Encoding', Differences: [65, ...names] },
      FirstChar: 65,
      LastChar: 69,
      Widths: [1000, 1000, 1000, 1000, 500],
      Resources: {},
      ToUnicode: unicode,
    }),
  )
  const helvetica = c.register(
    c.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica', Encoding: 'WinAnsiEncoding' }),
  )
  function add(s: string, rotate = 0) {
    const page = doc.addPage([640, 860])
    page.setCropBox(10, 20, 600, 800)
    page.node.set(PDFName.of('Resources'), c.obj({ Font: { H: helvetica, F: type3 } }))
    page.node.set(PDFName.of('Contents'), stream(s))
    page.node.set(PDFName.of('Rotate'), c.obj(rotate))
  }
  const line = (y: number, ops: string, x = 70, font = 'H', size = 20) =>
    'q BT /' + font + ' ' + size + ' Tf 1 0 0 1 ' + x + ' ' + y + ' Tm ' + ops + ' ET Q\n'
  add(
    line(720, '(WW) Tj (iiii) Tj (WW) Tj') +
      line(640, '[(Wi) 65 (Wi)] TJ') +
      line(560, '[(Wi) -60 (Wi)] TJ') +
      line(320, '1 Tc (WiWi) Tj') +
      line(240, '(Treatment did not improve survival.) Tj') +
      line(160, '(Exercise reduced pain.) Tj'),
    90,
  )
  function grid(h1: string, h2: string, x = 225) {
    const rules =
      [300, 340, 380].map((y) => '60 ' + y + ' m 510 ' + y + ' l S').join('\n') +
      '\n' +
      [60, 210, 360, 510].map((x) => x + ' 300 m ' + x + ' 380 l S').join('\n') +
      '\n'
    const text = (x: number, y: number, s: string) => line(y, '(' + s + ') Tj', x, 'H', 12)
    return (
      rules +
      text(75, 355, 'Time') +
      text(225, 355, h1) +
      text(375, 355, h2) +
      text(75, 315, '13') +
      text(x, 315, '35.2') +
      text(375, 315, '39.0')
    )
  }
  add(grid('Shade \\260C', 'Sun \\260C'))
  add(grid('Shade \\260C', 'Sun \\260F'))
  add(grid('Shade \\260C', 'Sun \\260C', 209.6))
  add(grid('Shade kg', 'Sun kg'))
  add(
    line(600, '(The sample showed no benefit.) Tj') +
      line(550, '(There was no) Tj') +
      line(530, '(improvement in pain.) Tj'),
  )
  add('q BT /H 20 Tf 0 1 -1 0 100 220 Tm (sideways) Tj ET Q')
  add(grid('Shade \\260C/h', 'Sun \\260C'))
  add(grid('Shade \\260C', 'Shade \\260C'))
  add(line(640, '(The control group improved.) Tj') + line(580, '(The treatment group did not improve.) Tj'))
  add(line(480, '(ABCD) Tj', 70, 'F') + line(400, '(AEBC) Tj', 70, 'F'))
  add(
    [0, 1, 2]
      .map((i) =>
        [50, 198, 405]
          .map((x, k) => line(640 - 30 * i, '(' + ['Left', 'Centre', 'Right'][k] + i + ') Tj', x))
          .join(''),
      )
      .join(''),
  )
  add(
    line(600, '(Dose 7 mg) Tj') +
      line(550, '3 Tr (Dose 90 mg) Tj') +
      line(500, '7 Tr (Dose 80 mg) Tj') +
      line(450, '(Dose 6 mg) Tj'),
  )
  doc.addPage([30000, 30000])
  const mixed = 'q BT /H 16 Tf 1 0 0 1 70 580 Tm 3 Tr (Repeat) Tj 0 Tr 1 0 0 1 70 460 Tm (Repeat) Tj ET Q\n'
  add(mixed + line(380, '/Transparent gs (Zero alpha) Tj') + line(300, '(Visible) Tj'))
  doc
    .getPage(14)
    .node.Resources()!
    .set(PDFName.of('ExtGState'), c.obj({ Transparent: { Type: 'ExtGState', ca: 0, CA: 0 } }))
  const bytes = await doc.save({ useObjectStreams: false, updateFieldAppearances: false })
  return bytes
}
let root: string,
  service: PaperService,
  scope: any = {}
async function invoke(op: string, args: any = {}) {
  return service.invoke(
    { version: 1, requestId: randomUUID(), revision: '', generation: 0, ...scope, op, ...args },
    () => 'study:7',
  )
}
async function ok(op: string, args: any = {}): Promise<any> {
  const r = await invoke(op, args)
  if (!r.ok) throw new Error(op + ' ' + r.error.code)
  return r.result
}
async function open() {
  scope = {}
  const d = await ok('open', await ok('authorize', { entry: 'paper.pdf' }))
  scope = { generation: d.generation, revision: d.revision, handle: d.handle }
}
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'precision-'))
  const library = join(root, 'library')
  await mkdir(library)
  const pdf = await makeDocument()
  await writeFile(join(library, 'paper.pdf'), pdf)
  console.log('input sha256', hash(pdf))
  service = new PaperService({
    library: new LibraryService({ rootDir: library }),
    worker: process.env.PR001_WORKER!,
    root: join(root, 'notes'),
    write: () => {
      throw Error('copy not requested')
    },
  })
  await open()
})
afterAll(async () => {
  service?.revoke()
  if (root) await rm(root, { recursive: true, force: true, maxRetries: 3 })
})
const page = (page0: number, rotation = 0, scale = 1): Promise<Page> => ok('getPage', { page0, rotation, scale })
const range = (b: Block, start: number, end: number, page0 = 0) => ({
  kind: 'range',
  from: { page0, blockId: b.blockId, offset: start },
  to: { page0, blockId: b.blockId, offset: end },
})
const freeze = (...parts: any[]): Promise<Snapshot> => ok('freeze', { parts, separator: '\n' })
const block = (page0: number, b: Block) => ({ kind: 'block', page0, blockId: b.blockId })
const ask = (snapshot: Snapshot, question: string, mode = 'lookup') =>
  ok('ask', { mode, question, source: [snapshot.snapshotId] })
const xOf = (b: Block, i: number) => 10 + 600 * (b.quad[0][0] + (b.quad[1][0] - b.quad[0][0]) * b.breaks[i])

const table = async (page0: number) => {
  const b = (await page(page0)).blocks.find((b) => b.cell)!
  return freeze({ kind: 'table', page0, tableId: b.cell!.tableId })
}
test('QA-01 three non-centred columns, reversible and explicit continuation', async () => {
  const p = await page(11),
    parts = p.blocks.filter((b) => b.text.startsWith('Left'))
  const span = range(parts[0], 0, 5, 11)
  span.to.blockId = parts[2].blockId
  const a = await freeze(span)
  expect(a.raw).toBe('Left0\nLeft1\nLeft2')
  expect((await freeze({ ...span, from: span.to, to: span.from })).raw).toBe(a.raw)
  span.to.blockId = p.blocks.find((b) => b.text === 'Centre2')!.blockId
  expect(await invoke('freeze', { parts: [span], separator: ' ' })).toMatchObject({
    ok: false,
    error: { code: 'AMBIGUOUS' },
  })
  expect((await freeze({ ...span, continueColumns: true })).raw).toContain('Centre1')
})
test('QA-02 invisible and clip-only runs never reach blocks, snapshots, summary or citations', async () => {
  const p = await page(12)
  expect(p.blocks.map((b) => b.text)).toEqual(['Dose 7 mg', 'Dose 6 mg'])
  const a = await freeze(...p.blocks.map((b) => block(12, b)))
  expect(a.raw).toBe('Dose 7 mg\nDose 6 mg')
  expect((await ask(a, 'Dose 7 mg')).facts[0].text).toBe('Dose 7 mg')
  expect((await ask(a, 'Dose 90 mg')).citations).toEqual([])
  const doc = await ok('ask', { source: 'document', mode: 'summary', question: '' })
  expect(JSON.stringify(doc)).not.toMatch(/Dose (90|80) mg/)
  expect(doc.complete).toBe(false)
  expect(doc.coverage[13].reason).toBe('failed')
  expect(doc.coverage[12].read).toHaveLength(2)
})
test('QA-02 repeated identical text and zero alpha, visible location only', async () => {
  const p = await page(14)
  expect(p.blocks.map((b) => b.text)).toEqual(['Repeat', 'Visible'])
  expect(p.blocks[0].quad[0][1]).toBeLessThan(0.56)
  const a = await freeze(block(14, p.blocks[0]))
  expect((await ask(a, 'Repeat')).citations[0].snapshot.fragments[0].quad).toEqual(p.blocks[0].quad)
  expect((await invoke('hit', { page0: 14, u: 0.12, v: 0.7 })).ok).toBe(false)
})
test('G03 G05 original Helvetica advances, split operators, repeated runs, tracking, scale and /Rotate', async () => {
  const p = await page(0)
  const rows = p.blocks.slice(0, 4)
  const expected = [
    [70, 88.88, 107.76, 112.2, 116.64, 121.08, 125.52, 144.4, 163.28],
    [70, 88.88, 92.02, 110.9, 115.34],
    [70, 88.88, 94.52, 113.4, 117.84],
    [70, 89.88, 95.32, 115.2, 119.64],
  ]
  const actual = rows.map((b) => b.breaks.map((_, i) => xOf(b, i)))
  const max = Math.max(...actual.flatMap((a, j) => a.map((x, i) => Math.abs(x - expected[j][i]))))
  console.log('advances', JSON.stringify({ actual, max }))
  expect(max).toBeLessThan(1e-6)
  const a = await freeze(range(rows[0], 2, 6))
  expect(a.raw).toBe('iiii')
  for (const rotation of [0, 90, 180, 270])
    for (const scale of [0.5, 1.25, 2]) {
      const r = await page(0, rotation, scale)
      const [[u, v]] = a.fragments[0].quad
      expect(u).toBeCloseTo((107.76 - 10) / 600, 8)
      // Independent hhea metrics of the bundled LiberationSans regular fallback (-434/2048).
      const x = 97.76,
        y = 720 - (434 / 2048) * 20 - 20
      const [rx, ry] = [
        [y, x],
        [600 - x, y],
        [800 - y, 600 - x],
        [x, 800 - y],
      ][rotation / 90]
      const [aa, bb, cc, dd, ee, ff] = r.transform
      expect(aa * (10 + 600 * u) + cc * (20 + 800 * v) + ee).toBeCloseTo(rx * scale, 5)
      expect(bb * (10 + 600 * u) + dd * (20 + 800 * v) + ff).toBeCloseTo(ry * scale, 5)
      expect((await ok('resolve', { snapshotId: a.snapshotId })).fragments[0].quad).toEqual(a.fragments[0].quad)
    }
  expect((await ok('hit', { page0: 0, u: (108 - 10) / 600, v: 700 / 800 })).offset).toBe(2)
})
test('G02 native Type3 half line, ligature and reopen, no slicing through one physical glyph', async () => {
  const p = await page(10)
  const a = await freeze(range(p.blocks[0], 1, 3, 10))
  expect(a.raw).toBe('二三')
  const b = p.blocks[1]
  expect(b.text).toBe('一fi二三')
  const lig = await freeze(range(b, 1, 3, 10))
  expect(lig.raw).toBe('fi')
  expect(lig.fragments[0].quad[0][0]).toBeCloseTo(80 / 600, 8)
  expect(lig.fragments[0].quad[1][0]).toBeCloseTo(90 / 600, 8)
  expect(await invoke('freeze', { parts: [range(b, 1, 2, 10)], separator: ' ' })).toMatchObject({
    ok: false,
    error: { code: 'AMBIGUOUS' },
  })
  expect((await ok('hit', { page0: 10, u: 60 / 600 + 0.034, v: 465 / 800 })).offset).toBe(1)
  await ok('saveNote', {
    snapshotId: a.snapshotId,
    body: 'half',
    opId: 'record',
    noteId: 'record',
    expectedNoteRev: 0,
  })
  await ok('close')
  await open()
  await ok('listNotes')
  const result = await ok('resolve', { snapshotId: a.snapshotId })
  expect(result.raw).toBe('二三')
  expect(result.fragments[0].quad[0][0]).toBeCloseTo(80 / 600, 8)
  expect(result.fragments[0].quad[1][0]).toBeCloseTo(120 / 600, 8)
  expect((await page(6)).state).toBe('visual')
  expect((await freeze({ kind: 'region', page0: 6, rect: [0.1, 0.1, 0.4, 0.8] })).fragments[0].confidence).toBe(
    'region',
  )
})
test('G06 no grid assertion on crossing glyphs or ambiguous rule', async () => {
  const p = await page(1)
  // The text ends well before the physical cell's right edge.
  const caret = await ok('hit', { page0: 1, u: (247 - 10) / 600, v: (318 - 20) / 800 })
  expect(caret.offset).toBe(4)
  const probe = (x: number) => invoke('hit', { page0: 1, u: (x - 10) / 600, v: 300 / 800 })
  expect(await probe(210)).toMatchObject({ ok: false, error: { code: 'AMBIGUOUS' } })
  expect(await probe(210.3)).toMatchObject({ ok: false, error: { code: 'AMBIGUOUS' } })
  expect(await probe(211)).toMatchObject({
    ok: true,
    result: { blockId: p.blocks.find((b) => b.text === '35.2')!.blockId },
  })
  expect((await page(3)).blocks.some((b) => b.cell)).toBe(false)
})
test('T08 T10 a cropped affirmative cannot reverse a negative, explicit exact search still works', async () => {
  const p = await page(0),
    b = p.blocks.find((b) => b.text.startsWith('Treatment'))!
  const full = await freeze(block(0, b))
  const cropped = await freeze(range(b, b.text.indexOf('improve'), b.text.length))
  expect(cropped.raw).toBe('improve survival.')
  expect((await ask(full, '查找 improve survival')).facts[0].text).toBe(b.text)
  expect((await ask(cropped, 'improve survival')).facts).toEqual([])
  expect((await ask(cropped, '', 'summary')).facts).toEqual([])
  expect((await ask(full, 'Exercise')).facts).toEqual([])
  expect((await ask(full, 'mortality', 'summary')).facts).toEqual([])
  expect((await ask(full, 'survival', 'summary')).facts[0].text).toBe(b.text)
  expect((await ask(full, 'Treatment improved survival')).facts).toEqual([])
  expect((await ask(full, 'improve survival?')).facts).toEqual([])
  expect((await ask(full, 'did not improve survival?')).facts[0].text).toBe(b.text)
  const p9 = await page(9)
  const group = await freeze(block(9, p9.blocks[1]))
  expect((await ask(group, 'control group')).facts).toEqual([])
  expect((await ask(group, 'treatment group')).facts[0].text).toBe(p9.blocks[1].text)
  const p5 = await page(5)
  const continued = await freeze(block(5, p5.blocks[2]))
  expect((await ask(continued, 'improvement')).facts).toEqual([])
  expect((await ask(await freeze(block(5, p5.blocks[0])), 'benefit')).facts[0].text).toContain('no benefit')
})
test('T08 T10 exact table scope and row, opposing order, mixed units, duplicate group, omitted group', async () => {
  const t = await table(1)
  expect((await ask(t, '13 时 Shade 温度是多少？')).facts[0].text).toBe('35.2')
  expect((await ask(t, '13 时 Sun 减去 Shade', 'compare')).facts[0].text).toContain('= 3.8 °C')
  expect((await ask(t, '13 时差值？', 'compare')).facts[0].text).toContain('= −3.8 °C')
  for (const [n, q, m] of [
    [2, '13 时差值', 'compare'],
    [4, '13 时 Shade 温度是多少', 'lookup'],
    [7, '13 时差值', 'compare'],
    [8, '13 时差值', 'compare'],
    [1, '13 时 Shade 差值', 'compare'],
    [1, '14 时差值', 'compare'],
    [1, 'Shade 高于 Sun', 'compare'],
  ] as const) {
    const result = await ask(await table(n), q, m)
    expect.soft(result.facts, n + ' ' + q).toEqual([])
  }
  const only = await freeze(block(1, (await page(1)).blocks.find((b) => b.text === '35.2')!))
  expect((await ask(only, '13 时差值', 'compare')).facts).toEqual([])
})
test('T09 no full coverage on pending or missing page, no leaked quote outside read set', async () => {
  const b = (await page(9)).blocks[0]
  const s = await freeze(block(9, b)),
    allowed = whitelist([s])
  const c = { page0: 9, read: [b.blockId], pending: [] }
  for (const coverage of [[c], [{ ...c, page0: 0, read: [], pending: ['gap'] }], []]) {
    const result = answer(scope.revision, allowed, '', 'summary', coverage, true)
    expect(result.complete).toBe(false)
    if (coverage[0]?.page0 !== 9) expect(result.facts).toEqual([])
  }
  const complete = Array.from({ length: 9 }, (_, page0) => ({
    page0,
    read: [],
    pending: [],
    reason: 'blank' as const,
  }))
  const good = answer(scope.revision, allowed, '', 'summary', [...complete, c], true, 10)
  expect(good.complete).toBe(true)
  expect(good.facts[0].text).toBe(b.text)
  const failed = answer(
    scope.revision,
    allowed,
    '',
    'summary',
    [...complete, { ...c, reason: 'failed' }],
    true,
    10,
  )
  expect(failed.complete).toBe(false)
  expect(failed.facts).toEqual([])
  expect(answer(scope.revision, allowed, '', 'summary', [...complete, c], true, 11).complete).toBe(false)
  const candidate = {
    kind: 'quote' as const,
    text: 'The control group did not improve.',
    ids: [...allowed.keys()],
  }
  expect(verified(candidate, allowed, scope.revision)).toBe(false)
  expect(verified({ ...candidate, text: b.text }, allowed, scope.revision)).toBe(true)
})
