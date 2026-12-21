// GenOffice · Copyright 2026 Mainfunc, Inc. · Apache-2.0
// Native Science DW-001 · Modified 2026-12-20: versioned commits, recovery, save points.
import type { DocRef, OpenRequest, OpenResult, SaveOptions, SaveResult } from '@shared/docxWriting'
/**
 * Document lifecycle: open/new (full state reset from a parsed docx), the
 * save pipeline (PM doc → save plan → docx bytes → reparse), and PDF export.
 * Extracted from App.tsx; the App component passes a FileActionContext built
 * fresh per call (wrapped in useCallback with the original dependency lists)
 * so state never goes stale.
 */
import type { Editor } from '@tiptap/core'
import { GapCursor } from '@tiptap/pm/gapcursor'
import type { ResolvedPos } from '@tiptap/pm/model'
import { NodeSelection, Selection } from '@tiptap/pm/state'
import { closeHistory, history } from '@tiptap/pm/history'
import {
  replaceDocxParts,
  applyPageNumType,
  applySectionSettings,
  applyTitlePg,
  applySectionStartType,
  BLANK_BULLET_NUM_ID,
  BLANK_ORDERED_NUM_ID,
  findChartWorkbookPath,
  parseChartPartXml,
  parseDocx,
  patchChartPartXml,
  patchChartWorkbookXlsxBase64,
  readDocxPartBase64,
  readPageColor,
  readSections,
  readSectionSettings,
  type Block,
  type CommentInfo,
  type DocProtection,
  type HeaderFooter,
  type NoteInfo,
  type ParsedDocFull,
  type SectionInfo,
  type SectionSettings,
  type SourceInfo,
  type StyleUpsert,
  type ThemeColors,
  type ThemeFonts,
  type WriteProtection,
  type PictureWatermarkSpec,
  type WatermarkSpec,
} from '@genoffice/docx-engine'
import type { Dispatch, SetStateAction } from 'react'
import type { AiDocContent, OpenDocxResult } from '../shared/ipc'
import {
  hfVariantsFromParsed,
  openedFileStartsDirty,
  type DocState,
  type HfVariantKey,
  type HfVariantsState,
  type HfView,
  type PendingNumbering,
} from './doc-state'
import { docStyleCss } from './doc-style-css'
import { setNoteNumFmts } from './note-format'
import type { CompareEntry } from './editor/compare'
import { blocksToPmDoc, pmDocOptions, pmDocToSavePlan, type PmNode } from './editor/convert'
import { TABLE_TRAILING_SKIP, setLazyMediaHashes } from './editor/extensions'
import { TRACK_IGNORE } from './editor/revisions'
import {
  isPhasedContentPending,
  setContentPhased,
  waitForFullContent,
  type PhasedContentHost,
} from './phased-content'
import {
  annotationsFromParsed,
  buildInkImages,
  type InkAnnotation,
  type InkTool,
} from './editor/ink'
import { t, getLang } from './i18n/locale'
import { parseHtmlFragment, replaceBlockRange } from './ai/protocol'
import { carryDocSeen } from './ai/tools'
import { isDocDirty, resetCrossDocEditState } from './doc-dirty'
import { applySectPrRewrites, type SectPrRewrite } from './sectpr-rewrite'
import { checkMissingFonts, collectDocFonts } from './font-check'
import { setDocFontTable } from './line-metrics'
import { adoptEmbeddedFonts } from './embedded-fonts'
import { hasPrintableHeaderFooter } from './pagination'
import { zipDocxBytes } from './zip-save'
import { clearPrintZoom, setPrintZoom } from './print-zoom'
import { showToast } from './components/toast-bus'
import { buildStandaloneHtml } from './html-export'
import { setLastOpenedWordFile, clearLastOpenedWordFile } from './persistence'

/** An export waiting for the pagination preview to mount; resolve settles the caller's exportPdf promise. */
export type PendingPdfExport = { outPath?: string; resolve: (ok: boolean) => void }

/** The App state the file actions need; built fresh per call. */
export interface FileActionContext {
  currentContext?: () => FileActionContext
  writingScope?: { workspaceId: string; sessionId: string | null }
  writingReadOnly?: boolean
  pendingInput?: () => boolean
  editor: Editor | null
  doc: DocState | null
  dirtyRef: { current: boolean }
  saveInFlightRef: { current: boolean }
  saveIncompleteRef: { current: boolean }
  pendingMixedExportRef: { current: PendingPdfExport | false }
  /** re-arms the deferred-export effect even when the preview is already open */
  bumpPendingExportTick: () => void
  /** the print dialog auto-opened the pagination preview: closing the dialog closes it again */
  printAutoOpenedPreviewRef: { current: boolean }
  setShowPrintDialog: (show: boolean) => void
  setStatus: (status: string) => void
  setRecent: (paths: string[]) => void
  setShowAi: (show: boolean) => void
  setDoc: Dispatch<SetStateAction<DocState | null>>
  setAiPanelKey: Dispatch<SetStateAction<number>>
  setDocCss: (css: string) => void
  /** true while a phased open streams the document tail (editor stays read-only) */
  setDocLoading: (loading: boolean) => void
  setShowPagePreview: (show: boolean) => void
  section: SectionSettings | null
  sectionDirty: boolean
  sections: SectionInfo[]
  sectionsDirty: number[]
  trailingStartType: SectionInfo['startType'] | null
  setSection: (value: SectionSettings | null) => void
  setSections: (value: SectionInfo[]) => void
  setSectionDirty: (dirty: boolean) => void
  setSectionsDirty: (value: number[]) => void
  setTrailingStartType: (value: SectionInfo['startType'] | null) => void
  pageColor: string | null
  pageColorDirty: boolean
  setPageColor: (value: string | null) => void
  setPageColorDirty: (dirty: boolean) => void
  header: HeaderFooter | null
  headerDirty: boolean
  footer: HeaderFooter | null
  footerDirty: boolean
  setHeader: (value: HeaderFooter | null) => void
  setHeaderDirty: (dirty: boolean) => void
  setFooter: (value: HeaderFooter | null) => void
  setFooterDirty: (dirty: boolean) => void
  hfVariants: HfVariantsState
  hfVariantsDirty: HfVariantKey[]
  setHfVariants: (value: HfVariantsState) => void
  setHfVariantsDirty: (value: HfVariantKey[]) => void
  sectionHfEdits: Record<string, HeaderFooter>
  setSectionHfEdits: (value: Record<string, HeaderFooter>) => void
  titlePg: boolean
  titlePgDirty: boolean
  evenOddHf: boolean
  evenOddHfDirty: boolean
  setTitlePg: (value: boolean) => void
  setTitlePgDirty: (dirty: boolean) => void
  setEvenOddHf: (value: boolean) => void
  setEvenOddHfDirty: (dirty: boolean) => void
  setHfView: (view: HfView) => void
  pgNumEdit: { fmt?: string; start?: number } | null
  pgNumDirtySections: number[]
  setPgNumEdit: (value: { fmt?: string; start?: number } | null) => void
  setPgNumDirtySections: (value: number[]) => void
  pendingNumbering: PendingNumbering
  numberingDirty: boolean
  setPendingNumbering: (value: PendingNumbering) => void
  styleUpserts: Record<string, StyleUpsert>
  setStyleUpserts: (value: Record<string, StyleUpsert>) => void
  comments: CommentInfo[]
  commentsDirty: boolean
  setComments: (value: CommentInfo[]) => void
  setCommentsDirty: (dirty: boolean) => void
  setShowComments: (show: boolean) => void
  setCommentComposing: (composing: boolean) => void
  watermark: string | null
  watermarkDirty: boolean
  setWatermark: (value: string | null) => void
  setWatermarkDirty: (dirty: boolean) => void
  /** face/color/layout of an AI-set watermark (null = Word's default look); text lives in `watermark` */
  watermarkStyle: Omit<WatermarkSpec, 'text'> | null
  setWatermarkStyle: (value: Omit<WatermarkSpec, 'text'> | null) => void
  /** pending picture watermark (AI-set); replaces any text watermark on save */
  watermarkPicture: PictureWatermarkSpec | null
  setWatermarkPicture: (value: PictureWatermarkSpec | null) => void
  inkAnnotations: InkAnnotation[]
  inksDirty: boolean
  setInkAnnotations: (value: InkAnnotation[]) => void
  setInksDirty: (dirty: boolean) => void
  setInkTool: (tool: InkTool) => void
  footnotes: NoteInfo[]
  endnotes: NoteInfo[]
  notesDirty: boolean
  setFootnotes: (value: NoteInfo[]) => void
  setEndnotes: (value: NoteInfo[]) => void
  setNotesDirty: (dirty: boolean) => void
  sources: SourceInfo[]
  sourcesDirty: boolean
  setSources: (value: SourceInfo[]) => void
  setSourcesDirty: (dirty: boolean) => void
  zoteroDocumentData: string
  zoteroDocumentDataDirty: boolean
  setZoteroDocumentData: (value: string) => void
  setZoteroDocumentDataDirty: (dirty: boolean) => void
  themeFonts: ThemeFonts | null
  themeFontsDirty: boolean
  themeColors: ThemeColors | null
  themeColorsDirty: boolean
  setThemeFonts: (value: ThemeFonts | null) => void
  setThemeFontsDirty: (dirty: boolean) => void
  setThemeColors: (value: ThemeColors | null) => void
  setThemeColorsDirty: (dirty: boolean) => void
  setTrackChanges: (on: boolean) => void
  protection: DocProtection | null
  protectionDirty: boolean
  setProtection: (value: DocProtection | null) => void
  setProtectionDirty: (dirty: boolean) => void
  writeProtection: WriteProtection | null
  writeProtectionDirty: boolean
  setWriteProtection: (value: WriteProtection | null) => void
  setWriteProtectionDirty: (dirty: boolean) => void
  removePersonalInfo: boolean
  removePersonalInfoDirty: boolean
  setRemovePersonalInfo: (value: boolean) => void
  setRemovePersonalInfoDirty: (dirty: boolean) => void
  /** document (re)loaded: App resets the modify-password session state and prompts when one is set */
  onWriteProtectionLoaded: (wp: WriteProtection | null) => void
  setCompareResult: (
    value: {
      otherName: string
      entries: CompareEntry[]
      otherBlocks?: Block[]
    } | null,
  ) => void
  /** password-protected docx: open the password prompt (decrypt-retry loop lives in App) */
  promptDocxPassword: (info: { path: string; name: string }) => void
}

/** Drop the undo stack: undo across an open/reparse boundary resurrects stale
 *  docxIndex anchors (corrupting the next save) or the previous document. */
/**
 * Comments with no anchor anywhere in the body (no marked run, no range
 * markers, no reference in any block's XML) have neither a click target nor a
 * margin bubble; open the panel so they are visible at all.
 */
export function hasUnanchoredComments(comments: CommentInfo[], blocks: Block[]): boolean {
  if (comments.length === 0) return false
  const anchored = new Set<string>()
  for (const b of blocks) {
    for (const id of [...(b.commentStarts ?? []), ...(b.commentEnds ?? [])]) anchored.add(id)
    for (const r of b.runs ?? []) for (const id of r.commentIds ?? []) anchored.add(id)
    for (const row of b.table?.rows ?? [])
      for (const cell of row)
        for (const p of cell.richParas ?? [])
          for (const r of p.runs) for (const id of r.commentIds ?? []) anchored.add(id)
    // bare w:commentReference on a text-less run never becomes a mark, but the
    // margin bubble overlay anchors it to the block (margin-annotations.ts)
    if (b.originalXml) {
      for (const m of b.originalXml.matchAll(
        /<w:comment(?:Reference|RangeStart)\b[^>]*w:id="([^"]+)"/g,
      ))
        anchored.add(m[1])
    }
  }
  return comments.some(
    (c) => !c.done && !anchored.has(c.id) && !(c.parentId && anchored.has(c.parentId)),
  )
}

