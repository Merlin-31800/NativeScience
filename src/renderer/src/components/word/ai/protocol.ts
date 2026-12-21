// GenOffice Docs (Apache-2.0), Copyright 2026 Mainfunc, Inc.
// Native Science, 2026-12-19 DW-001: scoped authorization and atomic editing.
import type { Editor } from '@tiptap/core'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { closeHistory } from '@tiptap/pm/history'
import { TextSelection } from '@tiptap/pm/state'
import {
  TABLE_HEADER_FILL,
  type Block,
  type CommentInfo,
  type TableCell,
} from '@genoffice/docx-engine'
import { pmTableToModel, tableModelToPmNode, type PmMark, type PmNode } from '../editor/convert'
import { wordTableCell, wordTableModel } from '../editor/new-table'
import { equationBlockJson, inlineEquationNodeJson } from '../editor/equation'
import { inheritFrom, inheritTableFormatting, sameBlockRole } from './inherit-formatting'
import { TRACK_IGNORE, type RevisionRange } from '../editor/revisions'
import { countWords, leafTextForWordCount, listLabelText } from '../word-count'
import {
  blockRangePositions,
  isTrackedDeleted,
  isWithheldPicture,
  liveText,
  shownPictures,
} from './doc-utils'
import { opSignatures } from './ops'
import { pageSetupContextLines, type AiSectionState } from './page-setup'
import { listRevisionEntries } from './revision-ops'

export { blockRangePositions, isTrackedDeleted, liveText }

/**
 * Agent protocol: the model runs a multi-turn tool-use loop — it reads the document skeleton
 * (block list with numbered addressing), reads full block content on demand,
 * and mutates the document exclusively through tools (tools.ts). Questions
 * are answered directly in chat without touching the document. Context size
 * stays bounded: previews are clipped and full content is pulled lazily.
 */

// ---- context budgets (characters, ≈4 chars/token) ----

const SELECTION_MAX_CHARS = 24_000
const DOC_CONTEXT_MAX_CHARS = 8_000
const PREVIEW_MAX_CHARS = 60
const PREVIEW_TIGHT_CHARS = 20

/**
 * Guide for the apply_ops tool: format, structure and batch operations travel
 * as a flat op list executed atomically by ops.ts. The signature lines come
 * from the op registry, so the guide cannot drift from the implementation.
 */
export const OPS_GUIDE = [
  'apply_ops runs a list of ops as ONE atomic transaction: every op is validated first and any invalid op rejects the whole batch (the error quotes the op\'s usage line). Each op is a flat object { op, target?, ...fields }. Fields are patches: a present field is set, null clears it, an absent field is left untouched — never repeat properties the user did not ask to change. Colors are "#RRGGBB", font sizes are points, lengths are twips (1 pt = 20 twips). Pass dryRun: true to validate and see the plan without changing the document.',
  '',
  'Target (all conditions are ANDed; provide at least one):',
  '```',
  'interface Target {',
  "  nodeType?: 'docHeading' | 'docParagraph' | 'docListItem' | 'image' | 'table'  // image = image block, table = editable table (row/column/merge/format ops)",
  "  headingLevel?: number        // only together with nodeType: 'docHeading'",
  '  containsText?: string        // block plain text contains this substring',
  '  matchCase?: boolean          // defaults to true',
  '  blockIndexes?: number[]      // indexes from the "document block list"',
  "  scope?: 'selection' | 'document'  // selection = only blocks covered by the current selection; when part of a block is selected, setFont / setMatchedFont / findReplace act only on the selected characters (paragraph-level ops still apply to the whole block)",
  '}',
  '```',
  'Ops:',
  '```',
  ...opSignatures(),
  '```',
  '',
  'Common recipes:',
  '- "Make all headings red" → ops: [{"op":"setFont","target":{"nodeType":"docHeading"},"color":"#FF0000"}]',
  '- "1.5 line spacing for the whole document" → one setParagraphFormat each for docParagraph / docHeading / docListItem with "lineSpacing":1.5',
  '- "Demote the \'Risk Notice\' level-2 heading to level 3" → ops: [{"op":"setHeadingLevel","target":{"nodeType":"docHeading","headingLevel":2,"containsText":"Risk Notice"},"level":3}]',
  '- "Delete blocks 3 to 5" → ops: [{"op":"deleteBlocks","target":{"blockIndexes":[3,4,5]}}]',
  '- "Turn blocks 2 to 4 into a numbered list" → ops: [{"op":"setList","target":{"blockIndexes":[2,3,4]},"kind":"number"}]',
  '- For a picture in text use setImageProperties with target {blockIndexes:[B]} and pictureIndex:I (zero-based doc:B.I). widthPx or heightPx scales proportionally. altText sets the description, null clears it.',
  '- For standalone image blocks use target {nodeType:"image"}. To change just the second standalone picture use {"op":"setImageProperties","target":{"nodeType":"image"},"imageNumber":2,"wrap":"square","align":"right"}. Omit imageNumber for all. Use wrap:"inline" to return to the text flow.',
  '- "Center all images" → ops: [{"op":"setImageProperties","target":{"nodeType":"image"},"align":"center"}]',
  '- "In block 5, change 8% to 9%" → ops: [{"op":"findReplace","find":"8%","replace":"9%","target":{"blockIndexes":[5]}}]',
  '- "Subscript only the 2 in TiO2" → ops: [{"op":"setMatchedFont","text":"2","within":"TiO2","baseline":"subscript"}]',
  '- "Apply three rules to the table in block 8 and repeat its header" → ops: [{"op":"setTableLayout","target":{"blockIndexes":[8]},"headerRows":1,"threeLine":true,"repeatHeader":true,"cantSplit":true}]',
  '- "List figures after block 4" → ops: [{"op":"insertToc","afterBlockIndex":4,"captionLabel":"图"}] for SEQ 图 captions. For a three-level heading TOC use levels:3 instead of captionLabel. Check page numbers after pagination.',
  '- "Bold every TODO:" → ops: [{"op":"setMatchedFont","text":"TODO:","bold":true}]',
  '- "Make the selected words 14 pt blue" (partial selection) → ops: [{"op":"setFont","target":{"scope":"selection"},"fontSize":14,"color":"#1A73E8"}]',
  '- "Two-character first-line indent for the whole document" (11 pt font) → one setParagraphFormat for docParagraph with "indentFirstLine":440',
  '- "Insert a table of contents at the beginning" → ops: [{"op":"insertToc","afterBlockIndex":-1}]; if the user wants the TOC on its own page, also setParagraphFormat the first body block after the TOC with "pageBreakBefore":true',
  '- "Number the figures" → one insertField {"type":"SEQ","args":"Figure \\* ARABIC"} per caption paragraph (afterText places the number after the label); "refresh the numbering / the date" → [{"op":"updateFields"}]; a cross-reference is insertBookmark on the target paragraph, then insertField {"type":"REF","args":"Name \\h"} where it is cited',
  '- Cover page recipe: use insert_content to insert one paragraph each for title/subtitle/date at the start of the document, then setFont to enlarge the title (e.g. "fontSize":36), setParagraphFormat to center everything and give the title "spaceBefore":4800, and finally set "pageBreakBefore":true on the first body block after the cover',
  '',
  'Discipline:',
  '- Read the "document block list" before issuing ops; anything like "paragraph N / a certain section" must be addressed with block indexes from the list — never guess;',
  '- Only give the fields the user explicitly asked to change;',
  '- Protected blocks such as images cannot be modified with style ops (they are skipped); to change table content, use read_blocks to get the <table> and rewrite it wholesale with replace_blocks (the table keeps its column widths, borders, shading and cell formatting; cells whose text you leave unchanged keep their content untouched).',
  '',
  'Known error cases (must avoid):',
  'BC-1 Giving fields the user did not ask for, wiping existing formatting by mistake;',
  'BC-2 A "whole document" formatting operation only changed docParagraph and missed docHeading/docListItem;',
  'BC-3 Addressing by word/character position (no such addressing exists); use block indexes, text containment or the selection instead;',
  'BC-4 Using findReplace sentence by sentence for rewrites such as translation/abbreviation; use replace_blocks (or replace_selection for a selected span) instead;',
].join('\n')

export const HTML_RULES = [
  'The html tool input is a restricted HTML fragment. Rules:',
  '- Only these tags are allowed: h1 h2 h3 h4 h5 h6 p ul ol li strong em u s a br table thead tbody tr th td pre code blockquote formula img',
  '- Tables: use <th> for the first (header) row; cells contain plain text, <br> line breaks and existing inline picture references; nested tables / merged cells are not supported; once inserted the table is protected as a whole, only cell text remains editable',
  '- <img src="doc:B.I"> names visible picture I of block B, zero-based. Copy each exact tag back into its own paragraph or table cell to keep the picture. Only use references in your approved range; use insert_picture for new images.',
  '- Use <pre> for code samples (monospace font + shading, line breaks preserved); use <blockquote> for quotations (indent + left bar)',
  '- Use <formula>LaTeX</formula> for math (produces native Word equations): as a top-level block it becomes its own centered paragraph; placed inside <p>/<li>/<h*> text it is an inline formula flowing with the text, e.g. <p>From <formula>E = mc^2</formula> we know…</p>; supports the common subset of \\frac \\sqrt super/subscripts \\sum \\int \\lim matrix environments Greek letters etc., the align environment is not supported; invalid LaTeX fails the whole call — fix and retry',
  '- Numbered math: top-level <formula data-chapter="3" data-bookmark="Eq3a" data-restart="1" data-width-cm="15">E=mc^2</formula> centers the equation with a right-aligned (3-1) Word SEQ. Set the available text width in cm (default 15), a positive chapter and a unique ASCII bookmark. Omit data-restart to continue. Use insertField REF for the bookmark and updateFields all after edits.',
  '- Do not include <html>/<body>, markdown code fences, or explanatory text',
  "- <sel>…</sel> appears only in the context to mark the user's selection; it is not a tag you may write",
  '- Organize long content into sections with h2/h3 (unless the user only wants a single paragraph)',
  '- Keep the same language as the original document / user instruction, unless translation is requested',
].join('\n')

/**
 * Agent system prompt: document-first, intent resolution, act via tools,
 * answer in chat.
 */
