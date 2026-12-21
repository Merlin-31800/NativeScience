import { test, expect, beforeAll, afterAll } from 'vitest'
import { PDFDocument, PDFName } from 'pdf-lib'
import { randomUUID } from 'node:crypto'
import { mkdtemp, writeFile, mkdir, rm, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { LibraryService } from '../../src/main/library/LibraryService'
import { PaperService } from '../../src/main/paperReader/service'
import type { Page, Snapshot } from '../../src/shared/paperReader'

let root: string, service: PaperService
let scope: { generation: number; revision: string; handle?: string } = { generation: 0, revision: '' }
const copies: string[] = []
const call = (op: string, args: object = {}) =>
  service.invoke({ version: 1, op, requestId: randomUUID(), ...scope, ...args }, () => 'gap:1')
async function ok(op: string, args: object = {}): Promise<any> {
  const r = await call(op, args)
  if (!r.ok) throw Error(op + ' ' + r.error.code)
  return r.result
}
const mark = '〔中间内容已省略〕'
const get = (page0: number, scale = 1, rotation = 0): Promise<Page> => ok('getPage', { page0, scale, rotation })
const at = (page0: number, blockId: string, offset: number) => ({ page0, blockId, offset })
const span = (from: ReturnType<typeof at>, to: ReturnType<typeof at>, continueColumns = false) => ({
  parts: [{ kind: 'range', from, to, continueColumns }],
  separator: ' ',
})
const freeze = (...args: Parameters<typeof span>): Promise<Snapshot> => ok('freeze', span(...args))
const range = (pg: Page, start = 0, end = 4) =>
  [at(pg.page0, pg.blocks[0].blockId, start), at(pg.page0, pg.blocks.at(-1)!.blockId, end)] as const
async function open() {
  scope = { generation: 0, revision: '' }
  const { generation, revision, handle } = await ok('open', await ok('authorize', { entry: 'g.pdf' }))
  scope = { generation, revision, handle }
}
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'gap-'))
  const rootDir = join(root, 'library')
  await mkdir(rootDir)
  const doc = await PDFDocument.create({ updateMetadata: false }),
    ctx = doc.context
  const font = ctx.register(ctx.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Courier' }))
  const row = (s: string, x = 40, y = 250) => 'BT /F 20 Tf ' + x + ' ' + y + ' Td ' + s + ' ET\n'
  const mask = 'q 0 g 102 225 28 60 re f Q\n',
    gap = row('[(East) -800 (42) -800 (West)] TJ')
  const multi =
    mask + 'q 0 g 206 225 28 60 re f Q\n' + row('[(East) -800 (42) -800 (Lake) -800 (53) -800 (West)] TJ')
  const pages = [
    multi,
    gap,
    row('(East) Tj') + row('(West) Tj', 300),
    mask + gap + '100 210 m 100 290 l S\n',
    'q 0 g 102 225 14 60 re f Q\n' + gap,
    row('(East) Tj 3 Tr (42) Tj 0 Tr (West) Tj'),
    mask + gap + row('(Other) Tj', 96),
    row('(East) Tj') + 'q ' + row('3 Tr (42) Tj', 104) + 'Q ' + row('(West) Tj', 300),
    row('(East) Tj 1 g (not visible) Tj 0 g (West) Tj'),
    mask + gap + row('(Below) Tj', 40, 100),
  ]
  for (const s of pages) {
    const pg = doc.addPage([500, 400])
    pg.node.set(PDFName.of('Resources'), ctx.obj({ Font: { F: font } }))
    pg.node.set(PDFName.of('Contents'), ctx.register(ctx.stream(s)))
  }
  await writeFile(join(rootDir, 'g.pdf'), await doc.save({ useObjectStreams: false }))
  service = new PaperService({
    library: new LibraryService({ rootDir }),
    root: join(root, 'notes'),
    worker: process.env.PR001_WORKER!,
    write: (t) => copies.push(t),
  })
  await open()
})
afterAll(async () => {
  service?.revoke()
  if (root) await rm(root, { force: true, recursive: true, maxRetries: 4 })
})

test('only verified ordered edges are returned; partial ranges and reversed drags preserve independent anchors', async () => {
  const pg = await get(0)
  expect(pg.blocks.map((b) => b.text)).toEqual(['East', 'Lake', 'West'])
  const [a, b, c] = pg.blocks
  expect(pg.omissionLinks).toEqual([
    { fromBlockId: a.blockId, toBlockId: b.blockId },
    { fromBlockId: b.blockId, toBlockId: c.blockId },
  ])
  expect((await get(0, 0.15, 270)).omissionLinks).toEqual(pg.omissionLinks)
  expect(pg).not.toHaveProperty('omissions')
  const [l, r] = range(pg, 1, 3)
  for (const [from, to] of [
    [l, r],
    [r, l],
  ])
    for (const cont of [true, false]) {
      const s = await freeze(from, to, cont)
      expect(s.omissions).toEqual([{ beforeFragment: 1 }, { beforeFragment: 2 }])
      expect(s.raw).toBe(['ast', 'Lake', 'Wes'].join(mark))
      expect(s.joined).toBe(s.raw)
      expect(s.fragments.map((f) => [f.text, f.start, f.end])).toEqual([
        ['ast', 1, 4],
        ['Lake', 0, 4],
        ['Wes', 0, 3],
      ])
      expect(s.fragments.map((f) => f.frame)).toEqual(
        s.fragments.map(() => expect.not.objectContaining({ omissionLinks: expect.anything() })),
      )
      expect(s.fragments[0].quad[0][0]).toBeCloseTo(52 / 500, 8)
      expect(s.fragments[2].quad[2][0]).toBeCloseTo(284 / 500, 8)
    }
  const single = await freeze(l, at(0, a.blockId, 4))
  expect(single.raw).toBe('ast')
  expect(single.omissions).toBeUndefined()
  expect((await freeze(at(0, a.blockId, 4), at(0, b.blockId, 3))).raw).toBe('Lak')
  const later = await ok('freeze', {
    parts: [{ kind: 'block', page0: 0, blockId: a.blockId }, ...span(at(0, b.blockId, 0), r).parts],
    separator: ' ',
  })
  expect(later.omissions).toEqual([{ beforeFragment: 1 }, { beforeFragment: 2 }])
})