function resetEditorHistory(editor: Editor): void {
  const plugin = editor.state.plugins.find((p) =>
    String((p as unknown as { key: string }).key).startsWith('history$'),
  )
  if (!plugin) return
  editor.unregisterPlugin('history')
  editor.registerPlugin(history((plugin.spec as { config?: object }).config))
}

/** doc-level layout inputs living outside CSS: default tab grid + hyphenation lang */
function applyDocLayoutSettings(editor: Editor, parsed: ParsedDocFull): void {
  setNoteNumFmts({ footnote: parsed.footnoteProps, endnote: parsed.endnoteProps })
  editor.storage.tabStops.defaultTabStopTwips = parsed.defaultTabStopTwips ?? null
  editor.storage.listNumbering.defaultTabTwips = parsed.defaultTabStopTwips ?? 720
  editor.storage.listNumbering.indentNotTabStop = parsed.indentNotNumberingTabStop === true
  // Word 2013+ justified lines pull words up by shrinking spaces; legacy
  // compatibility modes (and new blank docs) never do
  editor.storage.justifyShrink.enabled = (parsed.compatibilityMode ?? 0) >= 15
  editor.storage.cjkPunctShrink.enabled = parsed.compressPunctuation === true
  editor.storage.cjkPunctShrink.hangPunct = parsed.compressPunctuation !== true
  editor.storage.cjkPunctShrink.legacyLayout = (parsed.compatibilityMode ?? 0) < 15
  editor.storage.cjkPunctShrink.docEastAsiaLang = parsed.docDefaults?.eastAsiaLang ?? null
  // Chromium only hyphenates under an explicit lang (the app shell is zh-CN);
  // scoped to autoHyphenation docs so CJK font fallback is untouched elsewhere
  const lang = parsed.autoHyphenation ? parsed.docDefaults?.lang : undefined
  if (lang) editor.view.dom.setAttribute('lang', lang)
  else editor.view.dom.removeAttribute('lang')
}

/**
 * 'ok' loaded; 'canceled' dialog dismissed / no editor; 'password' the password
 * prompt took over (App resumes via loadFile once decrypted); 'failed' parse or
 * load error — the boot path falls back to a blank document instead of leaving
 * the tab on "Opening…" forever.
 */
export type LoadFileOutcome = 'ok' | 'canceled' | 'password' | 'failed' | 'superseded'

/** appends a streamed tail chunk at the document end, outside undo history and the AI freshness baseline */
export function appendStreamedNodes(editor: Editor, nodes: PmNode[]): void {
  const before = editor.state.doc
  const tr = editor.state.tr.insert(
    before.content.size,
    nodes.map((n) => editor.schema.nodeFromJSON(n)),
  )
  tr.setMeta('addToHistory', false)
  // forced Track Changes must not record the streamed tail as insertions
  tr.setMeta(TRACK_IGNORE, true)
  tr.setMeta(TABLE_TRAILING_SKIP, true)
  editor.view.dispatch(tr)
  carryDocSeen(editor, before)
}

/** binds the phased content streamer to the editor and App state behind ctx */
function phasedHostFor(ctx: FileActionContext): PhasedContentHost {
  return {
    setContent: (doc) =>
      ctx.editor
        ?.chain()
        .setMeta(TRACK_IGNORE, true)
        .setMeta(TABLE_TRAILING_SKIP, true)
        .setContent(doc as never)
        .run(),
    appendNodes: (nodes) => {
      if (ctx.editor) appendStreamedNodes(ctx.editor, nodes)
    },
    isDestroyed: () => !ctx.editor || ctx.editor.isDestroyed,
    resetHistory: () => {
      if (ctx.editor) resetEditorHistory(ctx.editor)
    },
    setLoading: ctx.setDocLoading,
    getDirty: () => ctx.dirtyRef.current,
    setDirty: (dirty) => {
      ctx.dirtyRef.current = dirty
    },
  }
}

/** The first position is a picture or another whole-block object when the
 *  document starts with one: a caret goes before it, as in Word, so that the
 *  first key typed does not replace or delete the object. */
function placeCaretAtStart(editor: Editor): void {
  const { doc, tr } = editor.state
  const start = Selection.atStart(doc)
  let caret: Selection | null = start
  if (start instanceof NodeSelection) {
    const $pos = doc.resolve(start.from)
    // `valid` is on the class but left out of its published types
    const { valid } = GapCursor as unknown as { valid($pos: ResolvedPos): boolean }
    caret = valid($pos) ? new GapCursor($pos) : Selection.findFrom($pos, 1, true)
  }
  if (caret) editor.view.dispatch(tr.setSelection(caret).setMeta('addToHistory', false))
}

/** bumped when a document replacement starts; a slower one still parsing must not land */
let openGeneration = 0

export async function loadFile(
  ctx: FileActionContext,
  result: OpenDocxResult,
  canCommit: () => boolean = () => true,
): Promise<LoadFileOutcome> {
  if (!canCommit() || ctx.saveInFlightRef.current) return 'superseded'
  if (!result || !ctx.editor) return 'canceled'
  if ('needsPassword' in result) {
    ctx.promptDocxPassword({ path: result.path, name: result.name })
    return 'password'
  }
  // The legacy chooser and password callback carry a null session. Ask the
  // broker to issue the actual session grant before rendering those bytes.
  if (
    !result.recovered &&
    ctx.writingScope &&
    result.path &&
    result.ref &&
    result.ref.sessionId !== ctx.writingScope.sessionId
  ) {
    const opened = await openWriting(
      ctx,
      { ...ctx.writingScope, requestId: uid(), mode: 'path', path: result.path },
      canCommit,
    )
    return opened.ok ? 'ok' : 'failed'
  }
  const generation = ++openGeneration
  const previousBody = ctx.editor.state.doc
  const permitted = () =>
    canCommit() && ctx.editor?.state.doc === previousBody && !ctx.saveInFlightRef.current
  try {
    const parsed = await parseDocx(new Uint8Array(result.data))
    if (generation !== openGeneration || !permitted()) return 'superseded'

    // before setContent: blockAttrs/marks bake fontTable-driven factors and chains into the DOM
    const adopted = await adoptEmbeddedFonts(parsed.embeddedFonts)
    if (!adopted || generation !== openGeneration || !permitted()) return 'superseded'
    if (!result.ref || !result.grantId || ctx.saveInFlightRef.current) return 'failed'
    let expiresAt: number
    let readOnly = !!result.readOnly
    if (result.recovered) {
      const previous = state(ctx)
      if (!previous || previous.grantId !== result.grantId || !sameRef(previous.ref, result.ref))
        return 'superseded'
      expiresAt = previous.expiresAt
      readOnly = previous.readOnly
    } else {
      const token = { requestId: uid(), ref: result.ref, grantId: result.grantId }
      const activation = await writing().activate({ ...token, action: 'activate' })
      if (!activation.ok) return 'failed'
      expiresAt = 'expiresAt' in activation && typeof activation.expiresAt === 'number'
        ? activation.expiresAt
        : 0
      if (generation !== openGeneration || !permitted() || ctx.editor.isDestroyed) {
        await writing().activate({ ...token, action: 'release' })
        return 'superseded'
      }
    }
    setLazyMediaHashes(parsed.extras.lazyMediaHashes)
    setDocFontTable(parsed.fontTable)
    ctx.editor.storage.listNumbering.styles = parsed.styles
    ctx.editor.storage.listNumbering.docDefaults = parsed.docDefaults
    ctx.editor.storage.listNumbering.defs = parsed.numbering
    applyDocLayoutSettings(ctx.editor, parsed)
    setContentPhased(
      phasedHostFor(ctx),
      blocksToPmDoc(parsed.blocks, readSections(parsed), pmDocOptions(parsed)),
    )
    resetEditorHistory(ctx.editor)
    // A freshly loaded document otherwise starts on the last sheet in Multiple Pages.
    // Put the caret at the beginning without taking focus from another pane or
    // queuing a callback that could overwrite a later click or restored selection.
    if (!readOnly && !result.recovered && (!ctx.doc || ctx.doc.filePath !== result.path)) {
      placeCaretAtStart(ctx.editor)
    }
    noteDocumentSwapped()
    attach(
      ctx,
      result.ref,
      result.grantId,
      result.path || null,
      readOnly,
      expiresAt,
      parsed,
      !!result.recovered,
      !!result.encrypted,
    )
    ctx.setDoc({
      parsed,
      filePath: result.path || null,
      isBlank: !result.path,
      fileName: result.name,
      hash: result.hash,
      encrypted: result.encrypted,
    })
    if (result.path) {
      setLastOpenedWordFile(result.path)
      try {
        window.dispatchEvent(
          new CustomEvent('nexus-word-file-opened', {
            detail: { filePath: result.path, fileName: result.name },
          }),
        )
      } catch {}
    }
    if (!result.path) clearLastOpenedWordFile()
    ctx.setAiPanelKey((k) => k + 1)
    ctx.setDocCss(docStyleCss(parsed))
    ctx.setSection(readSectionSettings(parsed))
    ctx.setSections(readSections(parsed))
    ctx.setSectionDirty(false)
    ctx.setPageColor(readPageColor(parsed))
    ctx.setPageColorDirty(false)
    ctx.setHeader(
      parsed.headerText || parsed.headerHasPageNumber || parsed.headerParas?.length
        ? {
            text: parsed.headerText ?? '',
            pageNumber: parsed.headerHasPageNumber,
            paras: parsed.headerParas ?? undefined,
          }
        : null,
    )
    ctx.setHeaderDirty(false)
    ctx.setFooter(
      parsed.footerText || parsed.footerHasPageNumber || parsed.footerParas?.length
        ? {
            text: parsed.footerText ?? '',
            pageNumber: parsed.footerHasPageNumber,
            paras: parsed.footerParas ?? undefined,
          }
        : null,
    )
    ctx.setFooterDirty(false)
    ctx.setHfVariants(hfVariantsFromParsed(parsed))
    ctx.setHfVariantsDirty([])
    resetCrossDocEditState(ctx)
    ctx.setTitlePg(parsed.titlePg ?? false)
    ctx.setTitlePgDirty(false)
    ctx.setEvenOddHf(parsed.evenAndOddHeaders ?? false)
    ctx.setEvenOddHfDirty(false)
    ctx.setHfView('default')
    ctx.setShowComments(hasUnanchoredComments(parsed.comments, parsed.blocks))
    ctx.setComments(parsed.comments)
    ctx.setCommentsDirty(false)
    ctx.setWatermark(parsed.watermarkText ?? null)
    ctx.setWatermarkDirty(false)
    ctx.setWatermarkStyle(null)
    ctx.setWatermarkPicture(null)
    ctx.setInkAnnotations(annotationsFromParsed(parsed.inks))
    ctx.setInksDirty(false)
    ctx.setInkTool('select')
    ctx.setFootnotes(parsed.footnotes)
    ctx.setEndnotes(parsed.endnotes)
    ctx.setNotesDirty(false)
    ctx.setSources(parsed.sources)
    ctx.setSourcesDirty(false)
    ctx.setZoteroDocumentData(parsed.zoteroDocumentData)
    ctx.setZoteroDocumentDataDirty(false)
    ctx.setThemeFonts(parsed.themeFonts ?? null)
    ctx.setThemeFontsDirty(false)
    ctx.setThemeColors(parsed.themeColors ?? null)
    ctx.setThemeColorsDirty(false)
    ctx.setCommentComposing(false)
    ctx.setTrackChanges(false)
    ctx.setProtection(parsed.protection)
    ctx.setProtectionDirty(false)
    ctx.setWriteProtection(parsed.writeProtection)
    ctx.setWriteProtectionDirty(false)
    ctx.setRemovePersonalInfo(parsed.removePersonalInfo)
    ctx.setRemovePersonalInfoDirty(false)
    ctx.onWriteProtectionLoaded(parsed.writeProtection)
    ctx.setCompareResult(null)
    // Recovery content still only exists in the autosave copy. Keep it dirty
    // until an explicit/automatic save lands it on the original path.
    ctx.dirtyRef.current = openedFileStartsDirty(result)
    const missing = checkMissingFonts(collectDocFonts(parsed))
    if (missing.length > 0) {
      const names = missing
        .slice(0, 3)
        .map((m) => (m.substitute ? `${m.name} → ${m.substitute}` : m.name))
        .join(', ')
      ctx.setStatus(t('appFontsMissing', { names: missing.length > 3 ? `${names}…` : names }))
    } else {
      ctx.setStatus(t('appOpenedFile', { name: result.name }))
    }
    void window.desktop.getRecentFiles().then(ctx.setRecent)
    return 'ok'
  } catch (err) {
    if (generation !== openGeneration || !canCommit()) return 'superseded'
    // visible failure: the status-bar line alone is easy to miss under the start screen
    ctx.setStatus(t('appOpenFailed', { error: String(err) }))
    showToast(t('appOpenFailed', { error: String(err) }), 'error')
    return 'failed'
  }
}