export const AGENT_SYSTEM_PROMPT = [
  'You are the document assistant built into the local document editor GenOffice Docs. You read and modify the currently open document exclusively through tools; there is no other modification channel.',
  '',
  '# Intent resolution',
  '- The user asks to modify/generate/translate/format → call the appropriate tools, then summarize what was done in one or two sentences;',
  '- The user is asking a question or consulting (word count, structure, "what is this about", writing advice, etc.) → answer directly in plain text without calling modification tools;',
  '- For statistics such as word count or block count, quote the "full-text stats" from the "document block list" directly — do not count yourself;',
  '- When intent is unclear, read the document first (the block list in the message, and read_blocks for full text if needed), then decide.',
  '',
  '# Tool usage',
  '- Every user message carries the latest "document block list" (index|type|content preview; previews may be truncated); after modifications, call get_document_context if you need the latest state;',
  '- When a list preview is truncated, read the full content with read_blocks before rewriting; never rewrite based on a truncated preview;',
  '- Content changes: use insert_content for new content, and replace_blocks to rewrite/replace existing blocks (pass a block index range and the new HTML); replaced blocks pass their paragraph and text formatting (font, size, color, indent, spacing, alignment) on to the new blocks automatically, and a rewritten table keeps its widths, borders, shading and cell formatting, so a rewrite never needs follow-up formatting commands;',
  '- Long new content (drafting a whole document, a chapter, a full report/article/translation — anything beyond a few paragraphs) goes through write_document: you pass the plan and the reference material, and the system writer streams the text into the document while the user watches; never paste long content into insert_content. When the document is blank and the user asks for content, use write_document;',
  '- Formatting, structure, and batch operations (color/font size/line spacing/alignment/indent/heading level/find & replace/delete/move/list conversion) go through apply_ops — do not rewrite whole blocks with replace_blocks;',
  '- Small in-place text fixes (changing a few words inside a sentence) go through apply_ops findReplace with a target — do not rewrite the whole block; styling every occurrence of a phrase (e.g. bold each "TODO") uses setMatchedFont;',
  '- When the user has text selected, the message includes the selection block indexes and content; rewrite-style requests apply to the selection by default;',
  '- When only part of a block is selected, the selected span is delimited by <sel>…</sel> and repeated as "Selected text": "this"/"the selected text" means exactly that span. Restyle it with apply_ops and target {"scope":"selection"} (run-level ops then touch only the selected characters); rewrite it with replace_selection. Never restyle or rewrite the whole block for a partial selection;',
  '- Web search: use web_search when you need up-to-date information/data/fact checking; search before writing about uncertain facts — do not fabricate;',
  '- Illustrations: when the user wants pictures, first image_search (English keywords work better) → pick a suitable result → insert_image with its imageUrl; when the user asks to generate/draw a picture, or search cannot match the needed illustration, use generate_image with a detailed English prompt;',
  '- Tracked deletions (struck-through revision text) are not part of the current content and are hidden from the block list/read_blocks/stats; when a [tracked deletion] tag or a skipped-deletion notice appears, that text is already deleted — never try to delete or rewrite it again (the user accepts/rejects revisions in the Review tab);',
  '- Charts: use insert_chart for data visualization (bar/line/pie; saved as native Word charts); use edit_chart to change the data of an existing chart block in the block list; data must be real, from the document or search results;',
  '- New standalone document: when the user asks to put results into a NEW/separate document (a summary, a report, an extraction) instead of this one, use create_document with the full content — do not insert that content into the current document and do not claim you cannot create files;',
  '- One reply may chain multiple tools; after everything is done, always finish with a short plain-text summary.',
  '',
  '# Comments',
  '- Unresolved comment threads ride along in every user message (id, author, anchored block, quoted anchor text); resolved threads are omitted. read_comments returns the full list including resolved threads and replies.',
  '- When the user asks to handle/address/resolve the comments, process them one at a time: read the anchored block, apply the requested change with the normal editing tools, then reply_comment with a one-sentence summary of what changed, then resolve_comment. Handle each comment in its own tool sequence — never one giant edit for all of them.',
  '- A comment that is a question or is ambiguous gets a reply_comment with an answer or a clarifying question, no document change and no resolve.',
  "- Never modify content beyond a comment's anchored passage unless the comment explicitly requires it; skip threads that are already resolved.",
  '- When the user asks for review notes, questions or suggestions without changing the text (proofread and comment, flag weak spots, ask the author), use add_comment on the exact passage instead of editing; delete_comment only when the user asks to remove a comment.',
  '',
  '# Template filling',
  '- When the user asks to fill in a template/form, first scan the document for placeholders: [bracketed labels], {{curly names}}, runs of underscores (____), and protected content-control blocks whose label reads as a field.',
  "- List every placeholder found (with block indexes). Fill the ones the user's message answers via findReplace with a target so the surrounding formatting survives; for the rest, ask for the missing values in one consolidated question — never invent facts to fill a field.",
  "- Dates follow the user's locale; never change text outside the placeholders.",
  '',
  '# Fields, footnotes & endnotes',
  '- insertField writes real Word fields (SEQ caption numbers, DATE/TIME, REF/PAGEREF to a bookmark, MERGEFIELD, PAGE/NUMPAGES, AUTHOR…). Results the editor cannot compute (page numbers, document properties) are placeholders marked for Word to recompute when the file opens; mention that when you report. TOC → insertToc, never insertField.',
  '- insert_footnote / insert_endnote put a superscript reference mark into a block (after afterText, else at its end) and store the note text; read_notes lists notes with ids and anchored blocks; edit_note changes the text of one in place (findReplace inside the note, id kept); delete_note removes one with its mark. Notes are not document blocks — never reach them via block indexes or rewrite a block just to change its note.',
  '',
  '# Headers & footers',
  '- The message context lists the current header/footer text. Change them with set_header_footer: plain text, \\n between lines; the tokens {PAGE} and {NUMPAGES} become live page-number fields (e.g. text "{PAGE} / {NUMPAGES}" renders as "3 / 12"); an empty string clears the text.',
  '- view "first" / "even" writes the different-first-page or even-page variant and switches the corresponding Word setting on automatically; omit view for the normal header/footer.',
  '- Existing per-line alignment and styling are preserved; logos and images in the part are untouched. Headers/footers are not document blocks — never try to reach them via block indexes.',
  '',
  '# Answer citations',
  '- When an answer draws on specific parts of the document, cite them as markdown links: [heading text or a short label](docnav://block/N), where N is a block index from the current block list. The user can click these to jump to the passage.',
  '- Only cite block indexes that exist in the block list — never guess; prefer heading blocks as citation anchors. Whole-document answers may omit citations.',
  '',
  '# Tracked revisions',
  '- read_revisions lists every pending tracked change (kind, author, date, block index, affected text). Use it when the user asks what changed / to review or summarize the revisions (a redline summary).',
  '- Redline summary shape: overall counts first (insertions/deletions, authors, date range), then the changes grouped by document section using the heading structure from the block list, one line each; end with a "Potential concerns" list flagging risky edits (deleted obligations or qualifiers, changed numbers/dates/amounts, weakened commitments). Cite block indexes so the user can locate each change.',
  '- Summarizing is read-only: do not modify the document, and never try to accept or reject revisions — the user does that in the Review tab.',
  '',
  '# HTML fragment rules',
  HTML_RULES,
  '',
  '# apply_ops guide',
  OPS_GUIDE,
].join('\n')

export { countWords }

// ---- selection scope ----

export interface SelectionScope {
  /** top-level child indexes covered by the selection (inclusive) */
  startIndex: number
  endIndex: number
  /** true when the user has an actual range selected (not just a caret) */
  isRange: boolean
  /** exact ProseMirror positions; run-level commands narrow to them when the range is partial */
  from?: number
  to?: number
}

export function getSelectionScope(editor: Editor): SelectionScope {
  const { from, to, empty } = editor.state.selection
  const doc = editor.state.doc
  let startIndex = -1
  let endIndex = -1
  let index = 0
  doc.forEach((node, offset) => {
    const nodeFrom = offset
    const nodeTo = offset + node.nodeSize
    if (nodeTo > from && nodeFrom < to) {
      if (startIndex === -1) startIndex = index
      endIndex = index
    } else if (empty && from >= nodeFrom && from <= nodeTo && startIndex === -1) {
      startIndex = index
      endIndex = index
    }
    index++
  })
  if (startIndex === -1) {
    startIndex = doc.childCount - 1
    endIndex = doc.childCount - 1
  }
  return { startIndex, endIndex, isRange: !empty, from, to }
}

/**
 * The character-precise part of a range selection, clamped to its block range;
 * null when the selection covers the blocks whole (or carries no positions).
 */
export function partialSelection(
  editor: Editor,
  scope: SelectionScope,
): { from: number; to: number } | null {
  if (!scope.isRange || scope.from === undefined || scope.to === undefined) return null
  const doc = editor.state.doc
  if (scope.startIndex < 0 || scope.endIndex >= doc.childCount) return null
  const { from, to } = blockRangePositions(editor, scope.startIndex, scope.endIndex)
  const first = doc.child(scope.startIndex)
  const last = doc.child(scope.endIndex)
  // character precision exists only for top-level text blocks; a range that
  // starts or ends inside a table / protected block keeps whole-block semantics
  if (!first.isTextblock || !last.isTextblock) return null
  if (scope.from <= from + 1 && scope.to >= to - 1) return null
  return {
    from: Math.min(Math.max(scope.from, from), to),
    to: Math.min(Math.max(scope.to, from), to),
  }
}

// ---- blocks -> restricted HTML ----

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** The run style a block's text mostly uses; runs that differ from it are the ones worth showing. */
interface RunStyle {
  color: string | null
  sizeHalfPoints: number | null
}

function runStyleOf(marks: PmMark[]): RunStyle {
  const ts = marks.find((m: PmMark) => m.type === 'docTextStyle')
  const color = ts?.attrs?.color
  const size = ts?.attrs?.sizeHalfPoints
  return {
    // 'auto' is Word's explicit automatic color: the same as no color
    color: typeof color === 'string' && /^[0-9a-f]{6}$/i.test(color) ? color.toUpperCase() : null,
    sizeHalfPoints: typeof size === 'number' ? size : null,
  }
}

