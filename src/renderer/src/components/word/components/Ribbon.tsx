// GenOffice Docs 0688a850 · Copyright 2026 Mainfunc, Inc. · Apache-2.0
// Native Science DW-001 RB: adapted keyboard, menu and command handling. See third-party/GenOffice-0688a850.
import { useRibbonDensity } from './ribbon-density'
import { densityLabels } from './density-labels'
import { fitRibbon, styleCardRoom, wrapBigCaptions, fitTabRow } from './ribbon-tab-fit'
import { LengthInput } from './LengthInput'
import { MailingsTab, useMailPreview } from './ribbon-mailings-tab'
import { menuKey } from '../shortcuts'
import { useEditorState } from '@tiptap/react'
// Derived from GenOffice Docs 0688a850 (Copyright 2026 Mainfunc, Inc., Apache-2.0).
// Modified for Native Science DW-001. See third-party/GenOffice-0688a850/CHANGES.md.
import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import type { ChainedCommands, Editor } from '@tiptap/core'
import { NodeSelection, type Command } from '@tiptap/pm/state'
import { insertRowsOrColumns } from '../editor/table-ops'
import type { Mark, Node as PMNode, ResolvedPos } from '@tiptap/pm/model'
import {
  deleteColumn,
  deleteRow,
  deleteTable,
  isInTable,
  mergeCells,
  selectedRect,
  setCellAttr,
  splitCell,
} from '@tiptap/pm/tables'
import { setCellNineAlign, type NineH, type NineV } from '../editor/cell-nine-align'
import { activeHfSurface, applyHfAlign, insertHfToken } from '../editor/hf-rich'
import { DATE_TOKEN, PAGE_TOKEN, TIME_TOKEN, TOTAL_TOKEN } from '../editor/hf-text'
import type {
  Block,
  CustomNumberingLevel,
  DocDefaults,
  HeaderFooter,
  Run,
  SectionSettings,
  SourceInfo,
  StyleInfo,
  TableAutoFitMode,
  TableLook,
  TextboxDisplay,
  TextboxParaDisplay,
  ThemeColors,
  ThemeFonts,
} from '@genoffice/docx-engine'
import {
  ColorPicker,
  Dropdown,
  isSymbolFontFamily,
  useDismissablePopover,
} from '@genoffice/ui'
import { HIGHLIGHT_CSS } from '../editor/extensions'
import { applyCase, type CaseMode } from '../editor/case-transform'
import { setParagraphDirection, setSelectionAlign } from '../editor/direction'
import { setInactiveSelectionShown } from '../editor/inactive-selection'
import { stepParagraphIndent } from '../editor/indent'
import { formatNumber } from '../editor/numbering'
import type { InkTool } from '../editor/ink'
import type { RibbonFormatState } from './ribbon-format-state'
import { pxToTwips, twipsToPx } from './ruler-measurement'
import { setSelectedColumnWidth } from '../editor/table-sizing'
import {
  applyTablePreset,
  clearTableStyle,
  repeatHeaderState,
  setTableAutoFit,
  setTableLookOption,
  toggleRepeatHeaderRows,
  updateSelectedTableAttrs,
} from '../editor/table-properties'
import { useI18n, type StringKey } from '../i18n/locale'
import {
  CHINESE_FONT_SIZE_MAP,
  formatFontSizeDisplay,
} from '../font-sizes'
import { fontFamiliesFor, isEastAsianFontName } from '../font-list'
import { useSystemFontFamilies } from '../system-fonts'
import { cssFontFamily } from '../line-metrics'
import {
  DesignTab,
  DrawTab,
  imageSizeOf,
  InsertTab,
  LayoutTab,
  ReferencesTab,
  ReviewTab,
  ViewTab,
  type InkPenSettings,
  type ReviewActions,
  type RevisionDisplayMode,
  type ViewMode,
  PasteSpecial,
  pasteFromClipboard,
  applyParagraphStyle,
  setParaAttrs,
} from './ribbon-tabs'
import { getRecentWordFiles } from '../persistence'
import { setSelectedWrap, WRAP_OPTIONS } from './ContextMenu'
import { CropDialog, CutoutDialog } from './PictureDialogs'
import {
  IconAlignCenter,
  IconAlignJustify,
  IconAlignLeft,
  IconAlignRight,
  IconAutoFit,
  IconBorderAll,
  IconBorderBottom,
  IconBorderInner,
  IconBorderInsideH,
  IconBorderInsideV,
  IconBorderLeft,
  IconBorderNone,
  IconBorderOuter,
  IconBorderRight,
  IconBorderTop,
  IconBullets,
  IconCaret,
  IconComments,
  IconGridSmall,
  IconCellAlignBottom,
  IconCellAlignMiddle,
  IconCellAlignTop,
  IconColDelete,
  IconColInsertLeft,
  IconColInsertRight,
  IconMultilevel,
  IconClearFormat,
  IconCopy,
  IconCut,
  IconFormatPainter,
  IconGrowFont,
  IconHighlight,
  IconIndentDec,
  IconIndentInc,
  IconCrop,
  IconDirLtr,
  IconDirRtl,
  IconLineSpacing,
  IconMergeCells,
  IconNumbered,
  IconPaste,
  IconPilcrow,
  IconFlipH,
  IconFlipV,
  IconRemoveBg,
  IconReplacePicture,
  IconRotateLeft,
  IconRotateRight,
  IconRowDelete,
  IconRowInsertAbove,
  IconRowInsertBelow,
  IconShading,
  IconChangeCase,
  IconFontColorA,
  IconShrinkFont,
  IconSort,
  IconSplitCells,
  IconSubscript,
  IconSuperscript,
  IconTableDelete,
  IconRepeatHeader,
  IconTableProperties,
  IconClose,
  IconPageNumber,
  IconClock,
} from './icons'
interface RibbonProps extends ReviewActions {
  /** App keyboard shortcuts reuse ribbon closures through here (font-size stepping keeps its coalescing) */
  actionsRef?: React.MutableRefObject<{
    stepFontSize?: (dir: 1 | -1) => void
    nudgeFontSize?: (dir: 1 | -1) => void
  }>
  /** Quick-access area on the tab row's left (save/undo-redo/autosave), matching the WPS/Office QAT */
  quickActions?: React.ReactNode
  /** Right side of the tab row (file name, etc.) */
  trailingActions?: React.ReactNode
  editor: Editor
  /** shallow-stable snapshot of every editor-state read shown in the ribbon (memo invalidation key) */
  formatState: RibbonFormatState
  hasDoc: boolean
  blocks: Block[]
  /** Fallback when a new list can't reuse a numId (adopt a document definition / create one) */
  allocateNumId?: (kind: 'bullet' | 'ordered') => string | null
  /** New list definitions with custom levels (bullet library / numbering library / multilevel list) */
  createListDef?: (levels: CustomNumberingLevel[]) => string | null
  /** document character styles, from ParsedDoc.styles (type === 'character') */
  styles?: Map<string, StyleInfo>
  /** document-wide text defaults from styles.xml */
  docDefaults?: DocDefaults
  /** Open the paragraph dialog (line-spacing rule / exact value entry lives there) */
  onParagraphDialog?: () => void
  onOpen: () => void
  onSave: () => void
  onSaveAs: () => void
  onPrint: () => void
  section: SectionSettings | null
  onSection: (next: SectionSettings, sectionIndex?: number) => void
  hfPosition?: { index: number; settings: SectionSettings | null }
  /** Multi-section documents: index of the cursor's section (0-based); null for single-section */
  activeSection: number | null
  onInsertSectionBreak: (type: 'nextPage' | 'continuous' | 'evenPage' | 'oddPage') => void
  pageColor: string | null
  onPageColor: (hex: string | null) => void
  /** Design → Watermark / Themes */
  watermark: string | null
  onWatermark: (text: string | null) => void
  themeFonts: ThemeFonts | null
  onThemeFonts: (fonts: ThemeFonts) => void
  themeColors: ThemeColors | null
  onThemeColors: (colors: ThemeColors) => void
  /** Draw → pen / highlighter / eraser */
  inkTool: InkTool
  onInkTool: (tool: InkTool) => void
  inkPen: InkPenSettings
  onInkPen: (settings: InkPenSettings) => void
  inkHighlighter: InkPenSettings
  onInkHighlighter: (settings: InkPenSettings) => void
  inkCount: number
  onInkClearAll: () => void
  /** References → footnotes / endnotes / citations */
  onInsertNote: (kind: 'footnote' | 'endnote') => void
  sources: SourceInfo[]
  /** footnotes/endnotes hold Zotero citation fields the bridge cannot see yet */
  zoteroNoteFields?: boolean
  onAddSource: (source: SourceInfo) => void
  /** TOC page-number backfill: docHeadings in document order → real page numbers (null when not computable) */
  headingPages?: (positions?: number[]) => number[] | null
  zoom: number
  onZoom: (zoom: number) => void
  /** compute zoom from the current window size (Word: page width / whole page) */
  onZoomFit: (mode: 'width' | 'page' | 'multi') => void
  darkPage: boolean
  onDarkPage: (v: boolean) => void
  onAiPreset: (instruction: string) => void
  /** external request (e.g. native menu Page Setup) to switch to a specific tab */
  tabRequest?: { tab: string; nonce: number } | null
  header: HeaderFooter | null
  onHeader: (next: HeaderFooter) => void
  /** Word HF-02:enter in-place header editing (Insert > Header) */
  onEditHeader: () => void
  onPageNumFormat: () => void
  onTocSettings?: () => void
  onInsertField: (instr: string) => void
  footer: HeaderFooter | null
  onFooter: (next: HeaderFooter) => void
  onEditFooter: () => void
  /** Different first page (w:titlePg) */
  titlePg: boolean
  onTitlePg: (v: boolean) => void
  /** Different odd & even pages (settings.xml w:evenAndOddHeaders) */
  evenOddHf: boolean
  onEvenOddHf: (v: boolean) => void
  showMarks: boolean
  onShowMarks: (v: boolean) => void
  /** Home → Sort: opens the table sort dialog (cursor's table) */
  onTableSort?: () => void
  showRuler: boolean
  onShowRuler: (v: boolean) => void
  showNav: boolean
  onShowNav: (v: boolean) => void
  showComments: boolean
  onToggleComments: () => void
  commentCount: number
  /** unresolved root comments (drives the AI resolve-comments action) */
  openCommentCount: number
  /** Word CMT-05:Show Comments → Contextual / List view */
  commentsView: 'contextual' | 'list'
  onCommentsView: (mode: 'contextual' | 'list') => void
  /** Word CMT-10:Reviewing Pane(vertical / horizontal / closed) */
  reviewingPane: 'vertical' | 'horizontal' | null
  onReviewingPane: (mode: 'vertical' | 'horizontal' | null) => void
  /** Review → comments / revisions / compare / protection */
  canComment: boolean
  onNewComment: () => void
  /** Word CMT-08:Delete All Comments in Document */
  onDeleteAllComments: () => void
  /** Word CMT-09:navigate to previous / next comment (Alt+R,V / Alt+R,N) */
  onGotoComment: (dir: 1 | -1) => void
  trackChanges: boolean
  onTrackChanges: (on: boolean) => void
  /** native check-as-you-type spellcheck (red squiggle) */
  spellcheck: boolean
  onSpellcheck: (on: boolean) => void
  revisionDisplay: RevisionDisplayMode
  onRevisionDisplay: (mode: RevisionDisplayMode) => void
  revisionCount: number
  onAcceptRevision: (all: boolean) => void
  onRejectRevision: (all: boolean) => void
  revisionAuthors: string[]
  revisionAuthorFilter: Set<string> | null
  onToggleRevisionAuthor: (author: string) => void
  onGotoRevision: (dir: 1 | -1) => void
  isProtected: boolean
  /** comments restriction: adding comments stays allowed although the body is read-only */
  commentsAllowed: boolean
  /** trackedChanges restriction: the recorder is forced on (toggle and accept/reject disabled) */
  trackChangesForced: boolean
  /** any protection is configured (highlights the Protect Document button) */
  protectActive: boolean
  onProtectDoc: () => void
  onCompare: () => void
  /** current document path (View → New Window opens it in another window) */
  filePath: string | null
  viewMode: ViewMode
  onViewMode: (mode: ViewMode) => void
  readMode: boolean
  onReadMode: (v: boolean) => void
  onFocusView: () => void
  showGrid: boolean
  onShowGrid: (v: boolean) => void
  splitView: boolean
  onSplitView: (v: boolean) => void
  onPagePreview: () => void
  activeHfEditing?: boolean
  onCloseHf?: () => void
  /**
   * Format-command shim active while a header/footer surface is being edited
   * (HF rich): chain() formatting lands on the focused surface instead of the
   * main document, like Word's ribbon acting on the header's text.
   */
  hfEd?: Editor | null
}

interface PainterState {
  marks: Array<{ type: string; attrs: Record<string, unknown> }>
  /** source paragraph's node type + formatting attrs (null when the caret is not in a paintable block) */
  block: { type: string; attrs: Record<string, unknown> } | null
  locked?: boolean
}

/** Character-formatting marks the painter transfers; semantic marks (links,
 *  comments, revisions, fields) are neither picked up nor stripped from the target. */
const PAINTER_MARK_TYPES = ['bold', 'italic', 'underline', 'strike', 'docTextStyle']

/** Paragraph-formatting attrs the painter transfers. Identity/anchor attrs
 *  (docxIndex, bookmarks, comment ranges, revisions, sdtShell…) stay with the target. */
const PAINTER_PARA_KEYS = [
  'styleId',
  'align',
  'lineSpacing',
  'lineRule',
  'lineRawTwips',
  'snapToGrid',
  'indentLeft',
  'indentRight',
  'indentFirstLine',
  'spaceBefore',
  'spaceAfter',
  'pageBreakBefore',
  'bidi',
  'autoSpaceDE',
  'autoSpaceDN',
  'shadingFill',
  'emptyRunSize',
  'borders',
  'borderLines',
  'tabStops',
]

/** Per-block-type attrs that define the block's identity as formatting (heading level, list numbering) */
const PAINTER_BLOCK_EXTRA: Record<string, string[]> = {
  docParagraph: [],
  docHeading: ['level'],
  docListItem: ['kind', 'numId', 'ilvl'],
}

// Word for Mac has no File ribbon tab: file actions live in the native menu
// bar (which we provide). Windows Word does have one, so keep it there.
const IS_MAC = navigator.platform.toLowerCase().includes('mac')
/** shell tab mode: the tab strip above owns traffic lights / caption buttons */
const IN_TAB = new URLSearchParams(window.location.search).get('mode') === 'tab'

const TABS = (
  IS_MAC
    ? ['home', 'insert', 'draw', 'design', 'layout', 'references', 'mailings', 'review', 'view']
    : ['file', 'home', 'insert', 'draw', 'design', 'layout', 'references', 'mailings', 'review', 'view']
) as readonly string[]
/** Word's top-right document mode: Viewing wins over Reviewing (read mode hides editing state) */
export type DocMode = 'editing' | 'reviewing' | 'viewing'
export const docModeOf = (readMode: boolean, trackChanges: boolean): DocMode =>
  readMode ? 'viewing' : trackChanges ? 'reviewing' : 'editing'

const TABLE_TABS = ['tableDesign', 'tableLayout'] as const
const IMAGE_TABS = ['pictureFormat'] as const
const SHAPE_TABS = ['shapeFormat'] as const
const HF_TABS = ['headerFooter'] as const
type RibbonTab =
  | (typeof TABS)[number]
  | (typeof TABLE_TABS)[number]
  | (typeof IMAGE_TABS)[number]
  | (typeof SHAPE_TABS)[number]
  | (typeof HF_TABS)[number]

const TABLE_PRESETS = [
  {
    label: 'ribbonTablePresetThreeLine' as StringKey,
    headerFill: null,
    band1Fill: null,
    band2Fill: null,
    borderColor: '000000',
    kind: 'threeLine' as const,
  },
  {
    label: 'ribbonTablePresetGrid' as StringKey,
    headerFill: null,
    band1Fill: null,
    band2Fill: null,
    borderColor: '808080',
    kind: 'standard' as const,
  },
  {
    label: 'ribbonTablePresetBlueHeader' as StringKey,
    headerFill: 'D9EAF7',
    band1Fill: null,
    band2Fill: null,
    borderColor: '5B9BD5',
    kind: 'standard' as const,
  },
  {
    label: 'ribbonTablePresetBlueBanded' as StringKey,
    headerFill: 'BDD7EE',
    band1Fill: 'DDEBF7',
    band2Fill: 'FFFFFF',
    borderColor: '9DC3E6',
    kind: 'standard' as const,
  },
  {
    label: 'ribbonTablePresetGrayBanded' as StringKey,
    headerFill: 'D9E1F2',
    band1Fill: 'E7E6E6',
    band2Fill: 'FFFFFF',
    borderColor: 'A5A5A5',
    kind: 'standard' as const,
  },
  {
    label: 'ribbonTablePresetGreenHeader' as StringKey,
    headerFill: 'E2F0D9',
    band1Fill: null,
    band2Fill: null,
    borderColor: '70AD47',
    kind: 'standard' as const,
  },
] as const satisfies ReadonlyArray<{
  label: StringKey
  headerFill: string | null
  band1Fill: string | null
  band2Fill: string | null
  borderColor: string
  kind?: 'threeLine' | 'standard'
}>


const TABLE_AUTO_FIT_OPTIONS: Array<[TableAutoFitMode, StringKey]> = [
  ['contents', 'ribbonAutoFitContents'],
  ['window', 'ribbonAutoFitWindow'],
  ['fixed', 'ribbonFixedColumnWidth'],
]

// tab values double as internal-state / external tabRequest keys; translated for display via these string keys
const TAB_LABEL_KEYS: Record<string, StringKey> = {
  file: 'ribbonTabFile',
  home: 'ribbonTabHome',
  insert: 'ribbonTabInsert',
  draw: 'ribbonTabDraw',
  design: 'ribbonTabDesign',
  layout: 'ribbonTabLayout',
  references: 'ribbonTabReferences',
  mailings: 'ribbonTabMailings',
  review: 'ribbonTabReview',
  view: 'ribbonTabView',
  tableDesign: 'ribbonTabTableDesign',
  tableLayout: 'ribbonTabTableLayout',
  pictureFormat: 'ribbonTabPictureFormat',
  shapeFormat: 'ribbonTabShapeFormat',
  headerFooter: 'ribbonTabHeaderFooter',
}

/** CSS px per cm at 96dpi (size inputs display in centimeters) */
const PX_PER_CM = 96 / 2.54

/** Word's picture size limits in cm (0.01"–22") */
export const PICTURE_CM_MIN = 0.03
export const PICTURE_CM_MAX = 55.87
export const clampPictureCm = (cm: number) => Math.min(PICTURE_CM_MAX, Math.max(PICTURE_CM_MIN, cm))

/** swallows every command when the document is read-only (protected / read mode) */
const NOOP_CHAIN = new Proxy(
  {},
  { get: (_t, prop) => (prop === 'run' ? () => false : () => NOOP_CHAIN) },
) as ChainedCommands

// GenOffice 0688a850 renderer/i18n/ribbon labels in the supported locales.
const TOGGLE_CASE_LABEL = {
  'zh': '切换大小写',
  'en': 'tOGGLE cASE',
  'ja': '大文字と小文字を入れ替える',
  'ko': '대/소문자 전환',
  'fr': 'iNVERSER lA cASSE',
  'de': 'gROSS-/kLEINSCHREIBUNG',
  'es': 'aLTERNAR mAY/mIN',
  'th': 'สลับตัวพิมพ์',
  'id': 'bALIK hURUF bESAR/kECIL',
  'ru': 'иЗМЕНИТЬ рЕГИСТР',
  'ar': 'تبديل حالة الأحرف',
  'pt': 'aLTERNAR mAIÚSCULAS/mINÚSCULAS',
  'it': 'iNVERTI mAIUSCOLE/mINUSCOLE',
  'pl': 'zAMIEŃ wIELKOŚĆ lITER',
  'cs': 'pŘEPNOUT vELIKOST pÍSMEN',
  'nl': 'hOOFDLETTERS wISSELEN',
  'ms': 'tOGOL hURUF bESAR/kECIL',
  'he': 'הפוך רישיות',
  'hi': 'केस बदलें',
  'zh-TW': '切換大小寫',
} as const

// GenOffice 0688a850 font-sizes.ts. Named rows and numeric steps have
// different scales, e.g. 小三 (15pt) is not a step between 14 and 16.
const SIZES_CJK_UI = [
  5, 5.5, 6.5, 7.5, 8, 9, 10, 10.5, 11, 12, 14, 16, 18, 20, 22, 24, 26, 28, 36, 48, 72,
]
const SIZES_LATIN_UI = [8, 9, 10, 11, 12, 14, 16, 18, 20, 22, 24, 26, 28, 36, 48, 72]
const SIZES_JA_UI = [8, 9, 10, 10.5, 11, 12, 14, 16, 18, 20, 22, 24, 26, 28, 36, 48, 72]

/** The numeric part of Word's size list for this UI language */
function fontSizeList(lang: string): readonly number[] {
  switch (lang) {
    case 'zh':
    case 'zh-TW':
      return SIZES_CJK_UI
    case 'ja':
      return SIZES_JA_UI
    default:
      return SIZES_LATIN_UI
  }
}

/**
 * Increase / Decrease Font Size: walk the language's list; above its top go
 * 80, 90, 100, ... by tens up to 1638; below its bottom move one point at a time
 * down to 1.
 */
function stepSizeInList(base: number, dir: 1 | -1, lang: string): number {
  const list = fontSizeList(lang)
  const min = list[0]
  const max = list[list.length - 1]
  if (dir === 1) {
    if (base >= max)
      return Math.min(1638, base < 80 ? 80 : Math.floor(base / 10) * 10 + 10)
    if (base < min) return Math.min(min, Math.floor(base) + 1)
    return list.find((s) => s > base) ?? max
  }
  if (base > max) return base > 80 ? Math.ceil(base / 10) * 10 - 10 : max
  if (base <= min) return Math.max(1, Math.ceil(base) - 1)
  for (let i = list.length - 1; i >= 0; i -= 1) if (list[i] < base) return list[i]
  return min
}


// A+/A- clicks closer together than this coalesce into one trailing apply;
// must sit above burst-click spacing (~100-200ms) yet stay short enough that
// the deferred re-layout still feels attached to the click.
const FONT_STEP_COALESCE_MS = 300

const THEME_COLORS: Array<{ nameKey: StringKey; hex: string }> = [
  { nameKey: 'ribbonColorWhite', hex: 'FFFFFF' },
  { nameKey: 'ribbonColorBlack', hex: '000000' },
  { nameKey: 'ribbonColorLightGray', hex: 'E7E6E6' },
  { nameKey: 'ribbonColorBlueGray', hex: '0E2841' },
  { nameKey: 'ribbonColorBlue', hex: '156082' },
  { nameKey: 'ribbonColorOrange', hex: 'E97132' },
  { nameKey: 'ribbonColorGreen', hex: '196B24' },
  { nameKey: 'ribbonColorSkyBlue', hex: '0F9ED5' },
  { nameKey: 'ribbonColorPurple', hex: 'A02B93' },
  { nameKey: 'ribbonColorLightGreenAlt', hex: '4EA72E' },
]