/** new document from the built-in blank template (AI can then generate into it) */
export async function newFile(
  ctx: FileActionContext,
  canCommit: () => boolean = () => true,
): Promise<boolean | undefined> {
  if (!ctx.editor) return
  try {
    const r = await openWriting(
      ctx,
      {
        requestId: uid(),
        mode: 'new',
        ...(ctx.writingScope ?? { workspaceId: 'current', sessionId: null }),
      },
      canCommit,
    )
    if (r.ok) {
      ctx.setShowAi(true)
      ctx.setStatus(t('appNewDocCreated'))
    }
    return r.ok
  } catch {
    return false
  }
}

/** Plain text of a PM node's inline content. */
function pmNodeText(node: PmNode): string {
  if (node.text) return node.text
  return (node.content ?? []).map(pmNodeText).join('')
}

/** Sanitize a heading into a safe filename base: strip illegal path chars, collapse whitespace, cap length; null if invalid. (Mirrors slides' draft naming.) */
export function sanitizeFileBaseName(raw: string): string | null {
  const cleaned = raw
    // eslint-disable-next-line no-control-regex -- stripping control chars is the point here
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    // Strip leading/trailing dots (Windows disallows a trailing dot; a hidden-file prefix is meaningless here)
    .replace(/^\.+|\.+$/g, '')
    .trim()
  if (!cleaned) return null
  // Windows device names stay reserved with an extension (CON.docx is still
  // CON): decline them so the first save keeps the Untitled name instead of
  // proposing a file Windows cannot create (same family as the pdf/shell guards).
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(cleaned)) return null
  return cleaned.length > 40 ? cleaned.slice(0, 40).trim() : cleaned
}

/**
 * Docs' analog of slides' deckName: a still-untitled document takes its file name
 * from the first heading, so the first silent save (and with it the shell tab
 * title) picks up a content-derived name instead of "Untitled.docx".
 */
function deriveAutoFileName(editor: Editor): string | null {
  const body = (editor.getJSON() as PmNode).content ?? []
  for (const node of body) {
    if (node.type !== 'docHeading') continue
    const base = sanitizeFileBaseName(pmNodeText(node))
    if (base) return `${base}.docx`
  }
  return null
}

/**
 * Serialize the current editor/document state to .docx bytes — the shared
 * serialization half of save(); no dialogs, no state changes. Also used for
 * crash-recovery copies.
 */
export async function buildDocBytes(
  ctx: FileActionContext,
  capture?: (o: NonNullable<Bound['options']>) => void,
  skipMedia = false,
): Promise<Uint8Array | null> {
  const { doc, editor } = ctx
  if (!doc || !editor) return null
  const bound = state(ctx)
  if (bound?.draftSize || isPhasedContentPending()) return null
  const source = bound?.base ?? doc.parsed
  const mediaToken = editor.state.doc.attrs.writingMedia
  const plan = pmDocToSavePlan(editor.getJSON() as PmNode, source.blocks)
  // chart data edits patch the chart's own zip part, not the body XML
  const partXml: Record<string, string> = {}
  const partBinary: Record<string, string> = {}
  for (const { partPath, patch } of plan.chartPatches) {
    const originalPart = source.extras.chartParts[partPath]
    if (originalPart) {
      const patchedXml = patchChartPartXml(originalPart, patch)
      partXml[partPath] = patchedXml
      // Also update the embedded workbook so Word's "Edit Data" shows correct data
      const wbPath = await findChartWorkbookPath(source.internal.originalBytes, partPath)
      if (wbPath) {
        const existingBase64 = await readDocxPartBase64(source.internal.originalBytes, wbPath)
        if (existingBase64) {
          const display = parseChartPartXml(patchedXml, partPath)
          if (display) {
            const namedSeries = display.series.map((s, i) => ({
              name: s.name ?? `Series${i + 1}`,
              values: s.values as (number | null)[],
            }))
            const updated = await patchChartWorkbookXlsxBase64(
              existingBase64,
              display.categories,
              namedSeries,
            )
            if (updated) partBinary[wbPath] = updated
          }
        }
      }
    }
  }
  // Ink must be passed whenever any annotation exists (not only when
  // dirty): a regenerated anchor paragraph loses its ink run, and the
  // engine re-injects the full layer from this list.
  const inks =
    ctx.inksDirty || ctx.inkAnnotations.length > 0
      ? buildInkImages(ctx.inkAnnotations, plan.saveBlockIndexByDocx)
      : undefined
  // page-setup edits for non-final sections: rewrite the sectPr inside their section-break paragraphs (the final section uses options.section)
  let saveBlocks = plan.saveBlocks
  const dirtySectionIdxs = [...new Set([...ctx.sectionsDirty, ...ctx.pgNumDirtySections])]
  if (dirtySectionIdxs.length > 0) {
    const rewrites = new Map<number, SectPrRewrite>()
    for (const si of dirtySectionIdxs) {
      const sec = ctx.sections[si]
      if (!sec || si === ctx.sections.length - 1) continue
      const blk = source.blocks.find((b) => b.docxIndex === sec.lastBlockIndex)
      if (!blk?.originalXml || !sec.sectPrXml) continue
      let sectPr = applySectionSettings(sec.sectPrXml, sec.settings)
      sectPr = applySectionStartType(sectPr, sec.startType)
      sectPr = applyTitlePg(sectPr, sec.titlePg)
      // touch w:pgNumType only when the page-number format was edited (avoids dropping unmodeled attrs like chapStyle)
      if (ctx.pgNumDirtySections.includes(si)) {
        sectPr = applyPageNumType(sectPr, sec.pageNumberFmt, sec.pageNumberStart)
      }
      rewrites.set(sec.lastBlockIndex, {
        from: sec.sectPrXml,
        to: sectPr,
        originalXml: blk.originalXml,
      })
    }
    saveBlocks = applySectPrRewrites(saveBlocks, plan.saveBlockIndexByDocx, rewrites)
  }
  // header/footer edits for non-final sections: the engine writes parts/references per section
  const sectionHf = Object.entries(ctx.sectionHfEdits).map(([key, hf]) => {
    const [lastBlockIndex, kind, variant = 'default'] = key.split(':')
    if (
      !/^\d+:(header|footer)(:(default|first|even))?$/.test(key) ||
      (kind !== 'header' && kind !== 'footer') ||
      (variant !== 'default' && variant !== 'first' && variant !== 'even')
    )
      throw Error('INVALID_INPUT')
    return { lastBlockIndex: Number(lastBlockIndex), kind, variant, hf } as const
  })
  const delta: NonNullable<Bound['options']> = {
    section: ctx.sectionDirty && ctx.section ? ctx.section : undefined,
    sectionStartType: ctx.trailingStartType ?? undefined,
    pgNumType: ctx.pgNumEdit ?? undefined,
    sectionHf: sectionHf.length > 0 ? sectionHf : undefined,
    numbering: ctx.numberingDirty ? ctx.pendingNumbering : undefined,
    styleUpserts:
      Object.keys(ctx.styleUpserts).length > 0 ? Object.values(ctx.styleUpserts) : undefined,
    pageColor: ctx.pageColorDirty ? ctx.pageColor : undefined,
    header: ctx.headerDirty && ctx.header ? ctx.header : undefined,
    footer: ctx.footerDirty && ctx.footer ? ctx.footer : undefined,
    headerFirst:
      ctx.hfVariantsDirty.includes('headerFirst') && ctx.hfVariants.headerFirst
        ? ctx.hfVariants.headerFirst
        : undefined,
    footerFirst:
      ctx.hfVariantsDirty.includes('footerFirst') && ctx.hfVariants.footerFirst
        ? ctx.hfVariants.footerFirst
        : undefined,
    headerEven:
      ctx.hfVariantsDirty.includes('headerEven') && ctx.hfVariants.headerEven
        ? ctx.hfVariants.headerEven
        : undefined,
    footerEven:
      ctx.hfVariantsDirty.includes('footerEven') && ctx.hfVariants.footerEven
        ? ctx.hfVariants.footerEven
        : undefined,
    titlePg: ctx.titlePgDirty ? ctx.titlePg : undefined,
    evenAndOddHeaders: ctx.evenOddHfDirty ? ctx.evenOddHf : undefined,
    partXml: Object.keys(partXml).length > 0 ? partXml : undefined,
    partBinary: Object.keys(partBinary).length > 0 ? partBinary : undefined,
    comments: ctx.commentsDirty ? ctx.comments : undefined,
    protection: ctx.protectionDirty ? ctx.protection : undefined,
    writeProtection: ctx.writeProtectionDirty ? ctx.writeProtection : undefined,
    removePersonalInfo: ctx.removePersonalInfoDirty ? ctx.removePersonalInfo : undefined,
    inks,
    watermark: ctx.watermarkDirty
      ? (ctx.watermarkPicture ??
        (ctx.watermark ? { text: ctx.watermark, ...(ctx.watermarkStyle ?? {}) } : null))
      : undefined,
    footnotes: ctx.notesDirty ? ctx.footnotes : undefined,
    endnotes: ctx.notesDirty ? ctx.endnotes : undefined,
    sources: ctx.sourcesDirty ? ctx.sources : undefined,
    zoteroDocumentData: ctx.zoteroDocumentDataDirty ? ctx.zoteroDocumentData : undefined,
    themeFonts: ctx.themeFontsDirty && ctx.themeFonts ? ctx.themeFonts : undefined,
    themeColors: ctx.themeColorsDirty && ctx.themeColors ? ctx.themeColors : undefined,
  }
  if (bound) replayStoryDeltas(bound, doc.parsed, delta)
  const options: NonNullable<Bound['options']> = {
    ...bound?.options,
    ...Object.fromEntries(Object.entries(delta).filter(([, v]) => v !== undefined)),
  }
  if (bound?.title !== undefined) options.properties = { core: { title: bound.title } }
  capture?.(options)
  const bytes = await zipDocxBytes(source, saveBlocks, options)
  if (!skipMedia && mediaToken) {
    const change = bound?.media.get(mediaToken)
    if (!change) throw Error('STALE_REVISION')
    return replaceDocxParts(bytes, change.parts, change.uncropped, change.stored)
  }
  return bytes
}