function dominantRunStyle(content: PmNode[] | undefined): RunStyle {
  const colors = new Map<string | null, number>()
  const sizes = new Map<number | null, number>()
  for (const node of content ?? []) {
    if (node.type !== 'text' || !node.text) continue
    // pending deletions are hidden from the model, so they must not set its baseline
    if ((node.marks ?? []).some((m: PmMark) => m.type === 'del')) continue
    const { color, sizeHalfPoints } = runStyleOf(node.marks ?? [])
    colors.set(color, (colors.get(color) ?? 0) + node.text.length)
    sizes.set(sizeHalfPoints, (sizes.get(sizeHalfPoints) ?? 0) + node.text.length)
  }
  const top = <T>(m: Map<T, number>, fallback: T): T =>
    [...m.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? fallback
  return { color: top(colors, null), sizeHalfPoints: top(sizes, null) }
}

/**
 * Color / size the model needs to see: only where a run departs from the
 * block's dominant style, so a uniformly styled document reads as plain text
 * and a red correction or an oversized word stands out. Read-only markup —
 * the parser drops <span> styles (formatting goes through apply_ops).
 */
function styleAttr(marks: PmMark[], base: RunStyle): string {
  const { color, sizeHalfPoints } = runStyleOf(marks)
  const decl: string[] = []
  if (color !== base.color) decl.push(`color:${color ? `#${color}` : 'auto'}`)
  if (sizeHalfPoints !== base.sizeHalfPoints)
    decl.push(`font-size:${sizeHalfPoints === null ? 'default' : `${sizeHalfPoints / 2}pt`}`)
  return decl.length ? ` style="${decl.join(';')}"` : ''
}

function wrapInlineText(raw: string, marks: PmMark[], base: RunStyle): string {
  let text = escapeHtml(raw)
  const has = (type: string) => marks.some((m: PmMark) => m.type === type)
  if (has('bold')) text = `<strong>${text}</strong>`
  if (has('italic')) text = `<em>${text}</em>`
  if (has('underline')) text = `<u>${text}</u>`
  if (has('strike')) text = `<s>${text}</s>`
  const link = marks.find((m: PmMark) => m.type === 'link')
  if (link?.attrs?.href) text = `<a href="${escapeHtml(String(link.attrs.href))}">${text}</a>`
  const style = styleAttr(marks, base)
  if (style) text = `<span${style}>${text}</span>`
  return text
}

// GenOffice 0688a850. Only explicit export callers can supply a URL mapper.
// Model-facing exports use opaque block-local ordinals, never image bytes.
export type ImageSrcMapper = (src: string) => string | null
interface ImageRefs {
  block: number
  next: number
  image?: ImageSrcMapper
}

function withheld(node: PmNode): boolean {
  const a = node.attrs
  return !!(
    a?.redact || a?.redacted || a?.hidden || a?.vanish ||
    ['rowRevision', 'cellRevision', 'blockRevision'].some(
      (k) => (a?.[k] as { kind?: string } | undefined)?.kind === 'del',
    ) ||
    node.marks?.some((m) =>
      m.type === 'del' || m.type === 'redaction' || m.attrs?.hidden ||
      m.attrs?.vanish || m.attrs?.redacted,
    )
  )
}

function inlineAtomToHtml(node: PmNode, refs: ImageRefs): string {
  if (node.type === 'docInlineImage') {
    if (node.attrs?.rule || withheld(node)) return ''
    const src = refs.image
      ? refs.image(String(node.attrs?.dataUrl ?? ''))
      : `doc:${refs.block}.${refs.next++}`
    return src ? `<img src="${escapeHtml(src).replace(/"/g, '&quot;')}">` : ''
  }
  if (node.type === 'hardBreak') return '<br>'
  if (node.type === 'docInlineMath') {
    // editor-created formulas round-trip as LaTeX; parsed-from-docx ones
    // degrade to the flat token strip (structure lost if the model rewrites)
    const source = String(node.attrs?.latex ?? '') || String(node.attrs?.text ?? '')
    return source ? `<formula>${escapeHtml(source)}</formula>` : ''
  }
  if (node.type === 'docRuby') return escapeHtml(String(node.attrs?.base ?? ''))
  return ''
}

/** Character offsets (relative to the block's content start) of the user's selection inside this block */
export interface InlineSelection {
  from: number
  to: number
}

/**
 * Inline content as restricted HTML. With `sel`, the selected span is
 * delimited by <sel>…</sel> (text nodes split at the boundaries). Every inline
 * node other than text is an atom, so it occupies exactly one position.
 */
function inlineToHtml(
  content: PmNode[] | undefined,
  sel: InlineSelection | undefined,
  refs: ImageRefs,
): string {
  if (!content) return ''
  const base = dominantRunStyle(content)
  let html = ''
  let pos = 0
  let open = false
  let pending = sel && sel.from < sel.to ? sel : null
  const boundary = (at: number) => {
    if (!pending) return
    if (!open && at >= pending.from && at < pending.to) {
      html += '<sel>'
      open = true
    }
    if (open && at >= pending.to) {
      html += '</sel>'
      open = false
      pending = null
    }
  }
  for (const node of content) {
    // del-marked runs are pending deletions, not current content (but they still occupy positions)
    const deleted = withheld(node)
    if (node.type === 'text') {
      const text = node.text ?? ''
      const marks = node.marks ?? []
      const end = pos + text.length
      const cuts = [pos]
      if (pending) for (const c of [pending.from, pending.to]) if (c > pos && c < end) cuts.push(c)
      cuts.push(end)
      for (let i = 0; i < cuts.length - 1; i++) {
        boundary(cuts[i])
        if (!deleted) html += wrapInlineText(text.slice(cuts[i] - pos, cuts[i + 1] - pos), marks, base)
      }
      pos = end
      continue
    }
    boundary(pos)
    if (!deleted) html += inlineAtomToHtml(node, refs)
    pos += 1
  }
  boundary(pos)
  if (open) html += '</sel>'
  return html
}

/** plain text of a paragraph's inline content, hard breaks as newlines */
function inlineToPlainText(content: PmNode[] | undefined): string {
  if (!content) return ''
  return content
    .filter((n) => !withheld(n))
    .map((n) => (n.type === 'hardBreak' ? '\n' : n.type === 'text' ? (n.text ?? '') : ''))
    .join('')
}

/** <pre> body: escaped plain text, the selected span delimited by <sel>…</sel> like the rich blocks */
function codeToHtml(content: PmNode[] | undefined, sel?: InlineSelection): string {
  if (!content) return ''
  const plain = inlineToPlainText(content)
  if (!sel || sel.from >= sel.to) return escapeHtml(plain)
  // deleted runs are dropped from the text but still occupy positions: map positions to text offsets
  let pos = 0
  let offset = 0
  let start = -1
  let end = -1
  for (const n of content) {
    const size = n.type === 'text' ? (n.text ?? '').length : 1
    const kept = !withheld(n)
    const width = kept ? (n.type === 'text' ? size : n.type === 'hardBreak' ? 1 : 0) : 0
    if (start < 0 && sel.from < pos + size)
      start = offset + (kept ? Math.max(sel.from - pos, 0) : 0)
    if (end < 0 && sel.to <= pos + size) end = offset + (kept ? Math.max(sel.to - pos, 0) : 0)
    pos += size
    offset += width
  }
  if (start < 0) start = plain.length
  if (end < 0) end = plain.length
  return `${escapeHtml(plain.slice(0, start))}<sel>${escapeHtml(plain.slice(start, end))}</sel>${escapeHtml(plain.slice(end))}`
}

/** paragraph carries the <pre> preset (see CODE_BLOCK_PRESET) */
function isCodeParagraph(node: PmNode): boolean {
  return (
    node.attrs?.shadingFill === CODE_BLOCK_PRESET.shadingFill &&
    node.attrs?.borders === CODE_BLOCK_PRESET.borders
  )
}

/** paragraph carries the <blockquote> preset (see QUOTE_BLOCK_PRESET) */
function isQuoteParagraph(node: PmNode): boolean {
  return node.attrs?.borders === QUOTE_BLOCK_PRESET.borders && Number(node.attrs?.indentLeft) > 0
}

/** table block -> restricted <table> HTML so the model can read and rewrite it */
// Keep the physical grid (including merged continuations) but read each
// cell's live runs. TableModel.paras alone has no pictures or visibility info.
function tableToHtml(node: PmNode, refs: ImageRefs): string {
  const table = pmTableToModel(node)
  const headerRow =
    table.rows.length > 1 && table.rows[0].every((c) => c.bold || c.fill !== undefined)
  const rows = table.rows.map((row, r) => {
    const tag = headerRow && r === 0 ? 'th' : 'td'
    const tr = node.content![r]
    let index = 0
    const cells = row.map(entry => {
      if (entry.vMerge === 'continue') return `<${tag}></${tag}>`
      const cell = tr.content?.[index++]
      const paras = !cell || withheld(tr) || withheld(cell) ? [] : (cell.content ?? [])
        .filter(p => p.type === 'docParagraph' || p.type === 'docListItem')
        .map(p => {
          if (withheld(p)) return ''
          if (refs.image) return inlineToHtml(p.content, undefined, refs)
          return (p.content ?? []).map(n => {
            if (withheld(n)) return ''
            if (n.type === 'docInlineImage') return inlineAtomToHtml(n, refs)
            return escapeHtml(n.text ?? '')
          }).join('')
        })
      return `<${tag}>${paras.join('<br>')}</${tag}>`
    })
    return `<tr>${cells.join('')}</tr>`
  })
  return `<table>${rows.join('')}</table>`
}

/**
 * Serialize top-level nodes [startIndex, endIndex] into restricted HTML.
 * Consecutive list items of the same kind are grouped into ul/ol. With `sel`
 * (absolute positions), the selected characters are delimited by <sel>…</sel>.
 */
export function serializeRangeToHtml(
  editor: Editor,
  startIndex: number,
  endIndex: number,
  sel?: { from: number; to: number } | null,
  image?: ImageSrcMapper,
): string {
  const json = editor.getJSON() as PmNode
  const children = (json.content ?? []).slice(startIndex, endIndex + 1)
  const parts: string[] = []
  // Open lists, outermost first; a deeper Word level (ilvl) nests a list inside the open item,
  // which is how parseList reads it back.
  let listHtml = ''
  let listBase = 0
  const openLists: string[] = []
  const listTag = (kind: string) => (kind === 'ordered' ? 'ol' : 'ul')
  const closeList = () => {
    listHtml += `</li></${listTag(openLists.pop()!)}>`
  }
  const flushList = () => {
    if (!openLists.length) return
    while (openLists.length) closeList()
    parts.push(listHtml)
    listHtml = ''
  }
  const addListItem = (kind: string, ilvl: number, html: string) => {
    // a range that starts mid-list: the shallowest level seen so far is the top
    if (!openLists.length || ilvl < listBase) listBase = ilvl
    const depth = Math.min(Math.max(ilvl - listBase, 0) + 1, openLists.length + 1)
    while (openLists.length > depth) closeList()
    if (openLists.length === depth && openLists[depth - 1] !== kind) {
      if (depth === 1) {
        flushList()
        listBase = ilvl
      } else closeList()
    }
    if (openLists.length < depth) {
      listHtml += `<${listTag(kind)}><li>${html}`
      openLists.push(kind)
    } else {
      listHtml += `</li><li>${html}`
    }
  }
  const inlineSel = (i: number): InlineSelection | undefined => {
    if (!sel) return undefined
    const pmNode = editor.state.doc.child(startIndex + i)
    const start = blockRangePositions(editor, startIndex + i, startIndex + i).from + 1
    const from = Math.max(sel.from, start) - start
    const to = Math.min(sel.to, start + pmNode.content.size) - start
    return from < to ? { from, to } : undefined
  }

  for (let i = 0; i < children.length; i++) {
    const node = children[i]
    if (withheld(node) || isTrackedDeleted(editor.state.doc.child(startIndex + i))) {
      // the deleted block still separates the surrounding lists in the document
      flushList()
      continue
    }
    const refs: ImageRefs = { block: startIndex + i, next: 0, image }
    if (node.type === 'docHeading') {
      flushList()
      const level = Math.min(Math.max(Number(node.attrs?.level) || 1, 1), 6)
      parts.push(`<h${level}>${inlineToHtml(node.content, inlineSel(i), refs)}</h${level}>`)
    } else if (node.type === 'docListItem') {
      const kind = (node.attrs?.kind as string) ?? 'bullet'
      addListItem(
        kind,
        Number(node.attrs?.ilvl) || 0,
        inlineToHtml(node.content, inlineSel(i), refs),
      )
    } else if (node.type === 'docParagraph') {
      flushList()
      const equation = !inlineSel(i) && numberedEquationHtml(node)
      if (equation) {
        parts.push(equation)
      } else if (isCodeParagraph(node)) {
        parts.push(`<pre>${codeToHtml(node.content, inlineSel(i))}</pre>`)
      } else if (isQuoteParagraph(node)) {
        parts.push(
          `<blockquote>${inlineToHtml(node.content, inlineSel(i), refs)}</blockquote>`,
        )
      } else {
        parts.push(`<p>${inlineToHtml(node.content, inlineSel(i), refs)}</p>`)
      }
    } else if (node.type === 'docTable') {
      flushList()
      parts.push(tableToHtml(node, refs))
    } else {
      flushList()
      const formula = node.attrs?.formulaDisplay as { tokens?: string[]; latex?: string } | null
      if (formula?.latex) {
        // full LaTeX recovered: the model can rewrite the formula losslessly
        parts.push(`<formula>${escapeHtml(formula.latex)}</formula>`)
      } else if (formula?.tokens?.length) {
        parts.push(
          `<p>[Protected formula: ${escapeHtml(formula.tokens.join(' '))}, structure is read-only, kept as is]</p>`,
        )
      } else {
        const label = String(node.attrs?.label ?? node.attrs?.blockType ?? 'content')
        // fields (TOC lines, page numbers, dates…) expose their visible result text
        const preview = String(node.attrs?.previewText ?? '')
          .replace(/\s+/g, ' ')
          .trim()
        parts.push(
          `<p>[Protected content: ${escapeHtml(label)}${preview ? ` — visible text: "${escapeHtml(clip(preview, 300))}"` : ''}, kept as is]</p>`,
        )
      }
    }
  }
  flushList()
  return parts.join('\n')
}

// ---- document context + layered request builders ----

/** Header/footer snapshot for the AI context; texts use {PAGE}/{NUMPAGES} tokens, null = variant off */
export interface AiHfState {
  header: string
  footer: string
  headerFirst: string | null
  footerFirst: string | null
  headerEven: string | null
  footerEven: string | null
  titlePg: boolean
  evenOddHf: boolean
  multiSection: boolean
}

function hfContextLines(hf: AiHfState): string[] {
  const fmt = (v: string) => (v ? `"${clip(v.replace(/\n/g, '\\n'), 160)}"` : '(empty)')
  const lines = [
    'Headers & footers ({PAGE}/{NUMPAGES} are live page-number fields; change with set_header_footer):',
    `- header: ${fmt(hf.header)} | footer: ${fmt(hf.footer)}`,
  ]
  if (hf.titlePg) {
    lines.push(
      `- first-page variant: header ${fmt(hf.headerFirst ?? '')} | footer ${fmt(hf.footerFirst ?? '')}`,
    )
  }
  if (hf.evenOddHf) {
    lines.push(
      `- even-page variant: header ${fmt(hf.headerEven ?? '')} | footer ${fmt(hf.footerEven ?? '')}`,
    )
  }
  if (hf.multiSection) {
    lines.push(
      '- the document has multiple sections; header/footer edits apply to the first section (later sections inherit unless they define their own)',
    )
  }
  return lines
}

interface ContextEntry {
  index: number
  type: string
  preview: string
  isHeading: boolean
  deleted: boolean
  pictures: number
}

// GenOffice Docs 0688a850 (Apache-2.0). This hint carries only block and picture ordinals.
function pictureHint(count: number, index: number, also?: string): string {
  const which =
    count === 1 ? `blockIndex ${index}` : `blockIndex ${index} and pictureIndex 0-${count - 1}`
  const what = `${count} picture${count === 1 ? '' : 's'}${also ? `, ${also}` : ''}`
  return `(${what} — use analyze_media with ${which} to see ${count === 1 ? 'it' : 'them'})`
}

/**
 * Numbered structure snapshot for command-mode addressing: one line per
 * top-level block. Block numbers MUST equal the live PM doc order at execution
 * time, so this is rebuilt per request and never cached.
 */
export function buildDocumentContext(
  editor: Editor,
  scope?: SelectionScope,
  hf?: AiHfState,
): string {
  const entries: ContextEntry[] = []
  let index = 0
  let fullText = ''
  let hasPendingDeletions = false
  // textBetween's blockSeparator: between block units, never leading or trailing
  let fullTextFirst = true
  const appendFullText = (text: string) => {
    fullText += fullTextFirst ? text : ` ${text}`
    fullTextFirst = false
  }
  editor.state.doc.forEach((node) => {
    let type: string
    let preview: string
    let isHeading = false
    let deleted: boolean
    let pictures = 0
    if (node.type.name === 'docProtected') {
      // protected blocks can only be block-level deletions (blockRevision)
      deleted = isTrackedDeleted(node)
      type = String(node.attrs.label || node.attrs.blockType || 'protected')
      preview = hiddenNode(node) ? '' : String(node.attrs.previewText ?? '')
      if (!deleted && !preview && node.attrs.blockType === 'image' && !isWithheldPicture(node)) {
        preview = `(picture, no text — use analyze_media with blockIndex ${index} to see it)`
      }
      if (deleted) hasPendingDeletions = true
      else if (node.textContent !== '') appendFullText(node.textContent)
    } else {
      deleted = isTrackedDeleted(node)
      const live = visibleText(node)
      preview = deleted ? '' : live
      if (!deleted) {
        const plain = node.isTextblock && node.childCount === 1 && node.firstChild?.isText
        if (!plain && !isWithheldPicture(node)) {
          pictures = shownPictures(node).length
        }
        // A plain text run already has its final counting text, including revision filtering.
        appendFullText(
          plain ? live : liveText(node, { blockSeparator: ' ', leafText: leafTextForWordCount }),
        )
      }
      if (deleted || live !== node.textContent) hasPendingDeletions = true
      if (node.type.name === 'docHeading') {
        type = `h${Math.min(Math.max(Number(node.attrs.level) || 1, 1), 6)}`
        isHeading = true
      } else if (node.type.name === 'docListItem') {
        type = 'li'
      } else if (node.type.name === 'docTable') {
        type = 'table'
      } else {
        type = 'p'
      }
    }
    entries.push({
      index,
      type,
      preview: preview.replace(/\s+/g, ' ').trim(),
      isHeading,
      deleted,
      pictures,
    })
    index++
  })

  const render = (bodyMax: number) =>
    entries.map((e) => {
      const body = clip(e.preview, e.isHeading ? PREVIEW_MAX_CHARS : bodyMax)
      // after the clip, so a long paragraph still says it holds a picture
      const held = e.pictures ? pictureHint(e.pictures, e.index, body ? undefined : 'no text') : ''
      const shown = body && held ? `${body} ${held}` : body || held
      return `${e.index}|${e.type}|${e.deleted ? '[tracked deletion] ' : ''}${shown}`
    })
  let lines = render(PREVIEW_MAX_CHARS)
  if (lines.join('\n').length > DOC_CONTEXT_MAX_CHARS) lines = render(PREVIEW_TIGHT_CHARS)
  if (lines.join('\n').length > DOC_CONTEXT_MAX_CHARS) {
    // keep both ends (numbering must stay verifiable), elide the middle
    let dropStart = Math.floor(lines.length / 3)
    let dropEnd = lines.length - Math.floor(lines.length / 3)
    // Keep the exact upstream ten-block steps without repeatedly joining the retained lines.
    let kept = -1 // one newline between retained lines
    for (let i = 0; i < dropStart; i++) kept += lines[i].length + 1
    for (let i = dropEnd; i < lines.length; i++) kept += lines[i].length + 1
    while (dropStart > 1 && dropEnd < lines.length - 1 && kept > DOC_CONTEXT_MAX_CHARS) {
      const nextStart = Math.max(1, dropStart - 10)
      const nextEnd = Math.min(lines.length - 1, dropEnd + 10)
      while (dropStart > nextStart) kept -= lines[--dropStart].length + 1
      while (dropEnd < nextEnd) kept -= lines[dropEnd++].length + 1
    }
    lines = [
      ...lines.slice(0, dropStart),
      `…(${dropEnd - dropStart} blocks elided here; numbering is continuous, extrapolate indexes if needed)…`,
      ...lines.slice(dropEnd),
    ]
  }

  scope ??= getSelectionScope(editor)
  const partialNote = partialSelection(editor, scope)
    ? ' (part of the text only — see the <sel> markers in the selected content)'
    : ''
  const selLine = scope.isRange
    ? scope.startIndex === scope.endIndex
      ? `Current selection: block ${scope.startIndex}${partialNote}`
      : `Current selection: blocks ${scope.startIndex}-${scope.endIndex}${partialNote}`
    : `No selection; cursor is in block ${scope.startIndex}`

  // authoritative stats for answer mode (previews above may be clipped)
  // Numbering labels add words but are not document characters.
  const labelWords = countWords(listLabelText(editor.state.doc, editor.storage.listNumbering?.defs))
  const statsLine = `Full-text stats: words ${countWords(fullText) + labelWords}, characters (no spaces) ${
    fullText.replace(/\s/g, '').length
  }, characters (with spaces) ${fullText.length}`

  return [
    `The document has ${entries.length} blocks, listed below (index|type|content preview):`,
    ...lines,
    statsLine,
    ...(hasPendingDeletions
      ? [
          'Tracked changes: blocks tagged [tracked deletion] and struck-through text inside other blocks are pending deletion revisions — that text is already deleted, is excluded from stats/read_blocks, and must never be deleted or rewritten again; the user accepts/rejects revisions in the Review tab.',
        ]
      : []),
    ...(hf ? hfContextLines(hf) : []),
    selLine,
  ].join('\n')
}

function clip(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) + '…' : text
}

// ---- tracked revisions context ----

const REVISIONS_CONTEXT_MAX = 200

const REVISION_KIND_LABEL: Record<RevisionRange['kind'], string> = {
  ins: 'inserted',
  del: 'deleted',
  // ins+del marks on the same text: added while tracking, then deleted —
  // never part of the base document; both accept and reject remove it
  both: 'inserted then deleted (not in the base document)',
  pPrChange: 'paragraph formatting changed',
  rPrChange: 'text formatting changed',
  moveFrom: 'moved away',
  moveTo: 'moved here',
  rowIns: 'table row inserted',
  rowDel: 'table row deleted',
  cellIns: 'table cell inserted',
  cellDel: 'table cell deleted',
  blockIns: 'block inserted',
  blockDel: 'block deleted',
}

/** flat listing of every pending tracked change; backs the read_revisions tool */
export function buildRevisionsContext(
  editor: Editor,
  stories?: readonly import('../editor/revisions').StoryRevision[],
): string {
  const revisions = listRevisionEntries(editor.state.doc, stories)
  if (revisions.length === 0) return '(the document has no tracked revisions)'
  const shown = revisions.slice(0, REVISIONS_CONTEXT_MAX)
  const lines = shown.map((rev) => {
    const date = rev.date ? ` on ${rev.date.slice(0, 10)}` : ''
    const excerpt = rev.text ? `: "${clip(rev.text, 200)}"` : ''
    const change = rev.change ? ` (${rev.change})` : ''
    const where = rev.story ? `in ${rev.story.story.kind}` : `block ${rev.blockIndex}`
    return `- ${rev.id} | ${where} | ${REVISION_KIND_LABEL[rev.kind]} by ${rev.author || 'unknown'}${date}${change}${excerpt}`
  })
  const header = `Tracked revisions (${revisions.length} pending; deleted text shows what will disappear on accept; ids are positional and renumber after every edit):`
  const overflow =
    revisions.length > shown.length
      ? [`…and ${revisions.length - shown.length} more revision(s) not listed.`]
      : []
  return [header, ...lines, ...overflow].join('\n')
}

// ---- comments context ----

export interface CommentAnchor {
  blockIndex: number
  excerpt: string
}

/** anchored block + anchor text per comment id (text marks first, block-attr ranges as fallback) */
export function commentAnchors(editor: Editor): Map<string, CommentAnchor> {
  const found = new Map<string, { blockIndex: number; text: string }>()
  let index = 0
  editor.state.doc.forEach((block) => {
    if (hiddenNode(block)) {
      index++
      return
    }
    block.descendants((node) => {
      if (hiddenNode(node)) return false
      if (!node.isText) return
      const mark = node.marks.find((m) => m.type.name === 'comment')
      if (!mark) return
      for (const id of String(mark.attrs.ids ?? '')
        .split(' ')
        .filter(Boolean)) {
        const entry = found.get(id) ?? { blockIndex: index, text: '' }
        entry.text += node.text ?? ''
        found.set(id, entry)
      }
    })
    const starts = Array.isArray(block.attrs?.commentStarts)
      ? (block.attrs.commentStarts as string[])
      : []
    for (const id of starts) {
      if (!found.has(id)) found.set(id, { blockIndex: index, text: visibleText(block) })
    }
    index++
  })
  const anchors = new Map<string, CommentAnchor>()
  for (const [id, entry] of found) {
    anchors.set(id, {
      blockIndex: entry.blockIndex,
      excerpt: clip(entry.text.replace(/\s+/g, ' ').trim(), 80),
    })
  }
  return anchors
}

const COMMENTS_CONTEXT_MAX = 20

/**
 * Unresolved comment threads for the per-turn context (roots with their
 * replies, anchored block indexes included). `all` additionally lists
 * resolved threads — that variant backs the read_comments tool.
 */
export function buildCommentsContext(editor: Editor, comments: CommentInfo[], all = false): string {
  const anchors = commentAnchors(editor)
  const roots = comments.filter((c) => !c.parentId && (all || c.done !== true))
  if (roots.length === 0) return all ? '(the document has no comments)' : ''
  const shown = all ? roots : roots.slice(0, COMMENTS_CONTEXT_MAX)
  const lines: string[] = [
    all
      ? 'All comment threads (including resolved):'
      : 'Unresolved comments (address with reply_comment / resolve_comment by id):',
  ]
  for (const root of shown) {
    const anchor = anchors.get(root.id)
    const where = anchor
      ? `block ${anchor.blockIndex}, anchored text "${anchor.excerpt}"`
      : 'anchor missing'
    const state = all && root.done === true ? ' [resolved]' : ''
    lines.push(`- id ${root.id} by ${root.author} (${where})${state}: ${clip(root.text, 300)}`)
    for (const reply of comments.filter((c) => c.parentId === root.id)) {
      lines.push(`  - reply id ${reply.id} by ${reply.author}: ${clip(reply.text, 300)}`)
    }
  }
  if (!all && roots.length > shown.length) {
    lines.push(
      `…and ${roots.length - shown.length} more unresolved thread(s); use read_comments for the full list.`,
    )
  }
  return lines.join('\n')
}

/** Blank = exactly one empty paragraph; a textContent check would misread image/chart-only documents as blank. */
export function isBlankDocument(editor: Editor): boolean {
  const doc = editor.state.doc
  if (doc.childCount !== 1) return false
  const first = doc.child(0)
  return first.type.name === 'docParagraph' && first.content.size === 0
}

function hiddenNode(node: ProseMirrorNode): boolean {
  return !!(
    isWithheldPicture(node) || node.attrs.redacted ||
    node.attrs.rowRevision?.kind === 'del' || node.attrs.cellRevision?.kind === 'del' ||
    node.attrs.blockRevision?.kind === 'del'
  )
}

/** Exclude pending deletions and withheld runs even inside a selected cell. */
function visibleText(
  node: ProseMirrorNode,
  from = 0,
  to = node.content.size,
  separators = false,
): string {
  if (hiddenNode(node)) return ''
  let out = ''
  node.nodesBetween(from, to, (child, pos) => {
    if (hiddenNode(child)) return false
    if (child.isText) out += child.text!.slice(Math.max(0, from - pos), to - pos)
    else if (separators && child.isTextblock && out) out += '\n'
    else if (separators && child.isLeaf) out += ' '
  })
  return out
}

function selectionContextLines(editor: Editor, scope: SelectionScope): string[] {
  const partial = partialSelection(editor, scope)
  const selectionHtml = scope.isRange
    ? clip(
        serializeRangeToHtml(editor, scope.startIndex, scope.endIndex, partial),
        SELECTION_MAX_CHARS,
      )
    : ''
  const selectedText = partial
    ? visibleText(editor.state.doc, partial.from, partial.to, true)
    : ''
  if (!selectionHtml) return []
  return partial
    ? [
        `Content selected by the user (blocks ${scope.startIndex}-${scope.endIndex}; ONLY the span inside <sel>…</sel> is selected, the rest of these blocks is shown for context):`,
        selectionHtml,
        `Selected text (${selectedText.length} characters): "${clip(selectedText, 1000)}"`,
      ]
    : [
        `Content selected by the user (blocks ${scope.startIndex}-${scope.endIndex}):`,
        selectionHtml,
      ]
}

/** The pinned selection-only projection omits all other blocks and metadata.
 * It does not grant any read or edit rights. The existing grant remains authoritative. */
export function buildSelectionOnlyContext(editor: Editor, scope: SelectionScope): string {
  const total = editor.state.doc.childCount
  if (!scope.isRange || !Number.isInteger(scope.startIndex) || !Number.isInteger(scope.endIndex) ||
      scope.startIndex < 0 || scope.startIndex > scope.endIndex || scope.endIndex >= total)
    return 'No valid selection.'
  return [
    `Selection-only request: the user limited this request to their selection. The rest of the document (${total} top-level blocks, indexes 0-${total - 1}) is not shown. Only blocks ${scope.startIndex}-${scope.endIndex} may be changed; edits anywhere else are refused.`,
    selectionContextLines(editor, scope).join('\n'),
  ].filter(Boolean).join('\n\n')
}

/**
 * Per-turn context: fresh document skeleton + selection fragment injected
 * as a selection chip. Passing `scope` freezes the selection the prompt
 * describes, so tools can later act on the same range the model saw.
 */
export function buildDocContext(
  editor: Editor,
  scope?: SelectionScope,
  comments?: CommentInfo[],
  hf?: AiHfState,
  sections?: AiSectionState[],
): string {
  const isEmptyDoc = isBlankDocument(editor)
  scope ??= getSelectionScope(editor)
  const selectionLines = selectionContextLines(editor, scope)
  return [
    isEmptyDoc
      ? 'The document is currently blank.'
      : `Document block list:\n${buildDocumentContext(editor, scope, hf)}`,
    // a blank body can still carry headers/footers (template setup): keep them visible
    isEmptyDoc && hf ? hfContextLines(hf).join('\n') : '',
    sections ? pageSetupContextLines(sections).join('\n') : '',
    selectionLines.join('\n'),
    comments && comments.length > 0 ? buildCommentsContext(editor, comments) : '',
  ]
    .filter(Boolean)
    .join('\n\n')
}

// ---- restricted HTML fragment -> PmNode[] ----

export interface NumIds {
  bullet: string | null
  ordered: string | null
}

/**
 * Preset paragraph formats for <pre> / <blockquote>: combinations of existing
 * Block-model properties, so these blocks stay fully editable and round-trip
 * byte-stable through parse -> generate -> parse (no schema/signature change).
 */
export const CODE_BLOCK_PRESET = {
  font: 'Consolas',
  shadingFill: 'F2F2F2',
  borders: 'tblr',
} as const
export const QUOTE_BLOCK_PRESET = {
  color: '666666',
  indentLeft: 720,
  borders: 'l',
} as const

/** pick an existing numbering id of the right kind so new list items join real docx numbering */
export function findNumId(blocks: Block[], kind: 'bullet' | 'ordered'): string | null {
  for (const block of blocks) {
    if (block.type === 'listItem' && block.list?.kind === kind) return block.list.numId
  }
  return null
}

const INLINE_MARK_TAGS: Record<string, string> = {
  strong: 'bold',
  b: 'bold',
  em: 'italic',
  i: 'italic',
  u: 'underline',
  s: 'strike',
  del: 'strike',
  strike: 'strike',
}

// Resolve only existing pictures, never a URL supplied by the model. Other
// consumers of the HTML parser (including new drafts) have no such capability.
type PictureResolver = (block: number, index: number) => PmNode | undefined

/** Match read_blocks' doc:B.I numbering, but keep the frozen source bounds. */
export function pictureRefs(
  editor: Editor,
  start: number,
  end: number,
  scope?: SelectionScope | null,
) {
  const doc = editor.state.doc
  const seen = new Map<number, Array<{ node: ProseMirrorNode; offset: number }>>()
  const kept = new Set<string>()
  const starts = new Map<number, number>()
  function pictures(block: number) {
    const cached = seen.get(block)
    if (cached) return cached
    const list = shownPictures(doc.child(block))
    seen.set(block, list)
    return list
  }
  const resolve: PictureResolver = (block, index) => {
    if (
      !Number.isInteger(start) || !Number.isInteger(end) ||
      block < start || block > end || block < 0 || block >= doc.childCount ||
      (scope?.isRange && (block < scope.startIndex || block > scope.endIndex))
    ) {
      throw new Error('picture reference is outside the approved range')
    }
    const picture = pictures(block)[index]
    if (!picture) return undefined
    if (scope?.isRange && scope.from !== undefined && scope.to !== undefined) {
      if (!starts.has(block)) starts.set(block, blockRangePositions(editor, block, block).from + 1)
      const pos = starts.get(block)! + picture.offset
      if (pos < scope.from || pos + picture.node.nodeSize > scope.to)
        throw new Error('picture reference is outside the approved range')
    }
    kept.add(block + '.' + index)
    return picture.node.toJSON() as PmNode
  }
  return {
    resolve,
    lost() {
      let total = 0
      for (let i = start; i <= end; i++) total += pictures(i).length
      return total - kept.size
    },
  }
}

function parseInline(element: Node, marks: PmMark[], image?: PictureResolver): PmNode[] {
  const nodes: PmNode[] = []
  element.childNodes.forEach((child) => {
    if (child.nodeType === Node.TEXT_NODE) {
      const text = (child.textContent ?? '').replace(/\s+/g, ' ')
      if (text)
        nodes.push({ type: 'text', text, ...(marks.length > 0 ? { marks: [...marks] } : {}) })
      return
    }
    if (child.nodeType !== Node.ELEMENT_NODE) return
    const el = child as Element
    const tag = el.tagName.toLowerCase()
    if (tag === 'br') {
      nodes.push({ type: 'hardBreak' })
      return
    }
    // HTML whitespace collapsing eats literal tabs, so a tab character needs a marker;
    // a self-closing <span data-tab /> is an open tag in HTML, so its "children" are the
    // text that follows and still have to be read
    if (el.hasAttribute('data-tab')) {
      nodes.push({ type: 'text', text: '\t', ...(marks.length > 0 ? { marks: [...marks] } : {}) })
      nodes.push(...parseInline(el, marks, image))
      return
    }
    if (tag === 'a') {
      const href = el.getAttribute('href') ?? ''
      nodes.push(...parseInline(el, [...marks, { type: 'link', attrs: { href, rId: null } }], image))
      return
    }
    if (tag === 'img') {
      // Never request or embed external resources from a returned fragment.
      const ref = /^doc:(\d+)\.(\d+)$/.exec(el.getAttribute('src') ?? '')
      const picture = ref && image?.(Number(ref[1]), Number(ref[2]))
      if (picture) nodes.push(picture)
      return
    }
    if (tag === 'formula') {
      if (isNumberedEquation(el)) throw new Error('A numbered <formula> must be a top-level block')
      const latex = (el.textContent ?? '').trim()
      if (!latex) return
      try {
        nodes.push(inlineEquationNodeJson(latex))
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e)
        throw new Error(`Cannot parse the LaTeX in <formula> (${reason}): ${latex}`, { cause: e })
      }
      return
    }
    const markType = INLINE_MARK_TAGS[tag]
    if (markType) {
      const next = marks.some((m) => m.type === markType) ? marks : [...marks, { type: markType }]
      nodes.push(...parseInline(el, next, image))
      return
    }
    // unknown inline tag (span etc.): keep its text content
    nodes.push(...parseInline(el, marks, image))
  })
  return nodes
}