/** Word standard colors */
const COLORS: Array<{ nameKey: StringKey; hex: string }> = [
  { nameKey: 'ribbonColorDarkRed', hex: 'C00000' },
  { nameKey: 'ribbonColorRed', hex: 'FF0000' },
  { nameKey: 'ribbonColorOrange', hex: 'FFC000' },
  { nameKey: 'ribbonColorYellow', hex: 'FFFF00' },
  { nameKey: 'ribbonColorLightGreen', hex: '92D050' },
  { nameKey: 'ribbonColorGreen', hex: '00B050' },
  { nameKey: 'ribbonColorLightBlue', hex: '00B0F0' },
  { nameKey: 'ribbonColorBlue', hex: '0070C0' },
  { nameKey: 'ribbonColorDarkBlue', hex: '002060' },
  { nameKey: 'ribbonColorPurple', hex: '7030A0' },
]

/** Translated tooltip names for the shared picker's named swatches */
const COLOR_NAME_KEYS: Record<string, StringKey> = Object.fromEntries(
  [...THEME_COLORS, ...COLORS].map((c) => [c.hex, c.nameKey]),
)

/** Word-style theme + standard color palette (shared panel, docs anchor positioning) */
function ShapeColorPalette({
  current,
  noneLabel,
  onPick,
}: {
  current: string | null
  noneLabel: string
  onPick: (hex: string | null) => void
}) {
  const { t } = useI18n()
  // data-rb-panel marks the picker as "inside" for the unified dismissal
  // guard; display:contents keeps the wrapper out of layout so the panel's
  // anchor positioning still resolves against the trigger wrap.
  return (
    <div data-rb-panel="" style={{ display: 'contents' }}>
      <ColorPicker
        className="docs-color-pop"
        value={current ? `#${current}` : null}
        strings={{
          auto: noneLabel,
          themeColors: t('ribbonThemeColorsSection'),
          standardColors: t('ribbonStandardColors'),
          moreColors: t('ribbonMoreColors'),
          shadeTip: (r, c) => t('ribbonThemeColorShadeTip', { r, c }),
          colorName: (s) => {
            const key = COLOR_NAME_KEYS[s.hex]
            return key ? t(key) : s.name
          },
        }}
        onPick={(hex) => onPick(hex ? hex.slice(1) : null)}
      />
    </div>
  )
}

/** Word text highlight colors (OOXML named values) */
const HIGHLIGHTS = [
  'yellow',
  'green',
  'cyan',
  'magenta',
  'blue',
  'red',
  'darkBlue',
  'darkCyan',
  'darkGreen',
  'darkMagenta',
  'darkRed',
  'darkYellow',
  'darkGray',
  'lightGray',
  'black',
]

const LINE_SPACINGS = [1, 1.15, 1.5, 2, 2.5, 3]

// ---- List library presets (bullets/numbering/multilevel): picking one creates a numbering definition ----

/** Bullet library: the chosen symbol is level 1; deeper levels rotate through ○/■ */
function bulletPresetLevels(glyph: string): CustomNumberingLevel[] {
  const rotation = [glyph, '○', '■']
  return Array.from({ length: 9 }, (_, i) => ({
    numFmt: 'bullet',
    lvlText: rotation[i % 3],
    indentLeft: 720 * (i + 1),
    hanging: 360,
  }))
}

/** Numbering library: the same format continues per level (%1 in the pattern becomes each level's counter) */
function numberPresetLevels(numFmt: string, pattern: string): CustomNumberingLevel[] {
  return Array.from({ length: 9 }, (_, i) => ({
    numFmt,
    lvlText: pattern.replace('%1', `%${i + 1}`),
    indentLeft: 720 * (i + 1),
    hanging: 360,
  }))
}

const BULLET_LIBRARY = ['•', '○', '■', '◆', '➢', '✦']

const NUMBER_LIBRARY: Array<{ numFmt: string; pattern: string }> = [
  { numFmt: 'decimal', pattern: '%1.' },
  { numFmt: 'decimal', pattern: '%1)' },
  { numFmt: 'upperRoman', pattern: '%1.' },
  { numFmt: 'upperLetter', pattern: '%1.' },
  { numFmt: 'lowerLetter', pattern: '%1)' },
  { numFmt: 'chineseCountingThousand', pattern: '%1、' },
]

const MULTILEVEL_LIBRARY: CustomNumberingLevel[][] = [
  // 1. / 1.1. / 1.1.1.
  Array.from({ length: 9 }, (_, i) => ({
    numFmt: 'decimal',
    lvlText: `${Array.from({ length: i + 1 }, (_, k) => `%${k + 1}`).join('.')}.`,
    indentLeft: 720 * (i + 1),
    hanging: 432,
  })),
  // Chinese official-document hierarchy: numeral + comma / parenthesized numeral / 1.
  Array.from({ length: 9 }, (_, i): CustomNumberingLevel => {
    if (i === 0)
      return { numFmt: 'chineseCountingThousand', lvlText: '%1、', indentLeft: 720, hanging: 425 }
    if (i === 1)
      return { numFmt: 'chineseCountingThousand', lvlText: '(%2)', indentLeft: 1440, hanging: 425 }
    return { numFmt: 'decimal', lvlText: `%${i + 1}.`, indentLeft: 720 * (i + 1), hanging: 360 }
  }),
  // • / ○ / ■
  bulletPresetLevels('•'),
]

/** The level's number text when every level counter is 1 (gallery/dialog preview) */
function previewLevelText(levels: CustomNumberingLevel[], ilvl: number): string {
  const l = levels[ilvl]
  if (!l) return ''
  if (l.numFmt === 'bullet') return l.lvlText
  return l.lvlText.replace(/%(\d)/g, (_, n: string) =>
    formatNumber(1, levels[Number(n) - 1]?.numFmt ?? 'decimal'),
  )
}

const STYLE_GALLERY = [
  { key: 'p', labelKey: 'ribbonStyleNormal', className: 'style-normal' },
  { key: 'h1', labelKey: 'ribbonStyleHeading1', className: 'style-h1' },
  { key: 'h2', labelKey: 'ribbonStyleHeading2', className: 'style-h2' },
  { key: 'h3', labelKey: 'ribbonStyleHeading3', className: 'style-h3' },
] as const satisfies ReadonlyArray<{ key: string; labelKey: StringKey; className: string }>

/** Fallback character styles shown when the document has no character styles.
 * Emphasis = italic + accent color, Intense Emphasis = bold + accent color;
 * applied via the plain italic/bold marks plus docTextStyle color. */
const CHAR_STYLE_PRESETS: Array<{
  styleId: string
  labelKey: StringKey
  mark: 'italic' | 'bold'
  display: (accentHex: string) => CSSProperties
}> = [
  {
    styleId: '__preset_emphasis',
    labelKey: 'ribbonStyleEmphasis',
    mark: 'italic',
    display: (accentHex) => ({ fontStyle: 'italic', color: `#${accentHex}` }),
  },
  {
    styleId: '__preset_strong',
    labelKey: 'ribbonStyleIntenseEmphasis',
    mark: 'bold',
    display: (accentHex) => ({ fontWeight: 'bold', color: `#${accentHex}` }),
  },
]

/** Theme accent used by the preset character styles when the doc theme has none */
const DEFAULT_PRESET_ACCENT = '4472C4'

function findNumIdOfKind(blocks: Block[], kind: 'bullet' | 'ordered'): string | null {
  for (const b of blocks) {
    if (b.type === 'listItem' && b.list?.kind === kind) return b.list.numId
  }
  return null
}