// Native Science DW-001 WR4. A single PM history event owns both the body
// step and its side models. Only opaque tokens enter PM JSON or the clipboard.
// Disk reparsing mints fresh reviewSource tags, while PM steps still refer to
// the opened package. Translate only tags attested by the current parse and
// the very same part ID/path. Never derive a tag from a caller-supplied offset.
function replayStoryDeltas(b: Bound, p: ParsedDocFull, delta: NonNullable<Bound['options']>) {
  const old = b.options
  const sources = new Map<string, string>()
  const bind = (current?: string, source?: string) => {
    if (
      current &&
      source &&
      current.slice(current.indexOf(':')) === source.slice(source.indexOf(':'))
    )
      sources.set(current, source)
  }
  for (const [id, hf] of Object.entries(p.hfParts ?? {}))
    bind(hf.paras[0]?.reviewSource, b.base.hfParts?.[id]?.paras[0]?.reviewSource)
  const replay = (value: HeaderFooter | undefined, prior?: HeaderFooter) => {
    if (!value?.revisionsResolved?.length) return value
    const tag = value.paras?.[0]?.reviewSource
    const source = tag && sources.get(tag)
    if (!source || !value.paras || value.paras.some((para) => para.reviewSource !== tag))
      throw Error('STALE_REVISION')
    if (source === tag) return value
    if (prior?.revisionsResolved?.length && prior.paras?.[0]?.reviewSource !== source)
      throw Error('STALE_REVISION')
    return {
      ...value,
      paras: value.paras.map((para) => ({ ...para, reviewSource: source })),
      revisionsResolved: [...(prior?.revisionsResolved ?? []), ...value.revisionsResolved],
    }
  }
  for (const key of [
    'header',
    'footer',
    'headerFirst',
    'headerEven',
    'footerFirst',
    'footerEven',
  ] as const) {
    if (delta[key]) delta[key] = replay(delta[key], old?.[key])
  }
  if (delta.sectionHf) {
    const merged = [...(old?.sectionHf ?? [])]
    for (const slot of delta.sectionHf) {
      const index = merged.findIndex(
        (v) =>
          v.lastBlockIndex === slot.lastBlockIndex &&
          v.kind === slot.kind &&
          (v.variant ?? 'default') === (slot.variant ?? 'default'),
      )
      const next = { ...slot, hf: replay(slot.hf, merged[index]?.hf)! }
      if (index < 0) merged.push(next)
      else merged[index] = next
    }
    delta.sectionHf = merged
  }
  for (const key of ['footnotes', 'endnotes'] as const) {
    if (!delta[key]) continue
    const current = new Map(p[key].map((n) => [n.id, n]))
    const opened = new Map(b.base[key].map((n) => [n.id, n]))
    const previous = new Map(old?.[key]?.map((n) => [n.id, n]))
    delta[key] = delta[key]!.map((n) => {
      const prior = previous.get(n.id)
      if (!n.revisionsResolved?.length)
        return prior?.revisionsResolved?.length && current.get(n.id)?.text === n.text ? prior : n
      const tag = n.reviewSource
      bind(current.get(n.id)?.reviewSource, opened.get(n.id)?.reviewSource)
      const source = tag && sources.get(tag)
      if (!source || source !== opened.get(n.id)?.reviewSource) throw Error('STALE_REVISION')
      if (source === tag) return n
      return {
        ...n,
        reviewSource: source,
        revisionsResolved: [...(prior?.revisionsResolved ?? []), ...n.revisionsResolved],
      }
    })
  }
}

type StoryTransaction = import('@tiptap/pm/state').Transaction
type StoryDocument = Editor['state']['doc']
const storyFields = [
  'header',
  'footer',
  'headerDirty',
  'footerDirty',
  'hfVariants',
  'hfVariantsDirty',
  'sectionHfEdits',
  'footnotes',
  'endnotes',
  'notesDirty',
] as const
export type WritingStoryState = Pick<FileActionContext, (typeof storyFields)[number]>
type StorySnapshot = {
  value: WritingStoryState
  options: Bound['options']
  parts: ParsedDocFull['hfParts']
}
type StoryFrame = {
  previous: string | null
  before: StorySnapshot
  after: StorySnapshot
  fields: (keyof WritingStoryState)[]
  turn?: string
  beforeContent?: StoryDocument['content']
  afterContent?: StoryDocument['content']
  ref?: DocRef
}
const storyOptions = [
  'header',
  'footer',
  'headerFirst',
  'headerEven',
  'footerFirst',
  'footerEven',
  'footnotes',
  'endnotes',
  'sectionHf',
] as const
function captureStory(c: FileActionContext): WritingStoryState {
  return structuredClone(Object.fromEntries(storyFields.map((k) => [k, c[k]]))) as WritingStoryState
}
function cleanStory(p: ParsedDocFull, options: Bound['options']): StorySnapshot {
  return {
    parts: p.hfParts,
    options,
    value: {
      header:
        p.headerText || p.headerHasPageNumber || p.headerParas?.length
          ? {
              text: p.headerText ?? '',
              pageNumber: p.headerHasPageNumber,
              paras: p.headerParas ?? undefined,
            }
          : null,
      footer:
        p.footerText || p.footerHasPageNumber || p.footerParas?.length
          ? {
              text: p.footerText ?? '',
              pageNumber: p.footerHasPageNumber,
              paras: p.footerParas ?? undefined,
            }
          : null,
      headerDirty: false,
      footerDirty: false,
      hfVariants: hfVariantsFromParsed(p),
      hfVariantsDirty: [],
      sectionHfEdits: {},
      footnotes: p.footnotes,
      endnotes: p.endnotes,
      notesDirty: false,
    },
  }
}
function applyStorySnapshot(c: FileActionContext, b: Bound, frame: StoryFrame, s: StorySnapshot) {
  const options = { ...b.options }
  for (const k of storyOptions) {
    const field: StoryField =
      k === 'sectionHf'
        ? 'sectionHfEdits'
        : k === 'header' || k === 'footer' || k === 'footnotes' || k === 'endnotes'
          ? k
          : 'hfVariants'
    if (!frame.fields.includes(field)) continue
    delete options[k]
    if (s.options?.[k] !== undefined) Object.assign(options, { [k]: s.options[k] })
  }
  b.options = options
  // ED enumerates clean slots from parsed.hfParts. Undoing past a save must
  // restore this part table along with the display runs, without moving the
  // grant or the disk hash backwards.
  if (
    frame.fields.some((key) =>
      ['header', 'footer', 'sectionHfEdits', 'hfVariants'].includes(key),
    ) &&
    c.doc &&
    s.parts !== c.doc.parsed.hfParts
  ) {
    const doc = { ...c.doc, parsed: { ...c.doc.parsed, hfParts: s.parts } }
    c.setDoc(doc)
    if (!Object.isFrozen(c)) c.doc = doc
  }
  const patch = structuredClone(Object.fromEntries(frame.fields.map((k) => [k, s.value[k]])))
  for (const key of frame.fields) {
    const setter = ('set' + key[0].toUpperCase() + key.slice(1)) as keyof FileActionContext
    ;(c[setter] as (v: unknown) => void)(patch[key])
  }
  // The next command can arrive before React renders the setters.
  if (!Object.isFrozen(c)) Object.assign(c, patch)
}
type StoryField = keyof WritingStoryState
function storyTransition(b: Bound, from: { id: string } | null, to: { id: string } | null) {
  const forward = to && b.stories.get(to)
  if (forward && forward.previous === (from?.id ?? null)) return { frame: forward, forward: true }
  const back = from && b.stories.get(from)
  if (back && back.previous === (to?.id ?? null)) return { frame: back, forward: false }
  return null
}
function storyEditable(c: FileActionContext, b: Bound) {
  return (
    !!c.editor?.isEditable &&
    !c.writingReadOnly &&
    !b.readOnly &&
    !b.pending &&
    !b.unknown &&
    !b.draftSize &&
    !c.saveInFlightRef.current &&
    !pendingInput(c) &&
    !isPhasedContentPending()
  )
}
export function applyWritingStory(
  ctx: FileActionContext,
  expected: DocRef,
  patch: Partial<WritingStoryState>,
  tr?: StoryTransaction,
): boolean {
  const c = fresh(ctx),
    ed = c.editor,
    b = state(c)
  if (
    !ed ||
    !b ||
    !storyEditable(c, b) ||
    !sameRef(getWritingRef(c), expected) ||
    !('writingStory' in ed.state.doc.attrs)
  )
    return false
  const transaction = tr ?? ed.state.tr
  if (
    transaction.before !== ed.state.doc ||
    transaction.getMeta('addToHistory') === false ||
    transaction.doc.attrs.writingStory !== ed.state.doc.attrs.writingStory
  )
    return false
  const fields = Object.keys(patch) as (keyof WritingStoryState)[]
  if (fields.some((k) => !storyFields.includes(k) || patch[k] === undefined)) return false
  const before = captureStory(c),
    after = { ...before, ...structuredClone(patch) }
  if (!transaction.docChanged && JSON.stringify(before) === JSON.stringify(after)) return false
  if (
    (fields.includes('header') && !after.headerDirty) ||
    (fields.includes('footer') && !after.footerDirty) ||
    (fields.includes('hfVariants') && !after.hfVariantsDirty.length) ||
    ((fields.includes('footnotes') || fields.includes('endnotes')) && !after.notesDirty)
  )
    return false
  const token = { id: uid() },
    turn = transaction.getMeta('writingTurnId')
  const frame: StoryFrame = {
    previous: ed.state.doc.attrs.writingStory?.id ?? null,
    before: { value: before, options: b.options, parts: c.doc?.parsed.hfParts },
    after: { value: after, options: b.options, parts: c.doc?.parsed.hfParts },
    fields,
    turn: typeof turn === 'string' ? turn : undefined,
    beforeContent: turn ? ed.state.doc.content : undefined,
    afterContent: turn ? transaction.doc.content : undefined,
  }
  b.stories.set(token, frame)
  ed.view.dispatch(
    closeHistory(transaction.setDocAttribute('writingStory', token)).setMeta('trackIgnore', true),
  )
  if (ed.state.doc.attrs.writingStory !== token) {
    b.stories.delete(token)
    return false
  }
  ed.view.dispatch(closeHistory(ed.state.tr).setMeta('addToHistory', false))
  return true
}
export function prepareWritingStoryRollback(
  ed: Editor,
  expected: DocRef,
  target: StoryDocument,
  tr: StoryTransaction,
  turnId: string,
): boolean {
  const b = bindings.get(ed)
  if (
    !b ||
    !turnId ||
    ed.isDestroyed ||
    tr.before !== ed.state.doc ||
    !tr.doc.content.eq(target.content) ||
    tr.getMeta('addToHistory') === false
  )
    return false
  const c = b.context()
  if (state(c) !== b || !storyEditable(c, b) || !sameRef(getWritingRef(c), expected)) return false
  const change = storyTransition(b, ed.state.doc.attrs.writingStory, target.attrs.writingStory)
  if (!change || change.frame.turn !== turnId || !sameRef(change.frame.ref ?? null, expected))
    return false
  const { frame, forward } = change
  if (
    !(forward ? frame.beforeContent : frame.afterContent)?.eq(ed.state.doc.content) ||
    !(forward ? frame.afterContent : frame.beforeContent)?.eq(target.content)
  )
    return false
  tr.setDocAttribute('writingStory', target.attrs.writingStory).setMeta('trackIgnore', true)
  return true
}