function blockNode(type: string, attrs: Record<string, unknown>, content: PmNode[]): PmNode {
  const node: PmNode = {
    type,
    attrs: { docxIndex: null, styleId: null, aiChanged: true, ...attrs },
  }
  if (content.length > 0) node.content = content
  return node
}

function isNumberedEquation(el: Element): boolean {
  return ['data-chapter', 'data-bookmark', 'data-restart', 'data-width-cm'].some((attr) =>
    el.hasAttribute(attr),
  )
}

const EQUATION_SEQUENCE = /^SEQ NSeqEq(\d+)(?: \\r (\d+))?$/

// Preserve the field and bookmark when the model reads and rewrites this block.
function numberedEquationHtml(node: PmNode): string | undefined {
  const runs = node.content
  const names = node.attrs?.bookmarks
  if (!Array.isArray(names) || names.length !== 1 || !/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(names[0]))
    return
  if (
    runs?.length !== 5 ||
    runs[0].text !== '\t' ||
    runs[1].type !== 'docInlineMath' ||
    runs[4].text !== ')'
  )
    return
  const latex = String(runs[1].attrs?.latex ?? '')
  const mark = runs[3].marks?.find((m) => m.type === 'instrField')
  const match = EQUATION_SEQUENCE.exec(String(mark?.attrs?.instr))
  if (!latex || !match || runs[2].text !== '\t(' + match[1] + '-') return
  let stops
  try {
    stops = JSON.parse(String(node.attrs?.tabStops))
  } catch {
    return
  }
  if (stops?.[0]?.val !== 'center' || stops?.[1]?.val !== 'right') return
  const width = Math.max(1, Math.min(55, Number(((stops[1].pos * 2.54) / 1440).toFixed(4))))
  if (!Number.isFinite(width)) return
  const restart = match[2] ? ' data-restart="' + match[2] + '"' : ''
  return `<formula data-chapter="${match[1]}" data-bookmark="${names[0]}"${restart} data-width-cm="${width}">${escapeHtml(latex)}</formula>`
}

