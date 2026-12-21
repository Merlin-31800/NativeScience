// Derived from GenOffice Docs 0688a850 (Copyright 2026 Mainfunc, Inc., Apache-2.0).
// Modified for Native Science DW-001. See third-party/GenOffice-0688a850/CHANGES.md.
import { DOC_CSS_COMMITTED_EVENT } from './editor/cjk-punct-shrink'
import { justifyShrinkPluginKey } from './editor/justify-shrink'
import { MATH_WRAP_CHANGED_EVENT } from './editor/math-wrap'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react'
import type { CSSProperties, MouseEvent as ReactMouseEvent, SetStateAction } from 'react'
import { EditorContent, useEditor } from '@tiptap/react'
import type { Editor } from '@tiptap/core'
import { handleDocsControl, type ControlRequest } from './control'
import { DOMParser as PmDOMParser, type Mark as PmMark, Slice as PmSlice } from '@tiptap/pm/model'
import { EditorState, NodeSelection, type Transaction } from '@tiptap/pm/state'
import { DocAttrStep } from '@tiptap/pm/transform'
import { Dropdown, ImageViewer, useAutoSavePref } from '@genoffice/ui'
import { gotoComment, wordRangeAtCaret } from './editor/comments'
import { setInactiveSelectionShown } from './editor/inactive-selection'
import { markdownPasteHtml } from './editor/markdown-paste'
import { pasteTextSlice, singleCellPasteText } from './editor/paste-text'
import {
  imageFilesFromDataTransfer,
  insertImageFilesAtCoords,
  isImageFileDrag,
} from './editor/image-drop'
import {
  caretFontSlots,
  fillMissingRunFonts,
  isForeignPasteHtml,
  pushDownWebInlineStyles,
} from './editor/paste-web-html'
import {
  beginForeignPaste,
  caretParaFormat,
  caretStyleMark,
  consumeForeignPaste,
  defaultPasteMode,
  lastForeignPasteMode,
  mergeFormattingFragment,
  stashPastePayload,
  takeTextReroute,
} from './editor/paste-options'
import { PasteOptionsChip } from './components/PasteOptionsChip'
import {
  BLANK_BULLET_NUM_ID,
  BLANK_ORDERED_NUM_ID,
  DEFAULT_SECTION,
  applyPageNumType,
  applySectionSettings,
  applySectionStartType,
  applyTitlePg,
  type Block,
  type CommentInfo,
  type CustomNumberingLevel,
  type DocProtection,
  type WriteProtection,
  nextNoteId,
  type HeaderFooter,
  type HfImage,
  type NoteInfo,
  type SectionInfo,
  type SectionSettings,
  type SourceInfo,
  pendingHeadingLevel,
  pictureWatermarkPreviewImage,
  type StyleUpsert,
  type ThemeColors,
  type ThemeFonts,
  type PictureWatermarkSpec,
  type WatermarkSpec,
} from '@genoffice/docx-engine'
import type { AiDocContent, AiSettings, OpenDocxResult } from '../shared/ipc'
import { AI_PROVIDERS } from '../shared/ipc'
import { ZoteroDocumentController } from './zotero/controller'
const AI_REVISION_AUTHOR = 'AI Assistant'
import { carryDocSeen } from './ai/tools'
import type { AiCommentsAccess, AiDocExtras, AiHeaderFooterAccess } from './ai/tools'
import { resolveHfSection } from './ai/header-footer-section'
import type { AiStyleInfo } from './ai/style-ops'
import { applyResolvedPageSetup, describeSection, type AiPageSetupAccess } from './ai/page-setup'
import { fitRelativeShapes, pageGeometryKey } from './editor/shape-size'
import { patchPendingSectPr, sectionIndexAtBlock } from './ai/pending-sections'
import { protectedNoteMarkBlock, type AiNotesAccess } from './ai/note-ops'
import { applyHfText, hfEditText } from './editor/hf-text'
import { textColorValue } from './editor/text-color'
import { textOutlineCssValue } from './editor/text-outline'
import { EDIT_QUEUE_MAX, selectionForAnchor, type DocsEditQueueItem } from './ai/edit-queue'
import { navigateToBlock } from './ai/doc-nav'
import { blockRangePositions, buildDocumentContext, type SelectionScope } from './ai/protocol'
import { addQueueAnchor, clearQueueAnchors, removeQueueAnchors } from './editor/ai-queue-anchors'
import { asianCharCount, countWords, nonAsianWordCount, leafTextForWordCount, listLabelText, selectedWordCount } from './word-count'
import { CommentsPanel } from './components/CommentsPanel'
import { ReviewingPane } from './components/ReviewingPane'
import { DocsQueueDock } from './components/DocsQueueDock'
import { AiAskPopover } from './components/AiAskPopover'
import { EquationModal } from './components/EquationModal'
import { HeaderFooterArea } from './components/HeaderFooterArea'
import { PageFootnotes, PageEndnotes } from './components/PageNoteAreas'
import { endnoteHomesOf, groupSectionEndnotes, setSectionEndnotes } from './editor/section-endnotes'
import { noteMarkText, type NoteKind } from './note-format'
import { syncVerticalCellBoxes } from './editor/vertical-cell-boxes'
import { PaginationPreview } from './components/PaginationPreview'
import { PrintDialog } from './components/PrintDialog'
import {
  appendEndnotesBlock,
  appendFloatSpillBlock,
  assignSections,
  bumpLineSampleFontEpoch,
  endnotesAnchorY,
  effectiveHfRefs,
  createLineRectsCache,
  anchorElement,
  lineStartAnchor,
  liveSections,
  nextLineAnchor,
  measureBlocks,
  docGridPitchPt,
  type LineAnchor,
  hfVariantOf,
  pageNumbers,
  sliceWithLineSplit,
  type SliceOutputs,
  tableRowFlags,
  type BlockBox,
  type BlockMeta,
  type PageNoteItem,
  pageAt,
  singleCutCell,
  columnLayoutSpecs,
  widthPassGate,
  newWidthPassState,
  resetWidthPassHistory,
  vAlignShiftSpecs,
  verticalTextSpecs,
  blockInlineExtraPx,
  sectionVertical,
  sectionTopMarginSpecs,
  sectionWidthSpecs,
  paperWidthPx,
  pageLeftPx,
  sectionGridPitchPt,
  sectionGridPitchSpecs,
  docCharCellPt,
  docRightIndentPt,
  sectionRightIndentPt,
  sectionCharCellSpecs,
  sectionRightIndentSpecs,
  singleByteCharSpacePt,
  docCharSpacePt,
  sectionCharSpaceSpecs,
  type ColumnBlockPlacement,
  sectionBidi,
  sectionColGeom,
  sectionColumns,
  sectionFirstPages,
  sectionGeoms,
  sectionPageBox,
  canvasContentTopPx,
  effectiveTopPx,
  effectiveBottomPx,
  formatPageNumber,
  visiblePageCount,
  type SectionGeom,
  type SectionHfHeights,
  type PageSlice,
} from './pagination'
import { charCellSpacingCss, gridBaseSizePt } from './char-grid'
import { gridRunKey, gridRunPlugin } from './editor/char-grid-runs'
import {
  GAP_BAND,
  alignGapHfStrips,
  alignTableGapFills,
  clearFloatShifts,
  floatFlowChangedMeta,
  insideFloatTable,
  setFloatVShifts,
  setOversizeClips,
  setPageGaps,
  setRowFills,
  syncAnchorBands,
  syncCutOverlays,
  syncFloatShifts,
  syncPageBorders,
  syncPageSheets,
  clampCellBoxTops,
  clampCellImageTops,
  pageBorderStyleOf,
  type PageGapSpec,
  LayoutBatch,
} from './editor/pagination-gaps'
import { setColumnLayout } from './editor/column-layout'
import { syncColumnRules } from './editor/column-rules'
import { syncDraftBreaks } from './editor/draft-view'
import { syncLineNumbers } from './editor/line-numbers'
import {
  BALLOON_MODE_KEY,
  InlineThreadTags,
  inlineThreadKey,
  loadBalloonMode,
} from './editor/revision-balloons'
import {
  MARKUP_AREA_W,
  type MarginThread,
  clearMarginAnnotations,
  syncMarginAnnotations,
} from './editor/margin-annotations'
import {
  bumpHfProbeFontEpoch,
  exitAllHfEditing,
  hfHasVisibleContent,
  hfReservedHeightPx,
  hfStripGeom,
  makeGapHfEl,
  makeHfFloatImgEl,
  type HfFloatBox,
} from './editor/hf-dom'
import { hfFooterLine, hfLayoutHeader, hfPhantomSpec } from './hf-phantom'
import { makeHfFormatEditor } from './editor/hf-rich'
import {
  cssFontFamily,
  estimateFootnoteHeight,
  resolveNoteStyle,
  noteRunStyle,
  hfHeaderGeom,
  footnoteLineHeightPx,
  noteLineHeightPx,
  textHasCjk,
} from './line-metrics'
import { saveUntilPersisted } from './save-until-persisted'
import { SPELLCHECK_KEY, spellcheckEnabled } from './spellcheck-pref'
import { cachedByDoc } from './doc-cache'
import { useShallowStable, useStableCallbacks } from './use-stable'
import { FindPanel } from './components/FindPanel'
import { separatorRow, type SeparatorRow } from './note-separator'
import { liveNoteRefs, resolvePageFootnotes, syncNoteRefSupDisplay } from './footnote-pagination'
import { densityLabels } from './components/density-labels'
import { Ribbon } from './components/Ribbon'
import { computeFormatState } from './components/ribbon-format-state'
import { IconRedo, IconSave, IconUndo } from './components/icons'
import {
  LinkInsertModal,
  TableInsertModal,
  applyParagraphStyle,
  clearParagraphFormatting,
  insertImageFromDataUrl,
  insertImageViaDialog,
  insertPageBreakAt,
  setParaAttrs,
  type InkPenSettings,
  type RevisionDisplayMode,
  type ViewMode,
} from './components/ribbon-tabs'
import { ComparePanel } from './components/ComparePanel'
import { TableSortModal } from './components/TableSortModal'
import { buildCompareFinalBlocks } from './editor/compare-docx'
import { findTableAtSelection } from './editor/table-sort'
import { zipDocxBytes } from './zip-save'
import {
  EditorContextMenu,
  FontDialog,
  ParagraphDialog,
  type ContextMenuState,
} from './components/ContextMenu'
import { PromptModal } from './components/PromptModal'
import { ShortcutsDialog } from './components/ShortcutsDialog'
import { WordCountDialog, type DocStats } from './components/WordCountDialog'
import { applyCase, nextCaseMode, selectionText } from './editor/case-transform'
import { stepHangingIndent, stepParagraphIndent } from './editor/indent'
import { PasswordDialog } from './components/PasswordDialog'
import { ProtectDialog, type ProtectDialogResult } from './components/ProtectDialog'
import { t, useI18n } from './i18n/locale'
import { TocEntryController, requestTocMark } from './components/MarkTocEntryDialog'
import {
  getActiveSubEditor,
  setActiveSubEditor,
  subscribeSubEditorState,
} from './editor/active-editor'
import type { CompareEntry } from './editor/compare'
import { collectHeadings } from './editor/headings'
import { stylerefText, type StylerefEntry } from './editor/styleref'
import type { LayoutSnapshot } from './editor/layout-history'
import { LayoutUndoExtension } from './editor/layout-undo-extension'
import { scopedTocTarget, titleRanges, updateTocField } from './editor/title-toc'
import { TocSettings } from './components/TocSettings'
import { applyTocPageDisplays } from './editor/toc-refresh'
import {
  distinctRevisionAuthors,
} from './editor/revisions'
import { setSelectionAlign } from './editor/direction'

import {
  editorExtensions,
  findFloatImageAt,
  resolvedCommentsPluginKey,
  revisionDisplayState,
} from './editor/extensions'
import { refreshNumberRefs, refreshPageRefs, interfaceWords } from './editor/number-refs'
import { fieldRangeAt, toggleAllFieldCodes, toggleFieldCodes } from './editor/field-codes'
import { datePictureOf, formatDatePicture, toFullWidth, wantsFullWidth } from './editor/date-picture'
import { formattingMarksPluginKey, sectionBreakMap } from './editor/formatting-marks'
import { setDkColor } from './editor/dark-page'
import { useUiThemeIsDark } from './ui-theme'
import { type InkAnnotation, type InkTool } from './editor/ink'
import { InkOverlay } from './components/InkOverlay'
import { revealStory, sameVersion, readStories, commitStories, commitBatch } from './editor/story-revisions'
import { collectRevisions, gotoRevision, type TrackChangesStorage,
  type StoryRevision, revisionShown, showBodyRevision, visibleRevisions } from './editor/revisions'
import { MultipageGrid } from './components/MultipageGrid'
import { multipageColumns, multipageZoomForColumns } from './multipage'
import { useMultipage } from './use-multipage'
import { DOCS_ZOOM_MIN, DOCS_ZOOM_MAX, clampDocsZoom, fitRatio } from './view-zoom'
import { NavPane } from './components/NavPane'
import { useStoredFlag } from './stored-flag'
import { Ruler, rulerDims } from './components/Ruler'
import { RulerBar, rulerBarHeight } from './components/RulerBar'
import { VRuler, vrulerBarWidth } from './components/VRuler'
import { ImageWrapPopover } from './components/ImageWrapPopover'
import { docBodyFont, docLineFactor, docStyleCss, docThemeCss } from './doc-style-css'
import { previewStyleDefinitions } from '@genoffice/docx-engine/style-preview'
import { isDocDirty } from './doc-dirty'
import { showToast } from './components/toast-bus'
import {
  EMPTY_HF_VARIANTS,
  hfFromPart,
  restingHfAreaVariant,
  type DocState,
  type HfVariantKey,
  type HfVariantsState,
  type HfView,
  type PendingNumbering,
} from './doc-state'
import {
  applyAiDocContent as applyAiDocContentImpl,
  exportPdf as exportPdfImpl,
  exportHtml as exportHtmlImpl,
  exportImages as exportImagesImpl,
  loadFile as loadFileImpl,
  newFile as newFileImpl,
  printDoc as printDocImpl,
  restoreWriting, unlockWriting, prepareWritingStoryRollback, applyWritingStory, type WritingStoryState,
  buildDocBytes, applyWritingMedia, saveWritingTitle, relocateWriting,
  bindWritingSession, isWritingReadOnly, getWritingRef, getWritingGrant, saveWriting, openWriting, canLeaveWriting, releaseWriting, setWritingView,
  writeRecoveryCopy as writeRecoveryCopyImpl,
  type FileActionContext,
  type PendingPdfExport,
} from './file-actions'
import { getLastOpenedWordFile } from './persistence'
import { isPhasedContentPending, waitForFullContent } from './phased-content'
import { preparePictures, REDUCE_PPI, type ReducePpi } from './reduce-pictures'
import { planMediaReduction, type MediaReductionPlan } from '@genoffice/docx-engine'
import { canSelectChartData, selectChartForData } from './editor/convert'
import type { DocRef, DocRequest, OpenRequest, SaveResult } from '@shared/docxWriting'
import { flushSync } from 'react-dom'
import type { WritingReceipt, WritingTurn } from '@shared/docxWriting'
import { captureAnchor, generateWriting } from './ai/writing'
import { bindDocumentWriting, confirmWritingTool, recordWritingReceipt, captureDocumentSelection, documentSelection } from './components/DocumentWriting'
import { useLayoutStore } from '../../workspace/layout-store'

/** min gap between whole-document pagination passes while a phased open streams its tail */
const STREAMING_PASS_GAP_MS = 1500
/** passes wait at least this many times their own duration while streaming */
const STREAMING_PASS_DUTY = 4
const STREAMING_PASS_GAP_MAX_MS = 15_000
/** after an edit, the pass waits this many times its own last duration (300 ms floor) */
const EDIT_PASS_DUTY = 3
const EDIT_PASS_DEBOUNCE_MAX_MS = 2000
const WORD_COUNT_THROTTLE_MS = 400
/** consecutive follow-up passes a pass may schedule for itself */
const MAX_FOLLOW_UP_PASSES = 6
import { runHeadlessDocumentExport } from './headless-export'
import { installMcpBridge } from './mcp-bridge'
import { createNativeDraftSave } from './native-draft-save'
import {
  allocateListNumId as allocateListNumIdImpl,
  continueNumbering as continueNumberingImpl,
  createCustomListDef as createCustomListDefImpl,
  restartNumbering as restartNumberingImpl,
  type NumberingContext,
} from './numbering-actions'
import {
  addInk as addInkImpl,
  addCommentAt as addCommentAtImpl,
  cancelNewComment as cancelNewCommentImpl,
  clearInks as clearInksImpl,
  compareWithFile as compareWithFileImpl,
  deleteAllComments as deleteAllCommentsImpl,
  deleteComment as deleteCommentImpl,
  deleteNote as deleteNoteImpl,
  editComment as editCommentImpl,
  handleRevision as handleRevisionImpl,
  removeInks as removeInksImpl,
  replyToComment as replyToCommentImpl,
  resolveComment as resolveCommentImpl,
  startNewComment as startNewCommentImpl,
  submitNewComment as submitNewCommentImpl,
  submitNote as submitNoteImpl,
  type NotePrompt,
  type ReviewContext,
  type RevisionScope,
} from './review-actions'

const IS_MAC = navigator.platform.toLowerCase().includes('mac')

const twipsToPx = (twips: number) => (twips / 1440) * 96

/** tiny stable string hash for decoration keys */
function hashStr(str: string): number {
  let h = 0
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) | 0
  return h
}

const EMPTY_BLOCKS: Block[] = []

// O(doc) derivations cached by PM doc reference: caret moves and unrelated
// state updates reuse the last result instead of re-walking the whole document
// GenOffice Docs 0688a850. Keep words in adjacent paragraphs and cells separate.
const wordCountOfDoc = (() => {
  type Doc = Parameters<typeof listLabelText>[0]
  const counts = new WeakMap<Doc, { defs: unknown; words: number }>()
  return (doc: Doc, defs: Parameters<typeof listLabelText>[1]) => {
    const hit = counts.get(doc)
    if (hit && hit.defs === defs) return hit.words
    const text = doc.textBetween(0, doc.content.size, ' ', leafTextForWordCount)
    const words = countWords(text) + countWords(listLabelText(doc, defs))
    counts.set(doc, { defs, words })
    return words
  }
})()
const revisionCountOfDoc = cachedByDoc((d) => collectRevisions(d).length)

/**
 * Document position of a measured line-start DOM anchor. posAtDOM works from the DOM
 * tree, unlike posAtCoords whose viewport hit-testing returns degenerate positions for
 * lines scrolled off-screen (which misplaced page-break markers into table bodies,
 * inflating the canvas table by a phantom anonymous row and skewing pagination).
 */
function posFromAnchor(view: Editor['view'], anchor: LineAnchor): number | undefined {
  try {
    // element anchors (picture-only lines): address the position before the
    // element via its parent + child index (offset semantics inside an atom
    // leaf's own DOM are undefined)
    const pos =
      anchor.node instanceof Element
        ? anchor.node.parentNode
          ? view.posAtDOM(
              anchor.node.parentNode,
              Array.prototype.indexOf.call(anchor.node.parentNode.childNodes, anchor.node),
            )
          : -1
        : view.posAtDOM(anchor.node, anchor.charOffset)
    return pos >= 0 ? pos : undefined
  } catch {
    return undefined
  }
}

/** Clean pasted Word/web HTML: mso conditional comments, <o:p>, and unwrapping <li><p>x</p></li>;
 *  foreign fragments also get block-level font/size/color pushed down onto
 *  spans so whole-paragraph web copies keep their formatting (r181) */
function cleanPastedHtml(html: string): string {
  const cleaned = unwrapSingleCellTable(
    html
      .replace(/<!--\[if[\s\S]*?<!\[endif\]-->/g, '')
      .replace(/<o:p>[\s\S]*?<\/o:p>/g, '')
      .replace(/<li([^>]*)>\s*<p[^>]*>([\s\S]*?)<\/p>\s*<\/li>/g, '<li$1>$2</li>'),
  )
  return isForeignPasteHtml(html) ? pushDownWebInlineStyles(cleaned) : cleaned
}

/** Plain text for a text-mode paste whose clipboard carries no text/plain
 *  flavor (some apps write HTML only) — the fragment's text content with
 *  block boundaries as line breaks. */
function htmlFallbackText(html: string): string {
  if (!html) return ''
  try {
    const body = new window.DOMParser().parseFromString(html, 'text/html').body
    for (const block of body.querySelectorAll('p,div,li,tr,h1,h2,h3,h4,h5,h6,br')) {
      block.after(body.ownerDocument.createTextNode('\n'))
    }
    return (body.textContent ?? '').replace(/\n{2,}/g, '\n').trim()
  } catch {
    return ''
  }
}

// The per-paste foreign-HTML handshake (mode selection, chip payload) lives
// in editor/paste-options.ts: the paste DOM handler and the ribbon Paste
// button arm it (the clipboard is parsed BEFORE handlePaste runs, so the
// mode must be decided when the paste event arrives), transformPasted and
// the handlePaste lanes consume it. Our own clipboard HTML keeps its exact
// run marks, plain-text pastes go through pasteTextSlice, and drops never
// arm anything.

/**
 * Word parity: pasting a copy of a SINGLE spreadsheet cell inserts its
 * content as text, not a 1x1 table (a lone cell copied from Sheets/Excel
 * pasted into Docs as a table and flipped the ribbon into table tools). Only a payload whose entire content is one table with one
 * cell unwraps; anything else — multi-cell tables, tables mixed with prose —
 * stays intact.
 */
function unwrapSingleCellTable(html: string): string {
  if (!/<table/i.test(html)) return html
  try {
    const doc = new window.DOMParser().parseFromString(html, 'text/html')
    const body = doc.body
    const tables = body.querySelectorAll('table')
    if (tables.length !== 1) return html
    const table = tables[0]!
    // The table must be the only real content of the paste. Text equality
    // covers prose ANYWHERE outside the table — including inside wrappers
    // that also contain it — and Element.textContent excludes HTML comments,
    // so Excel's StartFragment markers don't block the unwrap.
    if ((body.textContent ?? '').trim() !== (table.textContent ?? '').trim()) return html
    // text-less content outside the table (images, separators) also keeps it
    if (
      [...body.querySelectorAll('img,svg,video,hr')].some((element) => !table.contains(element))
    ) {
      return html
    }
    const cells = table.querySelectorAll('td,th')
    if (cells.length !== 1) return html
    if (cells[0]!.querySelector('table')) return html
    return cells[0]!.innerHTML
  } catch {
    return html
  }
}

/** Note entry content: superscript number + styled runs (shared by the canvas gap area and the hidden height measurer) */
function appendNoteRuns(
  row: HTMLElement,
  it: Omit<PageNoteItem, 'height' | 'id'>,
  kind: NoteKind,
): void {
  const addMark = (inline: boolean) => {
    if (it.noRefMark) return
    const sup = document.createElement('sup')
    sup.textContent = it.marker ?? noteMarkText(kind, it.no)
    if (inline) sup.className = 'page-note-inline-mark'
    row.append(sup)
  }
  if (!it.richParas?.[0]?.some((run) => run.refMark)) addMark(false)
  if (it.richParas) {
    it.richParas.forEach((para, pi) => {
      if (pi > 0) row.append(document.createElement('br'))
      for (const run of para) {
        if (run.refMark) {
          addMark(true)
          continue
        }
        const span = document.createElement('span')
        span.textContent = run.text
        if (run.bold) span.style.fontWeight = '600'
        if (run.italic) span.style.fontStyle = 'italic'
        const deco = [run.underline && 'underline', run.strike && 'line-through'].filter(Boolean)
        if (deco.length > 0) span.style.textDecoration = deco.join(' ')
        if (run.color) {
          span.style.color = textColorValue(run.color)
          // dark-page twin; the authored color stays the declaration
          if (run.color !== 'auto') setDkColor(span, run.color)
        }
        if (run.sizeHalfPoints) span.style.fontSize = `${run.sizeHalfPoints / 2}pt`
        if (run.fontAscii) span.style.fontFamily = cssFontFamily(run.fontAscii)
        if (run.textOutline) span.style.webkitTextStroke = textOutlineCssValue(run.textOutline)
        if (run.caps === 'all') span.style.textTransform = 'uppercase'
        else if (run.caps === 'small') span.style.fontVariantCaps = 'small-caps'
        row.append(span)
      }
    })
  } else {
    const span = document.createElement('span')
    span.textContent = it.text
    row.append(span)
  }
}

/**
 * Hidden DOM measurement of one note entry at the renderers' exact styles: the
 * char-width estimate undercounts complex scripts (prod100r4/022 Arabic notes
 * overprinted each other), so reservation and drawing share the DOM wrap truth.
 */
let noteMeasureHost: HTMLDivElement | null = null
function measureNoteHeightDom(
  entry: Pick<PageNoteItem, 'no' | 'marker' | 'text' | 'richParas' | 'noRefMark'>,
  kind: NoteKind,
  widthPx: number,
  lineHeightPx: number,
  fontSizePt: number,
  fontFamily?: string,
): number | null {
  if (typeof document === 'undefined' || !document.body || widthPx <= 0) return null
  if (!noteMeasureHost || !noteMeasureHost.isConnected) {
    noteMeasureHost = document.createElement('div')
    noteMeasureHost.style.cssText =
      'position:absolute;left:-99999px;top:0;visibility:hidden;pointer-events:none;text-align:left;text-indent:0;'
    document.body.appendChild(noteMeasureHost)
  }
  noteMeasureHost.style.fontFamily =
    fontFamily ?? "Calibri, 'DengXian', 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif"
  noteMeasureHost.style.width = `${widthPx}px`
  noteMeasureHost.style.fontSize = `${fontSizePt}pt`
  noteMeasureHost.style.lineHeight = `${lineHeightPx}px`
  const row = document.createElement('div')
  appendNoteRuns(row, entry, kind)
  // the renderers' sup style (CSS classes don't reach the detached host)
  const sup = row.querySelector('sup')
  if (sup) {
    sup.style.fontSize = '0.65em'
    if (!sup.classList.contains('page-note-inline-mark')) sup.style.marginRight = '4px'
  }
  noteMeasureHost.replaceChildren(row)
  const h = row.getBoundingClientRect().height
  noteMeasureHost.replaceChildren()
  return h > 0 ? h : null
}

/** Footnote area at the top of a page gap (previous page's bottom): absolutely positioned in the content area, double-click an entry to edit */
function makeGapNotesEl(
  items: PageNoteItem[],
  leftPx: number,
  widthPx: number,
  heightPx: number,
  lineHeightPx: number,
  separator: SeparatorRow,
  onEdit: (id: string) => void,
): HTMLElement {
  const wrap = document.createElement('div')
  wrap.className = 'page-gap-notes'
  wrap.style.setProperty('--note-sep-h', separator.height + 'px')
  wrap.style.setProperty('--note-sep-rule', separator.rule + 'px')
  wrap.style.left = `${leftPx}px`
  // paper x: block gaps start at the paper edge, mid-paragraph gaps at their page's
  // edge — alignGapHfStrips re-anchors from the actual gap origin
  wrap.dataset.paperX = leftPx.toFixed(1)
  wrap.style.width = `${widthPx}px`
  wrap.style.height = `${heightPx}px`
  // same line height as the reservation model; min-height keeps rows at the
  // reserved size while letting long entries overflow instead of clipping
  wrap.style.lineHeight = `${lineHeightPx}px`
  for (const it of items) {
    const row = document.createElement('div')
    row.className = 'page-gap-note'
    row.title = t('appDblclickEditFootnote')
    row.style.minHeight = `${it.height}px`
    // per-note resolved style: the entry's line boxes must match its reservation
    if (it.lineHeightPx) row.style.lineHeight = `${it.lineHeightPx}px`
    if (it.fontSizePt) row.style.fontSize = `${it.fontSizePt}pt`
    if (it.fontFamily) row.style.fontFamily = it.fontFamily
    appendNoteRuns(row, it, 'footnote')
    row.addEventListener('dblclick', () => onEdit(it.id))
    wrap.appendChild(row)
  }
  return wrap
}

const DEFAULT_SETTINGS: AiSettings = {
  provider: 'anthropic',
  providers: Object.fromEntries(
    AI_PROVIDERS.map((p: any) => [
      p.id,
      { apiKey: '', model: p.defaultModel, baseUrl: p.needsBaseUrl ? '' : undefined },
    ]),
  ) as AiSettings['providers'],
}

/** heading level after a define_style patch: null outlineLevel drops heading status, a number sets it, absent keeps the current */
type Scope = NonNullable<FileActionContext['writingScope']>
const localScope = (): Scope => ({ workspaceId: useLayoutStore.getState().workspaceId ?? 'current', sessionId: null })

type HostOwner = { current: () => boolean; close: (discard?: () => Promise<boolean>) => Promise<boolean> }
export function App({ embedded = false, captureScope = localScope, documentAuthor, captureOwner }: {
  captureOwner?: () => HostOwner | null
  documentAuthor?: string
  embedded?: boolean
  captureScope?: () => Scope
} = {}) {
  // subscribe to language switches for re-render; strings all go through module-level t, so memoized callbacks never capture stale closures
  const { lang } = useI18n()
  const [doc, setDoc] = useState<DocState | null>(null)
  /** a phased open is still streaming the document tail: editor stays read-only */
  const [docLoading, setDocLoading] = useState(false)
  /** true until the pending-open / new-blank boot checks settle; the start screen stays hidden meanwhile */
  const bootPendingRef = useRef<Promise<[OpenDocxResult, boolean, AiDocContent | null]> | null>(
    null,
  )
  const bootHandledRef = useRef(false)
  /** password prompt for an ECMA-376 encrypted docx; submit retries via openDocxDecrypt */
  const [docPwdPrompt, setDocPwdPrompt] = useState<{
    path: string
    name: string
    value: string
    /** i18n key of the inline failure line ('' = none) */
    errorKey: '' | 'appDocPwdWrong' | 'appDocPwdUnsupported'
    busy: boolean
  } | null>(null)
  /** Review > Protect: the combined Word-style Protect Document dialog */
  const [protectRef, setProtectRef] = useState<DocRef | null>(null)
  const modifyRef = useRef<DocRef | null>(null)
  const [recovery, setRecovery] = useState<{ request: DocRequest; updatedAt?: number; conflict: boolean } | null>(null)
  const restoring = useRef(false)
  const closed = useRef(false)
  /** prompt for a document with a password to modify (w:writeProtection): enter it or open read-only */
  const [modifyPwdPrompt, setModifyPwdPrompt] = useState<{
    value: string
    errorKey: '' | 'appDocPwdWrong'
  } | null>(null)
  const [_recent, setRecent] = useState<string[]>([])
  const [settings, setSettings] = useState<AiSettings>(DEFAULT_SETTINGS)
  const mainRef = useRef<HTMLDivElement>(null)
  const [wideAi, setWideAi] = useState(() => localStorage.getItem('aidocs.showAi') !== '0')
  const [compact, setCompact] = useState(embedded)
  const [compactAi, setCompactAi] = useState(false)
  // The host can split a window into several document panes. Keep the
  // compact pane's rail independent of the normal-width sidebar preference.
  useLayoutEffect(() => {
    const host = mainRef.current
    if (!embedded || !host) return
    const sync = () => {
      if (host.clientWidth) setCompact(host.clientWidth < 850)
    }
    sync()
    const observer = new ResizeObserver(sync)
    observer.observe(host)
    return () => observer.disconnect()
  }, [embedded])
  const showAi = compact ? compactAi : wideAi
  const setShowAi = compact ? setCompactAi : setWideAi
  const [spellcheck, setSpellcheck] = useState(spellcheckEnabled)
  /** Increments on every open/new document: AiPanel remounts by key to reset the conversation and history (save path changes don't bump it, so the session continues) */
  const [aiPanelKey, setAiPanelKey] = useState(0)
  const [ribbonTabRequest, setRibbonTabRequest] = useState<{ tab: string; nonce: number } | null>(
    null,
  )
  const [status, setStatus] = useState('')
  const [zoom, setZoom] = useState(100)
  const scrollContainerRef = useRef<HTMLElement>(null)
  /** heading -> page map of the last pagination pass (STYLEREF edge-strip resolution) */
  const stylerefHeadingsRef = useRef<StylerefEntry[]>([])
  const edgeStyleRefResolver = useCallback(
    (styleName: string, page: number) => stylerefText(stylerefHeadingsRef.current, styleName, page),
    [],
  )
  // Word-style dark page (editor/dark-page.ts): on by default in the dark theme,
  // View ▸ Dark Mode flips it for the session (Word's Switch Modes); a theme
  // switch drops the override and follows the new theme again
  const themeDark = useUiThemeIsDark()
  const [darkPage, setDarkPage] = useState(themeDark)
  useEffect(() => setDarkPage(themeDark), [themeDark])
  const [section, setSection] = useState<SectionSettings | null>(null)
  /** All sections (readSections): pagination/preview use per-section geometry; layout edits apply to the cursor's section */
  const [sections, setSections] = useState<SectionInfo[]>([])
  const [sectionDirty, setSectionDirty] = useState(false)
  /** Index of the cursor's section (maintained by selectionUpdate) */
  const [activeSection, setActiveSection] = useState(0)
  /** Indexes of edited non-final sections (their section-break paragraphs' sectPr is rewritten on save) */
  const [sectionsDirty, setSectionsDirty] = useState<number[]>([])
  /** Start type pending write to the trailing sectPr after inserting a continuous section break */
  const [trailingStartType, setTrailingStartType] = useState<SectionInfo['startType'] | null>(null)
  const [pageColor, setPageColor] = useState<string | null>(null)
  const [pageColorDirty, setPageColorDirty] = useState(false)
  const [header, setHeader] = useState<HeaderFooter | null>(null)
  const [headerDirty, setHeaderDirty] = useState(false)
  const [footer, setFooter] = useState<HeaderFooter | null>(null)
  const [footerDirty, setFooterDirty] = useState(false)
  const [hfVariants, setHfVariants] = useState<HfVariantsState>(EMPTY_HF_VARIANTS)
  const [hfVariantsDirty, setHfVariantsDirty] = useState<HfVariantKey[]>([])
  const [titlePg, setTitlePg] = useState(false)
  const [titlePgDirty, setTitlePgDirty] = useState(false)
  const [evenOddHf, setEvenOddHf] = useState(false)
  const [evenOddHfDirty, setEvenOddHfDirty] = useState(false)
  const [hfView, setHfViewState] = useState<HfView>('default')
  /** false until the user picks a variant (chip/toggle); resting areas then follow their page's variant instead */
  const [hfViewTouched, setHfViewTouched] = useState(false)
  const setHfView = (v: HfView) => {
    setHfViewState(v)
    setHfViewTouched(true)
  }
  const [pageInfo, setPageInfo] = useState({ current: 1, total: 1 })
  // last page's number for the document-end footer: text for the page marker, num for
  // even/odd parity (section restarts / pageNumberFmt make both differ from the physical count)
  const [lastPageNo, setLastPageNo] = useState<{ text: string; num: number } | null>(null)
  /** Page-number-format dialog + pending final-section pgNumType write (non-final sections rewrite sectPr via pgNumDirtySections) */
  const [pgNumModal, setPgNumModal] = useState<{ fmt: string; start: string } | null>(null)
  const [pgNumEdit, setPgNumEdit] = useState<{ fmt?: string; start?: number } | null>(null)
  const [pgNumDirtySections, setPgNumDirtySections] = useState<number[]>([])
  // ---- layout undo: margins/orientation/section settings join the editor's
  // own history via a doc-attribute mirror (see layout-undo-extension.ts).
  // The ref is the source for building the NEXT snapshot: AI review actions
  // can run several layout edits between renders, so it updates synchronously
  // on every apply, not only during render.
  const layoutStateRef = useRef<LayoutSnapshot>({
    section: null,
    sections: [],
    sectionDirty: false,
    sectionsDirty: [],
    pgNumEdit: null,
    pgNumDirtySections: [],
    titlePg: false,
    titlePgDirty: false,
  })
  layoutStateRef.current = {
    section,
    sections,
    sectionDirty,
    sectionsDirty,
    pgNumEdit,
    pgNumDirtySections,
    titlePg,
    titlePgDirty,
  }
  const restoreLayoutSnapshot = useCallback((snap: LayoutSnapshot) => {
    setSection(snap.section)
    setSections(snap.sections)
    setSectionDirty(snap.sectionDirty)
    setSectionsDirty(snap.sectionsDirty)
    setPgNumEdit(snap.pgNumEdit)
    setPgNumDirtySections(snap.pgNumDirtySections)
    setTitlePg(snap.titlePg)
    setTitlePgDirty(snap.titlePgDirty)
  }, [])
  /** apply a layout state through the PM history mirror (undoable as one step) */
  const applyLayoutState = useCallback(
    (snap: LayoutSnapshot) => {
      layoutStateRef.current = snap
      restoreLayoutSnapshot(snap)
      const ed = editorRef.current
      if (ed) {
        ed.view.dispatch(
          ed.state.tr.setMeta('layoutUndoMirror', true).setDocAttribute('layoutUndo', snap),
        )
      }
    },
    [restoreLayoutSnapshot],
  )
  /** Pending numbering definitions to append (saved via SaveOptions.numbering; restart numbering / new list definitions) */
  const [pendingNumbering, setPendingNumbering] = useState<PendingNumbering>({
    newDefs: [],
    restartNums: [],
  })
  const numberingDirty =
    pendingNumbering.newDefs.length > 0 || pendingNumbering.restartNums.length > 0
  /** Non-final section edits use lastBlockIndex:kind[:variant], as in SaveOptions.sectionHf. */
  const [sectionHfEdits, setSectionHfEdits] = useState<Record<string, HeaderFooter>>({})
  const lastHfSection = Math.max(0, sections.length - 1)
  const multiHf = sections.length > 1
  const effRefsAll = useMemo(() => effectiveHfRefs(sections), [sections])
  const effHfView: HfView =
    (hfView === 'first' && !titlePg) || (hfView === 'even' && !evenOddHf) ? 'default' : hfView
  const sectionHfOverride = useCallback(
    (si: number, kind: 'header' | 'footer', view: HfView = 'default'): HeaderFooter | null => {
      const sec = sections[si]
      if (!sec) return null
      if (si === sections.length - 1) {
        if (view !== 'default') {
          const key: HfVariantKey = `${kind}${view === 'first' ? 'First' : 'Even'}`
          if (hfVariantsDirty.includes(key)) return hfVariants[key]
        } else if (kind === 'header' ? headerDirty : footerDirty) {
          return kind === 'header' ? header : footer
        }
      }
      const suffix = view === 'default' ? '' : `:${view}`
      // Linked sections share their inherited part until they have a local edit.
      const rId = effRefsAll[si]?.[kind][view]
      for (let i = si; i >= 0; i--) {
        const pending = sectionHfEdits[`${sections[i].lastBlockIndex}:${kind}${suffix}`]
        if (pending) return pending
        if (!rId || effRefsAll[i - 1]?.[kind][view] !== rId) break
      }
      return null
    },
    [sections, effRefsAll, sectionHfEdits, header, footer, headerDirty, footerDirty, hfVariants, hfVariantsDirty],
  )
  const sectionHfValue = (kind: 'header' | 'footer', idx = 0, view: HfView = 'default') => {
    const rId = effRefsAll[idx]?.[kind][view]
    return sectionHfOverride(idx, kind, view) ?? hfFromPart(rId ? doc?.parsed.hfParts?.[rId] : null)
  }
  /** Variant an on-canvas area shows/edits: explicit chip choice wins; at rest the header area is page 1 and the footer area the last page */
  const areaView = (kind: 'header' | 'footer'): HfView =>
    hfViewTouched
      ? effHfView
      : restingHfAreaVariant(kind, {
          titlePg,
          evenOddHf,
          pageCount: pageInfo.total,
          ...(lastPageNo ? { lastPageNo: lastPageNo.num } : {}),
        })
  const headerAreaView = areaView('header')
  const footerAreaView = areaView('footer')
  const shownHeader = multiHf
    ? sectionHfValue('header', 0, headerAreaView)
    : headerAreaView === 'first'
      ? hfVariants.headerFirst
      : headerAreaView === 'even'
        ? hfVariants.headerEven
        : header
  const shownFooter = multiHf
    ? sectionHfValue('footer', lastHfSection, footerAreaView)
    : footerAreaView === 'first'
      ? hfVariants.footerFirst
      : footerAreaView === 'even'
        ? hfVariants.footerEven
        : footer
  /** images of the part in the current view (logos etc., display-only; the save path keeps their bytes untouched) */
  const hfImagesOf = (kind: 'header' | 'footer') => {
    const parsed = doc?.parsed
    if (!parsed) return undefined
    const raw = (() => {
      const view = kind === 'header' ? headerAreaView : footerAreaView
      if (multiHf) {
        const rId = effRefsAll[kind === 'header' ? 0 : lastHfSection]?.[kind][view]
        return rId ? parsed.hfParts?.[rId]?.images : undefined
      }
      if (view === 'first') {
        return (kind === 'header' ? parsed.headerFirst : parsed.footerFirst)?.images
      }
      if (view === 'even') {
        return (kind === 'header' ? parsed.headerEven : parsed.footerEven)?.images
      }
      return (kind === 'header' ? parsed.headerImages : parsed.footerImages) ?? undefined
    })()
    // floating shapes (watermarks) must not stack into the strip (mirrors PaginationPreview)
    return raw?.filter((img) => !img.floating)
  }

  const commitHf = (
    kind: 'header' | 'footer',
    next: HeaderFooter,
    viewOverride?: HfView,
    sectionIndex = viewOverride && viewOverride !== 'default' ? lastHfSection : 0,
  ) => {
    const view = viewOverride ?? (kind === 'header' ? headerAreaView : footerAreaView)
    // multi-section and not the final one: use the per-section edit channel (that section becomes its own part; earlier sections are unaffected)
    if (multiHf && sectionIndex < lastHfSection) {
      const sec = sections[sectionIndex]
      const suffix = view === 'default' ? '' : `:${view}`
      setSectionHfEdits((m) => ({ ...m, [`${sec.lastBlockIndex}:${kind}${suffix}`]: next }))
      return
    }
    if (view === 'default') {
      if (kind === 'header') {
        setHeader(next)
        setHeaderDirty(true)
      } else {
        setFooter(next)
        setFooterDirty(true)
      }
      return
    }
    const key: HfVariantKey =
      view === 'first'
        ? kind === 'header'
          ? 'headerFirst'
          : 'footerFirst'
        : kind === 'header'
          ? 'headerEven'
          : 'footerEven'
    setHfVariants((v) => ({ ...v, [key]: next }))
    setHfVariantsDirty((d) => (d.includes(key) ? d : [...d, key]))
  }
  /** "Different first page" toggle, shared by the ribbon checkbox and the on-page chip */
  const toggleTitlePg = (on: boolean) => {
    setTitlePg(on)
    setTitlePgDirty(true)
    setHfView(on ? 'first' : 'default')
    setStatus(on ? t('appTitlePgOn') : t('appTitlePgOff'))
  }
  const [showMarks, setShowMarks] = useState(false)
  const [showRuler, setShowRuler] = useStoredFlag('aidocs.showRuler')
  const [showNav, setShowNav] = useState(() => localStorage.getItem('aidocs.showNav') === '1')
  const closeNav = useCallback(() => setShowNav(false), [])
  const [selectedView, setViewMode] = useState<ViewMode>('print')
  const [readMode, setReadMode] = useState(false)
  const [focusMode, setFocusMode] = useState(false)
  const toggleFocusView = useCallback(() => {
    if (!focusMode) setStatus((densityLabels[lang] ?? densityLabels.en)[3])
    setFocusMode(!focusMode)
  }, [focusMode, lang])
  useEffect(() => {
    if (!doc) setFocusMode(false)
  }, [doc])
  const [showGrid, setShowGrid] = useState(false)
  const [splitView, setSplitView] = useState(false)
  const [showPagePreview, setShowPagePreview] = useState(false)
  const [splitHtml, setSplitHtml] = useState('')
  const [showFind, setShowFind] = useState(false)
  const [imageDragOver, setImageDragOver] = useState(false)
  const [findFocusInput, setFindFocusInput] = useState(0)
  const [findFocusReplace, setFindFocusReplace] = useState(0)
  const [showShortcuts, setShowShortcuts] = useState(false)
  const [hfDistanceSection, setHfDistanceSection] = useState(0)
  /** Whether a header/footer area is currently being edited (double-clicked) – shows the contextual HF ribbon tab */
  const [activeHfEditing, setActiveHfEditing] = useState(false)
  const draftBreaksRef = useRef<HTMLDivElement>(null)
  const viewMode =
    selectedView === 'draft' && (showPagePreview || activeHfEditing) ? 'print' : selectedView
  /** Word HF-02:Insert > 页眉/页脚 就地编辑入口——空部件无可双击的条时强制渲染 */
  const [hfForceShow, setHfForceShow] = useState<'header' | 'footer' | null>(null)
  const hfForceDispatchedRef = useRef<'header' | 'footer' | null>(null)
  /** HF 富文本:Ribbon 格式命令经此 shim 落到聚焦的页眉/页脚编辑面 */
  const hfFormatEditor = useMemo(() => makeHfFormatEditor(), [])
  const ribbonActionsRef = useRef<{
    stepFontSize?: (dir: 1 | -1) => void
    nudgeFontSize?: (dir: 1 | -1) => void
  }>({})
  const [showComments, setShowComments] = useState(false)
  /** Word CMT-10:审阅窗格 —— null 关闭 / vertical 文档侧 / horizontal 文档下 */
  const [reviewingPane, setReviewingPane] = useState<'vertical' | 'horizontal' | null>(null)
  /** Word CMT-05:批注视图 —— contextual(边距气泡,默认)/ list(列表面板) */
  const [commentsView, setCommentsView] = useState<'contextual' | 'list'>('contextual')
  const commentsViewRef = useRef<'contextual' | 'list'>('contextual')
  commentsViewRef.current = commentsView
  /** 最近一次边距注解同步使用的缩放因子,供视图切换时定向重同步复用 */
  const marginFactorRef = useRef(1)
  /** Style definitions pending write-back (key = styleId), saved via SaveOptions.styleUpserts */
  const [styleUpserts, setStyleUpserts] = useState<Record<string, StyleUpsert>>({})
  const [comments, setCommentsState] = useState<CommentInfo[]>([])
  // Synchronous mirror of the comments state: an agent turn can run several
  // reply_comment calls with no render in between, and each id allocation
  // must see the previous write (stale reads minted duplicate comment ids).
  const commentsLiveRef = useRef<CommentInfo[]>([])
  const setComments = useCallback((action: SetStateAction<CommentInfo[]>) => {
    commentsLiveRef.current =
      typeof action === 'function' ? action(commentsLiveRef.current) : action
    setCommentsState(commentsLiveRef.current)
  }, [])
  const [commentsDirty, setCommentsDirty] = useState(false)
  const [watermark, setWatermark] = useState<string | null>(null)
  const [watermarkDirty, setWatermarkDirty] = useState(false)
  const [watermarkStyle, setWatermarkStyle] = useState<Omit<WatermarkSpec, 'text'> | null>(null)
  const [watermarkPicture, setWatermarkPicture] = useState<PictureWatermarkSpec | null>(null)
  // the pending picture watermark as the header image it will parse back as,
  // sized against the last section's margin box like the save path
  const pendingWatermarkImage = useMemo(() => {
    if (!watermarkDirty || !watermarkPicture) return null
    const s = sections[sections.length - 1]?.settings ?? section
    const box = s
      ? {
          widthPt: (s.pageWidth - s.marginLeft - s.marginRight) / 20,
          heightPt: (s.pageHeight - s.marginTop - s.marginBottom) / 20,
        }
      : null
    return pictureWatermarkPreviewImage(watermarkPicture, box)
  }, [watermarkDirty, watermarkPicture, sections, section])
  const [inkAnnotations, setInkAnnotations] = useState<InkAnnotation[]>([])
  const [inksDirty, setInksDirty] = useState(false)
  const [inkTool, setInkTool] = useState<InkTool>('select')
  const [inkPen, setInkPen] = useState<InkPenSettings>({ color: 'C00000', width: 2 })
  const [inkHighlighter, setInkHighlighter] = useState<InkPenSettings>({
    color: 'FFFF00',
    width: 10,
  })
  const [footnotes, setFootnotes] = useState<NoteInfo[]>([])
  // Keep the last-page list in sync with eachPage restarts in the body.
  const [pageNoteNumbers, setPageNoteNumbers] = useState<Map<string, number>>(new Map())
  /** Footnote ids already shown in canvas page gaps (the end-of-document list skips them to avoid duplication) */
  const [gapNoteIds, setGapNoteIds] = useState<Set<string>>(new Set())
  const [endnotes, setEndnotes] = useState<NoteInfo[]>([])
  /** Endnote-area anchor: measured flow-end Y (layout px from the page-wrap top); null until measured */
  const [endnotesAreaTop, setEndnotesAreaTop] = useState<number | null>(null)
  const [notesDirty, setNotesDirty] = useState(false)
  const [sources, setSources] = useState<SourceInfo[]>([])
  const [sourcesDirty, setSourcesDirty] = useState(false)
  const [zoteroDocumentData, setZoteroDocumentDataState] = useState('')
  const [zoteroDocumentDataDirty, setZoteroDocumentDataDirty] = useState(false)
  const zoteroDocumentDataRef = useRef('')
  const setZoteroDocumentData = useCallback((value: string) => {
    zoteroDocumentDataRef.current = value
    setZoteroDocumentDataState(value)
  }, [])
  const [themeFonts, setThemeFonts] = useState<ThemeFonts | null>(null)
  const [themeFontsDirty, setThemeFontsDirty] = useState(false)
  const [themeColors, setThemeColors] = useState<ThemeColors | null>(null)
  const [themeColorsDirty, setThemeColorsDirty] = useState(false)
  const [commentComposing, setCommentComposing] = useState(false)
  const [trackChanges, setTrackChanges] = useState(false)
  const [revisionDisplay, setRevisionDisplay] = useState<RevisionDisplayMode>('all')
  const [balloonMode, setBalloonMode] = useState(loadBalloonMode)
  const balloons = revisionDisplay === 'all' && viewMode === 'print' ? balloonMode : null
  useEffect(() => {
    try {
      localStorage.setItem(BALLOON_MODE_KEY, balloonMode)
    } catch {
      // Keep this session's display preference if storage is unavailable.
    }
  }, [balloonMode])
  // the original view restores old formatting via decorations: sync the mode and trigger one repaint
  useEffect(() => {
    revisionDisplayState.mode = revisionDisplay
    if (editor) editor.view.dispatch(editor.state.tr.setMeta('addToHistory', false))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revisionDisplay])

  useEffect(() => {
    const handleToggle = () => {
      setRevisionDisplay((prev) => (prev === 'simple' ? 'all' : 'simple'))
    }
    window.addEventListener('nexus-word-toggle-rev-display', handleToggle)
    return () => window.removeEventListener('nexus-word-toggle-rev-display', handleToggle)
  }, [])
  // section breaks on tracked-deleted paragraph marks don't break in Word's
  // markup views (only the Original view restores them)
  const delSectBreaks = useMemo(
    () =>
      revisionDisplay === 'original'
        ? undefined
        : new Set(
            (doc?.parsed.blocks ?? [])
              .filter((b) => b.paraMarkDel && b.docxIndex != null)
              .map((b) => b.docxIndex as number),
          ),
    [doc, revisionDisplay],
  )
  const [protection, setProtection] = useState<DocProtection | null>(null)
  const [protectionDirty, setProtectionDirty] = useState(false)
  const [writeProtection, setWriteProtection] = useState<WriteProtection | null>(null)
  const [writeProtectionDirty, setWriteProtectionDirty] = useState(false)
  const [removePersonalInfo, setRemovePersonalInfo] = useState(false)
  const [removePersonalInfoDirty, setRemovePersonalInfoDirty] = useState(false)
  /** modify password entered (or set by the user this session) — false = write-locked, document read-only */
  const [modifyUnlocked, setModifyUnlocked] = useState(true)
  const [compareResult, setCompareResult] = useState<{
    otherName: string
    entries: CompareEntry[]
    otherBlocks?: Block[]
  } | null>(null)
  const [autoSave, setAutoSave] = useAutoSavePref('aidocs.autoSave', window.desktop)
  // tab closed but this renderer kept alive (shell freeze workaround): go inert
  const terminal = useRef(false)
  const [tornDown, setTornDown] = useState(false)
  const [aiPreset, setAiPreset] = useState<{
    text: string
    nonce: number
    quote?: string
    selectionId?: string
    autoRun?: boolean
  } | null>(null)
  // selection-scoped AI edit queue (anchors live as editor decorations)
  const [editQueue, setEditQueue] = useState<DocsEditQueueItem[]>([])
  const editQueueRef = useRef(editQueue)
  editQueueRef.current = editQueue
  const queueSeqRef = useRef(0)
  // opening/creating a document drops every anchor with setContent; the queue
  // must not leak the previous file's items (they would sit orphaned at the cap)
  useLayoutEffect(() => {
    editQueueRef.current = []
    setEditQueue([])
    setAiPreset(null)
  }, [aiPanelKey])
  const [docCss, setDocCss] = useState('')
  // Live CJK-ness of the body while editing; overrides docCss's --doc-line-factor
  const [liveDocCjk, setLiveDocCjk] = useState<boolean | null>(null)
  // header/footer push-down re-measures after the doc-scoped <style> elements
  // commit: the DOM probe (hfReservedHeightPx) keys on the mounted CSS content,
  // so a value computed in the render pass that introduced new CSS is replaced
  // by a post-commit measure instead of going stale
  const [hfMeasureEpoch, setHfMeasureEpoch] = useState(0)
  useEffect(() => {
    setHfMeasureEpoch((e) => e + 1)
    // measurement views that read computed alignment/spacing re-run once the
    // stylesheet is in the DOM (setContent measured against the previous one)
    document.dispatchEvent(new Event(DOC_CSS_COMMITTED_EVENT))
  }, [docCss, liveDocCjk, themeFonts, themeColors])
  const [stats, setStats] = useState<DocStats | null>(null)
  const [showLinkModal, setShowLinkModal] = useState(false)
  const [showTocSettings, setShowTocSettings] = useState(false)
  const [showTableModal, setShowTableModal] = useState(false)
  const [showSortModal, setShowSortModal] = useState(false)
  const [showEquationModal, setShowEquationModal] = useState(false)
  const [eqEditTarget, setEqEditTarget] = useState<{
    pos: number
    latex: string
    kind: 'inline' | 'block'
  } | null>(null)
  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null)
  const [viewImage, setViewImage] = useState<string | null>(null)
  useEffect(() => window.desktop?.onViewImage?.((src) => setViewImage(src)), [])
  const saveImageAs = useCallback((src: string) => void window.desktop?.saveImageAs(src), [])
  const [showFontDialog, setShowFontDialog] = useState(false)
  const [showParaDialog, setShowParaDialog] = useState(false)
  const [, forceRender] = useReducer((x: number) => x + 1, 0)
  const dirtyRef = useRef(false)
  // serializes save(): overlapping saves (Cmd+S vs autosave timer vs blur) would
  // otherwise race on the write + reparse + setContent sequence
  const saveInFlightRef = useRef(false)
  // set when a save wrote successfully but the editor changed while it was in
  // flight, so the file on disk is already one step behind. save() still counts
  // as succeeded; callers that must not lose data (the close guard) save again.
  const saveIncompleteRef = useRef(false)

  const editorRef = useRef<Editor | null>(null)
  const zoteroControllerRef = useRef<ZoteroDocumentController | null>(null)
  const editor = useEditor({
    extensions: [
      ...editorExtensions,
      InlineThreadTags,
      // layout mirror: one history entry per layout edit, restored on undo/redo
      LayoutUndoExtension.configure({
        onRestore: (snap: unknown) => restoreLayoutSnapshot(snap as LayoutSnapshot),
      }),
    ],
    content: { type: 'doc', content: [{ type: 'docParagraph' }] },
    editorProps: {
      // Word checks spelling as you type by default; user toggle in Review → Spelling
      attributes: { class: 'doc-page', spellcheck: spellcheckEnabled() ? 'true' : 'false' },
      // Word/web HTML cleanup: strip mso comments and <o:p>, unwrap <li><p>x</p></li>
      // (docListItem is an inline container; block-level p would shatter the list)
      transformPastedHTML: cleanPastedHtml,
      // plain-text paste takes the insertion point's formatting like typing
      // (Word Keep Text Only) — the default parser misses storedMarks (r172)
      clipboardTextParser: (text, $context, _plain, view) => pasteTextSlice(text, $context, view),
      handleDOMEvents: {
        paste: (_view, event) => {
          const html = event.clipboardData?.getData('text/html') ?? ''
          const armed = beginForeignPaste(html)
          stashPastePayload(
            armed
              ? {
                  html,
                  text: event.clipboardData?.getData('text/plain') ?? '',
                  mode: defaultPasteMode(),
                }
              : null,
          )
          return false
        },
      },
      // foreign-HTML paste, by the armed mode: 'source' fills runs that still
      // have no concrete font after the parse (generic-only family chains
      // like `sans-serif`) with the insertion point's font slots (r181);
      // 'merge' formats the whole fragment like typing at the insertion
      // point, keeping emphasis and structure; 'text' passes through — the
      // handlePaste reroute below sends it down the plain-text lane
      transformPasted: (slice, view) => {
        const mode = consumeForeignPaste()
        if (!mode || mode === 'text') return slice
        const schema = view.state.schema
        const markType = schema.marks.docTextStyle
        if (!markType) return slice
        const marks = view.state.storedMarks ?? view.state.selection.$from.marks()
        if (mode === 'merge') {
          return new PmSlice(
            mergeFormattingFragment(
              slice.content,
              schema,
              caretStyleMark(marks, schema),
              caretParaFormat(view.state.selection.$from, schema),
            ),
            slice.openStart,
            slice.openEnd,
          )
        }
        const slots = caretFontSlots(marks, markType)
        if (!slots) return slice
        return new PmSlice(
          fillMissingRunFonts(slice.content, slots, schema),
          slice.openStart,
          slice.openEnd,
        )
      },
      // image files dragged from the OS (or a browser) land as inline pictures
      // at the drop point, like Word; other drops keep the default handling
      handleDrop: (_view, event) => {
        const ed = editorRef.current
        const files = imageFilesFromDataTransfer(event.dataTransfer)
        if (!ed || files.length === 0) return false
        return insertImageFilesAtCoords(ed, files, { left: event.clientX, top: event.clientY })
      },
      // clipboard images (screenshots/copied images): become inline images; mixed content
      // with HTML still uses default parsing (text in the HTML takes priority)
      handlePaste: (view, event) => {
        const data = event.clipboardData
        if (!data) return false
        const html = data.getData('text/html')
        // text-mode foreign paste (default setting or chip choice): the whole
        // payload goes down the plain-text lane, formatting like typing
        if (takeTextReroute()) {
          const plain = data.getData('text/plain') || htmlFallbackText(html)
          if (plain) {
            const slice = pasteTextSlice(plain, view.state.selection.$from, view)
            view.dispatch(view.state.tr.replaceSelection(slice).scrollIntoView())
            return true
          }
        }
        // a lone unformatted spreadsheet cell is a text paste (the r146 unwrap
        // turns it into text) and takes the insertion point's formatting like
        // typing (r172) — the HTML lanes below keep no marks for it and would
        // land it in the theme font (r176: Sheets cell → Docs pasted as Aptos)
        if (html) {
          const cellText = singleCellPasteText(html)
          if (cellText !== null) {
            const slice = pasteTextSlice(cellText, view.state.selection.$from, view)
            view.dispatch(view.state.tr.replaceSelection(slice).scrollIntoView())
            return true
          }
        }
        // web-copied images (r139): "Copy image" in a browser puts a bitmap +
        // an <img src="http..."> HTML fragment + often the URL as text/plain
        // on the clipboard. Detect image-only HTML so the bitmap wins over
        // text parsing, and so a bitmap-less copy can fetch the referenced
        // image instead of pasting nothing (our parse rules are data:-only).
        let htmlImgSrcs: string[] = []
        let htmlHasText = false
        if (html) {
          try {
            const imgDom = new window.DOMParser().parseFromString(html, 'text/html')
            htmlImgSrcs = [...imgDom.querySelectorAll('img')]
              .map((img) => img.getAttribute('src') ?? '')
              .filter(Boolean)
            htmlHasText = (imgDom.body.textContent ?? '').trim().length > 0
          } catch {
            /* unparseable html: treat as not-an-image copy */
          }
        }
        // remote-only: in-app data: copies carry data-image-meta and must keep
        // going through the DocProtected parse rules (size/align/wrap round-trip
        // preserved); only web copies divert to bitmap/fetch handling
        const imageOnlyHtml =
          htmlImgSrcs.length > 0 &&
          !htmlHasText &&
          htmlImgSrcs.every((src) => /^https?:\/\//i.test(src))
        // pasting block HTML onto an empty paragraph: replace wholesale (ProseMirror's default
        // first-block merge would demote headings to body text; Word keeps the source block format on empty paragraphs)
        const { $from, empty: selEmpty } = view.state.selection
        if (
          !imageOnlyHtml &&
          html &&
          selEmpty &&
          $from.parent.isTextblock &&
          $from.parent.content.size === 0 &&
          $from.depth === 1
        ) {
          try {
            const dom = new window.DOMParser().parseFromString(cleanPastedHtml(html), 'text/html')
            const parsed = PmDOMParser.fromSchema(view.state.schema).parse(dom.body)
            if (parsed.content.childCount > 0) {
              // this lane re-parses and dispatches itself, bypassing
              // transformPasted — apply the armed paste mode to foreign
              // fragments here too (r181; the empty paragraph's pilcrow
              // memory lives in storedMarks, caret-marks.ts)
              let content = parsed.content
              if (isForeignPasteHtml(html)) {
                const schema = view.state.schema
                const markType = schema.marks.docTextStyle
                const marks = view.state.storedMarks ?? $from.marks()
                if (lastForeignPasteMode() === 'merge') {
                  content = mergeFormattingFragment(
                    content,
                    schema,
                    caretStyleMark(marks, schema),
                    caretParaFormat($from, schema),
                  )
                } else {
                  const slots = markType ? caretFontSlots(marks, markType) : null
                  if (slots) content = fillMissingRunFonts(content, slots, schema)
                }
              }
              view.dispatch(view.state.tr.replaceWith($from.before(1), $from.after(1), content))
              return true
            }
          } catch {
            /* fall back to default paste on parse failure */
          }
        }
        const imageFile = [...data.items]
          .find((item) => item.type.startsWith('image/'))
          ?.getAsFile()
        const text = data.getData('text/plain')
        // image-only copies keep the bitmap even when text/plain carries the
        // source URL (browser "Copy image" does that) — Word pastes the picture
        if (imageFile && (!text.trim() || imageOnlyHtml)) {
          const reader = new FileReader()
          reader.onload = () => {
            const ed = editorRef.current
            if (ed && typeof reader.result === 'string') {
              void insertImageFromDataUrl(ed, reader.result, 'Image (pasted)')
            }
          }
          reader.readAsDataURL(imageFile)
          return true
        }
        // bitmap-less web image copy: fetch the referenced image(s) through the
        // hardened main-process fetcher (SSRF-guarded, CDN headers) and insert
        if (!imageFile && imageOnlyHtml) {
          void (async () => {
            for (const src of htmlImgSrcs.slice(0, 10)) {
              const ed = editorRef.current
              if (!ed) return
              const fetched = await window.desktop?.fetchImage(src)
              if (fetched) {
                await insertImageFromDataUrl(
                  ed,
                  `data:${fetched.mime};base64,${fetched.base64}`,
                  'Image (pasted)',
                )
              }
            }
          })()
          return true
        }
        // text/plain-only Markdown (code blocks, terminals, .md files, LLM
        // output): convert and insert as formatted content instead of literal
        // "## Heading" / "**bold**" characters
        if (!html && text) {
          const markdownHtml = markdownPasteHtml(text)
          if (markdownHtml !== null) {
            try {
              // cleanPastedHtml unwraps <li><p>…</p></li> from loose lists —
              // docListItem only allows inline content and would shatter them.
              const dom = new window.DOMParser().parseFromString(
                cleanPastedHtml(markdownHtml),
                'text/html',
              )
              const parser = PmDOMParser.fromSchema(view.state.schema)
              if (
                selEmpty &&
                $from.parent.isTextblock &&
                $from.parent.content.size === 0 &&
                $from.depth === 1
              ) {
                // same wholesale replace as block HTML onto an empty paragraph
                const parsed = parser.parse(dom.body)
                if (parsed.content.childCount > 0) {
                  view.dispatch(
                    view.state.tr.replaceWith($from.before(1), $from.after(1), parsed.content),
                  )
                  return true
                }
              } else {
                view.dispatch(
                  view.state.tr.replaceSelection(parser.parseSlice(dom.body)).scrollIntoView(),
                )
                return true
              }
            } catch {
              /* fall back to default literal paste on parse failure */
            }
          }
        }
        return false
      },
    },
    onSelectionUpdate: () => forceRender(),
    // typing in the main document takes ribbon routing back from any textbox
    onFocus: () => {
      setActiveSubEditor(null)
      setInactiveSelectionShown(editorRef.current, false)
    },
    onBlur: () => {
      const ed = editorRef.current
      if (ed && !ed.state.selection.empty) {
        setInactiveSelectionShown(ed, true)
      }
    },
    onUpdate: ({ transaction }) => {
      // Only the layout mirror has its own dirty flags. History also replays
      // node attributes (table borders, picture geometry) and other doc tokens.
      // Mark those first so the file binding can reconcile against its save point.
      if (!transaction.docChanged || transaction.steps.every(
        step => step instanceof DocAttrStep && step.attr === 'layoutUndo',
      )) return
      dirtyRef.current = true
      forceRender()
    },
  })

  // textbox sub-editors: re-render the ribbon on focus/selection changes and
  // mark the document dirty when their content changes
  useEffect(
    () =>
      subscribeSubEditorState((docChanged) => {
        if (docChanged) dirtyRef.current = true
        forceRender()
      }),
    [],
  )

  useEffect(() => {
    // 纯浏览器实例无 desktop 桥:跳过,避免挂载期抛错导致整个编辑器根渲染为空
    if (!window.desktop) return
    void window.desktop?.getRecentFiles().then(setRecent)
    void window.desktop?.getAiSettings().then(setSettings)
  }, [])

  useEffect(() => {
    localStorage.setItem('aidocs.showAi', wideAi ? '1' : '0')
  }, [wideAi])

  useEffect(() => {
    localStorage.setItem('aidocs.showNav', showNav ? '1' : '0')
  }, [showNav])

  const spellDiag = (line: string) => {
    try {
      window.desktop?.spellDiag?.(line)
    } catch {
      /* diagnostics only */
    }
  }
  useEffect(() => {
    localStorage.setItem(SPELLCHECK_KEY, spellcheck ? '1' : '0')
    spellDiag(
      `toggle spellcheck=${spellcheck} platform=${navigator.platform} composing=${editor.view.composing}`,
    )
    // setOptions (not a direct DOM write): ProseMirror re-applies editorProps
    // attributes on every updateState, so only the props route sticks
    editor.setOptions({
      editorProps: {
        ...editor.options.editorProps,
        attributes: {
          ...(editor.options.editorProps.attributes as Record<string, string>),
          spellcheck: spellcheck ? 'true' : 'false',
        },
      },
    })
    // Native Science DW-001 CMD-110. The preload does not inject keystrokes.
    // Keep normal typing and DOM observation active when spellcheck resumes.
  }, [editor, spellcheck])

  // Pinch-to-zoom: Chromium delivers trackpad pinch as a wheel event
  // with ctrlKey set. Also support ⌘+scroll. Must be non-passive to preventDefault.
  // The viewport point under the cursor is stashed for the zoom layout effect
  // below so the content there stays put (public #238); set only when the zoom
  // actually changes, else a clamped tick would leave a stale anchor behind.
  const zoomAnchorRef = useRef<{ vx: number; vy: number } | null>(null)
  useEffect(() => {
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return
      if (!(e.target instanceof Node && scrollContainerRef.current?.contains(e.target))) return
      e.preventDefault()
      const rect = scrollContainerRef.current?.getBoundingClientRect()
      const anchor = rect ? { vx: e.clientX - rect.left, vy: e.clientY - rect.top } : null
      setZoom((z) => {
        const next = clampDocsZoom(z - e.deltaY * 0.6)
        if (next !== z) zoomAnchorRef.current = anchor
        return next
      })
    }
    window.addEventListener('wheel', onWheel, { passive: false })
    return () => window.removeEventListener('wheel', onWheel)
  }, [])

  // Keep the document point under the anchor (cursor for wheel zoom, viewport
  // center otherwise) fixed across a zoom change. Runs after the zoomed layout
  // is committed, so the page box is read post-zoom and the pre-zoom box is
  // derived from it: CSS zoom scales the box linearly, the top edge is a fixed
  // scroller padding, and `.doc-zoom` is margin-auto centered until it overflows.
  // The pre-zoom scroll offsets come from the last scroll event: a zoom-out can
  // shrink the overflow and clamp them before this effect gets to read them.
  const scrollPosRef = useRef({ left: 0, top: 0 })
  const prevZoomRef = useRef(zoom)
  useLayoutEffect(() => {
    const prevZoom = prevZoomRef.current
    prevZoomRef.current = zoom
    const anchor = zoomAnchorRef.current
    zoomAnchorRef.current = null
    const container = scrollContainerRef.current
    const page = container?.querySelector<HTMLElement>('.doc-zoom')
    if (!container || !page || prevZoom === zoom) return

    const ratio = zoom / prevZoom
    const vx = anchor ? anchor.vx : container.clientWidth / 2
    const vy = anchor ? anchor.vy : container.clientHeight / 2
    const cs = getComputedStyle(container)
    const padLeft = parseFloat(cs.paddingLeft) || 0
    const innerWidth = container.clientWidth - padLeft - (parseFloat(cs.paddingRight) || 0)
    const containerRect = container.getBoundingClientRect()
    const pageRect = page.getBoundingClientRect()
    const pageLeft = pageRect.left - containerRect.left + container.scrollLeft
    const pageTop = pageRect.top - containerRect.top + container.scrollTop
    const prevPageLeft = padLeft + Math.max(0, (innerWidth - pageRect.width / ratio) / 2)
    const prev = scrollPosRef.current

    const docX = Math.max(0, prev.left + vx - prevPageLeft)
    const docY = Math.max(0, prev.top + vy - pageTop)
    container.scrollLeft = pageLeft + docX * ratio - vx
    container.scrollTop = pageTop + docY * ratio - vy
    scrollPosRef.current = { left: container.scrollLeft, top: container.scrollTop }
  }, [zoom])

  // ---- protection enforcement (Review > Protect Document) ----
  const fileCtxRef = useRef<FileActionContext>(null as unknown as FileActionContext)
  // Check the just-rendered identity even when the previous render held another lease.
  const storageLocked = !!doc && isWritingReadOnly({ ...fileCtxRef.current, doc, editor, currentContext: undefined })
  const editRestriction = protection?.enforced ? protection.edit : null
  /** modify password set but not entered: honor-system write lock, document read-only */
  const writeLocked = !!writeProtection?.hash && !modifyUnlocked
  /** body is read-only (readOnly/forms/comments restriction or write lock) */
  const isProtected =
    storageLocked || writeLocked ||
    editRestriction === 'readOnly' ||
    editRestriction === 'forms' ||
    editRestriction === 'comments' ||
    (editRestriction !== null && editRestriction !== 'trackedChanges')
  /** comments restriction: body read-only but adding comments stays allowed */
  const commentsAllowed = !writeLocked && !storageLocked && editRestriction === 'comments'
  /** trackedChanges restriction: editing allowed, revision recording forced on */
  const trackChangesForced = !writeLocked && !storageLocked && editRestriction === 'trackedChanges'

  // the trackedChanges restriction keeps the recorder on (the ribbon toggle is disabled)
  useEffect(() => {
    if (trackChangesForced && !trackChanges) setTrackChanges(true)
  }, [trackChangesForced, trackChanges])

  const changeReadMode = useCallback(async (view: boolean) => {
    if (modeBusy.current || releasing.current || isPhasedContentPending()) return
    const ctx = fileCtxRef.current
    const ref = getWritingRef(ctx)
    if (!ref || !ctx.editor || ctx.editor.view.composing || ctx.saveInFlightRef.current) return
    modeBusy.current = true
    if (view) setReadMode(true)
    try {
      const ok = await setWritingView(ctx, view)
      const now = getWritingRef(fileCtxRef.current)
      if (!now || now.generation !== ref.generation || now.docId !== ref.docId) return
      setReadMode(ok ? view : true)
      if (!ok) setStatus('GRANT_DENIED')
    } catch {
      setReadMode(true)
      setStatus('GRANT_DENIED')
    } finally { modeBusy.current = false }
  }, [])

  // Read Mode / Protect Document: the document becomes read-only; Esc leaves Read Mode.
  // A phased open is read-only too: edits while the tail streams could be
  // interleaved with (or serialized without) the not-yet-appended blocks.
  useLayoutEffect(() => {
    if (!editor) return
    editor.setEditable(!terminal.current && !readMode && !isProtected && !docLoading, false)
    if (!readMode) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') void changeReadMode(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [editor, aiPanelKey, readMode, isProtected, docLoading, changeReadMode])

  // Track Changes: the recorder plugin reads its toggle from extension storage
  useLayoutEffect(() => {
    if (!editor) return
    const storage = editor.storage.trackChanges as TrackChangesStorage
    storage.enabled = trackChanges || trackChangesForced
  }, [editor, trackChanges, trackChangesForced])

  // forms protection locks the body but the form's own checkboxes stay
  // clickable; Read Mode and a still-loading document keep them read-only
  useEffect(() => {
    if (!editor) return
    editor.storage.checkboxToggle.formsFill =
      !writeLocked && !storageLocked && editRestriction === 'forms' && !readMode && !docLoading
  }, [editor, storageLocked, writeLocked, editRestriction, readMode, docLoading])

  // window title follows the document, so the OS window list and Switch Window show file names
  useEffect(() => {
    document.title = doc ? doc.fileName : 'GenOffice Docs'
  }, [doc])



  // keep the native View menu's checkmarks (AI Sidebar / Dark Mode) in sync
  // (the IPC field keeps its historical darkCanvas name)
  useEffect(() => {
    window.desktop?.reportViewMenuState?.({ aiSidebar: showAi, darkCanvas: darkPage })
  }, [showAi, darkPage])

  // Crash-recovery copy: while the document is dirty, push a serialized
  // copy to the main process every 30s; a normal save (or discarding on close) removes
  // it, and reopening the file offers Restore/Discard when a newer copy exists.
  useEffect(() => {
    if (tornDown) return
    const timer = window.setInterval(() => {
      if (fileCtxRef.current.doc?.filePath)
        void writeRecoveryCopyImpl(fileCtxRef.current)
    }, 30_000)
    return () => window.clearInterval(timer)
  }, [tornDown])

  // MCP bridge: let an external agent drive this visible editor. Commands arrive
  // from the shell main process and run against the live ctx (refs refresh per render).
  // R8: the document-level AI stores (comments/notes/hf/page-setup/styles) ride in
  // through a ref that later renders fill, so the bridge reads whatever the
  // current document's panels would hand the in-app agent.
  const mcpAiAccessRef = useRef<{
    comments?: AiCommentsAccess
    notes?: AiNotesAccess
    hf?: AiHeaderFooterAccess
    pageSetup?: AiPageSetupAccess
    extras?: AiDocExtras
  }>(null)
  const nativeDraftBusy = useRef<(() => boolean) | null>(null)

  // Recompute the document-level line-height factor while editing:
  // docStyleCss decides it once at parse time, so typing CJK into a blank document
  // kept the Western factor until save/reopen (whole page ~8% shorter than the file).
  useEffect(() => {
    setLiveDocCjk(null)
  }, [doc])
  useEffect(() => {
    if (!editor) return
    const recompute = () => {
      let has = false
      editor.state.doc.descendants((node) => {
        if (has) return false
        if (node.isText && node.text && textHasCjk(node.text)) has = true
        return !has
      })
      setLiveDocCjk(has)
    }
    let timer = 0
    const onUpdate = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(recompute, 300)
    }
    editor.on('update', onUpdate)
    return () => {
      window.clearTimeout(timer)
      editor.off('update', onUpdate)
    }
  }, [editor])

  // Split pane: keep the read-only bottom copy in sync with the editor (debounced)
  useEffect(() => {
    if (!splitView || !editor) return
    const sync = () => setSplitHtml(editor.getHTML())
    sync()
    let timer = 0
    const onUpdate = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(sync, 300)
    }
    editor.on('update', onUpdate)
    return () => {
      window.clearTimeout(timer)
      editor.off('update', onUpdate)
    }
  }, [splitView, editor])

  // Mixed-paper menu export: after the preview mounts and renders, the merge export resumes automatically
  const pendingMixedExportRef = useRef<PendingPdfExport | false>(false)
  // deferrals bump this so the effect re-arms even when the preview is already open
  const [pendingExportTick, setPendingExportTick] = useState(0)
  // Print dialog (Word-style preview + range); the pagination preview is its print source
  const [showPrintDialog, setShowPrintDialog] = useState(false)
  // the dialog auto-opened the pagination preview: close it again with the dialog
  const printAutoOpenedPreviewRef = useRef(false)

  /** App state bundle for the extracted file actions (file-actions.ts); refreshed every render. */
  const openToken = useRef(0)
  const challenge = useRef<{ input: OpenRequest; current: () => boolean; ctx: FileActionContext } | null>(null)
  const dismissChallenge = useCallback(() => {
    const pending = challenge.current
    challenge.current = null
    if (pending) void openWriting(pending.ctx, { ...pending.input, cancelChallenge: true }, pending.current).catch(() => {})
    setDocPwdPrompt(null)
  }, [])
  const pendingMessage = lang.startsWith('zh')
    ? '请先完成保存。当前文档仍有未保存的修改。'
    : 'Finish saving this document before leaving.'
  const leaseScope = useRef<Scope>(localScope())
  const [leaseRevision, setLeaseRevision] = useState(0)
  const modelReady = useRef<Promise<void> | null>(null)
  type Submission = {
    turn: WritingTurn
    current: () => boolean
    owner: () => boolean
    visible: () => boolean
    accepted: Promise<string | undefined>
    settle: (runId?: string) => void
    continuation?: string
    reported: Set<string>
  }
  const chatTurn = useRef<Submission | null>(null)
  const approvingTool = useRef<(() => boolean) | null>(null)
  const unknownSave = useRef<DocRequest | null>(null)
  const modeBusy = useRef(false)
  const releasing = useRef(false)
  const tabClosing = useRef(false)
  const unbindWriting = useRef<(() => void) | null>(null)
  const blocked = useCallback(() => {
    if (nativeDraftBusy.current?.()) return true
    if (terminal.current || restoring.current || unknownSave.current || modeBusy.current || releasing.current) return true
    const ctx = fileCtxRef.current
    return !!ctx.doc && (ctx.saveIncompleteRef.current || ctx.saveInFlightRef.current ||
      isDocDirty(ctx) || !!ctx.editor?.view.composing)
  }, [])
  // terminal remains a hard lock for stale mutations. Once main has forgotten
  // the generation, there is no draft to report or to prompt about on unload.
  const reportsUnsaved = useCallback(() => !terminal.current && blocked(), [blocked])
  const allowReplacement = useCallback(() => {
    if (!blocked()) return true
    showToast(pendingMessage, 'error')
    return false
  }, [blocked, pendingMessage])
  const writingOptions = {
    currentContext: (): FileActionContext => fileCtxRef.current,
    writingScope: leaseScope.current,
    // Body editability and file authorization differ for comments and forms.
    // FS also checks its lease, disk flags and the restricted package delta.
    writingReadOnly: storageLocked || readMode || writeLocked || docLoading,
    pendingInput: () => !!fileCtxRef.current.editor?.view.composing,
  }
  fileCtxRef.current = {
    ...writingOptions,
    editor,
    doc,
    dirtyRef,
    saveInFlightRef,
    saveIncompleteRef,
    pendingMixedExportRef,
    bumpPendingExportTick: () => setPendingExportTick((n) => n + 1),
    printAutoOpenedPreviewRef,
    setShowPrintDialog,
    setStatus: (message) => {
      setStatus(saveIncompleteRef.current && saveInFlightRef.current ? pendingMessage : message)
    },
    setRecent,
    setShowAi,
    setDoc,
    setAiPanelKey,
    setDocCss,
    setDocLoading,
    setShowPagePreview,
    section,
    sectionDirty,
    sections,
    sectionsDirty,
    trailingStartType,
    setSection,
    setSections,
    setSectionDirty,
    setSectionsDirty,
    setTrailingStartType,
    pageColor,
    pageColorDirty,
    setPageColor,
    setPageColorDirty,
    header,
    headerDirty,
    footer,
    footerDirty,
    setHeader,
    setHeaderDirty,
    setFooter,
    setFooterDirty,
    hfVariants,
    hfVariantsDirty,
    setHfVariants,
    setHfVariantsDirty,
    sectionHfEdits,
    setSectionHfEdits,
    titlePg,
    titlePgDirty,
    evenOddHf,
    evenOddHfDirty,
    setTitlePg,
    setTitlePgDirty,
    setEvenOddHf,
    setEvenOddHfDirty,
    // opening a document resets to the resting per-page variant selection
    setHfView: (v: HfView) => {
      setHfViewState(v)
      setHfViewTouched(false)
    },
    pgNumEdit,
    pgNumDirtySections,
    setPgNumEdit,
    setPgNumDirtySections,
    pendingNumbering,
    numberingDirty,
    setPendingNumbering,
    styleUpserts,
    setStyleUpserts,
    comments,
    commentsDirty,
    setComments,
    setCommentsDirty,
    setShowComments,
    setCommentComposing,
    watermark,
    watermarkDirty,
    setWatermark,
    setWatermarkDirty,
    watermarkStyle,
    setWatermarkStyle,
    watermarkPicture,
    setWatermarkPicture,
    inkAnnotations,
    inksDirty,
    setInkAnnotations,
    setInksDirty,
    setInkTool,
    footnotes,
    endnotes,
    notesDirty,
    setFootnotes,
    setEndnotes,
    setNotesDirty,
    sources,
    sourcesDirty,
    setSources,
    setSourcesDirty,
    zoteroDocumentData,
    zoteroDocumentDataDirty,
    setZoteroDocumentData,
    setZoteroDocumentDataDirty,
    themeFonts,
    themeFontsDirty,
    themeColors,
    themeColorsDirty,
    setThemeFonts,
    setThemeFontsDirty,
    setThemeColors,
    setThemeColorsDirty,
    setTrackChanges,
    protection,
    protectionDirty,
    setProtection,
    setProtectionDirty,
    writeProtection,
    writeProtectionDirty,
    setWriteProtection,
    setWriteProtectionDirty,
    removePersonalInfo,
    removePersonalInfoDirty,
    setRemovePersonalInfo,
    setRemovePersonalInfoDirty,
    onWriteProtectionLoaded: (wp) => {
      modifyRef.current = wp?.hash ? getWritingRef(fileCtxRef.current) : null
      setModifyUnlocked(!wp?.hash)
      setModifyPwdPrompt(wp?.hash ? { value: '', errorKey: '' } : null)
    },
    setCompareResult,
    promptDocxPassword: (info) =>
      setDocPwdPrompt({ path: info.path, name: info.name, value: '', errorKey: '', busy: false }),
  }

  // Style definitions are a pending side part. Repaint without adding a body undo step.
  const previewOwner = useRef<DocState['parsed'] | null>(null)
  useEffect(() => {
    const parsed = doc?.parsed
    if (!parsed || !editor) {
      previewOwner.current = null
      if (!parsed) setDocCss('')
      return
    }
    const restore = () => {
      if (previewOwner.current === parsed) {
        editor.storage.listNumbering.styles = parsed.styles
        setDocCss(docStyleCss(parsed))
      }
      previewOwner.current = null
    }
    const pending = Object.values(styleUpserts)
    if (!pending.length) {
      restore()
      return
    }
    let cancelled = false
    const current = () =>
      !cancelled &&
      !editor.isDestroyed &&
      fileCtxRef.current.doc?.parsed === parsed &&
      fileCtxRef.current.styleUpserts === styleUpserts
    void previewStyleDefinitions(parsed, pending)
      .then((styles) => {
        if (!current()) return
        const css = docStyleCss({ ...parsed, styles })
        editor.storage.listNumbering.styles = styles
        previewOwner.current = parsed
        setDocCss(css)
      })
      .catch(() => {
        if (current()) restore()
      })
    return () => {
      cancelled = true
    }
  }, [doc?.parsed, editor, styleUpserts])

  // Only the successful load's setDoc commits a new owner. Failed picks
  // and delayed parsers cannot retarget an already open document.
  const openingContext = useCallback((scope: Scope): FileActionContext => {
    const ctx = fileCtxRef.current
    return { ...ctx, writingScope: scope, setDoc: next => {
      unbindWriting.current?.()
      closed.current = false
      setProtectRef(null)
      setRecovery(null)
      leaseScope.current = scope
      fileCtxRef.current.writingScope = scope
      ctx.setDoc(next)
    } }
  }, [])
  const storyHost = (ctx: FileActionContext) => ({
    ...ctx,
    currentRef: () => getWritingRef(fileCtxRef.current),
    commit: (ref: DocRef, patch: Partial<WritingStoryState>, tr: Transaction) =>
      !terminal.current && !releasing.current && applyWritingStory(ctx, ref, patch, tr),
  })
  const storiesRef = useRef<StoryRevision[]>([])
  const selectedStory = useRef<StoryRevision | null>(null)
  const liveFlags = useRef({ trackChanges, trackChangesForced, readMode, isProtected, docLoading, commentsAllowed, modifyUnlocked, editRestriction })
  useLayoutEffect(() => {
    liveFlags.current = { trackChanges, trackChangesForced, readMode, isProtected, docLoading, commentsAllowed, modifyUnlocked, editRestriction }
  })
  // Acknowledge the React commit of side-story state and of the subsequent save.
  const [draftBarrier, setDraftBarrier] = useState<{ done: () => void } | null>(null)
  useLayoutEffect(() => { draftBarrier?.done() }, [draftBarrier])
  useEffect(() => {
    if (tornDown || !editor) return
    const draft = createNativeDraftSave({
      context: () => fileCtxRef.current,
      capture: (workspaceId, sessionId) => {
        const owner = captureOwner?.()
        const token = openToken.current
        const scope = leaseScope.current
        if (!owner || scope.sessionId !== sessionId || scope.workspaceId !== workspaceId) return null
        return () => {
          const active = captureScope()
          const flags = liveFlags.current
          return owner.current() && openToken.current === token &&
            active.sessionId === scope.sessionId && active.workspaceId === scope.workspaceId &&
            !terminal.current && !releasing.current && !restoring.current && !modeBusy.current &&
            !tabClosing.current && !unknownSave.current && !fileBusy.current &&
            !flags.docLoading && !flags.readMode && !flags.isProtected && !isPhasedContentPending()
        }
      },
      settled: () => new Promise<void>((resolve, reject) => {
        const timer = window.setTimeout(() => reject(new Error('OUTCOME_UNKNOWN')), 4000)
        setDraftBarrier({ done: () => { window.clearTimeout(timer); resolve() } })
      }),
      unknown: request => {
        unknownSave.current = request
        setStatus('OUTCOME_UNKNOWN')
      },
    })
    nativeDraftBusy.current = draft.busy
    const uninstall = installMcpBridge({
      ...draft,
      getCtx: () => fileCtxRef.current,
      getComments: () => mcpAiAccessRef.current?.comments,
      getNotes: () => mcpAiAccessRef.current?.notes,
      getHf: () => mcpAiAccessRef.current?.hf,
      getPageSetup: () => mcpAiAccessRef.current?.pageSetup,
      getExtras: () => mcpAiAccessRef.current?.extras,
    })
    return () => {
      uninstall()
      draft.endDraft()
      nativeDraftBusy.current = null
    }
  }, [tornDown, editor, captureScope, captureOwner])
  useLayoutEffect(() => {
    if (!editor || tornDown) return
    const initial = getWritingRef(fileCtxRef.current)
    const grantId = getWritingGrant(fileCtxRef.current)
    if (!initial || !grantId) return
    let active = true
    let destination: { model: string, recipient: string } | undefined
    const api = window.desktop.docxWriting
    const request = { requestId: crypto.randomUUID(), grantId, ref: initial }
    let pending = false
    // Only a real send receipt can associate a run with this lease. TL reports
    // tool results; main reports pre-dispatch failures and terminal events.
    const receive = (event: WritingReceipt) => {
      const submission = chatTurn.current
      if (!active || !submission || !event?.runId || !event.requestId || !event.ref) return
      const owner = event.ref
      if (owner.docId !== initial.docId || owner.generation !== initial.generation ||
          owner.sessionId !== initial.sessionId || owner.workspaceId !== initial.workspaceId) return
      void submission.accepted.then(id => {
        const ctx = fileCtxRef.current
        const now = active && getWritingRef(ctx)
        if (!now || !id || id !== event.runId || submission !== chatTurn.current ||
            ctx.editor !== editor || editor.isDestroyed || getWritingGrant(ctx) !== grantId ||
            now.generation !== initial.generation || now.docId !== initial.docId ||
            now.sessionId !== initial.sessionId || now.workspaceId !== initial.workspaceId) return
        // A stop invalidates permission to continue, but the visible turn still
        // needs its terminal summary. A different main chat owns no receipts.
        if (!submission.visible()) {
          chatTurn.current = null
          return
        }
        if (event.type === 'result') {
          if (!submission.owner() || submission.reported.has(event.requestId)) return
          submission.reported.add(event.requestId)
        } else chatTurn.current = null
        recordWritingReceipt(editor, event)
      }).catch(() => { /* An observer cannot change the outcome of a completed edit. */ })
    }
    const offReceipt = window.desktop.onWritingReceipt?.(receive)
    const dispose = bindDocumentWriting(editor, () => {
      const c = fileCtxRef.current
      const f = liveFlags.current
      const source = c.doc?.parsed
      const ref = active && !editor.isDestroyed ? getWritingRef(c) : null
      const same = !!ref && ref.generation === initial.generation && ref.docId === initial.docId &&
        ref.workspaceId === initial.workspaceId && ref.sessionId === initial.sessionId
      // Resolve original XML locally for TL inheritance checks only. Keep PM as
      // the authority for current direct formatting, including explicit zeros.
      const document = same ? editor.state.doc : null
      let anchors: Map<number, string | null> | undefined
      const original = (docxIndex: number, kind: 'paragraph' | 'table' | 'image'): Block | undefined => {
        const now = fileCtxRef.current
        if (!active || !same || !ref || !source || !document || !Number.isSafeInteger(docxIndex) ||
            docxIndex < 0 || now.editor !== editor || editor.isDestroyed || document !== editor.state.doc ||
            source !== now.doc?.parsed || !sameVersion(getWritingRef(now), ref) ||
            getWritingGrant(now) !== grantId || terminal.current || releasing.current ||
            liveFlags.current.docLoading || isPhasedContentPending()) return
        const block = source.blocks[docxIndex]
        if (block?.type !== kind || block.docxIndex !== docxIndex) return
        // Index once per immutable snapshot, never once per selected paragraph.
        if (!anchors) {
          const index = new Map<number, string | null>()
          document.forEach(node => {
            const id = node.attrs.docxIndex
            if (Number.isSafeInteger(id) && id >= 0) index.set(id, index.has(id) ? null : node.type.name)
          })
          anchors = index
        }
        const nodeType = kind === 'image' ? 'docProtected' : kind === 'table' ? 'docTable' : 'docParagraph'
        if (anchors.get(docxIndex) === nodeType) return block
      }
      return {
        ref: same ? ref : null, grantId: same ? getWritingGrant(c) : null,
        editRestriction: f.editRestriction, modifyUnlocked: f.modifyUnlocked,
        commentsAllowed: f.commentsAllowed && !f.readMode && !f.docLoading,
        trackChangesForced: f.trackChangesForced,
        originalParagraph: (id: number) => original(id, 'paragraph'),
        originalTable: (id: number) => original(id, 'table')?.table,
        originalImage: (id: number) => original(id, 'image'),
        storyRevisions: () => storiesRef.current,
        prepareWritingStoryRollback,
        applyRevisionBatch: (targets, action, expected, turn) => {
          const ctx = fileCtxRef.current
          if (!active || !same || ctx.editor !== editor || !expected.sessionId ||
              getWritingGrant(ctx) !== grantId || reviewCtxRef.current.revisionsLocked) return 0
          return commitBatch(storyHost(ctx), targets, action, expected, turn)
        },
        applyWritingComment: (range, comment, expected, turnId) => {
          const current = fileCtxRef.current
          const flags = liveFlags.current
          if (!active || !same || !turnId || !flags.commentsAllowed || !flags.modifyUnlocked ||
              flags.docLoading || flags.readMode || flags.trackChangesForced || !comment.trim() ||
              !sameVersion(getWritingRef(current), expected) || !expected.sessionId ||
              getWritingGrant(current) !== grantId || current.editor !== editor ||
              editor.view.composing || range.from >= range.to || range.from < 1 ||
              range.to > editor.state.doc.content.size ||
              !editor.state.doc.resolve(range.from).sameParent(editor.state.doc.resolve(range.to))) return false
          const commentAuthor = reviewCtxRef.current.manualAuthor?.()
          return !!commentAuthor && addCommentAtImpl(reviewCtxRef.current, range, comment, commentAuthor) !== null
        },
        trackChanges: f.trackChanges, locked: f.trackChangesForced || f.isProtected,
        readOnly: f.isProtected || f.readMode || !editor.isEditable,
        dirty: isDocDirty(c), loading: !same || approvingTool.current?.() === false || f.docLoading || isPhasedContentPending() ||
          modeBusy.current || releasing.current || c.saveInFlightRef.current || !editor.view.dom.isConnected,
        onWritingReceipt: receive,
        requestToolApproval: async (q, signal) => {
          const submission = chatTurn.current
          if (!submission || !active || !same || signal.aborted || q.target.kind !== 'anchor') return false
          if (!q.runId || (await submission.accepted) !== q.runId) return false
          const { turn, current } = submission
          const a = q.target.anchor, b = turn.anchor
          // TL compares the entire anchor with MX's previous successful receipt on continuation.
          const continued = !!q.runId && submission.continuation === q.runId
          const valid = () => active && !signal.aborted && chatTurn.current === submission &&
            submission.owner() && sameVersion(getWritingRef(fileCtxRef.current), q.ref) &&
            getWritingGrant(fileCtxRef.current) === turn.grantId && !isWritingReadOnly(fileCtxRef.current) &&
            (continued || (current() && sameVersion(q.ref, turn.ref)))
          if (!valid() || approvingTool.current || !q.runId || q.grantId !== turn.grantId ||
              a.from !== b.from || a.to !== b.to || a.direction !== b.direction ||
              a.kind !== b.kind || a.storyId !== b.storyId || (!continued && (a.sliceHash !== b.sliceHash ||
              JSON.stringify(a.blockIds) !== JSON.stringify(b.blockIds)))) {
            setStatus('选区或文档已经变化，请重新选择后发送。')
            return false
          }
          // The main process links the original turn to runId and toolCallId.
          // WR owns the trusted click. Keep approvalId and the argument object intact.
          approvingTool.current = valid
          try {
            if (!await confirmWritingTool(editor, q, signal) || !valid()) return false
            if (q.mode === 'execute') submission.continuation = q.runId
            return true
          } finally {
            if (approvingTool.current === valid) approvingTool.current = null
          }
        },
        ...destination, generate: destination ? generateWriting : undefined,
      }
    })
    if (initial.sessionId && api.model) {
      pending = true
      modelReady.current = api.model(request).then(reply => {
        const now = active && getWritingRef(fileCtxRef.current)
        if (now && now.generation === initial.generation && now.docId === initial.docId &&
            now.sessionId === initial.sessionId && now.workspaceId === initial.workspaceId &&
            getWritingGrant(fileCtxRef.current) === grantId && reply.ok && reply.requestId === request.requestId &&
            reply.model.trim() && reply.recipient.trim()) {
          destination = { model: reply.model, recipient: reply.recipient }
          forceRender()
        }
      }).catch(() => {}).finally(() => { pending = false })
    }
    const cleanup = () => {
      if (!active) return
      active = false
      offReceipt?.()
      modelReady.current = null
      chatTurn.current?.settle()
      chatTurn.current = null
      if (pending) void api.cancel(request).catch(() => {})
      dispose()
      if (unbindWriting.current === cleanup) unbindWriting.current = null
    }
    unbindWriting.current = cleanup
    return cleanup
  }, [editor, aiPanelKey, tornDown, leaseRevision])

  const clearReleasedEditor = useCallback(() => {
    closed.current = true
    const ed = fileCtxRef.current.editor
    if (ed && !ed.isDestroyed) {
      // The lease has ended. Drop the PM document and all plugin history together,
      // without dispatching an edit on a document which no longer belongs to us.
      const { schema, plugins } = ed.state
      const blank = schema.nodes.doc.createAndFill(null, schema.nodes.docParagraph.createAndFill())
      if (blank) ed.view.updateState(EditorState.create({ schema, plugins, doc: blank }))
    }
    selectedStory.current = null
    storiesRef.current = []
    modifyRef.current = null
    leaseScope.current = localScope()
    setRecovery(null)
    setProtectRef(null)
    setModifyPwdPrompt(null)
    setDocPwdPrompt(null)
    setAiPreset(null)
    setDoc(null)
  }, [])

  const closeWriting = useCallback(async (discard?: DocRef) => {
    const ctx = fileCtxRef.current
    const ref = getWritingRef(ctx)
    if (!ref || terminal.current || restoring.current || unknownSave.current || modeBusy.current || releasing.current)
      return false
    if (discard ? !sameVersion(ref, discard) : blocked() || !canLeaveWriting(ctx, ref)) return false
    ++openToken.current
    releasing.current = true
    const editable = ctx.editor?.isEditable
    ctx.editor?.setEditable(false, false)
    let released = false
    try {
      released = await releaseWriting(ctx, discard)
      if (released) {
        unbindWriting.current?.()
        clearReleasedEditor()
      }
      return released
    } catch { return false }
    finally {
      releasing.current = false
      if (!terminal.current && !released && editable && !ctx.editor?.isDestroyed) ctx.editor?.setEditable(true, false)
    }
  }, [blocked, clearReleasedEditor])

  // docs:teardown is a terminal notification AFTER main forgets the lease.
  // A normal document close uses closeWriting above. Moving the host uses neither.
  useLayoutEffect(() => {
    if (tornDown) return
    const bound = unbindWriting.current
    return window.desktop?.onTeardown?.(() => {
      if (terminal.current || bound !== unbindWriting.current) return
      terminal.current = true
      ++openToken.current
      challenge.current = null
      unknownSave.current = null
      bound?.()
      leaseScope.current = localScope()
      if (editor && !editor.isDestroyed) editor.setEditable(false, false)
      setTornDown(true)
      clearReleasedEditor()
    })
  }, [editor, aiPanelKey, tornDown, leaseRevision])

  // Per-candidate ownership extends across parsing, font adoption and password retry.
  const loadFile = useCallback(async (result: OpenDocxResult, owner: () => boolean = () => true) => {
    if (!result) return 'canceled' as const
    if (!owner() || !allowReplacement()) return 'superseded' as const
    const id = ++openToken.current
    const previous = fileCtxRef.current.doc
    if (isPhasedContentPending()) {
      await waitForFullContent()
      if (id !== openToken.current || !owner() || fileCtxRef.current.doc !== previous ||
          !allowReplacement()) return 'superseded' as const
    }
    const previousBody = fileCtxRef.current.editor?.state.doc
    const current = () => id === openToken.current && owner() &&
      fileCtxRef.current.doc === previous && fileCtxRef.current.editor?.state.doc === previousBody
    const canCommit = () => current() && !blocked()
    dismissChallenge()
    if ('needsPassword' in result) return 'failed' as const
    const outcome = await loadFileImpl(openingContext(localScope()), result, canCommit)
    // a failed open with no document yet (boot, or the open that superseded the
    // boot open) must land on blank instead of the "Opening…" screen
    if (outcome === 'failed' && !fileCtxRef.current.doc && canCommit())
      await newFileImpl(fileCtxRef.current, canCommit)
    if (outcome === 'superseded' && current()) allowReplacement()
    return outcome
  }, [blocked, allowReplacement])

  // file renamed externally (renamed in the shell Home list) → sync the save path and title-bar file name (content unchanged)
  useEffect(
    () =>
      window.desktop?.onRenamedDocx?.(({ oldPath, newPath }) => {
        setDoc((prev) =>
          prev && prev.filePath === oldPath
            ? {
                ...prev,
                filePath: newPath,
                fileName: newPath.split(/[\\/]/).pop() ?? prev.fileName,
              }
            : prev,
        )
      }),
    [],
  )

  useEffect(() => {
    if (!editor) return
    const unsubscribe = window.desktop?.onOpenDocx?.((result) => {
      void loadFile(result)
    })
    // With no pending file the window lands directly in the editor on a blank document
    // (the AI panel carries the generate-from-prompt flow). StrictMode runs the mount
    // effect twice but the pending queues can only be consumed once, so the consume
    // Promise lives in a ref and its result is processed only once.
    bootPendingRef.current ??= Promise.all([
      window.desktop?.consumePendingOpenDocx?.() ?? Promise.resolve(null),
      // Still consume the one-shot new-blank flag so it doesn't leak into the next open
      window.desktop?.consumeNewBlankDoc?.() ?? Promise.resolve(null),
      window.desktop?.consumeAiDocContent?.() ?? Promise.resolve(null),
    ])
    void bootPendingRef.current
      .then(async ([pending, , aiContent]) => {
        if (bootHandledRef.current) return
        bootHandledRef.current = true
        // A failed open (corrupt file etc.) falls back to a blank document —
        // otherwise the tab shows "Opening…" forever with only a status-bar
        // line explaining why (github.com/genspark-ai/genoffice issue #102).
        let outcome = pending ? await loadFile(pending) : 'canceled'
        if (outcome === 'canceled') {
          // Check for persisted last opened file to seamlessly restore upon page switch or reload
          // A workspace pane restores its own target. A global recent file may
          // belong to an entirely different workspace or be newer than this tab.
          const lastFile = embedded ? null : getLastOpenedWordFile()
          if (lastFile) {
            try {
              if (await openRecent(lastFile) === 'ok') return
            } catch (err) {
              console.warn('Failed to restore last opened word file:', err)
            }
          }
        }
        if (outcome === 'canceled') await newFile()
        if (aiContent && !pending) {
          // fileCtxRef refreshes per render: wait until newFile's setDoc landed
          for (let i = 0; i < 100 && !fileCtxRef.current.doc; i++) {
            await new Promise((resolve) => setTimeout(resolve, 20))
          }
          await applyAiDocContentImpl(fileCtxRef.current, aiContent)
        }
      })
      // Open failures also land on a blank document, or the tab stays at "Opening…" forever
      .catch(() => {
        if (bootHandledRef.current) return
        bootHandledRef.current = true
        void newFile().catch(() => {})
      })
    return unsubscribe
    // newFile depends on editor (already in deps); we capture it by closure
    // rather than listing it to avoid a forward-reference TypeScript error
    // (newFile is declared after this effect in source order).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, loadFile])

  const openOwned = useCallback(async (mode: 'new' | 'path' | 'pick' | 'template', path?: string,
    owner: () => boolean = () => true, scope: Scope = captureScope()) => {
    if (!owner() || !allowReplacement()) return 'superseded' as const
    const request = ++openToken.current
    const previous = fileCtxRef.current.doc
    const layout = useLayoutStore.getState().layoutKey
    const current = () => request === openToken.current && layout === useLayoutStore.getState().layoutKey &&
      owner() && fileCtxRef.current.doc === previous && !blocked()
    dismissChallenge()
    setDocPwdPrompt(null)
    if (isPhasedContentPending()) await waitForFullContent()
    if (!current()) return 'superseded' as const
    const before = fileCtxRef.current.editor?.state.doc
    const commit = () => current() && fileCtxRef.current.editor?.state.doc === before
    try {
      const input = { ...scope, requestId: crypto.randomUUID(), mode, ...(path ? { path } : {}) }
      const ctx = openingContext(scope)
      const result = await openWriting(ctx, input, commit)
      if (result.ok) return 'ok' as const
      if (!commit()) return 'superseded' as const
      if (result.code === 'NEEDS_PASSWORD' && result.challengeId) {
        challenge.current = { ctx, current: commit, input: { ...input, challengeId: result.challengeId } }
        setDocPwdPrompt({ path: path ?? '', name: path?.split(/[\\/]/).pop() || 'DOCX', value: '', errorKey: '', busy: false })
        return 'password' as const
      }
      if (result.code === 'CANCELED') return 'canceled' as const
      setStatus(result.code)
    } catch { if (commit()) setStatus('IO_FAILED') }
    return 'failed' as const
  }, [allowReplacement, blocked, captureScope, openingContext])
  const openFile = useCallback(() => openOwned('pick'), [openOwned])
  const newFile = useCallback(async (owner?: () => boolean, scope?: Scope) =>
    (await openOwned('new', undefined, owner, scope)) === 'ok', [openOwned])
  const openRecent = useCallback((path: string, owner?: () => boolean, scope?: Scope) =>
    openOwned('path', path, owner, scope), [openOwned])

  const submitDocPwd = async () => {
    if (!docPwdPrompt || docPwdPrompt.busy || !docPwdPrompt.value) return
    const pending = challenge.current
    if (!pending || !pending.current()) { dismissChallenge(); return }
    setDocPwdPrompt({ ...docPwdPrompt, value: '', busy: true, errorKey: '' })
    try {
      const result = await openWriting(pending.ctx, { ...pending.input, password: docPwdPrompt.value },
        () => challenge.current === pending && pending.current())
      if (challenge.current !== pending) return
      if (!result.ok && pending.current() && result.challengeId &&
          (result.code === 'WRONG_PASSWORD' || result.code === 'NEEDS_PASSWORD')) {
        challenge.current = { ...pending, input: { ...pending.input, challengeId: result.challengeId } }
        setDocPwdPrompt({ ...docPwdPrompt, value: '', busy: false, errorKey: 'appDocPwdWrong' })
        return
      }
      challenge.current = null
      setDocPwdPrompt(null)
      if (!result.ok && pending.current()) setStatus(result.code)
    } catch {
      if (challenge.current === pending) { dismissChallenge(); setStatus('IO_FAILED') }
    }
  }

  const cancelDocPwd = () => {
    dismissChallenge()
    if (!fileCtxRef.current.doc) void newFile()
  }

  /** apply the diff the Protect Document dialog produced (undefined field = unchanged) */
  const applyProtectDialog = async (result: ProtectDialogResult, password?: string) => {
    const expected = protectRef
    const grant = getWritingGrant(fileCtxRef.current)
    setProtectRef(null)
    const current = () => !terminal.current && !!grant && grant === getWritingGrant(fileCtxRef.current) && sameVersion(expected, getWritingRef(fileCtxRef.current))
    if (!expected || !current() || readMode || writeLocked) return
    if (result.protection !== undefined && protection?.enforced) {
      const ok = await unlockWriting(fileCtxRef.current, expected, 'restriction', password ?? '').catch(() => false)
      if (!ok || !current()) { setStatus('PROTECTED'); return }
    }
    let changed = false
    if (isWritingReadOnly(fileCtxRef.current)) { setStatus('PROTECTED'); return }
    if (result.openPassword !== undefined) {
      const cur = fileCtxRef.current.doc
      const res = await window.desktop?.setDocPassword(cur?.filePath ?? null, result.openPassword)
      if (!current() || !res.ok) { setStatus('PROTECTED'); return }
      if (res.ok) {
        setDoc((d) => (d ? { ...d, encrypted: !!result.openPassword } : d))
        // the on-disk file only changes on the next save
        dirtyRef.current = true
        changed = true
      }
    }
    if (result.writeProtection !== undefined) {
      setWriteProtection(result.writeProtection)
      setWriteProtectionDirty(true)
      // the user set (or removed) the modify password themselves: never lock them out
      setModifyUnlocked(true)
      dirtyRef.current = true
      changed = true
    }
    if (result.protection !== undefined) {
      setProtection(result.protection)
      setProtectionDirty(true)
      dirtyRef.current = true
      changed = true
    }
    if (result.removePersonalInfo !== undefined) {
      setRemovePersonalInfo(result.removePersonalInfo)
      setRemovePersonalInfoDirty(true)
      dirtyRef.current = true
      changed = true
    }
    if (changed) setStatus(t('appProtectUpdated'))
  }

  /** modify-password prompt (write-protected document): verify, or fall back to read-only */
  const submitModifyPwd = async () => {
    if (!modifyPwdPrompt || !writeProtection) return
    const expected = modifyRef.current
    if (!expected || !sameVersion(expected, getWritingRef(fileCtxRef.current))) return
    const grant = getWritingGrant(fileCtxRef.current)
    const ok = await unlockWriting(fileCtxRef.current, expected, 'modify', modifyPwdPrompt.value).catch(() => false)
    if (!grant || grant !== getWritingGrant(fileCtxRef.current) || expected !== modifyRef.current || !sameVersion(expected, getWritingRef(fileCtxRef.current))) return
    if (ok) {
      modifyRef.current = null
      setModifyUnlocked(true)
      setModifyPwdPrompt(null)
    } else {
      setModifyPwdPrompt({ value: '', errorKey: 'appDocPwdWrong' })
    }
  }

  useEffect(() => {
    if (!doc?.filePath || tornDown || docLoading || modifyPwdPrompt || closed.current) return
    const ctx = fileCtxRef.current
    const ref = getWritingRef(ctx), grantId = getWritingGrant(ctx)
    if (!ref || !grantId || !canLeaveWriting(ctx, ref)) return
    const request = { ref, grantId, requestId: crypto.randomUUID() }
    let live = true
    void window.desktop.docxWriting.recovery({ ...request, action: 'check' }).then(result => {
      if (live && result.ok && result.available && canLeaveWriting(fileCtxRef.current, ref))
        setRecovery({ request, updatedAt: result.updatedAt, conflict: !!result.conflict })
    }).catch(() => { if (live) setStatus('IO_FAILED') })
    return () => { live = false }
  }, [aiPanelKey, docLoading, !!modifyPwdPrompt, tornDown])
  const decideRecovery = async (action: 'restore' | 'discard') => {
    if (!recovery || restoring.current) return
    const { request } = recovery
    const ctx = fileCtxRef.current
    if (!canLeaveWriting(ctx, request.ref) || getWritingGrant(ctx) !== request.grantId) {
      setRecovery(null); setStatus('STALE_RANGE'); return
    }
    restoring.current = true
    ++openToken.current
    try {
      const ok = action === 'restore' ? await restoreWriting(ctx) :
        (await window.desktop.docxWriting.recovery({ ...request, requestId: crypto.randomUUID(), action })).ok
      if (!ok) setStatus('IO_FAILED')
      else if (action === 'restore' && recovery.conflict) setStatus('EXTERNAL_MODIFIED')
    } catch { setStatus('IO_FAILED') }
    finally { restoring.current = false; setRecovery(null) }
  }

  const save = useCallback(
    async (saveAs: boolean, auto = false) => {
      if (nativeDraftBusy.current?.()) return false
      const ctx = fileCtxRef.current
      if (terminal.current || modeBusy.current || releasing.current || (!unknownSave.current && (ctx.writingReadOnly || isWritingReadOnly(ctx))) || ctx.pendingInput?.()) return false
      const ref = getWritingRef(ctx), grantId = getWritingGrant(ctx)
      if (!ref || !grantId) return false
      const req = unknownSave.current ?? { requestId: crypto.randomUUID(), ref, grantId }
      try {
        const prior = !!unknownSave.current
        const result = prior ? await window.desktop.docxWriting.status(req) :
          await saveWriting(ctx, { requestId: req.requestId, mode: auto ? 'auto' : saveAs ? 'saveAs' : 'save' })
        if (result.status === 'unknown' || (prior && result.status === 'saved' &&
            !canLeaveWriting(fileCtxRef.current, result.ref))) {
          unknownSave.current = req
          setStatus('OUTCOME_UNKNOWN')
          return false
        }
        unknownSave.current = null
        if (result.status === 'incomplete') {
          ctx.saveIncompleteRef.current = true
          setStatus(pendingMessage)
        } else if ('code' in result && result.status !== 'canceled') {
          setStatus(result.code)
          if (!auto) showToast(result.code, 'error')
        }
        return result.status === 'saved' && canLeaveWriting(fileCtxRef.current, result.ref)
      } catch {
        unknownSave.current = req
        setStatus('OUTCOME_UNKNOWN')
        return false
      }
    },
    [pendingMessage],
  )

  // inserting a section break needs one save for the new section to take effect; the
  // flag is consumed in the render after state commit, guaranteeing the save closure
  // sees the latest sectionsDirty/trailingStartType
  const pendingSectionSaveRef = useRef(false)
  useEffect(() => {
    if (pendingSectionSaveRef.current && doc?.filePath) {
      pendingSectionSaveRef.current = false
      void save(false, true)
    }
  })

  /**
   * Insert a section break: the new break paragraph takes a copy of the current
   * section's sectPr (content before the break keeps the original
   * section's settings); "continuous" is written to the following section's (the
   * original current section sectPr's) w:type.
   */
  /**
   * A section's sectPr as save would write it now: unsaved Layout-tab / AI edits
   * applied on top of the parsed XML (a break copies this, not the stale file bytes).
   */
  const effectiveSectPrXml = (idx: number): string | null => {
    const sec = sections[idx]
    if (!sec) return null
    if (sec.pendingBreak) return sec.sectPrXml
    const isLast = idx === sections.length - 1
    let xml = sec.sectPrXml
    if (isLast ? sectionDirty : sectionsDirty.includes(idx)) {
      xml = applySectionSettings(xml, (isLast && section) || sec.settings)
      xml = applyTitlePg(xml, isLast ? titlePg : sec.titlePg)
    } else if (isLast && titlePgDirty) {
      xml = applyTitlePg(xml, titlePg)
    }
    if (isLast ? pgNumEdit !== null : pgNumDirtySections.includes(idx)) {
      const pg = isLast ? pgNumEdit : { fmt: sec.pageNumberFmt, start: sec.pageNumberStart }
      xml = applyPageNumType(xml, pg?.fmt, pg?.start)
    }
    return xml
  }

  const insertSectionBreak = useCallback(
    (
      type: SectionInfo['startType'],
      afterBlockIndex?: number,
      // the AI tool's own section mirror (fresh between renders) and the sectPr copy it chose
      ai?: { sectPr: string; sections: SectionInfo[] },
    ) => {
      if (!editor || !doc) return
      const pmDoc = editor.state.doc
      const live = ai?.sections ?? sections
      // an explicit block (AI tool) targets that block's section instead of the cursor's
      const targetSection =
        afterBlockIndex === undefined
          ? activeSection
          : sectionIndexAtBlock(pmDoc, live, Math.max(afterBlockIndex, 0))
      const target = live[targetSection]
      const sectPrCopy =
        ai?.sectPr ||
        effectiveSectPrXml(targetSection) ||
        applySectionSettings(
          '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr>',
          section ?? sections[0]?.settings ?? DEFAULT_SECTION,
        )
      const genXml = `<w:p><w:pPr>${sectPrCopy}</w:pPr></w:p>`
      // an unsaved section's sectPr lives in its own break paragraph: write the
      // type there before the copy goes in (the copy carries the same XML)
      const pendingXml = target?.pendingBreak ? applySectionStartType(target.sectPrXml, type) : null
      if (pendingXml) patchPendingSectPr(editor, live, targetSection, pendingXml)
      const { $head } = editor.state.selection
      let pos = $head.depth > 0 ? $head.after(1) : $head.pos
      if (afterBlockIndex !== undefined) {
        pos = 0
        for (let i = 0; i <= afterBlockIndex && i < pmDoc.childCount; i++)
          pos += pmDoc.child(i).nodeSize
      }
      editor
        .chain()
        .focus()
        .insertContentAt(pos, {
          type: 'docProtected',
          attrs: {
            blockType: 'passthrough',
            label: 'Section break paragraph',
            previewText: '',
            genXml,
          },
        })
        .run()
      // the section after the break is terminated by the "original current section sectPr",
      // whose w:type decides how the new section starts: always write the chosen type back
      // (including a nextPage reset, so a leftover continuous from the original section doesn't linger)
      if (pendingXml) {
        setSections((prev) =>
          prev.map((s, i) =>
            i === targetSection ? { ...s, startType: type, sectPrXml: pendingXml } : s,
          ),
        )
      } else if (live.length === 0 || targetSection === live.length - 1) {
        setTrailingStartType(type)
      } else {
        setSections((prev) =>
          prev.map((s, i) => (i === targetSection ? { ...s, startType: type } : s)),
        )
        setSectionsDirty((d) => (d.includes(targetSection) ? d : [...d, targetSection]))
      }
      const labels: Record<SectionInfo['startType'], string> = {
        nextPage: t('appBreakNextPage'),
        continuous: t('appBreakContinuous'),
        evenPage: t('appBreakEvenPage'),
        oddPage: t('appBreakOddPage'),
        // parse-only start type (single-column: acts like next page); the UI never inserts it
        nextColumn: t('appBreakNextPage'),
      }
      if (doc.filePath) {
        pendingSectionSaveRef.current = true
        setStatus(t('appSectionBreakInserted', { type: labels[type] }))
      } else {
        setStatus(t('appSectionBreakPending'))
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- effectiveSectPrXml is rebuilt per render from the state listed here
    [
      editor,
      doc,
      sections,
      activeSection,
      section,
      sectionDirty,
      sectionsDirty,
      titlePg,
      titlePgDirty,
      pgNumEdit,
      pgNumDirtySections,
    ],
  )
  const insertSectionBreakRef = useRef(insertSectionBreak)
  insertSectionBreakRef.current = insertSectionBreak

  // ---- List numbering: restart numbering / new lists reuse document definitions (numbering.xml write-back) ----

  /** Floor of numIds allocated within the same render cycle (prevents double allocation before setState commits) */
  const numIdFloorRef = useRef(0)

  /** Allocate an unused numId (above parsed definitions + pending appends + this cycle's allocations) */
  /** App state bundle for the extracted numbering actions (numbering-actions.ts); refreshed every render. */
  const numberingCtxRef = useRef<NumberingContext>(null as unknown as NumberingContext)
  numberingCtxRef.current = {
    editor,
    doc,
    pendingNumbering,
    setPendingNumbering,
    numIdFloorRef,
    setStatus,
  }

  const createCustomListDef = useCallback(
    (levels: CustomNumberingLevel[]) => createCustomListDefImpl(numberingCtxRef.current, levels),
    [],
  )
  const allocateListNumId = useCallback(
    (kind: 'bullet' | 'ordered') => allocateListNumIdImpl(numberingCtxRef.current, kind),
    [],
  )
  const restartNumbering = useCallback(() => restartNumberingImpl(numberingCtxRef.current), [])
  const continueNumbering = useCallback(() => continueNumberingImpl(numberingCtxRef.current), [])

  // ---- Inline fields: insertion and F9 update (cached results recomputed locally) ----

  const fieldValue = useCallback(
    (instr: string): string => {
      const kw = instr.trim().split(/\s+/)[0]?.toUpperCase()
      const now = new Date()
      const picture = datePictureOf(instr)
      const dated = (fallback: () => string) => {
        const value = picture ? formatDatePicture(now, picture) : fallback()
        return wantsFullWidth(instr) ? toFullWidth(value) : value
      }
      switch (kw) {
        case 'DATE':
        case 'CREATEDATE':
        case 'SAVEDATE':
          return dated(() => now.toLocaleDateString('zh-CN'))
        case 'TIME':
          return dated(() => now.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }))
        case 'NUMPAGES':
          return String(pageInfo.total)
        case 'PAGE':
          return String(pageInfo.current)
        case 'FILENAME':
          return doc?.fileName ?? ''
        default:
          return ''
      }
    },
    [pageInfo, doc],
  )

  const insertField = useCallback(
    (instr: string) => {
      if (!editor) return
      const value = fieldValue(instr) || ' '
      editor
        .chain()
        .focus()
        .insertContent({
          type: 'text',
          text: value,
          marks: [{ type: 'instrField', attrs: { instr } }],
        })
        .unsetMark('instrField')
        .run()
      setStatus(t('appFieldInserted', { instr }))
    },
    [editor, fieldValue],
  )

  const referencePage = useRef<(pos: number) => string | undefined>(() => undefined)
  const tocLayoutReady = useRef(false)
  /** F9 uses the same section numbering as the footer and TOC. */
  const updateFields = useCallback(() => {
    if (!editor?.isEditable || reviewCtxRef.current.revisionsLocked) return
    const { state, view } = editor
    const jobs: Array<{ from: number; to: number; text: string; marks: readonly PmMark[] }> = []
    state.doc.descendants((node, pos) => {
      if (!node.isText) return
      const mark = node.marks.find((m) => m.type.name === 'instrField')
      if (!mark) return
      const next = fieldValue(String(mark.attrs.instr))
      if (next && next !== node.text) {
        jobs.push({ from: pos, to: pos + node.nodeSize, text: next, marks: node.marks })
      }
    })
    let tr = state.tr
    for (const j of jobs.sort((a, b) => b.from - a.from)) {
      tr = tr.replaceWith(j.from, j.to, state.schema.text(j.text, [...j.marks]))
    }
    const pages = refreshPageRefs(tr, (pos) => referencePage.current(tr.mapping.invert().map(pos)))
    const numbers = refreshNumberRefs(tr, editor.storage.listNumbering.defs, { words: interfaceWords() })
    if (!tr.docChanged) {
      setStatus(t('appNoFieldsToUpdate'))
      return
    }
    view.dispatch(tr)
    setStatus(t('appFieldsUpdated', { n: jobs.length + pages + numbers }))
  }, [editor, fieldValue])

  // editorRef: lets the handlePaste closure (the useEditor config exists before the instance) reach the instance
  useEffect(() => {
    editorRef.current = editor
    zoteroControllerRef.current = null
  }, [editor])

  useEffect(
    () =>
      window.desktop?.onZoteroRequest(async (request) => {
        try {
          const activeEditor = editorRef.current
          if (!activeEditor) throw new Error('No active GenOffice document')
          const controller =
            zoteroControllerRef.current ??
            new ZoteroDocumentController(activeEditor, {
              get: () => zoteroDocumentDataRef.current,
              set: (value) => {
                setZoteroDocumentData(value)
                setZoteroDocumentDataDirty(true)
              },
            })
          zoteroControllerRef.current = controller
          const result = await controller.handle(request)
          window.desktop?.respondToZotero({ requestId: request.requestId, ok: true, result })
        } catch (error) {
          window.desktop?.respondToZotero({
            requestId: request.requestId,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }),
    [setZoteroDocumentData],
  )

  /** Pasted list items lacking a numId (schema default null; saving would lose list semantics):
   *  reuse the numId of an existing same-kind instance, otherwise fall back to creating a definition */
  useEffect(() => {
    if (!editor) return
    const fill = () => {
      const missing: Array<{ pos: number; attrs: Record<string, unknown> }> = []
      const reuse: Partial<Record<'bullet' | 'ordered', string>> = {}
      editor.state.doc.descendants((node, pos) => {
        if (node.type.name !== 'docListItem') return
        const kind = (node.attrs.kind as 'bullet' | 'ordered') ?? 'bullet'
        if (node.attrs.numId !== null) {
          if (!reuse[kind]) reuse[kind] = String(node.attrs.numId)
          return
        }
        missing.push({ pos, attrs: node.attrs })
      })
      if (missing.length === 0) return
      const idOf: Partial<Record<'bullet' | 'ordered', string | null>> = {}
      let tr = editor.state.tr
      for (const item of missing) {
        const kind = (item.attrs.kind as 'bullet' | 'ordered') ?? 'bullet'
        if (!(kind in idOf)) idOf[kind] = reuse[kind] ?? allocateListNumId(kind)
        const numId = idOf[kind]
        if (numId) tr = tr.setNodeMarkup(item.pos, undefined, { ...item.attrs, numId })
      }
      if (tr.docChanged) editor.view.dispatch(tr)
    }
    editor.on('update', fill)
    return () => {
      editor.off('update', fill)
    }
  }, [editor, allocateListNumId])

  /** Open the page-number-format dialog (initial value = the cursor section's pgNumType) */
  const openPgNumModal = useCallback(() => {
    const sec = sections[Math.min(activeSection, sections.length - 1)]
    setPgNumModal({
      fmt: sec?.pageNumberFmt ?? 'decimal',
      start: sec?.pageNumberStart !== undefined ? String(sec.pageNumberStart) : '',
    })
  }, [sections, activeSection])

  /** Apply the page-number format to the cursor's section: final section via SaveOptions.pgNumType, others rewrite their sectPr */
  const applyPgNumFormat = useCallback(() => {
    if (!pgNumModal) return
    const fmt = pgNumModal.fmt === 'decimal' ? undefined : pgNumModal.fmt
    const start =
      pgNumModal.start.trim() === '' ? undefined : Math.max(0, parseInt(pgNumModal.start, 10) || 0)
    const idx = sections.length > 0 ? Math.min(activeSection, sections.length - 1) : -1
    if (idx >= 0) {
      setSections((prev) =>
        prev.map((s, i) => (i === idx ? { ...s, pageNumberFmt: fmt, pageNumberStart: start } : s)),
      )
    }
    if (idx < 0 || idx === sections.length - 1) {
      setPgNumEdit({
        ...(fmt !== undefined ? { fmt } : {}),
        ...(start !== undefined ? { start } : {}),
      })
    } else {
      setPgNumDirtySections((d) => (d.includes(idx) ? d : [...d, idx]))
    }
    setPgNumModal(null)
    setStatus(t('appPgNumFormatSet'))
  }, [pgNumModal, sections, activeSection])

  const exportPdf = useCallback(
    (outPath?: string) => exportPdfImpl(fileCtxRef.current, outPath),
    [],
  )
  const exportHtml = useCallback(
    (outPath?: string) => exportHtmlImpl(fileCtxRef.current, outPath),
    [],
  )
  const exportImages = useCallback(() => exportImagesImpl(fileCtxRef.current), [])
  const printDoc = useCallback(() => printDocImpl(fileCtxRef.current), [])

  // for real-device verification: trigger export directly via CDP (same as __pageDebug)
  useEffect(() => {
    ;(window as unknown as Record<string, unknown>).__exportPdf = exportPdf
    ;(window as unknown as Record<string, unknown>).__exportImages = exportImages
    ;(window as unknown as Record<string, unknown>).__openPagePreview = () =>
      setShowPagePreview(true)
  }, [exportPdf, exportImages])

  // Headless export mode (--headless-export): this renderer lives in a hidden
  // window whose only job is to run the File menu's PDF or HTML export against
  // a path the CLI chose, then report back so the main process can quit.
  const headlessExportStartedRef = useRef(false)
  useEffect(() => {
    if (headlessExportStartedRef.current) return
    headlessExportStartedRef.current = true
    void (async () => {
      const target = await window.desktop?.consumeHeadlessExport()
      if (!target) return
      const report = await runHeadlessDocumentExport(
        target.outPath,
        // A failed open falls back to an untitled blank document (filePath
        // null); exporting that would hand the CLI a blank PDF and call it
        // success, so only a document that came from disk counts as ready.
        () => {
          const doc = fileCtxRef.current.doc
          return { opened: typeof doc?.filePath === 'string', failed: doc?.filePath === null }
        },
        target.format === 'html' ? exportHtml : exportPdf,
      )
      window.desktop?.headlessExportDone(report)
    })()
  }, [exportPdf, exportHtml])

  useEffect(() => {
    const pending = pendingMixedExportRef.current
    if (pending === false) return
    if (!showPagePreview) {
      // preview dismissed while the export was parked: settle as canceled
      pendingMixedExportRef.current = false
      pending.resolve(false)
      setStatus(t('appExportPdfCanceled'))
      return
    }
    // The ref keeps holding `pending` while the wait runs; every settle path
    // must claim it (identity check + clear in one sync segment), so a loop
    // superseded by a newer deferral dies silently instead of double-settling
    // or exporting concurrently.
    const claim = () => {
      if (pendingMixedExportRef.current !== pending) return false
      pendingMixedExportRef.current = false
      return true
    }
    const timer = window.setTimeout(async () => {
      // preview pages mount asynchronously; the export needs at least one.
      // Never re-enter exportPdf without a page: the pageless paths would
      // defer again (unbounded loop) or repeat an already-failed direct print.
      for (let i = 0; i < 40 && !document.querySelector('.pv-page'); i++) {
        await new Promise((r) => window.setTimeout(r, 250))
        if (pendingMixedExportRef.current !== pending) return
        if (!document.querySelector('.pagination-preview')) {
          if (!claim()) return
          pending.resolve(false)
          setStatus(t('appExportPdfCanceled'))
          return
        }
      }
      if (!claim()) return
      if (!document.querySelector('.pv-page')) {
        pending.resolve(false)
        setStatus(t('appExportPdfFailed', { error: 'pagination preview produced no pages' }))
        return
      }
      void exportPdf(pending.outPath).then(pending.resolve, () => pending.resolve(false))
    }, 1200)
    return () => window.clearTimeout(timer)
  }, [showPagePreview, pendingExportTick, exportPdf])

  const closePrintDialog = useCallback(() => {
    setShowPrintDialog(false)
    if (printAutoOpenedPreviewRef.current) {
      printAutoOpenedPreviewRef.current = false
      setShowPagePreview(false)
    }
  }, [])

  // ---- References: footnotes / endnotes ----

  const [notePrompt, setNotePrompt] = useState<NotePrompt | null>(null)

  /** App state bundle for the extracted review actions (review-actions.ts); refreshed every render. */
  const reviewCtxRef = useRef<ReviewContext & { manualAuthor?: () => string }>(null as unknown as ReviewContext)
  const [revAuthorFilter, setRevAuthorFilter] = useState<Set<string> | null>(null)
  const [markupFilter, setMarkupFilter] = useState({ insDel: true, format: true })
  useLayoutEffect(() => {
    setRevAuthorFilter(null)
    setMarkupFilter({ insDel: true, format: true })
  }, [aiPanelKey])
  const stories = useMemo(() => readStories(fileCtxRef.current),
    [editor?.state.doc, doc, aiPanelKey, sections, footnotes, endnotes, header, footer, headerDirty,
      footerDirty, hfVariants, hfVariantsDirty, sectionHfEdits])
  const storyVersion = useRef<DocRef | null>(null)
  useLayoutEffect(() => {
    storiesRef.current = stories
    storyVersion.current = getWritingRef(fileCtxRef.current)
    selectedStory.current = null
    if (!editor) return
    const clear = () => { selectedStory.current = null }
    editor.on('selectionUpdate', clear)
    return () => { editor.off('selectionUpdate', clear) }
  }, [stories, editor])
  const showStoryRevision = (target: StoryRevision) => {
    if (!editor || !storiesRef.current.includes(target) ||
        !sameVersion(storyVersion.current, getWritingRef(fileCtxRef.current))) {
      setStatus('STALE_RANGE')
      return
    }
    selectedStory.current = target
    const variant = target.story.kind === 'footer' ? footerAreaView : headerAreaView
    if (!revealStory(editor, target, sections.length, variant))
      setStatus(lang.startsWith('zh') ? '无法准确定位此区域，正文选区未移动' : 'Could not locate this area')
  }
  const revisionAuthors = useMemo(
    () => editor && doc ? [...new Set([...distinctRevisionAuthors(editor.state.doc), ...stories.map(r => r.author)])] : [],
    [editor?.state.doc, doc, stories],
  )
  const revisionFilter = useMemo(() => ({
    insDel: markupFilter.insDel && (revisionDisplay === 'all' || revisionDisplay === 'simple'),
    format: markupFilter.format && (revisionDisplay === 'all' || revisionDisplay === 'simple'),
    hiddenAuthors: revAuthorFilter === null ? [] : revisionAuthors.filter(a => !revAuthorFilter.has(a)),
  }), [revisionDisplay, revisionAuthors, revAuthorFilter, markupFilter])
  reviewCtxRef.current = {
    manualAuthor: () => documentAuthor?.trim() || t('editorDefaultAuthor'),
    revisionFilter,
    storyRevisions: () => storiesRef.current,
    currentStoryRevision: () => selectedStory.current,
    showStoryRevision,
    applyStoryRevisions: (targets, action, tr) => {
      const expected = storyVersion.current
      if (!expected || reviewCtxRef.current.revisionsLocked ||
          targets.some(t => !storiesRef.current.includes(t))) return false
      const ctx = fileCtxRef.current
      if (!commitStories(storyHost(ctx), expected, targets, action, tr)) return false
      storiesRef.current = readStories(fileCtxRef.current)
      selectedStory.current = null
      return true
    },
    revisionsLocked: isProtected || trackChangesForced || readMode || docLoading,
    commentsAllowed: commentsAllowed && !readMode && !docLoading,
    editor,
    doc,
    dirtyRef,
    setStatus,
    notePrompt,
    setNotePrompt,
    footnotes,
    endnotes,
    setFootnotes,
    setEndnotes,
    setNotesDirty,
    // a getter into the live mirror, not a render-time reference: AI tool
    // calls run several review actions between renders, and each one must
    // see the previous write (setComments replaces the array)
    get comments() {
      return commentsLiveRef.current
    },
    setComments,
    setCommentsDirty,
    setCommentComposing,
    setShowComments,
    setInkAnnotations,
    setInksDirty,
    setCompareResult,
  }

  const insertNote = useCallback((kind: 'footnote' | 'endnote') => {
    setNotePrompt({ kind })
  }, [])

  const editNote = useCallback((kind: 'footnote' | 'endnote', id: string) => {
    setNotePrompt({ kind, id })
  }, [])

  const submitNote = useCallback((text: string) => submitNoteImpl(reviewCtxRef.current, text), [])

  const deleteNote = useCallback(
    (kind: 'footnote' | 'endnote', id: string) => deleteNoteImpl(reviewCtxRef.current, kind, id),
    [],
  )

  // Word: body shading of resolved threads is hidden
  useEffect(() => {
    if (!editor) return
    const done = new Set(comments.filter((c) => c.done).map((c) => c.id))
    editor.view.dispatch(editor.state.tr
      .setMeta(resolvedCommentsPluginKey, done)
      .setMeta(inlineThreadKey, balloons === 'inline' ? comments : [])
      .setMeta('addToHistory', false))
  }, [editor, comments, balloons])

  /** Compare panel: export the merged revision document (w:ins / w:del) */
  const exportCompareDocx = useCallback(async () => {
    if (!doc || !compareResult?.otherBlocks) return
    try {
      const { finalBlocks } = buildCompareFinalBlocks(
        doc.parsed.blocks,
        compareResult.otherBlocks,
      )
      const bytes = await zipDocxBytes(doc.parsed, finalBlocks, {})
      const name = `${doc.fileName.replace(/\.docx$/i, '')}-compare.docx`
      const buffer = bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength,
      ) as ArrayBuffer
      const res = await window.desktop?.saveDocxNew(name, buffer)
      setStatus(res.ok && res.path ? `${t('appCompareExport')}: ${res.path}` : t('appCompareFailed', { error: res.error ?? '' }))
    } catch (err) {
      setStatus(t('appCompareFailed', { error: String(err) }))
    }
  }, [doc, compareResult, t])

  const cancelNewComment = useCallback(() => cancelNewCommentImpl(reviewCtxRef.current), [])
  const startNewComment = useCallback(() => startNewCommentImpl(reviewCtxRef.current), [])
  const submitNewComment = useCallback(
    (text: string) => submitNewCommentImpl(reviewCtxRef.current, text),
    [],
  )
  const replyToComment = useCallback(
    (parentId: string, text: string) => replyToCommentImpl(reviewCtxRef.current, parentId, text),
    [],
  )
  const [marginFocus, setMarginFocus] = useState<{ scope: number; id: string } | null>(null)
  const marginThreadRef = useRef<MarginThread | undefined>(undefined)
  const focusedThread = commentsView === 'contextual' && marginFocus?.scope === aiPanelKey
    ? marginFocus.id : undefined
  const mayComment = !fileCtxRef.current.writingReadOnly && !isWritingReadOnly(fileCtxRef.current)
    && (!isProtected || commentsAllowed)
  const marginGrant = getWritingGrant(fileCtxRef.current)
  marginThreadRef.current = commentsView === 'contextual' ? {
    id: focusedThread,
    scope: aiPanelKey,
    act: mayComment && marginGrant ? (rootId, action) => {
      const ctx = fileCtxRef.current
      const review = reviewCtxRef.current
      if (
        terminal.current || releasing.current || modeBusy.current || ctx.saveInFlightRef.current ||
        ctx.editor !== editor || !editor || editor.isDestroyed || !editor.view.dom.isConnected ||
        ctx.writingReadOnly || getWritingGrant(ctx) !== marginGrant || isWritingReadOnly(ctx) ||
        !review.comments.some((c) => c.id === rootId && !c.parentId && !c.done)
      ) return false
      if (action.type === 'reply') return rootId === focusedThread && replyToComment(rootId, action.text)
      if (action.type === 'resolve') return resolveCommentImpl(review, rootId, true, action.edits)
      if (!review.comments.some(c => c.id === action.id && (c.parentId ?? c.id) === rootId)) return false
      return action.type === 'edit'
        ? editCommentImpl(review, action.id, action.text)
        : deleteCommentImpl(review, action.id)
    } : undefined,
  } : undefined
  const editComment = useCallback(
    (id: string, text: string) => editCommentImpl(reviewCtxRef.current, id, text),
    [],
  )
  const resolveComment = useCallback(
    (id: string, done: boolean) => resolveCommentImpl(reviewCtxRef.current, id, done),
    [],
  )
  const deleteComment = useCallback((id: string) => deleteCommentImpl(reviewCtxRef.current, id), [])
  const deleteAllComments = useCallback(
    () => deleteAllCommentsImpl(reviewCtxRef.current),
    [],
  )
  const handleRevision = useCallback(
    (action: 'accept' | 'reject', scope: boolean | RevisionScope) =>
      handleRevisionImpl(reviewCtxRef.current, action, scope),
    [],
  )
  const addInk = useCallback(
    (annotation: InkAnnotation) => addInkImpl(reviewCtxRef.current, annotation),
    [],
  )
  const removeInks = useCallback((ids: string[]) => removeInksImpl(reviewCtxRef.current, ids), [])
  const clearInks = useCallback(() => clearInksImpl(reviewCtxRef.current), [])
  const compareWithFile = useCallback(() => compareWithFileImpl(reviewCtxRef.current), [])

  const revisionCount = editor && doc ? revisionCountOfDoc(editor.state.doc) : 0

  // seed the pre-edit layout baseline into the undo mirror whenever a document
  // becomes active: without it, undoing the FIRST layout change lands the attr
  // on null and the watcher never replays the original state (review round F)
  useEffect(() => {
    if (!editor || !doc) return
    if (editor.state.doc.attrs.layoutUndo != null) return
    editor.view.dispatch(
      editor.state.tr
        .setMeta('layoutUndoMirror', true)
        .setMeta('addToHistory', false)
        .setDocAttribute('layoutUndo', layoutStateRef.current),
    )
  }, [editor, doc])
  // ---- reviewer filter (Word: 显示标记 → 特定人员) ----
  const revisionFilterCss = useMemo(() => {
    if (revisionDisplay === 'none' || revisionDisplay === 'original') return null
    const conditions = (key: string, shown: boolean) => !shown ? [''] :
      revisionFilter.hiddenAuthors.map(a => '[data-' + key + '-author="' + CSS.escape(a) + '"]')
    return [
      ...conditions('ins', revisionFilter.insDel).map(q => '.app .doc-ins' + q + '{color:inherit!important;text-decoration:none!important}'),
      ...conditions('del', revisionFilter.insDel).map(q => '.app .doc-del' + q + '{display:none!important}'),
      ...conditions('rpr', revisionFilter.format).map(q => '.app .has-rpr-change' + q + '{text-decoration:none!important}'),
      ...conditions('ppr-change', revisionFilter.format).map(q =>
        '.app .has-ppr-change' + q + '{border-left:none!important;padding-left:0!important}' +
        '.app .has-ppr-change' + q + '::after{content:none!important}'),
    ].join('')
  }, [revisionFilter, revisionDisplay])
  const toggleRevAuthor = useCallback(
    (author: string) => {
      setRevAuthorFilter((prev) => {
        // from "all" (null): unchecking one author keeps the rest checked
        const authors = new Set(prev ?? revisionAuthors)
        if (authors.has(author)) authors.delete(author)
        else authors.add(author)
        // everything checked again = no filter
        return authors.size === revisionAuthors.length && revisionAuthors.length > 0 ? null : authors
      })
    },
    [revisionAuthors],
  )
  // open comment threads add the markup column right of the paper: width-fit
  // zoom must count it or the canvas overflows the pane
  const markupExtra = useMemo(
    () => (balloons !== 'inline' && commentsView === 'contextual' &&
      comments.some((c) => !c.parentId && !c.done) ? MARKUP_AREA_W : 0),
    [comments, commentsView, balloons],
  )

  /** Uncapped width-fit ratio (%) from the scroller's measured size */
  const rawFitWidth = useCallback(() => {
    if (!section) return null
    const scroller = scrollContainerRef.current
    if (!scroller || scroller.clientWidth <= 48) return null
    return fitRatio(scroller, twipsToPx(section.pageWidth) + markupExtra) * 100
  }, [section, markupExtra])

  /** Last auto-fit: if current zoom still equals its value → "fit mode", re-fit on size changes */
  const lastFitRef = useRef<{ mode: 'width' | 'page' | 'multi'; value: number } | null>(null)
  const zoomLiveRef = useRef(zoom)
  useEffect(() => {
    zoomLiveRef.current = zoom
  }, [zoom])

  /** Word's page-width / whole-page zoom: compute the actual zoom ratio from the current window size */
  const [multipageMode, setMultipageMode] = useState(false)
  const [mpRevision, setMpRevision] = useState(0)
  const mpCurrent = useRef<number | null>(null)
  const refitZoom = useCallback(
    (mode: 'width' | 'page' | 'multi') => {
      if (!section) return
      const scroller = scrollContainerRef.current
      if (!scroller) return
      const pad = 48
      const wFit =
        fitRatio(scroller, twipsToPx(section.pageWidth) + markupExtra) * 100
      const hFit = ((scroller.clientHeight - pad) / twipsToPx(section.pageHeight)) * 100
      // whole page = the entire page visible, so it must fit both dimensions;
      // floor, not round: rounding up would push the page past the pane edge
      const slotW = twipsToPx(section.pageWidth) + markupExtra
      const byHeight = clampDocsZoom(Math.floor(hFit))
      const next = mode === 'multi'
        ? multipageColumns(scroller.clientWidth, slotW, byHeight) >= 2
          ? byHeight
          : multipageZoomForColumns(scroller.clientWidth, slotW, 2)
        : mode === 'width' ? wFit : Math.min(wFit, hFit)
      const applied = clampDocsZoom(Math.floor(next))
      lastFitRef.current = { mode, value: applied }
      setZoom(applied)
    },
    [section, markupExtra],
  )

  const zoomFit = useCallback((mode: 'width' | 'page' | 'multi') => {
    setMultipageMode(mode === 'multi')
    refitZoom(mode)
  }, [refitZoom])

  // On scroller size changes (window/AI-dock/nav-pane toggles): follow with a
  // re-fit while in fit mode, and clamp any manual zoom back down to width-fit
  // whenever the page no longer fits horizontally — the canvas must never
  // overflow the pane on a resize (same contract as the slides stage). A manual
  // zoom smaller than fit is left alone.
  useEffect(() => {
    const el = scrollContainerRef.current
    if (!doc || !el) return
    let resizeTimer: number | undefined

    const applyResizeFit = () => {
      const raw = rawFitWidth()
      if (raw == null) return
      const lf = lastFitRef.current
      if (lf != null && Math.abs(zoomLiveRef.current - lf.value) <= 0.5) {
        refitZoom(lf.mode) // fit mode: follow the container in the user's chosen fit
        return
      }
      // The overflow test uses the uncapped ratio: a manual zoom that still
      // fits (or is smaller than fit) is the user's choice and must be kept
      if (zoomLiveRef.current <= raw + 0.5) return
      refitZoom('width')
    }

    const ro = new ResizeObserver(() => {
      // While sidebar is being dragged, defer fit to avoid full React re-render & pagination on every frame
      const isDraggingSidebar =
        Boolean((window as unknown as { __isSidebarResizing?: boolean }).__isSidebarResizing) ||
        document.body.classList.contains('is-sidebar-resizing')

      if (isDraggingSidebar) {
        if (resizeTimer) window.clearTimeout(resizeTimer)
        resizeTimer = window.setTimeout(applyResizeFit, 120)
        return
      }

      // Refit with the grid's ResizeObserver so it can anchor the active page
      // once, instead of zooming a second time after changing columns.
      if (lastFitRef.current?.mode === 'multi' && Math.abs(zoomLiveRef.current - lastFitRef.current.value) <= 0.5) {
        if (resizeTimer) window.clearTimeout(resizeTimer)
        applyResizeFit()
        return
      }

      // Normal window resize: light debounce to coalesce rapid resize events
      if (resizeTimer) window.clearTimeout(resizeTimer)
      resizeTimer = window.setTimeout(applyResizeFit, 40)
    })
    ro.observe(el)

    const onSidebarResizeEnd = () => {
      if (resizeTimer) window.clearTimeout(resizeTimer)
      applyResizeFit()
    }
    window.addEventListener('sidebar-resize-end', onSidebarResizeEnd)

    return () => {
      if (resizeTimer) window.clearTimeout(resizeTimer)
      ro.disconnect()
      window.removeEventListener('sidebar-resize-end', onSidebarResizeEnd)
    }
  }, [doc, refitZoom, rawFitWidth])

  // markup column appearing/disappearing changes the canvas width without a
  // pane resize: apply the same follow/clamp rules as the ResizeObserver above
  useEffect(() => {
    if (!doc) return
    const raw = rawFitWidth()
    if (raw == null) return
    const lf = lastFitRef.current
    if (lf != null && Math.abs(zoomLiveRef.current - lf.value) <= 0.5) refitZoom(lf.mode)
    else if (zoomLiveRef.current > raw + 0.5) refitZoom('width')
  }, [doc, markupExtra, rawFitWidth, refitZoom])

  // Read Mode opens at 1:1 — the same page size as the Page Preview — and the
  // user's zoom / fit mode is restored on exit (wheel zoom still works inside).
  // Layout effect: it must snapshot/restore before the ResizeObserver reacts to
  // the .read-mode chrome toggling (RO callbacks fire at layout time, after
  // layout effects but before passive effects), or zoomFit would rewrite
  // lastFitRef first; zoomLiveRef is synced here for the same reason.
  const preReadZoomRef = useRef<{
    zoom: number
    fit: { mode: 'width' | 'page' | 'multi'; value: number } | null
  } | null>(null)
  useLayoutEffect(() => {
    if (readMode) {
      preReadZoomRef.current = { zoom: zoomLiveRef.current, fit: lastFitRef.current }
      lastFitRef.current = null
      zoomLiveRef.current = 100
      setZoom(100)
    } else if (preReadZoomRef.current) {
      const prev = preReadZoomRef.current
      preReadZoomRef.current = null
      lastFitRef.current = prev.fit
      zoomLiveRef.current = prev.zoom
      setZoom(prev.zoom)
    }
  }, [readMode])

  // note paragraph metrics per pStyle + direct spacing (notes without either use Normal/docDefaults)
  const noteStyleOf = useMemo(() => {
    const cache = new Map<string, ReturnType<typeof resolveNoteStyle>>()
    return (note?: Pick<NoteInfo, 'styleId' | 'spacing' | 'richParas'>) => {
      const runStyle = noteRunStyle(note?.richParas)
      const key = `${note?.styleId ?? ''}|${JSON.stringify(note?.spacing ?? null)}|${runStyle.fontFamily ?? ''}|${runStyle.sizeHalfPoints ?? ''}`
      let v = cache.get(key)
      if (!v) {
        v = doc
          ? { ...resolveNoteStyle(doc.parsed, note?.styleId, note?.spacing), ...runStyle }
          : {}
        cache.set(key, v)
      }
      return v
    }
  }, [doc])

  const noteSeparators = useMemo(() => {
    const row = (sep?: Pick<NoteInfo, 'styleId' | 'spacing'>) =>
      separatorRow(section?.docGrid, sep ? noteStyleOf(sep) : undefined)
    return {
      foot: row(doc?.parsed.footnoteSeparator),
      end: row(doc?.parsed.endnoteSeparator),
    }
  }, [section, doc, noteStyleOf])

  // List edits renumber the in-body references in the same transaction.
  const liveNotes = useMemo(
    () => liveNoteRefs(editor && !editor.isDestroyed && (footnotes.length || endnotes.length)
      ? editor.state.doc : undefined),
    [doc, editor, footnotes, endnotes],
  )

  // per-note render metrics: resolved style line height/size plus the entry's
  // height at the renderers' exact styles (DOM wrap truth; the char-width
  // estimate stays as the DOM-less fallback and the parity runner's model)
  const noteRenderInfoOf = useMemo(() => {
    const cache = new Map<
      string,
      { height: number; lineHeightPx: number; fontSizePt: number; fontFamily?: string }
    >()
    return (
      fn: NoteInfo | undefined,
      no: number,
      sec: SectionSettings,
      kind: NoteKind,
    ): { height: number; lineHeightPx: number; fontSizePt: number; fontFamily?: string } => {
      const contentW = twipsToPx(sec.pageWidth - sec.marginLeft - sec.marginRight)
      const key = `${kind}|${fn?.id ?? ''}|${no}|${Math.round(contentW)}|${fn?.styleId ?? ''}|${fn?.text ?? ''}`
      let v = cache.get(key)
      if (!v) {
        const style = noteStyleOf(fn)
        const lineHeightPx = noteLineHeightPx(sec.docGrid, style)
        const fontSizePt = style.sizeHalfPoints ? style.sizeHalfPoints / 2 : 10
        const fontFamily = style.fontFamily ? cssFontFamily(style.fontFamily) : undefined
        const height =
          measureNoteHeightDom(
            {
              no,
              marker: liveNotes.marker(kind, fn?.id ?? '', no),
              text: fn?.text ?? '',
              ...(fn?.richParas ? { richParas: fn.richParas } : {}),
              ...(fn?.noRefMark ? { noRefMark: true as const } : {}),
            },
            kind,
            contentW,
            lineHeightPx,
            fontSizePt,
            fontFamily,
          ) ??
          estimateFootnoteHeight(
            fn?.text ?? '',
            contentW,
            sec.docGrid,
            undefined,
            style,
            fn?.richParas,
          )
        v = { height, lineHeightPx, fontSizePt, ...(fontFamily ? { fontFamily } : {}) }
        cache.set(key, v)
      }
      return v
    }
    // note-list deps only reset the cache (keys carry the note text, but
    // formatting-only edits keep it — a fresh map re-measures them)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [footnotes, endnotes, noteStyleOf, liveNotes])

  // A protected XML-only reference has no live node, so retain its parsed number.
  const noteNo = useCallback(
    (kind: 'footnote' | 'endnote', id: string, index: number): number =>
      liveNotes.byId.get(`${kind}:${id}`)?.num ?? doc?.parsed.noteNumbers?.[`${kind}:${id}`] ?? index + 1,
    [doc, liveNotes],
  )

  // page-bottom heights (px) reserved for footnote references inside a block, one per
  // reference in run order, measured with the marker the page will draw
  const footnoteBandsOf = useCallback(
    (b: Block): Array<{ heightPx: number }> => {
      if (footnotes.length === 0) return []
      const bands: Array<{ heightPx: number }> = []
      for (const id of liveNotes.footnotes(b)) {
        const sec =
          sections.find((s) => (b.docxIndex ?? 0) <= s.lastBlockIndex)?.settings ?? section
        if (!sec) continue
        const i = footnotes.findIndex((f) => f.id === id)
        if (i < 0) continue
        bands.push({
          heightPx: noteRenderInfoOf(footnotes[i], noteNo('footnote', id, i), sec, 'footnote').height,
        })
      }
      // the once-per-page separator is charged by the pagination engine, not per block
      return bands
    },
    [footnotes, sections, section, noteRenderInfoOf, noteNo, liveNotes],
  )

  // typed w:docGrid line pitch (pt) when every section shares one; null = no snapping
  const gridPitchPt = useMemo(() => docGridPitchPt(sections), [sections])
  // mixed grids: .doc-page keeps the first typed pitch as the inheritance
  // fallback (floats/notes/web view); print blocks get per-section overrides
  // via sectionGridPitchSpecs on the layout channel
  const mixedGridPitchPt = useMemo(() => {
    if (gridPitchPt != null) return null
    for (const s of sections) {
      const p = sectionGridPitchPt(s)
      if (p != null) return p
    }
    return null
  }, [sections, gridPitchPt])

  // w:docGrid charSpace character grid: uniform per-character letter-spacing
  // delta (pt); mixed docs deliver it per block via sectionCharSpaceSpecs
  const charSpacePt = useMemo(() => docCharSpacePt(sections), [sections])

  const gridBasePt = useMemo(() => gridBaseSizePt(doc?.parsed.styles, doc?.parsed.docDefaults), [doc])
  const legacyGrid = (doc?.parsed.compatibilityMode ?? 0) < 15
  const charCellPt = useMemo(() => docCharCellPt(sections, gridBasePt), [sections, gridBasePt])
  const rightIndentPt = useMemo(
    () => docRightIndentPt(sections, gridBasePt, legacyGrid),
    [sections, gridBasePt, legacyGrid],
  )
  const gridMovesRightIndent = useMemo(
    () => sections.some((s) => sectionRightIndentPt(s, gridBasePt, legacyGrid) !== 0),
    [sections, gridBasePt, legacyGrid],
  )
  const balancedGrid = doc?.parsed.balanceDbcsSpacing === true
  const usesGridRuns = sections.some((s) => s.settings.docGrid?.type === 'snapToChars' ||
    (balancedGrid && s.settings.docGrid?.type === 'linesAndChars'))
  useLayoutEffect(() => {
    if (!usesGridRuns || !editor || editor.isDestroyed) return
    editor.registerPlugin(gridRunPlugin)
    return () => {
      if (!editor.isDestroyed) editor.unregisterPlugin(gridRunKey)
    }
  }, [editor, usesGridRuns])

  const hfPhantom = useMemo(
    () => (doc && pageColor ? hfPhantomSpec(doc.parsed) : null),
    [doc, pageColor],
  )

  // single-section header/footer push-down: body top = max(marginTop, headerDist + header height)
  const singleHfPx = useMemo((): SectionHfHeights => {
    if (!section) return { headerPx: 0, footerPx: 0 }
    const contentW = twipsToPx(section.pageWidth - section.marginLeft - section.marginRight)
    return {
      headerPx: hfReservedHeightPx(
        'header',
        hfLayoutHeader(header, hfPhantom),
        contentW,
        doc?.parsed.headerImages,
        hfHeaderGeom(section),
      ),
      footerPx: hfReservedHeightPx('footer', hfFooterLine(footer, hfPhantom), contentW, doc?.parsed.footerImages),
      // live titlePg: the first page draws the live first-page variant (pageHfOf),
      // so its reserved heights track the live state, not the parsed parts
      ...(titlePg
        ? {
            firstHeaderPx: hfReservedHeightPx(
              'header',
              hfLayoutHeader(hfVariants.headerFirst, hfPhantom),
              contentW,
              doc?.parsed.headerFirst?.images,
              hfHeaderGeom(section),
            ),
            firstFooterPx: hfReservedHeightPx(
              'footer',
              hfFooterLine(hfVariants.footerFirst, hfPhantom),
              contentW,
              doc?.parsed.footerFirst?.images,
            ),
          }
        : {}),
    }
    // hfMeasureEpoch: re-measure once the doc-scoped styles have committed
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [section, header, footer, titlePg, hfVariants, doc, hfMeasureEpoch, hfPhantom])
  const effTopSingle = section ? effectiveTopPx(section, singleHfPx.headerPx) : 0
  const effBottomSingle = section ? effectiveBottomPx(section, singleHfPx.footerPx) : 0
  const canvasSection = sections[0]?.settings ?? section
  const canvasBox = canvasSection ? sectionPageBox(canvasSection) : null
  const canvasTop = section ? canvasContentTopPx(sections, section, singleHfPx.headerPx) : 0
  const canvasBottom = canvasSection ? effectiveBottomPx(canvasSection, singleHfPx.footerPx) : 0

  // titlePg: the document's first page renders the first-page header/footer
  // variant (pageHfOf), so single-section slicing gives it its own capacity
  const singleFirstContentH = useMemo(() => {
    if (!section || singleHfPx.firstHeaderPx === undefined) return undefined
    return (
      twipsToPx(section.pageHeight) -
      effectiveTopPx(section, singleHfPx.firstHeaderPx) -
      effectiveBottomPx(section, singleHfPx.firstFooterPx ?? 0)
    )
  }, [section, singleHfPx])

  // multi-section: estimated heights of each section's default-variant header/footer (capacity per section, variant differences ignored)
  const hfHeightsOf = useCallback(
    (secs: SectionInfo[]): SectionHfHeights[] => {
      const refs = effectiveHfRefs(secs)
      return secs.map((s, i) => {
        const set = s.settings
        const contentW = twipsToPx(set.pageWidth - set.marginLeft - set.marginRight)
        const pick = (kind: 'header' | 'footer'): HeaderFooter | null => {
          if (secs.length === 1) return kind === 'header' ? header : footer
          // Measure the same inherited part or live edit as the page paints.
          const edited = sectionHfOverride(i, kind)
          if (edited) return edited
          const rId = refs[i]?.[kind]?.default
          return rId ? hfFromPart(doc?.parsed.hfParts?.[rId]) : null
        }
        const imagesOf = (kind: 'header' | 'footer') => {
          const rId = refs[i]?.[kind]?.default
          const fromPart = rId ? doc?.parsed.hfParts?.[rId]?.images : undefined
          if (fromPart?.length) return fromPart
          if (secs.length === 1) {
            return (
              (kind === 'header' ? doc?.parsed.headerImages : doc?.parsed.footerImages) ?? undefined
            )
          }
          return undefined
        }
        // titlePg first-page variant: the section's first page renders these
        // strips (pageHfOf/hfFor), so its slice capacity must match. A lone
        // section draws the LIVE first-page state (pageHfOf's secList.length<=1
        // branch), so its capacity tracks the live variant/toggle too.
        const liveFirst = secs.length === 1
        const firstOn = liveFirst ? titlePg : s.titlePg
        const firstPart = (kind: 'header' | 'footer'): HeaderFooter | null => {
          if (liveFirst) return kind === 'header' ? hfVariants.headerFirst : hfVariants.footerFirst
          const edited = sectionHfOverride(i, kind, 'first')
          if (edited) return edited
          const rId = refs[i]?.[kind]?.first
          return rId ? hfFromPart(doc?.parsed.hfParts?.[rId]) : null
        }
        const firstImagesOf = (kind: 'header' | 'footer') => {
          if (liveFirst) {
            return (
              (kind === 'header'
                ? doc?.parsed.headerFirst?.images
                : doc?.parsed.footerFirst?.images) ?? undefined
            )
          }
          const rId = refs[i]?.[kind]?.first
          return rId ? doc?.parsed.hfParts?.[rId]?.images : undefined
        }
        return {
          headerPx: hfReservedHeightPx(
            'header',
            hfLayoutHeader(pick('header'), hfPhantom, secs, i),
            contentW,
            imagesOf('header'),
            hfHeaderGeom(set),
          ),
          footerPx: hfReservedHeightPx('footer', hfFooterLine(pick('footer'), hfPhantom), contentW, imagesOf('footer')),
          ...(firstOn
            ? {
                firstHeaderPx: hfReservedHeightPx(
                  'header',
                  hfLayoutHeader(firstPart('header'), hfPhantom, secs, i, 'first'),
                  contentW,
                  firstImagesOf('header'),
                  hfHeaderGeom(set),
                ),
                firstFooterPx: hfReservedHeightPx(
                  'footer',
                  hfFooterLine(firstPart('footer'), hfPhantom),
                  contentW,
                  firstImagesOf('footer'),
                ),
              }
            : {}),
        }
      })
    },
    // hfMeasureEpoch: re-measure once the doc-scoped styles have committed
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [doc, header, footer, sectionHfOverride, titlePg, hfVariants, hfMeasureEpoch, hfPhantom],
  )

  // paragraphs without w:pStyle take the default paragraph style's constraints (widowControl off in Normal)
  const defaultParaStyle = useMemo(
    () =>
      doc
        ? [...doc.parsed.styles.values()].find((s) => s.type === 'paragraph' && s.isDefault)
        : undefined,
    [doc],
  )
  // pagination-constraint injection: docxIndex → parse-layer semantics (keepNext/keepLines/widow/table-row flags).
  // DOM measurement only has geometry; these constraints decide page cut points (no orphan headings / unbreakable lines / repeated table headers).
  const blockByDocxIndex = useMemo(() => {
    const m = new Map<number, Block>()
    for (const b of doc?.parsed.blocks ?? [])
      if (b.docxIndex !== null && !m.has(b.docxIndex)) m.set(b.docxIndex, b)
    return m
  }, [doc])
  const blockMetaOf = useCallback(
    (docxIndex: number): BlockMeta | undefined => {
      const b = blockByDocxIndex.get(docxIndex)
      if (!b) return undefined
      if (b.type === 'table') {
        // notes referenced inside cells reserve their page-bottom area like a
        // paragraph's: the slicer charges them to the rows holding the marks
        const fnBands = footnoteBandsOf(b)
        const fnExtra = fnBands.reduce((s, band) => s + band.heightPx, 0)
        const styleKeepNext = (id: string) => doc?.parsed.styles.get(id)?.display?.keepNext === true
        const xml = b.originalXml ?? ''
        const flagged =
          /tblHeader|cantSplit|keepNext|<w:trHeight\b/.test(xml) ||
          [...xml.matchAll(/<w:pStyle w:val="([^"]+)"/g)].some((m) => styleKeepNext(m[1]))
        const modern = (doc?.parsed.compatibilityMode ?? 0) >= 15
        if (!flagged && fnExtra === 0 && !modern) return undefined
        return {
          ...(flagged ? { tableRowFlags: tableRowFlags(xml, styleKeepNext) } : {}),
          ...(modern ? { modernTableHeaders: true } : {}),
          ...(fnExtra > 0 ? { footnoteExtraPx: fnExtra, footnoteBands: fnBands } : {}),
        }
      }
      const styleDisplay = (b.styleId ? doc?.parsed.styles.get(b.styleId) : defaultParaStyle)
        ?.display
      const keepNext = b.format?.keepNext ?? styleDisplay?.keepNext
      const keepLines = b.format?.keepLines ?? styleDisplay?.keepLines
      const breakBefore = b.format?.pageBreakBefore ?? styleDisplay?.pageBreakBefore
      const widowOff = (b.format?.widowControl ?? styleDisplay?.widowControl) === false
      const noLineNo = b.format?.suppressLineNumbers ?? styleDisplay?.suppressLineNumbers
      const fnBands = footnoteBandsOf(b)
      const fnExtra = fnBands.reduce((s, band) => s + band.heightPx, 0)
      if (!keepNext && !keepLines && !breakBefore && !widowOff && !noLineNo && fnExtra === 0)
        return undefined
      return {
        ...(keepNext ? { keepNext: true } : {}),
        ...(keepLines ? { keepLines: true } : {}),
        ...(noLineNo ? { suppressLineNumbers: true } : {}),
        ...(breakBefore ? { breakBefore: true } : {}),
        ...(widowOff ? { widowControl: false as const } : {}),
        ...(fnExtra > 0 ? { footnoteExtraPx: fnExtra, footnoteBands: fnBands } : {}),
      }
    },
    [doc, blockByDocxIndex, defaultParaStyle, footnoteBandsOf],
  )

  // per-page footnote collection: the page of the referencing block → that page's footnote entries (number/text/estimated height)
  const pageFootnotesOf = useCallback(
    (blocks: BlockBox[], slices: PageSlice[]): PageNoteItem[][] => {
      if (!doc || footnotes.length === 0 || !section) return slices.map(() => [])
      return resolvePageFootnotes(blocks, slices, footnotes, {
        section,
        sections,
        live: liveNotes,
        docFootnoteProps: doc.parsed.settingsNoteProps?.footnote,
        blockByDocxIndex,
        noteRenderInfoOf,
        fallbackNoteNo: (id, idx) => noteNo('footnote', id, idx),
      })
    },
    [doc, blockByDocxIndex, footnotes, sections, section, noteRenderInfoOf, noteNo, liveNotes],
  )

  const endnoteItemIn = useCallback(
    (n: NoteInfo, i: number, sec: SectionSettings): PageNoteItem => {
      const no = noteNo('endnote', n.id, i)
      const info = noteRenderInfoOf(n, no, sec, 'endnote')
      return {
        no,
        marker: liveNotes.marker('endnote', n.id, no),
        id: n.id,
        text: n.text,
        ...(n.richParas ? { richParas: n.richParas } : {}),
        ...(n.noRefMark ? { noRefMark: true as const } : {}),
        height: info.height,
        lineHeightPx: info.lineHeightPx,
        fontSizePt: info.fontSizePt,
        ...(info.fontFamily ? { fontFamily: info.fontFamily } : {}),
      }
    },
    [noteRenderInfoOf, noteNo, liveNotes],
  )

  const sectionNotesOn = doc?.parsed.endnoteProps?.pos === 'sectEnd' &&
    sections.length > 1 && endnotes.length > 0
  const endnoteDoc = sectionNotesOn ? editor?.state.doc : undefined
  const homesCache = useRef<ReturnType<typeof endnoteHomesOf> | null>(null)
  const homes = useMemo(() => {
    if (!endnoteDoc) return null
    const next = endnoteHomesOf(endnoteDoc, sections)
    if (homesCache.current?.sig !== next.sig) homesCache.current = next
    return homesCache.current
  }, [endnoteDoc, sections])
  const { endnoteItems, tailEndnotes, sectionNoteGroups } = useMemo(() => {
    const sec = sections[sections.length - 1]?.settings ?? section
    const entries = sec ? endnotes.map((n, i) => endnoteItemIn(n, i, sec)) : []
    if (!homes) return { endnoteItems: entries, tailEndnotes: endnotes, sectionNoteGroups: [] }
    const { groups, tail } = groupSectionEndnotes(
      entries,
      homes,
      sections.map((s) => !!s.settings.noEndnote),
    )
    const listed = new Map(endnotes.map((n, i) => [n.id, { n, i }]))
    return {
      endnoteItems: tail,
      tailEndnotes: tail.map(({ id }) => listed.get(id)!.n),
      sectionNoteGroups: groups.map((group) => ({
        section: group.section,
        separator: noteSeparators.end,
        items: group.items.map(({ id }) => {
          const { n, i } = listed.get(id)!
          return endnoteItemIn(n, i, sections[group.section]!.settings)
        }),
      })),
    }
  }, [homes, endnotes, sections, section, endnoteItemIn, noteSeparators.end])
  // Install the in-flow widgets before pagination measures the section breaks.
  useEffect(() => {
    if (!editor || editor.isDestroyed) return
    setSectionEndnotes(editor.view, sectionNoteGroups, sections, (id) => {
      const flags = liveFlags.current
      if (editor.isEditable && !flags.trackChangesForced && !flags.docLoading && !flags.isProtected && !flags.readMode)
        editNote('endnote', id)
    }, appendNoteRuns)
  }, [editor, sectionNoteGroups, sections, editNote])

  // canvas column mode:
  //  - 'uniform': every section shares one equal-width multi-column spec (and is LTR) —
  //    whole-page CSS multicol renders it (browser splits paragraphs across columns natively)
  //  - 'mixed': some multi-column section coexists with other specs (or RTL columns) —
  //    per-block column-layout decorations paint the engine's regions (block granularity)
  //  - 'none': no multi-column sections.
  // equalWidth="0" (unequal local layout columns) is not modeled, matching the engine's scope
  const colMode = useMemo<'none' | 'uniform' | 'mixed'>(() => {
    if (sections.length === 0) return 'none'
    if (!sections.some((s) => sectionColumns(s) > 1)) return 'none'
    const g0 = sectionColGeom(sections[0])
    const uniform =
      !sections.some(sectionBidi) &&
      // a same-count nextColumn boundary advances a column and a continuous one
      // balances the closed columns mid-page — whole-page CSS multicol can't
      // paint either, so such documents go through mixed mode
      !sections.some(
        (s, i) => i > 0 && (s.startType === 'nextColumn' || s.startType === 'continuous'),
      ) &&
      sections.every((s) => {
        const g = sectionColGeom(s)
        return (
          g.cols === g0.cols &&
          g.cols > 1 &&
          g.equalWidth &&
          Math.abs(g.colWidthPx - g0.colWidthPx) < 0.5 &&
          Math.abs(g.gapPx - g0.gapPx) < 0.5
        )
      })
    return uniform ? 'uniform' : 'mixed'
  }, [sections])

  // uniform-mode geometry for the whole-page CSS multicol path / measuring width swap
  const colFlow = useMemo(
    () => (colMode === 'uniform' ? sectionColGeom(sections[0]) : null),
    [colMode, sections],
  )

  // sectPr w:vAlign pages carry visual block translates (vAlignShiftSpecs), so
  // measurement must neutralize them exactly like mixed-column translates
  const hasVAlign = useMemo(
    () => sections.some((s) => s.settings.vAlign === 'center' || s.settings.vAlign === 'bottom'),
    [sections],
  )
  // vertical-text sections (verticalTextSpecs) ride the same translate channel
  const hasVertical = useMemo(() => sections.some((s) => sectionVertical(s.settings)), [sections])

  // single-flow measuring state for the columned canvas: uniform mode temporarily drops
  // the CSS columns and sets the width to the column width; mixed mode neutralizes the
  // per-block translates/gap compression (widths stay — line boxes must reflect column
  // wrapping). Either way DOM measurement yields 1-D coordinates matching the engine's
  // column flow (synchronous layout round-trip, no visible flicker)
  const measureSingleFlow = useCallback(
    function run<T>(pm: HTMLElement, fn: () => T): T {
      if ((colMode === 'none' && !hasVAlign && !hasVertical) || viewMode !== 'print') return fn()
      pm.classList.add('measuring-columns')
      try {
        return fn()
      } finally {
        pm.classList.remove('measuring-columns')
      }
    },
    [colMode, hasVAlign, hasVertical, viewMode],
  )

  // column-flow geometry gate: when the canvas column layout is inactive, measure as full-width single flow; the geometry must drop cols to match
  const colGeomsFor = useCallback(
    (geoms: SectionGeom[]): SectionGeom[] => {
      if (colMode !== 'none' && viewMode === 'print') return geoms
      for (const g of geoms) if (g.cols) g.cols = undefined
      return geoms
    },
    [colMode, viewMode],
  )

  // real TOC page-number backfill: compute each heading's (docHeading) page from the current real page slicing.
  // Returns page numbers matching docHeadings in document order 1:1; returns null when not computable (page numbers left blank).
  const headingPages = useCallback((positions?: number[]): number[] | null => {
    if (!editor || !section) return null
    const pm = document.querySelector('.editor-scroll .ProseMirror') as HTMLElement | null
    if (!pm) return null
    const factor = zoom / 100
    const { mBlocks, slices, secs } = measureSingleFlow(pm, () => {
      const origin = pm.getBoundingClientRect().top + canvasTop * factor
      const { blocks, totalHeight, sectBreaks } = measureBlocks(pm, origin, factor)
      const live = liveSections(sections, blocks, sectBreaks, delSectBreaks)
      let s: PageSlice[]
      // same row-split mode as the canvas pass, or TOC page numbers drift
      const splitOut: SliceOutputs = { rowSplits: [] }
      if (live.length > 0) {
        assignSections(blocks, live)
        s = sliceWithLineSplit(
          blocks,
          colGeomsFor(sectionGeoms(live, hfHeightsOf(live))),
          totalHeight,
          factor,
          blockMetaOf,
          splitOut,
          noteSeparators.foot.height,
        )
      } else {
        const contentH = twipsToPx(section.pageHeight) - effTopSingle - effBottomSingle
        s = sliceWithLineSplit(
          blocks,
          [
            {
              contentHeight: contentH,
              forceBreak: false,
              ...(singleFirstContentH !== undefined
                ? { firstContentHeight: singleFirstContentH }
                : {}),
            },
          ],
          totalHeight,
          factor,
          blockMetaOf,
          splitOut,
          noteSeparators.foot.height,
        )
      }
      return { mBlocks: blocks, slices: s, secs: live }
    })
    // same page-number algorithm as the footer path (w:pgNumType start offsets apply to single-section docs too)
    const nums = secs.length > 0 ? pageNumbers(slices, secs) : slices.map((_, i) => i + 1)
    const byEl = new Map(mBlocks.filter((b) => b.el).map((b) => [b.el as HTMLElement, b.top]))
    const pages: number[] = []
    for (const pos of positions ?? collectHeadings(editor.state.doc).map((h) => h.pos)) {
      const dom = editor.view.nodeDOM(pos) as HTMLElement | null
      const top = dom ? byEl.get(dom) : undefined
      const idx = top === undefined ? 1 : pageAt(slices, top + 1)
      pages.push(nums[Math.min(Math.max(idx, 1), nums.length) - 1] ?? idx)
    }
    return pages
  }, [
    editor,
    section,
    sections,
    delSectBreaks,
    zoom,
    blockMetaOf,
    noteSeparators,
    canvasTop,
    effTopSingle,
    effBottomSingle,
    singleFirstContentH,
    hfHeightsOf,
    measureSingleFlow,
    colGeomsFor,
  ])

  // status-bar page number: real page slicing (same algorithm as the pagination preview). Edits remeasure with debounce; scrolling only relocates
  useEffect(() => {
    if (!doc || !section) {
      setPageInfo({ current: 1, total: 1 })
      setLastPageNo(null)
      return
    }
    const scroller = scrollContainerRef.current
    if (!scroller) return
    const factor = zoom / 100
    const mTopPx = canvasTop
    // shared paper = the widest section's page; narrower pages are centered on it
    const paperWPx = paperWidthPx(sections, sections[0]?.settings ?? section)
    const pageLeftOf = (set: SectionSettings) => pageLeftPx(set, paperWPx)
    const mixedPaper = sections.some((s) => pageLeftOf(s.settings) > 0.5)
    const contentH = twipsToPx(section.pageHeight) - effTopSingle - effBottomSingle
    let slices: PageSlice[] = []
    let timer: number | null = null
    let suppressSig = ''
    // passes a pass schedules for itself (widths / suppression applied late);
    // a document whose column widths never settle must not paginate forever
    let followUps = 0
    let selfScheduled = false
    let retrigger: string[] = []
    // several reasons in one pass debounce into one follow-up: count passes, not reasons
    const followUp = (why: string) => {
      retrigger.push(why)
      if (followUps >= MAX_FOLLOW_UP_PASSES) return
      selfScheduled = true
      onUpdate()
    }
    let secWidthSig = ''
    let charSpaceSig = ''
    const colWidthPass = newWidthPassState()
    const pmEl = () => scroller.querySelector<HTMLElement>('.ProseMirror.doc-page')
    const locate = () => {
      const pm = pmEl()
      if (!pm || slices.length === 0) return
      const pmRect = pm.getBoundingClientRect()
      const scrollRect = scroller.getBoundingClientRect()
      const origin = pmRect.top + mTopPx * factor
      const midScreen = Math.min(scrollRect.top + scrollRect.height / 2, pmRect.bottom)
      // slices use gapless virtual coordinates; subtract the page-gap height above the midpoint
      // (including mid-paragraph inline gaps and repeated-header clone rows, which carry
      // page-repeat-header but not page-gap)
      // page-turn gaps only, like the page frames: a split floating table's
      // in-table gaps count (they are page turns) while its carry spacer does
      // not — the two sums agree past the spacer, and inside the float's pages
      // only the former maps the midpoint onto the page shown there. Its
      // repeated-header clones are float content (the carry covers only the
      // gap bands; the continuation's page starts at the gap's bottom)
      let gapAbove = 0
      let turns = 0
      let paperPage = 1
      for (const gap of pm.querySelectorAll<HTMLElement>(
        '.page-gap:not(.page-gap-carry), .page-gap-cut, .page-repeat-header',
      )) {
        const repeat = gap.classList.contains('page-repeat-header')
        if (repeat && insideFloatTable(gap)) continue
        const cut = gap.classList.contains('page-gap-cut')
        const r = gap.getBoundingClientRect()
        if (!cut && r.top < midScreen) gapAbove += Math.min(r.height, midScreen - r.top)
        if (repeat) continue
        turns++
        if (midScreen < r.top) continue
        // A forced break includes the entire blank tail of one page and the
        // next top margin. Switch at the gray band's center, not the text end.
        if (cut || midScreen >= r.bottom) paperPage++
        else {
          const mb = parseFloat(gap.style.getPropertyValue('--gap-mb')) || 0
          if (midScreen >= r.top + (mb + GAP_BAND / 2) * factor) paperPage++
        }
      }
      const midY = (midScreen - origin - gapAbove) / factor
      // Fall back to the virtual flow when not every page turn has a DOM marker.
      const total = visiblePageCount(slices)
      const current = mpCurrent.current ??
        (turns + 1 === total ? paperPage : visiblePageCount(slices, pageAt(slices, midY)))
      setPageInfo((prev) =>
        prev.current === current && prev.total === total ? prev : { current, total },
      )
    }
    let lastPassAt = 0
    let lastPassMs = 0
    const remeasure = () => {
      timer = null
      lastPassAt = performance.now()
      try {
        remeasurePass()
      } finally {
        lastPassMs = performance.now() - lastPassAt
        // a pass that threw between the add and the pre-setPageGaps remove
        // must not leave the gap widgets hidden
        pmEl()?.classList.remove('measuring-natural')
      }
    }
    const remeasurePass = () => {
      tocLayoutReady.current = false
      const pm = pmEl()
      if (!pm) return
      followUps = selfScheduled ? followUps + 1 : 0
      selfScheduled = false
      retrigger = []
      const tStart = performance.now()
      let tMeasure = 0
      let tSlice = 0
      // consecutive anchor-paragraph runs collapse onto their band union before
      // measurement (layout-affecting, idempotent)
      syncAnchorBands(pm, factor)
      if (editor && !editor.isDestroyed && editor.view.dom === pm) syncVerticalCellBoxes(pm, editor.view)
      // natural-flow measuring state: in-paragraph gap widgets force a line break
      // at the PREVIOUS pass's cut, so measuring with them in layout re-confirms
      // that cut even after decoration-only reflows (justify space-shrink) moved
      // the natural wrap points — a justified page-last line then stayed
      // stretched sparse until an at-boundary edit (r177). Hidden, sampling AND
      // cut-anchor resolution below see the natural wrap; removed before
      // setPageGaps so widget building and later display-state reads (strip
      // alignment, cut overlays, locate) run against the real layout.
      pm.classList.add('measuring-natural')
      // a columned canvas measures + slices in the single-flow measuring state (fillLineBoxes
      // also reads the DOM for line sampling, so it must share the state); display-state DOM
      // reads like gap positioning happen outside the measuring state
      const measured = measureSingleFlow(pm, () => {
        const t0 = performance.now()
        const origin = pm.getBoundingClientRect().top + mTopPx * factor
        const { blocks, totalHeight, floats, sectBreaks } = measureBlocks(pm, origin, factor)
        if (hasVertical)
          for (const b of blocks) if (b.el && !b.floated) b.inlineExtraPx = blockInlineExtraPx(b.el)
        tMeasure = performance.now() - t0
        // multi-section: assign blocks to sections by docxIndex; each section has its own content height / forced breaks.
        // liveSections: when a section-break block is deleted, that section merges into the next in real time (effective before saving)
        const secList =
          sections.length > 0 ? liveSections(sections, blocks, sectBreaks, delSectBreaks) : null
        if (secList) assignSections(blocks, secList)
        // the endnote area takes part in page slicing (placed together at the document end; overflows continue on later pages)
        const withEndnotes = appendEndnotesBlock(
          blocks,
          totalHeight,
          endnoteItems,
          noteSeparators.end.height,
        )
        // floating boxes below the flow end still need pages to land on; boxes
        // reaching only into the last page's bottom margin stay there (Word
        // draws anchored objects over the margin instead of opening a page)
        const lastSec = secList?.[secList.length - 1]?.settings ?? section
        const flowWithFloats = appendFloatSpillBlock(
          blocks,
          withEndnotes?.totalHeight ?? totalHeight,
          floats,
          lastSec ? twipsToPx(lastSec.marginBottom) : 0,
        )
        const flowH = flowWithFloats ?? withEndnotes?.totalHeight ?? totalHeight
        const hfHs = secList ? hfHeightsOf(secList) : null
        const t1 = performance.now()
        // rowSplits enables the per-cell row split; the canvas only needs the
        // matching row heights (the preview applies the cell shifts)
        const sliceOut: SliceOutputs = {
          rowFills: [],
          rowSplits: [],
          floatVShifts: [],
          floatFlows: [],
          floatSplits: [],
          oversizeClips: [],
        }
        const s = secList
          ? sliceWithLineSplit(
              blocks,
              colGeomsFor(sectionGeoms(secList, hfHs!)),
              flowH,
              factor,
              blockMetaOf,
              sliceOut,
              noteSeparators.foot.height,
            )
          : sliceWithLineSplit(
              blocks,
              [
                {
                  contentHeight: contentH,
                  forceBreak: false,
                  ...(singleFirstContentH !== undefined
                    ? { firstContentHeight: singleFirstContentH }
                    : {}),
                },
              ],
              flowH,
              factor,
              blockMetaOf,
              sliceOut,
              noteSeparators.foot.height,
            )
        tSlice = performance.now() - t1
        return {
          blocks,
          secList,
          hfHs,
          s,
          floats,
          rowFills: sliceOut.rowFills ?? [],
          floatVShifts: sliceOut.floatVShifts ?? [],
          floatFlows: sliceOut.floatFlows ?? [],
          floatSplits: sliceOut.floatSplits ?? [],
          oversizeClips: sliceOut.oversizeClips ?? [],
        }
      })
      const {
        blocks,
        secList,
        hfHs,
        floats,
        rowFills,
        floatVShifts,
        floatFlows,
        floatSplits,
        oversizeClips,
      } = measured
      slices = measured.s
      // document-end footer shows the last page's displayed number, not the physical count
      if (slices.length > 0) {
        const lastIdx = slices.length - 1
        const num = secList ? pageNumbers(slices, secList)[lastIdx] : slices.length
        setLastPageNo({
          num,
          text: secList
            ? formatPageNumber(
                num,
                secList[Math.min(slices[lastIdx].section, secList.length - 1)]?.pageNumberFmt,
              )
            : String(num),
        })
      }
      // Auto-refresh TOC page numbers from the fresh slicing, like Word's field
      // update. Gated on dirtyRef — our pagination approximates Word's, so a
      // pristine open keeps the file's numbers. History-exempt: a field result
      // change is not an edit to undo.
      referencePage.current = () => undefined
      if (editor && slices.length > 0) {
        const nums = secList ? pageNumbers(slices, secList) : slices.map((_, n) => n + 1)
        const byEl = new Map(blocks.filter((b) => b.el).map((b) => [b.el as HTMLElement, b.top]))
        const measured = editor.state.doc
        referencePage.current = (pos) => {
          if (measured !== editor.state.doc) return undefined
          const dom = editor.view.nodeDOM(pos) as HTMLElement | null
          const top = dom ? byEl.get(dom) : undefined
          if (top === undefined || !Number.isFinite(top)) return undefined
          const idx = Math.min(Math.max(pageAt(slices, top + 1), 1), nums.length)
          const fmt =
            secList?.[Math.min(slices[idx - 1].section, secList.length - 1)]?.pageNumberFmt
          return formatPageNumber(nums[idx - 1] ?? idx, fmt)
        }
        if (dirtyRef.current) {
          const headings = collectHeadings(measured)
          const displays = headings.map((h) => referencePage.current(h.pos))
          const tr = editor.state.tr
          if (applyTocPageDisplays(measured, tr, headings, displays, doc?.parsed.blocks)) {
            tr.setMeta('addToHistory', false)
            editor.view.dispatch(tr)
          }
        }
      }
      // M4 always-on pagination in the canvas: render page gaps before page-leading blocks
      // (print view only; gaps don't count as content — measureBlocks subtracts them, so
      // slice results are gap-independent and refresh is idempotent)
      let tGapsBuild: number | undefined
      let tSetGaps: number | undefined
      const tGaps0 = performance.now()
      if (editor) {
        const gaps: PageGapSpec[] = []
        const picturePages: { start: number; cut: number; bottom: number }[] = []
        // in-table gap height per split floating table (its anchor paragraph
        // skips the same distance to start beside the last portion)
        const carryGaps = new Map<number, number>()
        const overlayCutAnchors: LineAnchor[] = []
        const lineRectsOf = createLineRectsCache()
        const gapIds = new Set<string>()
        const pageNumbersById = new Map<string, number>()
        let firstPageFloats: { els: HTMLElement[]; key: string } | undefined
        if (viewMode === 'print' && !readMode) {
          const pmRect = pm.getBoundingClientRect()
          const pageNotes = pageFootnotesOf(blocks, slices)
          syncNoteRefSupDisplay(pm, pageNotes)
          for (const entries of pageNotes) {
            for (const entry of entries) pageNumbersById.set(entry.id, entry.no)
          }
          // per-page header/footer for the gaps (previous page's footer + next page's
          // header), variant-selected like the pagination preview (first page / odd-even /
          // per-section references), with real page numbers for the '#' marker
          const nums = secList ? pageNumbers(slices, secList) : slices.map((_, n) => n + 1)
          const firsts = sectionFirstPages(slices)
          const effRefs = secList ? effectiveHfRefs(secList) : null
          const parsed = doc.parsed
          // floating shapes (watermarks) must not stack into the strip (mirrors
          // PaginationPreview); they render separately as per-page behind-text images
          const pageHfOf = (
            pageIdx: number,
            kind: 'header' | 'footer',
          ): { value: HeaderFooter | null; images?: HfImage[]; floats: HfImage[] } => {
            const pageNo = nums[pageIdx]
            const split = (imgs?: HfImage[] | null) => ({
              images: imgs?.filter((img) => !img.floating),
              floats: [
                ...(kind === 'header' && pendingWatermarkImage ? [pendingWatermarkImage] : []),
                ...(imgs?.filter(
                  (img) => img.floating && !(watermarkDirty && (img.wordArt || img.watermark)),
                ) ?? []),
              ],
            })
            if (!secList || secList.length <= 1) {
              if (titlePg && pageIdx === 0) {
                return kind === 'header'
                  ? { value: hfVariants.headerFirst, ...split(parsed.headerFirst?.images) }
                  : { value: hfVariants.footerFirst, ...split(parsed.footerFirst?.images) }
              }
              if (evenOddHf && pageNo % 2 === 0) {
                return kind === 'header'
                  ? { value: hfVariants.headerEven, ...split(parsed.headerEven?.images) }
                  : { value: hfVariants.footerEven, ...split(parsed.footerEven?.images) }
              }
              return kind === 'header'
                ? { value: header, ...split(parsed.headerImages) }
                : { value: footer, ...split(parsed.footerImages) }
            }
            const pageSlice = slices[pageIdx]
            const sec = secList[Math.min(pageSlice.section, secList.length - 1)]
            const refs = effRefs![Math.min(pageSlice.section, effRefs!.length - 1)]
            const variant = hfVariantOf(sec.titlePg, firsts[pageIdx], evenOddHf, pageNo)
            const ov = sectionHfOverride(pageSlice.section, kind, variant)
            const rId = refs[kind][variant]
            return {
              value: ov ?? hfFromPart(rId ? parsed.hfParts?.[rId] : null),
              ...split(rId ? parsed.hfParts?.[rId]?.images : undefined),
            }
          }
          /** page geometry a page's floating header images position against */
          const floatBoxOf = (pageIdx: number): HfFloatBox => {
            const s = secList?.[slices[pageIdx].section]?.settings ?? section
            const hfH = hfHs?.[slices[pageIdx].section] ?? singleHfPx
            return {
              pageW: twipsToPx(s.pageWidth),
              pageH: twipsToPx(s.pageHeight),
              marginLeft: twipsToPx(s.marginLeft),
              marginRight: twipsToPx(s.marginRight),
              marginTop: effectiveTopPx(s, hfH.headerPx),
              marginBottom: effectiveBottomPx(s, hfH.footerPx),
              headerDist: twipsToPx(s.headerDist ?? 720),
              sectMarginTop: twipsToPx(s.marginTop),
              paperX: pageLeftOf(s),
            }
          }
          const pageNoTextOf = (pageIdx: number) =>
            formatPageNumber(
              nums[pageIdx],
              secList?.[Math.min(slices[pageIdx].section, secList.length - 1)]?.pageNumberFmt,
            )
          const hfSig = (v: HeaderFooter | null | undefined) =>
            v ? `${v.text}·${v.pageNumber ? 1 : 0}·${v.paras?.length ?? 0}` : ''
          // identity + placement of floating header images: widget keys must change
          // when the watermark image or its position changes, not just its count
          // (dataUrl hashed over the edges only — enough to tell images apart
          // without walking megabytes of base64 per page per rebuild)
          const floatSig = (imgs: HfImage[]) =>
            imgs
              .map(
                (f) =>
                  `${f.dataUrl.length}:${hashStr(f.dataUrl.slice(0, 1024) + f.dataUrl.slice(-1024))}:${f.posXPx ?? f.posH ?? ''}:${f.posYPx ?? f.posV ?? ''}:${f.posHRel ?? ''}${f.posVRel ?? ''}:${f.widthPx ?? ''}x${f.heightPx ?? ''}${f.washout ? ':w' : ''}${f.rotationDeg ? `:r${f.rotationDeg}` : ''}${f.wordArt ? `:t${f.wordArt.text}` : ''}`,
              )
              .join('|')
          const visiblePages = visiblePageCount(slices)
          const canvasPaperW = pmRect.width / factor
          const canvasSet = secList?.[0]?.settings ?? section
          const canvasContentWPx = canvasSet
            ? twipsToPx(canvasSet.pageWidth - canvasSet.marginLeft - canvasSet.marginRight)
            : 0
          const mixedWidths =
            mixedPaper ||
            (canvasSet != null &&
              (secList ?? []).some(
                (s) =>
                  Math.abs(
                    twipsToPx(
                      s.settings.pageWidth - s.settings.marginLeft - s.settings.marginRight,
                    ) - canvasContentWPx,
                  ) > 0.5,
              ))
          // equal-width docs: strip centered, clamped to the canvas paper. Differing-width
          // docs: strip gets its section's width and is aligned to the body blocks' left
          // edge afterwards by measurement (alignGapHfStrips) — gap-box origins vary per
          // gap kind, so no static left works here
          const sizeGapHf = (el: HTMLElement, box: { contentWidth: number }) => {
            if (mixedWidths) {
              el.style.width = `${box.contentWidth}px`
              el.style.left = '0px'
              el.style.transform = 'none'
            } else {
              el.style.width = `${Math.min(box.contentWidth, canvasPaperW)}px`
            }
          }
          // page x of a gap strip's left edge, mirroring sizeGapHf (centered, or on the body's left margin)
          const gapStripLeft = (set: SectionSettings, box: { contentWidth: number }) =>
            mixedWidths
              ? twipsToPx(set.marginLeft)
              : (canvasPaperW - Math.min(box.contentWidth, canvasPaperW)) / 2
          // strip geometry baked in at creation (sizeGapHf, --hf-ml): the gap key's
          // mKey carries the NEXT section's side margins only, while the footer strip
          // is sized and inset by the PREVIOUS section — a left-margin edit on that
          // section alone must not reuse the old footer widget at its stale inset
          const stripGeomSig = (set: typeof canvasSet) => {
            if (!set) return ''
            const b = sectionPageBox(set)
            return [
              pageLeftOf(set) + twipsToPx(set.marginLeft),
              b.contentWidth,
              b.headerDist,
              b.footerDist,
            ]
              .map((v) => v.toFixed(1))
              .join(',')
          }
          // STYLEREF headers/footers resolve against the same slices the gap
          // strips render into: every styled paragraph -> block top -> 1-based
          // page (the same mapping the TOC page backfill uses further below)
          const stylerefEntries: StylerefEntry[] = []
          {
            const topByIdx = new Map<number, number>()
            for (const b of blocks) if (b.docxIndex != null) topByIdx.set(b.docxIndex, b.top)
            const styleNameOf = (styleId: unknown) => {
              if (typeof styleId !== 'string' || !styleId) return null
              const name = doc?.parsed.styles?.get(styleId)?.name
              return name ?? null
            }
            editor.state.doc.forEach((node) => {
              const name = styleNameOf((node.attrs as Record<string, unknown>)?.styleId)
              if (!name || !node.textContent.trim()) return
              const di = (node.attrs as Record<string, unknown>)?.docxIndex as
                | number
                | null
                | undefined
              const top = di == null ? undefined : topByIdx.get(di)
              stylerefEntries.push({
                styleName: name,
                text: node.textContent,
                page: top != null ? pageAt(slices, top + 1) : undefined,
              })
            })
          }
          const resolveGapStyleRef = (styleName: string, page: number) =>
            stylerefText(stylerefEntries, styleName, page)
          // the resting edge strips read this ref: re-measuring during render
          // would thrash, so they resolve against the last pagination pass
          stylerefHeadingsRef.current = stylerefEntries
          slices.slice(1).forEach((slice, k) => {
            // a same-start predecessor that is zero-height is a deliberate blank page
            // (leading/double w:br, even/odd parity): it needs its own gap band so the
            // blank sheet paints (pad below covers its full paper height); other
            // same-start duplicates draw only one band
            if (slice.start === slices[k].start && slices[k].end > slices[k].start) return
            // gap = previous page's (its section's) bottom margin + inter-page band + this page's (its section's) top margin
            const prevSecInfo = secList?.[slices[k].section]
            const nextSecInfo = secList?.[slice.section]
            const prevSec = prevSecInfo?.settings ?? section
            const nextSec = nextSecInfo?.settings ?? section
            // effective margins after header/footer push-down (an over-tall header pushes
            // the body down); a titlePg section's first page uses the first-page variant's
            // heights so the gap band matches the slice capacity (firstContentHeight)
            const hfOfPage = (idx: number): { headerPx: number; footerPx: number } => {
              const h = hfHs?.[slices[idx].section] ?? singleHfPx
              return firsts[idx]
                ? {
                    headerPx: h.firstHeaderPx ?? h.headerPx,
                    footerPx: h.firstFooterPx ?? h.footerPx,
                  }
                : h
            }
            const nextHf = hfOfPage(k + 1)
            const prevHf = hfOfPage(k)
            const metrics = {
              marginTop: effectiveTopPx(nextSec, nextHf.headerPx),
              marginBottom: effectiveBottomPx(prevSec, prevHf.footerPx),
              bodyMarginBottom: effectiveBottomPx(prevSec, prevHf.footerPx),
              marginLeft: twipsToPx(nextSec.marginLeft),
              marginRight: twipsToPx(nextSec.marginRight),
              // header/footer strip inset on the paper (alignGapHfStrips): survives
              // the inline/in-cell gaps below overriding marginLeft/Right with the host
              // block's paper offset (which folds in paragraph indents and cell positions)
              sectionMarginLeft: pageLeftOf(nextSec) + twipsToPx(nextSec.marginLeft),
              sectionMarginRight: twipsToPx(nextSec.marginRight),
              sectionMarginTop: twipsToPx(nextSec.marginTop),
              ...(mixedPaper
                ? { pageLeft: pageLeftOf(nextSec), pageWidth: twipsToPx(nextSec.pageWidth) }
                : {}),
            }
            // a page ended early (explicit break / section break / keepNext) leaves unused
            // content height; pad the gap so the canvas paints the full paper height and the
            // footer stays at the paper bottom. Uniform multi-column pages span columns ×
            // height with the browser compressing the flow, skip; mixed-column pages use the
            // engine's physical height and pull the gap up over the vacated stacked space.
            const prevContentH =
              twipsToPx(prevSec.pageHeight) -
              effectiveTopPx(prevSec, prevHf.headerPx) -
              metrics.marginBottom
            const used = slices[k].end - slices[k].start + (slices[k].repeatHeader?.height ?? 0)
            const items = pageNotes[k] ?? []
            const fnH =
              items.length > 0 ? items.reduce((s, n) => s + n.height, 0) + noteSeparators.foot.height : 0
            const physUsed = slices[k].regions
              ? colMode === 'mixed'
                ? (slices[k].physHeight ?? used)
                : null
              : used
            const remaining = physUsed === null ? 0 : Math.max(0, prevContentH - physUsed)
            const pullUp = physUsed === null ? 0 : Math.max(0, used - physUsed)
            // used excludes the reserved footnote height (footnoteExtraPx inflates capacity
            // bookkeeping, not DOM coordinates), and the notes area already extends the gap
            // by fnH: pad covers only the rest of the shortfall
            const pad = Math.max(0, Math.round(remaining - fnH))
            if (pad > 0 && !slices[k].regions && floats.length) {
              picturePages.push({ start: slices[k].start, cut: slice.start, bottom: slices[k].end + pad })
            }
            // previous page's footer (bottom-margin band) + next page's header (top-margin
            // band), so the canvas shows headers/footers on every page like Word
            const gapFooter = pageHfOf(k, 'footer')
            const gapHeader = pageHfOf(k + 1, 'header')
            const hfEls: HTMLElement[] = []
            if (hfHasVisibleContent(gapFooter.value, gapFooter.images)) {
              const box = sectionPageBox(prevSec)
              const el = makeGapHfEl({
                kind: 'footer',
                value: gapFooter.value ?? { text: '' },
                images: gapFooter.images,
                pageNo: pageNoTextOf(k),
                // the footer strip belongs to the page above the gap (1-based)
                pageNoNum: k + 1,
                resolveStyleRef: resolveGapStyleRef,
                pageTotal: visiblePages,
                sectionIndex: prevSecInfo ? sections.findIndex((s) => s.lastBlockIndex === prevSecInfo.lastBlockIndex) : 0,
                geom: { ...hfStripGeom(prevSec), stripLeft: gapStripLeft(prevSec, box) },
                readOnly: isProtected || readMode,
                onCommit: (next) =>
                  commitHf(
                    'footer',
                    next,
                    hfVariantOf(prevSecInfo?.titlePg ?? titlePg, firsts[k], evenOddHf, nums[k]),
                    slices[k].section,
                  ),
              })
              el.style.top = 'auto'
              el.style.bottom = `${GAP_BAND + metrics.marginTop + box.footerDist}px`
              sizeGapHf(el, box)
              // the footer belongs to the page ABOVE the gap: its own section's
              // left margin, not the next section's (alignGapHfStrips)
              el.style.setProperty(
                '--hf-ml',
                `${pageLeftOf(prevSec) + twipsToPx(prevSec.marginLeft)}px`,
              )
              hfEls.push(el)
            }
            if (hfHasVisibleContent(gapHeader.value, gapHeader.images)) {
              const box = sectionPageBox(nextSec)
              // the strip cannot start below the body top: a top margin under headerDist pins it higher
              const headerStripTop = Math.min(box.headerDist, metrics.marginTop)
              const el = makeGapHfEl({
                kind: 'header',
                value: gapHeader.value ?? { text: '' },
                images: gapHeader.images,
                pageNo: pageNoTextOf(k + 1),
                pageNoNum: k + 2,
                resolveStyleRef: resolveGapStyleRef,
                pageTotal: visiblePages,
                sectionIndex: nextSecInfo ? sections.findIndex((s) => s.lastBlockIndex === nextSecInfo.lastBlockIndex) : 0,
                geom: {
                  ...hfStripGeom(nextSec),
                  headerStripTop,
                  stripLeft: gapStripLeft(nextSec, box),
                },
                readOnly: isProtected || readMode,
                onCommit: (next) =>
                  commitHf(
                    'header',
                    next,
                    hfVariantOf(nextSecInfo?.titlePg ?? titlePg, firsts[k + 1], evenOddHf, nums[k + 1]),
                    slices[k + 1].section,
                  ),
              })
              el.style.bottom = 'auto'
              el.style.top = `calc(100% - ${metrics.marginTop - headerStripTop}px)`
              sizeGapHf(el, box)
              el.style.setProperty(
                '--hf-ml',
                `${pageLeftOf(nextSec) + twipsToPx(nextSec.marginLeft)}px`,
              )
              hfEls.push(el)
            }
            // next page's floating header images (picture watermarks): behind-text,
            // positioned from that page's origin (the gap's bottom edge is marginTop
            // above it), like PaginationPreview's per-page watermark layer
            for (const img of gapHeader.floats) {
              hfEls.push(makeHfFloatImgEl(img, floatBoxOf(k + 1), 'gap'))
            }
            const hfProps =
              hfEls.length > 0
                ? {
                    hfEls,
                    // key must cover everything baked into the widgets (both pages'
                    // formatted numbers + total count, both sections' strip geometry),
                    // or stale PAGE/NUMPAGES / strip insets survive reuse
                    hfKey: `${pageNoTextOf(k)}·${pageNoTextOf(k + 1)}·${visiblePages}·${hfSig(gapFooter.value)}·${hfSig(gapHeader.value)}·f${floatSig(gapHeader.floats)}·g${mixedWidths ? 1 : 0}:${stripGeomSig(prevSec)}:${stripGeomSig(nextSec)}`,
                  }
                : {}
            // previous page's footnotes: rendered into the top of the gap (page-bottom area), with the gap enlarged by the reserved height.
            // in-table gaps carry no footnote area (absolute positioning inside a table-row is unreliable); footnotes stay in the end-of-document list
            let notes: HTMLElement | undefined
            let notesKey: string | undefined
            let notesMetrics = metrics
            if (items.length > 0) {
              const contentW = twipsToPx(
                prevSec.pageWidth - prevSec.marginLeft - prevSec.marginRight,
              )
              notes = makeGapNotesEl(
                items,
                pageLeftOf(prevSec) + twipsToPx(prevSec.marginLeft),
                contentW,
                fnH,
                footnoteLineHeightPx(prevSec.docGrid),
                noteSeparators.foot,
                (id) => editNote('footnote', id),
              )
              notesKey = `${noteSeparators.foot.rule}:${fnH}:${items.map((n) => `${n.no}${n.text}`).join('|')}`
              notesMetrics = { ...metrics, marginBottom: metrics.marginBottom + fnH }
            }
            const markShown = () => items.forEach((n) => gapIds.add(n.id))
            // split floating table: the boundary is one of its row cuts, so the
            // page turn is an in-table gap of the float; the anchor paragraph
            // below it shares that top and must not take a block gap
            const fsplit = floatSplits.find((f) =>
              f.cutYs.some((y) => Math.abs(y - slice.start) < 0.5),
            )
            const fsBlock = fsplit
              ? blocks.find(
                  (bb) => bb.el && bb.floatTable && Math.abs(bb.top - fsplit.blockTop) < 0.5,
                )
              : undefined
            const i = fsBlock ? -1 : blocks.findIndex((b) => Math.abs(b.top - slice.start) < 0.5)
            if (i >= 0 && blocks[i].el) {
              const prev = blocks[i - 1]
              const forced = blocks[i].breakBefore && !blocks[i].breakBeforeBr
              const legacyBreak =
                prev && forced && !prev.breakAfter && (doc?.parsed.compatibilityMode ?? 0) < 15
              // Legacy pageBreakBefore keeps only the excess over the previous
              // paragraph's space-after. The gap splits those collapsed margins.
              const before = legacyBreak ? parseFloat(getComputedStyle(blocks[i].el!).marginTop) || 0 : 0
              const after = before && prev.el ? parseFloat(getComputedStyle(prev.el).marginBottom) || 0 : 0
              const leadPad = pad + before
              const drop =
                prev &&
                !legacyBreak &&
                (prev.breakAfter || blocks[i].breakBefore || (prev.section ?? 0) === (blocks[i].section ?? 0))
              // footnotes sit at the paper bottom (Word): shift past the padding
              if (notes && leadPad > 0) notes.style.top = `${5 + leadPad}px`
              gaps.push({
                el: blocks[i].el!,
                boundaryY: slice.start,
                metrics:
                  leadPad > 0
                    ? { ...notesMetrics, marginBottom: notesMetrics.marginBottom + leadPad }
                    : notesMetrics,
                ...(pullUp > 0.5 ? { pullUp } : {}),
                // Natural overflow within a section drops paragraph space before.
                // Keep it at a section start or legacy explicit pageBreakBefore.
                ...(drop ? { suppressLeadMt: true } : {}),
                ...(after > 0 ? { leadMtPx: Math.max(0, before - after) } : {}),
                ...(notes ? { notes, notesKey } : {}),
                ...hfProps,
              })
              markShown()
              return
            }
            // mid-paragraph page break (line-level cut point): insert an inline gap at the broken line. In-table cut points are not decorated yet
            const b =
              fsBlock ??
              blocks.find(
                (bb) => bb.el && bb.top < slice.start && slice.start < bb.top + bb.height - 0.5,
              )
            if (!b?.el) {
              // deliberate trailing blank page (document ends with a page break): no
              // anchor block exists — hang the gap at the document end so the blank
              // sheet paints (min-height extension below covers its paper height)
              if (k + 2 === slices.length) {
                gaps.push({
                  pos: editor.state.doc.content.size,
                  kind: 'inline',
                  boundaryY: slice.start,
                  metrics:
                    pad > 0
                      ? { ...notesMetrics, marginBottom: notesMetrics.marginBottom + pad }
                      : notesMetrics,
                  ...(pullUp > 0.5 ? { pullUp } : {}),
                  ...hfProps,
                })
                markShown()
              }
              return
            }
            // block-relative Y of the cut (a shifted float's rows start at its --tblp-dy)
            const cutOff =
              slice.start - b.top - (b.spaceBeforePx ?? 0) - (fsBlock ? fsplit!.dyPx : 0)
            if (b.el.querySelector('tr')) {
              // in-table cut point: insert an in-table gap row (display:table-row widget)
              // before the broken row (next page's first row). Positioning must subtract the
              // gap's own height: a tr's DOM offset includes in-table gaps above it, so
              // subtract them before comparing with the slice's gapless virtual coordinates
              const gapRects = Array.from(b.el.querySelectorAll('.page-gap-inline')).map((g) =>
                g.getBoundingClientRect(),
              )
              const elTop = b.el.getBoundingClientRect().top
              let matched = false
              let cutRow: Element | null = null
              for (const tr of Array.from(b.el.querySelectorAll('tr')).filter(
                (r) =>
                  !r.closest('.doc-nested-table') && !r.classList.contains('page-repeat-header'),
              )) {
                const trTop = tr.getBoundingClientRect().top
                const gapsAbove = gapRects.reduce((s, g) => (g.top <= trTop ? s + g.height : s), 0)
                const off = (trTop - elTop - gapsAbove) / factor
                // last real row starting at/above the cut = the row the cut falls inside
                if (!tr.classList.contains('page-gap') && off <= cutOff + 0.5) cutRow = tr
                if (Math.abs(off - cutOff) < 1.5) {
                  matched = true
                  try {
                    const $pos = editor.view.state.doc.resolve(editor.view.posAtDOM(tr, 0))
                    // w:tblHeader repetition: the engine reserved slice.repeatHeader.height
                    // at the top of this page's column, so cloning the source header rows
                    // below the gap fills exactly that space. Clones are decorations —
                    // page-gap-inline keeps them out of the virtual coordinates.
                    let repeatHeaderEls: HTMLElement[] | undefined
                    if (slice.repeatHeader) {
                      const tableEl = tr.closest('table')
                      const srcRows = tableEl
                        ? (Array.from(tableEl.querySelectorAll(':scope > tbody > tr')).filter(
                            (r) =>
                              !r.classList.contains('page-gap') &&
                              !r.classList.contains('page-repeat-header'),
                          ) as HTMLElement[])
                        : []
                      const els: HTMLElement[] = []
                      let acc = 0
                      for (const row of srcRows) {
                        if (acc >= slice.repeatHeader.height - 1.5) break
                        const clone = row.cloneNode(true) as HTMLElement
                        clone.classList.add('page-gap-inline', 'page-repeat-header')
                        clone.setAttribute('contenteditable', 'false')
                        els.push(clone)
                        acc += row.getBoundingClientRect().height / factor
                      }
                      if (els.length > 0) repeatHeaderEls = els
                    }
                    // the spanning gap cell must cover exactly the table's column
                    // grid: a wider colSpan adds phantom columns, which collapses
                    // colgroup-less fixed-layout tables to ~1px columns (makeGapEl)
                    const gridCols = Math.max(
                      1,
                      ...Array.from(
                        tr
                          .closest('table')
                          ?.querySelectorAll<HTMLTableRowElement>(':scope > tbody > tr') ?? [],
                      )
                        .filter(
                          (r) =>
                            !r.classList.contains('page-gap') &&
                            !r.classList.contains('page-repeat-header'),
                        )
                        .map((r) => Array.from(r.cells).reduce((s, c) => s + c.colSpan, 0)),
                    )
                    for (let d = $pos.depth; d > 0; d--) {
                      if ($pos.node(d).type.name === 'docTableRow') {
                        // no notes area in table gaps: pad the full remainder
                        const tablePad = Math.round(remaining)
                        gaps.push({
                          pos: $pos.before(d),
                          kind: 'table',
                          cols: gridCols,
                          boundaryY: slice.start,
                          metrics:
                            tablePad > 0
                              ? { ...metrics, marginBottom: metrics.marginBottom + tablePad }
                              : metrics,
                          ...hfProps,
                          ...(repeatHeaderEls
                            ? {
                                repeatHeaderEls,
                                // content signature: header edits with unchanged height
                                // must still rebuild the widgets (same rule as hfKey)
                                repeatHeaderKey: `${repeatHeaderEls.length}-${Math.round(slice.repeatHeader!.height)}-${hashStr(repeatHeaderEls.map((e) => e.innerHTML).join('§'))}`,
                              }
                            : {}),
                        })
                        if (fsplit) {
                          const gapH =
                            metrics.marginBottom + tablePad + GAP_BAND + metrics.marginTop
                          carryGaps.set(
                            fsplit.blockTop,
                            (carryGaps.get(fsplit.blockTop) ?? 0) + gapH,
                          )
                        }
                        break
                      }
                    }
                  } catch {
                    /* if posAtDOM fails, skip decorating this round */
                  }
                  break
                }
              }
              if (!matched) {
                // in-row cut point (page break between a cell's lines): anchor at the first line after it
                const anchor = nextLineAnchor(b.el, cutOff, factor, lineRectsOf)
                if (anchor == null) return
                // anchors inside the read-only nested-table NodeView have no distinct PM
                // position (posAtDOM collapses them all to the node start): overlay markers
                if (anchorElement(anchor)?.closest('.doc-nested-table')) {
                  overlayCutAnchors.push(anchor)
                  return
                }
                const pos = posFromAnchor(editor.view, anchor)
                if (pos == null) return
                const cutCell = singleCutCell(cutRow, anchor)
                if (cutCell) {
                  // single-column row: insert a real inline gap band; bleed to the paper
                  // edges from the anchor's block (the widget's containing block)
                  const r = (
                    anchorElement(anchor)?.closest('td > *, th > *') ?? cutCell
                  ).getBoundingClientRect()
                  gaps.push({
                    pos,
                    kind: 'cell',
                    boundaryY: slice.start,
                    metrics: {
                      ...metrics,
                      // rect offsets from the paper edge already include the page margins
                      marginLeft: (r.left - pmRect.left) / factor - pageLeftOf(nextSec),
                      marginRight: (pmRect.right - r.right) / factor - pageLeftOf(nextSec),
                    },
                    ...(pullUp > 0.5 ? { pullUp } : {}),
                    ...hfProps,
                  })
                } else {
                  // multi-cell row: keep the zero-height dashed marker (no hfProps — it can't host header/footer strips)
                  gaps.push({ pos, kind: 'cut', metrics })
                }
              }
              return
            }
            // fallback: font-load reflow can leave lineStartAnchor's exact-offset match
            // just outside tolerance; the first line after the cut still gets the gap
            const anchor =
              lineStartAnchor(b.el, cutOff, factor, lineRectsOf) ??
              nextLineAnchor(b.el, cutOff, factor, lineRectsOf)
            const pos = anchor ? posFromAnchor(editor.view, anchor) : undefined
            if (pos == null) {
              console.warn('[pagination] no line anchor at page boundary', slice.start)
              return
            }
            // fold the block's offset from the paper edge (page margin + indent) into negative margins so the gap spans exactly the paper width
            const elRect = b.el.getBoundingClientRect()
            gaps.push({
              pos,
              boundaryY: slice.start,
              metrics: {
                ...notesMetrics,
                marginLeft: (elRect.left - pmRect.left) / factor - pageLeftOf(nextSec),
                marginRight: (pmRect.right - elRect.right) / factor - pageLeftOf(nextSec),
              },
              ...(pullUp > 0.5 ? { pullUp } : {}),
              ...(notes ? { notes, notesKey } : {}),
              ...hfProps,
            })
            markShown()
          })
          // first page has no gap widget; its floating header images ride a
          // dedicated zero-height widget at the document start
          if (slices.length > 0) {
            const floats = pageHfOf(0, 'header').floats
            if (floats.length > 0) {
              const box = floatBoxOf(0)
              firstPageFloats = {
                els: floats.map((img) => makeHfFloatImgEl(img, box, 'lead')),
                key: `${floatSig(floats)}·${Math.round(box.pageW)}x${Math.round(box.pageH)}·${Math.round(box.marginTop)}·${Math.round(box.sectMarginTop)}·${Math.round(box.paperX ?? 0)}`,
              }
            }
          }
          // silently dropped boundaries merge two pages into one giant page — surface them
          const boundaries = slices.slice(1).filter((s, k) => s.start !== slices[k].start).length
          if (gaps.length + overlayCutAnchors.length !== boundaries)
            console.warn(
              `[pagination] ${gaps.length + overlayCutAnchors.length} page gaps built for ${boundaries} boundaries`,
            )
          // Keep cached page numbers until the document is edited. A missing
          // number follows the layout, while locked fields keep their result.
          const tocLines = pm.querySelectorAll<HTMLElement>('.doc-toc-line[data-toc-anchor]')
          if (tocLines.length > 0) {
            const locked = new Set<Element>()
            for (const range of titleRanges(editor.state.doc, parsed.blocks)) {
              if (!range.locked) continue
              editor.state.doc.nodesBetween(range.from, range.to, (_, pos) => {
                const el = editor.view.nodeDOM(pos)
                if (el instanceof Element) {
                  const line = el.matches('.doc-toc-line') ? el : el.querySelector('.doc-toc-line')
                  if (line) locked.add(line)
                }
                return false
              })
            }
            const anchorIdx = new Map<string, number>()
            for (const b of parsed.blocks) {
              if (b.docxIndex == null) continue
              for (const a of b.hiddenBookmarks ?? []) anchorIdx.set(a, b.docxIndex)
            }
            const topByIdx = new Map<number, number>()
            for (const b of blocks) {
              if (b.docxIndex != null) topByIdx.set(b.docxIndex, b.top)
            }
            for (const el of tocLines) {
              const idx = anchorIdx.get(el.getAttribute('data-toc-anchor') ?? '')
              const top = idx === undefined ? undefined : topByIdx.get(idx)
              if (top === undefined) continue
              const pageEl = el.querySelector('.doc-toc-page')
              if (!pageEl || locked.has(el)) continue
              if (!dirtyRef.current && !el.hasAttribute('data-toc-live')) {
                if (pageEl.textContent?.trim()) continue
                el.setAttribute('data-toc-live', '')
              }
              // pageAt is 1-based; pageNoTextOf indexes nums/slices 0-based
              const pageIdx = Math.max(0, Math.min(pageAt(slices, top + 1) - 1, slices.length - 1))
              if (slices.length > 0) pageEl.textContent = pageNoTextOf(pageIdx)
            }
          }
        }
        tGapsBuild = performance.now() - tGaps0
        const tSet0 = performance.now()
        const layoutBatch = new LayoutBatch(editor.view)
        // split declared-height rows: resolve the engine's target heights to tr elements
        const rowFillEls: Array<{ el: Element; targetPx: number; extraPx?: number }> = []
        for (const f of rowFills) {
          const b = blocks.find((bb) => bb.tableRows && Math.abs(bb.top - f.blockTop) < 0.5)
          if (!b?.el) continue
          const trs = Array.from(b.el.querySelectorAll('tr')).filter(
            (tr) =>
              !tr.closest('.doc-nested-table') &&
              !tr.classList.contains('page-gap') &&
              !tr.classList.contains('page-repeat-header'),
          )
          const tr = trs[f.row]
          if (tr)
            rowFillEls.push({
              el: tr,
              targetPx: f.targetPx,
              ...(f.extraPx ? { extraPx: f.extraPx } : {}),
            })
        }
        setRowFills(editor.view, rowFillEls, layoutBatch)
        // oversized single-line blocks: resolve the engine's page-bottom clips to their elements
        const oversizeEls: Array<{ el: HTMLElement; clipPx: number }> = []
        for (const c of oversizeClips) {
          const b = blocks.find(
            (bb) => bb.oversizeLineH !== undefined && Math.abs(bb.top - c.blockTop) < 0.5,
          )
          if (b?.el) oversizeEls.push({ el: b.el, clipPx: c.clipPx })
        }
        setOversizeClips(editor.view, oversizeEls)
        // page/margin-anchored floated tables: resolve the engine's Y shifts to table elements
        const floatVEls: Array<{
          el: Element
          dyPx: number
          flow?: boolean
          carryPx?: number
        }> = []
        // blocks by rounded top: a scan per shift was floats × blocks on picture-heavy
        // documents; the first match in document order wins, as the scan did
        const blockAtTop = (pred: (b: BlockBox) => boolean) => {
          const byTop = new Map<number, Array<{ i: number; bb: BlockBox }>>()
          blocks.forEach((bb, i) => {
            if (!pred(bb)) return
            const k = Math.round(bb.top)
            const list = byTop.get(k)
            if (list) list.push({ i, bb })
            else byTop.set(k, [{ i, bb }])
          })
          return (top: number): BlockBox | undefined => {
            const k = Math.round(top)
            let hit: { i: number; bb: BlockBox } | undefined
            for (const kk of [k - 1, k, k + 1]) {
              const c = byTop.get(kk)?.find((e) => Math.abs(e.bb.top - top) < 0.5)
              if (c && (!hit || c.i < hit.i)) hit = c
            }
            return hit?.bb
          }
        }
        const pageRelBlockAt = blockAtTop((bb) => bb.pageRelVyPx !== undefined)
        for (const f of floatVShifts) {
          const b = pageRelBlockAt(f.blockTop)
          if (b?.el) floatVEls.push({ el: b.el, dyPx: f.dyPx })
        }
        const floatTableAt = blockAtTop((bb) => Boolean(bb.floatTable))
        for (const f of floatFlows) {
          const b = floatTableAt(f.blockTop)
          if (b?.el) floatVEls.push({ el: b.el, dyPx: 0, flow: true })
        }
        // split floating table: its anchor paragraph (the next block) starts
        // beside the last portion — a flow spacer carries it past the earlier
        // portions, a gap-sized spacer past the table's in-table gaps
        for (const f of floatSplits) {
          const bi = blocks.findIndex(
            (bb) => bb.el && bb.floatTable && Math.abs(bb.top - f.blockTop) < 0.5,
          )
          const anchor = bi >= 0 ? blocks[bi + 1] : undefined
          if (!anchor?.el || anchor.floated) continue
          const carry = f.blockTop + f.carryPx - (anchor.top - (anchor.carryAppliedPx ?? 0))
          if (carry > 0.5) floatVEls.push({ el: anchor.el, dyPx: 0, carryPx: carry })
          const gapPx = carryGaps.get(f.blockTop) ?? 0
          if (gapPx > 0.5)
            gaps.push({
              el: anchor.el,
              carryPx: gapPx,
              metrics: { marginTop: 0, marginBottom: 0, marginLeft: 0, marginRight: 0 },
            })
        }
        setFloatVShifts(editor.view, floatVEls, layoutBatch)
        pm.classList.remove('measuring-natural')
        setPageGaps(editor.view, gaps, firstPageFloats, layoutBatch)
        // mixed-column canvas: paint the engine's regions via per-block width/translate decorations
        const colSpecs =
          viewMode === 'print' && !readMode && colMode === 'mixed' && secList
            ? columnLayoutSpecs(blocks, slices, secList)
            : []
        // unequal columns: a block's width follows the column it lands in,
        // which follows its measured height — one more pass per change, and a
        // block ping-ponging between columns is pinned to its narrower width
        const colGranted = widthPassGate(colWidthPass, colSpecs)
        // sectPr w:vAlign pages ride the same visual-translate channel
        const vaSpecs =
          viewMode === 'print' && !readMode && secList && hfHs
            ? vAlignShiftSpecs(blocks, slices, secList, sectionGeoms(secList, hfHs))
            : []
        // sections whose content width differs from the canvas section: per-block wrap widths
        const wrapsAsPrint = (viewMode === 'print' || viewMode === 'draft') && !readMode
        const secWSpecs =
          wrapsAsPrint && secList && hfHs
            ? sectionWidthSpecs(blocks, secList, sectionGeoms(secList, hfHs), paperWPx)
            : []
        // sections disagreeing on the typed docGrid pitch: per-block pitch vars
        const gridSpecs =
          wrapsAsPrint && secList ? sectionGridPitchSpecs(blocks, secList) : []
        // sections disagreeing on the docGrid charSpace delta: per-block letter-spacing vars
        const charSpecs =
          wrapsAsPrint && secList
            ? [
                ...sectionCharSpaceSpecs(blocks, secList, balancedGrid),
                ...sectionCharCellSpecs(blocks, secList, gridBasePt),
                ...sectionRightIndentSpecs(blocks, secList, gridBasePt, legacyGrid),
              ]
            : []
        // sections disagreeing on the top margin: per-block --doc-margin-top for page-relative anchors
        const topSpecs =
          viewMode === 'print' && !readMode && secList ? sectionTopMarginSpecs(blocks, secList) : []
        // sectPr w:textDirection sections: writing-mode boxes placed sideways (width wins)
        const vertSpecs =
          viewMode === 'print' && !readMode && secList && hfHs
            ? verticalTextSpecs(blocks, slices, secList, sectionGeoms(secList, hfHs))
            : []
        // one spec per block: mixed-column placement wins the width, translates add up
        const specLists = [
          gridSpecs,
          charSpecs,
          topSpecs,
          secWSpecs,
          colSpecs,
          vaSpecs,
          vertSpecs,
        ].filter((l) => l.length > 0)
        let layoutSpecs = specLists.flat()
        if (specLists.length > 1) {
          const mergedSpecs = new Map<HTMLElement, ColumnBlockPlacement>()
          for (const s of layoutSpecs) {
            const prev = mergedSpecs.get(s.el)
            mergedSpecs.set(
              s.el,
              prev ? { ...prev, ...s, dx: prev.dx + s.dx, dy: prev.dy + s.dy } : s,
            )
          }
          layoutSpecs = [...mergedSpecs.values()]
        }
        setColumnLayout(editor.view, layoutSpecs, layoutBatch)
        layoutBatch.commit()
        // in-table gap bands live in the spanning cell's coordinate space:
        // re-anchor them to the paper before the strips are measured/aligned
        alignTableGapFills(pm, factor)
        if (secWSpecs.length > 0 && section) {
          const cSet = secList?.[0]?.settings ?? section
          alignGapHfStrips(pm, pageLeftOf(cSet) + twipsToPx(cSet.marginLeft), factor)
        }
        // after setPageGaps: widget insertion is synchronous, so anchor rects are final
        syncFloatShifts(
          pm,
          floats,
          pm.getBoundingClientRect().top + mTopPx * factor,
          factor,
          mTopPx - twipsToPx((sections[0]?.settings ?? section)?.marginTop ?? 0),
          picturePages,
        )
        // Word keeps anchored objects on the page: cell boxes lifted past the
        // paper top by a negative anchor offset are pushed back down
        clampCellBoxTops(pm, pm.getBoundingClientRect().top, factor)
        clampCellImageTops(pm, factor)
        syncCutOverlays((pm.closest('.page-wrap') as HTMLElement) ?? pm, overlayCutAnchors, factor)
        const draftLayer = draftBreaksRef.current
        if (draftLayer) {
          // Column and vertical sections flow as a single column in Draft.
          const draftSlices = viewMode === 'draft' && colMode === 'none' && !hasVertical ? slices : []
          syncDraftBreaks(draftLayer, pm, blocks, draftSlices, floatSplits, mTopPx, factor)
        }
        {
          // page border (w:pgBorders): per-page overlay boxes (w:display can
          // exclude pages; the border must not run through the page gaps)
          const pbSec = secList?.[0]?.settings ?? section
          const borderStyle = pbSec ? pageBorderStyleOf(pbSec) : null
          const wrapEl = (pm.closest('.page-wrap') as HTMLElement) ?? pm
          const firstFrame = pbSec
            ? { left: pageLeftOf(pbSec), width: twipsToPx(pbSec.pageWidth) }
            : undefined
          syncPageBorders(wrapEl, borderStyle, factor, firstFrame)
          syncColumnRules(
            wrapEl,
            pm,
            blocks,
            viewMode === 'print' && !readMode ? (secList ?? []) : [],
            factor,
            firstFrame,
          )
          syncLineNumbers(wrapEl, pm, blocks, secList ?? [], factor, blockMetaOf, firstFrame)
          // differing-width documents paint one sheet per page (the shared paper is transparent)
          syncPageSheets(
            wrapEl,
            factor,
            mixedPaper && viewMode === 'print' && !readMode ? (firstFrame ?? null) : null,
          )
        }
        marginFactorRef.current = factor
        syncMarginAnnotations(
          (pm.closest('.page-wrap') as HTMLElement) ?? pm,
          pm,
          comments,
          factor,
          doc.parsed.blocks,
          editor.view,
          commentsViewRef.current === 'contextual',
          reviewCtxRef.current.revisionFilter,
          marginThreadRef.current,
        )
        tSetGaps = performance.now() - tSet0
        // suppression collapses the DOM after this pass sliced; one follow-up remeasure re-syncs (sig goes stable, no loop)
        const sig = gaps.reduce((s, g, n) => (g.suppressLeadMt ? `${s},${n}` : s), '')
        if (sig !== suppressSig) {
          suppressSig = sig
          followUp('suppress')
        }
        // freshly applied wrap widths (section widths, unequal column widths,
        // vertical-text line lengths) change line breaks: one follow-up remeasure with them in the DOM
        const wSig = [...secWSpecs, ...colSpecs, ...vertSpecs]
          .map((s) => `${Math.round(s.widthPx ?? -1)}:${Math.round(s.contentWPx ?? -1)}`)
          .join(',')
        if (wSig !== secWidthSig) {
          secWidthSig = wSig
          followUp('width')
        }
        if (colGranted) followUp('columns')
        // freshly applied per-block letter-spacing changes line breaks the same way
        const cSig =
          charSpecs.length === 0
            ? ''
            : `${charSpecs.length}:${[...new Set(charSpecs.map((s) => [s.charSpacePt, s.charSpaceSbPt, s.charCellPt, s.rightIndentPt].join('/')))].join(',')}`
        if (cSig !== charSpaceSig) {
          charSpaceSig = cSig
          followUp('charSpace')
        }
        // the last page paints as a full sheet like the ones above it:
        // extend the canvas to that page's paper bottom, measured from the last gap
        const gapEls = pm.querySelectorAll('.page-gap:not(.page-gap-carry)')
        const lastGapEl = gapEls[gapEls.length - 1]
        if (lastGapEl && slices.length > 1) {
          const last = slices[slices.length - 1]
          const lastSec = secList?.[last.section]?.settings ?? section
          const lastHf = hfHs?.[last.section] ?? singleHfPx
          const paperTop =
            (lastGapEl.getBoundingClientRect().bottom - pm.getBoundingClientRect().top) / factor -
            effectiveTopPx(lastSec, lastHf.headerPx)
          pm.style.minHeight = `${Math.round(paperTop + twipsToPx(lastSec.pageHeight))}px`
        } else {
          pm.style.removeProperty('min-height')
        }
        // endnote area: Word puts it right after the last body line, not at the page
        // bottom — anchor it to the flow end measured in the final display state
        setEndnotesAreaTop(
          endnoteItems.length > 0
            ? endnotesAnchorY(
                pm,
                (pm.closest('.page-wrap') ?? pm).getBoundingClientRect().top,
                factor,
              )
            : null,
        )
        // for real-device verification/troubleshooting: current slices and block geometry (read-only snapshot, no functional dependency)
        ;(window as unknown as Record<string, unknown>).__pageDebug = {
          slices,
          colMode,
          retrigger,
          followUps,
          colSpecs: colSpecs.map((s) => ({
            w: s.widthPx === undefined ? null : Math.round(s.widthPx),
            dx: Math.round(s.dx),
            dy: Math.round(s.dy),
            cls: s.el.className.slice(0, 30),
          })),
          secs: secList?.map((s, i) => ({
            startType: s.startType,
            cols: sectionColumns(s),
            first: s.firstBlockIndex,
            last: s.lastBlockIndex,
            contentH: hfHs
              ? Math.round(sectionGeoms(secList, hfHs)[i]?.contentHeight ?? -1)
              : undefined,
          })),
          blocks: blocks.map((b) => ({
            top: b.top,
            height: b.height,
            docxIndex: b.docxIndex,
            section: b.section,
            empty: b.emptyPara,
            nLines: b.lineBoxes?.length,
            oversize: b.oversizeLineH,
          })),
          tableRows: blocks
            .filter((b) => b.tableRows)
            .map((b) => ({
              top: b.top,
              rows: b.tableRows!.map((r) => ({
                h: Math.round(r.height),
                cb: r.contentBottom === undefined ? null : Math.round(r.contentBottom),
                cuts: r.cutYs?.map((c) => Math.round(c)) ?? null,
              })),
            })),
          remeasureMs: performance.now() - tStart,
          measureMs: tMeasure,
          sliceMs: tSlice,
          gapsBuildMs: tGapsBuild,
          setGapsMs: tSetGaps,
        }
        requestAnimationFrame(() => {
          const tf = performance.now()
          requestAnimationFrame(() => {
            const dbg = (window as unknown as Record<string, Record<string, unknown>>).__pageDebug
            if (dbg) dbg.frameMs = performance.now() - tf
          })
        })
        setPageNoteNumbers((prev) => {
          if (prev.size !== pageNumbersById.size) return pageNumbersById
          for (const [id, no] of pageNumbersById) if (prev.get(id) !== no) return pageNumbersById
          return prev
        })
        setGapNoteIds((prev) => {
          if (prev.size === gapIds.size && [...gapIds].every((id) => prev.has(id))) return prev
          return gapIds
        })
      }
      locate()
      tocLayoutReady.current = timer === null && !isPhasedContentPending() &&
        !!editor && !editor.isDestroyed && editor.view.dom === pm && slices.length > 0
      if (mpCurrent.current != null) setMpRevision((r) => r + 1)
    }
    const onUpdate = () => {
      tocLayoutReady.current = false
      // while the tail streams, chunks land every few frames: a plain debounce
      // would either never fire (dense chunks) or pay a whole-document pass
      // per chunk (sparse ones); keep the pass already due and pace new ones
      if (isPhasedContentPending()) {
        if (timer) return
        // a whole-document pass grows with the streamed content; keep it to a
        // fraction of the streaming time so the tail lands sooner
        const gap = Math.min(
          STREAMING_PASS_GAP_MAX_MS,
          Math.max(STREAMING_PASS_GAP_MS, lastPassMs * STREAMING_PASS_DUTY),
        )
        const delay = Math.max(300, gap - (performance.now() - lastPassAt))
        timer = window.setTimeout(remeasure, delay)
        return
      }
      if (timer) window.clearTimeout(timer)
      // a whole-document pass after every pause blocks typing on long
      // documents: wait longer when the last pass was slow (Word paginates in
      // the background too); short documents keep the 300 ms feel
      timer = window.setTimeout(
        remeasure,
        Math.min(EDIT_PASS_DEBOUNCE_MAX_MS, Math.max(300, lastPassMs * EDIT_PASS_DUTY)),
      )
    }
    remeasure()
    // async @font-face loading triggers a full reflow (line-break points change); pagination
    // must be remeasured, and cached line samples invalidated (block heights may not change)
    // header/footer strips probed under a fallback face re-measure too
    // (debounced: loadingdone fires per face, thousands of times on CJK documents)
    let hfTimer: number | undefined
    const onFontsChanged = (reprobeHf: boolean) => {
      bumpLineSampleFontEpoch()
      if (reprobeHf) {
        bumpHfProbeFontEpoch()
        if (hfTimer) window.clearTimeout(hfTimer)
        hfTimer = window.setTimeout(() => setHfMeasureEpoch((e) => e + 1), 300)
      }
      onUpdate()
    }
    // the epoch bump re-runs this effect; an already-settled ready promise must not re-probe
    const fontsLoading = document.fonts.status === 'loading'
    document.fonts.ready.then(() => onFontsChanged(fontsLoading)).catch(() => {})
    const onLoadingDone = () => onFontsChanged(true)
    document.fonts.addEventListener('loadingdone', onLoadingDone)
    document.addEventListener(MATH_WRAP_CHANGED_EVENT, onUpdate)
    scroller.addEventListener('scroll', locate, { passive: true })
    const onDocUpdate = () => {
      resetWidthPassHistory(colWidthPass)
      onUpdate()
    }
    editor?.on('update', onDocUpdate)
    // justify-shrink re-decides via decoration-only transactions that move the
    // wrap points of justified paragraphs; tiptap 'update' fires only on doc
    // changes, so without this the inline gap widgets keep their pre-shrink cut
    // positions and force a stretched-sparse page-last line (r177). The stale
    // block re-samples via the shrink fingerprint in lineSampleSig.
    const onShrinkTr = (props: { transaction: Transaction }) => {
      if (
        props.transaction.getMeta(justifyShrinkPluginKey) ||
        props.transaction.getMeta(floatFlowChangedMeta)
      )
        onUpdate()
    }
    editor?.on('transaction', onShrinkTr)
    return () => {
      tocLayoutReady.current = false
      if (timer) window.clearTimeout(timer)
      if (hfTimer) window.clearTimeout(hfTimer)
      document.fonts.removeEventListener('loadingdone', onLoadingDone)
      document.removeEventListener(MATH_WRAP_CHANGED_EVENT, onUpdate)
      scroller.removeEventListener('scroll', locate)
      editor?.off('update', onDocUpdate)
      editor?.off('transaction', onShrinkTr)
    }
  }, [
    doc,
    section,
    sections,
    gridBasePt,
    legacyGrid,
    balancedGrid,
    zoom,
    editor,
    viewMode,
    readMode,
    blockMetaOf,
    pageFootnotesOf,
    noteSeparators,
    endnoteItems,
    editNote,
    canvasTop,
    effTopSingle,
    effBottomSingle,
    singleFirstContentH,
    singleHfPx,
    hfHeightsOf,
    measureSingleFlow,
    colGeomsFor,
    header,
    footer,
    hfVariants,
    titlePg,
    evenOddHf,
    sectionHfOverride,
    comments,
    // display-mode toggles reflow the text (No Markup hides deletions) and gate
    // the change bars, but dispatch no doc change: remeasure must follow them
    revisionDisplay,
    balloons,
    delSectBreaks,
    pendingWatermarkImage,
  ])

  // Shapes sized as a share of the page follow a page setup the user changed.
  // A file's own cached sizes stay as they are until then: a section counts
  // once it is dirty, and from then on (an undo takes the dirt away again).
  const relGeometryRef = useRef<{ doc: unknown; keys: string[]; edited: Set<number> } | null>(null)
  const openedParsed = doc?.parsed
  useEffect(() => {
    if (!editor) return
    const last = Math.max(sections.length - 1, 0)
    const settingsAt = (i: number) => (i === last && section) || sections[i]?.settings || section
    const keys = Array.from({ length: last + 1 }, (_, i) => pageGeometryKey(settingsAt(i)))
    const was = relGeometryRef.current
    const same = !!was && was.doc === openedParsed && was.keys.length === keys.length
    const edited = same ? was.edited : new Set<number>()
    relGeometryRef.current = { doc: openedParsed, keys, edited }
    if (!same) return
    const moved = keys.map(
      (key, i) =>
        key !== was.keys[i] &&
        (edited.has(i) || (i === last ? sectionDirty : sectionsDirty.includes(i))),
    )
    if (!moved.some(Boolean)) return
    moved.forEach((yes, i) => yes && edited.add(i))
    // an undo replays the page setup from inside its own transaction: fit once that has landed
    window.setTimeout(() => {
      if (editor.isDestroyed || relGeometryRef.current?.doc !== openedParsed) return
      fitRelativeShapes(editor, (topIndex) => {
        const i = Math.min(sectionIndexAtBlock(editor.state.doc, sections, topIndex), last)
        return moved[i] ? (settingsAt(i) ?? null) : null
      })
    }, 0)
  }, [editor, sections, section, sectionDirty, sectionsDirty, openedParsed])

  // section at the cursor: the target the Layout tab acts on
  useEffect(() => {
    if (!editor || sections.length === 0) {
      setActiveSection(0)
      return
    }
    const locateSection = () => {
      const { $head } = editor.state.selection
      const topIndex = $head.depth > 0 ? $head.index(0) : 0
      setActiveSection(sectionIndexAtBlock(editor.state.doc, sections, topIndex))
    }
    locateSection()
    editor.on('selectionUpdate', locateSection)
    return () => {
      editor.off('selectionUpdate', locateSection)
    }
  }, [editor, sections])

  // status-bar word count: the whole text is re-walked per doc, so pace it
  // (Word refreshes its count on idle too). A trailing throttle, not a
  // debounce: the streamed tail of a phased open would keep resetting one
  const [wordCount, setWordCount] = useState(0)
  const [selectionWordCount, setSelectionWordCount] = useState(0)
  useEffect(() => {
    if (!editor) return
    // Range changes do not necessarily edit the document (e.g. a navigation hit).
    const refreshSelection = () => {
      setSelectionWordCount(
        selectedWordCount(editor.state.doc, editor.state.selection, editor.storage.listNumbering?.defs),
      )
    }
    let timer = 0
    const refresh = () => {
      timer = 0
      setWordCount(wordCountOfDoc(editor.state.doc, editor.storage.listNumbering?.defs))
      refreshSelection()
    }
    const onUpdate = () => {
      if (!timer) timer = window.setTimeout(refresh, WORD_COUNT_THROTTLE_MS)
    }
    refresh()
    editor.on('selectionUpdate', refreshSelection)
    editor.on('update', onUpdate)
    return () => {
      window.clearTimeout(timer)
      editor.off('selectionUpdate', refreshSelection)
      editor.off('update', onUpdate)
    }
  }, [editor, docLoading])

  /** Word word-count dialog: pages/lines estimated from the current layout */
  const openStats = useCallback(() => {
    if (!editor) return
    const { doc } = editor.state
    // Newlines delimit words without being counted as extra document characters.
    const text = doc.textBetween(0, doc.content.size, '\n', leafTextForWordCount)
    const labels = listLabelText(doc, editor.storage.listNumbering?.defs)
    const pm = editor.view.dom
    const zoomFactor = zoom / 100
    let lines = 0
    if (pm) {
      for (const el of Array.from(pm.children) as HTMLElement[]) {
        const cs = getComputedStyle(el)
        let lh = parseFloat(cs.lineHeight)
        if (!Number.isFinite(lh) || lh <= 0) lh = (parseFloat(cs.fontSize) || 15) * 1.2
        lines += Math.max(1, Math.round(el.getBoundingClientRect().height / zoomFactor / lh))
      }
    }
    // Word's paragraph figure counts non-empty paragraphs, including those
    // inside table cells (descendants, not just top-level children)
    let paragraphs = 0
    editor.state.doc.descendants((node) => {
      if (node.isTextblock && node.textContent.trim() !== '') paragraphs++
      return true
    })
    setStats({
      pages: pageInfo.total,
      words: countWords(text) + countWords(labels),
      asianChars: asianCharCount(text) + asianCharCount(labels),
      nonAsianWords: nonAsianWordCount(text) + nonAsianWordCount(labels),
      charsNoSpace: text.replace(/\s/g, '').length,
      charsWithSpace: text.replace(/\n/g, '').length,
      paragraphs,
      lines,
    })
  }, [editor, zoom, pageInfo.total])

  // F7 prepares a local instruction. It never authorizes a document rewrite.
  const runAiProofread = useCallback(() => {
    if (fileCtxRef.current.editor?.view.composing) return
    setShowAi(true)
    setAiPreset({ text: t('ribbonEditorPrompt'), nonce: Date.now(), autoRun: false })
  }, [t])

  // "has unsaved changes" check shared by the close guard and autosave; refreshed on every
  // render (all edit paths forceRender), so the guard's query reads the latest value
  const anyDirtyRef = useRef(false)
  const hasUnsavedChanges = !!doc && !tornDown && (isDocDirty(fileCtxRef.current) || saveIncompleteRef.current)
  anyDirtyRef.current = hasUnsavedChanges
  // Electron may bypass beforeunload on forced destruction. Main must also await close IPC.
  useEffect(() => {
    const guard = (event: BeforeUnloadEvent) => {
      if (terminal.current || allowReplacement()) return
      event.preventDefault()
      event.returnValue = false
    }
    window.addEventListener('beforeunload', guard)
    return () => window.removeEventListener('beforeunload', guard)
  }, [allowReplacement])

  // close guard: the main process queries dirty state before closing a tab/window; choosing "Save" runs a full save and reports back
  useEffect(() => {
    if (tornDown) return
    const offCheck = window.desktop?.onCloseCheck?.(() => {
      window.desktop?.reportCloseCheck({
        dirty: reportsUnsaved(),
        autoSave: autoSave && !!doc?.filePath,
        filePath: doc?.filePath ?? null,
      })
    })
    const offSave = window.desktop?.onCloseSaveRequest?.(() => {
      // Cancel the close on cancellation, a raced save, or a newer dirty state.
      void saveUntilPersisted({
        save: () => save(false),
        wasIncomplete: blocked,
        hasPath: () => !!fileCtxRef.current.doc?.filePath,
        maxPasses: 1,
      }).then(
        (ok) => window.desktop?.reportCloseSaveResult(ok === true && !blocked()),
        () => window.desktop?.reportCloseSaveResult(false),
      )
    })
    return () => {
      offCheck?.()
      offSave?.()
    }
  }, [doc, save, autoSave, blocked, reportsUnsaved, tornDown])

  // autosave: every 30s and on window blur, silently persist pending changes
  useEffect(() => {
    if (tornDown || !autoSave || !doc || !doc.filePath) return
    const tick = () => {
      if (tabClosing.current) return // opening the native close prompt blurs the window
      if (!saveIncompleteRef.current && !isDocDirty(fileCtxRef.current)) return
      if (editor?.view.composing) return // don't interrupt IME input
      const active = document.activeElement as HTMLElement | null
      if (active?.closest('td[contenteditable], .doc-textbox')) return // mid in-place edit
      void save(false, true)
    }
    const id = window.setInterval(tick, 30_000)
    window.addEventListener('blur', tick)
    return () => {
      window.clearInterval(id)
      window.removeEventListener('blur', tick)
    }
  }, [tornDown, autoSave, doc, editor, save])

  // After an AI run finishes on a never-saved document, silently save it once: the
  // first save derives the file name from the first heading (see deriveAutoFileName
  // in file-actions), which also renames the shell tab — mirrors slides, where AI
  // generation names and persists the draft deck.
  useEffect(() => {
    const handler = () => {
      const cur = fileCtxRef.current
      if (!cur.doc || cur.doc.filePath || !anyDirtyRef.current) return
      if (editor?.view.composing) return
      void save(false, true)
    }
    window.addEventListener('ai-docs-run-done', handler)
    return () => window.removeEventListener('ai-docs-run-done', handler)
  }, [editor, save])

  /** Alt+R keytip arm timestamp (Word CMT-09:Alt+R then N/V navigates comments) */
  const altRArmRef = useRef(0)

  useEffect(() => {
    if (!focusMode) return
    // Some editor keymaps consume Escape. Let dialogs handle it first, and
    // never dismiss a different document in the multi-pane host.
    const exit = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || document.querySelector('.modal-backdrop, dialog[open]')) return
      if (embedded && (!(e.target instanceof Element) || !editor || editor.isDestroyed ||
          !editor.view.dom.closest('[data-word-host]')?.contains(e.target))) return
      setFocusMode(false)
    }
    window.addEventListener('keydown', exit, true)
    return () => window.removeEventListener('keydown', exit, true)
  }, [focusMode, embedded, editor])

  useEffect(() => {
    // editing shortcuts only fire when focus is in an editor surface (main
    // ProseMirror, textbox sub-editor, in-place table cell) or nowhere at all —
    // never while typing in the find box, AI input or other form fields
    const focusInEditor = () => {
      const el = document.activeElement
      if (!el || el === document.body) return true
      return !!(el as HTMLElement).closest('.ProseMirror, td[contenteditable]')
    }
    const handler = (e: KeyboardEvent) => {
      if (embedded && (!editor || editor.isDestroyed || !editor.view.dom.isConnected)) return
      if (e.defaultPrevented || e.isComposing) return
      if (embedded && (!(e.target instanceof Element) ||
          !editor?.view.dom.closest('[data-word-host]')?.contains(e.target))) return
      if (
        doc && navigator.platform.toLowerCase().includes('mac') &&
        e.metaKey && e.ctrlKey && e.shiftKey && !e.altKey && e.code === 'KeyF' && !e.repeat &&
        !document.querySelector('.modal-backdrop, dialog[open]')
      ) {
        e.preventDefault()
        toggleFocusView()
        return
      }
      const canEdit = !!editor?.isEditable && focusInEditor()
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.code === 'KeyS') {
        e.preventDefault()
        void save(e.shiftKey)
      }
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.code === 'KeyP') {
        e.preventDefault()
        if (doc) printDoc()
        return
      }
      if ((e.metaKey || e.ctrlKey) && !e.altKey && focusInEditor() && !e.repeat &&
          (e.code === 'KeyO' || (e.code === 'KeyN' && !e.shiftKey))) {
        e.preventDefault()
        const owner = captureOwner?.()
        if (!embedded || owner?.current()) void openOwned(e.code === 'KeyO' ? 'pick' : 'new', undefined, owner?.current)
        return
      }
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key === 'f') {
        e.preventDefault()
        if (doc) {
          // bump even when the panel is already open: focus returns to the find box
          setShowFind(true)
          setFindFocusInput((n) => n + 1)
        }
      }
      // Word's replace: Ctrl+H everywhere (macOS Cmd+H is the system hide role,
      // which never reaches the renderer, so this branch is Ctrl+H there too)
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key === 'h') {
        e.preventDefault()
        if (doc) {
          setShowFind(true)
          setFindFocusReplace((n) => n + 1)
        }
      }
      // Word dialog shortcuts: Font ⌘D / Paragraph ⌥⌘M (Mac only — Windows Word has
      // no direct paragraph shortcut; Ctrl+Alt+M is New Comment there) / Hyperlink ⌘K
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key === 'd' && doc && canEdit) {
        e.preventDefault()
        setShowFontDialog(true)
      }
      if ((IS_MAC ? e.metaKey : e.ctrlKey) && e.altKey && !e.shiftKey && e.code === 'KeyM' && doc && canEdit) {
        e.preventDefault()
        setShowParaDialog(true)
      }
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key === 'k' && doc && canEdit) {
        e.preventDefault()
        setShowLinkModal(true)
      }
      // Code view only changes decorations. Never steal shortcuts from a form
      // or another editor, or alter read-only document content.
      if (e.key === 'F9' && doc && editor && !editor.isDestroyed && focusInEditor()) {
        if (e.altKey && !e.metaKey && !e.ctrlKey) {
          e.preventDefault()
          toggleAllFieldCodes(editor.view)
          return
        }
        if (IS_MAC && e.shiftKey && !e.metaKey && !e.ctrlKey && editor.view.hasFocus()) {
          const field = fieldRangeAt(editor.state, editor.state.selection.from)
          if (field) {
            e.preventDefault()
            toggleFieldCodes(editor.view, field)
          }
          return
        }
      }
      if (e.key === 'F9' && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && doc && canEdit) {
        e.preventDefault()
        updateFields()
      }
      // Word alignment shortcuts
      const ALIGN_KEYS: Record<string, 'left' | 'center' | 'right' | 'justify'> = {
        l: 'left',
        e: 'center',
        r: 'right',
        j: 'justify',
      }
      if (
        (e.metaKey || e.ctrlKey) &&
        !e.shiftKey &&
        !e.altKey &&
        e.key in ALIGN_KEYS &&
        editor &&
        canEdit
      ) {
        e.preventDefault()
        // route into a focused textbox sub-editor, like the ribbon does
        const target = getActiveSubEditor() ?? editor
        setSelectionAlign(target, ALIGN_KEYS[e.key])
      }
      // Word line-spacing shortcuts ⌘1 / ⌘2 / ⌘5; e.code because shifted-digit
      // layouts (AZERTY) make e.key unreliable
      const SPACING_KEYS: Record<string, number> = { Digit1: 1, Digit2: 2, Digit5: 1.5 }
      if (
        (e.metaKey || e.ctrlKey) &&
        !e.shiftKey &&
        !e.altKey &&
        e.code in SPACING_KEYS &&
        editor &&
        canEdit
      ) {
        e.preventDefault()
        const attrs = { lineSpacing: SPACING_KEYS[e.code], lineRule: null, lineRawTwips: null }
        setParaAttrs(getActiveSubEditor() ?? editor, attrs)
      }
      // Paragraph styles ⌥⌘0 Normal / ⌥⌘1..3 headings (Ctrl+Shift+N is taken by New Window)
      const STYLE_KEYS: Record<string, 'p' | 'h1' | 'h2' | 'h3'> = {
        Digit0: 'p',
        Digit1: 'h1',
        Digit2: 'h2',
        Digit3: 'h3',
      }
      if (
        (e.metaKey || e.ctrlKey) &&
        e.altKey &&
        !e.shiftKey &&
        e.code in STYLE_KEYS &&
        editor &&
        canEdit
      ) {
        e.preventDefault()
        // textboxes have no heading nodes — same gate as the ribbon style gallery
        if (!getActiveSubEditor()) applyParagraphStyle(editor, STYLE_KEYS[e.code])
      }
      // Word grow/shrink font ⇧⌘. / ⇧⌘, — via the ribbon closure so bursts stay coalesced
      if (
        (e.metaKey || e.ctrlKey) &&
        e.shiftKey &&
        !e.altKey &&
        (e.code === 'Period' || e.code === 'Comma') &&
        editor &&
        canEdit
      ) {
        e.preventDefault()
        ribbonActionsRef.current.stepFontSize?.(e.code === 'Period' ? 1 : -1)
      }
      // Word's one-point nudge ⌘] / ⌘[
      if (
        (e.metaKey || e.ctrlKey) &&
        !e.shiftKey &&
        !e.altKey &&
        (e.code === 'BracketRight' || e.code === 'BracketLeft') &&
        editor &&
        canEdit
      ) {
        e.preventDefault()
        ribbonActionsRef.current.nudgeFontSize?.(e.code === 'BracketRight' ? 1 : -1)
      }
      // Superscript / subscript. Word's own ⌘= / ⇧⌘= collide with the zoom
      // accelerators for the "=" half only, so the unshifted pair is on ⌘. / ⌘,
      // (the same keys the shifted grow/shrink pair uses).
      const vertAlign = e.shiftKey
        ? e.code === 'Equal'
          ? 'superscript'
          : null
        : e.code === 'Period'
          ? 'superscript'
          : e.code === 'Comma'
            ? 'subscript'
            : null
      if ((e.metaKey || e.ctrlKey) && !e.altKey && vertAlign && editor && canEdit) {
        e.preventDefault()
        const target = getActiveSubEditor() ?? editor
        const current = target.getAttributes('docTextStyle').vertAlign
        target
          .chain()
          .focus()
          .setMark('docTextStyle', { vertAlign: current === vertAlign ? null : vertAlign })
          .run()
      }
      // Word's Shift+F3 case ring
      if (e.shiftKey && e.key === 'F3' && editor && canEdit) {
        e.preventDefault()
        const target = getActiveSubEditor() ?? editor
        applyCase(target, nextCaseMode(selectionText(target)))
      }
      // Clear character formatting ⌃␣ (Word uses Ctrl+Space on both platforms)
      if (e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && e.code === 'Space' && canEdit) {
        e.preventDefault()
        ;(getActiveSubEditor() ?? editor)?.chain().focus().unsetAllMarks().run()
      }
      // Indent ⌃M / outdent ⌃⇧M and hanging indent ⌘T / ⇧⌘T. Ctrl-only on both
      // platforms: ⌘M minimizes the window, and indenting a paragraph on the way
      // out would be a silent edit.
      if (e.ctrlKey && !e.metaKey && !e.altKey && e.code === 'KeyM' && editor && canEdit) {
        e.preventDefault()
        if (!getActiveSubEditor()) stepParagraphIndent(editor, e.shiftKey ? -1 : 1)
      }
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.code === 'KeyT' && editor && canEdit) {
        e.preventDefault()
        if (!getActiveSubEditor()) stepHangingIndent(editor, e.shiftKey ? -1 : 1)
      }
      // Clear paragraph formatting — Word's Ctrl+Q (⌘Q quits on macOS)
      if (e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && e.code === 'KeyQ' && canEdit) {
        e.preventDefault()
        if (editor && !getActiveSubEditor()) clearParagraphFormatting(editor)
      }
      // Formatting marks: ⌘8 in Word for Mac, Ctrl+Shift+8 on Windows
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.code === 'Digit8' && doc) {
        e.preventDefault()
        setShowMarks((v) => !v)
      }
      // Track changes ⇧⌘E; forced by an editing restriction it cannot be turned off
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.code === 'KeyE' && doc) {
        e.preventDefault()
        if (!trackChangesForced && canEdit) setTrackChanges((v) => !v)
      }
      // Word count ⇧⌘G
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.code === 'KeyG' && doc) {
        e.preventDefault()
        openStats()
      }
      // DW-001 KEY-106 and KEY-130 have distinct chords.
      if ((IS_MAC ? e.metaKey : e.ctrlKey) && !e.shiftKey && e.altKey && e.code === 'KeyA' && doc && canEdit) {
        e.preventDefault()
        setShowComments(true)
        startNewComment()
      }
      // Footnote ⌥⌘F, endnote ⌥⌘E on the Mac / Ctrl+Alt+D on Windows. The
      // endnote key is platform-exclusive: ⌥⌘D belongs to the macOS Dock.
      if ((e.metaKey || e.ctrlKey) && e.altKey && doc && canEdit) {
        const endnoteCode = IS_MAC ? 'KeyE' : 'KeyD'
        const note = e.code === 'KeyF' ? 'footnote' : e.code === endnoteCode ? 'endnote' : null
        if (note) {
          e.preventDefault()
          insertNote(note)
        }
      }
      // Date / time fields ⌥⇧D / ⌥⇧T
      if (e.altKey && e.shiftKey && !e.metaKey && !e.ctrlKey && doc && canEdit) {
        const instr = e.code === 'KeyD' ? 'DATE' : e.code === 'KeyT' ? 'TIME' : null
        if (instr) {
          e.preventDefault()
          insertField(instr)
        }
      }
      // Proofread F7 (Word's spelling & grammar check)
      if (e.key === 'F7' && !e.shiftKey && doc) {
        e.preventDefault()
        runAiProofread()
      }
      // Word view shortcuts (VIEW-01/04): Print Layout Ctrl+Alt+P / Outline
      // Ctrl+Alt+O / Draft Ctrl+Alt+N(草稿 = 无页面装饰的连续文本模式)
      if ((e.ctrlKey || e.metaKey) && e.altKey && !e.shiftKey && doc) {
        const mode =
          e.code === 'KeyP'
            ? 'print'
            : e.code === 'KeyO'
              ? 'outline'
              : e.code === 'KeyN'
                ? 'draft'
                : null
        if (mode) {
          e.preventDefault()
          setViewMode(mode)
          void changeReadMode(false)
        }
      }
      // Word CMT-09 keytip sequence: Alt+R arms the Review context, then N/V
      // navigates to the next / previous comment thread (last wraps to first)
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === 'KeyR' && doc) {
        altRArmRef.current = Date.now()
        e.preventDefault()
        return
      }
      if (
        altRArmRef.current > 0 &&
        Date.now() - altRArmRef.current < 2000 &&
        (e.code === 'KeyN' || e.code === 'KeyV') &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.shiftKey
      ) {
        altRArmRef.current = 0
        if (editor) {
          e.preventDefault()
          gotoComment(editor, e.code === 'KeyN' ? 1 : -1, commentsLiveRef.current)
        }
        return
      }
      // any other key disarms the Alt+R keytip arm (pure modifiers keep it)
      if (e.key !== 'Alt' && e.key !== 'Control' && e.key !== 'Shift' && e.key !== 'Meta') {
        altRArmRef.current = 0
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [
    save,
    printDoc,
    openFile,
    editor,
    doc,
    toggleFocusView,
    updateFields,
    openStats,
    startNewComment,
    insertNote,
    insertField,
    runAiProofread,
    trackChangesForced,
  ])

  // double-click an inline equation / click an equation block's edit button (ones with LaTeX source) → reopen the equation dialog for editing
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<{ pos: number; latex: string; kind?: 'inline' | 'block' }>)
        .detail
      if (editor && doc && detail) setEqEditTarget({ kind: 'inline', ...detail })
    }
    window.addEventListener('ai-docs-edit-inline-math', handler)
    return () => window.removeEventListener('ai-docs-edit-inline-math', handler)
  }, [editor, doc])

  // Each native popup is scoped to the captured pane, document version and
  // selection. Never reuse a callback after a move or a later menu opening.
  type MenuLease = {
    owner: HostOwner
    ref: DocRef | null
    section: 'file' | 'edit'
    current: () => boolean
  }
  type FilePrompt = {
    lease: MenuLease
    kind: 'rename' | 'properties' | 'reduce'
    value: string
    ppi: ReducePpi | null
    crop: boolean
    plan?: MediaReductionPlan
    parts: string[]
  }
  const menuLease = useRef<MenuLease | null>(null)
  const [filePrompt, setFilePrompt] = useState<FilePrompt | null>(null)
  const fileBusy = useRef(false)
  // Both the tab and File > Close use the same live owner and grant. A save
  // rotates the grant, so recheck the committed document after it succeeds.
  const requestTabClose = useCallback(async () => {
    const owner = captureOwner?.()
    const ctx = fileCtxRef.current
    const ref = getWritingRef(ctx), grantId = getWritingGrant(ctx)
    if (!owner?.current() || !ctx.doc || !ref || !grantId || fileBusy.current || filePrompt) return
    const token = openToken.current
    const current = () => {
      const live = fileCtxRef.current
      return owner.current() && token === openToken.current && !terminal.current &&
        !restoring.current && !unknownSave.current && !modeBusy.current && !releasing.current &&
        !liveFlags.current.docLoading && !live.saveInFlightRef.current && !live.saveIncompleteRef.current &&
        !live.pendingInput?.() && live.editor === ctx.editor && !live.editor?.isDestroyed &&
        getWritingGrant(live) === grantId && sameVersion(getWritingRef(live), ref)
    }
    if (!current()) return
    fileBusy.current = true
    tabClosing.current = true
    try {
      if (!blocked()) {
        if (canLeaveWriting(ctx, ref)) await owner.close()
        return
      }
      const persist = async (automatic: boolean) => {
        if (!await save(false, automatic)) return false
        const live = fileCtxRef.current
        const now = getWritingRef(live)
        if (token === openToken.current && now?.docId === ref.docId && now.generation === ref.generation &&
            owner.current() && !blocked() && canLeaveWriting(live, now)) await owner.close()
        return true
      }
      if (autoSave && ctx.doc.filePath && await persist(true)) return
      if (!current()) return
      const choice = await window.desktop.docxWriting.confirmClose({ ref, grantId, requestId: crypto.randomUUID() })
      if (!current()) return
      if (choice === 'save') await persist(false)
      else if (choice === 'discard') await owner.close(() => closeWriting(ref))
    } catch {
      if (owner.current()) setStatus('IO_FAILED')
    } finally {
      tabClosing.current = false
      fileBusy.current = false
    }
  }, [autoSave, blocked, captureOwner, closeWriting, filePrompt, save])
  useLayoutEffect(() => {
    setFilePrompt(null)
    menuLease.current = null
  }, [aiPanelKey, tornDown])
  const showFileMenu = async (section: 'file' | 'edit') => {
    const owner = captureOwner?.()
    const api = window.desktop?.docxWriting
    if (!owner?.current() || !api?.menu || terminal.current || docLoading || fileBusy.current) return
    const c = fileCtxRef.current
    const ref = getWritingRef(c), grantId = getWritingGrant(c)
    if (c.doc && (!ref || !grantId)) return
    const selection = editor?.state.selection
    const version = openToken.current
    const current = () => {
      const live = fileCtxRef.current
      return owner.current() && version === openToken.current && !terminal.current &&
        live.editor === editor && !editor?.isDestroyed && !liveFlags.current.docLoading &&
        !modeBusy.current && !releasing.current && !live.saveInFlightRef.current && !live.pendingInput?.() &&
        (ref ? sameVersion(getWritingRef(live), ref) && getWritingGrant(live) === grantId : !live.doc) &&
        (section !== 'edit' || !!selection?.eq(editor!.state.selection))
    }
    if (!current()) return
    const lease = { owner, ref, section, current }
    menuLease.current = lease
    try {
      const result = await api.menu({
        section, doc: ref && grantId ? { ref, grantId, requestId: crypto.randomUUID() } : null,
        dirty: blocked(), readOnlyRecommended: !!writeProtection?.recommended,
        canSelectData: !!ref && !!editor?.isEditable && canSelectChartData(editor),
      })
      if (result.ok) return
    } catch { /* No fallback to a global file operation. */ }
    if (menuLease.current === lease) { menuLease.current = null; setStatus('GRANT_DENIED') }
  }
  const handleFileResult = (result: SaveResult) => {
    if (result.status === 'incomplete') fileCtxRef.current.saveIncompleteRef.current = true
    if (result.status === 'saved') setStatus(t('appSaved'))
    else if (result.status !== 'canceled') setStatus('code' in result ? result.code : pendingMessage)
  }
  const finishFilePrompt = async (p: FilePrompt) => {
    if (fileBusy.current || !p.lease.current() || !p.lease.ref) { setFilePrompt(null); return }
    const ctx = fileCtxRef.current
    const ref = p.lease.ref
    fileBusy.current = true
    try {
      if (ctx.writingReadOnly || isWritingReadOnly(ctx) || liveFlags.current.isProtected) return
      if (p.kind === 'reduce' && !p.plan) {
        const bytes = await buildDocBytes(ctx)
        if (!bytes || !p.lease.current()) return
        const plan = await planMediaReduction(bytes, p.ppi, { deleteCropped: p.crop })
        if (p.lease.current()) setFilePrompt(prev => prev !== p ? prev : { ...p, plan,
          parts: plan.targets.filter(x => x.data && x.mime !== 'image/tiff').map(x => x.partPath) })
        return
      }
      setFilePrompt(null)
      if (p.kind === 'rename') {
        if (!canLeaveWriting(ctx, ref) || !ctx.doc?.filePath || p.value === ctx.doc.fileName ||
            !/^[^\\/:*?"<>|]+\.docx$/i.test(p.value)) return
        handleFileResult(await relocateWriting(ctx, 'rename', p.value))
      } else if (p.kind === 'properties') {
        if (p.value !== (ctx.doc?.parsed.properties.core.title ?? ''))
          handleFileResult(await saveWritingTitle(ctx, p.value || null))
      } else if (p.plan && p.parts.length) {
        const { parts, stored, uncropped } = await preparePictures(p.plan, new Set(p.parts))
        if (!p.lease.current()) return
        if (!Object.keys(parts).length) { setStatus('没有可缩减的图片'); return }
        if (!await applyWritingMedia(ctx, ref, parts, uncropped, stored)) setStatus('UNSAFE_ROUNDTRIP')
      }
    } catch { setStatus('IO_FAILED') }
    finally { fileBusy.current = false }
  }
  const hostCommand = async (command: string, payload?: string) => {
    const lease = menuLease.current
    menuLease.current = null
    if (!lease?.current() || fileBusy.current || (command === 'edit-select-data') !== (lease.section === 'edit') ||
        (command !== 'open-path' && payload !== undefined)) return
    const ctx = fileCtxRef.current
    const active = lease.owner.current
    const ref = lease.ref
    if (command === 'file-new-from-template') { await openOwned('template', undefined, active); return }
    if (command === 'new') { await openOwned('new', undefined, active); return }
    if (command === 'open') { await openOwned('pick', undefined, active); return }
    if (command === 'open-path') {
      if (payload && /^(?:[a-z]:[\\/]|[\\/]{1,2}).+\.docx$/i.test(payload))
        await openOwned('path', payload, active)
      return
    }
    if (!ref || !ctx.doc) return
    const prompt = (kind: FilePrompt['kind'], value = '') =>
      setFilePrompt({kind, lease, value, ppi:150, crop:false, parts:[]})
    if (command === 'file-close') return requestTabClose()
    if (command === 'file-properties') { prompt('properties', ctx.doc.parsed.properties.core.title ?? ''); return }
    if (ctx.writingReadOnly || isWritingReadOnly(ctx)) return
    if (command === 'save' || command === 'save-as') { await save(command === 'save-as'); return }
    if (!editor?.isEditable || liveFlags.current.isProtected || liveFlags.current.trackChangesForced) return
    if (command === 'edit-select-data') { if (canSelectChartData(editor)) selectChartForData(editor); return }
    if (command === 'file-reduce-size') { prompt('reduce'); return }
    if (command === 'file-always-read-only') {
      const { recommended, ...rest } = ctx.writeProtection ?? {}
      const next = recommended ? rest : { ...rest, recommended: true }
      setWriteProtection(Object.keys(next).length ? next : null)
      setWriteProtectionDirty(true)
      dirtyRef.current = true
      return
    }
    if (!ctx.doc.filePath || !canLeaveWriting(ctx, ref)) return
    if (command === 'file-rename') prompt('rename', ctx.doc.fileName)
    if (command === 'file-move') handleFileResult(await relocateWriting(ctx, 'move'))
  }
  const commandRef = useRef(hostCommand)
  useLayoutEffect(() => { commandRef.current = hostCommand })


  // native application menu → renderer commands
  useEffect(() => {
    if (!window.desktop?.onMenuCommand) return
    return window.desktop?.onMenuCommand((command, payload) => {
      if (['new','open','open-path','save','save-as','file-close','file-new-from-template',
           'file-rename','file-move','file-properties','file-always-read-only','file-reduce-size','edit-select-data'].includes(command)) {
        void commandRef.current(command, payload).catch(() => setStatus('IO_FAILED'))
        return
      }
      if (embedded && (!editor || editor.isDestroyed || !editor.view.dom.isConnected)) return
      if (String(command) === 'mark-toc-entry') {
        if (editor) requestTocMark(editor)
        return
      }
      if (!editor?.isEditable && /^(undo$|redo$|insert-|bold$|italic$|underline$|align-|font-dialog$|paragraph-dialog$|page-setup$)/.test(command)) return
      const align = (value: 'left' | 'center' | 'right' | 'justify') =>
        editor && setSelectionAlign(editor, value)
      switch (command) {
        case 'undo':
          editor?.chain().focus().undo().run()
          break
        case 'redo':
          editor?.chain().focus().redo().run()
          break
        case 'zoom-in':
          setZoom((z) => clampDocsZoom(Math.round(z) + 10))
          break
        case 'zoom-out':
          setZoom((z) => clampDocsZoom(Math.round(z) - 10))
          break
        case 'zoom-100':
          setZoom(100)
          break
        case 'zoom-page-width':
          zoomFit('width')
          break
        case 'zoom-whole-page':
          zoomFit('page')
          break
        case 'toggle-ai':
          setShowAi((v) => !v)
          break
        case 'toggle-dark':
          setDarkPage((v) => !v)
          break
        case 'insert-index-tables':
          if (editor && doc) setShowTocSettings(true)
          break
        case 'insert-table':
          // Word semantics: the menu opens the Insert Table dialog (custom rows/cols)
          if (editor && doc) setShowTableModal(true)
          break
        case 'insert-image':
          if (editor && doc) void insertImageViaDialog(editor)
          break
        case 'insert-page-break':
          if (editor && doc) insertPageBreakAt(editor)
          break
        case 'insert-link':
          if (editor && doc) setShowLinkModal(true)
          break
        case 'insert-equation':
          if (editor && doc) setShowEquationModal(true)
          break
        // Menu parity with the shortcuts and the right-click menu
        case 'insert-comment':
          if (editor && doc) {
            setShowComments(true)
            startNewComment()
          }
          break
        case 'font-dialog':
          if (doc) setShowFontDialog(true)
          break
        case 'paragraph-dialog':
          if (doc) setShowParaDialog(true)
          break
        case 'word-count':
          if (doc) openStats()
          break
        case 'ai-proofread':
          if (doc) runAiProofread()
          break
        case 'shortcuts':
          setShowShortcuts(true)
          break
        case 'bold':
          editor?.chain().focus().toggleMark('bold').run()
          break
        case 'italic':
          editor?.chain().focus().toggleMark('italic').run()
          break
        case 'underline':
          editor?.chain().focus().toggleMark('underline').run()
          break
        case 'align-left':
          align('left')
          break
        case 'align-center':
          align('center')
          break
        case 'align-right':
          align('right')
          break
        case 'align-justify':
          align('justify')
          break
        case 'page-setup':
          setRibbonTabRequest({ tab: 'layout', nonce: Date.now() })
          break
        case 'find':
          if (doc) {
            setShowFind(true)
            setFindFocusInput((n) => n + 1)
          }
          break
        case 'export-pdf':
          void exportPdf()
          break
        case 'export-html':
          void exportHtml()
          break
        case 'export-images':
          void exportImages()
          break
        case 'print':
          if (doc) void printDoc()
          break
      }
    })
  }, [
    editor,
    doc,
    newFile,
    openFile,
    openRecent,
    save,
    exportPdf,
    exportHtml,
    exportImages,
    printDoc,
    zoomFit,
    openStats,
    startNewComment,
    runAiProofread,
  ])

  // Word: links and TOC entries jump on ⌘/Ctrl+click only; a plain click just places the
  // caret. Resolve the bookmark anchor against the original block XML, fall
  // back to matching the heading text.
  const onDocClick = useCallback(
    (e: ReactMouseEvent) => {
      const clicked = e.target as HTMLElement
      const card = clicked.closest<HTMLElement>('.comment-bubble[data-comment-id], .comment-balloon[data-comment-id]')
      const commentSpan = clicked.closest<HTMLElement>('.doc-comment')
      if (clicked.closest('.doc-comment-marker') || (card && commentsViewRef.current === 'list')) {
        setShowComments(true)
      } else if (card?.dataset.commentId) {
        setMarginFocus({ scope: aiPanelKey, id: card.dataset.commentId })
      } else if (commentSpan) {
        const ids = (commentSpan.dataset.commentIds ?? '').split(' ')
        const hit = comments.find((c) => !c.done && !c.parentId && ids.includes(c.id))
        if (hit) {
          // A clipped or missing margin card still needs the list as a fallback.
          const wrap = commentSpan.closest('.page-wrap')
          const bubble = commentsViewRef.current === 'contextual' && wrap
            ? [...wrap.querySelectorAll<HTMLElement>('.comment-bubble')].find(
                (node) => node.dataset.commentId === hit.id,
              )
            : undefined
          const rect = bubble?.getBoundingClientRect()
          if (
            bubble && rect && rect.width > 0 && rect.height > 0 &&
            bubble.contains(document.elementFromPoint(rect.left + 4, rect.top + 4)) &&
            bubble.contains(document.elementFromPoint(rect.right - 4, rect.bottom - 4))
          ) setMarginFocus({ scope: aiPanelKey, id: hit.id })
          else setShowComments(true)
        }
      } else if (clicked.closest('.doc-page')) setMarginFocus(null)
      // read-only display anchors are outside contenteditable and would navigate
      // the renderer in place; Word semantics instead: plain click no-op, mod+click opens
      const a = clicked.closest<HTMLAnchorElement>('a[href]')
      if (a) e.preventDefault()
      if (!e.metaKey && !e.ctrlKey) return
      const href = a?.getAttribute('href') ?? ''
      if (/^https?:/i.test(href)) {
        window.open(href)
        return
      }
      if (!editor || editor.isDestroyed) return
      const line = clicked.closest<HTMLElement>('.doc-toc-line')
      const anchor = href.startsWith('#') ? href.slice(1) : line?.dataset.tocAnchor
      if (!anchor && !line) return
      // GenOffice Docs 0688a850 (Apache-2.0, Copyright 2026 Mainfunc, Inc.).
      // Resolve live targets inside the clicked document, including bookmarks
      // that were added or moved since open. Leave the text selection intact.
      const root = editor.view.dom
      let target: Element | null = anchor === '_top' ? root.firstElementChild : null
      if (!target && anchor) {
        editor.state.doc.descendants((node, pos) => {
          if (target) return false
          if ([node.attrs.bookmarks, node.attrs.hiddenBookmarks].some(
            (names) => Array.isArray(names) && names.includes(anchor),
          )) {
            const dom = editor.view.nodeDOM(pos)
            if (dom instanceof Element) target = dom
          }
          return !target && !node.isLeaf
        })
        if (!target) {
          const block = doc?.parsed.blocks.find((b) => b.originalXml?.includes(`w:name="${anchor}"`))
          if (block?.docxIndex != null)
            target = root.querySelector(`[data-idx="${block.docxIndex}"]`)
        }
      }
      if (!target && line) {
        const scoped = scopedTocTarget(editor, doc?.parsed.blocks ?? [], line)
        if (scoped !== undefined) {
          scoped?.scrollIntoView({ behavior: 'smooth', block: 'start' })
          return
        }
        const title = (line.dataset.tocTitle ?? '').replace(/\s+/g, '')
        if (title)
          target = [...root.querySelectorAll('h1, h2, h3, h4, h5, h6')].find(
            (h) => (h.textContent ?? '').replace(/\s+/g, '') === title,
          ) ?? null
      }
      target?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    },
    [doc, comments, aiPanelKey, editor],
  )

  /** Editor right-click menu, only inside the document body */
  // ContextMenu captures this once, together with the actual hit and target.
  const reviewMenu = (() => {
    if (!ctxMenu || !editor?.isEditable || isProtected || trackChangesForced || readMode || docLoading) return
    const ref = getWritingRef(fileCtxRef.current), grant = getWritingGrant(fileCtxRef.current)
    if (!ref || !grant || isWritingReadOnly(fileCtxRef.current)) return
    const canApply = () => {
      const ctx = fileCtxRef.current
      return !terminal.current && !releasing.current && !modeBusy.current && !ctx.saveInFlightRef.current &&
        ctx.editor === editor && !editor.isDestroyed && editor.isEditable && editor.view.dom.isConnected &&
        !editor.view.composing && !reviewCtxRef.current.revisionsLocked &&
        reviewCtxRef.current.revisionFilter === revisionFilter && !isWritingReadOnly(ctx) && getWritingGrant(ctx) === grant &&
        sameVersion(getWritingRef(ctx), ref)
    }
    return { filter: revisionFilter, any: revisionCount > 0 || stories.length > 0, canApply,
      onAll: (action: 'accept' | 'reject') => { if (canApply()) handleRevision(action, 'all') } }
  })()
  const onDocContextMenu = useCallback(
    (e: ReactMouseEvent) => {
      if (readMode || isProtected) return
      if (!(e.target as HTMLElement).closest('.doc-page')) return
      e.preventDefault()
      let imageSrc: string | null = null
      let toc: ContextMenuState['toc']
      // Word behavior: right-clicking outside the selection moves the cursor there first (menu items act on the clicked block)
      if (editor) {
        // Right-clicking directly on an image / floating object selects it as a
        // node (Word shows Wrap Text / Position on a plain right-click), so the
        // context menu can offer wrap + z-order without a prior left-click.
        let protectedEl = (e.target as HTMLElement).closest(
          ".doc-protected[data-doc-protected='image'], .doc-protected.doc-img-float",
        ) as HTMLElement | null
        // behind-text pictures live under the text layer's hit box: when the
        // press hits no glyph, fall through to the picture painted below
        // (Word selects it there too)
        if (!protectedEl) {
          const under = findFloatImageAt(e.clientX, e.clientY)
          if (under) protectedEl = under.closest('.doc-protected') as HTMLElement | null
        }
        const img = (e.target as HTMLElement).closest('img') ?? protectedEl?.querySelector('img')
        imageSrc = img?.getAttribute('src') || null
        let selectedNode = false
        if (protectedEl) {
          const dom = editor.view.nodeDOM.bind(editor.view)
          let nodePos = -1
          editor.state.doc.descendants((node, pos) => {
            if (nodePos !== -1) return false
            if (node.type.name === 'docProtected' && dom(pos) === protectedEl) nodePos = pos
            return nodePos === -1
          })
          if (nodePos !== -1) {
            const tr = editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, nodePos))
            editor.view.dispatch(tr)
            selectedNode = true
          }
        }
        // Capture the clicked line rather than a possibly unrelated selection.
        const target = e.target as HTMLElement
        if (!selectedNode && !imageSrc && !target.closest('a[href]')) {
          const line = target.closest('.doc-toc-line:not([data-toc-nolink])')
          if (line) {
            const doc = editor.state.doc
            doc.forEach((node, at) => {
              if (node.attrs.fieldDisplay?.kind === 'tocLine' && editor.view.nodeDOM(at)?.contains(line)) {
                toc = { doc, at }
              }
            })
          }
        }
        if (!selectedNode) {
          const hit = editor.view.posAtCoords({ left: e.clientX, top: e.clientY })
          if (hit) {
            const { from, to } = editor.state.selection
            if (hit.pos < from || hit.pos > to) {
              editor.commands.setTextSelection(hit.pos)
            }
          }
        }
      }
      setCtxMenu({ x: e.clientX, y: e.clientY, imageSrc, toc })
    },
    [readMode, isProtected, editor],
  )

  const onDocDoubleClick = useCallback((e: ReactMouseEvent) => {
    const target = e.target as HTMLElement
    if (!target.closest('.doc-page')) return
    // behind-text pictures sit under the text layer; same fall-through as the right-click path
    const img =
      target.closest('img') ?? findFloatImageAt(e.clientX, e.clientY)?.querySelector('img')
    const src = img?.getAttribute('src')
    if (src) setViewImage(src)
  }, [])

  // genoffice CLI (`open --block`, `selection`): the shell evaluates this hook
  useEffect(() => {
    ;(window as unknown as Record<string, unknown>).__genofficeControl = (req: ControlRequest) =>
      handleDocsControl(req, editor, doc !== null)
  })

  // e2e/automation hook: lets tests drive open/edit/save without native dialogs
  useEffect(() => {
    ;(window as unknown as Record<string, unknown>).__aidocs = {
      editor,
      hasUnsavedChanges: reportsUnsaved,
      releaseDocument: () => closeWriting(),
      requestTabClose,
      boundSession: () => leaseScope.current.sessionId,
      // Capture synchronously, before attachments, session lookup or any other await.
      freezeWritingTurn: (workspaceId: string, sessionId: string, owner: () => boolean) => {
        const ctx = fileCtxRef.current, version = openToken.current
        const before = getWritingRef(ctx), originalGrant = getWritingGrant(ctx)
        if (!editor || !before || !originalGrant || before.workspaceId !== workspaceId ||
            (before.sessionId !== null && before.sessionId !== sessionId) || editor.isDestroyed ||
            editor.state.selection.empty || isWritingReadOnly(ctx)) return null
        const { doc: body, selection } = editor.state
        const frozen = captureAnchor(editor, before)
        // TL freeze only returns a cell anchor for a complete top-level
        // table. Never promote a partial selection, and allow the first table at 0.
        if (!frozen || (frozen.kind !== 'text' && frozen.kind !== 'cell' && frozen.kind !== 'node') ||
            frozen.storyId !== 'body' || frozen.from < 0 || frozen.to <= frozen.from) return null
        const valid = (ref: DocRef, grant: string) => {
          const now = fileCtxRef.current
          return owner() && version === openToken.current && !terminal.current && !releasing.current &&
            !modeBusy.current && !restoring.current && !unknownSave.current && !now.saveInFlightRef.current &&
            !now.saveIncompleteRef.current && now.editor === editor && !editor.isDestroyed &&
            editor.isEditable && !editor.view.composing && editor.view.dom.isConnected &&
            !liveFlags.current.docLoading && !liveFlags.current.readMode && !isPhasedContentPending() &&
            editor.state.doc === body && selection.eq(editor.state.selection) &&
            sameVersion(getWritingRef(now), ref) && getWritingGrant(now) === grant && !isWritingReadOnly(now)
        }
        return async () => {
          const unchanged = () => valid(before, originalGrant)
          if (!unchanged()) return null
          let turn: WritingTurn = { ref: before, grantId: originalGrant, anchor: frozen }
          if (before.sessionId === null) {
            const ref = await bindWritingSession(ctx, before, sessionId, unchanged)
            if (!ref) return null
            // FS activated the new lease. Publish it before refreshing per-generation subscriptions.
            leaseScope.current = { workspaceId, sessionId }
            fileCtxRef.current.writingScope = leaseScope.current
            flushSync(() => setLeaseRevision(n => n + 1))
            const grantId = getWritingGrant(fileCtxRef.current)
            if (!grantId || grantId === originalGrant || ref.generation <= before.generation ||
                !sameVersion(ref, { ...before, sessionId, generation: ref.generation }) || !valid(ref, grantId)) return null
            const anchor = captureAnchor(editor, ref)
            if (!anchor || anchor.from !== frozen.from || anchor.to !== frozen.to ||
                anchor.direction !== frozen.direction || anchor.sliceHash !== frozen.sliceHash ||
                anchor.kind !== frozen.kind || anchor.storyId !== frozen.storyId ||
                JSON.stringify(anchor.blockIds) !== JSON.stringify(frozen.blockIds)) return null
            turn = { ref, grantId, anchor }
          }
          await modelReady.current
          const current = () => valid(turn.ref, turn.grantId)
          if (!current()) return null
          let settle!: (runId?: string) => void
          const accepted = new Promise<string | undefined>(resolve => { settle = resolve })
          const target = captureOwner?.()
          const visible = () => {
            const active = captureScope()
            return !!target?.current() && active.workspaceId === workspaceId && active.sessionId === sessionId
          }
          if (!visible()) return null
          const submission: Submission = { turn, current, owner, visible, accepted, settle, reported: new Set() }
          chatTurn.current?.settle()
          chatTurn.current = submission
          return () => {
            if (chatTurn.current !== submission || !current()) {
              settle()
              if (chatTurn.current === submission) chatTurn.current = null
              return null
            }
            return { turn, accept: (runId?: string) => {
              settle(runId)
              if (!runId && chatTurn.current === submission) chatTurn.current = null
            } }
          }
        }
      },
      isReady: () => !terminal.current && !!fileCtxRef.current.editor && (!!fileCtxRef.current.doc || closed.current),
      openPath: openRecent,
      newBlank: newFile,
      cancelPendingOpen: () => {
        ++openToken.current
        dismissChallenge()
        setDocPwdPrompt(null)
      },
      save: () => save(false),
      getStatus: () => status,
      exportPdfTo: (path: string) => exportPdf(path),
      exportHtmlTo: (path: string) => exportHtml(path),
      getFilePath: () => fileCtxRef.current.doc?.filePath,
      filePath: doc?.filePath,
      getDocumentContext: (scope?: SelectionScope) =>
        editor ? buildDocumentContext(editor, scope) : '',
      getBlockRange: (from: number, to: number) =>
        editor ? getBlockRange(editor, from, to) : null
    }
  }, [editor, openRecent, newFile, captureScope, captureOwner, reportsUnsaved, closeWriting, requestTabClose, save, status, exportPdf, exportHtml, doc?.filePath])

  // WordPane 工具条「新建」:创建空白文档(纯内存构造,不依赖文件选择桥)
  useEffect(() => {
    const handleNewFile = () => {
      void newFile()
    }
    window.addEventListener('nexus-word-new-file', handleNewFile)
    return () => window.removeEventListener('nexus-word-new-file', handleNewFile)
  }, [newFile, embedded])

  // Listen for external file changes and explicit open-file requests from Agent
  useEffect(() => {
    const handleOpenFile = (e: Event) => {
      const detail = (e as CustomEvent<{ path: string }>).detail
      if (detail?.path) {
        // 活动文件守卫：对比 fileCtxRef.current.doc?.filePath 与目标路径，
        // 若目标文档已处于打开激活状态，坚决不调用 openRecent(detail.path)，彻底消灭工具执行中的白屏和跳顶（scrollTop 归零）。
        const currentPath = fileCtxRef.current.doc?.filePath
        if (currentPath) {
          const normCurrent = currentPath.replace(/\\/g, '/').toLowerCase()
          const normTarget = detail.path.replace(/\\/g, '/').toLowerCase()
          if (normCurrent === normTarget) {
            return
          }
        }
        void openRecent(detail.path)
      }
    }
    window.addEventListener('nexus-word-open-file', handleOpenFile)

    const unsubscribeChanged = window.desktop?.onWordFileChanged?.((detail: { filePath: string }) => {
      // Background changes are handled by the workspace's linkage store.
      // Never load another workspace's file into this live, possibly dirty, editor.
      if (embedded || !detail?.filePath) return
      const currentPath = fileCtxRef.current.doc?.filePath
      if (currentPath) {
        const normCurrent = currentPath.replace(/\\/g, '/').toLowerCase()
        const normTarget = detail.filePath.replace(/\\/g, '/').toLowerCase()
        if (normCurrent === normTarget) {
          // Document is already active and held live in editor memory; NEVER reload/reset viewport!
          return
        }
      }
      void openRecent(detail.filePath)
    })

    return () => {
      window.removeEventListener('nexus-word-open-file', handleOpenFile)
      unsubscribeChanged?.()
    }
  }, [openRecent, embedded])

  // Listen for block navigation requests (e.g. from docnav://block/:index links)
  useEffect(() => {
    if (!editor) return
    const handleNavigateBlock = (e: Event) => {
      const detail = (e as CustomEvent<{ blockIndex: number }>).detail
      if (detail && typeof detail.blockIndex === 'number') {
        navigateToBlock(editor, detail.blockIndex)
        try {
          const clamped = Math.min(Math.max(detail.blockIndex, 0), editor.state.doc.childCount - 1)
          const { from } = blockRangePositions(editor, clamped, clamped)
          let el: HTMLElement | null = null
          const nodeDom = editor.view.nodeDOM(from)
          if (nodeDom instanceof HTMLElement) {
            el = nodeDom
          } else {
            const atPos = editor.view.domAtPos(Math.min(from + 1, editor.state.doc.content.size))
            const node = atPos?.node
            el = (node instanceof HTMLElement ? node : node?.parentElement) ?? null
          }
          if (el) {
            el.classList.add('ai-nav-target')
            setTimeout(() => {
              el?.classList.remove('ai-nav-target')
            }, 2500)
          }
        } catch (err) {
          console.warn('[word] Failed to pulse target block element:', err)
        }
      }
    }
    window.addEventListener('nexus-word-navigate-block', handleNavigateBlock)
    return () => {
      window.removeEventListener('nexus-word-navigate-block', handleNavigateBlock)
    }
  }, [editor])

  // Listen for header/footer editing state changes (double-click on HF area activates contextual ribbon tab)
  useEffect(() => {
    const handleHfEdit = (e: Event) => {
      const detail = (e as CustomEvent<{ active: boolean; sectionIndex?: number }>).detail
      if (detail && typeof detail.active === 'boolean') {
        if (detail.active) setHfDistanceSection(detail.sectionIndex ?? 0)
        setActiveHfEditing(detail.active)
      }
    }
    window.addEventListener('nexus-word-edit-hf', handleHfEdit)
    return () => {
      window.removeEventListener('nexus-word-edit-hf', handleHfEdit)
    }
  }, [])

  // CMT-05:切换批注视图(上下文/列表)后立即重同步边距注解——列表视图隐藏
  // 气泡、上下文视图恢复,不必等下一次排版;comments 变化也借此保持气泡新鲜
  useEffect(() => {
    if (!doc || !editor) return
    const pm = editor.view.dom as HTMLElement
    syncMarginAnnotations(
      (pm.closest('.page-wrap') as HTMLElement) ?? pm,
      pm,
      comments,
      marginFactorRef.current,
      doc.parsed.blocks,
      editor.view,
      commentsView === 'contextual',
      revisionFilter,
      marginThreadRef.current,
    )
  }, [commentsView, doc, editor, comments, revisionFilter, revisionDisplay, viewMode, balloons, focusedThread, mayComment, marginGrant])

  /** Word HF-02:Insert > 页眉/页脚 → 进入就地编辑(等价于双击该条) */
  const enterHfEdit = useCallback((kind: 'header' | 'footer') => {
    const existing = document.querySelector(`.page-hf-${kind}:not(.page-hf-editing)`)
    if (existing) {
      existing.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }))
      return
    }
    // 空部件没有可双击的条:先强制渲染,渲染后的 effect 再派发双击
    hfForceDispatchedRef.current = null
    setHfForceShow(kind)
  }, [])

  // 强制渲染落位后派发一次双击进入编辑(去重:每个强制值只派发一次)
  useEffect(() => {
    if (!hfForceShow || hfForceDispatchedRef.current === hfForceShow) return
    const el = document.querySelector(`.page-hf-${hfForceShow}:not(.page-hf-editing)`)
    if (el) {
      hfForceDispatchedRef.current = hfForceShow
      el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }))
    }
  }, [hfForceShow])

  // Word HF-04:编辑页眉/页脚时单击页面区(正文/页缝/边距)即退出并落光标到
  // 点击处。捕获阶段先结束会话,并同步摘除 doc-mode-hf-active,让 ProseMirror
  // 的 mousedown 命中计算发生在正文恢复 pointer-events 之后,光标位置精确。
  // Ribbon/导航等页面区之外的点击不受影响(Word 中功能区在 HF 模式下保持可用)。
  useEffect(() => {
    if (!activeHfEditing) return
    const onPageMousedown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null
      if (!target) return
      // Word:页眉编辑期间点功能区命令不夺走编辑面焦点——preventDefault
      // 保住 focus(click 照常触发按钮命令);输入类控件仍需真实焦点,放行
      if (
        target.closest('.ribbon') &&
        !target.closest('input, textarea, select, [contenteditable="true"]')
      ) {
        e.preventDefault()
        return
      }
      if (!target.closest('.app-content')) return
      if (target.closest('.page-hf, .hf-variant-chips')) return
      exitAllHfEditing()
      document.querySelector('.app-content')?.classList.remove('doc-mode-hf-active')
    }
    document.addEventListener('mousedown', onPageMousedown, true)
    return () => document.removeEventListener('mousedown', onPageMousedown, true)
  }, [activeHfEditing])


  // shallow-stable snapshot of every editor read the ribbon displays: caret moves
  // that change none of it keep the reference, so the memoized Ribbon skips
  const formatState = useShallowStable(
    computeFormatState(editor, doc?.parsed.styles, doc?.parsed.docDefaults),
  )

  const ribbonStyles = useMemo(() => (doc ? new Map(doc.parsed.styles) : undefined), [doc])

  /** every function prop of the memoized Ribbon, with stable identities (dispatches into the latest render's closures) */
  // ---- selection-scoped AI edit queue ----
  const getQueueItem = useCallback(
    (qid: string) => editQueueRef.current.find((item) => item.qid === qid),
    [],
  )
  const queueAdd = (instruction: string): void => {
    const { from, to, empty } = editor.state.selection
    if (!editor.isEditable || editor.view.composing || readMode || docLoading || isProtected) return
    if (empty || editQueueRef.current.length >= EDIT_QUEUE_MAX) return
    const qid = `q${++queueSeqRef.current}`
    addQueueAnchor(editor, qid, from, to)
    setShowAi(true)
    const capturedText = editor.state.doc
      .textBetween(from, to, ' ', ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80)
    const next = [...editQueueRef.current, { qid, instruction, capturedText }]
    editQueueRef.current = next
    setEditQueue(next)
  }
  const queueUpdate = (qid: string, instruction: string): void =>
    setEditQueue((queue) => queue.map((i) => (i.qid === qid ? { ...i, instruction } : i)))
  const queueRemove = (qid: string): void => {
    removeQueueAnchors(editor, [qid])
    setEditQueue((queue) => queue.filter((i) => i.qid !== qid))
  }
  const queueClear = (): void => {
    clearQueueAnchors(editor)
    setEditQueue([])
  }
  /** a submission hands its items to the run and drops them from the queue */
  const queueConsume = (qids: string[]): void => {
    removeQueueAnchors(editor, qids)
    setEditQueue((queue) => queue.filter((i) => !qids.includes(i.qid)))
  }
  const queueFocus = (qid: string): void => {
    const selection = selectionForAnchor(editor, qid)
    if (!selection) return
    editor.view.dispatch(editor.state.tr.setSelection(selection).scrollIntoView())
    editor.view.focus()
  }
  const getBlockRange = (
    ed: Editor,
    from: number,
    to: number
  ): { startBlockIndex: number; endBlockIndex: number; blockCount: number } => {
    let startIndex = -1
    let endIndex = -1
    let index = 0
    ed.state.doc.forEach((node, offset) => {
      const nodeFrom = offset
      const nodeTo = offset + node.nodeSize
      if (nodeTo > from && nodeFrom < to) {
        if (startIndex === -1) startIndex = index
        endIndex = index
      }
      index++
    })
    if (startIndex === -1) {
      let idx = 0
      ed.state.doc.forEach((node, offset) => {
        if (offset <= from && from <= offset + node.nodeSize) {
          if (startIndex === -1) {
            startIndex = idx
            endIndex = idx
          }
        }
        idx++
      })
    }
    const start = startIndex !== -1 ? startIndex : 0
    const end = endIndex !== -1 ? endIndex : start
    return {
      startBlockIndex: start,
      endBlockIndex: end,
      blockCount: Math.max(1, end - start + 1)
    }
  }

  // Record the PM range before the ribbon or popover takes focus. Local excerpts
  // are display-only and never substitute for a versioned anchor.
  const rememberSelection = (target: EventTarget | null) => {
    if (!(target instanceof Element) || !target.closest('.ai-entry, .ai-ask-trigger')) return
    captureDocumentSelection(editor)
  }
  const stagePreset = (text: string) => {
    if (editor.view.composing || docLoading) return
    const { from, to } = editor.state.selection
    const item = documentSelection(editor)
    const quote = item?.text ?? editor.state.doc.textBetween(from, to, '\n')
    setShowAi(true)
    setAiPreset({ text, nonce: Date.now(), autoRun: false, quote, selectionId: item?.anchor.selectionId })
  }

  // AI comment tools run the same review-actions code paths as the comments pane
  const aiCommentsAccess = useMemo<AiCommentsAccess>(
    () => ({
      list: () => reviewCtxRef.current.comments,
      reply: (parentId, text) =>
        replyToCommentImpl(reviewCtxRef.current, parentId, text, AI_REVISION_AUTHOR),
      resolve: (id) => resolveCommentImpl(reviewCtxRef.current, id, true),
      add: (range, text, meta) =>
        addCommentAtImpl(
          reviewCtxRef.current,
          range,
          text,
          meta.author ?? AI_REVISION_AUTHOR,
          meta.initials,
        ),
      remove: (id) => deleteCommentImpl(reviewCtxRef.current, id),
    }),
    [],
  )

  // AI note tools: the lists mirror this render's writes so two inserts in one
  // agent batch mint distinct ids before React state catches up
  const aiNotesMirror = useRef<Record<'footnote' | 'endnote', NoteInfo[] | null>>({
    footnote: null,
    endnote: null,
  })
  useEffect(() => {
    aiNotesMirror.current = { footnote: null, endnote: null }
  }, [footnotes, endnotes])
  const aiNotesAccess = useMemo<AiNotesAccess>(() => {
    const list = (kind: 'footnote' | 'endnote') =>
      aiNotesMirror.current[kind] ??
      (kind === 'footnote' ? reviewCtxRef.current.footnotes : reviewCtxRef.current.endnotes)
    const commit = (kind: 'footnote' | 'endnote', next: NoteInfo[]) => {
      aiNotesMirror.current[kind] = next
      ;(kind === 'footnote' ? reviewCtxRef.current.setFootnotes : reviewCtxRef.current.setEndnotes)(
        next,
      )
      reviewCtxRef.current.setNotesDirty(true)
    }
    return {
      list,
      numbering: () => ({
        base: fileCtxRef.current.doc?.parsed.settingsNoteProps,
        sections: fileCtxRef.current.sections,
      }),
      add: (kind, text) => {
        const id = nextNoteId(list(kind))
        commit(kind, [...list(kind), { id, text, created: true }])
        return id
      },
      remove: (kind, id) => {
        const current = list(kind)
        if (!current.some((n) => n.id === id)) return false
        commit(
          kind,
          current.filter((n) => n.id !== id),
        )
        return true
      },
      replace: (kind, id, next, owner, previous) => {
        const ctx = fileCtxRef.current
        const field = kind === 'footnote' ? 'footnotes' : 'endnotes'
        const current = ctx[field]
        if (
          terminal.current || releasing.current || ctx.editor !== owner || owner.isDestroyed ||
          reviewCtxRef.current.revisionsLocked || liveFlags.current.trackChanges ||
          isWritingReadOnly(ctx) || ctx.saveIncompleteRef.current ||
          next.id !== id || current.find((n) => n.id === id) !== previous ||
          previous.zoteroField || previous.richParas?.some((p) => p.some((r) => r.ins || r.del || r.rPrChange))
        ) return false
        // One side-part history event. Never fall back to a React-only edit
        // when the active document or its authorization changed.
        const ref = getWritingRef(ctx)
        const updated = current.map((n) => (n === previous ? next : n))
        if (!ref || !applyWritingStory(ctx, ref, { [field]: updated, notesDirty: true })) return false
        aiNotesMirror.current[kind] = ctx[field]
        return true
      },
      protectedMarkBlock: (kind, id) => {
        const { editor, doc } = reviewCtxRef.current
        if (!editor || !doc) return null
        return protectedNoteMarkBlock(
          editor.state.doc,
          (block) =>
            typeof block.attrs.genXml === 'string'
              ? block.attrs.genXml
              : typeof block.attrs.docxIndex === 'number'
                ? (doc.parsed.blocks[block.attrs.docxIndex]?.originalXml ?? '')
                : '',
          kind,
          id,
        )
      },
    }
  }, [])

  // AI header/footer tool: reads the live HF state and writes through the same
  // commit path as on-canvas editing (variant routing, per-section edits, dirty flags).
  // The overlay mirrors this render's AI writes: an agent batch runs several tools
  // between renders, so a read right after a set must not see the pre-write state
  // (same pitfall as the comments id-minting ref mirror). Recreated per render,
  // by which time React state has caught up.
  const aiHfCtx = {
    sections,
    overlay: new Map<string, HeaderFooter>(),
    valueOf(kind: 'header' | 'footer', view: HfView, index = kind === 'header' ? 0 : lastHfSection): HeaderFooter | null {
      const pending = this.overlay.get([index, kind, view].join(':'))
      if (pending) return pending
      if (multiHf) return sectionHfValue(kind, index, view)
      if (view === 'first')
        return kind === 'header' ? hfVariants.headerFirst : hfVariants.footerFirst
      if (view === 'even') return kind === 'header' ? hfVariants.headerEven : hfVariants.footerEven
      return kind === 'header' ? header : footer
    },
    commit: commitHf,
    titlePg,
    evenOddHf,
    multiHf,
    locked: isProtected || readMode,
  }
  const aiHfCtxRef = useRef(aiHfCtx)
  aiHfCtxRef.current = aiHfCtx
  // AI style / watermark tools read and write the same pending stores the save path drains.
  // The upserts ref mirrors the state synchronously: an agent turn runs several style tools
  // between renders, so a define_style followed by applyStyle must see the pending entry.
  const aiStyleUpsertsRef = useRef(styleUpserts)
  aiStyleUpsertsRef.current = styleUpserts
  const aiDocExtras = useMemo<AiDocExtras>(
    () => ({
      get revisionsLocked() { return reviewCtxRef.current.revisionsLocked },
      tocLayout: (ed) => {
        const blocks = fileCtxRef.current.doc?.parsed.blocks
        if (!tocLayoutReady.current || !blocks || ed !== editorRef.current || ed.isDestroyed || !ed.view.dom.isConnected ||
            !ed.view.dom.offsetWidth || !ed.view.dom.offsetHeight || document.fonts?.status === 'loading')
          return null
        // This canvas lookup is tied to the measured PM document and already
        // applies section restarts and Roman/letter formatting.
        return { blocks, pageAt: referencePage.current }
      },
      styles: {
        list: () => {
          const ctx = fileCtxRef.current
          const out = new Map<string, AiStyleInfo>()
          for (const s of ctx.doc?.parsed.styles.values() ?? []) {
            if (s.linkedCharShell) continue
            out.set(s.styleId, {
              styleId: s.styleId,
              name: s.name,
              type: s.type,
              ...(s.basedOn ? { basedOn: s.basedOn } : {}),
              ...(s.headingLevel ? { headingLevel: s.headingLevel } : {}),
            })
          }
          const upserts = aiStyleUpsertsRef.current
          const parsed = (id: string) => ctx.doc?.parsed.styles.get(id)
          for (const up of Object.values(upserts)) {
            const cur = out.get(up.styleId)
            const headingLevel = pendingHeadingLevel(up.styleId, (id) => upserts[id], parsed)
            out.set(up.styleId, {
              styleId: up.styleId,
              name: up.name ?? cur?.name ?? up.styleId,
              type: cur?.type ?? up.type ?? 'paragraph',
              ...(up.basedOn === undefined
                ? cur?.basedOn
                  ? { basedOn: cur.basedOn }
                  : {}
                : up.basedOn
                  ? { basedOn: up.basedOn }
                  : {}),
              ...(headingLevel ? { headingLevel } : {}),
              pending: true,
            })
          }
          return [...out.values()]
        },
        upsert: (up) => {
          const ctx = fileCtxRef.current
          if (!ctx.doc) return 'no document is open'
          const prev = aiStyleUpsertsRef.current[up.styleId]
          const next = {
            ...aiStyleUpsertsRef.current,
            [up.styleId]: prev
              ? {
                  ...prev,
                  ...up,
                  pPr: up.pPr || prev.pPr ? { ...prev.pPr, ...up.pPr } : undefined,
                  rPr: up.rPr || prev.rPr ? { ...prev.rPr, ...up.rPr } : undefined,
                }
              : up,
          }
          aiStyleUpsertsRef.current = next
          ctx.setStyleUpserts(next)
          return null
        },
      },
      watermark: {
        current: () => fileCtxRef.current.watermark,
        set: (spec) => {
          const ctx = fileCtxRef.current
          if (!ctx.doc) return 'no document is open'
          if (spec && 'image' in spec) {
            ctx.setWatermark(null)
            ctx.setWatermarkStyle(null)
            ctx.setWatermarkPicture(spec)
          } else if (spec) {
            const { text, ...style } = spec
            ctx.setWatermark(text)
            ctx.setWatermarkStyle(Object.keys(style).length > 0 ? style : null)
            ctx.setWatermarkPicture(null)
          } else {
            ctx.setWatermark(null)
            ctx.setWatermarkStyle(null)
            ctx.setWatermarkPicture(null)
          }
          ctx.setWatermarkDirty(true)
          return null
        },
      },
    }),
    [],
  )

  const aiHfAccess = useMemo<AiHeaderFooterAccess>(
    () => ({
      read: () => {
        const ctx = aiHfCtxRef.current
        const textOf = (kind: 'header' | 'footer', view: HfView) => {
          const value = ctx.valueOf(kind, view)
          return value ? hfEditText(value) : ''
        }
        return {
          header: textOf('header', 'default'),
          footer: textOf('footer', 'default'),
          headerFirst: ctx.titlePg ? textOf('header', 'first') : null,
          footerFirst: ctx.titlePg ? textOf('footer', 'first') : null,
          headerEven: ctx.evenOddHf ? textOf('header', 'even') : null,
          footerEven: ctx.evenOddHf ? textOf('footer', 'even') : null,
          titlePg: ctx.titlePg,
          evenOddHf: ctx.evenOddHf,
          multiSection: ctx.multiHf,
        }
      },
      set: (kind, view, text, section) => {
        const ctx = aiHfCtxRef.current
        if (ctx.locked) return 'the document is read-only; headers/footers cannot be edited'
        const target = ctx.sections.length === 0 && section === undefined
          ? { index: 0 }
          : resolveHfSection(ctx.sections, kind, view, section)
        if ('error' in target) return target.error
        if (view === 'first' && target.index === Math.max(0, ctx.sections.length - 1)
          && !(ctx.sections[target.index]?.titlePg ?? ctx.titlePg)) {
          setTitlePg(true)
          setTitlePgDirty(true)
          ctx.titlePg = true
        }
        if (view === 'even' && !ctx.evenOddHf) {
          setEvenOddHf(true)
          setEvenOddHfDirty(true)
          ctx.evenOddHf = true
        }
        const next = applyHfText(ctx.valueOf(kind, view, target.index), text)
        ctx.commit(kind, next, view, target.index)
        ctx.overlay.set([target.index, kind, view].join(':'), next)
        return null
      },
    }),
    [],
  )

  // AI page-setup tool: reads the live section list (block ranges in PM
  // indexes) and writes through the Layout tab's paths. The mirror lets a
  // batch of tool calls between renders see its own writes: `sections` as they
  // stand after each call and the sectPr each would save to.
  const aiPageCtx = {
    sections: sections.map((s) => ({ ...s })),
    effective: sections.map((_s, i) => effectiveSectPrXml(i) ?? ''),
    locked: isProtected || readMode,
    isBlank: !doc,
  }
  const aiPageCtxRef = useRef(aiPageCtx)
  aiPageCtxRef.current = aiPageCtx
  const aiPageSetupAccess = useMemo<AiPageSetupAccess>(
    () => ({
      list: () => {
        const ctx = aiPageCtxRef.current
        if (!editor || ctx.isBlank || ctx.sections.length === 0) return []
        const pmDoc = editor.state.doc
        const ranges = ctx.sections.map(() => ({ first: -1, last: -1 }))
        for (let i = 0; i < pmDoc.childCount; i++) {
          const r = ranges[sectionIndexAtBlock(pmDoc, ctx.sections, i)]!
          if (r.first < 0) r.first = i
          r.last = i
        }
        return ctx.sections.map((sec, i) =>
          describeSection(sec, i, Math.max(ranges[i]!.first, 0), Math.max(ranges[i]!.last, 0)),
        )
      },
      current: (index) => aiPageCtxRef.current.sections[index],
      set: (index, resolved) => {
        const ctx = aiPageCtxRef.current
        if (ctx.locked) return 'the document is read-only; the page setup cannot be changed'
        const sec = ctx.sections[index]
        if (!sec || !editor) return `section ${index} does not exist`
        const base = layoutStateRef.current
        const nextXml = applyResolvedPageSetup(ctx.effective[index] ?? sec.sectPrXml, resolved)
        const next: SectionInfo = {
          ...sec,
          settings: resolved.settings,
          titlePg: resolved.titlePg ?? sec.titlePg,
          ...(resolved.pgNum
            ? { pageNumberStart: resolved.pgNum.start, pageNumberFmt: resolved.pgNum.fmt }
            : {}),
        }
        if (sec.pendingBreak) {
          if (!patchPendingSectPr(editor, ctx.sections, index, nextXml))
            return `section ${index} was removed from the document`
          next.sectPrXml = nextXml
        }
        ctx.sections[index] = next
        ctx.effective[index] = nextXml
        // The layout mirror only updates a PM document attribute. Carry the
        // tool's read baseline across that dispatch, never a changed body.
        const commitLayout = (snap: LayoutSnapshot) => {
          const before = editor.state.doc
          applyLayoutState(snap)
          if (editor.state.doc.content === before.content) carryDocSeen(editor, before)
        }
        const sectionsNext = base.sections.map((s, i) => (i === index ? next : s))
        if (sec.pendingBreak) {
          // pending-break sectPr lives in the PM document itself; only the
          // section model mirrors through layout state
          commitLayout({ ...base, sections: sectionsNext })
          return null
        }
        const last = ctx.sections.length <= 1 || index === ctx.sections.length - 1
        commitLayout({
          ...base,
          sections: sectionsNext,
          section: last ? resolved.settings : base.section,
          sectionDirty: last ? true : base.sectionDirty,
          sectionsDirty: last
            ? base.sectionsDirty
            : base.sectionsDirty.includes(index)
              ? base.sectionsDirty
              : [...base.sectionsDirty, index],
          titlePg:
            last && resolved.titlePg !== undefined ? resolved.titlePg : base.titlePg,
          titlePgDirty:
            last && resolved.titlePg !== undefined ? true : base.titlePgDirty,
          pgNumEdit: last && resolved.pgNum ? resolved.pgNum : base.pgNumEdit,
          pgNumDirtySections: resolved.pgNum
            ? base.pgNumDirtySections.includes(index)
              ? base.pgNumDirtySections
              : [...base.pgNumDirtySections, index]
            : base.pgNumDirtySections,
        })
        return null
      },
      insertBreak: (type, afterBlockIndex) => {
        const ctx = aiPageCtxRef.current
        if (ctx.locked) return 'the document is read-only; a section break cannot be inserted'
        if (!editor || ctx.isBlank) return 'no document is open'
        const pmDoc = editor.state.doc
        const ownerIdx = sectionIndexAtBlock(pmDoc, ctx.sections, Math.max(afterBlockIndex, 0))
        const owner = ctx.sections[ownerIdx]
        const copyXml = ctx.effective[ownerIdx]
        insertSectionBreakRef.current(
          type,
          afterBlockIndex,
          copyXml ? { sectPr: copyXml, sections: ctx.sections } : undefined,
        )
        if (!owner || !copyXml) return null
        // until the save re-reads the file, the new section is modelled here: it
        // owns the blocks up to the break (by docxIndex), the owner keeps the rest
        let lastDocx: number | null = null
        for (let i = Math.min(afterBlockIndex, pmDoc.childCount - 1); i >= 0; i--) {
          const di = pmDoc.child(i).attrs?.docxIndex as number | null | undefined
          if (di !== null && di !== undefined) {
            lastDocx = di
            break
          }
        }
        const created: SectionInfo = {
          ...owner,
          pendingBreak: true,
          sectPrXml: copyXml,
          lastBlockIndex: lastDocx ?? owner.firstBlockIndex - 1,
        }
        // the remainder starts with the chosen type; a pending owner's sectPr was
        // patched in place by insertSectionBreak, the others get it written on save
        const remainderXml = applySectionStartType(copyXml, type)
        const ownerNext: SectionInfo = {
          ...owner,
          firstBlockIndex: created.lastBlockIndex + 1,
          startType: type,
          ...(owner.pendingBreak ? { sectPrXml: remainderXml } : {}),
        }
        ctx.sections.splice(ownerIdx, 0, created)
        ctx.sections[ownerIdx + 1] = ownerNext
        ctx.effective.splice(ownerIdx, 0, copyXml)
        ctx.effective[ownerIdx + 1] = remainderXml
        // React batches these setters. A following page-setup call in the
        // same batch must start from the split model and shifted dirty lists.
        const base = layoutStateRef.current
        const dirty = base.sectionsDirty
        const markOwner = !owner.pendingBreak && ownerIdx < base.sections.length - 1
        const shift = (d: number[]) => d.map((i) => (i >= ownerIdx ? i + 1 : i))
        const snapshot = {
          ...base,
          sections: [...ctx.sections],
          sectionsDirty: shift(markOwner && !dirty.includes(ownerIdx) ? [...dirty, ownerIdx] : dirty),
          pgNumDirtySections: shift(base.pgNumDirtySections),
        }
        layoutStateRef.current = snapshot
        setSections(snapshot.sections)
        setSectionsDirty(snapshot.sectionsDirty)
        setPgNumDirtySections(snapshot.pgNumDirtySections)
        return null
      },
    }),
    [editor],
  )
  void [
    getQueueItem,
    queueAdd,
    queueUpdate,
    queueRemove,
    queueClear,
    queueConsume,
    queueFocus,
    stagePreset,
    aiCommentsAccess,
    aiNotesAccess,
    aiDocExtras,
    aiHfAccess,
    aiPageSetupAccess,
    settings,
    aiPreset,
    BLANK_BULLET_NUM_ID,
    BLANK_ORDERED_NUM_ID,
  ]

  // R8: keep the MCP bridge's view of the AI document stores current. Assigned
  // every render (no dep array) so a mid-session document switch replaces the
  // stores before the next bridge command can observe them.
  useEffect(() => {
    mcpAiAccessRef.current = {
      comments: aiCommentsAccess,
      notes: aiNotesAccess,
      hf: aiHfAccess,
      pageSetup: aiPageSetupAccess,
      extras: aiDocExtras,
    }
  })

  const ribbonActions = useStableCallbacks({
    allocateNumId: (kind: 'bullet' | 'ordered') => allocateListNumId(kind),
    createListDef: (levels: CustomNumberingLevel[]) => createCustomListDef(levels),
    onParagraphDialog: () => setShowParaDialog(true),
    onOpen: () => void openFile(),
    onSave: () => void save(false),
    onSaveAs: () => void save(true),
    onPrint: () => { if (doc) printDoc() },
    onToggleAi: () => setShowAi((v) => !v),
    onSection: (next: SectionSettings, index = activeSection) => {
      // Distances target the edited strip, even if the body caret is elsewhere.
      // The final section uses SaveOptions.section (also drives canvas geometry). Both paths
      // go through the history mirror: one Ctrl+Z entry per dialog apply.
      const base = layoutStateRef.current
      if (index < 0 || (base.sections.length && !base.sections[index])) return
      const last = base.sections.length <= 1 || index === base.sections.length - 1
      applyLayoutState({
        ...base,
        sections: base.sections.map((s, i) =>
          i === index ? { ...s, settings: next } : s,
        ),
        section: last ? next : base.section,
        sectionDirty: last ? true : base.sectionDirty,
        sectionsDirty: last
          ? base.sectionsDirty
          : base.sectionsDirty.includes(index)
            ? base.sectionsDirty
            : [...base.sectionsDirty, index],
      })
      if (!last) setStatus(t('appSectionSettingsApplied', { n: index + 1 }))
    },
    onInsertSectionBreak: (type: 'nextPage' | 'continuous' | 'evenPage' | 'oddPage') =>
      insertSectionBreak(type),
    onPageColor: (next: string | null) => {
      setPageColor(next)
      setPageColorDirty(true)
    },
    onWatermark: (next: string | null) => {
      setWatermark(next)
      setWatermarkDirty(true)
      setWatermarkStyle(null)
      setWatermarkPicture(null)
      setStatus(next ? t('appWatermarkSet', { text: next }) : t('appWatermarkRemoved'))
    },
    onThemeFonts: (fonts: ThemeFonts) => {
      setThemeFonts(fonts)
      setThemeFontsDirty(true)
      setStatus(t('appThemeFontsChanged'))
    },
    onThemeColors: (colors: ThemeColors) => {
      setThemeColors(colors)
      setThemeColorsDirty(true)
      setStatus(t('appThemeColorsApplied', { name: colors.name ?? '' }))
    },
    onInkTool: setInkTool,
    onInkPen: setInkPen,
    onInkHighlighter: setInkHighlighter,
    onInkClearAll: clearInks,
    onInsertNote: insertNote,
    onAddSource: (source: SourceInfo) => {
      setSources((prev) => [...prev, source])
      setSourcesDirty(true)
      setStatus(t('appSourceAdded', { title: source.title }))
    },
    headingPages,
    onZoom: setZoom,
    onZoomFit: zoomFit,
    onDarkPage: setDarkPage,
    onAiPreset: stagePreset,
    onHeader: (next: HeaderFooter) => {
      setHeader(next)
      setHeaderDirty(true)
    },
    onEditHeader: () => enterHfEdit('header'),
    onPageNumFormat: openPgNumModal,
    onInsertField: insertField,
    onTocSettings: () => setShowTocSettings(true),
    onFooter: (next: HeaderFooter) => {
      setFooter(next)
      setFooterDirty(true)
    },
    onEditFooter: () => enterHfEdit('footer'),
    onTitlePg: toggleTitlePg,
    onEvenOddHf: (on: boolean) => {
      setEvenOddHf(on)
      setEvenOddHfDirty(true)
      setHfView(on ? 'even' : 'default')
      setStatus(on ? t('appEvenOddOn') : t('appEvenOddOff'))
    },
    onShowMarks: setShowMarks,
    onTableSort: () => {
      if (!editor) return
      if (!findTableAtSelection(editor)) {
        setStatus(t('appSortNoTable'))
        return
      }
      setShowSortModal(true)
    },
    onShowRuler: setShowRuler,
    onShowNav: setShowNav,
    onToggleComments: () => setShowComments((v) => !v),
    onCommentsView: (mode: 'contextual' | 'list') => {
      // Word CMT-05:Contextual = 边距气泡(关面板);List = 列表面板(隐气泡)
      setCommentsView(mode)
      setShowComments(mode === 'list')
    },
    onReviewingPane: (mode: 'vertical' | 'horizontal' | null) => setReviewingPane(mode),
    onNewComment: startNewComment,
    onDeleteAllComments: deleteAllComments,
    onDeleteResolvedComments: () => deleteAllCommentsImpl(reviewCtxRef.current, true),
    onGotoComment: (dir: 1 | -1) => {
      if (editor) gotoComment(editor, dir, commentsLiveRef.current)
    },
    onTrackChanges: (on: boolean) => {
      if (!trackChangesForced && !isProtected && !docLoading) setTrackChanges(on)
    },
    onSpellcheck: setSpellcheck,
    onRevisionDisplay: setRevisionDisplay,
    onRevisionScope: (action: 'accept' | 'reject', scope: RevisionScope) => handleRevision(action, scope),
    onAcceptRevision: (all: boolean) => handleRevision('accept', all),
    onRejectRevision: (all: boolean) => handleRevision('reject', all),
    onGotoRevision: (dir: 1 | -1) => {
      if (!editor) return
      const filter = reviewCtxRef.current.revisionFilter
      if (!filter) return
      const side = storiesRef.current.filter(r => revisionShown(r, filter))
      if (!side.length) { gotoRevision(editor, dir, filter); return }
      const body = visibleRevisions(editor.state.doc, filter)
      const ordered = [...body, ...side]
      const current = selectedStory.current
      const pos = editor.state.selection.from
      const i = current ? ordered.indexOf(current) : body.findIndex(r => r.from === pos)
      const next = i >= 0 ? ordered[(i + dir + ordered.length) % ordered.length] :
        dir === 1 ? body.find(r => r.from > pos) ?? side[0] :
          [...body].reverse().find(r => r.from < pos) ?? side[side.length - 1]
      if ('story' in next) showStoryRevision(next as StoryRevision)
      else { selectedStory.current = null; showBodyRevision(editor, next) }
    },
    onProtectDoc: () => setProtectRef(getWritingRef(fileCtxRef.current)),
    onCompare: () => void compareWithFile(),
    onViewMode: setViewMode,
    onReadMode: changeReadMode,
    onFocusView: () => {
      // Hiding the ribbon would otherwise leave keyboard focus on the host body.
      if (embedded && editor && !editor.isDestroyed) editor.view.focus()
      toggleFocusView()
    },
    onShowGrid: setShowGrid,
    onSplitView: setSplitView,
    onPagePreview: () => setShowPagePreview(true),
  })

  const closeCommentsPanel = useCallback(() => {
    setShowComments(false)
    cancelNewComment()
  }, [cancelNewComment])

  const hasDoc = !!doc
  // Undo/redo availability: refreshed on every transaction so the QAT buttons grey out when empty
  const [histState, setHistState] = useState({ canUndo: false, canRedo: false })
  useEffect(() => {
    if (!editor) return
    const refresh = () =>
      setHistState({ canUndo: editor.can().undo(), canRedo: editor.can().redo() })
    refresh()
    editor.on('transaction', refresh)
    return () => {
      editor.off('transaction', refresh)
    }
  }, [editor])
  const quickActions = useMemo(
    () => (
      <>
        <button
          className="qa-btn"
          data-tip={t('appSaveShortcutTip')}
          aria-label={t('appSaveShortcutTip')}
          disabled={!hasDoc || !hasUnsavedChanges}
          onClick={() => void save(false)}
        >
          <IconSave size={16} />
        </button>
        <button
          className="qa-btn"
          data-tip={t('appUndo')}
          aria-label={t('appUndo')}
          disabled={!hasDoc || isProtected || readMode || docLoading || !histState.canUndo}
          onClick={() => editor?.chain().focus().undo().run()}
        >
          <IconUndo size={16} />
        </button>
        <button
          className="qa-btn"
          data-tip={t('appRedo')}
          aria-label={t('appRedo')}
          disabled={!hasDoc || isProtected || readMode || docLoading || !histState.canRedo}
          onClick={() => editor?.chain().focus().redo().run()}
        >
          <IconRedo size={16} />
        </button>
        <label className={`autosave-toggle ${autoSave ? 'on' : ''}`} data-tip={t('appAutoSaveTip')}>
          <span className="autosave-knob" />
          <span className="autosave-text">{t('appAutoSave')}</span>
          <input
            type="checkbox"
            checked={autoSave}
            onChange={(e) => setAutoSave(e.target.checked)}
          />
        </label>
        <span className="qa-sep" aria-hidden="true" />
      </>
    ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [hasDoc, hasUnsavedChanges, autoSave, editor, save, lang, histState, isProtected, readMode, docLoading],
  )

  // canvas geometry is anchored to the first section (stable across cursor moves);
  // sections with a different content width carry per-block width decorations
  // the shared paper must cover the widest section or its content lays out past
  // the paper edge onto the editor background (a white band down the right side);
  // narrower pages are centered on it (pageLeftPx) and paint their own sheets
  const paperW = canvasBox ? paperWidthPx(sections, canvasSection) : 0
  const pageLeftOf = (set: SectionSettings) => pageLeftPx(set, paperW)
  const mixedPaper =
    viewMode === 'print' && !readMode && sections.some((s) => pageLeftOf(s.settings) > 0.5)
  const { multipage, mpLayout, mpFrames, mpActiveIdx, mpSnap, onMpPick } = useMultipage(
    Boolean(doc && viewMode === 'print' && !readMode && !mixedPaper && multipageMode),
    editor, scrollContainerRef, scrollPosRef, paperW + markupExtra, canvasBox?.height ?? 0,
    zoom, doc, mpRevision, pageInfo.total,
  )
  mpCurrent.current = multipage ? mpActiveIdx + 1 : null
  useEffect(() => {
    if (multipage) setPageInfo((old) => old.current === mpActiveIdx + 1
      ? old : { ...old, current: mpActiveIdx + 1 })
  }, [multipage, mpActiveIdx])

  if (!editor) return null
  // the trailing footer strip belongs to the LAST page, which is always in the
  // last section; on differing-width docs the stylesheet centering (50% of the
  // first-section paper) puts it at the wrong x, so pin it to its own section
  const lastSection = sections[sections.length - 1]?.settings ?? section
  const lastBox = lastSection ? sectionPageBox(lastSection) : null
  // pin whenever the shared paper is wider than the footer's own section (a wider
  // middle section widens the paper too) or the strip width differs from the
  // first-section default
  const edgeFooterStyle =
    lastBox &&
    canvasBox &&
    (paperW - lastBox.width > 0.5 || Math.abs(lastBox.contentWidth - canvasBox.contentWidth) > 0.5)
      ? {
          width: `${lastBox.contentWidth}px`,
          left: `${pageLeftOf(lastSection!) + twipsToPx(lastSection!.marginLeft)}px`,
          transform: 'none',
          bottom: `${lastBox.footerDist}px`,
        }
      : undefined
  // symmetric pin for the leading header (it belongs to the first section): the
  // widened shared paper would otherwise re-center it at the wrong x
  const edgeHeaderStyle =
    canvasBox && canvasSection && paperW - canvasBox.width > 0.5
      ? {
          width: `${canvasBox.contentWidth}px`,
          left: `${pageLeftOf(canvasSection) + twipsToPx(canvasSection.marginLeft)}px`,
          transform: 'none',
        }
      : undefined
  const docZoomStyle = {
    zoom: zoom / 100,
    '--page-w': canvasBox ? `${paperW}px` : undefined,
    '--page-h': canvasBox ? `${canvasBox.height}px` : undefined,
    '--section-content-w': canvasBox ? `${canvasBox.contentWidth}px` : undefined,
    '--page-mt': canvasSection ? `${canvasTop}px` : undefined,
    '--page-mb': canvasSection ? `${canvasBottom}px` : undefined,
    '--page-ml': canvasSection ? `${twipsToPx(canvasSection.marginLeft)}px` : undefined,
    '--page-mr': canvasSection ? `${twipsToPx(canvasSection.marginRight)}px` : undefined,
    '--page-pad': canvasSection
      ? `${canvasTop}px ${twipsToPx(canvasSection.marginRight)}px ${canvasBottom}px ${twipsToPx(canvasSection.marginLeft)}px`
      : undefined,
    '--header-dist': canvasBox ? `${canvasBox.headerDist}px` : undefined,
    '--footer-dist': lastBox ? `${lastBox.footerDist}px` : undefined,
    '--page-bg': pageColor ? `#${pageColor}` : undefined,
    '--page-cols': colFlow && viewMode === 'print' ? colFlow.cols : undefined,
    // end-of-document footnote area sits on the last page's sheet
    '--last-page-w': mixedPaper && lastBox ? `${lastBox.width}px` : undefined,
    '--last-page-x': mixedPaper && lastSection ? `${pageLeftOf(lastSection)}px` : undefined,
  } as CSSProperties

  useEffect(() => {
    if (!editor || editor.isDestroyed) return
    editor.view.dispatch(
      editor.state.tr
        .setMeta(formattingMarksPluginKey, {
          // Draft shows every break as a labelled rule, marks on or off
          on: showMarks || viewMode === 'draft',
          breaks: sectionBreakMap(sections),
        })
        .setMeta('addToHistory', false),
    )
  }, [editor, showMarks, viewMode, sections, lang])

  // page-dark: dark paper + remapped colors (styles.css @media screen block); a
  // document with its own page color keeps it, Word-style. workspace-dark: the
  // gray canvas band around the dark paper when the chrome itself is light.
  const workspaceClass = [
    'workspace',
    darkPage && !pageColor ? 'page-dark' : '',
    darkPage && !themeDark ? 'workspace-dark' : '',
  ]
    .filter(Boolean)
    .join(' ')

  const rulerSection = sections[activeSection]?.settings ?? section
  const rulersShown = !!doc && showRuler && !readMode && !multipage
  const vRulerShown = rulersShown && viewMode === 'print'
  const canUseRulers = () => !!editor?.isEditable && !docLoading &&
    fileCtxRef.current.doc === doc && !isProtected && !readMode
  const docZoomClass = [
    'doc-zoom',
    multipage ? 'multipage' : '',
    showMarks ? 'show-marks' : '',
    `view-${viewMode}`,
    showGrid ? 'show-grid' : '',
  ].join(' ')

  return (
    <div
      data-balloons={balloons ?? undefined}
      className={`app ${readMode ? 'read-mode' : ''}${focusMode ? ' focus-mode' : ''}${revisionDisplay !== 'all' ? ` rev-display-${revisionDisplay}` : ''}${balloons === 'revisions' ? ' rev-balloon' : ''}`}
      onPointerDownCapture={(event) => {
        rememberSelection(event.target)
        // Moving focus onto a preset button can relocate Chromium's native
        // selection while the editor adds its inactive range decoration.
        if (event.button === 0 && event.pointerType === 'mouse' &&
            event.target instanceof Element && event.target.closest('.ai-entry') &&
            editor.view.hasFocus() && !editor.state.selection.empty) event.preventDefault()
      }}
      onKeyDownCapture={(event) => {
        if (event.key === 'Enter' || event.key === ' ') rememberSelection(event.target)
      }}
    >
      {docCss && <style data-doc-css="">{docCss}</style>}
      {doc && liveDocCjk != null && (
        <style data-doc-css="">{`.doc-page { --doc-line-factor:${docLineFactor(doc.parsed, liveDocCjk)} }`}</style>
      )}
      {doc && (gridPitchPt ?? mixedGridPitchPt) != null && (
        // typed w:docGrid: line-height round(up) expressions snap to this pitch
        <style>{`.doc-page { --doc-grid-pitch:${gridPitchPt ?? mixedGridPitchPt}pt }`}</style>
      )}
      {doc && revisionFilterCss && <style>{revisionFilterCss}</style>}
      {doc && charSpacePt != null && (
        // w:docGrid charSpace: every character advances natural width + this delta
        <style>{`.doc-page { --doc-char-space:${Math.round(charSpacePt * 10000) / 10000}pt${
          balancedGrid
            ? `; --doc-char-space-sb:${Math.round(singleByteCharSpacePt(charSpacePt, true) * 10000) / 10000}pt`
            : ''
        } }`}</style>
      )}
      {doc && charCellPt != null && (
        <style>{`.doc-page { --doc-char-snap:${charCellSpacingCss(charCellPt)} }`}</style>
      )}
      {doc && gridMovesRightIndent && (
        <style data-grid-right-indent="">
          {(rightIndentPt != null ? `.doc-page { --doc-rind-sect:${rightIndentPt}pt } ` : '') +
            '.doc-page > :is(p,h1,h2,h3,h4,h5,h6,.doc-li,.doc-li-stray):not([style*="margin-inline-end"]) { margin-inline-end:calc(var(--pind-e,0pt) + var(--doc-rind-sect,0pt)) !important }'}
        </style>
      )}
      {doc && usesGridRuns && (
        // snapToChars: a full-width character takes whole cells and sits centred in them
        <style>{`.doc-page .doc-grid-full:not(.doc-east-asian-halfwidth, [style*='letter-spacing'] .doc-grid-full, .doc-off-grid .doc-grid-full, .page-gap-hf *) { letter-spacing: var(--doc-char-snap, var(--doc-char-space, normal)); position: relative; inset-inline-start: calc(var(--doc-char-snap, 0px) / 2) }`}</style>
      )}
      {doc && section && (
        // over-wide tables may spill into the margins (Word/LO), capped at the paper edge
        <style>{`.doc-page { --doc-margin-left:${twipsToPx(section.marginLeft)}px; --doc-margin-right:${twipsToPx(section.marginRight)}px; --doc-margin-top:${twipsToPx((canvasSection ?? section).marginTop)}px }`}</style>
      )}
      {/* Theme CSS comes from live state, so a Design ▸ Themes/Fonts/Colors pick shows
          on the page immediately instead of only in the saved file */}
      {doc && (
        <style data-doc-css="">
          {docThemeCss(themeFonts, themeColors, !!docBodyFont(doc.parsed))}
        </style>
      )}
      {colFlow && viewMode === 'print' && (
        // columns (sectPr w:cols): column gap follows the document's w:space; measuring-columns
        // is the single-flow measuring state (columns removed, content-box width = column width,
        // toggled instantaneously for measurement, invisible).
        // .doc-page is border-box, so the measured width must add back the left/right margin padding
        <style>{`.editor-scroll .doc-page { column-count: ${colFlow.cols}; column-gap: ${colFlow.gapPx}px; column-fill: balance; }
.editor-scroll .doc-page.measuring-columns { column-count: auto; width: ${colFlow.colWidthPx + twipsToPx(canvasSection?.marginLeft ?? section?.marginLeft ?? 0) + twipsToPx(canvasSection?.marginRight ?? section?.marginRight ?? 0)}px; }`}</style>
      )}
      <Ribbon
        actionsRef={ribbonActionsRef}
        quickActions={quickActions}
        editor={editor}
        formatState={formatState}
        hasDoc={!!doc}
        blocks={doc?.parsed.blocks ?? EMPTY_BLOCKS}
        styles={ribbonStyles}
        docDefaults={doc?.parsed.docDefaults}
        section={sections[activeSection]?.settings ?? section}
        activeSection={sections.length > 1 ? activeSection : null}
        pageColor={pageColor}
        watermark={watermark}
        themeFonts={themeFonts}
        themeColors={themeColors}
        inkTool={inkTool}
        inkPen={inkPen}
        inkHighlighter={inkHighlighter}
        inkCount={inkAnnotations.length}
        sources={sources}
        zoteroNoteFields={
          footnotes.some((note) => note.zoteroField) || endnotes.some((note) => note.zoteroField)
        }
        zoom={Math.round(zoom)}
        darkPage={darkPage}
        tabRequest={ribbonTabRequest}
        header={header}
        footer={footer}
        titlePg={titlePg}
        evenOddHf={evenOddHf}
        showMarks={showMarks}
        showRuler={showRuler}
        showNav={showNav}
        showComments={showComments}
        commentCount={comments.length}
        commentsView={commentsView}
        resolvedCommentCount={comments.filter(c => c.done && !c.parentId).length}
        reviewingPane={reviewingPane}
        openCommentCount={comments.filter((c) => !c.parentId && c.done !== true).length}
        canComment={!editor.state.selection.empty || wordRangeAtCaret(editor) !== null}
        trackChanges={trackChanges}
        spellcheck={spellcheck}
        revisionDisplay={revisionDisplay}
        balloonMode={balloonMode}
        onBalloonMode={setBalloonMode}
        revisionCount={revisionCount + stories.length}
        markupFilter={markupFilter}
        onToggleMarkupFilter={key => setMarkupFilter(prev => ({ ...prev, [key]: !prev[key] }))}
        revisionAuthors={revisionAuthors}
        revisionAuthorFilter={revAuthorFilter}
        onToggleRevisionAuthor={toggleRevAuthor}
        isProtected={isProtected}
        commentsAllowed={commentsAllowed}
        trackChangesForced={trackChangesForced}
        protectActive={
          isProtected || trackChangesForced || (doc?.encrypted ?? false) || !!writeProtection?.hash
        }
        filePath={doc?.filePath ?? null}
        viewMode={viewMode}
        readMode={readMode}
        showGrid={showGrid}
        splitView={splitView}
        activeHfEditing={activeHfEditing}
        hfPosition={activeHfEditing ? {
          index: hfDistanceSection,
          settings: sections[hfDistanceSection]?.settings ?? section,
        } : undefined}
        hfEd={activeHfEditing ? hfFormatEditor : null}
        onCloseHf={() => {
          // 统一退出路径:结束会话(提交文本+复位模式),状态兜底再压一次 false
          exitAllHfEditing()
          setActiveHfEditing(false)
        }}
        {...ribbonActions}
      />

      <div className="app-main" ref={mainRef}>
        {doc && editor && (
          <DocsQueueDock
            storyRevisions={stories}
            showStoryRevision={showStoryRevision}
            key={aiPanelKey}
            editor={editor}
            open={showAi}
            onOpen={setShowAi}
            items={editQueue}
            onEditInstruction={queueUpdate}
            onRemove={queueRemove}
            onDiscardAll={queueClear}
            onFocus={queueFocus}
            preset={aiPreset}
            locked={isProtected || trackChangesForced || readMode || docLoading}
            tracking={trackChanges}
            setTracking={setTrackChanges}
            count={revisionCount}
            applyAll={(action) => {
              if (!isProtected && !trackChangesForced && !readMode && !docLoading)
                handleRevision(action, true)
            }}
          />
        )}
        <div className={`app-content${activeHfEditing ? ' doc-mode-hf-active' : ''}`}>
          <div className={workspaceClass}>
            {doc && showFind && (
              <FindPanel
                editor={editor}
                onClose={() => {
                  const original = getWritingRef(fileCtxRef.current)
                  const focus = document.activeElement
                  setShowFind(false)
                  if (focus?.closest('.find-panel')) requestAnimationFrame(() => {
                    const current = getWritingRef(fileCtxRef.current)
                    if (document.hasFocus() && !editor.isDestroyed && editor.view.dom.isConnected &&
                        document.activeElement === document.body && original && current &&
                        original.docId === current.docId && original.generation === current.generation)
                      editor.view.focus()
                  })
                  // else the next plain ⌘F remount would still see a truthy nonce
                  // and land focus on the replace field
                  setFindFocusReplace(0)
                }}
                focusFindNonce={findFocusInput}
                focusReplaceNonce={findFocusReplace}
              />
            )}
            {doc && showNav && (
              <NavPane key={`nav-${aiPanelKey}`} editor={editor} doc={editor.state.doc} onClose={closeNav}
                zoom={zoom / 100} currentPage={pageInfo.current} />
            )}
            {doc && !readMode && !isProtected && !docLoading && (
              <AiAskPopover
                key={aiPanelKey}
                editor={editor}
                queueFull={editQueue.length >= EDIT_QUEUE_MAX}
                getItem={getQueueItem}
                onQueueAdd={queueAdd}
                onQueueUpdate={queueUpdate}
                onQueueRemove={queueRemove}
              />
            )}
            {doc && <PasteOptionsChip editor={editor} />}
            <div
              className={vRulerShown ? 'editor-area with-rulers' : 'editor-area'}
              style={
                vRulerShown
                  ? ({ '--vruler-w': `${vrulerBarWidth(zoom / 100)}px` } as CSSProperties)
                  : undefined
              }
            >
              {rulersShown && rulerSection && (
                <RulerBar
                  editor={editor}
                  zoom={zoom / 100}
                  pageWidthPx={(rulerDims(rulerSection).pageWidth / 1440) * 96}
                >
                  <Ruler
                    section={rulerSection}
                    editor={editor}
                    onTabStopsChange={(stops) => {
                      if (!editor || !canUseRulers()) return
                      setParaAttrs(editor, { tabStops: stops ? JSON.stringify(stops) : null })
                    }}
                    onIndentsChange={(attrs) => {
                      if (editor && canUseRulers()) setParaAttrs(editor, { ...attrs })
                    }}
                    onMarginsChange={({ left, right }) => {
                      if (!canUseRulers()) return
                      const sec = rulerSection
                      ribbonActions.onSection({
                        ...sec,
                        marginLeft: left,
                        marginRight: right,
                      })
                    }}
                  />
                </RulerBar>
              )}
              {vRulerShown && rulerSection && (
                <VRuler
                  section={rulerSection}
                  editor={editor}
                  zoom={zoom / 100}
                  top={rulerBarHeight(zoom / 100)}
                  onMarginsChange={({ top, bottom }) => {
                    if (!canUseRulers()) return
                    const sec = rulerSection
                    ribbonActions.onSection({ ...sec, marginTop: top, marginBottom: bottom })
                  }}
                />
              )}
              <main
                className={imageDragOver ? 'editor-scroll image-drop-target' : 'editor-scroll'}
                ref={scrollContainerRef}
                onScroll={(e) => {
                  scrollPosRef.current = {
                    left: e.currentTarget.scrollLeft,
                    top: e.currentTarget.scrollTop,
                  }
                }}
                onDragOver={(e) => {
                  if (!editor?.isEditable || !isImageFileDrag(e.dataTransfer)) return
                  e.preventDefault()
                  if (!imageDragOver) setImageDragOver(true)
                }}
                onDragLeave={(e) => {
                  const next = e.relatedTarget as Node | null
                  if (!next || !e.currentTarget.contains(next)) setImageDragOver(false)
                }}
                onDrop={(e) => {
                  setImageDragOver(false)
                  const files = imageFilesFromDataTransfer(e.dataTransfer)
                  if (files.length === 0) return
                  // a drop the editor's own handler did not take (read-only
                  // islands, the page margin) still must not navigate the window
                  const handledByEditor = e.isDefaultPrevented()
                  e.preventDefault()
                  if (handledByEditor || !editor) return
                  if (editor.view.dom.contains(e.target as Node)) {
                    insertImageFilesAtCoords(editor, files, { left: e.clientX, top: e.clientY })
                  }
                }}
              >
                {doc && viewMode === 'draft' && (
                  <div className="draft-breaks" aria-hidden="true" ref={draftBreaksRef} />
                )}
                {doc ? (
                  <div
                    className={docZoomClass}
                    onClick={onDocClick}
                    onContextMenu={onDocContextMenu}
                    onDoubleClick={onDocDoubleClick}
                    style={
                      multipage && mpLayout
                        ? { ...docZoomStyle, width: mpLayout.width, height: mpLayout.height }
                        : docZoomStyle
                    }
                  >
                    <div
                      className="doc-live"
                      style={
                        multipage && mpLayout
                          ? {
                              left: mpLayout.slots[mpActiveIdx].left,
                              top: mpLayout.slots[mpActiveIdx].top,
                              width: mpLayout.slots[mpActiveIdx].width,
                              height: mpLayout.slots[mpActiveIdx].height,
                            }
                          : undefined
                      }
                    >
                      <div
                        className={mixedPaper ? 'page-wrap paper-mixed' : 'page-wrap'}
                        style={
                          multipage
                            ? {
                                marginTop: -mpFrames[mpActiveIdx].top,
                                clipPath: `inset(${mpFrames[mpActiveIdx].top}px 0 calc(100% - ${mpFrames[mpActiveIdx].bottom}px) 0)`,
                              }
                            : undefined
                        }
                        onDoubleClick={(e) => {
                        if (activeHfEditing) {
                          const target = e.target as HTMLElement
                          if (!target.closest('.page-hf-editing') && !target.closest('.page-hf-section-tag')) {
                            e.stopPropagation()
                            e.preventDefault()
                            // 冗余兜底:正常路径第一次 mousedown 已退出(HF-04)
                            exitAllHfEditing()
                            setActiveHfEditing(false)
                          }
                        }
                      }}
                    >
                      {watermark && watermarkDirty && (
                        <div className="page-watermark" aria-hidden="true">
                          {watermark}
                        </div>
                      )}
                      {!readMode && (
                        <div
                          className={`hf-variant-chips${titlePg || evenOddHf ? '' : ' hf-chips-idle'}`}
                        >
                          {/* Always-available entry point: the ribbon checkbox alone was
                          undiscoverable while editing the header, so the toggle also lives here
                          (revealed on header hover until enabled) */}
                          <button
                            className={`hf-first-toggle${titlePg ? ' on' : ''}`}
                            data-tip={t('ribbonDiffFirstPageTip')}
                            onClick={() => toggleTitlePg(!titlePg)}
                          >
                            {titlePg ? '✓ ' : ''}
                            {t('ribbonDiffFirstPage')}
                          </button>
                          {titlePg && (
                            <button
                              className={headerAreaView === 'first' ? 'on' : ''}
                              onClick={() => setHfView('first')}
                            >
                              {t('appFirstPage')}
                            </button>
                          )}
                          {(titlePg || evenOddHf) && (
                            <button
                              className={headerAreaView === 'default' ? 'on' : ''}
                              onClick={() => setHfView('default')}
                            >
                              {evenOddHf ? t('appOddPage') : t('appDefaultPage')}
                            </button>
                          )}
                          {evenOddHf && (
                            <button
                              className={headerAreaView === 'even' ? 'on' : ''}
                              onClick={() => setHfView('even')}
                            >
                              {t('appEvenPage')}
                            </button>
                          )}
                        </div>
                      )}
                      {/* Boolean(): a trailing 0 (empty non-floating image list) must not render as a literal "0" text node */}
                      {Boolean(
                        multiHf ||
                        (hfViewTouched && effHfView !== 'default') ||
                        hfHasVisibleContent(shownHeader, hfImagesOf('header')) ||
                        hfForceShow === 'header',
                      ) && (
                        <HeaderFooterArea
                          kind="header"
                          value={shownHeader ?? { text: '' }}
                          images={hfImagesOf('header')}
                          readOnly={isProtected || readMode}
                          onCommit={(next) => commitHf('header', next, headerAreaView, 0)}
                          pageTotal={pageInfo.total}
                          pageNoNum={1}
                          resolveStyleRef={edgeStyleRefResolver}
                          style={edgeHeaderStyle}
                          boxGeom={
                            canvasSection && canvasBox
                              ? {
                                  ...hfStripGeom(canvasSection),
                                  stripLeft: edgeHeaderStyle
                                    ? twipsToPx(canvasSection.marginLeft)
                                    : (paperW - canvasBox.contentWidth) / 2,
                                }
                              : undefined
                          }
                        />
                      )}
                      <EditorContent editor={editor} />
                      {/* footnotes already shown per page in page gaps aren't repeated at the end (last page's footnotes still live here) */}
                      <PageFootnotes
                        notes={footnotes}
                        skipIds={gapNoteIds}
                        markerOf={(n, i) => liveNotes.marker('footnote', n.id,
                          pageNoteNumbers.get(n.id) ?? noteNo('footnote', n.id, i))}
                        onEdit={(id) => editNote('footnote', id)}
                        onDelete={(id) => deleteNote('footnote', id)}
                      />
                      <PageEndnotes
                        notes={tailEndnotes}
                        top={endnotesAreaTop}
                        markerOf={(n, i) => endnoteItems[i]?.marker ??
                          liveNotes.marker('endnote', n.id, noteNo('endnote', n.id, i))}
                        onEdit={(id) => editNote('endnote', id)}
                        onDelete={(id) => deleteNote('endnote', id)}
                      />
                      {Boolean(
                        multiHf ||
                        (hfViewTouched && effHfView !== 'default') ||
                        hfHasVisibleContent(shownFooter, hfImagesOf('footer')) ||
                        hfForceShow === 'footer',
                      ) && (
                        <HeaderFooterArea
                          kind="footer"
                          sectionIndex={lastHfSection}
                          value={shownFooter ?? { text: '' }}
                          images={hfImagesOf('footer')}
                          readOnly={isProtected || readMode}
                          onCommit={(next) => commitHf('footer', next, footerAreaView, lastHfSection)}
                          pageNo={lastPageNo?.text ?? pageInfo.total}
                          pageNoNum={pageInfo.total}
                          pageTotal={pageInfo.total}
                          resolveStyleRef={edgeStyleRefResolver}
                          style={edgeFooterStyle}
                          boxGeom={
                            lastSection && lastBox
                              ? {
                                  ...hfStripGeom(lastSection),
                                  stripLeft: edgeFooterStyle
                                    ? twipsToPx(lastSection.marginLeft)
                                    : (paperW - lastBox.contentWidth) / 2,
                                }
                              : undefined
                          }
                        />
                      )}
                      {(inkAnnotations.length > 0 || inkTool !== 'select') && !readMode && (
                        <InkOverlay
                          tool={isProtected ? 'select' : inkTool}
                          color={inkTool === 'highlighter' ? inkHighlighter.color : inkPen.color}
                          width={inkTool === 'highlighter' ? inkHighlighter.width : inkPen.width}
                          zoom={zoom}
                          annotations={inkAnnotations}
                          onAdd={addInk}
                          onRemove={removeInks}
                        />
                      )}
                      </div>
                    </div>
                    {multipage && mpLayout && (
                      <MultipageGrid
                        frames={mpFrames}
                        layout={mpLayout}
                        active={mpActiveIdx}
                        snap={mpSnap}
                        scroller={scrollContainerRef.current}
                        onPick={onMpPick}
                      />
                    )}
                  </div>
                ) : (
                  <div className="start-screen start-booting">{t('appStartOpening')}</div>
                )}
              </main>
              {doc && splitView && (
                <div className="split-pane">
                  <div className="split-pane-bar">
                    <span>{t('appSplitPaneLabel')}</span>
                    <button
                      className="split-pane-close"
                      data-tip={t('appRemoveSplit')}
                      aria-label={t('appRemoveSplit')}
                      onClick={() => setSplitView(false)}
                    >
                      ×
                    </button>
                  </div>
                  <div className="split-pane-scroll">
                    <div className={docZoomClass.replace(' multipage', '')} style={docZoomStyle}>
                      <div className="page-wrap">
                        <div
                          className="doc-page ProseMirror split-doc"
                          dangerouslySetInnerHTML={{ __html: splitHtml }}
                        />
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>
            {readMode && (
              <button className="read-exit" onClick={() => void changeReadMode(false)}>
                {t('appExitReadMode')}
              </button>
            )}
            {doc && showComments && (
              <CommentsPanel
                key={aiPanelKey}
                editor={editor}
                comments={comments}
                docNode={editor.state.doc}
                composing={commentComposing}
                onSubmitNew={submitNewComment}
                onReply={replyToComment}
                onEdit={editComment}
                onResolve={resolveComment}
                onCancelNew={cancelNewComment}
                onDelete={deleteComment}
                onClose={closeCommentsPanel}
              />
            )}
            {doc && reviewingPane && editor && (
              <ReviewingPane
                storyRevisions={stories}
                showStoryRevision={showStoryRevision}
                revisionFilter={revisionFilter}
                editor={editor}
                comments={comments}
                placement={reviewingPane}
                onClose={() => setReviewingPane(null)}
              />
            )}
            {doc && compareResult && (
              <ComparePanel
                otherName={compareResult.otherName}
                entries={compareResult.entries}
                onExport={() => void exportCompareDocx()}
                onClose={() => setCompareResult(null)}
              />
            )}
          </div>

          <footer className="status-bar">
            <div className="status-left">
              {captureOwner && window.desktop?.docxWriting && <>
                <button className="status-item status-wordcount" data-writing-menu="file" aria-haspopup="menu"
                  onClick={() => void showFileMenu('file')}>文件</button>
                <button className="status-item status-wordcount" data-writing-menu="edit" aria-haspopup="menu"
                  disabled={!doc} onClick={() => void showFileMenu('edit')}>编辑</button>
              </>}
              {doc && (
                <>
                  <span className="status-item">
                    {t('appPageOf', { current: pageInfo.current, total: pageInfo.total })}
                  </span>
                  <button
                    className="status-item status-wordcount"
                    data-tip={t('appWordCountTitle')}
                    onClick={openStats}
                  >
                    {selectionWordCount > 0
                      ? t('appWordCountSelection', { selected: selectionWordCount, total: wordCount })
                      : t('appWordCountN', { n: wordCount })}
                  </button>
                </>
              )}
              {!doc && t('appReady')}
              {!tornDown && (status || hasUnsavedChanges) && (
                <span className="status-msg" role="status"> — {saveIncompleteRef.current
                  ? pendingMessage
                  : hasUnsavedChanges
                    ? (lang.startsWith('zh') ? '有未保存的修改' : 'Unsaved changes')
                    : status}</span>
              )}
            </div>
            <div className="status-right">
              <button
                className="zoom-btn"
                onClick={() => setZoom((z) => clampDocsZoom(Math.round(z) - 10))}
              >
                −
              </button>
              <input
                className="zoom-slider"
                type="range"
                min={DOCS_ZOOM_MIN}
                max={DOCS_ZOOM_MAX}
                step={10}
                value={Math.round(zoom)}
                onChange={(e) => setZoom(Number(e.target.value))}
              />
              <button
                className="zoom-btn"
                onClick={() => setZoom((z) => clampDocsZoom(Math.round(z) + 10))}
              >
                +
              </button>
              <span className="zoom-value">{Math.round(zoom)}%</span>
            </div>
          </footer>
        </div>
      </div>

      {showTocSettings && editor && doc && (
        <TocSettings editor={editor} blocks={doc.parsed.blocks} headingPages={headingPages}
          onClose={() => setShowTocSettings(false)} />
      )}
      {showShortcuts && <ShortcutsDialog onClose={() => setShowShortcuts(false)} />}
      {showLinkModal && <LinkInsertModal editor={editor} onClose={() => setShowLinkModal(false)} />}
      {showTableModal && (
        <TableInsertModal editor={editor} onClose={() => setShowTableModal(false)} />
      )}
      {showSortModal && editor && (
        <TableSortModal editor={editor} onClose={() => setShowSortModal(false)} />
      )}
      {showEquationModal && editor && (
        <EquationModal editor={editor} onClose={() => setShowEquationModal(false)} />
      )}
      {eqEditTarget && editor && (
        <EquationModal
          editor={editor}
          editTarget={eqEditTarget}
          onClose={() => setEqEditTarget(null)}
        />
      )}

      {doc && editor && !readMode && !isProtected && <ImageWrapPopover editor={editor} />}
      {doc && ctxMenu && (
        <EditorContextMenu
          section={sections[activeSection]?.settings ?? section}
          revisions={reviewMenu}
          editor={editor}
          menu={ctxMenu}
          onClose={() => setCtxMenu(null)}
          onFontDialog={() => setShowFontDialog(true)}
          onParagraphDialog={() => setShowParaDialog(true)}
          onLink={() => setShowLinkModal(true)}
          onNewComment={startNewComment}
          onViewImage={setViewImage}
          onSaveImageAs={saveImageAs}
          onAiPreset={stagePreset}
          onRestartNumbering={restartNumbering}
          onContinueNumbering={continueNumbering}
          onUpdateFields={updateFields}
          onUpdateToc={
            isProtected || readMode || trackChangesForced || docLoading
              ? undefined
              : (at) => updateTocField(editor, doc.parsed.blocks, headingPages, at)
          }
        />
      )}
      {viewImage && (
        <ImageViewer
          src={viewImage}
          labels={{
            zoomIn: t('ribbonZoomIn'),
            zoomOut: t('ribbonZoomOut'),
            actualSize: t('appImgActualSize'),
            fitToWindow: t('appImgFitWindow'),
            save: t('appSaveImageAs'),
            close: t('appCloseEsc'),
          }}
          onClose={() => setViewImage(null)}
          onSave={() => saveImageAs(viewImage)}
        />
      )}
      {doc && editor && !isProtected && !readMode && !docLoading && !trackChangesForced && (
        <TocEntryController editor={editor} />
      )}
      {doc && showFontDialog && (
        <FontDialog editor={editor} onClose={() => setShowFontDialog(false)} />
      )}
      {doc && showParaDialog && (
        <ParagraphDialog editor={editor} onClose={() => setShowParaDialog(false)} />
      )}

      {doc && notePrompt && (
        <PromptModal
          title={
            notePrompt.id !== undefined
              ? notePrompt.kind === 'footnote'
                ? t('appEditFootnote')
                : t('appEditEndnote')
              : notePrompt.kind === 'footnote'
                ? t('appInsertFootnote')
                : t('appInsertEndnote')
          }
          placeholder={
            notePrompt.kind === 'footnote'
              ? t('appFootnotePlaceholder')
              : t('appEndnotePlaceholder')
          }
          initial={
            notePrompt.id !== undefined
              ? ((notePrompt.kind === 'footnote' ? footnotes : endnotes).find(
                  (n) => n.id === notePrompt.id,
                )?.text ?? '')
              : ''
          }
          multiline
          onSubmit={submitNote}
          onClose={() => setNotePrompt(null)}
        />
      )}

      {doc && showPagePreview && section && (
        <PaginationPreview
          section={section}
          canvasTop={canvasTop}
          sections={sections}
          delSectBreaks={delSectBreaks}
          hfPhantom={hfPhantom}
          hfParts={doc.parsed.hfParts ?? {}}
          colFlow={viewMode === 'print' ? colFlow : null}
          colMode={viewMode === 'print' ? colMode : 'none'}
          hf={{
            header,
            footer,
            ...hfVariants,
            titlePg,
            evenOddHf,
            images: {
              header: doc.parsed.headerImages ?? undefined,
              footer: doc.parsed.footerImages ?? undefined,
              headerFirst: doc.parsed.headerFirst?.images,
              footerFirst: doc.parsed.footerFirst?.images,
              headerEven: doc.parsed.headerEven?.images,
              footerEven: doc.parsed.footerEven?.images,
            },
          }}
          watermark={watermark}
          watermarkDirty={watermarkDirty}
          watermarkPicture={pendingWatermarkImage}
          blockMetaOf={blockMetaOf}
          pageFootnotesOf={pageFootnotesOf}
          noteSeparators={noteSeparators}
          footnotesBeneathText={doc.parsed.footnoteProps?.pos === 'beneathText'}
          endnoteItems={endnoteItems}
          sectionHfOverride={sectionHfOverride}
          comments={comments}
          anchorBlocks={doc.parsed.blocks}
          revisionView={balloons === 'revisions' ? editor?.view : null}
          styleRefResolver={edgeStyleRefResolver}
          clearPageGaps={() => {
            // column-layout decorations stay: the preview measures with the block widths
            // (line boxes must keep column wrapping); transforms are neutralized by its
            // measuring-columns state. Row-fill heights stay too: a split declared-height
            // row keeps its stretched height as real layout for the preview measure.
            if (editor) setPageGaps(editor.view, [])
            const wrap = document.querySelector('.editor-scroll .page-wrap')
            if (wrap) {
              syncCutOverlays(wrap as HTMLElement, [], 1)
              syncPageBorders(wrap as HTMLElement, null, 1)
              syncColumnRules(wrap as HTMLElement, wrap as HTMLElement, [], [], 1)
              syncLineNumbers(wrap as HTMLElement, wrap as HTMLElement, [], [], 1)
              syncPageSheets(wrap as HTMLElement, 1, null)
              clearMarginAnnotations(wrap as HTMLElement)
              clearFloatShifts(wrap as HTMLElement)
            }
          }}
          onExportPdf={() => void exportPdf()}
          onClose={() => setShowPagePreview(false)}
          suppressEscape={showPrintDialog}
        />
      )}

      {doc && showPrintDialog && <PrintDialog onClose={closePrintDialog} setStatus={setStatus} />}

      {stats && <WordCountDialog stats={stats} footnotes={footnotes} endnotes={endnotes} onClose={() => setStats(null)} />}

      {filePrompt && (
        <dialog className="modal dw-document-action" aria-labelledby="dw-doc-title"
          ref={el => { if (el && !el.open) el.showModal() }} onCancel={() => setFilePrompt(null)}>
          <form onSubmit={e => { e.preventDefault(); void finishFilePrompt(filePrompt) }}>
            <h3 id="dw-doc-title">{{rename:'重命名', properties:'文档属性', reduce:'减小文件大小'}[filePrompt.kind]}</h3>
            {filePrompt.kind === 'properties' && <p>作者　{doc?.parsed.properties.core.creator || '—'}</p>}
            {(filePrompt.kind === 'rename' || filePrompt.kind === 'properties') &&
              <label>{filePrompt.kind === 'rename' ? '文件名（含 .docx）' : '标题'}
                <input autoFocus value={filePrompt.value} readOnly={fileCtxRef.current.writingReadOnly || isProtected}
                  onChange={e => setFilePrompt({ ...filePrompt, value:e.target.value })} />
              </label>}
            {filePrompt.kind === 'reduce' && (filePrompt.plan ? <>
              <p>选择要处理的图片，保留 {filePrompt.plan.kept.length} 个不适用的部件。</p>
              {filePrompt.plan.targets.map(x => <label key={x.partPath} style={{display:'block'}}>
                <input type="checkbox" checked={filePrompt.parts.includes(x.partPath)}
                  disabled={!x.data || x.mime === 'image/tiff'}
                  onChange={e => setFilePrompt({ ...filePrompt, parts:e.target.checked ?
                    [...filePrompt.parts, x.partPath] : filePrompt.parts.filter(k => k !== x.partPath) })} />
                {x.partPath}</label>)}
            </> : <>
              <label>分辨率 <select value={filePrompt.ppi ?? 0} onChange={e => setFilePrompt({ ...filePrompt,
                ppi:REDUCE_PPI.find(n => n === Number(e.target.value)) ?? null })}>
                {REDUCE_PPI.map(n => <option key={n} value={n}>{n} ppi</option>)}
                <option value={0}>原始分辨率</option>
              </select></label>
              <label><input type="checkbox" checked={filePrompt.crop}
                onChange={e => setFilePrompt({ ...filePrompt, crop:e.target.checked })}/>删除裁剪区域</label>
            </>)}
            <div className="modal-actions">
              <button type="button" onClick={() => setFilePrompt(null)}>取消</button>
              <button className="btn-primary" disabled={!!filePrompt.plan && !filePrompt.parts.length}>
                {filePrompt.kind === 'reduce' ? filePrompt.plan ? '应用' : '预览' : '确定'}
              </button>
            </div>
          </form>
        </dialog>
      )}

      {recovery && doc && (
        <dialog className="modal" aria-label="恢复文档" ref={el => { if (el && !el.open) el.showModal() }}
          onCancel={() => setRecovery(null)}>
          <h3>发现恢复副本</h3>
          <p>{doc.filePath}</p>
          {recovery.updatedAt !== undefined && Number.isFinite(recovery.updatedAt) &&
            <p>{new Date(recovery.updatedAt).toLocaleString()}</p>}
          {recovery.conflict && <p>磁盘文件已经更改，请将恢复内容另存为新文件。</p>}
          <div className="modal-actions">
            <button autoFocus onClick={() => setRecovery(null)}>稍后</button>
            <button onClick={() => void decideRecovery('discard')}>放弃此副本</button>
            <button onClick={() => void decideRecovery('restore')}>恢复到编辑器</button>
          </div>
        </dialog>
      )}
      {docPwdPrompt && (
        <PasswordDialog
          title={t('appDocPwdTitle')}
          body={t('appDocPwdBody', { name: docPwdPrompt.name })}
          label={t('appDocPwdLabel')}
          placeholder={t('appDocPwdPlaceholder')}
          value={docPwdPrompt.value}
          error={docPwdPrompt.errorKey ? t(docPwdPrompt.errorKey) : ''}
          busy={docPwdPrompt.busy}
          submitLabel={docPwdPrompt.busy ? t('appStartOpening') : t('appOk')}
          cancelLabel={t('appCancel')}
          onChange={(value) => setDocPwdPrompt({ ...docPwdPrompt, value, errorKey: '' })}
          onSubmit={() => void submitDocPwd()}
          onCancel={cancelDocPwd}
        />
      )}

      {protectRef && (
        <ProtectDialog
          encrypted={doc?.encrypted ?? false}
          writeProtection={writeProtection}
          protection={protection}
          removePersonalInfo={removePersonalInfo}
          onCancel={() => setProtectRef(null)}
          onApply={(result, password) => void applyProtectDialog(result, password)}
        />
      )}

      {modifyPwdPrompt && doc && (
        <PasswordDialog
          title={t('appModifyPwdTitle')}
          body={t('appModifyPwdBody', { name: doc.fileName })}
          label={t('appDocPwdLabel')}
          placeholder={t('appModifyPwdPlaceholder')}
          value={modifyPwdPrompt.value}
          error={modifyPwdPrompt.errorKey ? t(modifyPwdPrompt.errorKey) : ''}
          submitLabel={t('appOk')}
          cancelLabel={t('appOpenReadOnly')}
          onChange={(value) => setModifyPwdPrompt({ value, errorKey: '' })}
          onSubmit={() => void submitModifyPwd()}
          onCancel={() => { modifyRef.current = null; setModifyPwdPrompt(null) }}
        />
      )}
      {pgNumModal && (
        <div
          className="modal-backdrop"
          onMouseDown={(e) => e.target === e.currentTarget && setPgNumModal(null)}
        >
          <div className="modal">
            <h2>{t('appPageNumFormatTitle')}</h2>
            <label className="pgnum-row">
              {t('appNumberFormat')}
              <Dropdown
                value={pgNumModal.fmt}
                ariaLabel={t('appNumberFormat')}
                options={[
                  { value: 'decimal', label: '1, 2, 3, …' },
                  { value: 'numberInDash', label: '- 1 -, - 2 -, - 3 -, …' },
                  { value: 'lowerLetter', label: 'a, b, c, …' },
                  { value: 'upperLetter', label: 'A, B, C, …' },
                  { value: 'lowerRoman', label: 'i, ii, iii, …' },
                  { value: 'upperRoman', label: 'I, II, III, …' },
                  { value: 'chineseCounting', label: '一, 二, 三, …' },
                ]}
                onPick={(v) => setPgNumModal({ ...pgNumModal, fmt: v })}
              />
            </label>
            <label className="pgnum-row">
              {t('appStartAt')}
              <input
                type="number"
                min={0}
                placeholder={t('appContinueFromPrev')}
                value={pgNumModal.start}
                onChange={(e) => setPgNumModal({ ...pgNumModal, start: e.target.value })}
              />
            </label>
            <p className="pgnum-hint">
              {t('appPgNumHintBlank')}
              {sections.length > 1
                ? t('appPgNumAppliesTo', { n: Math.min(activeSection, sections.length - 1) + 1 })
                : ''}
            </p>
            <div className="modal-actions">
              <button onClick={() => setPgNumModal(null)}>{t('appCancel')}</button>
              <button className="btn-primary" onClick={applyPgNumFormat}>
                {t('appOk')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