type MediaChange = {
  parts: Record<string, Uint8Array>
  uncropped: string[]
  stored: Record<string, 'image/png' | 'image/jpeg'>
}
function sameRef(a: DocRef | null, b: DocRef) {
  return (
    a &&
    a.docId === b.docId &&
    a.generation === b.generation &&
    a.workspaceId === b.workspaceId &&
    a.sessionId === b.sessionId &&
    a.revision === b.revision &&
    a.sideRevision === b.sideRevision &&
    a.diskHash === b.diskHash
  )
}
export async function applyWritingMedia(
  ctx: FileActionContext,
  expected: DocRef,
  parts: MediaChange['parts'],
  uncropped: Iterable<string> = [],
  stored: MediaChange['stored'] = {},
): Promise<boolean> {
  const c = fresh(ctx),
    b = state(c),
    ed = c.editor,
    q = docRequest(c)
  if (
    !q ||
    !b ||
    !ed ||
    !('writingMedia' in ed.state.doc.attrs) ||
    !sameRef(q.ref, expected) ||
    b.readOnly ||
    c.writingReadOnly ||
    b.pending ||
    pendingInput(c) ||
    isPhasedContentPending()
  )
    return false
  if (
    !Object.keys(parts).length ||
    Object.keys(parts).some(
      (k) =>
        !/^word\/media\/[^\\/:]+$/i.test(k) ||
        !(parts[k] instanceof Uint8Array) ||
        !parts[k].length,
    )
  )
    return false
  const prior = b.media.get(ed.state.doc.attrs.writingMedia)
  const deleted = Array.from(uncropped)
  if ([...deleted, ...Object.keys(stored)].some((k) => !Object.hasOwn(parts, k))) return false
  const change = {
    parts: { ...prior?.parts, ...structuredClone(parts) },
    uncropped: [...new Set([...(prior?.uncropped ?? []), ...deleted])],
    stored: { ...prior?.stored, ...stored },
  }
  // Validate the actual serialized package without creating a file. The
  // history token points to immutable replacements, never to a path.
  try {
    const bytes = await buildDocBytes(c, undefined, true)
    if (!bytes) return false
    await parseDocx(await replaceDocxParts(bytes, change.parts, change.uncropped, change.stored))
    if (!(await writing().activate({ ...q, action: 'validate' })).ok) return false
    if (
      state(fresh(c)) !== b ||
      !sameRef(getWritingRef(c), expected) ||
      b.pending ||
      pendingInput(c) ||
      fresh(c).writingReadOnly
    )
      return false
    const token = { id: uid() }
    b.media.set(token, change)
    ed.view.dispatch(closeHistory(ed.state.tr.setDocAttribute('writingMedia', token)))
    if (ed.state.doc.attrs.writingMedia !== token) {
      b.media.delete(token)
      return false
    }
    c.dirtyRef.current = true
    return true
  } catch {
    return false
  }
}

export async function saveWritingTitle(
  ctx: FileActionContext,
  title: string | null,
): Promise<SaveResult> {
  const c = fresh(ctx),
    b = state(c)
  if (!b || b.pending || b.readOnly || c.writingReadOnly || !c.doc || pendingInput(c))
    return failure(b?.ref ?? null, 'GRANT_DENIED')
  if (
    title !== null &&
    (typeof title !== 'string' || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(title))
  )
    return failure(b.ref, 'INVALID_INPUT')
  b.title = title
  b.ref.revision++
  b.ref.sideRevision++
  try {
    return await saveWriting(c, { mode: 'save', requestId: uid() })
  } finally {
    delete b.title
  }
}

export async function relocateWriting(
  ctx: FileActionContext,
  action: 'rename' | 'move',
  name?: string,
): Promise<SaveResult> {
  const c = fresh(ctx),
    b = state(c),
    q = docRequest(c)
  if (!b || !q || !b.path || !canLeaveWriting(c, q.ref) || b.readOnly || c.writingReadOnly)
    return failure(b?.ref ?? null, 'GRANT_DENIED')
  c.saveInFlightRef.current = true
  b.pending++
  try {
    let result: SaveResult
    try {
      result = await writing().relocate({ ...q, action, name })
    } catch {
      result = await writing()
        .status(q)
        .catch(() => failure(q.ref, 'OUTCOME_UNKNOWN'))
    }
    if (state(fresh(c)) !== b) return failure(q.ref, 'WRONG_DOCUMENT')
    if (!('commit' in result)) {
      if (result.status === 'unknown') {
        b.unknown = true
        c.saveIncompleteRef.current = true
      }
      return result
    }
    const path = result.commit.path,
      fileName = path.split(/[\\/]/).pop()!
    b.path = path
    b.grantId = result.commit.grantId
    c.setDoc((prev) => (prev && state(c) === b ? { ...prev, filePath: path, fileName } : prev))
    setLastOpenedWordFile(path)
    window.dispatchEvent(
      new CustomEvent('nexus-word-file-opened', { detail: { filePath: path, fileName } }),
    )
    const now = getWritingRef(c)
    if (!sameRef(now, q.ref) || isDocDirty(fresh(c)) || pendingInput(fresh(c))) {
      c.saveIncompleteRef.current = true
      return {
        status: 'incomplete',
        ok: false,
        ref: now ?? q.ref,
        commit: result.commit,
        dirtyRemaining: true,
      }
    }
    return result
  } finally {
    b.pending--
    c.saveInFlightRef.current = b.pending > 0
  }
}

// A PM history step addresses the original docxIndex space. Keep its immutable
// parse base for the lifetime of this editor. Disk versions advance separately.
type Bound = {
  bindingSession?: boolean
  epoch: number
  expiresAt: number
  ref: DocRef
  grantId: string
  path: string | null
  readOnly: boolean
  body: Editor['state']['doc']
  point: Editor['state']['doc'] | null
  title?: string | null
  context: () => FileActionContext
  stories: WeakMap<object, StoryFrame>
  storyPoint?: StorySnapshot
  media: WeakMap<object, MediaChange>
  side?: string
  pointEncrypted: boolean
  draftSize: number
  unknown?: boolean
  pending: number
  tail: Promise<void>
  paused: boolean
  detach: () => void
  base: ParsedDocFull
  options?: Parameters<typeof zipDocxBytes>[2]
}
const bindings = new WeakMap<Editor, Bound>()
let docGeneration = 0
export function noteDocumentSwapped() {
  docGeneration++
}
export function currentDocGeneration() {
  return docGeneration
}
const fresh = (c: FileActionContext) => c.currentContext?.() ?? c
const writing = () => window.desktop.docxWriting
const uid = () => crypto.randomUUID()
const pendingInput = (c: FileActionContext) => !!(c.pendingInput?.() || c.editor?.view.composing)
function state(c: FileActionContext) {
  const v = c.editor && bindings.get(c.editor)
  if (!v || !c.editor || c.editor.isDestroyed) return null
  const scope = c.writingScope
  if (
    scope &&
    ((scope.workspaceId !== 'current' && scope.workspaceId !== v.ref.workspaceId) ||
      scope.sessionId !== v.ref.sessionId)
  )
    return null
  return v
}
const sideFields = [
  'section',
  'sections',
  'sectionsDirty',
  'trailingStartType',
  'pageColor',
  'header',
  'footer',
  'hfVariants',
  'hfVariantsDirty',
  'sectionHfEdits',
  'titlePg',
  'evenOddHf',
  'pgNumEdit',
  'pgNumDirtySections',
  'pendingNumbering',
  'styleUpserts',
  'comments',
  'watermark',
  'watermarkStyle',
  'watermarkPicture',
  'inkAnnotations',
  'footnotes',
  'endnotes',
  'sources',
  'zoteroDocumentData',
  'themeFonts',
  'themeColors',
  'protection',
  'writeProtection',
  'removePersonalInfo',
] as const
function sideKey(c: FileActionContext) {
  return JSON.stringify([
    c.doc?.encrypted ?? false,
    ...sideFields.map((k) => c[k]),
    ...Object.keys(c)
      .filter((k) => k.endsWith('Dirty'))
      .sort()
      .map((k) => c[k as keyof FileActionContext]),
  ])
}
function attach(
  c: FileActionContext,
  ref: DocRef,
  grantId: string,
  path: string | null,
  readOnly: boolean,
  expiresAt: number,
  base: ParsedDocFull,
  recovered = false,
  encrypted = false,
) {
  const ed = c.editor!
  bindings.get(ed)?.detach()
  const b: Bound = {
    epoch: docGeneration,
    expiresAt,
    pointEncrypted: encrypted,
    draftSize: 0,
    context: () => fresh(c),
    stories: new WeakMap(),
    storyPoint: cleanStory(base, undefined),
    media: new WeakMap(),
    ref: { ...ref },
    grantId,
    path,
    readOnly,
    base,
    body: ed.state.doc,
    point: recovered ? null : ed.state.doc,
    pending: 0,
    tail: Promise.resolve(),
    paused: false,
    detach: () => ed.off('update', update),
  }
  function update({ transaction }: { transaction: import('@tiptap/pm/state').Transaction }) {
    if (!transaction.docChanged || transaction.getMeta('layoutUndoMirror')) return
    if (transaction.getMeta('aiDraft')) {
      b.draftSize = Math.max(
        0,
        b.draftSize + ed.state.doc.content.size - transaction.before.content.size,
      )
      b.body = ed.state.doc
      return
    }
    const prior = transaction.before.attrs.writingStory,
      token = ed.state.doc.attrs.writingStory
    const transition = prior === token ? null : storyTransition(b, prior, token)
    if (transition) {
      const { frame, forward } = transition
      const ctx = fresh(c)
      const saved = b.point?.attrs.writingStory === token && b.storyPoint
      applyStorySnapshot(ctx, b, frame, saved || (forward ? frame.after : frame.before))
      b.ref.sideRevision++
      b.side = sideKey(ctx)
      ctx.dirtyRef.current = true
    }
    if (b.body.attrs.writingMedia !== ed.state.doc.attrs.writingMedia) b.ref.sideRevision++
    b.body = ed.state.doc
    if (isPhasedContentPending()) return
    b.ref.revision++
    if (transition) transition.frame.ref = { ...b.ref }
    // App.onUpdate sets dirty first. Only content with equal marks and attrs
    // can clear that bit, never an uncommitted side edit or password change.
    const live = fresh(c)
    if (
      (transaction.getMeta('history$') || transition) &&
      b.point &&
      ed.state.doc.eq(b.point) &&
      !live.saveIncompleteRef.current &&
      !b.draftSize &&
      b.pointEncrypted === !!live.doc?.encrypted &&
      (!b.side || sideKey(live) === b.side)
    )
      live.dirtyRef.current = false
  }
  bindings.set(ed, b)
  ed.on('update', update)
  c.saveIncompleteRef.current = false
  if (isPhasedContentPending())
    void waitForFullContent().then(() => {
      if (bindings.get(ed) !== b || ed.isDestroyed) return
      b.body = ed.state.doc
      if (!recovered) b.point = b.body
    })
}
/** Storage permission only. Comments/forms can persist a verified change even
 * when the body editor is disabled. ED combines this with its own view flags. */
export function isWritingReadOnly(ctx: FileActionContext): boolean {
  if (!ctx?.doc) return true
  const b = state(ctx)
  if (!b || b.epoch !== docGeneration || b.unknown || b.readOnly || !(b.expiresAt > Date.now()))
    return true
  const live = fresh(ctx)
  return (
    live.doc !== ctx.doc ||
    state(live) !== b ||
    ctx.doc.filePath !== b.path ||
    (ctx.doc.hash || null) !== b.ref.diskHash
  )
}
export function getWritingGrant(ctx: FileActionContext): string | null {
  return state(ctx)?.grantId ?? null
}
export function getWritingRef(ctx: FileActionContext): DocRef | null {
  const b = state(ctx)
  if (!b) return null
  const c = fresh(ctx)
  if (c.editor !== ctx.editor) return null
  const side = sideKey(c)
  if (b.side !== undefined && side !== b.side) {
    b.ref.revision++
    b.ref.sideRevision++
  }
  b.side = side
  if (b.body !== c.editor!.state.doc && !isPhasedContentPending()) {
    b.body = c.editor!.state.doc
    b.ref.revision++
  }
  return { ...b.ref }
}
function docRequest(ctx: FileActionContext) {
  const ref = getWritingRef(ctx),
    grantId = getWritingGrant(ctx)
  return ref && grantId ? { requestId: uid(), ref, grantId } : null
}
export function canLeaveWriting(ctx: FileActionContext, expected?: DocRef): boolean {
  return readyToRelease(ctx, expected, false)
}

