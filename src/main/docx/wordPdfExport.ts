import { BrowserWindow } from 'electron'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { lstat } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PDFDocument } from 'pdf-lib'
import { projectLayout } from '../../shared/wordPdfLayout'
import type { ActivateRequest } from '../../shared/docxWriting'
import {
  assertVersion,
  digest,
  disk,
  fail,
  key,
  parentId,
  replaceVerified,
  within,
} from './atomic-write'
import { runDocsCommandForPath } from './docsBridge'
import { ownerForPath } from './storage'

type ExportRequest = {
  workspaceRoot: string
  sessionId: string
  requestId: string
  outputPath: string
}
type Job =
  | { action: 'print'; w: number; h: number; scale: number; count: number }
  | { action: 'done'; parts: string[]; pages: number; layout?: unknown }
  | { action: 'failed' | 'imageFailed' }

async function render(snapshot: Buffer, hash: string, guard: () => void) {
  const renderer = join(__dirname, '../renderer')
  const entry = join(renderer, 'wordPdf.html')
  const win = new BrowserWindow({
    show: false,
    focusable: false,
    width: 1440,
    height: 1440,
    useContentSize: true,
    webPreferences: {
      sandbox: true,
      nodeIntegration: false,
      contextIsolation: true,
      backgroundThrottling: false,
      partition: 'word-print-' + randomUUID(),
    },
  })
  const wc = win.webContents
  const session = wc.session
  // This sandbox renders a verified, immutable byte snapshot. Its local reference
  // is never registered with the file broker and grants no access to the editor.
  const ref = {
    docId: randomUUID(),
    workspaceId: 'print-' + wc.id,
    sessionId: null,
    generation: 1,
    revision: 0,
    sideRevision: 0,
    diskHash: hash,
  }
  const grantId = randomUUID()
  const run = async () => {
    session.setPermissionRequestHandler((_w, _p, cb) => cb(false))
    session.setPermissionCheckHandler(() => false)
    session.webRequest.onBeforeRequest(({ url }, cb) => {
      let allow = false
      try {
        const parsed = new URL(url)
        if (parsed.protocol === 'file:' && !parsed.host) {
          const path = fileURLToPath(parsed)
          allow = key(path) === key(entry) || within(join(renderer, 'assets'), path)
        } else allow = parsed.protocol === 'data:' || parsed.protocol === 'blob:'
      } catch {
        /* malformed requests stay blocked */
      }
      cb({ cancel: !allow })
    })
    wc.on('will-navigate', (event) => event.preventDefault())
    wc.setWindowOpenHandler(() => ({ action: 'deny' }))
    await win.loadFile(entry)
    guard()
    const call = (method: 'start' | 'next', arg: unknown) => {
      guard()
      return wc.executeJavaScript('window.wordPdf.' + method + '(' + JSON.stringify(arg) + ')')
    }
    const activate: ActivateRequest = await call('start', {
      ref,
      grantId,
      data: snapshot.toString('base64'),
    })
    if (
      activate?.action !== 'activate' ||
      activate.grantId !== grantId ||
      !isDeepStrictEqual(activate.ref, ref) ||
      typeof activate.requestId !== 'string' ||
      !activate.requestId
    )
      fail('PDF_OPEN_FAILED')
    let job: Job = await call('next', { ok: true })
    const parts: Buffer[] = []
    let pages = 0
    while (job.action === 'print') {
      guard()
      const { w, h, scale, count } = job
      if (
        ![w, h, scale, count].every(Number.isFinite) ||
        w <= 0 ||
        h <= 0 ||
        scale < 0.1 ||
        scale > 2 ||
        !Number.isInteger(count) ||
        count < 1 ||
        count > 10
      )
        fail('INVALID_PRINT_JOB')
      const bytes = await wc
        .printToPDF({
          pageSize: { width: w / 1440, height: h / 1440 },
          scale,
          printBackground: true,
          margins: { top: 0, left: 0, bottom: 0, right: 0 },
        })
        .catch(() => null)
      if (!bytes || (await PDFDocument.load(bytes)).getPageCount() !== count) {
        // Let the GUI export path bisect failed jobs and retry smaller groups.
        job = await call('next', { ok: false, error: 'PDF_PRINT_FAILED' })
        continue
      }
      parts.push(bytes)
      pages += count
      job = await call('next', { ok: true, base64: String(parts.length) })
    }
    if (job.action === 'imageFailed') fail('PDF_IMAGE_DECODE_FAILED')
    if (
      job.action !== 'done' ||
      !pages ||
      pages !== job.pages ||
      parts.length !== job.parts.length ||
      job.parts.some((part, i) => part !== String(i + 1))
    )
      fail('PDF_PRINT_FAILED')
    const layout = projectLayout(job.layout, pages)
    if (parts.length === 1) return { data: parts[0], pages, layout }
    const pdf = await PDFDocument.create()
    for (const bytes of parts) {
      guard()
      const part = await PDFDocument.load(bytes)
      for (const page of await pdf.copyPages(part, part.getPageIndices())) pdf.addPage(page)
    }
    const data = Buffer.from(await pdf.save())
    if ((await PDFDocument.load(data)).getPageCount() !== pages) fail('PDF_MERGE_FAILED')
    return { data, pages, layout }
  }
  let timer: ReturnType<typeof setInterval> | undefined
  try {
    const deadline = Date.now() + 48000
    const interrupt = new Promise<never>((_, reject) => {
      timer = setInterval(() => {
        try {
          guard()
          if (Date.now() > deadline) fail('PDF_TIMEOUT')
          if (wc.isDestroyed() || wc.isCrashed()) fail('PDF_RENDER_FAILED')
        } catch (error) {
          reject(error)
        }
      }, 200)
    })
    return await Promise.race([run(), interrupt])
  } finally {
    clearInterval(timer)
    if (!win.isDestroyed()) win.destroy()
    session.webRequest.onBeforeRequest(null)
  }
}