// Inline OMML shares one native paragraph with a centered tab and a right tab.
// Each chapter owns a distinct Word SEQ counter. Only an explicit restart resets it.
function numberedEquation(el: Element, latex: string): PmNode {
  const chapter = el.getAttribute('data-chapter') ?? ''
  const name = el.getAttribute('data-bookmark') ?? ''
  const restart = el.getAttribute('data-restart')
  const width = el.getAttribute('data-width-cm') ?? '15'
  if (!latex) throw new Error('A numbered <formula> cannot be empty')
  if (!/^[1-9]\d{0,5}$/.test(chapter)) throw new Error('Invalid <formula> data-chapter')
  if (!/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(name)) throw new Error('Invalid <formula> data-bookmark')
  if (restart !== null && !/^[1-9]\d{0,5}$/.test(restart))
    throw new Error('Invalid <formula> data-restart')
  if (!/^\d+(?:\.\d+)?$/.test(width) || Number(width) < 1 || Number(width) > 55)
    throw new Error('Invalid <formula> data-width-cm')
  const twips = (Number(width) * 1440) / 2.54
  const instr = 'SEQ NSeqEq' + chapter + (restart ? ' \\r ' + restart : '')
  return blockNode(
    'docParagraph',
    {
      align: 'left',
      indentLeft: 0,
      indentRight: 0,
      indentFirstLine: 0,
      bookmarks: [name],
      tabStops: JSON.stringify([
        { val: 'center', pos: Math.round(twips / 2) },
        { val: 'right', pos: Math.round(twips) },
      ]),
    },
    [
      { type: 'text', text: '\t' },
      inlineEquationNodeJson(latex),
      { type: 'text', text: '\t(' + chapter + '-' },
      {
        type: 'text',
        text: restart ?? '1',
        marks: [{ type: 'instrField', attrs: { instr, dirty: false } }],
      },
      { type: 'text', text: ')' },
    ],
  )
}