function readyToRelease(ctx: FileActionContext, expected: DocRef | undefined, discard: boolean): boolean {
  const c = fresh(ctx),
    b = state(c)
  if (
    c.saveInFlightRef.current ||
    b?.bindingSession ||
    b?.draftSize ||
    b?.pending ||
    c.saveIncompleteRef.current ||
    pendingInput(c) ||
    isPhasedContentPending() ||
    (!discard && isDocDirty(c))
  )
    return false
  if (!expected) return true
  return !!sameRef(getWritingRef(c), expected)
}
/** Keep the old scope until this resolves. On success the caller must publish
 * the returned scope synchronously before refreshing the active listeners. */
export async function bindWritingSession(
  ctx: FileActionContext,
  expected: DocRef,
  sessionId: string,
  canCommit: () => boolean,
): Promise<DocRef | null> {
  const b = state(ctx)
  if (
    !b ||
    b.bindingSession ||
    !ctx.doc ||
    !expected ||
    expected.sessionId !== null ||
    typeof sessionId !== 'string' ||
    !sessionId ||
    sessionId.trim() !== sessionId
  )
    return null
  const q = docRequest(ctx)
  if (!q || !sameRef(q.ref, expected)) return null
  const opening = openGeneration
  const allowed = () => {
    if (!canCommit()) return false
    const live = fresh(ctx)
    return (
      opening === openGeneration &&
      b.epoch === docGeneration &&
      state(live) === b &&
      live.writingScope?.sessionId === null &&
      live.doc === ctx.doc &&
      live.doc?.filePath === b.path &&
      (live.doc.hash || null) === q.ref.diskHash &&
      !b.unknown &&
      b.grantId === q.grantId &&
      b.expiresAt > Date.now() &&
      !b.pending &&
      !b.draftSize &&
      !live.saveInFlightRef.current &&
      !pendingInput(live) &&
      !isPhasedContentPending() &&
      sameRef(getWritingRef(live), q.ref)
    )
  }
  b.bindingSession = true
  let proposal: typeof q | undefined
  let mayBeActive = false
  try {
    if (!allowed()) return null
    const r = await writing().bindSession({ ...q, sessionId })
    if (!r.ok) return null
    proposal = { requestId: q.requestId, ref: r.ref, grantId: r.grantId }
    if (
      !r.grantId ||
      r.grantId === q.grantId ||
      r.ref.generation <= q.ref.generation ||
      !sameRef(r.ref, { ...q.ref, generation: r.ref.generation, sessionId }) ||
      r.expiresAt !== b.expiresAt ||
      !allowed()
    )
      return null
    mayBeActive = true
    const activated = await writing().activate({ ...proposal, action: 'activate' })
    mayBeActive = activated.ok
    if (!activated.ok || activated.expiresAt !== r.expiresAt || !allowed()) return null
    // Retain the original editor, parse base, side maps, save point and history.
    b.ref = { ...r.ref }
    b.grantId = r.grantId
    b.epoch = ++docGeneration
    proposal = undefined
    return { ...b.ref }
  } catch {
    return null
  } finally {
    if (proposal) {
      try {
        const rollback = await writing().activate({ ...proposal, action: 'release' })
        if (mayBeActive && !rollback.ok) b.unknown = true
      } catch {
        if (mayBeActive) b.unknown = true
      }
    }
    b.bindingSession = false
  }
}
export async function unlockWriting(
  ctx: FileActionContext,
  expected: DocRef,
  kind: 'modify' | 'restriction',
  password: string,
): Promise<boolean> {
  const c = fresh(ctx),
    q = docRequest(c)
  if (!q || !sameRef(q.ref, expected) || c.saveInFlightRef.current) return false
  const result = await writing().unlock({ ...q, kind, password })
  const b = state(fresh(ctx))
  if (!b || !result.ok || b.grantId !== q.grantId || !sameRef(getWritingRef(fresh(ctx)), expected))
    return false
  b.readOnly = result.readOnly ?? b.readOnly
  return true
}
export async function setWritingView(ctx: FileActionContext, view: boolean) {
  const q = docRequest(ctx)
  return !!q && (await writing().activate({ ...q, action: view ? 'view' : 'edit' })).ok
}
export async function releaseWriting(ctx: FileActionContext, discard?: DocRef) {
  const q = docRequest(ctx),
    b = state(ctx)
  if (!q || !b || !ctx.editor) return false
  if (discard) {
    if (!sameRef(q.ref, discard) || !readyToRelease(ctx, discard, true)) return false
    const drop = await writing().recovery({ ...q, requestId: uid(), action: 'discard' })
    if (!drop.ok || state(ctx) !== b || !readyToRelease(ctx, discard, true)) return false
  } else if (!canLeaveWriting(ctx, q.ref)) return false
  if (!(await writing().activate({ ...q, action: 'release' })).ok) return false
  if (bindings.get(ctx.editor) === b) {
    b.detach()
    bindings.delete(ctx.editor)
  }
  return true
}
export async function openWriting(
  ctx: FileActionContext,
  input: OpenRequest,
  canCommit: () => boolean = () => true,
): Promise<OpenResult> {
  if (input.cancelChallenge === true) return writing().open(input)
  const gen = ++openGeneration
  const before = ctx.editor?.state.doc
  const allowed = () =>
    canCommit() &&
    ctx.editor?.state.doc === before &&
    (!ctx.doc || canLeaveWriting(ctx)) &&
    !ctx.saveInFlightRef.current
  if (!allowed()) return { ok: false, code: 'WRONG_DOCUMENT' }
  const r = await writing().open(input)
  if (!r.ok) return r
  if (gen !== openGeneration || !allowed()) return { ok: false, code: 'WRONG_DOCUMENT' }
  const loaded = await loadFile(
    ctx,
    { ...r, path: r.path ?? '', hash: r.ref.diskHash ?? '' },
    allowed,
  )
  return loaded === 'ok'
    ? r
    : { ok: false, code: loaded === 'failed' ? 'CORRUPT_PACKAGE' : 'WRONG_DOCUMENT' }
}
export async function writeRecoveryCopy(ctx: FileActionContext): Promise<void> {
  const c = fresh(ctx)
  if (
    !c.doc ||
    !c.editor ||
    state(c)?.bindingSession ||
    c.saveInFlightRef.current ||
    !isDocDirty(c) ||
    pendingInput(c) ||
    isPhasedContentPending()
  )
    return
  try {
    const q = docRequest(c)
    if (!q) return
    const bytes = await buildDocBytes(c)
    if (
      !bytes ||
      getWritingRef(c)?.revision !== q.ref.revision ||
      getWritingGrant(c) !== q.grantId ||
      c.saveInFlightRef.current
    )
      return
    const r = await writing().recovery({
      ...q,
      action: 'write',
      data: Uint8Array.from(bytes).buffer,
    })
    if (!r.ok) c.setStatus('恢复副本未保存 ' + r.code)
  } catch {
    c.setStatus('恢复副本未保存')
  }
}
export async function restoreWriting(ctx: FileActionContext): Promise<boolean> {
  const c = fresh(ctx),
    q = docRequest(c),
    b = state(c)
  if (!c.doc || !q || !b || !canLeaveWriting(c, q.ref)) return false
  const r = await writing().recovery({ ...q, action: 'restore' })
  if (!r.ok || !r.data || !canLeaveWriting(c, q.ref)) return false
  const result = await loadFile(
    c,
    {
      ref: q.ref,
      grantId: q.grantId,
      path: b.path ?? '',
      name: c.doc.fileName,
      hash: q.ref.diskHash ?? '',
      data: r.data,
      encrypted: c.doc.encrypted,
      recovered: true,
    },
    () => canLeaveWriting(c, q.ref),
  )
  if (result !== 'ok') return false
  const current = state(c)!
  current.ref.revision++
  current.paused = !!r.conflict
  return true
}

function failure(ref: DocRef | null, code: string): SaveResult {
  return {
    status: code === 'OUTCOME_UNKNOWN' ? 'unknown' : 'failed',
    ok: false,
    code,
    retryable: false,
    dirtyRemaining: true,
    ref: ref ?? {
      docId: '',
      generation: 0,
      sideRevision: 0,
      revision: 0,
      workspaceId: '',
      sessionId: null,
      diskHash: null,
    },
  }
}
export function saveWriting(
  ctx: FileActionContext,
  options: SaveOptions,
  canCommit?: () => boolean,
): Promise<SaveResult> {
  const b = state(ctx)
  if (!b) return Promise.resolve(failure(null, 'NO_OWNER'))
  if (b.bindingSession) return Promise.resolve(failure(b.ref, 'FILE_BUSY'))
  if (b.draftSize) return Promise.resolve(failure(b.ref, 'LOADING'))
  if (b.pending && b.title !== undefined) return Promise.resolve(failure(b.ref, 'FILE_BUSY'))
  const generation = docGeneration
  b.pending++
  ctx.saveInFlightRef.current = true
  const pass = b.tail
    .then(async () => {
      const c = fresh(ctx)
      if (state(c) !== b || generation !== docGeneration) return failure(b.ref, 'WRONG_DOCUMENT')
      if (b.unknown) return failure(b.ref, 'OUTCOME_UNKNOWN')
      c.saveIncompleteRef.current = false
      try {
        return await saveOnce(c, options, b, canCommit)
      } catch {
        return failure(b.ref, 'IO_FAILED')
      }
    })
    .finally(() => {
      b.pending--
      if (state(ctx) === b) ctx.saveInFlightRef.current = b.pending > 0
    })
  b.tail = pass.then(
    () => {},
    () => {},
  )
  return pass
}
export async function save(
  ctx: FileActionContext,
  saveAs: boolean,
  auto = false,
  newDocName?: string,
  explicitTarget?: ExplicitSaveTarget,
): Promise<boolean> {
  const b = state(ctx)
  if (explicitTarget && (!explicitTarget.overwrite || explicitTarget.path !== b?.path)) {
    explicitTarget.onError?.('GRANT_DENIED')
    return false
  }
  const r = await saveWriting(ctx, {
    requestId: uid(),
    mode: saveAs ? 'saveAs' : newDocName ? 'saveNew' : auto ? 'auto' : 'save',
  })
  if ('code' in r && r.status !== 'canceled' && state(ctx) === b) {
    explicitTarget?.onError?.(r.code)
    const message =
      r.code === 'EXTERNAL_MODIFIED'
        ? '原文件已在外部更改或删除。请另存副本或返回编辑。'
        : t('appSaveFailed', { error: r.code })
    ctx.setStatus(message)
    if (!auto) showToast(message, 'error')
  }
  return r.status === 'saved'
}

/** an MCP-driven explicit output target: write to this absolute path, no dialog */
export interface ExplicitSaveTarget {
  path: string
  overwrite: boolean
  /** receives the main process's reason when the write is refused */
  onError?: (message: string) => void
}

/** the parsed fragment flags every node aiChanged (yellow highlight); a boot-time fill is not a reviewable AI edit */
function stripAiChanged(node: PmNode): PmNode {
  const next: PmNode = { ...node }
  if (next.attrs && 'aiChanged' in next.attrs) next.attrs = { ...next.attrs, aiChanged: false }
  if (next.content) next.content = next.content.map(stripAiChanged)
  return next
}

/**
 * Parse queued create_document content into blocks. The docs chat validates
 * the fragment before queueing, but the pdf chat cannot (the parser lives
 * here), so unparseable HTML falls back to plain-text paragraphs instead of
 * silently dropping the content.
 */
