// Only the parent supplies a validated path. No renderer IPC or inherited provider configuration.
import { createRequire } from 'node:module'
import { dirname, join, sep } from 'node:path'
import { inflateSync } from 'node:zlib'
import { PDFDocument, PDFName, PDFRawStream } from 'pdf-lib'
import type { PDFDocumentProxy } from 'pdfjs-dist/types/src/display/api'
import type { Box, Frame } from '../../shared/paperReader'
import type { ParsedPage } from './selection'
import { fail, Fault, hash, parser, layout } from './common'
import { verifyInk } from './ink'
import { nativeLines, layoutPage } from './layout'
import { Socket } from 'node:net'
import { open, stat } from 'node:fs/promises'
globalThis.fetch = async () => fail('DENIED')
Socket.prototype.connect = () => fail('DENIED')
const req = createRequire(import.meta.url)
let pdf: PDFDocumentProxy,
  frames: Frame[],
  extract = false
export type Work =
  | { kind: 'open'; path: string; stamp: string; password?: string }
  | { kind: 'page'; page0: number; scale: number; rotation: number }
export type Opened = {
  pages: number
  extract: boolean
  protected: boolean
  sha256: string
  layout: string
}
function box({ x, y, width, height }: { x: number; y: number; width: number; height: number }): Box {
  return [x, y, x + width, y + height]
}
async function load(input: Extract<Work, { kind: 'open' }>): Promise<Opened> {
  const file = await open(input.path, 'r').catch(() => fail('DENIED'))
  const data = await (async () => {
    try {
      const info = await file.stat({ bigint: true })
      const stamp = [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join('.')
      if (input.stamp !== stamp || info.nlink !== 1n || !info.isFile()) fail('CHANGED')
      if (info.size > 134217728n) fail('LIMIT')
      const bytes = Buffer.alloc(Number(info.size))
      if ((await file.read(bytes, 0, bytes.length, 0)).bytesRead !== bytes.length) fail('CHANGED')
      if ((await stat(input.path, { bigint: true })).ino !== info.ino) fail('CHANGED')
      return bytes
    } finally {
      await file.close()
    }
  })()
  if (!/^%PDF-[12]\.\d/.test(data.subarray(0, 12).toString('latin1')) || !data.subarray(-2048).includes('%%EOF'))
    fail('DAMAGED')
  const sha256 = hash(data)
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  if (pdfjs.version !== parser) fail('UNSUPPORTED')
  const root = dirname(req.resolve('pdfjs-dist/package.json'))
  const meta = await PDFDocument.load(data, {
    ignoreEncryption: true,
    updateMetadata: false,
    throwOnInvalidObject: true,
  })
  const objects = meta.context.enumerateIndirectObjects()
  if (objects.length > 150000) fail('LIMIT')
  let expanded = 0
  for (const [, obj] of objects) {
    if (!(obj instanceof PDFRawStream)) continue
    if (String(obj.dict.get(PDFName.of('Subtype'))) === '/Image') {
      const w = Number(obj.dict.lookup(PDFName.of('Width'))),
        h = Number(obj.dict.lookup(PDFName.of('Height')))
      if (!(w > 0 && h > 0 && w * h <= 16000000)) fail('LIMIT')
    }
    if (!meta.isEncrypted && String(obj.dict.get(PDFName.of('Filter'))) === '/FlateDecode') {
      expanded += inflateSync(obj.contents, {
        maxOutputLength: 67108864,
      }).length
      if (expanded > 268435456) fail('LIMIT')
    }
  }
  const pages = meta.getPageCount()
  if (!pages || pages > 2000) fail('LIMIT')
  const task = pdfjs.getDocument({
    data: new Uint8Array(data),
    password: input.password,
    stopAtErrors: true,
    isEvalSupported: false,
    enableXfa: false,
    useWorkerFetch: false,
    disableAutoFetch: true,
    useSystemFonts: false,
    disableFontFace: true,
    maxImageSize: 16000000,
    verbosity: 0,
    cMapUrl: join(root, 'cmaps') + sep,
    cMapPacked: true,
    standardFontDataUrl: join(root, 'standard_fonts') + sep,
  })
  pdf = await task.promise
  if (pdf.numPages !== pages) fail('DAMAGED')
  const permissions = await pdf.getPermissions()
  const protectedDoc = meta.isEncrypted || permissions !== null
  extract = !protectedDoc || !!permissions?.includes(pdfjs.PermissionFlag.COPY)
  const labels = await pdf.getPageLabels()
  frames = []
  const seen = new Set<string>()
  for (let page0 = 0; page0 < pages; page0++) {
    const p = await pdf.getPage(page0 + 1),
      raw = meta.getPage(page0)
    if (!p.ref || seen.has(raw.ref.toString()) || raw.ref.objectNumber !== p.ref.num) fail('DAMAGED')
    seen.add(raw.ref.toString())
    let depth = 0,
      parent = raw.node.Parent()
    while (parent) {
      if (++depth > 64) fail('LIMIT')
      parent = parent.Parent()
    }
    const mediaBox = box(raw.getMediaBox()),
      cropBox = box(raw.getCropBox()),
      view = p.view as Box
    for (const [l, b, r, t] of [mediaBox, cropBox, view])
      if (![l, b, r, t].every(Number.isFinite) || l >= r || b >= t) fail('DAMAGED')
    if (!(p.userUnit > 0 && p.userUnit <= 75000)) fail('LIMIT')
    frames.push({
      page0,
      mediaBox,
      cropBox,
      view,
      userUnit: p.userUnit,
      rotate: p.rotate,
      label: extract ? (labels?.[page0]?.slice(0, 64) ?? String(page0 + 1)) : String(page0 + 1),
    })
  }
  return { pages, protected: protectedDoc, extract, sha256, layout }
}
async function render(input: Extract<Work, { kind: 'page' }>): Promise<ParsedPage> {
  const { page0, scale, rotation } = input,
    frame = frames[page0]
  if (!frame) fail('BAD_PAGE')
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const page = await pdf.getPage(page0 + 1)
  const viewport = page.getViewport({
    scale,
    rotation: (rotation + page.rotate) % 360,
  })
  const width = Math.ceil(viewport.width),
    height = Math.ceil(viewport.height)
  if (!(width > 0 && height > 0 && width * height <= 12000000 && Math.max(width, height) <= 12000)) fail('LIMIT')
  const factory = pdf.canvasFactory as {
    create(
      w: number,
      h: number,
    ): {
      canvas: import('@napi-rs/canvas').Canvas
      context: CanvasRenderingContext2D
    }
    destroy(surface: unknown): void
  }
  const surface = factory.create(width, height)
  try {
    const ops = await page.getOperatorList({
      annotationMode: pdfjs.AnnotationMode.DISABLE,
    })
    if (ops.fnArray.length > 150000) fail('LIMIT')
    await page.render({
      canvasContext: surface.context,
      viewport,
      annotationMode: pdfjs.AnnotationMode.DISABLE,
    }).promise
    const png = surface.canvas.toBuffer('image/png')
    if (png.length > 24000000) fail('LIMIT')
    const base = {
      ...frame,
      width,
      height,
      png,
      transform: viewport.transform,
    }
    if (!extract) return { ...base, state: 'restricted', blocks: [] }
    const text = await page.getTextContent({ disableNormalization: true })
    const native = nativeLines(frame, text, ops, pdfjs.OPS)
    if (native.lines.length)
      await verifyInk(page, pdf, ops, pdfjs.OPS, pdfjs.AnnotationMode.DISABLE, native, factory)
    const { blocks, uncertain, omissionLinks } = layoutPage(frame, text, ops, pdfjs.OPS, native)
    const blank =
      !ops.fnArray.length &&
      !text.items.length &&
      surface.context.getImageData(0, 0, width, height).data.every((v) => v === 255)
    const hasNative = blocks.some((b) => b.text)
    const visual =
      uncertain ||
      blocks.some((b) => b.kind === 'figure') ||
      ops.fnArray.some((f) => [pdfjs.OPS.fill, pdfjs.OPS.eoFill, pdfjs.OPS.shadingFill].includes(f))
    return {
      ...base,
      blocks,
      ...(omissionLinks.length ? { omissionLinks } : {}),
      omissions: native.omissions,
      state: blank ? 'blank' : !hasNative ? 'visual' : visual ? 'mixed' : 'ready',
    }
  } finally {
    factory.destroy(surface)
    page.cleanup()
  }
}
process.on('disconnect', () => process.exit(0))
process.on('message', async (input: Work) => {
  try {
    const value = input.kind === 'open' ? await load(input) : await render(input)
    if (process.memoryUsage().rss > 512 * 1024 * 1024) fail('LIMIT')
    process.send?.({ value })
  } catch (error) {
    const e = error as Error & { code?: number }
    process.send?.({
      code:
        error instanceof Fault
          ? error.code
          : e.name === 'PasswordException'
            ? e.code === 1
              ? 'PASSWORD'
              : 'BAD_PASSWORD'
            : input.kind === 'open'
              ? 'DAMAGED'
              : 'BAD_PAGE',
    })
  }
})