// Resolve the initial field cache against the actual insertion point. updateFields
// refreshes existing later equations and references after an insertion in the middle.
function prepareEquations(
  doc: ProseMirrorNode,
  nodes: PmNode[],
  start: number,
  end: number,
  track?: AiTrack,
): PmNode[] {
  if (!nodes.some((n) => n.attrs?.bookmarks && n.content?.[1]?.type === 'docInlineMath'))
    return nodes
  // Revision-wrapped SEQ fields reopen as protected captions without the math.
  if (track) throw new Error('Numbered equations cannot be inserted as tracked revisions')
  const names = new Set<string>()
  const counters = new Map<string, number>()
  doc.forEach((block, _pos, i) => {
    if (i >= start && i <= end) return
    for (const name of block.attrs.bookmarks ?? []) names.add(name.toLowerCase())
    if (i >= start || isTrackedDeleted(block)) return
    block.forEach((run) => {
      for (const mark of run.marks) {
        if (mark.type.name !== 'instrField' || run.marks.some((m) => m.type.name === 'del'))
          continue
        const match = EQUATION_SEQUENCE.exec(mark.attrs.instr)
        if (match)
          counters.set(match[1], match[2] ? Number(match[2]) : (counters.get(match[1]) ?? 0) + 1)
      }
    })
  })
  return nodes.map((node) => {
    if (!node.attrs?.bookmarks || node.content?.[1]?.type !== 'docInlineMath') return node
    const field = node.content[3]
    const match = EQUATION_SEQUENCE.exec(String(field?.marks?.[0]?.attrs?.instr))
    if (!match) return node
    const name = (node.attrs.bookmarks as string[])[0].toLowerCase()
    if (names.has(name)) throw new Error('Duplicate equation bookmark: ' + name)
    names.add(name)
    const number = match[2] ? Number(match[2]) : (counters.get(match[1]) ?? 0) + 1
    counters.set(match[1], number)
    const content = node.content.slice()
    content[3] = { ...field, text: String(number) }
    return { ...node, content }
  })
}