export async function exportWordPdf(
  file: string,
  payload: unknown,
  active: () => boolean,
  authorizedDraft?: () => string | undefined,
) {
  const { workspaceRoot, sessionId, requestId, outputPath } = (payload ?? {}) as ExportRequest
  if (
    ![file, workspaceRoot, outputPath, sessionId, requestId].every(
      (s) => typeof s === 'string' && s.trim(),
    ) ||
    ![file, workspaceRoot, outputPath].every(isAbsolute) ||
    !/\.docx$/i.test(file) ||
    !/\.pdf$/i.test(outputPath) ||
    !within(workspaceRoot, file) ||
    key(dirname(file)) !== key(dirname(outputPath))
  )
    fail('GRANT_DENIED')
  const owner = ownerForPath(file)
  const draftHash = owner && authorizedDraft?.()
  const guard = () => {
    if (!active()) fail('CANCELED')
    if (ownerForPath(file) !== owner) fail('LIVE_DOCUMENT')
    if (!owner) return
    if (
      !draftHash ||
      owner.ref.diskHash !== draftHash ||
      owner.base?.hash !== draftHash ||
      !owner.path ||
      key(owner.path) !== key(file) ||
      (owner.ref.sessionId !== null && owner.ref.sessionId !== sessionId) ||
      owner.expires <= Date.now() ||
      owner.unknown ||
      owner.paused ||
      owner.encrypted ||
      authorizedDraft?.() !== draftHash
    )
      fail('LIVE_DOCUMENT')
  }
  const read = async () => {
    guard()
    if (owner) {
      // Only the creating turn may print its own saved revision. Never ask the
      // live editor for content, so unsaved user changes cannot enter the PDF.
      const saved = await disk(file)
      guard()
      assertVersion(owner.base, saved)
      if (!saved || saved.hash !== draftHash) fail('EXTERNAL_MODIFIED')
      return saved.bytes
    }
    const result = (await runDocsCommandForPath('storage.begin', file, {
      workspaceRoot,
      sessionId,
      requestId,
      mode: 'read',
    })) as { data: Uint8Array }
    if (!(result?.data instanceof Uint8Array)) fail('GRANT_DENIED')
    return Buffer.from(result.data)
  }
  const snapshot = await read()
  const hash = digest(snapshot)
  const parent = await parentId(outputPath)
  if (await lstat(outputPath).catch((e) => (e.code === 'ENOENT' ? null : Promise.reject(e))))
    fail('TARGET_EXISTS')
  guard()
  const { data, pages, layout } = await render(snapshot, hash, guard)
  if (digest(await read()) !== hash) fail('EXTERNAL_MODIFIED')
  await replaceVerified(outputPath, data, null, parent, guard)
  return { outputPath, pages, bytes: data.length, layout }
}