export function aiDocContentNodes(html: string): PmNode[] {
  const numIds = { bullet: BLANK_BULLET_NUM_ID, ordered: BLANK_ORDERED_NUM_ID }
  try {
    const nodes = parseHtmlFragment(html, numIds)
    if (nodes.length > 0) return nodes.map(stripAiChanged)
  } catch {
    /* fall through to the plain-text salvage */
  }
  try {
    // textContent glues adjacent blocks in minified markup — reinsert the
    // block structure as blank lines (and cell gaps as spaces) before parsing
    const spaced = html
      .replace(/<\/(?:td|th)>/gi, ' $&')
      .replace(/<\/(?:p|h[1-6]|li|div|pre|blockquote|tr)>/gi, '$&\n\n')
    const text = new DOMParser().parseFromString(spaced, 'text/html').body.textContent ?? ''
    if (!text.trim()) return []
    return parseHtmlFragment(text, numIds).map(stripAiChanged)
  } catch {
    return []
  }
}

/**
 * Boot-time half of the AI create_document tool: fill the fresh blank
 * document with the queued content (same restricted-HTML pipeline as
 * insert_content), then silently save it under the tool-provided title.
 * The save runs even when nothing could be parsed — the tool already
 * reported the document as created, so an unsaved untitled tab would lie.
 */
export async function applyAiDocContent(
  ctx: FileActionContext,
  content: AiDocContent,
): Promise<void> {
  const { editor, doc } = ctx
  if (!editor || !doc) return
  const nodes = aiDocContentNodes(content.html)
  if (nodes.length > 0) {
    replaceBlockRange(editor, 0, editor.state.doc.childCount - 1, nodes)
    // the document is born with this content: undo must not reach back to empty
    resetEditorHistory(editor)
  }
  await save(ctx, false, true, `${content.title}.docx`)
}

async function saveOnce(
  ctx: FileActionContext,
  options: SaveOptions,
  b: Bound,
  canCommit?: () => boolean,
): Promise<SaveResult> {
  await waitForFullContent()
  ctx = fresh(ctx)
  const { doc, editor } = ctx
  const auto = options.mode === 'auto'
  if (!doc || !editor || state(ctx) !== b) return failure(b.ref, 'WRONG_DOCUMENT')
  if (ctx.writingReadOnly || b.readOnly) return failure(b.ref, 'PROTECTED')
  if (auto && b.paused) return failure(b.ref, 'EXTERNAL_MODIFIED')
  if (pendingInput(ctx)) return failure(b.ref, 'COMPOSING')
  window.dispatchEvent(new Event('ai-docs-commit-tables'))
  ctx = fresh(ctx)
  if (canCommit && !canCommit()) return failure(b.ref, 'STALE_RANGE')
  const snapshot = editor.state.doc
  const q = docRequest(ctx)
  if (!q || state(ctx) !== b || pendingInput(ctx)) return failure(b.ref, 'WRONG_DOCUMENT')
  const side = sideKey(ctx)
  const frozen = {
    ...ctx,
    ...structuredClone(Object.fromEntries(sideFields.map((k) => [k, ctx[k]]))),
  }
  let savedOptions: Bound['options']
  const bytes = await buildDocBytes(frozen, (opts) => {
    savedOptions = opts
  })
  if (!bytes) return failure(q.ref, 'IO_FAILED')
  const reparsed = await parseDocx(bytes)
  if (b.title !== undefined && (reparsed.properties.core.title ?? null) !== b.title)
    return failure(q.ref, 'UNSAFE_ROUNDTRIP')
  const live = () => state(fresh(ctx)) === b && !editor.isDestroyed
  if (!live() || fresh(ctx).writingReadOnly || b.draftSize) return failure(q.ref, 'WRONG_DOCUMENT')
  if (canCommit && !canCommit()) return failure(q.ref, 'STALE_RANGE')
  const request = {
    ...q,
    ...options,
    expectedRevision: q.ref.revision,
    expectedSideRevision: q.ref.sideRevision,
    expectedDiskHash: q.ref.diskHash,
    defaultName: (!b.path && deriveAutoFileName(editor)) || doc.fileName,
    data: Uint8Array.from(bytes).buffer,
  }
  let r: SaveResult
  try {
    r = await writing().save(request)
  } catch {
    try {
      r = await writing().status({ ...q, requestId: options.requestId })
    } catch {
      r = failure(q.ref, 'OUTCOME_UNKNOWN')
    }
  }
  if (!live()) return failure(q.ref, 'WRONG_DOCUMENT')
  if (!('commit' in r)) {
    if (r.status === 'conflict' || r.status === 'unknown') b.paused = true
    if (r.status === 'unknown') {
      b.unknown = true
      ctx.saveIncompleteRef.current = true
    }
    return r
  }
  const savedPath = r.commit.path
  const current = getWritingRef(fresh(ctx))
  if (!current || r.ref.docId !== q.ref.docId || r.ref.generation !== q.ref.generation)
    return failure(q.ref, 'WRONG_DOCUMENT')
  const incomplete =
    !r.ok ||
    snapshot !== editor.state.doc ||
    sideKey(fresh(ctx)) !== side ||
    current.revision !== q.ref.revision ||
    pendingInput(fresh(ctx)) ||
    fresh(ctx).writingReadOnly === true
  b.grantId = r.commit.grantId
  b.path = savedPath
  b.paused = false
  b.ref = { ...current, diskHash: r.commit.diskHash }
  b.point = snapshot
  b.pointEncrypted = !!doc.encrypted
  b.options = savedOptions
  b.storyPoint = cleanStory(reparsed, savedOptions)
  ctx.setDoc((prev) =>
    prev && bindings.get(editor) === b
      ? {
          ...prev,
          isBlank: false,
          filePath: savedPath,
          fileName: savedPath.split(/[\\/]/).pop() ?? prev.fileName,
          hash: r.commit.diskHash,
          parsed: incomplete ? prev.parsed : reparsed,
        }
      : prev,
  )
  try {
    setLastOpenedWordFile(savedPath)
    window.dispatchEvent(
      new CustomEvent('nexus-word-file-opened', {
        detail: { filePath: savedPath, fileName: savedPath.split(/[\\/]/).pop() ?? '' },
      }),
    )
  } catch {}
  if (incomplete) {
    ctx.dirtyRef.current = true
    ctx.saveIncompleteRef.current = true
    ctx.setStatus('仍有未保存的修改')
    return {
      ok: false,
      status: 'incomplete',
      dirtyRemaining: true,
      commit: r.commit,
      ref: { ...b.ref },
    }
  }
  // Do not re-install PM content at a save boundary. Its anchors, undo steps,
  // selection and stored marks remain in the same immutable source coordinate space.
  setLazyMediaHashes(reparsed.extras.lazyMediaHashes)
  setDocFontTable(reparsed.fontTable)
  editor.storage.listNumbering.styles = reparsed.styles
  editor.storage.listNumbering.docDefaults = reparsed.docDefaults
  editor.storage.listNumbering.defs = reparsed.numbering
  applyDocLayoutSettings(editor, reparsed)
  ctx.setDocCss(docStyleCss(reparsed))

  ctx.setSection(readSectionSettings(reparsed))
  ctx.setSections(readSections(reparsed))
  ctx.setSectionDirty(false)
  ctx.setPageColor(readPageColor(reparsed))
  ctx.setPageColorDirty(false)
  ctx.setHeader(
    reparsed.headerText || reparsed.headerHasPageNumber || reparsed.headerParas?.length
      ? {
          text: reparsed.headerText ?? '',
          pageNumber: reparsed.headerHasPageNumber,
          paras: reparsed.headerParas ?? undefined,
        }
      : null,
  )
  ctx.setHeaderDirty(false)
  ctx.setFooter(
    reparsed.footerText || reparsed.footerHasPageNumber || reparsed.footerParas?.length
      ? {
          text: reparsed.footerText ?? '',
          pageNumber: reparsed.footerHasPageNumber,
          paras: reparsed.footerParas ?? undefined,
        }
      : null,
  )
  ctx.setFooterDirty(false)
  ctx.setHfVariants(hfVariantsFromParsed(reparsed))
  resetCrossDocEditState(ctx)
  ctx.setHfVariantsDirty([])
  ctx.setTitlePg(reparsed.titlePg ?? false)
  ctx.setTitlePgDirty(false)
  ctx.setEvenOddHf(reparsed.evenAndOddHeaders ?? false)
  ctx.setEvenOddHfDirty(false)
  ctx.setComments(reparsed.comments)
  ctx.setCommentsDirty(false)
  ctx.setWatermark(reparsed.watermarkText ?? null)
  ctx.setWatermarkDirty(false)
  ctx.setWatermarkStyle(null)
  ctx.setWatermarkPicture(null)
  ctx.setInkAnnotations(annotationsFromParsed(reparsed.inks))
  ctx.setInksDirty(false)
  ctx.setFootnotes(reparsed.footnotes)
  ctx.setEndnotes(reparsed.endnotes)
  ctx.setNotesDirty(false)
  ctx.setSources(reparsed.sources)
  ctx.setSourcesDirty(false)
  ctx.setZoteroDocumentData(reparsed.zoteroDocumentData)
  ctx.setZoteroDocumentDataDirty(false)
  ctx.setThemeFonts(reparsed.themeFonts ?? null)
  ctx.setThemeFontsDirty(false)
  ctx.setThemeColors(reparsed.themeColors ?? null)
  ctx.setThemeColorsDirty(false)
  ctx.setProtection(reparsed.protection)
  ctx.setProtectionDirty(false)
  // no onWriteProtectionLoaded here: saving must not re-lock the session
  ctx.setWriteProtection(reparsed.writeProtection)
  ctx.setWriteProtectionDirty(false)
  ctx.setRemovePersonalInfo(reparsed.removePersonalInfo)
  ctx.setRemovePersonalInfoDirty(false)
  ctx.dirtyRef.current = false
  ctx.setStatus(
    auto ? t('appAutoSavedAt', { time: new Date().toLocaleTimeString() }) : t('appSaved'),
  )
  if (!auto) showToast(t('appSaved'))
  b.side = undefined
  return { ...r, ref: { ...b.ref } }
}

/**
 * Print via the pagination preview so each printed sheet is exactly one editor page
 * (WYSIWYG). Printing the continuous canvas instead would let Chromium auto-paginate:
 * middle pages lose the per-page top/bottom margins and the breaks drift from the
 * editor. Opens the Word-style print dialog (preview + range); the pagination
 * preview is mounted (visually hidden behind the dialog) as its print source.
 */
export function printDoc(ctx: FileActionContext): void {
  if (!ctx.doc) return
  // the print sheet prints the live preview pages: needs the whole document mounted
  if (isPhasedContentPending()) {
    void waitForFullContent().then(() => printDoc(ctx))
    return
  }
  if (!document.querySelector('.pagination-preview')) {
    ctx.printAutoOpenedPreviewRef.current = true
    ctx.setShowPagePreview(true)
  }
  ctx.setShowPrintDialog(true)
}

type PrintGroup = { w: number; h: number; from: number; to: number }

function chunkPrintGroups(groups: PrintGroup[], size: number): PrintGroup[] {
  const chunked: PrintGroup[] = []
  for (const g of groups) {
    for (let s = g.from; s <= g.to; s += size) {
      chunked.push({ w: g.w, h: g.h, from: s, to: Math.min(s + size - 1, g.to) })
    }
  }
  return chunked
}