test('full visibility never inserts a marker; lock is separate from uncertain geometry', async () => {
  const clean = await get(1)
  expect(clean.omissionLinks).toBeUndefined()
  const full = await freeze(...range(clean))
  expect(full.raw).toBe('East 42 West')
  expect(full.omissions).toBeUndefined()
  const cols = await get(2)
  expect(cols.omissionLinks).toBeUndefined()
  expect(await call('freeze', span(...range(cols)))).toMatchObject({
    error: { code: 'AMBIGUOUS', message: '已锁定起始栏，请开启续栏再选' },
  })
  expect((await freeze(...range(cols), true)).raw).toBe('East West')
})

test.each([3, 4, 6, 7])(
  'ambiguous or partial paint on page %i cannot be authorized by force or by mutating responses',
  async (page0) => {
    const pg = await get(page0)
    expect(pg.omissionLinks).toBeUndefined()
    const a = pg.blocks.find((b) => b.text === 'East')!,
      z = pg.blocks.find((b) => b.text === 'West')!
    const left = at(page0, a.blockId, 0),
      right = at(page0, z.blockId, 4)
    const fake = [{ fromBlockId: a.blockId, toBlockId: z.blockId }]
    pg.omissionLinks = fake
    a.text = 'forged'
    expect(await call('freeze', { ...span(left, right, true), omissionLinks: fake })).toMatchObject({
      error: { code: 'INVALID' },
    })
    for (const cont of [true, false])
      expect(await call('freeze', span(left, right, cont))).toMatchObject({
        error: { code: 'AMBIGUOUS', message: '无法唯一定位，请手动框选或重绑' },
      })
    expect((await get(page0)).blocks[0].text).toBe('East')
  },
)

test.each([5, 8])(
  'nonpainting or zero-contrast inline operators on page %i expose neither text nor hidden offset',
  async (n) => {
    const pg = await get(n)
    expect(pg.omissionLinks).toHaveLength(1)
    expect(pg.blocks.map((b) => b.text)).toEqual(['East', 'West'])
    expect((await freeze(...range(pg))).raw).toBe('East' + mark + 'West')
    expect(pg.blocks[1].blockId).not.toMatch(/\.\d+$/)
  },
)

test('a link does not sweep in other rows sorted between its endpoints', async () => {
  const pg = await get(9)
  const a = pg.blocks.find((b) => b.text === 'East')!,
    z = pg.blocks.find((b) => b.text === 'West')!
  expect((await freeze(at(9, a.blockId, 0), at(9, z.blockId, 4))).raw).toBe('East' + mark + 'West')
})

test('gap-aware copy, fragment-only QA, note journal and reopen', async () => {
  const pg = await get(0),
    s = await freeze(...range(pg))
  const snapshotId = s.snapshotId
  const copy = () => ok('copy', { opId: randomUUID(), userAction: true, snapshotId, format: 'raw' })
  await copy()
  expect(copies.at(-1)).toBe('East' + mark + 'Lake' + mark + 'West')
  for (const question of ['East Lake', 'EastLake', '42', '53', mark, 'difference'])
    for (const mode of ['lookup', 'summary']) {
      const r = await ok('ask', { source: [snapshotId], question, mode })
      expect(r.facts).toEqual([])
      expect(r.citations).toEqual([])
    }
  const r = await ok('ask', { source: [snapshotId], question: '', mode: 'summary' })
  expect(r.facts.map((f: any) => f.text)).toEqual(['East', 'Lake', 'West'])
  for (const [i, c] of r.citations.entries()) {
    expect(c.number).toBe(i + 1)
    const j = await ok('resolve', { snapshotId: c.snapshot.snapshotId })
    expect(j.omissions).toBeUndefined()
    expect(j.fragments).toEqual([{ ...s.fragments[i], separator: '' }])
  }
  await ok('saveNote', { snapshotId, noteId: 'annot', expectedNoteRev: 0, opId: randomUUID(), body: 'review' })
  await ok('close')
  await open()
  const note = (await ok('listNotes', {})).notes[0]
  expect(note.snapshot.raw).toBe(s.raw)
  expect(note.snapshot.omissions).toEqual(s.omissions)
  expect((await ok('resolve', { snapshotId })).fragments).toEqual(s.fragments)
  await copy()
  expect(copies.at(-1)).toBe(s.raw)
  const dir = join(root, 'notes')
  const files = (await readdir(dir, { recursive: true })).filter((n) => n.endsWith('.snapshot'))
  expect(files.length).toBe(1)
  const serialized = JSON.parse(await readFile(join(dir, files[0]), 'utf8'))
  expect(serialized.fragments.map((f: any) => f.text)).toEqual(['East', 'Lake', 'West'])
})
