import { test, expect } from 'vitest'
import type { Page, Block, Point, PaperAPI, PaperProgress, PaperRequest } from '../../src/shared/paperReader'
import {
  project,
  invert,
  hit,
  selection,
  trace,
} from '../../src/renderer/src/components/paperReader/geometry'
import { Client } from '../../src/renderer/src/components/paperReader/client'

test('CropBox origin and unit are applied exactly once across zoom, DPR and view rotation', () => {
  const point: Point = [0.25, 0.75]
  const cases = [
    { matrix: [1, 0, 0, -1, -10, 820], pixel: [150, 200] },
    { matrix: [0, 1, 1, 0, -20, -10], pixel: [600, 150] },
    { matrix: [-1, 0, 0, 1, 610, -20], pixel: [450, 600] },
    { matrix: [0, -1, -1, 0, 820, 610], pixel: [200, 450] },
  ]
  for (const [i, c] of cases.entries())
    for (const zoom of [0.5, 1, 1.375, 2])
      for (const dpr of [1, 1.25, 2]) {
        const scale = zoom * dpr * 2
        const width = Math.ceil((i % 2 ? 800 : 600) * scale),
          height = Math.ceil((i % 2 ? 600 : 800) * scale)
        const page = {
          view: [10, 20, 610, 820],
          userUnit: 2,
          width,
          height,
          transform: c.matrix.map((x) => x * scale),
        } as Page
        const expected: Point = [(c.pixel[0] * scale) / width, (c.pixel[1] * scale) / height]
        expect(project(page, point)).toEqual(expected)
        const [x, y] = invert(page, expected)
        expect(x).toBeCloseTo(0.25, 8)
        expect(y).toBeCloseTo(0.75, 8)
      }
})
test('Only a confirmed same-page edge may span locked columns in provisional paint', () => {
  const page = {
    view: [0, 0, 600, 800],
    page0: 6,
    state: 'mixed',
    omissionLinks: [{ fromBlockId: 'a', toBlockId: 'b' }],
    blocks: [0.1, 0.6].map((x, i) => ({
      blockId: i ? 'b' : 'a',
      column: i + 1,
      text: i ? 'cd' : 'ab',
      breaks: [0, 0.5, 1],
      quad: [
        [x, 0.3],
        [x + 0.2, 0.3],
        [x + 0.2, 0.4],
        [x, 0.4],
      ],
    })),
  } as Page
  const left = hit(page, [0.2, 0.35])!
  const right = hit(page, [0.7, 0.35])!
  for (const [a, b] of [
    [left, right],
    [right, left],
  ]) {
    for (const columns of [false, true]) {
      expect(selection(a, b, columns, false)).toEqual([
        {
          kind: 'range',
          from: { page0: 6, blockId: a.block.blockId, offset: 1 },
          to: { page0: 6, blockId: b.block.blockId, offset: 1 },
          continueColumns: columns,
          margins: false,
        },
      ])
      expect(trace([page], a, b, columns, false)[6]).toHaveLength(2)
    }
    for (const changed of [{ ...b, links: undefined }, { ...b, links: page.omissionLinks?.slice() }])
      expect(() => selection(a, changed, false, false)).toThrow('重新选择')
    expect(() => selection(a, { ...b, page0: 7 }, false, false)).toThrow('锁定')
    expect(trace([page], { ...a, links: undefined }, { ...b, links: undefined }, false, false)).toEqual({})
  }
})
test('Reject table rules and overlapping text, distinguish locked and explicit continuation', () => {
  const block = {
    blockId: 'a',
    quad: [
      [0.1, 0.2],
      [0.5, 0.2],
      [0.5, 0.3],
      [0.1, 0.3],
    ],
    text: 'Mi',
    column: 1,
    breaks: [0, 0.82, 1],
  } as Block
  const p = { view: [0, 0, 600, 800], blocks: [block], page0: 0 } as Page
  const start = hit(p, [0.42, 0.25])!
  expect(start.offset).toBe(1)
  expect(hit({ ...p, blocks: [block, { ...block, blockId: 'overlap' }] }, [0.42, 0.25])).toBeUndefined()
  const cell = { ...block, cell: { tableId: 'grid', row: 0, col: 0 } } as Block
  expect(hit({ ...p, blocks: [cell] }, [0.10075, 0.25])).toBeUndefined()
  expect(hit({ ...p, blocks: [cell] }, [0.102, 0.25])?.block.blockId).toBe('a')
  const end = { block: { ...block, blockId: 'b', column: 2 }, page0: 0, offset: 2 }
  expect(selection(start, end, false, false)[0]).toMatchObject({ continueColumns: false })
  expect(selection(start, end, true, false)[0]).toMatchObject({
    continueColumns: true,
    to: { blockId: 'b', offset: 2 },
  })
})
test('IPC fault injection: scope, monotone progress, aborted late response and close', async () => {
  let progress!: (p: PaperProgress) => void,
    resolve!: Function,
    removed = 0
  const calls: PaperRequest[] = []
  const api = {
    onProgress: (fn: typeof progress) => {
      progress = fn
      return () => removed++
    },
    invoke: async (r: PaperRequest) => {
      calls.push(r)
      if (r.op === 'ask') return new Promise((res) => (resolve = res))
      if (r.op === 'listNotes') return { ...r, revision: 'other', ok: true, result: { notes: [] } }
      return {
        ...r,
        ok: true,
        result:
          r.op === 'authorize'
            ? { grant: 'g' }
            : r.op === 'open'
              ? { handle: 'h', generation: 41, revision: 'rev' }
              : {},
      }
    },
  } as PaperAPI
  const c = new Client(api, () => {})
  await c.open('paper.pdf')
  const job = new AbortController(),
    seen: number[] = []
  const reply = c.run('ask', { mode: 'summary', source: 'document', question: '' }, job.signal, (e) =>
    seen.push(e.done),
  )
  const r = calls[2]
  expect(r).toMatchObject({ generation: 41, revision: 'rev', handle: 'h' })
  for (const done of [2, 1, 2, 3]) progress({ ...r, done, total: 5 })
  progress({ ...r, done: 4, total: 5, generation: 40 })
  expect(seen).toEqual([2, 3])
  job.abort()
  resolve({ ...r, ok: true, result: {} })
  await expect(reply).rejects.toMatchObject({ code: 'CANCELLED' })
  expect(calls[3]).toMatchObject({ op: 'cancel', target: r.requestId, generation: 41 })
  await expect(c.run('listNotes', {})).rejects.toMatchObject({ code: 'INVALID' })
  c.close()
  c.close()
  expect(removed).toBe(1)
  expect(calls.filter((x) => x.op === 'close')).toHaveLength(1)
  expect(new Set(calls.map((x) => x.requestId)).size).toBe(calls.length)
})