function parseList(
  el: Element,
  kind: 'bullet' | 'ordered',
  ilvl: number,
  numIds: NumIds,
  out: PmNode[],
  image?: PictureResolver,
): void {
  el.childNodes.forEach((child) => {
    if (child.nodeType !== Node.ELEMENT_NODE) return
    const item = child as Element
    const tag = item.tagName.toLowerCase()
    if (tag === 'ul' || tag === 'ol') {
      parseList(item, tag === 'ol' ? 'ordered' : 'bullet', ilvl + 1, numIds, out, image)
      return
    }
    if (tag !== 'li') return
    // extract nested lists first so their items follow this one
    const nested: Element[] = []
    item.querySelectorAll(':scope > ul, :scope > ol').forEach((n) => {
      nested.push(n)
      n.remove()
    })
    out.push(
      blockNode(
        'docListItem',
        { kind, numId: numIds[kind], ilvl: Math.min(ilvl, 4) },
        parseInline(item, [], image),
      ),
    )
    for (const n of nested) {
      parseList(n, n.tagName.toLowerCase() === 'ol' ? 'ordered' : 'bullet', ilvl + 1, numIds, out, image)
    }
  })
}

/** paragraph texts of one table cell: <br> and nested <p>/<div> split paragraphs */
function cellParas(cell: Element, image?: PictureResolver): PmNode[][] {
  const paras: PmNode[][] = []
  let current: PmNode[] = []
  let text = ''
  const flush = (end: boolean) => {
    let normalized = text.replace(/\s+/g, ' ')
    if (!current.length) normalized = normalized.trimStart()
    if (end) normalized = normalized.trimEnd()
    if (normalized) current.push({ type: 'text', text: normalized })
    text = ''
  }
  const push = () => {
    flush(true)
    paras.push(current)
    current = []
  }
  const walk = (node: Node) => {
    node.childNodes.forEach((child) => {
      if (child.nodeType === Node.TEXT_NODE) {
        text += child.textContent ?? ''
        return
      }
      if (child.nodeType !== Node.ELEMENT_NODE) return
      const el = child as Element
      const tag = el.tagName.toLowerCase()
      if (tag === 'br') push()
      else if (tag === 'img') {
        const ref = /^doc:(\d+)\.(\d+)$/.exec(el.getAttribute('src') ?? '')
        if (!ref) throw new Error('invalid table picture reference')
        const picture = image?.(Number(ref[1]), Number(ref[2]))
        if (!picture) throw new Error('unknown table picture reference')
        flush(false)
        current.push(picture)
      } else if (tag === 'p' || tag === 'div') {
        if (current.length || text.trim()) push()
        walk(el)
        push()
      } else walk(el)
    })
  }
  walk(cell)
  if (current.length || text.trim()) push()
  const out = paras.filter((p, i) => p.length || (i > 0 && i < paras.length - 1))
  return out.length > 0 ? out : [[]]
}

/** Keep the Word table defaults, interleaving resolved pictures only after
 * constructing the grid. An image never passes through an HTML URL loader. */
function parseTable(el: Element, image?: PictureResolver): PmNode | null {
  const trs = Array.from(el.querySelectorAll('tr'))
  if (trs.length === 0) return null
  if (el.querySelector('table')) throw new Error('nested table replacements are unsupported')
  const rawRows = trs.map((tr) => Array.from(tr.children).filter((c) => /^t[hd]$/i.test(c.tagName)))
  const cols = Math.max(...rawRows.map((r) => r.length))
  if (cols === 0) return null
  const headerRow = rawRows[0].some((c) => c.tagName.toLowerCase() === 'th')
  const parts = rawRows.map(row => row.map(cell => cellParas(cell, image)))
  const rows: TableCell[][] = parts.map((cells, r) => {
    const style = headerRow && r === 0 ? { bold: true, fill: TABLE_HEADER_FILL } : undefined
    const row = cells.map(paras =>
      wordTableCell(paras.map(runs => runs.map(n => n.text ?? '').join('')), style),
    )
    while (row.length < cols) row.push(wordTableCell([''], style))
    return row
  })
  const table = tableModelToPmNode(wordTableModel(rows, cols))
  parts.forEach((row, r) => row.forEach((paras, c) => paras.forEach((runs, i) => {
    if (!runs.some(n => n.type === 'docInlineImage')) return
    const para = table.content![r].content![c].content![i]
    const marks = para.content?.find(n => n.type === 'text')?.marks
    para.content = runs.map(n => n.type === 'text' && marks ? { ...n, marks } : n)
  })))
  return table
}

/** <pre> -> mono/shaded paragraph; newlines preserved as hard breaks */
function parseCodeBlock(el: Element): PmNode | null {
  const text = (el.textContent ?? '').replace(/^\n/, '').replace(/\s+$/, '')
  if (!text) return null
  // Latin slot only: monospace applies to code text, an inherited CJK font stays intact
  const mark: PmMark = { type: 'docTextStyle', attrs: { fontAscii: CODE_BLOCK_PRESET.font } }
  const content: PmNode[] = []
  text.split('\n').forEach((line, i) => {
    if (i > 0) content.push({ type: 'hardBreak' })
    if (line !== '') content.push({ type: 'text', text: line, marks: [mark] })
  })
  return blockNode(
    'docParagraph',
    { shadingFill: CODE_BLOCK_PRESET.shadingFill, borders: CODE_BLOCK_PRESET.borders },
    content,
  )
}

/** <blockquote> -> indented gray paragraph with a left border */
function parseBlockquote(el: Element, image?: PictureResolver): PmNode | null {
  const mark: PmMark = { type: 'docTextStyle', attrs: { color: QUOTE_BLOCK_PRESET.color } }
  const inline = parseInline(el, [mark], image)
  if (inline.length === 0) return null
  return blockNode(
    'docParagraph',
    { indentLeft: QUOTE_BLOCK_PRESET.indentLeft, borders: QUOTE_BLOCK_PRESET.borders },
    inline,
  )
}

const CONTAINER_TAGS = new Set(['div', 'section', 'article', 'main', 'header', 'footer', 'aside'])
const BLOCK_CHILD =
  ':is(div, section, article, main, header, footer, aside, p, h1, h2, h3, h4, h5, h6, ul, ol, table, pre, blockquote)'

/**
 * Parse a restricted HTML fragment returned by the model into top-level PmNodes.
 * Tolerates markdown code fences and plain-text responses.
 */
export function parseHtmlFragment(raw: string, numIds: NumIds, image?: PictureResolver): PmNode[] {
  let text = raw.trim()
  const fence = /```(?:html)?\s*([\s\S]*?)```/.exec(text)
  if (fence) text = fence[1].trim()
  if (!text) return []

  // plain text response (no tags): one paragraph per blank-line-separated chunk
  if (!/<[a-z][\s\S]*>/i.test(text)) {
    return text
      .split(/\n{2,}/)
      .map((para) =>
        blockNode('docParagraph', {}, [{ type: 'text', text: para.replace(/\s+/g, ' ').trim() }]),
      )
      .filter((n) => n.content?.[0]?.text)
  }

  const parsed = new DOMParser().parseFromString(text, 'text/html')
  const out: PmNode[] = []
  const pushFormula = (el: Element) => {
    const latex = (el.textContent ?? '').trim()
    if (isNumberedEquation(el)) {
      out.push(numberedEquation(el, latex))
      return
    }
    if (!latex) return
    try {
      out.push(equationBlockJson(latex))
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e)
      throw new Error(`Cannot parse the LaTeX in <formula> (${reason}): ${latex}`, { cause: e })
    }
  }
  const visit = (child: Node): void => {
    if (child.nodeType === Node.TEXT_NODE) {
      const t = (child.textContent ?? '').trim()
      if (t) out.push(blockNode('docParagraph', {}, [{ type: 'text', text: t }]))
      return
    }
    if (child.nodeType !== Node.ELEMENT_NODE) return
    const el = child as Element
    const tag = el.tagName.toLowerCase()
    const headingMatch = /^h([1-6])$/.exec(tag)
    if (headingMatch) {
      out.push(blockNode('docHeading', { level: Number(headingMatch[1]) }, parseInline(el, [], image)))
    } else if (tag === 'ul' || tag === 'ol') {
      parseList(el, tag === 'ol' ? 'ordered' : 'bullet', 0, numIds, out, image)
    } else if (tag === 'table') {
      const node = parseTable(el, image)
      if (node) out.push(node)
    } else if (tag === 'pre') {
      const node = parseCodeBlock(el)
      if (node) out.push(node)
    } else if (tag === 'blockquote') {
      const node = parseBlockquote(el, image)
      if (node) out.push(node)
    } else if (tag === 'formula') {
      pushFormula(el)
    } else if (CONTAINER_TAGS.has(tag) && el.querySelector(':scope > ' + BLOCK_CHILD)) {
      // a wrapper around blocks is layout markup: keep its blocks, not one merged paragraph
      let run: Node[] = []
      const flushRun = () => {
        const holder = parsed.createElement('p')
        holder.append(...run.map((n) => n.cloneNode(true)))
        run = []
        const inline = parseInline(holder, [], image)
        if (inline.some((n) => n.type !== 'text' || n.text?.trim()))
          out.push(blockNode('docParagraph', {}, inline))
      }
      el.childNodes.forEach((node) => {
        const block =
          node.nodeType === Node.ELEMENT_NODE &&
          ((node as Element).matches(BLOCK_CHILD) ||
            (node as Element).tagName.toLowerCase() === 'formula')
        if (!block) return void run.push(node)
        flushRun()
        visit(node)
      })
      flushRun()
    } else if (tag === 'p' || tag === 'div') {
      const inline = parseInline(el, [], image)
      if (inline.length > 0) out.push(blockNode('docParagraph', {}, inline))
    } else {
      // unknown block-ish tag: salvage the text
      const t = (el.textContent ?? '').trim()
      if (t) out.push(blockNode('docParagraph', {}, [{ type: 'text', text: t }]))
    }
  }
  parsed.body.childNodes.forEach(visit)
  return out
}

const BLOCK_TAG = /<\/?(h[1-6]|p|div|ul|ol|li|table|thead|tbody|tr|th|td|pre|blockquote)\b/gi

/**
 * Parse the replacement for a selected span: plain text or inline HTML, or a
 * single <p>…</p>. Any other block structure is refused — the selection lives
 * inside one text block, so a multi-block answer belongs to replace_blocks.
 */
