// Dedicated sandbox renderer. No preload, IPC, filesystem API or application session.
import type { ActivateRequest, DocRef } from '../../shared/docxWriting'
import { waitForDocumentSettled } from './components/word/headless-export'
import { waitForFullContent } from './components/word/phased-content'

import type { WordPdfLayout } from '../../shared/wordPdfLayout'
import { inspectWordPreview } from './wordPdfLayout'

type Input = { ref: DocRef; grantId: string; data: string }
type Print = {
  action: 'print'
  w: number
  h: number
  scale: number
  count: number
}
type Reply = { ok: boolean; base64?: string; error?: string }
const editor = window as unknown as {
  __aidocs?: { getFilePath(): string | null }
  __openPagePreview(): void
  __exportPdf(path: string): Promise<boolean>
}
const pages = () => Array.from(document.querySelectorAll<HTMLElement>('.pv-page'))
const pause = () => new Promise((done) => setTimeout(done, 100))

// Each call returns the next request. The main process retains every PDF buffer;
// only opaque part identifiers travel back to this page for the GUI merge loop.
let send: (
  job:
    | ActivateRequest
    | Print
    | { action: 'done'; pages: number; parts: string[]; layout?: WordPdfLayout }
    | { action: 'failed' | 'imageFailed' },
) => void
let reply: (result: Reply) => void
function request(job: ActivateRequest | Print) {
  return new Promise<Reply>((resolve) => {
    reply = resolve
    send(job)
  })
}

async function run(input: Input) {
  const idle = () => () => {}
  const empty = async () => []
  let parts: string[] = []
  const print = async (w: number, h: number, scale = 1) => {
    const count = pages().filter((page) => !page.classList.contains('pv-print-skip')).length
    return request({ action: 'print', w, h, scale, count })
  }
  const path = 'input.docx'
  localStorage.setItem('aidocs.showAi', '0')
  Object.assign(window, {
    desktop: {
      getLanguage: async () => 'zh',
      getTheme: async () => 'light',
      getDocumentTheme: async () => 'follow',
      onLanguageChanged: idle,
      onThemeChanged: idle,
      listTemplates: empty,
      listThemes: empty,
      getRecentFiles: empty,
      getAiSettings: async () => ({}),
      onAiSettingsChanged: idle,
      aiGskStatus: async () => ({ loggedIn: false }),
      skillsList: empty,
      onAiStream: idle,
      docPasswordIntentRevision: async () => 0,
      discardDocPasswordIntents: async () => {},
      onLinkSourceMark: idle,
      onKeyOverridesChanged: idle,
      getKeyOverrides: async () => ({}),
      onOpenDocx: idle,
      onRenamedDocx: idle,
      onMenuCommand: idle,
      onPastePlain: idle,
      onMcpCommand: idle,
      onZoteroRequest: idle,
      onGskLoginLanded: idle,
      consumeNewBlankDoc: async () => false,
      consumeAiDocContent: async () => null,
      consumeHeadlessExport: async () => null,
      consumePendingOpenDocx: async () => ({
        ...input,
        path,
        name: path,
        readOnly: true,
        hash: input.ref.diskHash,
        data: Uint8Array.from(atob(input.data), (c) => c.charCodeAt(0)).buffer,
      }),
      docxWriting: {
        activate: request,
        recovery: async () => ({ ok: false, code: 'GRANT_DENIED' }),
      },
      captureWindow: async () => null,
      collectPrintGarbage: async () => {},
      exportPdf: async (_: string, w: number, h: number, _out: string, scale: number) => {
        const part = await print(w, h, scale)
        if (part.ok && part.base64) parts = [part.base64]
        return part
      },
      printPdfBuffer: print,
      saveMergedPdf: async (_: string, ids: string[]) => {
        parts = ids
        return { ok: ids.length > 0 }
      },
    },
  })
  await import('./components/word/main')
  await waitForDocumentSettled(() => {
    const file = editor.__aidocs?.getFilePath()
    return { opened: file === path, failed: file === null }
  })
  await waitForFullContent()
  editor.__openPagePreview()
  let last = '',
    stable = 0
  while (stable < 5) {
    await pause()
    await document.fonts.ready
    const state = pages()
      .map((el) => [el.style.width, el.style.height, el.textContent?.length].join('/'))
      .join(',')
    stable = state && state === last ? stable + 1 : 0
    last = state
  }
  const n = pages().length
  try {
    await Promise.all(
      Array.from(document.querySelectorAll<HTMLImageElement>('.pv-page img'), (img) =>
        img.decode(),
      ),
    )
  } catch {
    send({ action: 'imageFailed' })
    return
  }
  let layout: WordPdfLayout | undefined
  try {
    layout = inspectWordPreview(pages())
  } catch {
    // Diagnostics never grant access or invalidate an otherwise printable document.
  }
  if (!(await editor.__exportPdf('print.pdf')) || pages().length !== n) throw Error('PRINT_FAILED')
  send({ action: 'done', pages: n, parts, layout })
}

Object.assign(window, {
  wordPdf: {
    start: (input: Input) =>
      new Promise((resolve) => {
        send = resolve
        void run(input).catch(() => send({ action: 'failed' }))
      }),
    next: (result: Reply) =>
      new Promise((resolve) => {
        send = resolve
        reply(result)
      }),
  },
})
