// Offline Word tool -> real storage -> OOXML -> cold parser. No UI or provider.
import { beforeAll, afterAll, it, expect, vi } from 'vitest'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join, resolve, posix } from 'node:path'
import JSZip from 'jszip'
import { DOMParser } from '@xmldom/xmldom'
import { ToolRegistry } from '../../../../src/main/agent/tools/ToolRegistry'
import { wordTools, closeHeadlessSessions } from '../../../../src/main/agent/tools/wordTools'
import { docxCreateTool } from '../../../../src/main/agent/tools/docxTools'
import { DocxStorage } from '../../../../src/main/docx/storage'
import { setDesktopCapabilities } from '../../../../src/main/agent/runtime/desktopCapabilities'
import { applyImageWrap, parseDocx } from '@genoffice/docx-engine'
import {
  pictureNode,
  resolveFloat,
} from '../../../../src/renderer/src/components/word/ai/floating-ops'
import pictures from '../picturedesk/cases.cjs'

const dir = resolve('.tmp/wpinsert')
mkdirSync(dir, { recursive: true })
const root = mkdtempSync(join(dir, 'run-'))
const seed = join(root, 'seed.docx')
const registry = new ToolRegistry()
const saved = [],
  reports = []
const blockedFetch = vi.fn(() => {
  throw Error('Offline')
})
const storage = new DocxStorage({
  library: root,
  recovery: root,
  scope: () => ({ workspaceId: 'test', root }),
  owns: () => false,
  pick: async () => null,
  saved: (file, source) => saved.push([file, source]),
})
const call = (name, filePath, args) =>
  registry.executeTool(
    name,
    { filePath, ...args },
    { workspaceRoot: root, sessionId: 'test', toolCallId: randomUUID() },
  )
const xml = async (z, name) =>
  new DOMParser().parseFromString(await z.file(name).async('string'), 'application/xml')
const all = (e, tag) => Array.from(e.getElementsByTagName(tag))
const one = (e, tag) => {
  const items = all(e, tag)
  expect(items.length, tag).toBe(1)
  return items[0]
}
beforeAll(async () => {
  vi.stubGlobal('fetch', blockedFetch)
  for (const t of [...wordTools, docxCreateTool]) registry.registerTool(t)
  setDesktopCapabilities({
    isDocsEditorReady: () => false,
    notifyFocusWordDoc: () => {},
    runDocsCommandForPath: (cmd, file, payload, ctx) => {
      if (payload.sessionId !== ctx.sessionId || payload.requestId !== ctx.toolCallId)
        throw Error('GRANT_DENIED')
      return storage.tool(cmd, file, payload)
    },
  })
  const r = await call('docx_create', seed, {
    content: '<p>方法</p><p><strong>结果</strong></p><p>图 1</p>',
  })
  expect(r.error).toBeUndefined()
})
afterAll(() => {
  setDesktopCapabilities()
  closeHeadlessSessions()
  vi.unstubAllGlobals()
  writeFileSync(join(root, 'report.json'), JSON.stringify(reports, null, 2))
  console.log('Evidence', root)
  expect(blockedFetch).not.toHaveBeenCalled()
})