async function printGroupsMerged(
  ctx: FileActionContext,
  fileName: string,
  pvPages: HTMLElement[],
  groups: PrintGroup[],
  scale: number,
  outPath?: string,
): Promise<boolean> {
  const parts: string[] = []
  // every printToPDF flips the whole document between print and screen media;
  // pv-exporting parks the covered editor's subtree layout for the export's
  // duration so each flip only relays out the group's own pages (hundreds of
  // table-heavy pages otherwise stall Chromium's print for minutes per chunk)
  const appRoot = document.querySelector('.app')
  appRoot?.classList.add('pv-exporting')
  try {
    const queue = [...groups]
    while (queue.length > 0) {
      const g = queue.shift() as PrintGroup
      pvPages.forEach((page, i) => {
        page.classList.toggle('pv-print-skip', i < g.from || i > g.to)
        page.classList.toggle('pv-print-tail', i === g.to)
      })
      const part = await window.desktop.printPdfBuffer(g.w, g.h, scale)
      if (part.ok && part.base64) {
        parts.push(part.base64)
        continue
      }
      if (g.to > g.from) {
        // Chromium rejects heavy print jobs non-deterministically; bisect the
        // failed range so each retry carries fewer pages
        const mid = Math.floor((g.from + g.to) / 2)
        queue.unshift({ ...g, to: mid }, { ...g, from: mid + 1 })
        continue
      }
      ctx.setStatus(t('appExportPdfFailed', { error: part.error ?? t('appPrintGroupFailed') }))
      return false
    }
  } finally {
    appRoot?.classList.remove('pv-exporting')
    pvPages.forEach((page) => page.classList.remove('pv-print-skip', 'pv-print-tail'))
  }
  const result = await window.desktop.saveMergedPdf(fileName, parts, outPath)
  const mixed = groups.some((g) => g.w !== groups[0].w || g.h !== groups[0].h)
  ctx.setStatus(
    result.ok
      ? mixed
        ? t('appExportedPdfMixed', { path: result.path ?? '', n: parts.length })
        : t('appExportedPdf', { path: result.path ?? '' })
      : result.error
        ? t('appExportPdfFailed', { error: result.error })
        : t('appExportPdfCanceled'),
  )
  return result.ok
}

/** Park the export until the preview mounts; the App effect re-runs it and settles the promise. */
function deferExportToPreview(ctx: FileActionContext, outPath?: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const prev = ctx.pendingMixedExportRef.current
    if (prev) prev.resolve(false)
    ctx.pendingMixedExportRef.current = { outPath, resolve }
    ctx.setShowPagePreview(true)
    ctx.bumpPendingExportTick()
  })
}

// Concurrent exports would trample each other's pv-print-skip classes and
// interleave print jobs; while one is printing, further calls report busy.
// A parked deferral must not hold the flag (its resume call has to get
// through), so the defer paths return without await: the finally runs at
// return time and the flag clears while the export is parked.
let printJobActive = false

/** Resolves true only when a PDF was written to disk. */
export async function exportPdf(ctx: FileActionContext, outPath?: string): Promise<boolean> {
  const { doc } = ctx
  if (!doc) return false
  await waitForFullContent()
  if (printJobActive) {
    ctx.setStatus(t('appExportingPdf'))
    return false
  }
  printJobActive = true
  try {
    ctx.setStatus(t('appExportingPdf'))
    // with the pagination preview open: group by actual pv-page size. Mixed paper →
    // print group by group (other pages hidden for printing), then merge in page order
    // with pdf-lib; each page keeps its section's paper size
    const pvPages = [...document.querySelectorAll('.pv-page')] as HTMLElement[]
    if (pvPages.length > 0) {
      const scale = setPrintZoom()
      const pxToTwips = (px: number) => Math.round((px / 96) * 1440)
      let groups: PrintGroup[] = []
      pvPages.forEach((page, i) => {
        const w = pxToTwips(parseFloat(page.style.width))
        const h = pxToTwips(parseFloat(page.style.height))
        const last = groups[groups.length - 1]
        if (last && last.w === w && last.h === h) last.to = i
        else groups.push({ w, h, from: i, to: i })
      })
      // Chromium's printToPDF can fail outright or paint later pages blank when
      // one job carries many heavy pages (40 table-heavy pages fail reliably;
      // repeated failed jobs can take down the renderer). Chunk through the
      // group-merge path so each print job stays small.
      const PRINT_CHUNK = 10
      if (pvPages.length > PRINT_CHUNK) groups = chunkPrintGroups(groups, PRINT_CHUNK)
      if (groups.length > 1) {
        return await printGroupsMerged(ctx, doc.fileName, pvPages, groups, scale, outPath)
      }
      // preview open but uniform paper: single export at the preview size
      const g = groups[0]
      if (g) {
        const result = await window.desktop.exportPdf(doc.fileName, g.w, g.h, outPath, scale)
        if (result.ok) {
          ctx.setStatus(t('appExportedPdf', { path: result.path ?? '' }))
          return true
        }
        if (!result.error) {
          ctx.setStatus(t('appExportPdfCanceled'))
          return false
        }
        // whole-document print job failed: retry the same pages in smaller jobs
        // and merge (the failed attempt already authorized result.path)
        const retryPath = outPath ?? result.path
        if (pvPages.length > 1 && retryPath) {
          ctx.setStatus(t('appExportingPdf'))
          return await printGroupsMerged(
            ctx,
            doc.fileName,
            pvPages,
            chunkPrintGroups([g], PRINT_CHUNK / 2),
            scale,
            retryPath,
          )
        }
        ctx.setStatus(t('appExportPdfFailed', { error: result.error }))
        return false
      }
    }
    // preview closed: mixed paper auto-opens the preview and uses the merge path; uniform paper exports directly
    const sizeKey = (w: number, h: number) => `${w}x${h}`
    const counts = new Map<string, { w: number; h: number; n: number }>()
    const list =
      ctx.sections.length > 0
        ? ctx.sections.map((sec) => sec.settings)
        : ctx.section
          ? [ctx.section]
          : []
    for (const st of list) {
      const key = sizeKey(st.pageWidth, st.pageHeight)
      const cur = counts.get(key) ?? { w: st.pageWidth, h: st.pageHeight, n: 0 }
      cur.n += 1
      counts.set(key, cur)
    }
    // headers/footers exist once on the edit canvas (not once per page), so direct
    // print would show them on the last page only — force the preview-merge path too
    const mixedPaper = counts.size > 1
    if (
      mixedPaper ||
      hasPrintableHeaderFooter({
        edited: [
          ctx.header,
          ctx.footer,
          ...(ctx.titlePg ? [ctx.hfVariants.headerFirst, ctx.hfVariants.footerFirst] : []),
          ...(ctx.evenOddHf ? [ctx.hfVariants.headerEven, ctx.hfVariants.footerEven] : []),
          ...Object.values(ctx.sectionHfEdits),
        ],
        sections: ctx.sections,
        hfParts: doc.parsed.hfParts ?? undefined,
        evenOddHf: ctx.evenOddHf,
      })
    ) {
      if (mixedPaper) ctx.setStatus(t('appMixedExportOpening'))
      return deferExportToPreview(ctx, outPath)
    }
    const major = [...counts.values()][0]
    const result = await window.desktop.exportPdf(
      doc.fileName,
      major?.w ?? ctx.section?.pageWidth ?? 12240,
      major?.h ?? ctx.section?.pageHeight ?? 15840,
      outPath,
    )
    if (result.ok) {
      ctx.setStatus(t('appExportedPdf', { path: result.path ?? '' }))
      return true
    }
    if (!result.error) {
      ctx.setStatus(t('appExportPdfCanceled'))
      return false
    }
    // direct print of a heavy canvas failed: reroute through the preview so the
    // retry can print in chunks; the failed attempt already authorized result.path
    return deferExportToPreview(ctx, outPath ?? result.path)
  } finally {
    clearPrintZoom()
    printJobActive = false
  }
}

/** PNG resolution of "Export as Images" (2x the 96 dpi screen page) */
const IMAGE_EXPORT_DPI = 192

/** Export as images: the PDF export (same pagination, mixed paper and chunking)
    runs against a temp file, which pdf.js then rasterizes one page per PNG into
    the picked folder. Resolves true only when every page was written. */
export async function exportImages(ctx: FileActionContext): Promise<boolean> {
  const { doc } = ctx
  if (!doc) return false
  const target = await window.desktop.pickExportImagesTarget()
  if (!target) return false
  ctx.setStatus(t('appExportingImages'))
  const fail = (error: string) => {
    ctx.setStatus(t('appExportImagesFailed', { error }))
    return false
  }
  // The PDF stage keeps its own status lines (progress, busy, cancel, failure
  // already say what happened); only its two success lines are hidden, the
  // image stage replaces them
  const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pdfDone = [
    new RegExp(`^${esc(t('appExportedPdf', { path: target.pdfPath }))}$`),
    new RegExp(
      `^${esc(t('appExportedPdfMixed', { path: target.pdfPath, n: '@N@' })).replace('@N@', '\\d+')}$`,
    ),
  ]
  const staged: FileActionContext = {
    ...ctx,
    setStatus: (s) => {
      if (!pdfDone.some((re) => re.test(s))) ctx.setStatus(s)
    },
  }
  if (!(await exportPdf(staged, target.pdfPath))) {
    void window.desktop.takeExportPdf(target.pdfPath)
    return false
  }
  const pdf = await window.desktop.takeExportPdf(target.pdfPath)
  if (!pdf.ok || !pdf.base64) return fail(pdf.error ?? '')
  const baseName = doc.fileName.replace(/\.docx$/i, '')
  try {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
    const { default: workerUrl } = await import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url')
    pdfjs.GlobalWorkerOptions.workerSrc = workerUrl
    const bytes = Uint8Array.from(atob(pdf.base64), (c) => c.charCodeAt(0))
    const task = (pdfjs.getDocument as any)({ data: bytes, useWasm: false })
    const pdfDoc = await task.promise
    try {
      const count = pdfDoc.numPages
      ctx.setStatus(t('appExportImagesProgress', { count }))
      const pad = count >= 100 ? 3 : 2
      const canvas = document.createElement('canvas')
      for (let i = 1; i <= count; i++) {
        const page = await pdfDoc.getPage(i)
        const viewport = page.getViewport({ scale: IMAGE_EXPORT_DPI / 72 })
        canvas.width = Math.round(viewport.width)
        canvas.height = Math.round(viewport.height)
        await (page.render as any)({
          canvas,
          canvasContext: canvas.getContext('2d')!,
          viewport,
        }).promise
        page.cleanup()
        const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/png'))
        if (!blob) return fail('PNG encoding failed')
        const png = await blob.arrayBuffer()
        let b64 = ''
        const u8 = new Uint8Array(png)
        for (let o = 0; o < u8.length; o += 0x8000) {
          b64 += String.fromCharCode(...u8.subarray(o, o + 0x8000))
        }
        const r = await window.desktop.writeExportImage(
          target.dir,
          `${baseName}-${String(i).padStart(pad, '0')}.png`,
          btoa(b64),
        )
        if (!r.ok) return fail(r.error ?? '')
      }
      ctx.setStatus(t('appExportImagesDone', { count, dir: target.dir }))
      return true
    } finally {
      await task.destroy()
    }
  } catch (err) {
    return fail(String(err))
  }
}

/** Resolves true only when an HTML file was written to disk. */
export async function exportHtml(ctx: FileActionContext, outPath?: string): Promise<boolean> {
  const { doc, editor } = ctx
  if (!doc || !editor) return false
  await waitForFullContent()
  ctx.setStatus(t('appExportingHtml'))
  const root = editor.view.dom as HTMLElement
  const textWidthPx = Number.parseFloat(
    getComputedStyle(root).getPropertyValue('--section-content-w'),
  )
  const html = buildStandaloneHtml(root, {
    title: doc.fileName.replace(/\.docx$/i, ''),
    lang: getLang(),
    textWidthPx: Number.isFinite(textWidthPx) ? textWidthPx : root.clientWidth,
  })
  const result = await window.desktop.exportHtml(doc.fileName, html, outPath)
  ctx.setStatus(
    result.ok
      ? t('appExportedHtml', { path: result.path ?? '' })
      : result.error
        ? t('appExportHtmlFailed', { error: result.error })
        : t('appExportHtmlCanceled'),
  )
  return result.ok
}