function RibbonInner({
  actionsRef,
  quickActions,
  trailingActions,
  editor,
  formatState: fs,
  hasDoc,
  blocks,
  allocateNumId,
  createListDef,
  onParagraphDialog,
  styles,
  docDefaults,
  onOpen,
  onSave,
  onSaveAs,
  onPrint,
  section,
  onSection,
  hfPosition,
  activeSection,
  onInsertSectionBreak,
  pageColor,
  onPageColor,
  watermark,
  onWatermark,
  themeFonts,
  onThemeFonts,
  themeColors,
  onThemeColors,
  inkTool,
  onInkTool,
  inkPen,
  onInkPen,
  inkHighlighter,
  onInkHighlighter,
  inkCount,
  onInkClearAll,
  onInsertNote,
  sources,
  zoteroNoteFields,
  onAddSource,
  headingPages,
  zoom,
  onZoom,
  onZoomFit,
  darkPage,
  onDarkPage,
  onAiPreset,
  tabRequest,
  header,
  onHeader,
  onEditHeader,
  onPageNumFormat,
  onTocSettings,
  onInsertField,
  footer,
  onFooter,
  onEditFooter,
  titlePg,
  onTitlePg,
  evenOddHf,
  onEvenOddHf,
  showMarks,
  onShowMarks,
  onTableSort,
  showRuler,
  onShowRuler,
  showNav,
  onShowNav,
  showComments,
  onToggleComments,
  commentCount,
  openCommentCount,
  commentsView,
  onCommentsView,
  reviewingPane,
  onReviewingPane,
  onDeleteAllComments,
  onGotoComment,
  canComment,
  onNewComment,
  trackChanges,
  onTrackChanges,
  spellcheck,
  onSpellcheck,
  revisionDisplay,
  onRevisionDisplay,
  balloonMode,
  onBalloonMode,
  markupFilter,
  onToggleMarkupFilter,
  revisionCount,
  onRevisionScope,
  onDeleteResolvedComments,
  resolvedCommentCount,
  revisionAuthors,
  revisionAuthorFilter,
  onToggleRevisionAuthor,
  onGotoRevision,
  isProtected,
  commentsAllowed,
  trackChangesForced,
  protectActive,
  onProtectDoc,
  onCompare,
  filePath,
  viewMode,
  onViewMode,
  readMode,
  onReadMode,
  onFocusView,
  showGrid,
  onShowGrid,
  splitView,
  onSplitView,
  onPagePreview,
  activeHfEditing = false,
  onCloseHf,
  hfEd,
}: RibbonProps) {
  const { t, lang } = useI18n()
  const [compact, expand] = densityLabels[lang] ?? densityLabels.en
  const collapse = useRibbonDensity('aidocs.ribbonCollapsed', {
    collapse: t('ribbonCollapse'), compact, expand,
  })
  const docEmpty = !hasDoc || fs.docEmpty
  const mailPreview = useMailPreview(editor, hasDoc, filePath)
  const [tab, setTab] = useState<RibbonTab>('home')
  const [dropdown, setDropdown] = useState<string | null>(null)
  // null = Automatic: the pen button clears the run colour instead of writing one
  const [penColor, setPenColor] = useState<string | null>('C00000')
  const [penHighlight, setPenHighlight] = useState('yellow')
  const [painter, setPainter] = useState<PainterState | null>(null)
  const fontStepRef = useRef<{
    pending: number | null
    applied: number | null
    timer: number | null
    // editor snapshot the deferred apply validates against (stale-apply guard)
    anchor: number
    head: number
    doc: PMNode | null
  }>({ pending: null, applied: null, timer: null, anchor: -1, head: -1, doc: null })
  const lastRegularTab = useRef<(typeof TABS)[number]>('home')
  const wasInTable = useRef(false)
  const wasInImage = useRef(false)
  /** Picture Format → remove background / crop dialogs */
  const [pictureDialog, setPictureDialog] = useState<'cutout' | 'crop' | null>(null)
  const [listDialog, setListDialog] = useState(false)
  const [tablePropertiesOpen, setTablePropertiesOpen] = useState(false)

  useEffect(() => {
    if (tabRequest && (TABS as readonly string[]).includes(tabRequest.tab)) {
      const requested = tabRequest.tab as (typeof TABS)[number]
      lastRegularTab.current = requested
      setTab(requested)
      setDropdown(null)
    }
  }, [tabRequest])

  // Unified dismissal: a press anywhere outside the open panel closes it (plus
  // window blur / shell chrome presses). The [data-rb-panel] element exists in
  // the DOM only while a dropdown is open, and its parent element is the wrap
  // that also holds the trigger button — so a press on the open dropdown's own
  // trigger counts as "inside" and falls through to the trigger's onClick
  // toggle (closing it) instead of being treated as an outside press.
  useDismissablePopover(dropdown != null, () => setDropdown(null), {
    inside: () =>
      Array.from(document.querySelectorAll('[data-rb-panel]')).flatMap((panel) => [
        panel,
        panel.parentElement,
      ]),
  })

  // leaving the Draw tab always drops back to text editing, so the drawing
  // overlay never swallows clicks while its controls are off-screen
  useEffect(() => {
    if (tab !== 'draw' && inkTool !== 'select') onInkTool('select')
  }, [tab, inkTool, onInkTool])

  // a focused textbox sub-editor receives text/paragraph formatting instead
  // of the main editor (Word: ribbon acts on the shape's text while inside it);
  // likewise the header/footer editing surface while it is active (HF rich)
  const sub = fs.sub
  const ed = sub ?? hfEd ?? editor
  // read-only (Restrict Editing / Read Mode): every edit command is fenced here,
  // button disabled states are only the visual layer on top
  const canEdit = hasDoc && fs.editable && !readMode
  // The format snapshot can stay identical across a selection change.
  const hasRange = useEditorState({
    editor: sub ?? editor,
    selector: ({ editor: current }) => !!current && !current.state.selection.empty,
  })
  const canCopy = hasDoc && (hfEd ? !window.getSelection()?.isCollapsed : hasRange)
  const chain = () => (canEdit ? ed.chain().focus() : NOOP_CHAIN)
  /** alignment hits the HF surface while header/footer editing (HF rich);
   *  setSelectionAlign cannot run against the format shim */
  const alignSelection = (align: 'left' | 'center' | 'right' | 'justify') => {
    if (hfEd) applyHfAlign(align)
    else setSelectionAlign(ed, align)
  }
  const inTable = fs.inTable

  useEffect(() => {
    if (inTable && !wasInTable.current) {
      // GenOffice Docs Ribbon.tsx 819–832: existing tables only expose contextual tabs.
      wasInTable.current = true
    } else if (!inTable && wasInTable.current) {
      wasInTable.current = false
      setDropdown(null)
      setTab((current) =>
        TABLE_TABS.includes(current as (typeof TABLE_TABS)[number])
          ? lastRegularTab.current
          : current,
      )
    }
  }, [inTable])

  // ---- Picture Format (contextual tab when an image block is selected, same mechanism as tables) ----
  const inImage = !sub && fs.imageSelected
  const imageDataUrl = inImage ? fs.imageDataUrl : null

  useEffect(() => {
    if (inImage && !wasInImage.current) {
      wasInImage.current = true
      setDropdown(null)
      setTab('pictureFormat')
    } else if (!inImage && wasInImage.current) {
      wasInImage.current = false
      setDropdown(null)
      setPictureDialog(null)
      setTab((current) => (current === 'pictureFormat' ? lastRegularTab.current : current))
    }
  }, [inImage])

  // ---- Shape Format (contextual tab when a floating box is selected, same mechanism) ----
  // Unlike the picture tab this one survives `sub`: double-clicking into the
  // shape's text keeps the object selected in the main editor, and Word leaves
  // Shape Format standing throughout — dropping it there is what forced a trip
  // back to Home to change so much as the weight of the text just typed.
  const inShape = fs.textboxSelected
  const shapeIsLine = !!fs.shapePrst?.startsWith('line')
  const wasInShape = useRef(false)

  useEffect(() => {
    if (inShape && !wasInShape.current) {
      wasInShape.current = true
      setDropdown(null)
      setTab('shapeFormat')
    } else if (!inShape && wasInShape.current) {
      wasInShape.current = false
      setDropdown(null)
      setTab((current) => (current === 'shapeFormat' ? lastRegularTab.current : current))
    }
  }, [inShape])

  const wasInHf = useRef(false)
  useEffect(() => {
    if (activeHfEditing && !wasInHf.current) {
      wasInHf.current = true
      setDropdown(null)
      setTab('headerFooter')
    } else if (!activeHfEditing && wasInHf.current) {
      wasInHf.current = false
      setDropdown(null)
      setTab((current) => (current === 'headerFooter' ? lastRegularTab.current : current))
    }
  }, [activeHfEditing])

  /** apply fill/outline to the selected floating box (first box of the node) */
  const setShapeStyle = (patch: { fill?: string | null; borderColor?: string | null }) => {
    if (!canEdit) return
    const attrs = editor.getAttributes('docProtected')
    const boxes = attrs?.textboxes as TextboxDisplay[] | null
    if (!Array.isArray(boxes) || boxes.length === 0) return
    const box = { ...boxes[0] }
    if ('fill' in patch) {
      if (patch.fill) box.fill = patch.fill
      else delete box.fill
    }
    if ('borderColor' in patch) {
      if (patch.borderColor) box.borderColor = patch.borderColor
      else delete box.borderColor
    }
    editor
      .chain()
      .focus()
      .updateAttributes('docProtected', { textboxes: [box, ...boxes.slice(1)] })
      .run()
  }

  /**
   * Rewrite every run and paragraph of the selected shape. Only for object mode:
   * with the shape selected there is no text selection for a mark command to act
   * on, so Word reformats the whole shape and `editRun`/`editPara` see each part
   * of it in turn. While a sub-editor holds focus the ordinary mark and alignment
   * commands already target the text, and shapeTextCommand routes there instead.
   *
   * Confined to the first box like setShapeStyle: a paragraph anchoring several
   * shapes packs them into one docProtected node, and the ribbon reads and writes
   * only that one — reformatting the rest would hit shapes it is not showing.
   *
   * The node view re-feeds its sub-editors from the new attrs, so the shape
   * repaints even while its text is being edited.
   */
  const setShapeText = (
    editRun?: (run: Run) => Run,
    editPara?: (para: TextboxParaDisplay) => TextboxParaDisplay,
  ) => {
    if (!canEdit) return
    const attrs = editor.getAttributes('docProtected')
    const boxes = attrs?.textboxes as TextboxDisplay[] | null
    if (!Array.isArray(boxes) || boxes.length === 0 || boxes[0].readOnly) return
    const box = {
      ...boxes[0],
      paras: boxes[0].paras.map((para) => {
        const withRuns = editRun ? { ...para, runs: para.runs.map(editRun) } : para
        return editPara ? editPara(withRuns) : withRuns
      }),
    }
    editor
      .chain()
      .focus()
      .updateAttributes('docProtected', { textboxes: [box, ...boxes.slice(1)] })
      .run()
  }

  /** drop a run property rather than storing an explicit "off" Word would have to write out */
  const withRunFlag = (run: Run, key: 'bold' | 'italic' | 'underline', on: boolean): Run => {
    const next = { ...run }
    if (on) next[key] = true
    else delete next[key]
    return next
  }

  /** Shape Format text buttons: the sub-editor when inside the text, the whole shape otherwise */
  const shapeTextCommand = {
    toggleMark: (name: 'bold' | 'italic' | 'underline', active: boolean) => {
      if (sub) chain().toggleMark(name).run()
      else setShapeText((run) => withRunFlag(run, name, !active))
    },
    setColor: (hex: string | null) => {
      if (sub) setTextStyle({ color: hex })
      else
        setShapeText((run) => {
          const next = { ...run }
          if (hex) next.color = hex
          else delete next.color
          return next
        })
    },
    setAlign: (align: 'left' | 'center' | 'right' | 'justify') => {
      if (sub) setSelectionAlign(ed, align)
      else setShapeText(undefined, (para) => ({ ...para, align }))
    },
  }

  const shapeTextActive = {
    bold: sub ? fs.bold : fs.shapeTextBold,
    italic: sub ? fs.italic : fs.shapeTextItalic,
    underline: sub ? fs.underline : fs.shapeTextUnderline,
    color: sub ? fs.textColor : fs.shapeTextColor,
    align: sub ? fs.align : fs.shapeTextAlign,
  }

  /**
   * Replace the selected image's bytes (shared by Replace Picture / remove background / crop).
   * Original images (docxIndex set) swap bytes in place via the imageReplace patch: the
   * drawing XML survives, so wrap/position/docxIndex — and with them the Position gallery —
   * keep working. Images not yet saved (genImage) just update their pending payload.
   * Display size keeps the current width; height adapts to the new image's aspect ratio.
   */
  const applyPictureBytes = async (dataUrl: string) => {
    if (!canEdit) return
    const m = /^data:(image\/(?:png|jpeg|gif));base64,(.*)$/s.exec(dataUrl)
    if (!m) return
    const attrs = editor.getAttributes('docProtected')
    if (attrs?.blockType !== 'image') return
    try {
      const natural = await imageSizeOf(dataUrl)
      const currentW = Number(attrs.imageWidthPx) || Math.min(natural.width, 620)
      const w = Math.max(1, Math.round(currentW))
      const h = Math.max(1, Math.round((currentW * natural.height) / natural.width))
      const isOriginal = attrs.docxIndex !== null && attrs.docxIndex !== undefined
      editor
        .chain()
        .focus()
        .updateAttributes('docProtected', {
          imageDataUrl: dataUrl,
          imageWidthPx: w,
          imageHeightPx: h,
          // The new bytes are the full picture (crop/cutout bake destructively) and
          // the replace pipeline strips a:srcRect on save — drop a Word-authored
          // crop/fill window or it would keep clipping the new image until reload
          imageCrop: null,
          imageFillRect: null,
          ...(isOriginal
            ? { imageReplace: { base64: m[2], mime: m[1] } }
            : { genImage: { base64: m[2], mime: m[1], widthPx: w, heightPx: h } }),
        })
        .run()
    } catch {
      /* image decode failed: keep the original untouched */
    }
  }

  const replacePicture = async () => {
    const picked = await window.desktop.pickImage()
    if (!picked) return
    await applyPictureBytes(`data:${picked.mime};base64,${picked.base64}`)
  }

  const rotatePicture = (deltaDeg: number) => {
    if (!canEdit) return
    const attrs = editor.getAttributes('docProtected')
    if (attrs?.blockType !== 'image') return
    const next = ((((Number(attrs.imageRotDeg) || 0) + deltaDeg) % 360) + 360) % 360
    editor
      .chain()
      .focus()
      .updateAttributes('docProtected', { imageRotDeg: next || null })
      .run()
  }

  const flipPicture = (axis: 'h' | 'v') => {
    if (!canEdit) return
    const attrs = editor.getAttributes('docProtected')
    if (attrs?.blockType !== 'image') return
    const key = axis === 'h' ? 'imageFlipH' : 'imageFlipV'
    editor
      .chain()
      .focus()
      .updateAttributes('docProtected', { [key]: !attrs[key] })
      .run()
  }

  // DW-001 WRAP-03: keep subpixel dimensions until the DOCX writer converts to EMU.
  const sizeTarget = useRef<NodeSelection | null>(null)
  const pictureSizeInput = (dim: 'w' | 'h', label: string) => {
    const px = dim === 'w' ? fs.imageWidthPx : fs.imageHeightPx
    const display = px === null ? '' : (px / PX_PER_CM).toFixed(2)
    return (
      <label>
        {label}
        <input
          type="number"
          aria-label={label}
          disabled={!canEdit}
          min={PICTURE_CM_MIN}
          max={PICTURE_CM_MAX}
          step={0.01}
          defaultValue={display}
          onFocus={() => {
            const sel = editor.state.selection
            sizeTarget.current = sel instanceof NodeSelection ? sel : null
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 ||
                (e.key !== 'Enter' && e.key !== 'Escape')) return
            e.preventDefault()
            e.stopPropagation()
            if (e.repeat) return
            if (e.key === 'Escape') sizeTarget.current = null
            // Commit once on blur. Synchronous focus avoids stealing the next field's click.
            e.currentTarget.blur()
            if (!editor.isDestroyed) editor.view.focus()
          }}
          onBlur={(e) => {
            const input = e.currentTarget
            const cm = input.valueAsNumber
            const target = sizeTarget.current
            sizeTarget.current = null
            const unchanged = input.value === display
            input.value = display
            if (unchanged || !target || !Number.isFinite(cm) || cm <= 0 || !canEdit ||
                editor.isDestroyed || !editor.isEditable || editor.view.composing ||
                target.$from.doc !== editor.state.doc || !target.eq(editor.state.selection) ||
                target.node.type.name !== 'docProtected' || target.node.attrs.blockType !== 'image') return
            const w = Number(target.node.attrs.imageWidthPx)
            const h = Number(target.node.attrs.imageHeightPx)
            if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return
            const value = clampPictureCm(cm) * PX_PER_CM
            const scale = value / (dim === 'w' ? w : h)
            if (!Number.isFinite(scale) || Math.abs(scale - 1) < 1e-12) return
            const imageWidthPx = dim === 'w' ? value : w * scale
            const imageHeightPx = dim === 'h' ? value : h * scale
            if (!Number.isFinite(imageWidthPx) || !Number.isFinite(imageHeightPx)) return
            editor.commands.updateAttributes('docProtected', { imageWidthPx, imageHeightPx })
          }}
        />
        {t('ribbonCm')}
      </label>
    )
  }

  /** Reset to the image's natural size (shrunk to 620px when exceeding body width, matching insertion) */
  const resetPictureSize = async () => {
    if (!canEdit) return
    const attrs = editor.getAttributes('docProtected')
    const url = attrs?.imageDataUrl as string | null
    if (attrs?.blockType !== 'image' || !url) return
    try {
      const natural = await imageSizeOf(url)
      const scale = Math.min(1, 620 / natural.width)
      editor
        .chain()
        .focus()
        .updateAttributes('docProtected', {
          imageWidthPx: Math.max(1, Math.round(natural.width * scale)),
          imageHeightPx: Math.max(1, Math.round(natural.height * scale)),
        })
        .run()
    } catch {
      /* decode failed: leave as is */
    }
  }

  const canAlignCells = canEdit && !trackChanges && !trackChangesForced
  const runTableCommand = (command: Command) => {
    if (!canEdit || !editor.isEditable || editor.view.composing) return
    editor.view.focus()
    command(editor.state, editor.view.dispatch)
  }

  // ---- Table borders / vertical alignment / row height & column width ----
  const [borderColor, setBorderColor] = useState('000000')
  const [borderSz, setBorderSz] = useState(4) // 1/8 pt:4 = 0.5pt
  const columnLimit = section ? (section.pageWidth - section.marginLeft - section.marginRight) / 15 : 0
  const sectionContentWidthPx = section ? Math.max(1, columnLimit) : 624
  const canInsertTablePart = (where: Parameters<typeof insertRowsOrColumns>[1]) =>
    canEdit && !trackChanges && !trackChangesForced && !editor.isDestroyed && editor.isEditable &&
    !editor.view.composing && !editor.storage.trackChanges?.enabled &&
    (where === 'above' || where === 'below' || (Number.isFinite(columnLimit) && columnLimit > 0))
  const insertTablePart = (where: Parameters<typeof insertRowsOrColumns>[1]) => {
    if (canInsertTablePart(where)) runTableCommand(insertRowsOrColumns(1, where, columnLimit))
  }
  const maxRowHeightTwips = section
    ? Math.max(1, section.pageHeight - section.marginTop - section.marginBottom)
    : 13200

  type BorderSide = { style: string; szEighths?: number; color?: string }
  /** Apply borders to selected cells: all/outer/inner compute the four sides per cell from selection geometry; none clears explicitly.
   *  top/bottom/left/right apply only to that edge of the selection. insideH/insideV
   *  write the table-level tblBorders attr (per-cell insideH/insideV has no renderer):
   *  they apply to the whole table, as their tips state. */
  const applyCellBorders = (
    mode:
      | 'all'
      | 'outer'
      | 'inner'
      | 'none'
      | 'top'
      | 'bottom'
      | 'left'
      | 'right'
      | 'insideH'
      | 'insideV',
  ) => {
    if (!canEdit || !isInTable(editor.state)) return
    editor.view.focus()
    const { state, view } = editor
    const rect = selectedRect(state)
    const solid: BorderSide = { style: 'single', szEighths: borderSz, color: borderColor }
    const none: BorderSide = { style: 'none' }
    if (mode === 'insideH' || mode === 'insideV') {
      const tablePos = rect.tableStart - 1
      const tableNode = state.doc.nodeAt(tablePos)
      if (!tableNode || tableNode.type.name !== 'docTable') return
      const prev = (tableNode.attrs.borders as Record<string, BorderSide> | null) ?? {}
      view.dispatch(
        state.tr.setNodeMarkup(tablePos, undefined, {
          ...tableNode.attrs,
          borders: { ...prev, [mode]: solid },
        }),
      )
      return
    }
    let tr = state.tr
    const seen = new Set<number>()
    for (let row = rect.top; row < rect.bottom; row++) {
      for (let col = rect.left; col < rect.right; col++) {
        const cellPos = rect.map.map[row * rect.map.width + col]
        if (seen.has(cellPos)) continue
        seen.add(cellPos)
        const pos = rect.tableStart + cellPos
        const node = state.doc.nodeAt(pos)
        if (!node) continue
        const cellRect = rect.map.findCell(cellPos)
        const edge = {
          top: cellRect.top <= rect.top,
          bottom: cellRect.bottom >= rect.bottom,
          left: cellRect.left <= rect.left,
          right: cellRect.right >= rect.right,
        }
        const next: Record<string, BorderSide> = {
          ...((node.attrs.borders as Record<string, BorderSide> | null) ?? {}),
        }
        for (const side of ['top', 'bottom', 'left', 'right'] as const) {
          if (mode === 'all') next[side] = solid
          else if (mode === 'none') next[side] = none
          else if (mode === 'outer' && edge[side]) next[side] = solid
          else if (mode === 'inner' && !edge[side]) next[side] = solid
          else if (mode === side && edge[side]) next[side] = solid
        }
        tr = tr.setNodeMarkup(pos, undefined, { ...node.attrs, borders: next })
      }
    }
    if (mode === 'none') {
      // table-level inside lines (Inside Horizontal/Vertical) would otherwise survive No Borders
      const tablePos = rect.tableStart - 1
      const tableNode = tr.doc.nodeAt(tablePos)
      const prev = tableNode?.attrs.borders as Record<string, BorderSide> | null | undefined
      if (tableNode?.type.name === 'docTable' && prev && (prev.insideH || prev.insideV)) {
        const { insideH: _h, insideV: _v, ...rest } = prev
        tr = tr.setNodeMarkup(tablePos, undefined, {
          ...tableNode.attrs,
          borders: Object.keys(rest).length ? rest : null,
        })
      }
    }
    view.dispatch(tr)
  }

  /** Set row height for selected rows (twips; 0/empty = clear) */
  const applyRowHeight = (height: number | null) => {
    if (!canEdit || !isInTable(editor.state)) return
    editor.view.focus()
    const { state, view } = editor
    const rect = selectedRect(state)
    const twips = height && height > 0 ? Math.min(height, maxRowHeightTwips) : null
    let tr = state.tr
    rect.table.forEach((rowNode, offset, idx) => {
      if (idx < rect.top || idx >= rect.bottom) return
      tr = tr.setNodeMarkup(rect.tableStart + offset, undefined, {
        ...rowNode.attrs,
        heightTwips: twips,
      })
    })
    view.dispatch(tr)
  }

  /** Set column width for selected columns (twips): writes the matching colwidth slot of every cell in the column */
  const applyColumnWidth = (twips: number | null) => {
    if (!canEdit || !isInTable(editor.state) || !twips || twips <= 0) return
    editor.view.focus()
    const px = Math.max(1, Math.round(twipsToPx(twips)))
    setSelectedColumnWidth(px, sectionContentWidthPx)(editor.state, editor.view.dispatch)
  }

  /** Current cell properties (echoed in the size inputs) */
  const activeCellInfo =
    fs.cellKey === null
      ? null
      : {
          key: fs.cellKey,
          heightTwips: fs.cellHeightTwips,
          widthTwips: fs.cellWidthPx === null ? null : pxToTwips(fs.cellWidthPx),
          vAlign: fs.cellVAlign,
        }

  const tableAttrs = inTable ? editor.getAttributes('docTable') : {}
  const tableHeader = inTable ? repeatHeaderState(editor.state) : { enabled: false, active: false }
  const tableLook = (tableAttrs.tblLook as TableLook | null) ?? {
    firstRow: true,
    lastRow: false,
    firstColumn: true,
    lastColumn: false,
    bandedRows: true,
    bandedColumns: false,
  }
  const tableAutoFitMode: TableAutoFitMode =
    tableAttrs.tblAutoFit === 'contents' || tableAttrs.tblAutoFit === 'window'
      ? tableAttrs.tblAutoFit
      : 'fixed'
  const tableAutoFitLabel =
    TABLE_AUTO_FIT_OPTIONS.find(([mode]) => mode === tableAutoFitMode)?.[1] ??
    'ribbonFixedColumnWidth'

  const applyTableProperties = (value: TablePropertiesValue) => {
    if (!canEdit || !inTable) return
    let measuredWidthPx = Number(tableAttrs.widthPx) || 0
    if (!(measuredWidthPx > 0)) {
      try {
        const rect = selectedRect(editor.state)
        const tableDom = editor.view.nodeDOM(rect.tableStart - 1)
        if (tableDom instanceof HTMLElement) {
          const zoomEl = document.querySelector('.doc-zoom') as HTMLElement | null
          const zoom = zoomEl ? parseFloat(getComputedStyle(zoomEl).zoom || '1') || 1 : 1
          measuredWidthPx = tableDom.getBoundingClientRect().width / zoom
        }
      } catch {
        // A malformed table falls back to the section width below.
      }
    }
    measuredWidthPx = Math.max(1, Math.round(measuredWidthPx || sectionContentWidthPx))
    const positionedWidthPx =
      value.autoFit === 'window' ? Math.round(sectionContentWidthPx) : measuredWidthPx
    runTableCommand(setTableAutoFit(value.autoFit, sectionContentWidthPx))
    const twips = (cm: number) => Math.max(0, Math.round(cm * TWIPS_PER_CM))
    const signedTwips = (cm: number) => Math.round(cm * TWIPS_PER_CM)
    const floatX =
      value.wrap === 'right' && Math.abs(value.positionXCm) < 0.001
        ? value.autoFit === 'window'
          ? 0
          : Math.max(0, Math.round((sectionContentWidthPx - positionedWidthPx) * 15))
        : signedTwips(value.positionXCm)
    const keepFloatSuppressed = value.floatSuppressed && value.wrap !== 'none'
    runTableCommand(
      updateSelectedTableAttrs({
        tblFloatWidthPx: value.wrap === 'right' ? positionedWidthPx : null,
        cellMar: {
          top: twips(value.marginTopCm),
          right: twips(value.marginRightCm),
          bottom: twips(value.marginBottomCm),
          left: twips(value.marginLeftCm),
        },
        cellMarEdited: true,
        tblFloat: keepFloatSuppressed ? null : value.wrap,
        tblFloatSource: value.wrap,
        tblFloatSuppressed: keepFloatSuppressed,
        tblFloatXTwips: value.wrap === 'none' ? null : floatX,
        tblFloatYTwips: value.wrap === 'none' ? null : signedTwips(value.positionYCm),
        tblFloatHorzAnchor:
          value.wrap === 'none' ? null : (tableAttrs.tblFloatHorzAnchor ?? 'margin'),
        tblFloatVertAnchor:
          value.wrap === 'none' ? null : (tableAttrs.tblFloatVertAnchor ?? 'margin'),
        tblFloatDistance:
          value.wrap === 'none'
            ? null
            : {
                top: twips(value.distanceCm),
                right: twips(value.distanceCm),
                bottom: twips(value.distanceCm),
                left: twips(value.distanceCm),
              },
        tblFloatEdited: true,
      }),
    )
    setTablePropertiesOpen(false)
  }

  const activeCharStyleId = fs.charStyleId
  const presetAccent = themeColors?.accent1?.trim().toUpperCase() || DEFAULT_PRESET_ACCENT

  /**
   * Character styles shown in the gallery.
   * Use doc's own character styles (type=character) if any, otherwise show
   * the two built-in presets so the gallery is never empty.
   */
  const charStyleItems: Array<{ key: string; label: string; previewStyle: CSSProperties }> =
    (() => {
      // Collect non-Hyperlink character styles from the document
      const docItems: Array<{ key: string; label: string; previewStyle: React.CSSProperties }> = []
      if (styles) {
        for (const [id, info] of styles) {
          if (info.type !== 'character') continue
          if (id === 'Hyperlink' || id === 'FollowedHyperlink' || id === 'DefaultParagraphFont')
            continue
          // Word rule: semiHidden and linked character shells ("Heading 1 Char") stay out of the style gallery
          if (info.semiHidden || info.linkedCharShell) continue
          const css: CSSProperties = {}
          if (info.display?.bold) css.fontWeight = 'bold'
          if (info.display?.italic) css.fontStyle = 'italic'
          if (info.display?.underline) css.textDecoration = 'underline'
          if (info.display?.color) css.color = `#${info.display.color}`
          docItems.push({ key: `char:${id}`, label: info.name, previewStyle: css })
        }
      }
      if (docItems.length > 0) return docItems
      // Fallback: built-in presets
      return CHAR_STYLE_PRESETS.map((p) => ({
        key: `char:${p.styleId}`,
        label: t(p.labelKey),
        previewStyle: p.display(presetAccent),
      }))
    })()

  // Presets carry no styleId (they apply plain italic/bold + accent color), so
  // detect their active state from the format state instead of charStyleId.
  const usingPresetFallback = charStyleItems[0]?.key === `char:${CHAR_STYLE_PRESETS[0].styleId}`
  const presetActive = (mark: 'italic' | 'bold'): boolean =>
    usingPresetFallback &&
    !activeCharStyleId &&
    (mark === 'italic' ? fs.italic : fs.bold) &&
    (fs.textColor ?? '').toUpperCase() === presetAccent
  const activeStyleKey =
    fs.headingLevel !== null
      ? `h${fs.headingLevel}`
      : activeCharStyleId
        ? `char:${activeCharStyleId}`
        : presetActive('bold')
          ? 'char:__preset_strong'
          : presetActive('italic')
            ? 'char:__preset_emphasis'
            : 'p'

  const bodyRef = useRef<HTMLDivElement>(null)
  const [inlineStyles, setInlineStyles] = useState(0)
  const [edges, setEdges] = useState(0)
  const lastFit = useRef({ width: 0, cards: 0, previous: -1 })
  const syncEdges = () => {
    const body = bodyRef.current
    if (!body) return
    const left = Math.abs(body.scrollLeft)
    const next = (left > 1 ? 1 : 0) | (body.scrollWidth - left > body.clientWidth + 1 ? 2 : 0)
    setEdges(old => old === next ? old : next)
  }
  const fitBody = () => {
    const body = bodyRef.current
    if (!body || !body.clientWidth) return
    wrapBigCaptions(body)
    fitRibbon(body)
    let room = styleCardRoom(body)
    const last = lastFit.current
    if (room == null) last.previous = -1
    else if (room !== last.cards) {
      if (room === last.previous && body.clientWidth === last.width) room = Math.min(room, last.cards)
      if (room !== last.cards) {
        lastFit.current = { cards: room, width: body.clientWidth, previous: last.cards }
        setInlineStyles(room)
      }
    }
    syncEdges()
  }
  const latestFit = useRef(fitBody)
  latestFit.current = fitBody
  useLayoutEffect(() => { if (bodyRef.current) bodyRef.current.scrollLeft = 0 }, [tab])
  useLayoutEffect(() => latestFit.current())
  useEffect(() => {
    const body = bodyRef.current
    if (!body) return
    const resize = new ResizeObserver(() => latestFit.current())
    resize.observe(body)
    return () => resize.disconnect()
  }, [])
  const scrollBand = (amount: number) => {
    const body = bodyRef.current
    if (body) body.scrollBy({ left: amount * body.clientWidth * 0.7, behavior: 'instant' })
  }

  const currentSize = fs.fontSizePt
  const sizeNames = lang.startsWith('zh') ? Object.entries(CHINESE_FONT_SIZE_MAP)
    .map(([name, pt]) => [lang === 'zh-TW' ? name.replace('号', '號') : name, pt] as const) : []
  const sizeLabel = sizeNames.find(([, pt]) => pt === currentSize)?.[0] ?? formatFontSizeDisplay(currentSize, lang)
  const currentFont = fs.fontFamily
  // The "(Body)" entry means "no explicit run font — inherit the document's body
  // font", so it has to name that font rather than a fixed one: docDefaults is what
  // actually renders, the theme's minor font is what "+Body" resolves to.
  const bodyFontName = docDefaults?.asciiFont?.trim() || themeFonts?.minor?.trim() || 'Calibri'
  // computed unconditionally (not inside the dropdown render): cheap, and the
  // render-isolation test uses fontFamiliesFor calls as its render probe
  const fontFamilies = fontFamiliesFor(lang)
  const { families: systemFontFamilies, load: loadSystemFonts } = useSystemFontFamilies()
  // unset align follows the paragraph direction: start is left in LTR, right in RTL
  const activeAlign = fs.align ?? (fs.bidi ? 'right' : 'left')
  const activeSpacing = fs.lineSpacing

  /** merge new attrs into the docTextStyle mark, preserving the rest.
   * Only the patch is passed: setMark merges per existing mark and with the caret's
   * stored mark. Rebuilding from getAttributes read-back dropped the previous call's
   * value on a collapsed cursor (stored-mark changes don't re-render). */
  const setTextStyle = (patch: Record<string, unknown>) => {
    chain().setMark('docTextStyle', patch).run()
    setDropdown(null)
  }

  // GenOffice 0688a850: blur cancels a draft. Enter explicitly applies it,
  // including an unchanged value across mixed formatting.
  const comboKey = (event: import('react').KeyboardEvent<HTMLInputElement>, commit: (raw: string) => void) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 ||
        (event.key !== 'Enter' && event.key !== 'Escape')) return
    event.preventDefault()
    event.stopPropagation()
    if (event.repeat) return
    const raw = event.currentTarget.value.trim()
    event.currentTarget.blur()
    setDropdown(null)
    if (event.key === 'Enter' && canEdit) commit(raw)
    else chain().run()
  }
  const commitSize = (text: string) => {
    const raw = text.normalize('NFKC')
    const pt = sizeNames.find(([name]) => name === raw)?.[1]
      ?? Number(raw.replace(/\s*(pt|磅)$/i, ''))
    if (!Number.isFinite(pt) || pt <= 0) {
      chain().run()
      return
    }
    setTextStyle({ sizeHalfPoints: Math.round(Math.min(1638, Math.max(1, pt)) * 2) })
  }

  /** font picks target only their script's rFonts slot (Word never flattens the other one) */
  const setFont = (name: string | null) => {
    if (!name) setTextStyle({ font: null, fontAscii: null })
    else if (isEastAsianFontName(name)) setTextStyle({ font: name })
    else setTextStyle({ fontAscii: name })
  }

  /** apply paragraph-level attrs to every paragraph in the selection (textbox sub-editor included) */
  const setParaAttr = (attrs: Record<string, unknown>) => {
    if (canEdit) setParaAttrs(ed, attrs)
    setDropdown(null)
  }

  const applyStyle = (key: string) => {
    if (key.startsWith('char:')) {
      const styleId = key.slice(5)
      const preset = CHAR_STYLE_PRESETS.find((p) => p.styleId === styleId)
      if (preset) {
        // Presets are plain italic/bold marks + accent color; toggle off when already active
        if (activeStyleKey === key) {
          chain().unsetMark(preset.mark).setMark('docTextStyle', { color: null }).run()
        } else {
          // switching presets must drop the other's mark, otherwise both stay
          // active and the gallery highlight sticks on the wrong card
          let c = chain()
          for (const p of CHAR_STYLE_PRESETS) if (p !== preset) c = c.unsetMark(p.mark)
          c.setMark(preset.mark).setMark('docTextStyle', { color: presetAccent }).run()
        }
        return
      }
      // Toggle: if already active, remove the mark; else set it
      if (activeCharStyleId === styleId) {
        chain().unsetMark('docTextStyle').run()
      } else {
        chain().setMark('docTextStyle', { styleId }).run()
      }
      return
    }
    if (sub || !canEdit) return // textboxes have no heading styles
    applyParagraphStyle(editor, key as 'p' | 'h1' | 'h2' | 'h3')
  }

  /** Style cards, shared by the inline gallery and its overflow menu */
  const renderStyleCards = (inMenu: boolean, limit = Infinity) => {
    const apply = (key: string) => {
      applyStyle(key)
      if (inMenu) setDropdown(null)
    }
    return (
      <>
        {STYLE_GALLERY.slice(0, limit).map((s) => (
          <button
            key={s.key}
            className={`style-card ${activeStyleKey === s.key ? 'active' : ''}`}
            disabled={!canEdit || !!sub}
            onClick={() => apply(s.key)}
          >
            <span className={`style-card-preview ${s.className}`}>{t('ribbonStylePreview')}</span>
            <span className="style-card-label">{t(s.labelKey)}</span>
          </button>
        ))}
        {charStyleItems.slice(0, Math.max(0, limit - STYLE_GALLERY.length)).map((s) => (
          <button
            key={s.key}
            className={`style-card style-card-char ${activeStyleKey === s.key ? 'active' : ''}`}
            disabled={!canEdit}
            data-tip={s.label}
            onClick={() => apply(s.key)}
          >
            <span className="style-card-preview" style={s.previewStyle}>
              Aa
            </span>
            <span className="style-card-label">{s.label}</span>
          </button>
        ))}
      </>
    )
  }

  const toggleList = (kind: 'bullet' | 'ordered') => {
    if (sub) return // textboxes have no list numbering
    if (editor.isActive('docListItem', { kind })) {
      chain().setNode('docParagraph').run()
      return
    }
    // reuse the numId of an existing same-kind instance in the body; otherwise adopt a document definition / create one (writes numbering.xml)
    const numId = findNumIdOfKind(blocks, kind) ?? allocateNumId?.(kind) ?? null
    chain().setNode('docListItem', { kind, numId, ilvl: 0 }).run()
  }

  /** the gallery "None" card: drop list formatting, back to a plain paragraph */
  const clearList = () => {
    if (sub) return
    if (editor.isActive('docListItem')) chain().setNode('docParagraph').run()
  }

  /** Custom levels picked in the gallery/dialog → create a definition and apply it to the current paragraph */
  const applyListPreset = (levels: CustomNumberingLevel[]) => {
    if (sub) return
    const numId = createListDef?.(levels) ?? null
    if (!numId) return
    const kind = levels[0]?.numFmt === 'bullet' ? 'bullet' : 'ordered'
    const ilvl = editor.isActive('docListItem')
      ? Number(editor.getAttributes('docListItem').ilvl) || 0
      : 0
    chain().setNode('docListItem', { kind, numId, ilvl }).run()
  }

  const changeIndent = (delta: 1 | -1) => {
    if (sub || !canEdit) return
    stepParagraphIndent(editor, delta)
  }

  const applyFontStep = (step: (base: number) => number) => {
    // Every applied size change re-paginates the whole document synchronously —
    // ~700ms per click on table-heavy documents — so clicking A+/A- in a burst
    // froze the UI for seconds. Apply the first click immediately (a single
    // click keeps instant feedback); clicks landing inside the coalesce window
    // only advance the pending size, and one trailing apply lays out the final
    // size. `pending` also covers fs.fontSizePt lagging the last apply within
    // the window.
    const st = fontStepRef.current
    if (!canEdit || (!hfEd && (!ed.isEditable || ed.view.composing))) return
    if (st.timer !== null && (st.doc !== ed.state.doc ||
        st.anchor !== ed.state.selection.anchor || st.head !== ed.state.selection.head)) {
      window.clearTimeout(st.timer)
      st.timer = null
      st.pending = null
    }
    const next = step(st.pending ?? currentSize)
    if (next === (st.pending ?? currentSize)) return
    st.pending = next
    if (st.timer === null) {
      st.applied = next
      setTextStyle({ sizeHalfPoints: Math.round(next * 2) })
    } else {
      window.clearTimeout(st.timer)
    }
    // Snapshot after the (possible) leading apply: the deferred apply is only
    // valid while nothing else has touched the editor. A selection move, an
    // undo, or a size set another way each shows up as a selection or document
    // change and must invalidate the pending step instead of being overwritten.
    const target = ed
    st.anchor = target.state.selection.anchor
    st.head = target.state.selection.head
    st.doc = target.state.doc
    st.timer = window.setTimeout(() => {
      st.timer = null
      const pending = st.pending
      st.pending = null
      if (pending === null || pending === st.applied || !canEdit || target.isDestroyed) return
      if (!hfEd && (!target.isEditable || target.view.composing || !target.view.dom.isConnected)) return
      if (
        target.state.selection.anchor !== st.anchor ||
        target.state.selection.head !== st.head ||
        target.state.doc !== st.doc
      )
        return
      st.applied = pending
      // deliberately no focus(): a deferred apply must never pull focus back
      target
        .chain()
        .setMark('docTextStyle', { sizeHalfPoints: Math.round(pending * 2) })
        .run()
    }, FONT_STEP_COALESCE_MS)
  }

  /** A+/A- and ⇧⌘. / ⇧⌘,: walk Word's preset size list */
  const stepFontSize = (dir: 1 | -1) =>
    applyFontStep((base) => stepSizeInList(base, dir, lang))

  /** Word's ⌘] / ⌘[: exactly one point, within Word's 1–1638pt range */
  const nudgeFontSize = (dir: 1 | -1) =>
    applyFontStep((base) => Math.min(Math.max(Math.round(base) + dir, 1), 1638))

  useEffect(() => {
    if (!actionsRef) return
    actionsRef.current.stepFontSize = stepFontSize
    actionsRef.current.nudgeFontSize = nudgeFontSize
  })

  const toggleVertAlign = (kind: 'superscript' | 'subscript') => {
    setTextStyle({ vertAlign: fs.vertAlign === kind ? null : kind })
  }

  /** format painter: pick up formatting now, apply to the next selection; double-click locks */
  const togglePainter = (locked?: boolean) => {
    if (painter) {
      setPainter(null)
      return
    }
    if (!canEdit) return
    const { state } = editor
    const { $from, $head, from, to, empty } = state.selection
    // Word picks up the FIRST character's formatting of a range selection (a
    // triple-clicked paragraph whose last run is plain must still pick up the
    // leading run's look); a collapsed caret reads the marks at the caret.
    const picked: Mark[] = []
    if (empty) {
      picked.push(...$head.marks())
    } else {
      let found = false
      state.doc.nodesBetween(from, to, (node) => {
        if (found) return false
        if (node.isText) {
          found = true
          picked.push(...node.marks)
          return false
        }
        return true
      })
    }
    // Paragraph formatting is picked up per Word's ¶-mark rule: a caret pickup
    // or a cross-paragraph selection carries the block identity (heading
    // level / list numbering / styleId) — which then applies to whole target
    // paragraphs. A PARTIAL in-paragraph drag copies character formatting
    // only — but a selection covering the paragraph's ENTIRE content counts
    // as including the ¶ mark, exactly like Word's triple-click ("select whole
    // paragraph → painter" dropped line spacing/indents while a caret pickup
    // carried them — backwards to any user).
    const { $to } = state.selection
    const coversWholeParagraph =
      !empty &&
      $from.parent.isTextblock && // AllSelection's parent is the doc
      $from.sameParent($to) &&
      $from.parentOffset === 0 &&
      $to.parentOffset === $to.parent.content.size
    const includesParaMark = empty || !$from.sameParent($to) || coversWholeParagraph
    const marks = picked
      .filter((m) => PAINTER_MARK_TYPES.includes(m.type.name) && m.type.name !== 'docTextStyle')
      .map((m) => ({ type: m.type.name, attrs: { ...m.attrs } as Record<string, unknown> }))
    const tsMark = picked.find((m) => m.type.name === 'docTextStyle')
    const ts: Record<string, unknown> = { ...(tsMark?.attrs ?? {}) }
    // raw rPr pass-through belongs to the source run; stamping it on foreign
    // runs would smuggle unmodeled properties across the document
    delete ts.rawRPr
    if (!includesParaMark) {
      // Char-only brush: resolve the EFFECTIVE character formatting (direct
      // marks → character style → paragraph style → docDefaults) and record it
      // as direct formatting, so the brush reproduces what the source LOOKS
      // like even when that look comes from a style. Without this, picking up
      // plain body text (no marks at all) and brushing heading-styled text
      // changes nothing. When the block travels (¶ pickup) it carries the
      // style itself, so no resolved values are stamped there.
      const styleDisplayOf = (id: unknown) =>
        typeof id === 'string' && id ? styles?.get(id)?.display : undefined
      const charStyle = styleDisplayOf(tsMark?.attrs.styleId)
      const paraStyle = styleDisplayOf($from.parent.attrs.styleId)
      for (const t of ['bold', 'italic', 'underline', 'strike'] as const) {
        const styleFlag =
          charStyle?.[t] ??
          paraStyle?.[t] ??
          (t === 'bold' ? docDefaults?.bold : t === 'italic' ? docDefaults?.italic : undefined)
        if (styleFlag && !picked.some((m) => m.type.name === t)) marks.push({ type: t, attrs: {} })
      }
      ts.sizeHalfPoints ??=
        charStyle?.sizeHalfPoints ??
        paraStyle?.sizeHalfPoints ??
        docDefaults?.sizeHalfPoints ??
        null
      ts.color ??= charStyle?.color ?? paraStyle?.color ?? docDefaults?.color ?? null
      ts.fontAscii ??=
        charStyle?.fontAscii ?? paraStyle?.fontAscii ?? docDefaults?.asciiFont ?? null
      if (ts.font == null) {
        // an empty-EA-theme-slot backfill face is not a document font choice — don't stamp it
        if (charStyle?.font && !charStyle.eaSlotEmpty) ts.font = charStyle.font
        else if (paraStyle?.font && !paraStyle.eaSlotEmpty) ts.font = paraStyle.font
        else if (docDefaults?.eastAsiaFont && !docDefaults.eaSlotEmpty)
          ts.font = docDefaults.eastAsiaFont
      }
      ts.csFont ??= charStyle?.csFont ?? paraStyle?.csFont ?? null
      ts.charSpacingTwips ??= charStyle?.charSpacingTwips ?? paraStyle?.charSpacingTwips ?? null
    }
    if (Object.values(ts).some((v) => v != null)) marks.push({ type: 'docTextStyle', attrs: ts })
    const para = $from.parent
    let block: PainterState['block'] = null
    const extra = PAINTER_BLOCK_EXTRA[para.type.name]
    if (includesParaMark && extra) {
      const attrs: Record<string, unknown> = {}
      for (const k of [...PAINTER_PARA_KEYS, ...extra]) attrs[k] = para.attrs[k]
      block = { type: para.type.name, attrs }
    }
    setPainter({ marks, block, locked: !!locked })
  }


  useEffect(() => {
    if (!painter) return
    let selectingWithMouse = false
    let downAt: { x: number; y: number } | null = null
    let finished = false
    let keyboardTimer: ReturnType<typeof setTimeout> | null = null

    /** the sentence containing the clicked position (a painter click brushes
     *  that sentence; a drag brushes the selection) */
    const sentenceRangeAt = ($pos: ResolvedPos): { from: number; to: number } | null => {
      const para = $pos.parent
      if (!para.isTextblock) return null
      // leaf nodes (images, breaks) become one placeholder char so offsets line up
      const text = para.textBetween(0, para.content.size, undefined, '￼')
      const END = /[。．！？!?…]/
      const CLOSE = /[”』」）)》〉】'"]/
      // '.' ends a sentence unless a digit follows (1.5, 3.14 stay intact)
      const at = (k: number) =>
        END.test(text[k]) || (text[k] === '.' && !/\d/.test(text[k + 1] ?? ''))
      // A straight quote is ambiguous: it counts as a CLOSING quote only when
      // it directly follows a terminator (or another closer, `…。”"`) — so the
      // opening quote of `"Hi…` / `。 "next sentence` stays inside the brushed
      // range.
      // The CJK/paired closers are unambiguous.
      const closingAt = (k: number): boolean => {
        const ch = text[k] ?? ''
        if (!CLOSE.test(ch)) return false
        if (!/['"]/.test(ch)) return true
        return at(k - 1) || (k > 0 && closingAt(k - 1))
      }
      // A click landing in a sentence's trailing closers/spaces (`…。」▏ next`)
      // belongs to THAT sentence, not the next one: re-anchor on its terminator
      let anchor = $pos.parentOffset
      {
        let j = anchor
        while (j > 0 && (closingAt(j) || /[ \t]/.test(text[j] ?? ''))) j--
        if (j < anchor && at(j)) anchor = j
      }
      let start = anchor
      while (start > 0 && !at(start - 1)) start--
      while (start < text.length && closingAt(start)) start++
      // Word convention: the trailing space belongs to the sentence, the
      // leading one to the previous sentence
      while (start < text.length && /\s/.test(text[start])) start++
      let end = anchor
      while (end < text.length && !at(end)) end++
      if (end < text.length) end++
      while (end < text.length && closingAt(end)) end++
      while (end < text.length && /[ \t]/.test(text[end])) end++
      if (start >= end) {
        // clicked in the empty tail after the final delimiter (or an empty
        // paragraph): nothing to mark, but the paragraph format still applies
        start = end = $pos.parentOffset
      }
      const base = $pos.start()
      return { from: base + start, to: base + end }
    }

    const applyRange = (from: number, to: number, caretAfter: number | null) => {
      if (finished || !editor.isEditable) return
      if (!painter.locked) {
        finished = true
        if (keyboardTimer) clearTimeout(keyboardTimer)
        setPainter(null)
      }
      let c = editor.chain().focus().setTextSelection({ from, to })
      if (to > from) {
        // strip only formatting marks, then re-add the picked-up ones: semantic
        // marks on the target (links, comments, revisions) survive the brush
        for (const t of PAINTER_MARK_TYPES) c = c.unsetMark(t)
        for (const m of painter.marks) c = c.setMark(m.type, m.attrs)
      }
      c = c.command(({ tr }) => {
        const block = painter.block
        if (!block) return true
        const type = editor.schema.nodes[block.type]
        if (!type) return true
        const sel = tr.selection
        const jobs: Array<{ pos: number; attrs: Record<string, unknown> }> = []
        tr.doc.nodesBetween(sel.from, sel.to, (node, pos) => {
          if (!(node.type.name in PAINTER_BLOCK_EXTRA)) return true
          // keep the target's identity attrs, overwrite every formatting attr
          // (explicit nulls in block.attrs reset what the source didn't set)
          jobs.push({ pos, attrs: { ...node.attrs, ...block.attrs } })
          return false
        })
        for (const job of jobs) tr.setNodeMarkup(job.pos, type, job.attrs)
        return true
      })
      if (caretAfter != null) c = c.setTextSelection(caretAfter)
      c.run()
    }

    const onMouseDown = (event: MouseEvent) => {
      if (!editor.view.dom.contains(event.target as globalThis.Node)) return
      selectingWithMouse = true
      downAt = { x: event.clientX, y: event.clientY }
      if (keyboardTimer) clearTimeout(keyboardTimer)
    }
    const onMouseUp = (event: MouseEvent) => {
      if (!selectingWithMouse || !downAt) return
      selectingWithMouse = false
      const press = downAt
      downAt = null
      const dist = Math.abs(event.clientX - press.x) + Math.abs(event.clientY - press.y)
      requestAnimationFrame(() => {
        if (finished || !editor.isEditable) return
        const { from, to } = editor.state.selection
        const moved = from !== initial.from || to !== initial.to
        if (from !== to && moved) {
          applyRange(from, to, null)
          return
        }
        if (dist >= 5) return
        // A plain click brushes the clicked sentence. The position comes from
        // the press coordinates, not the selection: a fast click into a blurred
        // editor can reach this frame before ProseMirror has placed the caret,
        // and reading the stale selection here used to brush the source itself.
        const hit = editor.view.posAtCoords({ left: press.x, top: press.y })
        if (!hit) return
        const sentence = sentenceRangeAt(editor.state.doc.resolve(hit.pos))
        if (sentence) applyRange(sentence.from, sentence.to, hit.pos)
      })
    }
    // The pickup selection is still live when the painter is armed; only a
    // selection that has since MOVED is a target gesture (without this, any
    // stray selectionUpdate right after arming brushes the source itself)
    const initial = { from: editor.state.selection.from, to: editor.state.selection.to }
    const onSelectionUpdate = () => {
      if (selectingWithMouse || finished) return
      if (keyboardTimer) clearTimeout(keyboardTimer)
      keyboardTimer = setTimeout(() => {
        const { from, to } = editor.state.selection
        if (from === initial.from && to === initial.to) return
        if (from !== to) applyRange(from, to, null)
      }, 180)
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPainter(null)
      }
    }

    // Word-style paintbrush cursor over the text area while the painter is armed
    editor.view.dom.classList.add('doc-painter-cursor')
    editor.view.dom.addEventListener('mousedown', onMouseDown)
    window.addEventListener('mouseup', onMouseUp)
    window.addEventListener('keydown', onKeyDown)
    editor.on('selectionUpdate', onSelectionUpdate)
    return () => {
      if (keyboardTimer) clearTimeout(keyboardTimer)
      editor.view.dom.classList.remove('doc-painter-cursor')
      editor.view.dom.removeEventListener('mousedown', onMouseDown)
      window.removeEventListener('mouseup', onMouseUp)
      window.removeEventListener('keydown', onKeyDown)
      editor.off('selectionUpdate', onSelectionUpdate)
    }
  }, [painter, editor])

  const changeCase = (mode: CaseMode) => {
    if (!canEdit || hfEd || !ed.isEditable || ed.view.composing) return
    applyCase(ed, mode)
    setDropdown(null)
    // Closing the menu removes its focused button before the next frame.
    ed.view.focus()
  }

  const [pasteDialog, setPasteDialog] = useState<'special' | 'defaults' | null>(null)
  const clipboard = async (action: 'cut' | 'copy' | 'paste') => {
    if (action !== 'copy' && !canEdit) return
    if (action === 'paste') {
      // HF 编辑中:页眉/页脚面是独立的 contenteditable 子面,主编辑器的粘贴
      // 机器(ed.view.pasteHTML / insertImageFromDataUrl)对 duck-type shim
      // 不适用且会抛错——把剪贴板内容直接 execCommand 进当前编辑面(与在
      // 面上 Ctrl+V 的原生粘贴一致)。
      if (hfEd) {
        const surface = activeHfSurface()
        if (surface) {
          surface.focus()
          try {
            const item = (await navigator.clipboard.read())[0]
            const html =
              item && item.types.includes('text/html')
                ? await (await item.getType('text/html')).text()
                : ''
            const text =
              item && item.types.includes('text/plain')
                ? await (await item.getType('text/plain')).text()
                : ''
            if ((html || text) && document.activeElement === surface && surface.isConnected) {
              document.execCommand(html ? 'insertHTML' : 'insertText', false, html || text)
            }
          } catch {
            const text = await navigator.clipboard.readText().catch(() => '')
            if (text && document.activeElement === surface && surface.isConnected) document.execCommand('insertText', false, text)
          }
        }
        return
      }
      await pasteFromClipboard(ed)
    } else {
      if (!canCopy) return
      if (hfEd) activeHfSurface()?.focus()
      else ed.view.focus()
      document.execCommand(action)
    }
  }

  const markBtn = (name: string, active: boolean, title: string, label: ReactNode) => (
    <button
      className={`rb-icon ${active ? 'active' : ''}`}
      disabled={!canEdit}
      data-tip={title}
      aria-label={title}
      onClick={() => chain().toggleMark(name).run()}
    >
      {label}
    </button>
  )

  const shapeMarkBtn = (
    name: 'bold' | 'italic' | 'underline',
    active: boolean,
    title: string,
    label: ReactNode,
  ) => (
    <button
      className={`rb-icon ${active ? 'active' : ''}`}
      disabled={!canEdit}
      data-tip={title}
      aria-label={title}
      onClick={() => shapeTextCommand.toggleMark(name, active)}
    >
      {label}
    </button>
  )

  const shapeAlignBtn = (
    align: 'left' | 'center' | 'right' | 'justify',
    title: string,
    icon: ReactNode,
  ) => (
    <button
      className={`rb-icon ${shapeTextActive.align === align ? 'active' : ''}`}
      disabled={!canEdit}
      data-tip={title}
      aria-label={title}
      onClick={() => shapeTextCommand.setAlign(align)}
    >
      {icon}
    </button>
  )

  const zh = lang.startsWith('zh')
  const modeLabels: Record<DocMode, string> = zh
    ? { editing: '编辑', reviewing: '审阅', viewing: '查看' }
    : { editing: 'Editing', reviewing: 'Reviewing', viewing: 'Viewing' }
  const docMode = docModeOf(readMode, trackChanges)
  const applyDocMode = (m: DocMode) => {
    if (m === 'viewing') {
      onReadMode(true)
      return
    }
    if (readMode) onReadMode(false)
    if (m === 'reviewing') {
      if (!trackChanges) onTrackChanges(true)
    } else if (trackChanges && !trackChangesForced) {
      onTrackChanges(false)
    }
  }
  // the tab row, in order: what ribbon-tab-fit may move into the more menu
  const rowTabs: string[] = [
    ...TABS.filter((name) => name !== 'file'),
    ...(inTable ? TABLE_TABS : []),
    ...(inImage ? IMAGE_TABS : []),
    ...(inShape ? SHAPE_TABS : []),
    ...(activeHfEditing || tab === 'headerFooter' ? HF_TABS : []),
  ]
  const tabsRowRef = useRef<HTMLDivElement>(null)
  const [tabsOut, setTabsOut] = useState<string[]>([])
  const tabFitKey = useRef('')
  const tabRowState = `${lang}|${showComments}|${tab}|${docMode}|${rowTabs.map((name) => t(TAB_LABEL_KEYS[name])).join('|')}`
  const fitTabs = () => {
    const row = tabsRowRef.current
    if (!row) return
    const key = `${row.clientWidth}|${tabRowState}`
    if (tabFitKey.current === key) return
    tabFitKey.current = key
    const out = fitTabRow(row, rowTabs, tab)
    setTabsOut((prev) => (prev.join() === out.join() ? prev : out))
  }
  const fitTabsRef = useRef(fitTabs)
  fitTabsRef.current = fitTabs
  // every render: a contextual tab, a tab switch or a new language changes what fits
  useLayoutEffect(() => fitTabsRef.current())
  const focusTab = useRef<string | null>(null)
  useLayoutEffect(() => {
    if (focusTab.current !== tab) return
    focusTab.current = null
    tabsRowRef.current?.querySelector<HTMLButtonElement>(`[data-tab="${tab}"]`)?.focus({ preventScroll: true })
  }, [tab])
  useEffect(() => {
    const row = tabsRowRef.current
    if (!row || typeof ResizeObserver === 'undefined') return
    const watch = new ResizeObserver(() => fitTabsRef.current())
    watch.observe(row)
    return () => watch.disconnect()
  }, [])
  // Keep menus within the embedded pane even when its width changes mid-command.
  useLayoutEffect(() => {
    const row = tabsRowRef.current
    const menu = row?.parentElement?.querySelector<HTMLElement>('.file-menu, .style-gallery-menu, .table-picker, .layout-menu, .paste-menu, .case-menu, .nine-align-pop, .rb-font-size-menu, .rb-font-family-menu')
    if (!row || !menu) return
    const position = () => {
      const host = row.getBoundingClientRect()
      menu.style.translate = ''
      menu.style.maxWidth = Math.max(0, host.width - 8) + 'px'
      const rect = menu.getBoundingClientRect()
      const x = Math.max(host.left + 4 - rect.left, Math.min(0, host.right - 4 - rect.right))
      menu.style.translate = x + 'px'
      menu.style.maxHeight = Math.max(0, Math.min(innerHeight - rect.top - 8, innerHeight * .8)) + 'px'
      menu.style.overflowY = 'auto'
    }
    position()
    const observer = new ResizeObserver(position)
    observer.observe(row)
    window.addEventListener('resize', position)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', position)
    }
  }, [dropdown, tabsOut])
  // every tab back on the row: the » leaves, and its menu must not reopen with it later
  useEffect(() => {
    if (tabsOut.length === 0) setDropdown((v) => (v === 'tabsMore' ? null : v))
  }, [tabsOut])
  /** a tab picked from the more menu: the same as pressing it on the row */
  const pickMenuTab = (name: string) => {
    focusTab.current = name
    collapse.onTabPress(false)
    if ((TABS as readonly string[]).includes(name))
      lastRegularTab.current = name as (typeof TABS)[number]
    setTab(name as RibbonTab)
    setDropdown(null)
  }

  return (
    <div className={`ribbon ${collapse.rootClass}`} ref={collapse.rootRef}>
      <div
        className={`ribbon-tabs ${IN_TAB ? '' : IS_MAC ? 'ribbon-tabs-mac' : 'ribbon-tabs-win'}`}
        ref={tabsRowRef}
        onKeyDown={(event) => {
          const target = event.target
          if (!(target instanceof HTMLButtonElement)) return
          const wrap = target.closest('.file-tab-wrap, .mode-menu-wrap')
          if (!wrap) return
          const trigger = wrap.querySelector<HTMLButtonElement>(':scope > button')
          if (!trigger) return
          const items = Array.from(wrap.querySelectorAll<HTMLButtonElement>('.file-menu button'))
          if (!items.length && !['Enter', ' '].includes(event.key)) return
          menuKey(event, target, items, () => {
            setDropdown(null)
            trigger.focus({ preventScroll: true })
          })
        }}
        onClickCapture={(event) => {
          const target = event.target
          if (!(target instanceof Element)) return
          const panel = target.closest('.file-menu')
          if (panel && target.closest('button:enabled')) {
            panel.parentElement?.querySelector<HTMLButtonElement>(':scope > button')?.focus({ preventScroll: true })
          }
        }}
        onBlur={(event) => {
          const wrap = event.target.closest('.file-tab-wrap, .mode-menu-wrap')
          if (wrap && event.relatedTarget && !wrap.contains(event.relatedTarget)) setDropdown(null)
        }}
        onDoubleClick={collapse.onTabsDoubleClick}
      >
        {!IS_MAC && (
          <div className="file-tab-wrap">
            <button
              className={`ribbon-tab ribbon-tab-file ${dropdown === 'file' ? 'open' : ''}`}
              aria-haspopup="menu"
              aria-expanded={dropdown === 'file'}
              onClick={() => setDropdown((v) => (v === 'file' ? null : 'file'))}
            >
              {t('ribbonTabFile')}
            </button>
            {dropdown === 'file' && (
              <div data-rb-panel="" className="file-menu" role="menu">
                <button role="menuitem"
                  onClick={() => {
                    setDropdown(null)
                    onOpen()
                  }}
                >
                  {t('ribbonOpen')} <span className="file-menu-key">Ctrl+O</span>
                </button>
                <button role="menuitem"
                  disabled={!hasDoc}
                  onClick={() => {
                    setDropdown(null)
                    onSave()
                  }}
                >
                  {t('ribbonSave')} <span className="file-menu-key">Ctrl+S</span>
                </button>
                <button role="menuitem"
                  disabled={!hasDoc}
                  onClick={() => {
                    setDropdown(null)
                    onSaveAs()
                  }}
                >
                  {t('ribbonSaveAs')} <span className="file-menu-key">Ctrl+Shift+S</span>
                </button>
                <button role="menuitem" className="qa-name-with-ai" disabled
                  title={zh ? '尚未启用 AI 命名' : 'AI naming is unavailable'}>
                  {zh ? '以 AI 命名…' : 'Name with AI…'}
                </button>
                <button role="menuitem" disabled={!hasDoc} onClick={() => { setDropdown(null); onPrint() }}>
                  {t('appPrintTitle')} <span className="file-menu-key">Ctrl+P</span>
                </button>
                {(() => {
                  const recents = getRecentWordFiles()
                  if (recents.length === 0) return null
                  return (
                    <>
                      <div className="file-menu-divider" style={{ borderTop: '1px solid rgba(0,0,0,0.08)', margin: '4px 0' }} />
                      <div style={{ fontSize: '11px', color: '#6b7280', padding: '4px 10px', fontWeight: 600 }}>
                        {t('appRecentDocs')}
                      </div>
                      {recents.slice(0, 8).map((fp) => {
                        const name = fp.split(/[\\/]/).pop() || fp
                        return (
                          <button role="menuitem"
                            key={fp}
                            title={fp}
                            style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', padding: '5px 10px', width: '100%', textAlign: 'left' }}
                            onClick={() => {
                              setDropdown(null)
                              window.dispatchEvent(new CustomEvent('nexus-word-open-file', { detail: { path: fp } }))
                            }}
                          >
                            <span style={{ fontWeight: 500, maxWidth: '220px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {name}
                            </span>
                            <span style={{ fontSize: '10px', color: '#9ca3af', maxWidth: '220px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {fp}
                            </span>
                          </button>
                        )
                      })}
                    </>
                  )
                })()}
              </div>
            )}
          </div>
        )}
        {quickActions}
        {TABS.filter((tabName) => tabName !== 'file').map((tabName) => (
          <button
            key={tabName}
            data-tab={tabName}
            className={`ribbon-tab ${collapse.tabClass(tab === tabName)}`}
            data-tip={collapse.tabTip(tab === tabName)}
            onClick={() => {
              collapse.onTabPress(tab === tabName)
              lastRegularTab.current = tabName
              setTab(tabName)
              setDropdown(null)
            }}
          >
            {t(TAB_LABEL_KEYS[tabName])}
          </button>
        ))}
        {/* contextual tabs render as plain tabs appended to the row, like current Word */}
        {inTable &&
          TABLE_TABS.map((tableTab) => (
            <button
              key={tableTab}
              data-tab={tableTab}
              className={`ribbon-tab ${collapse.tabClass(tab === tableTab)}`}
              data-tip={collapse.tabTip(tab === tableTab)}
              onClick={() => {
                collapse.onTabPress(tab === tableTab)
                setTab(tableTab)
                setDropdown(null)
              }}
            >
              {t(TAB_LABEL_KEYS[tableTab])}
            </button>
          ))}
        {inImage &&
          IMAGE_TABS.map((imageTab) => (
            <button
              key={imageTab}
              data-tab={imageTab}
              className={`ribbon-tab ${collapse.tabClass(tab === imageTab)}`}
              data-tip={collapse.tabTip(tab === imageTab)}
              onClick={() => {
                collapse.onTabPress(tab === imageTab)
                setTab(imageTab)
                setDropdown(null)
              }}
            >
              {t(TAB_LABEL_KEYS[imageTab])}
            </button>
          ))}
        {inShape &&
          SHAPE_TABS.map((shapeTab) => (
            <button
              key={shapeTab}
              data-tab={shapeTab}
              className={`ribbon-tab ${collapse.tabClass(tab === shapeTab)}`}
              data-tip={collapse.tabTip(tab === shapeTab)}
              onClick={() => {
                collapse.onTabPress(tab === shapeTab)
                setTab(shapeTab)
                setDropdown(null)
              }}
            >
              {t(TAB_LABEL_KEYS[shapeTab])}
            </button>
          ))}
        {(activeHfEditing || tab === 'headerFooter') &&
          HF_TABS.map((hfTab) => (
            <button
              key={hfTab}
              data-tab={hfTab}
              className={`ribbon-tab ribbon-tab-contextual ${tab === hfTab ? 'active' : ''}`}
              onClick={() => {
                collapse.onTabPress(tab === hfTab)
                setTab(hfTab)
                setDropdown(null)
              }}
            >
              {t(TAB_LABEL_KEYS[hfTab])}
            </button>
          ))}
        {/* tabs that do not fit the row (ribbon-tab-fit); shown only while one is out */}
        <div className="mode-menu-wrap ribbon-tabs-more">
          <button
            type="button"
            className={`ribbon-tabs-more-btn ${dropdown === 'tabsMore' ? 'open' : ''}`}
            aria-label={zh ? '更多标签' : 'More tabs'}
            data-tip={zh ? '更多标签' : 'More tabs'}
            aria-haspopup="menu"
            aria-expanded={dropdown === 'tabsMore'}
            // command-exempt: opens the tab row's own overflow menu (UI state)
            onClick={() => setDropdown((v) => (v === 'tabsMore' ? null : 'tabsMore'))}
          >
            <svg
              width="12"
              height="12"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="m3.5 4 4 4-4 4M8.5 4l4 4-4 4" />
            </svg>
          </button>
          {dropdown === 'tabsMore' && (
            <div data-rb-panel="" className="file-menu ribbon-tabs-more-menu" role="menu">
              {tabsOut.map((name) => (
                <button
                  key={name}
                  role="menuitem"
                  // command-exempt: switches the ribbon tab, like pressing it on the row (UI state)
                  onClick={() => pickMenuTab(name)}
                >
                  {t(TAB_LABEL_KEYS[name])}
                </button>
              ))}
            </div>
          )}
        </div>
        <span className="ribbon-tabs-spacer" />
        <div className="ribbon-mode-cluster">
          <div className="ribbon-mode-split">
            <button
              type="button"
              className={`ribbon-mode-btn ${showComments ? 'on' : ''}`}
              disabled={!hasDoc}
              aria-label={t('ribbonShowComments')}
              aria-pressed={showComments}
              data-tip={t('ribbonShowCommentsTip', { count: commentCount })}
              onClick={onToggleComments}
            >
              <IconComments size={16} />
              <span className="ribbon-mode-text">{t('ribbonShowComments')}</span>
            </button>
            <div className="mode-menu-wrap">
              <button
                type="button"
                className={`ribbon-mode-btn ${dropdown === 'commentsMode' ? 'open' : ''}`}
                disabled={!hasDoc}
                aria-label={t('ribbonShowComments')}
                aria-haspopup="menu"
                aria-expanded={dropdown === 'commentsMode'}
                onClick={() => setDropdown((v) => (v === 'commentsMode' ? null : 'commentsMode'))}
              >
                <span className="ribbon-mode-caret">
                  <IconCaret size={8} />
                </span>
              </button>
              {dropdown === 'commentsMode' && (
                <div data-rb-panel="" className="file-menu mode-menu" role="menu">
                  {(['contextual', 'list'] as const).map((m) => (
                    <button
                      key={m}
                      role="menuitemradio"
                      aria-checked={commentsView === m}
                      onClick={() => {
                        setDropdown(null)
                        onCommentsView(m)
                      }}
                    >
                      <span className="mode-menu-check">{commentsView === m ? '✓' : ''}</span>
                      {t(m === 'list' ? 'ribbonCommentsList' : 'ribbonCommentsContextual')}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
          <div className="mode-menu-wrap">
            <button
              type="button"
              className={`ribbon-mode-btn ${dropdown === 'docMode' ? 'open' : ''}`}
              disabled={!hasDoc}
              aria-haspopup="menu"
              aria-expanded={dropdown === 'docMode'}
              onClick={() => setDropdown((v) => (v === 'docMode' ? null : 'docMode'))}
            >
              <span className="ribbon-mode-text">{modeLabels[docMode]}</span>
              <span className="ribbon-mode-caret">
                <IconCaret size={8} />
              </span>
            </button>
            {dropdown === 'docMode' && (
              <div data-rb-panel="" className="file-menu mode-menu" role="menu">
                {(['editing', 'reviewing', 'viewing'] as const).map((m) => (
                  <button
                    key={m}
                    role="menuitemradio"
                    aria-checked={docMode === m}
                    // Editing needs the recorder off (impossible under forced track changes);
                    // Reviewing records changes, so it needs an editable document
                    disabled={
                      m === 'editing'
                        ? !fs.editable || trackChangesForced
                        : m === 'reviewing'
                          ? !fs.editable
                          : false
                    }
                    onClick={() => {
                      setDropdown(null)
                      applyDocMode(m)
                    }}
                  >
                    <span className="mode-menu-check">{docMode === m ? '✓' : ''}</span>
                    {modeLabels[m]}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
        {trailingActions}
      </div>

      {!!(edges & 1) && <button className="dw-ribbon-edge start" aria-label={zh ? '向左滚动功能区' : 'Scroll ribbon left'}
        onClick={() => scrollBand(-1)}>‹</button>}
      {!!(edges & 2) && <button className="dw-ribbon-edge end" aria-label={zh ? '向右滚动功能区' : 'Scroll ribbon right'}
        onClick={() => scrollBand(1)}>›</button>}
      <div className="ribbon-body" data-ribbon-body="" ref={bodyRef} onScroll={syncEdges}
        onKeyDown={(e) => {
          if (!dropdown || !(e.target instanceof HTMLButtonElement)) return
          const wrap = e.target.closest('.rb-split-wrap, .table-tool-group')
          const panel = wrap?.querySelector<HTMLElement>(':scope > [data-rb-panel]')
          if (!panel?.matches('.style-gallery-menu, .layout-menu, .paste-menu, .case-menu, .nine-align-pop, .rb-font-size-menu, .rb-font-family-menu')) return
          const trigger = wrap?.querySelector<HTMLButtonElement>(':scope > button[aria-expanded=true], :scope > .table-tool-row > button[aria-expanded=true]')
            ?? wrap?.querySelector<HTMLButtonElement>(':scope > button.rb-big')
          if (e.target !== trigger && !panel.contains(e.target)) return
          menuKey(e, e.target, Array.from(panel.querySelectorAll('button')), () => {
            setDropdown(null)
            trigger?.focus()
          })
        }}>
        {tab === 'headerFooter' ? (
          <div className="table-ribbon-body">
            {/* ---- Options: Different First Page / Different Odd & Even ---- */}
            <div className="ribbon-group">
              <div
                className="ribbon-group-items"
                style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 6 }}
              >
                <label
                  className="ribbon-checkbox-label"
                  style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer' }}
                >
                  <input
                    type="checkbox"
                    checked={titlePg}
                    onChange={(e) => onTitlePg(e.target.checked)}
                  />
                  <span>{t('ribbonDiffFirstPage')}</span>
                </label>
                <label
                  className="ribbon-checkbox-label"
                  style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer' }}
                >
                  <input
                    type="checkbox"
                    checked={evenOddHf}
                    onChange={(e) => onEvenOddHf(e.target.checked)}
                  />
                  <span>{t('ribbonDiffOddEven')}</span>
                </label>
              </div>
              <div className="ribbon-group-label">{t('ribbonGroupHfOptions')}</div>
            </div>

            {/* ---- Position: Header from Top / Footer from Bottom ---- */}
            <div className="ribbon-group">
              <div className="ribbon-group-items">
                <div className="rb-col hf-distances">
                  {(['headerDist', 'footerDist'] as const).map((key) => {
                    const label = t(key === 'headerDist' ? 'ribbonHeaderDistance' : 'ribbonFooterDistance')
                    const current = hfPosition?.settings ?? section
                    return (
                      <label className="layout-num hf-distance" data-tip={label} key={key}>
                        <span>{label}</span>
                        <LengthInput
                          value={current?.[key] ?? 720}
                          min={0}
                          max={31680}
                          ariaLabel={label}
                          disabled={!canEdit || !current}
                          onCommit={(twips) => {
                            if (current && twips != null) {
                              onSection({ ...current, [key]: twips }, hfPosition?.index)
                            }
                          }}
                          onEnter={() => (document.activeElement as HTMLElement | null)?.blur()}
                        />
                      </label>
                    )
                  })}
                </div>
              </div>
              <div className="ribbon-group-label">{t('ribbonGroupPosition')}</div>
            </div>

            {/* ---- Page Numbers & Date/Time (Word: HF tab Insert group) ---- */}
            <div className="ribbon-group">
              <div className="ribbon-group-items">
                {(['hf-page', 'hf-datetime'] as const).map((name) => {
                  const page = name === 'hf-page'
                  const field = (token: string, label: string) => (
                    <button
                      role="menuitem"
                      disabled={!activeHfEditing || !canEdit}
                      onClick={() => {
                        setDropdown(null)
                        if (activeHfEditing && canEdit) insertHfToken(token)
                      }}
                    >
                      {label}
                    </button>
                  )
                  return (
                    <div key={name} className="rb-split-wrap">
                      <button
                        className="rb-big"
                        disabled={!activeHfEditing || !canEdit}
                        aria-expanded={dropdown === name}
                        aria-haspopup="menu"
                        data-tip={t(page ? 'ribbonPageNumber' : 'ribbonHfDateTime')}
                        onClick={() => setDropdown(v => v === name ? null : name)}
                      >
                        <span className="rb-big-icon">
                          {page ? <IconPageNumber size={28} /> : <IconClock size={28} />}
                          <IconCaret />
                        </span>
                        <span>{t(page ? 'ribbonPageNumber' : 'ribbonHfDateTime')}</span>
                      </button>
                      {dropdown === name && (
                        <div data-rb-panel="" className="layout-menu" role="menu">
                          {page ? (
                            <>
                              {field(PAGE_TOKEN, zh ? '当前位置' : 'Current Position')}
                              {field(TOTAL_TOKEN, zh ? '总页数' : 'Number of Pages')}
                              <button role="menuitem" onClick={() => { setDropdown(null); onPageNumFormat() }}>
                                {t('ribbonPnFormat')}
                              </button>
                            </>
                          ) : (
                            <>
                              {field(DATE_TOKEN, zh ? '日期' : 'Date')}
                              {field(TIME_TOKEN, zh ? '时间' : 'Time')}
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
              <div className="ribbon-group-label">{t('ribbonGroupHeaderFooter')}</div>
            </div>

            {/* ---- Close Header and Footer (red button) ---- */}
            <div className="ribbon-group ribbon-group-close">
              <div className="ribbon-group-items">
                <button
                  className="rb-big rb-close-hf"
                  style={{ color: '#c42b1c', fontWeight: 600 }}
                  onClick={() => {
                    onCloseHf?.()
                    setTab(lastRegularTab.current)
                  }}
                  data-tip={t('ribbonCloseHeaderFooterTip')}
                >
                  <span className="rb-big-icon">
                    <IconClose size={28} />
                  </span>
                  <span>{t('ribbonCloseHeaderFooter')}</span>
                </button>
              </div>
              <div className="ribbon-group-label">{t('ribbonCloseHeaderFooter')}</div>
            </div>
          </div>
        ) : tab === 'shapeFormat' && inShape ? (
          <div className="table-ribbon-body">
            <div className="ribbon-group">
              <div className="ribbon-group-items">
                {!shapeIsLine && (
                  <div className="rb-split-wrap">
                    <button
                      className="rb-big"
                      disabled={!canEdit}
                      data-tip={t('ribbonShapeFillTip')}
                      onClick={() => setDropdown((v) => (v === 'shapeFill' ? null : 'shapeFill'))}
                    >
                      <span className="rb-big-icon">
                        <IconShading />
                        <span
                          className="rb-color-bar"
                          style={{ background: fs.shapeFill ? `#${fs.shapeFill}` : 'transparent' }}
                        />
                      </span>
                      <span>{t('ribbonShapeFill')}</span>
                    </button>
                    {dropdown === 'shapeFill' && (
                      <ShapeColorPalette
                        current={fs.shapeFill}
                        noneLabel={t('ribbonNoFill')}
                        onPick={(hex) => {
                          setShapeStyle({ fill: hex })
                          setDropdown(null)
                        }}
                      />
                    )}
                  </div>
                )}
                <div className="rb-split-wrap">
                  <button
                    className="rb-big"
                    disabled={!canEdit}
                    data-tip={t('ribbonShapeOutlineTip')}
                    onClick={() =>
                      setDropdown((v) => (v === 'shapeOutline' ? null : 'shapeOutline'))
                    }
                  >
                    <span className="rb-big-icon">
                      <IconBorderAll />
                      <span
                        className="rb-color-bar"
                        style={{
                          background: fs.shapeBorderColor
                            ? `#${fs.shapeBorderColor}`
                            : 'transparent',
                        }}
                      />
                    </span>
                    <span>{t('ribbonShapeOutline')}</span>
                  </button>
                  {dropdown === 'shapeOutline' && (
                    <ShapeColorPalette
                      current={fs.shapeBorderColor}
                      noneLabel={t('ribbonNoOutline')}
                      onPick={(hex) => {
                        setShapeStyle({ borderColor: hex })
                        setDropdown(null)
                      }}
                    />
                  )}
                </div>
              </div>
              <div className="ribbon-group-label">{t('ribbonGroupShapeStyles')}</div>
            </div>
            {fs.shapeHasText && (
              <div className="ribbon-group">
                <div className="ribbon-group-items">
                  <div className="rb-col">
                    <div className="rb-row">
                      {shapeMarkBtn('bold', shapeTextActive.bold, t('ribbonBoldTip'), <b>B</b>)}
                      {shapeMarkBtn(
                        'italic',
                        shapeTextActive.italic,
                        t('ribbonItalicTip'),
                        <i>I</i>,
                      )}
                      {shapeMarkBtn(
                        'underline',
                        shapeTextActive.underline,
                        t('ribbonUnderlineTip'),
                        <u>U</u>,
                      )}
                      <div className="rb-split-wrap">
                        <button
                          className="rb-icon rb-color-btn"
                          disabled={!canEdit}
                          data-tip={t('ribbonFontColor')}
                          aria-label={t('ribbonFontColor')}
                          onClick={() =>
                            setDropdown((v) => (v === 'shapeTextColor' ? null : 'shapeTextColor'))
                          }
                        >
                          <span className="rb-color-glyph rb-color-glyph-svg">
                            <IconFontColorA />
                            <span
                              className="rb-color-bar"
                              style={{
                                background: shapeTextActive.color
                                  ? `#${shapeTextActive.color}`
                                  : 'transparent',
                              }}
                            />
                          </span>
                        </button>
                        {dropdown === 'shapeTextColor' && (
                          <ShapeColorPalette
                            current={shapeTextActive.color}
                            noneLabel={t('ribbonAutomatic')}
                            onPick={(hex) => {
                              shapeTextCommand.setColor(hex)
                              setDropdown(null)
                            }}
                          />
                        )}
                      </div>
                    </div>
                    <div className="rb-row">
                      {shapeAlignBtn('left', t('ribbonAlignLeftTip'), <IconAlignLeft />)}
                      {shapeAlignBtn('center', t('ribbonAlignCenterTip'), <IconAlignCenter />)}
                      {shapeAlignBtn('right', t('ribbonAlignRightTip'), <IconAlignRight />)}
                      {shapeAlignBtn('justify', t('ribbonJustifyTip'), <IconAlignJustify />)}
                    </div>
                  </div>
                </div>
                <div className="ribbon-group-label">{t('ribbonGroupText')}</div>
              </div>
            )}
          </div>
        ) : tab === 'pictureFormat' && inImage ? (
          <div className="table-ribbon-body">
            {/* ---- Adjust: remove background / crop / replace picture ---- */}
            <div className="ribbon-group">
              <div className="ribbon-group-items">
                <button
                  className="rb-big"
                  disabled={!canEdit}
                  data-tip={t('ribbonRemoveBgTip')}
                  onClick={() => setPictureDialog('cutout')}
                >
                  <span className="rb-big-icon">
                    <IconRemoveBg size={28} />
                  </span>
                  <span>{t('ribbonRemoveBg')}</span>
                </button>
                <button
                  className="rb-big"
                  disabled={!canEdit}
                  data-tip={t('ribbonCropTip')}
                  onClick={() => setPictureDialog('crop')}
                >
                  <span className="rb-big-icon">
                    <IconCrop size={28} />
                  </span>
                  <span>{t('ribbonCrop')}</span>
                </button>
                <button
                  className="rb-big"
                  disabled={!canEdit}
                  data-tip={t('ribbonReplacePictureTip')}
                  onClick={() => void replacePicture()}
                >
                  <span className="rb-big-icon">
                    <IconReplacePicture size={28} />
                  </span>
                  <span>{t('ribbonReplacePicture')}</span>
                </button>
                <div className="rb-col">
                  <button
                    className="rb-small"
                    disabled={!canEdit}
                    onClick={() => rotatePicture(90)}
                  >
                    <IconRotateRight size={18} />
                    <span className="rb-small-label">{t('ribbonRotateRight')}</span>
                  </button>
                  <button
                    className="rb-small"
                    disabled={!canEdit}
                    onClick={() => rotatePicture(-90)}
                  >
                    <IconRotateLeft size={18} />
                    <span className="rb-small-label">{t('ribbonRotateLeft')}</span>
                  </button>
                </div>
                <div className="rb-col">
                  <button
                    className={fs.imageFlipH ? 'rb-small active' : 'rb-small'}
                    disabled={!canEdit}
                    onClick={() => flipPicture('h')}
                  >
                    <IconFlipH size={18} />
                    <span className="rb-small-label">{t('ribbonFlipH')}</span>
                  </button>
                  <button
                    className={fs.imageFlipV ? 'rb-small active' : 'rb-small'}
                    disabled={!canEdit}
                    onClick={() => flipPicture('v')}
                  >
                    <IconFlipV size={18} />
                    <span className="rb-small-label">{t('ribbonFlipV')}</span>
                  </button>
                </div>
              </div>
              <div className="ribbon-group-label">{t('ribbonGroupAdjust')}</div>
            </div>
            <div className="ribbon-sep" />
            {/* ---- Arrange: wrap text / align ---- */}
            <div className="table-tool-group">
              <div className="table-tool-row">
                <Dropdown
                  className="rb-wrap-dd"
                  disabled={!canEdit}
                  tip={t('ribbonWrapText')}
                  value={fs.imageWrap ?? ''}
                  options={WRAP_OPTIONS.map((opt) => ({
                    value: opt.value ?? '',
                    label: t(opt.labelKey),
                  }))}
                  onPick={(v) => {
                    if (canEdit) setSelectedWrap(editor, v || null)
                  }}
                />
              </div>
              <div className="table-tool-row">
                {(
                  [
                    ['left', <IconAlignLeft key="l" />, t('ribbonAlignLeftTip')],
                    ['center', <IconAlignCenter key="c" />, t('ribbonAlignCenterTip')],
                    ['right', <IconAlignRight key="r" />, t('ribbonAlignRightTip')],
                  ] as const
                ).map(([value, icon, label]) => (
                  <button
                    key={value}
                    className={
                      (fs.imageAlign ?? 'left') === value
                        ? 'table-tool-button active'
                        : 'table-tool-button'
                    }
                    disabled={!canEdit}
                    data-tip={label}
                    aria-label={label}
                    onClick={() => {
                      if (!canEdit) return
                      editor
                        .chain()
                        .focus()
                        .updateAttributes('docProtected', {
                          imageAlign: value === 'left' ? null : value,
                        })
                        .run()
                    }}
                  >
                    {icon}
                  </button>
                ))}
              </div>
              <div className="ribbon-group-label">{t('ribbonGroupArrange')}</div>
            </div>
            <div className="ribbon-sep" />
            {/* ---- Size: height/width (cm, proportional) + reset ---- */}
            <div className="table-tool-group">
              <div
                className="table-tool-row table-size-inputs"
                key={`${fs.imageWidthPx ?? ''}x${fs.imageHeightPx ?? ''}`}
              >
                {pictureSizeInput('h', t('ribbonPicHeight'))}
                {pictureSizeInput('w', t('ribbonPicWidth'))}
              </div>
              <div className="table-tool-row">
                <button data-tip={t('ribbonResetSizeTip')} onClick={() => void resetPictureSize()}>
                  {t('ribbonResetSize')}
                </button>
              </div>
              <div className="ribbon-group-label">{t('ribbonGroupSize')}</div>
            </div>
          </div>
        ) : tab === 'tableDesign' ? (
          <div className="table-ribbon-body">
            <div className="table-tool-group">
              <div className="table-tool-row">
                <div className="table-style-gallery">
                  <button
                    className="table-style-card"
                    data-tip={t('ribbonRemoveTableStyleTip')}
                    disabled={!canAlignCells}
                    onClick={() => runTableCommand(clearTableStyle)}
                  >
                    <span className="table-style-card-grid plain" />
                    <span>{t('ribbonNoStyle')}</span>
                  </button>
                  {TABLE_PRESETS.map((preset) => (
                    <button
                      key={preset.label}
                      className="table-style-card"
                      data-tip={t(preset.label)}
                      onClick={() => runTableCommand(applyTablePreset(preset))}
                    >
                      <span
                        className="table-style-card-grid"
                        style={
                          preset.kind === 'threeLine'
                            ? {
                                borderTop: '2px solid #000',
                                borderBottom: '2px solid #000',
                                borderLeft: 'none',
                                borderRight: 'none',
                                background:
                                  'linear-gradient(to bottom, transparent 35%, #000 35%, #000 45%, transparent 45%)',
                              }
                            : {
                                borderColor: `#${preset.borderColor}`,
                                borderTopColor: `#${preset.headerFill ?? 'FFFFFF'}`,
                                background: `repeating-linear-gradient(to bottom,#${preset.band1Fill ?? 'FFFFFF'} 0 50%,#${preset.band2Fill ?? preset.band1Fill ?? 'FFFFFF'} 50% 100%)`,
                              }
                        }
                      />
                      <span>{t(preset.label)}</span>
                    </button>
                  ))}
                  {[...(styles?.values() ?? [])]
                    .filter((info) => info.type === 'table' && info.styleId !== 'TableNormal')
                    .map((info) => (
                      <button
                        key={info.styleId}
                        className={
                          tableAttrs.tblStyleId === info.styleId
                            ? 'table-style-card active'
                            : 'table-style-card'
                        }
                        data-tip={t('ribbonApplyTableStyleTip', { name: info.name })}
                        onClick={() =>
                          chain().updateAttributes('docTable', { tblStyleId: info.styleId }).run()
                        }
                      >
                        <span
                          className="table-style-card-grid"
                          style={{
                            background: info.tableDisplay?.fill
                              ? `#${info.tableDisplay.fill}`
                              : undefined,
                            borderTopColor: info.tableDisplay?.firstRow?.fill
                              ? `#${info.tableDisplay.firstRow.fill}`
                              : undefined,
                          }}
                        />
                        <span>{info.name}</span>
                      </button>
                    ))}
                </div>
                <div className="rb-split-wrap">
                  <button
                    className="style-gallery-more tbl-gallery-more"
                    disabled={!canAlignCells}
                    aria-expanded={dropdown === 'tableStyles'}
                    aria-label={t('ribbonMoreStyles')}
                    data-tip={t('ribbonMoreStyles')}
                    onClick={() => setDropdown(v => v === 'tableStyles' ? null : 'tableStyles')}
                  >
                    <IconCaret />
                  </button>
                  {dropdown === 'tableStyles' && (
                    <div data-rb-panel="" className="layout-menu tbl-gallery-panel">
                      {TABLE_PRESETS.map(preset => (
                        <button
                          key={preset.label}
                          disabled={!canAlignCells}
                          onClick={() => {
                            runTableCommand(applyTablePreset(preset))
                            setDropdown(null)
                          }}
                        >
                          {t(preset.label)}
                        </button>
                      ))}
                      <button
                        className="tbl-gallery-clear"
                        disabled={!canAlignCells}
                        data-tip={t('ribbonRemoveTableStyleTip')}
                        onClick={() => {
                          runTableCommand(clearTableStyle)
                          setDropdown(null)
                        }}
                      >
                        {t('ribbonGroupClear')}
                      </button>
                    </div>
                  )}
                </div>
              </div>
              <div className="ribbon-group-label">{t('ribbonGroupTableStyles')}</div>
            </div>
            <div className="ribbon-sep" />
            <div className="table-tool-group">
              <div className="table-style-options">
                {(
                  [
                    ['firstRow', 'ribbonTableFirstRow'],
                    ['lastRow', 'ribbonTableLastRow'],
                    ['bandedRows', 'ribbonTableBandedRows'],
                    ['firstColumn', 'ribbonTableFirstColumn'],
                    ['lastColumn', 'ribbonTableLastColumn'],
                    ['bandedColumns', 'ribbonTableBandedColumns'],
                  ] as Array<[keyof TableLook, StringKey]>
                ).map(([key, label]) => (
                  <button
                    key={key}
                    className={
                      tableLook[key]
                        ? 'table-option-toggle table-tool-button active'
                        : 'table-option-toggle table-tool-button'
                    }
                    aria-pressed={tableLook[key]}
                    onClick={() => runTableCommand(setTableLookOption(key, !tableLook[key]))}
                  >
                    <span className="table-option-check" aria-hidden="true" />
                    <span>{t(label)}</span>
                  </button>
                ))}
              </div>
              <div className="ribbon-group-label">{t('ribbonTableStyleOptions')}</div>
            </div>
            <div className="ribbon-sep" />
            <div className="table-tool-group">
              <div className="table-style-swatches">
                {['FFFFFF', 'D9EAF7', 'FFF2CC', 'E2F0D9', 'FCE4D6', 'E4DFEC'].map((hex) => (
                  <button
                    key={hex}
                    className="table-style-swatch"
                    data-tip={t('ribbonCellShadingTip', { hex })}
                    aria-label={t('ribbonCellShadingTip', { hex })}
                    style={{ background: `#${hex}` }}
                    onClick={() => runTableCommand(setCellAttr('fill', hex))}
                  />
                ))}
                <button
                  className="table-style-clear"
                  onClick={() => runTableCommand(setCellAttr('fill', null))}
                >
                  {t('ribbonNoShading')}
                </button>
              </div>
              <div className="ribbon-group-label">{t('ribbonGroupShading')}</div>
            </div>
            <div className="ribbon-sep" />
            <div className="table-tool-group table-tool-borders">
              <div className="table-tool-grid table-tool-grid-four">
                <button data-tip={t('ribbonAllBordersTip')} onClick={() => applyCellBorders('all')}>
                  <IconBorderAll />
                  {t('ribbonAllBorders')}
                </button>
                <button
                  data-tip={t('ribbonOuterBordersTip')}
                  onClick={() => applyCellBorders('outer')}
                >
                  <IconBorderOuter />
                  {t('ribbonOuterBorders')}
                </button>
                <button
                  data-tip={t('ribbonInnerBordersTip')}
                  onClick={() => applyCellBorders('inner')}
                >
                  <IconBorderInner />
                  {t('ribbonInnerBorders')}
                </button>
                <button
                  data-tip={t('ribbonClearBordersTip')}
                  onClick={() => applyCellBorders('none')}
                >
                  <IconBorderNone />
                  {t('ribbonNoBorders')}
                </button>
              </div>
              <div className="table-tool-grid table-tool-grid-three">
                <button
                  data-tip={t('ribbonOuterBordersTip')}
                  onClick={() => applyCellBorders('top')}
                >
                  <IconBorderTop />
                  {t('ribbonBorderTop')}
                </button>
                <button
                  data-tip={t('ribbonOuterBordersTip')}
                  onClick={() => applyCellBorders('bottom')}
                >
                  <IconBorderBottom />
                  {t('ribbonBorderBottom')}
                </button>
                <button
                  data-tip={t('ribbonOuterBordersTip')}
                  onClick={() => applyCellBorders('left')}
                >
                  <IconBorderLeft />
                  {t('ribbonBorderLeft')}
                </button>
                <button
                  data-tip={t('ribbonOuterBordersTip')}
                  onClick={() => applyCellBorders('right')}
                >
                  <IconBorderRight />
                  {t('ribbonBorderRight')}
                </button>
                <button
                  data-tip={t('ribbonTableInsideHBordersTip')}
                  onClick={() => applyCellBorders('insideH')}
                >
                  <IconBorderInsideH />
                  {t('ribbonTableInsideHBorders')}
                </button>
                <button
                  data-tip={t('ribbonTableInsideVBordersTip')}
                  onClick={() => applyCellBorders('insideV')}
                >
                  <IconBorderInsideV />
                  {t('ribbonTableInsideVBorders')}
                </button>
              </div>
              <div className="table-tool-row table-border-opts">
                <input
                  type="color"
                  data-tip={t('ribbonBorderColor')}
                  value={`#${borderColor}`}
                  onChange={(e) => setBorderColor(e.target.value.slice(1).toUpperCase())}
                />
                <Dropdown
                  tip={t('ribbonBorderWidth')}
                  value={String(borderSz)}
                  options={[4, 8, 12, 18, 24].map((sz) => ({
                    value: String(sz),
                    label: t('ribbonPtValue', { n: sz / 8 }),
                  }))}
                  onPick={(v) => setBorderSz(Number(v))}
                />
              </div>
              <div className="ribbon-group-label">{t('ribbonGroupBorders')}</div>
            </div>
          </div>
        ) : tab === 'tableLayout' ? (
          <div className="table-ribbon-body">
            <div className="table-tool-group table-tool-delete">
              <button
                className="table-tool-button danger"
                disabled={!canEdit}
                onClick={() => runTableCommand(deleteTable)}
              >
                <IconTableDelete />
                {t('ribbonDeleteTable')}
              </button>
              <div className="ribbon-group-label">{t('ribbonGroupDelete')}</div>
            </div>
            <div className="ribbon-sep" />
            <div className="table-tool-group">
              <div className="table-tool-grid table-tool-grid-four">
                <button disabled={!canInsertTablePart('above')} onClick={() => insertTablePart('above')}>
                  <IconRowInsertAbove />
                  {t('ribbonInsertAbove')}
                </button>
                <button disabled={!canInsertTablePart('below')} onClick={() => insertTablePart('below')}>
                  <IconRowInsertBelow />
                  {t('ribbonInsertBelow')}
                </button>
                <button disabled={!canInsertTablePart('left')} onClick={() => insertTablePart('left')}>
                  <IconColInsertLeft />
                  {t('ribbonInsertLeft')}
                </button>
                <button disabled={!canInsertTablePart('right')} onClick={() => insertTablePart('right')}>
                  <IconColInsertRight />
                  {t('ribbonInsertRight')}
                </button>
              </div>
              <div className="ribbon-group-label">{t('ribbonGroupRowsCols')}</div>
            </div>
            <div className="ribbon-sep" />
            <div className="table-tool-group">
              <div className="table-tool-row">
                <button disabled={!canEdit || !fs.canMergeCells} onClick={() => runTableCommand(mergeCells)}>
                  <IconMergeCells />
                  {t('ribbonMergeCells')}
                </button>
                <button disabled={!canEdit || !fs.canSplitCell} onClick={() => runTableCommand(splitCell)}>
                  <IconSplitCells />
                  {t('ribbonSplitCells')}
                </button>
              </div>
              <div className="ribbon-group-label">{t('ribbonGroupMerge')}</div>
            </div>
            <div className="ribbon-sep" />
            <div className="table-tool-group">
              <div className="table-tool-grid table-tool-grid-two">
                <button disabled={!canEdit} onClick={() => runTableCommand(deleteRow)}>
                  <IconRowDelete />
                  {t('ribbonDeleteRow')}
                </button>
                <button disabled={!canEdit} onClick={() => runTableCommand(deleteColumn)}>
                  <IconColDelete />
                  {t('ribbonDeleteColumn')}
                </button>
              </div>
              <div className="ribbon-group-label">{t('ribbonGroupRowColOps')}</div>
            </div>
            <div className="ribbon-sep" />
            <div className="table-tool-group">
              <div className="table-tool-row">
                {(
                  [
                    ['top', t('ribbonAlignTop'), IconCellAlignTop],
                    ['center', t('ribbonAlignMiddle'), IconCellAlignMiddle],
                    ['bottom', t('ribbonAlignBottom'), IconCellAlignBottom],
                  ] as const
                ).map(([v, label, Icon]) => (
                  <button
                    key={v}
                    className={
                      (activeCellInfo?.vAlign ?? 'top') === v
                        ? 'table-tool-button active'
                        : 'table-tool-button'
                    }
                    disabled={!canAlignCells}
                    onClick={() => {
                      if (canAlignCells && !editor.storage.trackChanges?.enabled)
                        runTableCommand(setCellAttr('vAlign', v === 'top' ? null : v))
                    }}
                  >
                    <Icon />
                    {label}
                  </button>
                ))}
                <button
                  className={`rb-icon ${dropdown === 'nineAlign' ? 'active' : ''}`}
                  disabled={!canAlignCells}
                  aria-expanded={dropdown === 'nineAlign'}
                  data-tip={t('ribbonNineAlign')}
                  aria-label={t('ribbonNineAlign')}
                  onClick={() => setDropdown(dropdown === 'nineAlign' ? null : 'nineAlign')}
                >
                  <IconGridSmall />
                </button>
              </div>
              {dropdown === 'nineAlign' && (
                <div data-rb-panel="" className="nine-align-pop">
                  {(['top', 'center', 'bottom'] as NineV[]).map((v) =>
                    (['left', 'center', 'right'] as NineH[]).map((h) => (
                      <button
                        key={`${v}-${h}`}
                        className="nine-align-cell"
                        data-tip={`${t(
                          v === 'top' ? 'ribbonAlignTop' : v === 'center' ? 'ribbonAlignMiddle' : 'ribbonAlignBottom',
                        )} + ${t(h === 'left' ? 'appAlignLeft' : h === 'center' ? 'appAlignCenter' : 'appAlignRight')}`}
                        disabled={!canAlignCells}
                        onClick={() => {
                          setDropdown(null)
                          if (canAlignCells && setCellNineAlign(editor, { v, h }) === 'ok')
                            editor.view.focus()
                        }}
                      >
                        <span className={`nine-dot nine-${v}-${h}`} />
                      </button>
                    )),
                  )}
                </div>
              )}
              <div className="ribbon-group-label">{t('ribbonGroupAlignment')}</div>
            </div>
            <div className="ribbon-sep" />
            <div className="table-tool-group">
              <div className="table-tool-row">
                {(
                  [
                    ['left', t('appAlignLeft'), IconAlignLeft],
                    ['center', t('appAlignCenter'), IconAlignCenter],
                    ['right', t('appAlignRight'), IconAlignRight],
                  ] as const
                ).map(([v, label, Icon]) => (
                  <button
                    key={v}
                    className={
                      (editor.getAttributes('docTable').tblAlign ?? 'left') === v
                        ? 'table-tool-button active'
                        : 'table-tool-button'
                    }
                    title={label}
                    // explicit 'left' (not null): the save path must strip an existing w:jc
                    onClick={() => chain().updateAttributes('docTable', { tblAlign: v }).run()}
                  >
                    <Icon />
                    {label}
                  </button>
                ))}
              </div>
              <div className="ribbon-group-label">{t('ribbonGroupTableAlign')}</div>
            </div>
            <div className="ribbon-sep" />
            <div className="table-tool-group">
              <div
                className="table-tool-row table-size-inputs"
                key={activeCellInfo?.key ?? 'nosel'}
              >
                <label>
                  {t('ribbonRowHeight')}
                  <LengthInput
                    value={activeCellInfo?.heightTwips ?? null}
                    min={0}
                    max={maxRowHeightTwips}
                    allowEmpty
                    placeholder={t('ribbonAuto')}
                    ariaLabel={t('ribbonRowHeight')}
                    onCommit={applyRowHeight}
                  />
                </label>
                <label>
                  {t('ribbonColumnWidth')}
                  <LengthInput
                    value={activeCellInfo?.widthTwips ?? null}
                    min={0}
                    max={pxToTwips(sectionContentWidthPx)}
                    placeholder={t('ribbonAuto')}
                    ariaLabel={t('ribbonColumnWidth')}
                    onCommit={applyColumnWidth}
                  />
                </label>
              </div>
              <div className="ribbon-group-label">{t('ribbonGroupCellSize')}</div>
            </div>
            <div className="ribbon-sep" />
            <div className="table-tool-group table-tool-autofit">
              <div className="table-tool-row">
                <div className="rb-split-wrap table-autofit-wrap">
                  <button
                    className={`table-command-button${dropdown === 'tableAutoFit' ? ' active' : ''}`}
                    data-tip={t('ribbonAutoFit')}
                    aria-expanded={dropdown === 'tableAutoFit'}
                    onClick={() =>
                      setDropdown((current) => (current === 'tableAutoFit' ? null : 'tableAutoFit'))
                    }
                  >
                    <IconAutoFit size={18} />
                    <span className="table-command-copy">
                      <span>{t('ribbonAutoFit')}</span>
                      <small>{t(tableAutoFitLabel)}</small>
                    </span>
                    <IconCaret size={12} />
                  </button>
                  {dropdown === 'tableAutoFit' && (
                    <div data-rb-panel="" className="layout-menu table-autofit-menu">
                      {TABLE_AUTO_FIT_OPTIONS.map(([mode, label]) => (
                        <button
                          key={mode}
                          className={tableAutoFitMode === mode ? 'active' : ''}
                          onClick={() => {
                            runTableCommand(setTableAutoFit(mode, sectionContentWidthPx))
                            setDropdown(null)
                          }}
                        >
                          <IconAutoFit size={17} />
                          <span>{t(label)}</span>
                          <span className="table-menu-state" aria-hidden="true" />
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>
              <div className="ribbon-group-label">{t('ribbonAutoFit')}</div>
            </div>
            <div className="ribbon-sep" />
            <div className="table-tool-group table-tool-advanced">
              <div className="table-tool-stack">
                <button
                  className={
                    tableHeader.active
                      ? 'table-command-row table-tool-button active'
                      : 'table-command-row table-tool-button'
                  }
                  disabled={!tableHeader.enabled}
                  aria-pressed={tableHeader.active}
                  onClick={() => runTableCommand(toggleRepeatHeaderRows())}
                >
                  <IconRepeatHeader size={17} />
                  <span>{t('ribbonRepeatHeaderRows')}</span>
                </button>
                <button
                  className="table-command-row"
                  onClick={() => {
                    setDropdown(null)
                    setTablePropertiesOpen(true)
                  }}
                >
                  <IconTableProperties size={17} />
                  <span>{t('ribbonTableProperties')}</span>
                </button>
              </div>
              <div className="ribbon-group-label">{t('ribbonTableData')}</div>
            </div>
          </div>
        ) : tab === 'home' ? (
          <>
            {/* ---- AI Quick Actions ---- */}
            <div className="ribbon-group ribbon-group-ai" data-tight="1002">
              <div className="ribbon-group-items">
                <button
                  className="rb-big ai-entry"
                  disabled={docEmpty}
                  data-tip={t('aiSummarizeBtn')}
                  onClick={() => onAiPreset(t('aiSummarizePrompt'))}
                >
                  <span className="rb-big-icon">
                    <span className="ai-feature-icon" aria-hidden="true">
                      <svg
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path
                          d="M13.875 21H12H6.5C5.39543 21 4.5 20.1046 4.5 19V5C4.5 3.89543 5.39543 3 6.5 3H17.5C18.6046 3 19.5 3.89543 19.5 5V9V12V13"
                          strokeLinecap="round"
                        />
                        <path d="M8.00001 7H16" strokeLinecap="round" />
                        <path d="M8.00007 10.2032H14.0001" strokeLinecap="round" />
                        <path d="M8.00007 13.4062H12.0001" strokeLinecap="round" />
                        <path
                          d="M17 14L17.2579 14.697C17.5961 15.611 17.7652 16.068 18.0986 16.4014C18.432 16.7348 18.889 16.9039 19.803 17.2421L20.5 17.5L19.803 17.7579C18.889 18.0961 18.432 18.2652 18.0986 18.5986C17.7652 18.932 17.5961 19.389 17.2579 20.303L17 21L16.7421 20.303C16.4039 19.389 16.2348 18.932 15.9014 18.5986C15.568 18.2652 15.111 18.0961 14.197 17.7579L13.5 17.5L14.197 17.2421C15.111 16.9039 15.568 16.7348 15.9014 16.4014C16.2348 16.068 16.4039 15.611 16.7421 14.697L17 14Z"
                          strokeLinejoin="round"
                        />
                      </svg>
                    </span>
                  </span>
                  <span>{t('aiSummarizeBtn')}</span>
                </button>
                <button
                  className="rb-big ai-entry"
                  disabled={docEmpty}
                  data-tip={t('aiPolishBtn')}
                  onClick={() =>
                    onAiPreset(
                      t(
                        editor?.state?.selection?.empty ? 'aiPolishPrompt' : 'aiPolishSelectionPrompt',
                      ),
                    )
                  }
                >
                  <span className="rb-big-icon">
                    <span className="ai-feature-icon" aria-hidden="true">
                      <svg
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path
                          d="M5.00012 20.7481L8.80319 20.7482L21.7482 7.80317L17.945 4L5 16.945L5.00012 20.7481Z"
                          strokeLinejoin="round"
                        />
                        <path d="M15.1406 6.80469L18.9438 10.6079" />
                        <path
                          d="M8 3L8.22106 3.59745C8.51094 4.38087 8.65589 4.77259 8.94166 5.05833C9.22743 5.34409 9.61914 5.48903 10.4026 5.77893L11 6L10.4026 6.22107C9.61914 6.51097 9.22743 6.65592 8.94166 6.94167C8.65589 7.22741 8.51094 7.61913 8.22106 8.40255L8 9L7.77894 8.40255C7.48906 7.61913 7.34411 7.22741 7.05834 6.94167C6.77257 6.65592 6.38086 6.51097 5.59743 6.22107L5 6L5.59743 5.77893C6.38086 5.48903 6.77257 5.34409 7.05834 5.05833C7.34411 4.77259 7.48906 4.38087 7.77894 3.59745L8 3Z"
                          strokeLinejoin="round"
                        />
                      </svg>
                    </span>
                  </span>
                  <span>{t('aiPolishBtn')}</span>
                </button>
                <button
                  className="rb-big ai-entry"
                  disabled={docEmpty}
                  data-tip={t('aiTidyBtn')}
                  onClick={() => onAiPreset(t('aiTidyPrompt'))}
                >
                  <span className="rb-big-icon">
                    <span className="ai-feature-icon" aria-hidden="true">
                      <svg
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="M4 5H20" strokeLinecap="round" />
                        <path d="M4 9H16" strokeLinecap="round" />
                        <path d="M4 13H11" strokeLinecap="round" />
                        <path d="M4 17H10" strokeLinecap="round" />
                        <path
                          d="M17 14L17.2579 14.697C17.5961 15.611 17.7652 16.068 18.0986 16.4014C18.432 16.7348 18.889 16.9039 19.803 17.2421L20.5 17.5L19.803 17.7579C18.889 18.0961 18.432 18.2652 18.0986 18.5986C17.7652 18.932 17.5961 19.389 17.2579 20.303L17 21L16.7421 20.303C16.4039 19.389 16.2348 18.932 15.9014 18.5986C15.568 18.2652 15.111 18.0961 14.197 17.7579L13.5 17.5L14.197 17.2421C15.111 16.9039 15.568 16.7348 15.9014 16.4014C16.2348 16.068 16.4039 15.611 16.7421 14.697L17 14Z"
                          strokeLinejoin="round"
                        />
                      </svg>
                    </span>
                  </span>
                  <span>{t('aiTidyBtn')}</span>
                </button>
              </div>
              <div className="ribbon-group-label">AI 助手</div>
            </div>
            <div className="ribbon-sep" />

            {/* ---- Clipboard ---- */}
            <div className="ribbon-group">
              <div className="ribbon-group-items">
                <div className="rb-split-wrap">
                  <button className="rb-big" disabled={!canEdit} onClick={() => void clipboard('paste')}>
                    <span className="rb-big-icon"><IconPaste size={28} /></span>
                    <span>{t('ribbonPaste')}</span>
                  </button>
                  <button
                    className="rb-caret"
                    disabled={!canEdit || !!hfEd}
                    aria-label={t('appPasteOptions')}
                    aria-expanded={dropdown === 'paste'}
                    aria-haspopup="menu"
                    onClick={() => setDropdown(v => v === 'paste' ? null : 'paste')}
                  >
                    <IconCaret />
                  </button>
                  {dropdown === 'paste' && (
                    <div data-rb-panel="" className="spacing-menu paste-menu" role="menu">
                      {([
                        ['source', t('appPasteKeepSource')],
                        ['merge', t('appPasteMergeFormat')],
                        ['text', t('appPasteTextOnly')],
                        ['picture', zh ? '图片' : 'Picture'],
                      ] as const).map(([mode, label]) => (
                        <button key={mode} role="menuitem" disabled={!canEdit || !!hfEd}
                          onClick={() => {
                            setDropdown(null)
                            void pasteFromClipboard(ed, mode)
                          }}>
                          {label}
                        </button>
                      ))}
                      <div className="spacing-menu-sep" />
                      <button role="menuitem" disabled={!canEdit || !!hfEd}
                        onClick={() => { setDropdown(null); setPasteDialog('special') }}>
                        {zh ? '选择性粘贴…' : 'Paste Special…'}
                      </button>
                      <button role="menuitem" disabled={!canEdit || !!hfEd}
                        onClick={() => { setDropdown(null); setPasteDialog('defaults') }}>
                        {zh ? '设置默认粘贴方式…' : 'Set Default Paste…'}
                      </button>
                    </div>
                  )}
                </div>
                <div className="rb-col">
                  <button
                    className="rb-small"
                    disabled={!canEdit || !canCopy}
                    data-tip={t('ribbonCutTip')}
                    aria-label={t('ribbonCutTip')}
                    onClick={() => void clipboard('cut')}
                  >
                    <IconCut />
                  </button>
                  <button
                    className="rb-small"
                    disabled={!canCopy}
                    data-tip={t('ribbonCopyTip')}
                    aria-label={t('ribbonCopyTip')}
                    onClick={() => void clipboard('copy')}
                  >
                    <IconCopy />
                  </button>
                  <button
                    className={`rb-small ${painter ? 'active' : ''} ${painter?.locked ? 'locked' : ''}`}
                    disabled={!canEdit || !!sub}
                    data-tip={
                      painter
                        ? painter.locked
                          ? t('ribbonPainterLockedTip')
                          : t('ribbonPainterActiveTip')
                        : t('ribbonPainterTip')
                    }
                    aria-label={painter ? t('ribbonPainterActiveTip') : t('ribbonPainterTip')}
                    onClick={() => togglePainter(false)}
                    onDoubleClick={(e) => {
                      e.stopPropagation()
                      e.preventDefault()
                      togglePainter(true)
                    }}
                  >
                    <IconFormatPainter />
                  </button>
                </div>
              </div>
              <div className="ribbon-group-label">{t('ribbonGroupClipboard')}</div>
            </div>

            <div className="ribbon-sep" />

            {/* ---- Font ---- */}
            <div className="ribbon-group">
              <div className="ribbon-group-items rb-font-group">
                <div className="rb-row">
                  {/* Editable combobox (free-typed input + full preset dropdown): real
                      documents use fonts and sizes outside any fixed list (GB/T 9704
                      fonts, half sizes like 13.5pt) */}
                  <div className="rb-split-wrap">
                    <input
                      className="rb-select rb-font-family"
                      disabled={!canEdit}
                      key={`f:${currentFont}:${hasDoc}`}
                      defaultValue={currentFont}
                      placeholder={t('ribbonFontBodyNamed', { font: bodyFontName })}
                      data-tip={t('ribbonFontFamilyTip')}
                      aria-label={t('ribbonFontFamilyTip')}
                      onKeyDown={(event) => comboKey(event, (value) => setFont(value || null))}
                      onFocus={(e) => {
                        e.currentTarget.select()
                        setInactiveSelectionShown(ed, true)
                      }}
                      onBlur={(event) => {
                        event.currentTarget.value = currentFont || ''
                        setInactiveSelectionShown(ed, false)
                      }}
                    />
                    <button
                      aria-expanded={dropdown === 'fontFamily'}
                      aria-haspopup="menu"
                      className="rb-caret rb-combo-caret"
                      disabled={!canEdit}
                      data-tip={t('ribbonFontFamilyTip')}
                      aria-label={t('ribbonFontFamilyTip')}
                      onClick={() => {
                        if (dropdown !== 'fontFamily') loadSystemFonts()
                        setDropdown((v) => (v === 'fontFamily' ? null : 'fontFamily'))
                      }}
                    >
                      <IconCaret />
                    </button>
                    {dropdown === 'fontFamily' && (
                      <div data-rb-panel="" className="spacing-menu rb-font-family-menu" role="menu">
                        <button
                          className={!currentFont ? 'active' : ''}
                          style={{ fontFamily: cssFontFamily(bodyFontName) }}
                          onClick={() => setFont(null)}
                        >
                          {t('ribbonFontBodyNamed', { font: bodyFontName })}
                        </button>
                        {fontFamilies
                          .filter((f) => f !== bodyFontName)
                          .map((f) => (
                            <button
                              key={f}
                              className={f === currentFont ? 'active' : ''}
                              style={{ fontFamily: cssFontFamily(f) }}
                              onClick={() => setFont(f)}
                            >
                              {f}
                            </button>
                          ))}
                        {systemFontFamilies.length > 0 && (
                          <>
                            <div className="rb-menu-group-label">{t('ribbonFontsSystem')}</div>
                            {systemFontFamilies
                              .filter((f) => f !== bodyFontName)
                              .map((f) => (
                                <button
                                  key={f}
                                  className={f === currentFont ? 'active' : ''}
                                  // symbol fonts would render their own name as pictographs
                                  style={{
                                    fontFamily: isSymbolFontFamily(f)
                                      ? undefined
                                      : cssFontFamily(f),
                                  }}
                                  onClick={() => setFont(f)}
                                >
                                  {f}
                                </button>
                              ))}
                          </>
                        )}
                      </div>
                    )}
                  </div>
                  <div className="rb-split-wrap">
                    <input
                      className="rb-select rb-font-size"
                      type="text"
                      disabled={!canEdit}
                      key={`s:${currentSize}:${hasDoc}:${lang}`}
                      defaultValue={sizeLabel}
                      data-tip={t('ribbonFontSizeTip')}
                      aria-label={t('ribbonFontSizeTip')}
                      onKeyDown={(event) => comboKey(event, commitSize)}
                      onFocus={(e) => {
                        e.currentTarget.select()
                        setInactiveSelectionShown(ed, true)
                      }}
                      onBlur={(event) => {
                        event.currentTarget.value = sizeLabel || ''
                        setInactiveSelectionShown(ed, false)
                      }}
                    />
                    <button
                      aria-expanded={dropdown === 'fontSize'}
                      aria-haspopup="menu"
                      className="rb-caret rb-combo-caret"
                      disabled={!canEdit}
                      data-tip={t('ribbonFontSizeTip')}
                      aria-label={t('ribbonFontSizeTip')}
                      onClick={() => setDropdown((v) => (v === 'fontSize' ? null : 'fontSize'))}
                    >
                      <IconCaret />
                    </button>
                    {dropdown === 'fontSize' && (
                      <div data-rb-panel="" className="spacing-menu rb-font-size-menu" role="menu">
                        {[...sizeNames, ...fontSizeList(lang).map(pt => [String(pt), pt] as const)].map(([name, pt]) => (
                          <button
                            key={name}
                            className={Math.round(pt * 2) === Math.round(currentSize * 2) ? 'active' : ''}
                            onClick={() => setTextStyle({ sizeHalfPoints: Math.round(pt * 2) })}
                          >
                            {name}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                  <button
                    className="rb-icon"
                    disabled={!canEdit}
                    data-tip={t('ribbonGrowFont')}
                    aria-label={t('ribbonGrowFont')}
                    onClick={() => stepFontSize(1)}
                  >
                    <IconGrowFont />
                  </button>
                  <button
                    className="rb-icon"
                    disabled={!canEdit}
                    data-tip={t('ribbonShrinkFont')}
                    aria-label={t('ribbonShrinkFont')}
                    onClick={() => stepFontSize(-1)}
                  >
                    <IconShrinkFont />
                  </button>
                  <span className="rb-mini-sep" />
                  <div className="rb-split-wrap">
                    <button
                      className="rb-icon"
                      disabled={!canEdit || !!hfEd}
                      aria-expanded={dropdown === 'case'}
                      data-tip={t('ribbonChangeCase')}
                      onClick={() => setDropdown((v) => (v === 'case' ? null : 'case'))}
                    >
                      <IconChangeCase />
                      <span className="rb-caret-inline">
                        <IconCaret />
                      </span>
                    </button>
                    {dropdown === 'case' && (
                      <div data-rb-panel="" className="spacing-menu case-menu">
                        <button onClick={() => changeCase('sentence')}>
                          {t('ribbonCaseSentence')}
                        </button>
                        <button onClick={() => changeCase('lower')}>{t('ribbonCaseLower')}</button>
                        <button onClick={() => changeCase('upper')}>{t('ribbonCaseUpper')}</button>
                        <button onClick={() => changeCase('title')}>{t('ribbonCaseTitle')}</button>
                        <button onClick={() => changeCase('toggle')}>{TOGGLE_CASE_LABEL[lang]}</button>
                        {(zh || lang === 'ja') && (
                          <>
                            <button onClick={() => changeCase('halfWidth')}>半角</button>
                            <button onClick={() => changeCase('fullWidth')}>全角</button>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                  <button
                    className="rb-icon"
                    disabled={!canEdit}
                    data-tip={t('ribbonClearFormatting')}
                    aria-label={t('ribbonClearFormatting')}
                    onClick={() => chain().unsetAllMarks().run()}
                  >
                    <IconClearFormat />
                  </button>
                </div>
                <div className="rb-row">
                  {markBtn('bold', fs.bold, t('ribbonBoldTip'), <b>B</b>)}
                  {markBtn('italic', fs.italic, t('ribbonItalicTip'), <i>I</i>)}
                  {markBtn('underline', fs.underline, t('ribbonUnderlineTip'), <u>U</u>)}
                  {markBtn('strike', fs.strike, t('ribbonStrikethrough'), <s>ab</s>)}
                  <button
                    className={`rb-icon ${fs.vertAlign === 'subscript' ? 'active' : ''}`}
                    disabled={!canEdit}
                    data-tip={t('ribbonSubscript')}
                    onClick={() => toggleVertAlign('subscript')}
                  >
                    <IconSubscript />
                  </button>
                  <button
                    className={`rb-icon ${fs.vertAlign === 'superscript' ? 'active' : ''}`}
                    disabled={!canEdit}
                    data-tip={t('ribbonSuperscript')}
                    onClick={() => toggleVertAlign('superscript')}
                  >
                    <IconSuperscript />
                  </button>
                  <span className="rb-mini-sep" />
                  {/* highlight: main button applies pen color, caret opens palette */}
                  <div className="rb-split-wrap">
                    <button
                      className={`rb-icon rb-color-btn ${fs.highlight ? 'active' : ''}`}
                      disabled={!canEdit}
                      data-tip={t('ribbonTextHighlightColor')}
                      aria-label={t('ribbonTextHighlightColor')}
                      onClick={() =>
                        setTextStyle({
                          highlight: fs.highlight === penHighlight ? null : penHighlight,
                        })
                      }
                    >
                      <span className="rb-color-glyph rb-color-glyph-svg">
                        <IconHighlight />
                        <span
                          className="rb-color-bar"
                          style={{ background: HIGHLIGHT_CSS[penHighlight] }}
                        />
                      </span>
                    </button>
                    <button
                      className={`rb-caret rb-color-caret${dropdown === 'highlight' ? ' active' : ''}`}
                      disabled={!canEdit}
                      onClick={() => setDropdown((v) => (v === 'highlight' ? null : 'highlight'))}
                    >
                      <IconCaret />
                    </button>
                    {dropdown === 'highlight' && (
                      <div
                        data-rb-panel=""
                        className="color-palette color-palette-highlight color-palette-highlight-word"
                      >
                        <div className="color-section-title color-highlight-title">
                          {t('ribbonHighlightColors')}
                        </div>
                        <div className="color-highlight-grid">
                          {HIGHLIGHTS.map((h) => (
                            <button
                              key={h}
                              className={`color-swatch color-highlight-swatch ${fs.highlight === h ? 'selected' : ''}`}
                              data-tip={h}
                              aria-label={h}
                              style={{ background: HIGHLIGHT_CSS[h] }}
                              onClick={() => {
                                setPenHighlight(h)
                                setTextStyle({ highlight: h })
                              }}
                            />
                          ))}
                        </div>
                        <button
                          className={`color-none color-highlight-none ${!fs.highlight ? 'selected' : ''}`}
                          onClick={() => setTextStyle({ highlight: null })}
                        >
                          {t('ribbonNoColor')}
                        </button>
                      </div>
                    )}
                  </div>
                  {/* font color: main button applies pen color, caret opens palette */}
                  <div className="rb-split-wrap">
                    <button
                      className="rb-icon rb-color-btn"
                      disabled={!canEdit}
                      data-tip={t('ribbonFontColor')}
                      onClick={() => setTextStyle({ color: penColor })}
                    >
                      <span className="rb-color-glyph rb-color-glyph-svg">
                        <IconFontColorA />
                        <span
                          className="rb-color-bar"
                          style={{ background: `#${penColor ?? '000000'}` }}
                        />
                      </span>
                    </button>
                    <button
                      className={`rb-caret rb-color-caret${dropdown === 'color' ? ' active' : ''}`}
                      disabled={!canEdit}
                      onClick={() => setDropdown((v) => (v === 'color' ? null : 'color'))}
                    >
                      <IconCaret />
                    </button>
                    {dropdown === 'color' && (
                      <ShapeColorPalette
                        current={fs.textColor}
                        noneLabel={t('ribbonAutomatic')}
                        onPick={(hex) => {
                          if (!hex) {
                            setPenColor(null)
                            setTextStyle({ color: null })
                          } else {
                            setPenColor(hex)
                            setTextStyle({ color: hex })
                          }
                        }}
                      />
                    )}
                  </div>
                </div>
              </div>
              <div className="ribbon-group-label">{t('ribbonGroupFont')}</div>
            </div>

            <div className="ribbon-sep" />

            {/* ---- Paragraph ---- */}
            <div className="ribbon-group">
              <div className="ribbon-group-items rb-font-group">
                <div className="rb-row">
                  <div className="rb-split-wrap">
                    <button
                      className={`rb-icon ${fs.listBullet ? 'active' : ''}`}
                      disabled={!canEdit || !!sub}
                      data-tip={t('ribbonBullets')}
                      aria-label={t('ribbonBullets')}
                      onClick={() => toggleList('bullet')}
                    >
                      <IconBullets />
                    </button>
                    <button
                      className={`rb-caret${dropdown === 'bulletLib' ? ' active' : ''}`}
                      disabled={!canEdit || !!sub}
                      data-tip={t('ribbonBullets')}
                      aria-label={t('ribbonBullets')}
                      onClick={() => setDropdown((v) => (v === 'bulletLib' ? null : 'bulletLib'))}
                    >
                      <IconCaret />
                    </button>
                    {dropdown === 'bulletLib' && (
                      <div data-rb-panel="" className="layout-menu list-gallery list-gallery-word">
                        <div className="list-gallery-title">{t('ribbonBulletLibTitle')}</div>
                        <button
                          className={`list-gallery-card list-gallery-none${!fs.listBullet && !fs.listOrdered ? ' selected' : ''}`}
                          onClick={() => {
                            clearList()
                            setDropdown(null)
                          }}
                        >
                          {t('ribbonListNone')}
                        </button>
                        {BULLET_LIBRARY.map((glyph) => (
                          <button
                            key={glyph}
                            className="list-gallery-card list-gallery-glyph"
                            onClick={() => {
                              applyListPreset(bulletPresetLevels(glyph))
                              setDropdown(null)
                            }}
                          >
                            {glyph}
                          </button>
                        ))}
                        <button
                          className="list-gallery-define"
                          onClick={() => {
                            setListDialog(true)
                            setDropdown(null)
                          }}
                        >
                          {t('ribbonDefineNewBullet')}…
                        </button>
                      </div>
                    )}
                  </div>
                  <div className="rb-split-wrap">
                    <button
                      className={`rb-icon ${fs.listOrdered ? 'active' : ''}`}
                      disabled={!canEdit || !!sub}
                      data-tip={t('ribbonNumbering')}
                      aria-label={t('ribbonNumbering')}
                      onClick={() => toggleList('ordered')}
                    >
                      <IconNumbered />
                    </button>
                    <button
                      className={`rb-caret${dropdown === 'numberLib' ? ' active' : ''}`}
                      disabled={!canEdit || !!sub}
                      data-tip={t('ribbonNumbering')}
                      aria-label={t('ribbonNumbering')}
                      onClick={() => setDropdown((v) => (v === 'numberLib' ? null : 'numberLib'))}
                    >
                      <IconCaret />
                    </button>
                    {dropdown === 'numberLib' && (
                      <div data-rb-panel="" className="layout-menu list-gallery list-gallery-word">
                        <div className="list-gallery-title">{t('ribbonNumberLibTitle')}</div>
                        <button
                          className={`list-gallery-card list-gallery-none${!fs.listBullet && !fs.listOrdered ? ' selected' : ''}`}
                          onClick={() => {
                            clearList()
                            setDropdown(null)
                          }}
                        >
                          {t('ribbonListNone')}
                        </button>
                        {NUMBER_LIBRARY.map((n, i) => {
                          const levels = numberPresetLevels(n.numFmt, n.pattern)
                          return (
                            <button
                              key={i}
                              className="list-gallery-card list-gallery-preview"
                              onClick={() => {
                                applyListPreset(levels)
                                setDropdown(null)
                              }}
                            >
                              {[1, 2, 3].map((v) => (
                                <span key={v} className="list-gallery-preview-row">
                                  <span className="list-gallery-preview-prefix">
                                    {n.pattern.replace('%1', formatNumber(v, n.numFmt))}
                                  </span>
                                  <span className="list-gallery-preview-line" />
                                </span>
                              ))}
                            </button>
                          )
                        })}
                        <button
                          className="list-gallery-define"
                          onClick={() => {
                            setListDialog(true)
                            setDropdown(null)
                          }}
                        >
                          {t('ribbonDefineNewNumber')}…
                        </button>
                      </div>
                    )}
                  </div>
                  <div className="rb-split-wrap">
                    <button
                      className="rb-icon"
                      disabled={!canEdit || !!sub}
                      data-tip={t('ribbonMultilevelTip')}
                      aria-label={t('ribbonMultilevelTip')}
                      onClick={() => setDropdown((v) => (v === 'multiLib' ? null : 'multiLib'))}
                    >
                      <IconMultilevel />
                    </button>
                    {dropdown === 'multiLib' && (
                      <div data-rb-panel="" className="layout-menu list-gallery list-gallery-multi">
                        {MULTILEVEL_LIBRARY.map((levels, i) => (
                          <button
                            key={i}
                            className="list-gallery-card list-gallery-card-multi"
                            onClick={() => {
                              applyListPreset(levels)
                              setDropdown(null)
                            }}
                          >
                            {[0, 1, 2].map((lvl) => (
                              <span key={lvl} style={{ paddingLeft: lvl * 10 }}>
                                {previewLevelText(levels, lvl)} ———
                              </span>
                            ))}
                          </button>
                        ))}
                        <button
                          className="list-gallery-define"
                          onClick={() => {
                            setListDialog(true)
                            setDropdown(null)
                          }}
                        >
                          {t('ribbonDefineNewList')}…
                        </button>
                      </div>
                    )}
                  </div>
                  <span className="rb-mini-sep" />
                  <button
                    className="rb-icon"
                    disabled={!canEdit || !!sub}
                    data-tip={t('ribbonDecreaseIndent')}
                    aria-label={t('ribbonDecreaseIndent')}
                    onClick={() => changeIndent(-1)}
                  >
                    <IconIndentDec />
                  </button>
                  <button
                    className="rb-icon"
                    disabled={!canEdit || !!sub}
                    data-tip={t('ribbonIncreaseIndent')}
                    aria-label={t('ribbonIncreaseIndent')}
                    onClick={() => changeIndent(1)}
                  >
                    <IconIndentInc />
                  </button>
                  <span className="rb-mini-sep" />
                  <button
                    className="rb-icon"
                    disabled={!canEdit}
                    data-tip={t('ribbonSort')}
                    aria-label={t('ribbonSort')}
                    onClick={onTableSort}
                  >
                    <IconSort />
                  </button>
                  <button
                    className={`rb-icon ${showMarks ? 'active' : ''}`}
                    disabled={!hasDoc}
                    data-tip={t('ribbonShowMarks')}
                    aria-label={t('ribbonShowMarks')}
                    onClick={() => onShowMarks(!showMarks)}
                  >
                    <IconPilcrow />
                  </button>
                </div>
                <div className="rb-row">
                  <button
                    className={`rb-icon ${activeAlign === 'left' ? 'active' : ''}`}
                    disabled={!canEdit}
                    data-tip={t('ribbonAlignLeftTip')}
                    aria-label={t('ribbonAlignLeftTip')}
                    onClick={() => alignSelection('left')}
                  >
                    <IconAlignLeft />
                  </button>
                  <button
                    className={`rb-icon ${activeAlign === 'center' ? 'active' : ''}`}
                    disabled={!canEdit}
                    data-tip={t('ribbonAlignCenterTip')}
                    aria-label={t('ribbonAlignCenterTip')}
                    onClick={() => alignSelection('center')}
                  >
                    <IconAlignCenter />
                  </button>
                  <button
                    className={`rb-icon ${activeAlign === 'right' ? 'active' : ''}`}
                    disabled={!canEdit}
                    data-tip={t('ribbonAlignRightTip')}
                    aria-label={t('ribbonAlignRightTip')}
                    onClick={() => alignSelection('right')}
                  >
                    <IconAlignRight />
                  </button>
                  <button
                    className={`rb-icon ${activeAlign === 'justify' ? 'active' : ''}`}
                    disabled={!canEdit}
                    data-tip={t('ribbonJustifyTip')}
                    aria-label={t('ribbonJustifyTip')}
                    onClick={() => alignSelection('justify')}
                  >
                    <IconAlignJustify />
                  </button>
                  <span className="rb-mini-sep" />
                  <button
                    className={`rb-icon ${!fs.bidi ? 'active' : ''}`}
                    disabled={!canEdit || !!sub}
                    data-tip={t('ribbonDirLtrTip')}
                    aria-label={t('ribbonDirLtrTip')}
                    onClick={() => setParagraphDirection(editor, 'ltr')}
                  >
                    <IconDirLtr />
                  </button>
                  <button
                    className={`rb-icon ${fs.bidi ? 'active' : ''}`}
                    disabled={!canEdit || !!sub}
                    data-tip={t('ribbonDirRtlTip')}
                    aria-label={t('ribbonDirRtlTip')}
                    onClick={() => setParagraphDirection(editor, 'rtl')}
                  >
                    <IconDirRtl />
                  </button>
                  <span className="rb-mini-sep" />
                  <div className="rb-split-wrap">
                    <button
                      className={`rb-icon ${activeSpacing ? 'active' : ''}`}
                      disabled={!canEdit}
                      data-tip={t('ribbonLineSpacing')}
                      aria-label={t('ribbonLineSpacing')}
                      onClick={() => setDropdown((v) => (v === 'spacing' ? null : 'spacing'))}
                    >
                      <IconLineSpacing />
                      <span className="rb-caret-inline">
                        <IconCaret />
                      </span>
                    </button>
                    {dropdown === 'spacing' && (
                      <div data-rb-panel="" className="spacing-menu">
                        {LINE_SPACINGS.map((s) => (
                          <button
                            key={s}
                            className={activeSpacing === s ? 'active' : ''}
                            // presets are multiples: clear any atLeast/exact rule so they take effect
                            onClick={() =>
                              setParaAttr({ lineSpacing: s, lineRule: null, lineRawTwips: null })
                            }
                          >
                            {s.toFixed(2).replace(/0+$/, '').replace(/\.$/, '.0')}
                          </button>
                        ))}
                        <button
                          onClick={() =>
                            setParaAttr({ lineSpacing: null, lineRule: null, lineRawTwips: null })
                          }
                        >
                          {t('ribbonDefault')}
                        </button>
                        {onParagraphDialog && (
                          <button
                            onClick={() => {
                              setDropdown(null)
                              onParagraphDialog()
                            }}
                          >
                            {t('ribbonLineSpacingOptions')}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                  <div className="rb-split-wrap">
                    <button
                      className={`rb-icon ${fs.shadingFill ? 'active' : ''}`}
                      disabled={!canEdit}
                      data-tip={t('ribbonParagraphShading')}
                      aria-label={t('ribbonParagraphShading')}
                      onClick={() => setDropdown((v) => (v === 'shading' ? null : 'shading'))}
                    >
                      <IconShading />
                      <span className="rb-caret-inline">
                        <IconCaret />
                      </span>
                    </button>
                    {dropdown === 'shading' && (
                      <div data-rb-panel="" className="color-palette">
                        {COLORS.map((c) => (
                          <button
                            key={c.hex}
                            className="color-swatch"
                            style={{ background: `#${c.hex}` }}
                            data-tip={t(c.nameKey)}
                            aria-label={t(c.nameKey)}
                            onClick={() =>
                              setParaAttr({
                                shadingFill: c.hex,
                                shadingDisplay: null,
                                shadingPattern: null,
                                shadingClear: null,
                              })
                            }
                          />
                        ))}
                        <button
                          className="color-clear"
                          onClick={() =>
                            setParaAttr({
                              shadingFill: null,
                              shadingDisplay: null,
                              shadingPattern: null,
                              shadingClear: true,
                            })
                          }
                        >
                          {t('ribbonNoShading')}
                        </button>
                      </div>
                    )}
                  </div>
                  <div className="rb-split-wrap">
                    <button
                      className={`rb-icon ${fs.paraBorders ? 'active' : ''}`}
                      disabled={!canEdit}
                      data-tip={t('ribbonParagraphBorders')}
                      aria-label={t('ribbonParagraphBorders')}
                      onClick={() => setDropdown((v) => (v === 'borders' ? null : 'borders'))}
                    >
                      <IconBorderAll />
                      <span className="rb-caret-inline">
                        <IconCaret />
                      </span>
                    </button>
                    {dropdown === 'borders' && (
                      <div data-rb-panel="" className="spacing-menu borders-menu">
                        <button onClick={() => setParaAttr({ borders: 'b' })}>
                          {t('ribbonBorderBottom')}
                        </button>
                        <button onClick={() => setParaAttr({ borders: 't' })}>
                          {t('ribbonBorderTop')}
                        </button>
                        <button onClick={() => setParaAttr({ borders: 'l' })}>
                          {t('ribbonBorderLeft')}
                        </button>
                        <button onClick={() => setParaAttr({ borders: 'r' })}>
                          {t('ribbonBorderRight')}
                        </button>
                        <button onClick={() => setParaAttr({ borders: 'tblr' })}>
                          {t('ribbonBorderBox')}
                        </button>
                        <button onClick={() => setParaAttr({ borders: null })}>
                          {t('ribbonNoBorders')}
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              </div>
              <div className="ribbon-group-label">{t('ribbonGroupParagraph')}</div>
            </div>

            <div className="ribbon-sep" />

            {/* ---- Styles ---- */}
            <div className="ribbon-group ribbon-group-styles" data-tight="1001">
              <div className="ribbon-group-items rb-split-wrap style-gallery-wrap">
                {inlineStyles > 0 && (
                  <div className="style-gallery-inline">{renderStyleCards(false, inlineStyles)}</div>
                )}
                <button
                  className={inlineStyles ? 'style-gallery-more rb-styles-gallery' : 'rb-big rb-styles-gallery'}
                  disabled={!canEdit}
                  aria-expanded={dropdown === 'styleGallery'}
                  aria-label={t('ribbonGroupStyles')}
                  data-tip={t('ribbonMoreStyles')}
                  onClick={() => setDropdown(v => v === 'styleGallery' ? null : 'styleGallery')}
                >
                  {inlineStyles ? <IconCaret /> : (
                    <>
                      <span className="rb-big-icon"><i aria-hidden="true">Aa</i><IconCaret /></span>
                      <span>{t('ribbonGroupStyles')}</span>
                    </>
                  )}
                </button>
                {dropdown === 'styleGallery' && (
                  <div data-rb-panel="" className="style-gallery-menu">
                    {renderStyleCards(true)}
                  </div>
                )}
              </div>
              <div className="ribbon-group-label">{t('ribbonGroupStyles')}</div>
            </div>
          </>
        ) : tab === 'draw' ? (
          <DrawTab
            hasDoc={hasDoc}
            tool={inkTool}
            onTool={onInkTool}
            pen={inkPen}
            onPen={onInkPen}
            highlighter={inkHighlighter}
            onHighlighter={onInkHighlighter}
            annotationCount={inkCount}
            onClearAll={onInkClearAll}
          />
        ) : tab === 'insert' ? (
          <InsertTab
            onInserted={() => { setDropdown(null); setTab('tableDesign') }}
            editor={editor}
            hasDoc={canEdit}
            dropdown={dropdown}
            setDropdown={setDropdown}
            header={header}
            onHeader={onHeader}
            onEditHeader={onEditHeader}
            onPageNumFormat={onPageNumFormat}
            onTocSettings={onTocSettings}
            onInsertField={onInsertField}
            footer={footer}
            onFooter={onFooter}
            onEditFooter={onEditFooter}
            titlePg={titlePg}
            onTitlePg={onTitlePg}
            evenOddHf={evenOddHf}
            onEvenOddHf={onEvenOddHf}
            canComment={canComment}
            onNewComment={onNewComment}
            isProtected={isProtected}
            commentsAllowed={commentsAllowed}
          />
        ) : tab === 'design' ? (
          <DesignTab
            editor={editor}
            hasDoc={canEdit}
            dropdown={dropdown}
            setDropdown={setDropdown}
            pageColor={pageColor}
            onPageColor={onPageColor}
            section={section}
            onSection={onSection}
            watermark={watermark}
            onWatermark={onWatermark}
            themeFonts={themeFonts}
            onThemeFonts={onThemeFonts}
            onThemeColors={onThemeColors}
          />
        ) : tab === 'layout' ? (
          <LayoutTab
            editor={editor}
            hasDoc={canEdit}
            dropdown={dropdown}
            setDropdown={setDropdown}
            section={section}
            onSection={onSection}
            activeSection={activeSection}
            onInsertSectionBreak={onInsertSectionBreak}
          />
        ) : tab === 'references' ? (
          <ReferencesTab
            styles={styles}
            editor={editor}
            hasDoc={canEdit}
            blocks={blocks}
            dropdown={dropdown}
            setDropdown={setDropdown}
            onInsertNote={onInsertNote}
            sources={sources}
            zoteroNoteFields={zoteroNoteFields}
            onAddSource={onAddSource}
            headingPages={headingPages}
          />
        ) : tab === 'mailings' ? (
          <MailingsTab {...mailPreview} />
        ) : tab === 'review' ? (
          <ReviewTab
            editor={editor}
            hasDoc={hasDoc}
            revisionAuthors={revisionAuthors}
            revisionAuthorFilter={revisionAuthorFilter}
            onToggleRevisionAuthor={onToggleRevisionAuthor}
            dropdown={dropdown}
            setDropdown={setDropdown}
            onAiPreset={onAiPreset}
            commentCount={commentCount}
            openCommentCount={openCommentCount}
            commentsView={commentsView}
            onCommentsView={onCommentsView}
            reviewingPane={reviewingPane}
            onReviewingPane={onReviewingPane}
            canComment={canComment}
            onNewComment={onNewComment}
            onDeleteAllComments={onDeleteAllComments}
            onGotoComment={onGotoComment}
            trackChanges={trackChanges}
            onTrackChanges={onTrackChanges}
            spellcheck={spellcheck}
            onSpellcheck={onSpellcheck}
            revisionDisplay={revisionDisplay}
            onRevisionDisplay={onRevisionDisplay}
            balloonMode={balloonMode}
            onBalloonMode={onBalloonMode}
            markupFilter={markupFilter}
            onToggleMarkupFilter={onToggleMarkupFilter}
            revisionCount={revisionCount}
            onRevisionScope={onRevisionScope}
            onDeleteResolvedComments={onDeleteResolvedComments}
            resolvedCommentCount={resolvedCommentCount}
            onGotoRevision={onGotoRevision}
            isProtected={isProtected}
            commentsAllowed={commentsAllowed}
            trackChangesForced={trackChangesForced}
            protectActive={protectActive}
            onProtectDoc={onProtectDoc}
            onCompare={onCompare}
          />
        ) : (
          <ViewTab
            hasDoc={hasDoc}
            filePath={filePath}
            zoom={zoom}
            onZoom={onZoom}
            onZoomFit={onZoomFit}
            darkPage={darkPage}
            onDarkPage={onDarkPage}
            showRuler={showRuler}
            onShowRuler={onShowRuler}
            showNav={showNav}
            onShowNav={onShowNav}
            viewMode={viewMode}
            onViewMode={onViewMode}
            readMode={readMode}
            onReadMode={onReadMode}
            onFocusView={onFocusView}
            showGrid={showGrid}
            onShowGrid={onShowGrid}
            splitView={splitView}
            onSplitView={onSplitView}
            onPagePreview={onPagePreview}
          />
        )}
      </div>

      {pictureDialog === 'cutout' && imageDataUrl && (
        <CutoutDialog
          dataUrl={imageDataUrl}
          onApply={(png) => {
            setPictureDialog(null)
            void applyPictureBytes(png)
          }}
          onCancel={() => setPictureDialog(null)}
        />
      )}
      {pictureDialog === 'crop' && imageDataUrl && (
        <CropDialog
          dataUrl={imageDataUrl}
          initialCrop={editor.getAttributes('docProtected')?.imageCrop}
          onApply={(cropResult) => {
            setPictureDialog(null)
            editor
              .chain()
              .focus()
              .updateAttributes('docProtected', {
                imageCrop: cropResult,
              })
              .run()
          }}
          onCancel={() => setPictureDialog(null)}
        />
      )}
      {listDialog && (
        <ListDefineDialog
          onApply={(levels) => {
            setListDialog(false)
            applyListPreset(levels)
          }}
          onClose={() => setListDialog(false)}
        />
      )}
      {pasteDialog && canEdit && !hfEd && (
        <PasteSpecial editor={ed} defaults={pasteDialog === 'defaults'} onClose={() => setPasteDialog(null)} />
      )}
      {tablePropertiesOpen && (
        <TablePropertiesDialog
          initial={tablePropertiesFromAttrs(tableAttrs)}
          onApply={applyTableProperties}
          onClose={() => setTablePropertiesOpen(false)}
        />
      )}
    </div>
  )
}

// memo + shallow-stable formatState/callback props: caret moves that change no
// displayed format skip re-rendering the whole ribbon
export const Ribbon = memo(RibbonInner)

// ---- Define New Multilevel List dialog ----

const LIST_NUM_FMTS = [
  'decimal',
  'bullet',
  'lowerLetter',
  'upperLetter',
  'lowerRoman',
  'upperRoman',
  'chineseCountingThousand',
] as const

const LIST_FMT_SAMPLES: Record<string, string> = {
  decimal: '1, 2, 3',
  bullet: '● ○ ■',
  lowerLetter: 'a, b, c',
  upperLetter: 'A, B, C',
  lowerRoman: 'i, ii, iii',
  upperRoman: 'I, II, III',
  chineseCountingThousand: '一, 二, 三',
}

const TWIPS_PER_CM = 567

type TableWrapMode = 'none' | 'left' | 'right'

interface TablePropertiesValue {
  autoFit: TableAutoFitMode
  wrap: TableWrapMode
  floatSuppressed: boolean
  positionXCm: number
  positionYCm: number
  distanceCm: number
  marginTopCm: number
  marginRightCm: number
  marginBottomCm: number
  marginLeftCm: number
}

function tablePropertiesFromAttrs(attrs: Record<string, unknown>): TablePropertiesValue {
  const cm = (value: unknown, fallback = 0) =>
    +((Number.isFinite(Number(value)) ? Number(value) : fallback) / TWIPS_PER_CM).toFixed(2)
  const margins = (attrs.cellMar as Record<string, number> | null) ?? {}
  const distance = (attrs.tblFloatDistance as Record<string, number> | null) ?? {}
  const wrap: TableWrapMode =
    attrs.tblFloat === 'left' || attrs.tblFloat === 'right'
      ? attrs.tblFloat
      : attrs.tblFloatSource === 'left' || attrs.tblFloatSource === 'right'
        ? attrs.tblFloatSource
        : 'none'
  return {
    autoFit:
      attrs.tblAutoFit === 'contents' || attrs.tblAutoFit === 'window' ? attrs.tblAutoFit : 'fixed',
    wrap,
    floatSuppressed: attrs.tblFloatSuppressed === true,
    positionXCm: cm(attrs.tblFloatXTwips),
    positionYCm: cm(attrs.tblFloatYTwips),
    distanceCm: cm(distance.right ?? distance.left ?? distance.top ?? distance.bottom, 180),
    marginTopCm: cm(margins.top),
    marginRightCm: cm(margins.right, 108),
    marginBottomCm: cm(margins.bottom),
    marginLeftCm: cm(margins.left, 108),
  }
}

function TablePropertiesDialog({
  initial,
  onApply,
  onClose,
}: {
  initial: TablePropertiesValue
  onApply: (value: TablePropertiesValue) => void
  onClose: () => void
}) {
  const { t } = useI18n()
  const [value, setValue] = useState(initial)
  const update = (patch: Partial<TablePropertiesValue>) =>
    setValue((current) => ({ ...current, ...patch }))
  const numberInput = (
    key:
      | 'positionXCm'
      | 'positionYCm'
      | 'distanceCm'
      | 'marginTopCm'
      | 'marginRightCm'
      | 'marginBottomCm'
      | 'marginLeftCm',
  ) => (
    <input
      type="number"
      min={key === 'positionXCm' || key === 'positionYCm' ? -50 : 0}
      max={50}
      step={0.1}
      value={value[key]}
      onChange={(event) => update({ [key]: Number(event.target.value) || 0 })}
    />
  )
  const wrapLabel: StringKey =
    value.wrap === 'left'
      ? 'appWrapSquareLeft'
      : value.wrap === 'right'
        ? 'appWrapSquareRight'
        : 'appWrapInline'
  const autoFitLabel =
    TABLE_AUTO_FIT_OPTIONS.find(([mode]) => mode === value.autoFit)?.[1] ?? 'ribbonFixedColumnWidth'

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal gs-form table-properties-dialog">
        <div className="table-properties-header">
          <span className="table-properties-header-icon" aria-hidden="true">
            <IconTableProperties size={22} />
          </span>
          <div>
            <h2>{t('ribbonTableProperties')}</h2>
            <p className="modal-desc">
              {t(autoFitLabel)} · {t(wrapLabel)}
            </p>
          </div>
        </div>

        <section className="table-properties-card">
          <h3>{t('ribbonAutoFit')}</h3>
          <div className="table-properties-segments">
            {TABLE_AUTO_FIT_OPTIONS.map(([mode, label]) => (
              <label key={mode} className="table-properties-segment">
                <input
                  type="radio"
                  name="table-autofit"
                  checked={value.autoFit === mode}
                  onChange={() => update({ autoFit: mode })}
                />
                <span>{t(label)}</span>
              </label>
            ))}
          </div>
        </section>

        <section className="table-properties-card">
          <h3>{t('ribbonWrapText')}</h3>
          <div className="table-properties-segments">
            {(
              [
                ['none', 'appWrapInline'],
                ['left', 'appWrapSquareLeft'],
                ['right', 'appWrapSquareRight'],
              ] as Array<[TableWrapMode, StringKey]>
            ).map(([mode, label]) => (
              <label key={mode} className="table-properties-segment">
                <input
                  type="radio"
                  name="table-wrap"
                  checked={value.wrap === mode}
                  onChange={() => update({ wrap: mode })}
                />
                <span>{t(label)}</span>
              </label>
            ))}
          </div>
          {value.wrap !== 'none' && (
            <div className="table-properties-grid">
              <label>
                {t('ribbonHorizontalPosition')}
                <span>
                  {numberInput('positionXCm')}
                  {t('ribbonCm')}
                </span>
              </label>
              <label>
                {t('ribbonVerticalPosition')}
                <span>
                  {numberInput('positionYCm')}
                  {t('ribbonCm')}
                </span>
              </label>
              <label>
                {t('ribbonDistanceFromText')}
                <span>
                  {numberInput('distanceCm')}
                  {t('ribbonCm')}
                </span>
              </label>
            </div>
          )}
        </section>

        <section className="table-properties-card table-properties-margins">
          <h3>{t('ribbonCellMargins')}</h3>
          <div className="table-properties-margin-layout">
            <div className="table-properties-grid">
              <label>
                {t('ribbonMarginTop')}
                <span>
                  {numberInput('marginTopCm')}
                  {t('ribbonCm')}
                </span>
              </label>
              <label>
                {t('ribbonMarginBottom')}
                <span>
                  {numberInput('marginBottomCm')}
                  {t('ribbonCm')}
                </span>
              </label>
              <label>
                {t('ribbonMarginLeft')}
                <span>
                  {numberInput('marginLeftCm')}
                  {t('ribbonCm')}
                </span>
              </label>
              <label>
                {t('ribbonMarginRight')}
                <span>
                  {numberInput('marginRightCm')}
                  {t('ribbonCm')}
                </span>
              </label>
            </div>
            <div className="table-margin-preview" aria-hidden="true">
              <span className="table-margin-value top">{value.marginTopCm}</span>
              <span className="table-margin-value right">{value.marginRightCm}</span>
              <span className="table-margin-value bottom">{value.marginBottomCm}</span>
              <span className="table-margin-value left">{value.marginLeftCm}</span>
              <span className="table-margin-preview-cell" />
            </div>
          </div>
        </section>

        <div className="modal-actions">
          <button onClick={onClose}>{t('ribbonCancel')}</button>
          <button className="primary" onClick={() => onApply(value)}>
            {t('ribbonOk')}
          </button>
        </div>
      </div>
    </div>
  )
}

function ListDefineDialog({
  onApply,
  onClose,
}: {
  onApply: (levels: CustomNumberingLevel[]) => void
  onClose: () => void
}) {
  const { t } = useI18n()
  const [levels, setLevels] = useState<CustomNumberingLevel[]>(MULTILEVEL_LIBRARY[0])
  const update = (i: number, patch: Partial<CustomNumberingLevel>) =>
    setLevels((ls) => ls.map((l, k) => (k === i ? { ...l, ...patch } : l)))
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal list-define-modal">
        <h2>{t('ribbonDefineNewList')}</h2>
        <div className="list-define-head">
          <span>{t('ribbonListLevel')}</span>
          <span>{t('ribbonListNumStyle')}</span>
          <span>{t('ribbonListFormatText')}</span>
          <span>{t('ribbonListIndentCm')}</span>
          <span>{t('ribbonListPreviewCol')}</span>
        </div>
        <div className="list-define-rows">
          {levels.map((l, i) => (
            <div key={i} className="list-define-row">
              <span>{i + 1}</span>
              <Dropdown
                value={l.numFmt}
                ariaLabel={t('ribbonListNumStyle')}
                options={LIST_NUM_FMTS.map((f) => ({ value: f, label: LIST_FMT_SAMPLES[f] }))}
                onPick={(numFmt) => {
                  update(i, {
                    numFmt,
                    lvlText:
                      numFmt === 'bullet'
                        ? '•'
                        : l.lvlText.includes('%')
                          ? l.lvlText
                          : `%${i + 1}.`,
                  })
                }}
              />
              <input value={l.lvlText} onChange={(e) => update(i, { lvlText: e.target.value })} />
              <input
                type="number"
                step="0.25"
                min="0"
                value={+(l.indentLeft / TWIPS_PER_CM).toFixed(2)}
                onChange={(e) =>
                  update(i, {
                    indentLeft: Math.max(
                      0,
                      Math.round(parseFloat(e.target.value || '0') * TWIPS_PER_CM),
                    ),
                  })
                }
              />
              <span className="list-define-preview" style={{ paddingLeft: Math.min(i * 8, 48) }}>
                {previewLevelText(levels, i)}
              </span>
            </div>
          ))}
        </div>
        <div className="modal-actions">
          <button onClick={onClose}>{t('ribbonCancel')}</button>
          <button onClick={() => onApply(levels)}>{t('ribbonOk')}</button>
        </div>
      </div>
    </div>
  )
}
