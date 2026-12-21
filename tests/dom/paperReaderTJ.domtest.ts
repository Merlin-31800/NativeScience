import { test, expect, beforeAll, afterAll } from 'vitest'
import { PDFDocument, PDFName } from 'pdf-lib'
import { randomUUID } from 'node:crypto'
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { LibraryService } from '../../src/main/library/LibraryService'
import { PaperService } from '../../src/main/paperReader/service'
import type { Page, Snapshot } from '../../src/shared/paperReader'

let root: string, service: PaperService
let scope = { generation: 0, revision: '' }
const copies: string[] = []
const call = (op: string, args: object = {}) =>
  service.invoke({ op, version: 1, requestId: randomUUID(), ...scope, ...args }, () => 'tj:1')
async function ok(op: string, args: object = {}): Promise<any> {
  const result = await call(op, args)
  if (!result.ok) throw Error(op + ' ' + result.error.code)
  return result.result
}
const render = (page0: number, rotation = 0, scale = 1): Promise<Page> => ok('getPage', { page0, rotation, scale })
const point = (page0: number, x: number) => ({ page0, u: x / 500, v: 257 / 400 })
const block = (page0: number, blockId: string) => ({ kind: 'block', page0, blockId })
const freeze = (parts: object[]): Promise<Snapshot> => ok('freeze', { parts, separator: ' ' })

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'paper-tj-'))
  const rootDir = join(root, 'library')
  await mkdir(rootDir)
  const doc = await PDFDocument.create({ updateMetadata: false })
  const ctx = doc.context
  const font = ctx.register(ctx.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Courier' }))
  // 12pt per glyph. The inline kern shortens the second advance by 1pt.
  // Text occupies [50,97], [113,137] and [154,214]. Only the background changes.
  for (const bg of [0, 1]) {
    const page = doc.addPage([500, 400])
    page.node.set(PDFName.of('Resources'), ctx.obj({ Font: { F: font } }))
    page.node.set(
      PDFName.of('Contents'),
      ctx.register(
        ctx.stream(
          'q ' +
            bg +
            ' g 110 225 30 55 re f Q\n' +
            'BT /F 20 Tf 50 250 Td [(Ea) 50 (st) -800 (42) -850 (Delta)] TJ ET\n',
        ),
      ),
    )
  }
  await writeFile(join(rootDir, 't.pdf'), await doc.save({ useObjectStreams: false }))
  service = new PaperService({
    library: new LibraryService({ rootDir }),
    root: join(root, 'notes'),
    worker: process.env.PR001_WORKER!,
    write: (text) => copies.push(text),
  })
  const { handle, generation, revision } = await ok('open', await ok('authorize', { entry: 't.pdf' }))
  scope = { handle, generation, revision } as typeof scope
})
afterAll(async () => {
  service?.revoke()
  if (root) await rm(root, { recursive: true, force: true, maxRetries: 4 })
})

test.each([0, 1])('TJ item ends exclude inter-item spacing and preserve kerning on page %i', async (page0) => {
  const pg = await render(page0)
  expect(pg.blocks.map((b) => b.text)).toEqual(page0 ? ['East', '42', 'Delta'] : ['East', 'Delta'])
  expect(pg).not.toHaveProperty('omissions')
  expect((await render(page0, 270, 0.15)).blocks).toEqual(pg.blocks)
  for (const [raw, stops] of [
    ['East', [50, 62, 73, 85, 97]],
    ['42', [113, 125, 137]],
    ['Delta', [154, 166, 178, 190, 202, 214]],
  ] as const) {
    if (raw === '42' && !page0) continue
    const b = pg.blocks.find((x) => x.text === raw)!
    const [[l], [r]] = b.quad
    for (const [offset, x] of stops.entries()) {
      expect((l + (r - l) * b.breaks[offset]) * 500).toBeCloseTo(x, 6)
      expect(await ok('hit', point(page0, x + (offset === 0 ? 1 : -1)))).toEqual({
        page0,
        blockId: b.blockId,
        offset,
      })
    }
    const s = await freeze([block(page0, b.blockId)])
    expect(s.fragments[0].frame).not.toHaveProperty('omissions')
    await ok('copy', { snapshotId: s.snapshotId, format: 'raw', userAction: true, opId: randomUUID() })
    expect(copies.at(-1)).toBe(raw)
    const a = await ok('ask', { source: [s.snapshotId], mode: 'lookup', question: raw })
    expect(a.facts[0].references).toEqual([1])
    expect((await ok('resolve', { snapshotId: a.citations[0].snapshot.snapshotId })).fragments).toEqual(
      s.fragments,
    )
  }
  for (const x of [103, 148]) expect((await call('hit', point(page0, x))).ok).toBe(false)
})

test('TJ omission stays explicit in either direction and cannot borrow text from a different page', async () => {
  const p = await render(0)
  expect(await call('hit', point(0, 120))).toMatchObject({ error: { code: 'AMBIGUOUS' } })
  expect(await call('freeze', { parts: [block(0, 'b1')], separator: ' ' })).toMatchObject({
    error: { code: 'NOT_READY' },
  })
  const left = await ok('hit', point(0, 51)),
    right = await ok('hit', point(0, 213))
  for (const [from, to] of [
    [left, right],
    [right, left],
  ]) {
    for (const continueColumns of [false, true]) {
      const s = await freeze([{ kind: 'range', from, to, continueColumns }])
      expect(s.raw).toBe('East〔中间内容已省略〕Delta')
      expect(s.fragments.map((f) => f.text)).toEqual(['East', 'Delta'])
      expect(s.omissions).toEqual([{ beforeFragment: 1 }])
    }
  }
  expect((await freeze([block(0, left.blockId), block(0, right.blockId)])).raw).toBe('East〔中间内容已省略〕Delta')
  expect(
    await call('freeze', { parts: [block(0, right.blockId), block(0, left.blockId)], separator: ' ' }),
  ).toMatchObject({ error: { code: 'AMBIGUOUS' } })
  const snapshots = await Promise.all(p.blocks.map((b) => freeze([block(0, b.blockId)])))
  for (const mode of ['lookup', 'summary']) {
    const denied = await ok('ask', { source: snapshots.map((s) => s.snapshotId), mode, question: '42' })
    expect(denied.citations).toEqual([])
    const answer = await ok('ask', { source: 'document', mode, question: '42' })
    expect(answer.citations.map((c: any) => c.snapshot.fragments[0].frame.page0)).toEqual([1])
  }
})

test('TJ visible middle remains a separate fragment in both directions', async () => {
  await render(1)
  const left = await ok('hit', point(1, 51)),
    right = await ok('hit', point(1, 213))
  for (const [from, to] of [
    [left, right],
    [right, left],
  ]) {
    const s = await freeze([{ kind: 'range', from, to }])
    expect(s.raw).toBe('East 42 Delta')
    expect(s.fragments.map((f) => [f.start, f.end])).toEqual([
      [0, 4],
      [0, 2],
      [0, 5],
    ])
  }
})