const variants = {
  square: ['wrapSquare', 'square-left'],
  tight: ['wrapTight', 'tight-left'],
  through: ['wrapThrough', 'through-left'],
  topAndBottom: ['wrapTopAndBottom', 'topBottom'],
  behind: ['wrapNone', 'behind'],
  inFront: ['wrapNone', 'front'],
}
const anchors = ['paragraph', 'page', 'margin']
const args = { afterBlockIndex: 1, width: '320px', url: pictures[0].args.url, altText: '图 1 & 2' }
const offsets = { x: '24px', y: '12px' }
const schema = wordTools.find((t) => t.name === 'docx_insert_picture').parametersJsonSchema
it('declares all floating modes and anchors on the registered tool', () => {
  const props = schema.properties.float.properties
  expect(props.wrap.enum).toEqual(Object.keys(variants))
  expect(props.anchor.enum).toEqual(anchors)
})
it('keeps both axes in the same coordinate space before save', () => {
  for (const anchor of anchors) {
    const { float } = resolveFloat({ ...offsets, anchor, wrap: 'inFront' })
    const { node } = pictureNode({
      float,
      altText: args.altText,
      mime: 'image/png',
      base64: pictures[1].png.toString('base64'),
      naturalWidth: 800,
      naturalHeight: 400,
    })
    const rel = anchor === 'paragraph' ? undefined : anchor
    expect([node.attrs.imageRelH, node.attrs.imageRelV]).toEqual([rel, rel])
    expect(node.attrs.imageAlt).toBe(args.altText)
    expect(node.attrs.genImage.posOffsetEmu.relativeTo).toBe(rel)
  }
})
for (const [wrap, anchor] of [
  ['inline', null],
  ...Object.keys(variants).flatMap((w) => anchors.map((a) => [w, a])),
]) {
  const id = anchor ? wrap + '-' + anchor : wrap
  it(id, async () => {
    const file = join(root, id + '.docx')
    copyFileSync(seed, file)
    const count = saved.length
    const start = performance.now()
    const r = await call('docx_insert_picture', file, {
      ...args,
      ...(anchor && { float: { ...offsets, anchor, wrap } }),
    })
    const ms = performance.now() - start
    expect(r.error).toBeUndefined()
    expect(r.output).toBe('applied')
    expect(saved.slice(count)).toEqual([[file, 'tool']])
    const buf = readFileSync(file)
    const z = await JSZip.loadAsync(buf, { checkCRC32: true })
    const d = await xml(z, 'word/document.xml')
    const ps = all(d, 'w:p')
    expect(
      ps.map((p) =>
        all(p, 'w:t')
          .map((n) => n.textContent)
          .join(''),
      ),
    ).toEqual(['方法', '结果', '', '图 1'])
    one(ps[1], 'w:b')
    one(ps[2], 'w:drawing')
    const frame = one(one(d, 'w:drawing'), anchor ? 'wp:anchor' : 'wp:inline')
    expect(one(frame, 'wp:docPr').getAttribute('descr')).toBe(args.altText)
    const extent = one(frame, 'wp:extent')
    expect(+extent.getAttribute('cx')).toBe(320 * 9525)
    expect(+extent.getAttribute('cy')).toBe(160 * 9525)
    const key = one(frame, 'a:blip').getAttribute('r:embed')
    const relationships = await xml(z, 'word/_rels/document.xml.rels')
    const rel = all(relationships, 'Relationship').filter((n) => n.getAttribute('Id') === key)
    expect(rel.length).toBe(1)
    expect(rel[0].getAttribute('TargetMode')).not.toBe('External')
    const target = posix.resolve('/word', rel[0].getAttribute('Target')).slice(1)
    expect(await z.file(target).async('nodebuffer')).toEqual(pictures[1].png)
    if (anchor) {
      expect(frame.getAttribute('behindDoc')).toBe(wrap === 'behind' ? '1' : '0')
      const mode = one(frame, 'wp:' + variants[wrap][0])
      if (wrap === 'tight' || wrap === 'through') {
        expect(mode.getAttribute('wrapText')).toBe('bothSides')
        const polygon = one(mode, 'wp:wrapPolygon')
        const path = [one(polygon, 'wp:start'), ...all(polygon, 'wp:lineTo')]
        expect(path.map((p) => [+p.getAttribute('x'), +p.getAttribute('y')])).toEqual([
          [0, 0],
          [0, 21600],
          [21600, 21600],
          [21600, 0],
          [0, 0],
        ])
      }
      for (const [axis, px] of [
        ['H', 24],
        ['V', 12],
      ]) {
        const pos = one(frame, 'wp:position' + axis)
        const origin = anchor === 'paragraph' && axis === 'H' ? 'column' : anchor
        expect(pos.getAttribute('relativeFrom')).toBe(origin)
        expect(+one(pos, 'wp:posOffset').textContent).toBe(px * 9525)
      }
    }
    const parsed = await parseDocx(buf)
    const block = parsed.blocks.find((b) => b.type === 'image')
    expect(block).toBeDefined()
    expect(block.imageWrap).toBe(variants[wrap]?.[1])
    expect([block.imageWidthPx, block.imageHeightPx]).toEqual([320, 160])
    if (anchor) {
      expect([block.imageOffsetXEmu, block.imageOffsetYEmu]).toEqual([24 * 9525, 12 * 9525])
      const rel = anchor === 'paragraph' ? undefined : anchor
      expect([block.imageRelH, block.imageRelV]).toEqual([rel, rel])
    }
    reports.push({ id, ms, parsed: block.imageWrap ?? 'inline' })
  })
}
for (const [id, change, reason] of [
  ['invalid-wrap', { float: { ...offsets, wrap: 'circle' } }, 'INVALID_INPUT'],
  ['invalid-anchor', { float: { ...offsets, wrap: 'through', anchor: 'sheet' } }, 'INVALID_INPUT'],
  ['missing-y', { float: { x: '5cm', wrap: 'through' } }, 'INVALID_INPUT'],
  ['remote-image', { url: 'https://fixture.invalid/photo.png' }, 'GRANT_DENIED'],
]) {
  it(id + ' never writes', async () => {
    const file = join(root, id + '.docx')
    copyFileSync(seed, file)
    const count = saved.length
    const r = await call('docx_insert_picture', file, { ...args, ...change })
    expect(r.isError).toBe(true)
    expect(r.error).toContain(reason)
    expect(saved.length).toBe(count)
    expect(readFileSync(file)).toEqual(readFileSync(seed))
    reports.push({ id, reason })
  })
}

it('preserves an edited non-rectangular path across side, offset and contour changes', () => {
  const poly =
    '<wp:wrapPolygon edited="1"><wp:start x="100" y="40"/>' +
    '<wp:lineTo x="7000" y="21600"/><wp:lineTo x="21400" y="0"/>' +
    '<wp:lineTo x="100" y="40"/></wp:wrapPolygon>'
  const custom = '<wp:wrapTight wrapText="largest">' + poly + '</wp:wrapTight>'
  const src =
    '<wp:anchor behindDoc="0"><wp:extent cx="42" cy="21"/>' +
    custom +
    '<wp:docPr id="4" name="diagram"/></wp:anchor>'
  const right = applyImageWrap(src, 'tight-right')
  expect(right).toContain(custom)
  expect(right).toContain('<wp:align>right</wp:align>')
  const moved = applyImageWrap(right, 'through-left', { x: 3000, y: 0 })
  expect(moved).toContain(custom.replaceAll('wrapTight', 'wrapThrough'))
  expect(moved).not.toContain('wrapTight')
  const inline = applyImageWrap(moved, null)
  expect(inline).toContain('<wp:inline')
  expect(inline).not.toMatch(/wrapPolygon|wrapThrough|wp:position/)
})