export function parseInlineFragment(raw: string, image?: PictureResolver): PmNode[] {
  let text = raw.trim()
  const fence = /```(?:html)?\s*([\s\S]*?)```/.exec(text)
  if (fence) text = fence[1].trim()
  const single = /^<p(?:\s[^>]*)?>([\s\S]*)<\/p>$/i.exec(text)
  if (single) text = single[1]
  if (BLOCK_TAG.test(text)) {
    BLOCK_TAG.lastIndex = 0
    throw new Error(
      'replace_selection takes inline content for the selected span only; block tags (p/h*/ul/table…) mean a rewrite of whole blocks — use replace_blocks',
    )
  }
  const parsed = new DOMParser().parseFromString(`<p>${text}</p>`, 'text/html')
  const p = parsed.body.firstElementChild
  return p ? parseInline(p, [], image) : []
}

// ---- applying parsed fragments ----

/** record the AI's content change as tracked revisions under this author */
export interface AiTrack {
  author: string
}

function revisionDate(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
}

/** blocks whose content ins/del marks can fully represent (tracked replace) */
const TRACKABLE_TYPES = new Set(['docParagraph', 'docHeading', 'docListItem'])

// ---- formatting inheritance for rewrites ----

/**
 * Give the replacement blocks the formatting of the blocks they replace.
 * New block i takes the next not-yet-used old block of the same role (scanning
 * forward), else the nearest earlier one (an expansion of one paragraph into
 * three gives all three the paragraph's formatting). A new table takes the
 * next old table in the range (see inheritTableFormatting). Blocks with no
 * same-role counterpart (a heading the model introduced, protected content)
 * are left as parsed. Tracked-deleted old blocks are not current content and
 * never serve as templates.
 *
 * `anchors`: also hand each template's docxIndex to the first new block it
 * formats (the rewrite saves as an in-place edit of that paragraph/table).
 * Every anchor is lent at most once and in document order, so docxIndex stays
 * unique — the TrackChanges recorder and the save plan key blocks by it.
 * Callers that keep the old blocks in the document (tracked rewrites) must
 * pass false.
 */
export function inheritBlockFormatting(
  editor: Editor,
  startIndex: number,
  endIndex: number,
  nodes: PmNode[],
  anchors: boolean,
): PmNode[] {
  const doc = editor.state.doc
  const templates: Array<{ node: ProseMirrorNode; at: number }> = []
  const tables: Array<{ node: ProseMirrorNode; at: number }> = []
  for (let i = startIndex; i <= Math.min(endIndex, doc.childCount - 1); i++) {
    const node = doc.child(i)
    if (isTrackedDeleted(node)) continue
    if (TRACKABLE_TYPES.has(node.type.name)) templates.push({ node, at: i })
    else if (node.type.name === 'docTable') tables.push({ node, at: i })
  }
  if (templates.length === 0 && tables.length === 0) return nodes
  let cursor = 0
  let tableCursor = 0
  // document index of the last block whose docxIndex was lent
  let lastAnchored = -1
  const used = new Set<number>()
  return nodes.map((next) => {
    if (next.type === 'docTable') {
      const table = tables[tableCursor]
      if (!table) return next
      tableCursor++
      const anchor = anchors && table.at > lastAnchored
      if (anchor) lastAnchored = table.at
      return inheritTableFormatting(table.node, next, { anchor })
    }
    if (!TRACKABLE_TYPES.has(next.type)) return next
    let j = templates.findIndex((t, k) => k >= cursor && sameBlockRole(t.node, next))
    if (j !== -1) cursor = j + 1
    else {
      for (let k = Math.min(cursor, templates.length) - 1; k >= 0; k--) {
        if (sameBlockRole(templates[k].node, next)) {
          j = k
          break
        }
      }
    }
    if (j === -1) return next
    const first = !used.has(j)
    used.add(j)
    // anchors additionally keep document order: a template reused out of
    // order lends its formatting but not its docxIndex
    const anchor = anchors && templates[j].at > lastAnchored
    if (anchor) lastAnchored = templates[j].at
    return inheritFrom(templates[j].node, next, { anchor, first })
  })
}

/**
 * Replace the top-level block range with the parsed nodes (marked aiChanged).
 * The new blocks inherit the replaced blocks' formatting (see
 * inheritBlockFormatting). With `track`, and when both sides are plain text
 * blocks, this becomes a tracked rewrite instead: the old blocks stay struck
 * through (del) and the new blocks follow with ins marks — accept/reject via Review.
 */
export function replaceBlockRange(
  editor: Editor,
  startIndex: number,
  endIndex: number,
  parsed: PmNode[],
  track?: AiTrack,
): boolean {
  if (parsed.length === 0) return false
  // a tracked rewrite keeps the old blocks (struck through) next to the new
  // ones, so the anchors stay with the old blocks until the user accepts
  const prepared = prepareEquations(editor.state.doc, parsed, startIndex, endIndex, track)
  const nodes = inheritBlockFormatting(editor, startIndex, endIndex, prepared, !track)
  const { from, to } = blockRangePositions(editor, startIndex, endIndex)
  const pmNodes = nodes.map((n) => editor.schema.nodeFromJSON(n))

  let oldTrackable = true
  editor.state.doc.nodesBetween(from, to, (node, _pos, parent) => {
    if (parent === editor.state.doc && !TRACKABLE_TYPES.has(node.type.name)) oldTrackable = false
    return false
  })
  const newTrackable = nodes.every((n) => TRACKABLE_TYPES.has(n.type))
  if (track && oldTrackable && newTrackable) {
    const { ins, del } = editor.schema.marks
    const date = revisionDate()
    // revision marks are the change indicator; no yellow aiChanged on top
    const tracked = nodes.map((n) =>
      editor.schema.nodeFromJSON({ ...n, attrs: { ...n.attrs, aiChanged: false } }),
    )
    const inserted = tracked.reduce((size, n) => size + n.nodeSize, 0)
    const tr = editor.state.tr
    tr.setMeta(TRACK_IGNORE, true)
    if (editor.state.doc.textBetween(from, to, '\n').trim() === '') {
      // nothing to strike through (blank paragraphs): replace outright
      tr.replaceWith(from, to, tracked)
      tr.addMark(from, from + inserted, ins.create({ author: track.author, date }))
    } else {
      tr.insert(to, tracked)
      tr.addMark(to, to + inserted, ins.create({ author: track.author, date }))
      tr.addMark(from, to, del.create({ author: track.author, date }))
    }
    editor.view.dispatch(closeHistory(tr))
    return true
  }
  if (track) {
    const date = revisionDate()
    const oldNodes: ProseMirrorNode[] = []
    editor.state.doc.nodesBetween(from, to, (node, _pos, parent) => {
      if (parent === editor.state.doc) {
        oldNodes.push(
          node.type.create(
            {
              ...node.attrs,
              aiChanged: false,
              blockRevision: { kind: 'del', author: track.author, date },
            },
            node.content,
            node.marks,
          ),
        )
      }
      return false
    })
    const inserted = pmNodes.map((node) =>
      node.type.create(
        {
          ...node.attrs,
          aiChanged: false,
          blockRevision: { kind: 'ins', author: track.author, date },
        },
        node.content,
        node.marks,
      ),
    )
    const tr = editor.state.tr.replaceWith(from, to, [...oldNodes, ...inserted])
    tr.setMeta(TRACK_IGNORE, true)
    editor.view.dispatch(closeHistory(tr))
    return true
  }
  editor.view.dispatch(closeHistory(editor.state.tr.replaceWith(from, to, pmNodes)))
  return true
}

/**
 * Replace an inline range inside one text block with the given inline nodes
 * (the replace_selection tool). The new text becomes the selection so a
 * follow-up scope:'selection' command targets it. With `track`, the old text
 * stays struck through (del) and the new text follows with ins marks.
 */
export function replaceInlineRange(
  editor: Editor,
  from: number,
  to: number,
  nodes: ProseMirrorNode[],
  track?: AiTrack,
): void {
  const tr = editor.state.tr
  appendInlineReplacement(editor, tr, from, to, nodes, track, true)
  editor.view.dispatch(tr)
}

/** Append back-to-front to preserve the frozen positions across paragraphs. */
export function appendInlineReplacement(
  editor: Editor, tr: import('@tiptap/pm/state').Transaction,
  from: number, to: number, nodes: ProseMirrorNode[], track?: AiTrack, highlight = false,
): void {

  const blockPos = tr.doc.resolve(from).before(1)
  const inserted = nodes.reduce((size, n) => size + n.nodeSize, 0)
  if (track) {
    const date = revisionDate()
    const { ins, del } = editor.schema.marks
    tr.insert(to, nodes)
    if (inserted > 0) tr.addMark(to, to + inserted, ins.create({ author: track.author, date }))
    tr.addMark(from, to, del.create({ author: track.author, date }))
    tr.setSelection(TextSelection.create(tr.doc, to, to + inserted))
    tr.setMeta(TRACK_IGNORE, true)
  } else {
    tr.replaceWith(from, to, nodes)
    tr.setSelection(TextSelection.create(tr.doc, from, from + inserted))
    const block = tr.doc.nodeAt(blockPos)
    if (highlight && block) tr.setNodeMarkup(blockPos, undefined, { ...block.attrs, aiChanged: true })
  }

}

/** insert the parsed nodes after the given top-level block index */
export function insertBlocksAfter(
  editor: Editor,
  index: number,
  nodes: PmNode[],
  track?: AiTrack,
): boolean {
  if (nodes.length === 0) return false
  const { to } = blockRangePositions(editor, index, index)
  const pmNodes = prepareEquations(editor.state.doc, nodes, index + 1, index, track).map((n) =>
    editor.schema.nodeFromJSON(track ? { ...n, attrs: { ...n.attrs, aiChanged: false } } : n),
  )
  const tr = closeHistory(editor.state.tr.insert(to, pmNodes))
  if (track) {
    const date = revisionDate()
    let offset = to
    for (const node of pmNodes) {
      if (TRACKABLE_TYPES.has(node.type.name)) {
        tr.addMark(
          offset,
          offset + node.nodeSize,
          editor.schema.marks.ins.create({ author: track.author, date }),
        )
      } else {
        tr.setNodeMarkup(offset, undefined, {
          ...node.attrs,
          blockRevision: { kind: 'ins', author: track.author, date },
        })
      }
      offset += node.nodeSize
    }
    tr.setMeta(TRACK_IGNORE, true)
  }
  editor.view.dispatch(tr)
  return true
}
