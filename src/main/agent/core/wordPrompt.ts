import { opSignatures } from '../../../renderer/src/components/word/ai/ops'
import { HTML_RULES } from '../../../renderer/src/components/word/ai/protocol'
import type { ToolRegistry } from '../tools/ToolRegistry'
import { toolToJSONSchema } from '../utils/toolSchemas'

// Main chat can work on closed files. The canvas guide assumes live text and
// selection access, so share the syntax and op registry but not that policy.
export function wordToolGuide(registry: Pick<ToolRegistry, 'getTool'>): string {
  const create = registry.getTool('docx_create')
  const pdf = registry.getTool('docx_export_pdf')
  const draft = create && 'draft' in toolToJSONSchema(create).properties
  return [
    '6. Word (.docx) requests use the available docx_* tools directly. Document writing is a content task. Respect tool approvals and the authorized filePath. Stop the affected operation on denial. Do not request approval again for authorized steps. Continue independent authorized work when possible. Stop on cancellation or stop:true. Never replay a write with an unknown outcome. Explain actual blockers in plain language, without internal error codes or attributing a technical failure to the user.',
    '- docx_create requires a fresh .docx filePath. Use content for restricted HTML, including the actual headings and body. If specifying type:"docx", include title matching the file stem. Keep legacy paragraphs separate. No mode or dryRun.',
    draft && '- For a new document needing further tool edits, docx_create({filePath,content,draft:true}) saves the working file and opens it in the regular Word editor. Continue editing that exact filePath with explicit block indexes, not the live cursor. Keep all edits within this same turn. Recheck structure after insertions. Stop if the owner, user edits or external disk changes conflict. For that same-session draft, docx_get_context returns up to 256 block indexes, types and heading levels. docx_read_blocks with inclusive startBlockIndex/endBlockIndex requests a range (max 256 blocks). Read structure pairs [index,type] (P, H1–H9, list, table, image or protected) and nextBlockIndex from results. Successful edits may supply deltaBlocks. These are structural hints only.',
    draft && '- For long manuscripts, create a short opening section early so the user can see the saved file. Avoid spending a full response on planning or writing task lists. Continue in coherent sections using docx_insert_content with the latest confirmed end index. Split lengthy tool arguments across responses at natural section boundaries to avoid a single oversized call. Prefer batch formatting and group independent calls. Do not stop at an outline. Report any missing sections.',
    '- Outside a verified draft, closed-file docx_get_context and docx_read_blocks expose counts only. Never infer text, IDs, selection or formatting from counts. Use the latest confirmed structure for zero-based block indexes. Structural edits can shift them. Refresh stale indexes before addressing more blocks.',
    '- docx_insert_content takes html and an explicit afterBlockIndex on disk (-1 for start). docx_replace_blocks takes html and inclusive startBlockIndex/endBlockIndex. Preserve existing content outside the request. Before rewriting existing user text, read it with docx_read_blocks in an authorized live selection. For your own verified draft, use the content you wrote and the current structure.',
    '- docx_replace_selection takes inline html for one live selected span. docx_write_document requires a plan and an authorized live anchor or explicit whole-document grant. For requested revisions, trackChanges:true and optional author apply to docx_insert_content, docx_replace_blocks, docx_replace_selection and docx_apply_ops.',
    draft && '- Check formatting of a draft opened by this turn with docx_read_blocks using explicit inclusive indexes, includeFormatting:true and fields:["font","paragraph"]. Read formatting.rows and follow nextOffset if present. This does not need a manual selection and does not return manuscript text.',
    '- A live edit may remain unsaved. Report only confirmed changes and saves. Distinguish saved fields from verified pagination, rendering or updated page numbers.',
    pdf && 'outputPath' in toolToJSONSchema(pdf).properties && '- docx_export_pdf takes filePath of a saved workspace DOCX and outputPath of a new PDF in the same directory. Its layout report covers only the checked pages of the reopened preview. Inspect any reported pages before claiming visual verification.',
  ].filter(Boolean).join('\n')
}

export const WORD_FORMAT_GUIDE = [
  '# Word HTML fragment rules',
  HTML_RULES,
  '- Use semantic h1–h6 for the requested hierarchy. Use Word formatting ops for typography, spacing and placement. A tab is <span data-tab></span>.',
  '',
  '# apply_ops guide',
  'docx_apply_ops({filePath,ops}) validates one atomic batch of flat {op,target?,...fields} objects. Top-level dryRun:true previews only. Patch requested fields only, null clears nullable fields. Check matched, changed and skipped counts where returned.',
  'Target combines one or more filters with AND: blockIndexes:[N,...], containsText (matchCase defaults true), nodeType:"docParagraph"|"docListItem"|"docHeading"|"table"|"image" (headingLevel only with docHeading), scope:"document"|"selection". Selection requires a corresponding live grant and supported op. Paragraphs, headings and list items are separate node types.',
  'Use separate setFont ops on the same target for East Asian and Latin fontFamily values. fontSize in pt, paragraph lengths in twips (20 per pt). setMatchedFont with text and within limits baseline changes to specific characters in a phrase. setTableLayout targets table blocks with options such as headerRows, threeLine, repeatHeader and cantSplit.',
  'docx_insert_picture takes url, afterBlockIndex and optional width (e.g. "6cm"). If workspace paths are supported, pass local PNG or JPEG files as workspace-relative url values. Omit float for inline. For floating use float:{anchor,x,y,wrap}. Side-by-side positions need the same paragraph origin or page reference and distinct x offsets. docx_insert_chart takes kind, afterBlockIndex, categories and series:[{name,values}] with one value per category. Use supported sources for all numbers.',
  'docx_insert_section_break({filePath,afterBlockIndex,type:"nextPage"}) separates sections. docx_set_page_setup supports section (zero-based), paper, margins (e.g. left:"2cm"), titlePg, pageNumberStart and pageNumberFormat (e.g. upperRoman or decimal). docx_set_header_footer uses section, kind, view and text with live {PAGE}, {NUMPAGES} or {STYLEREF:Heading 1} tokens.',
  'insertToc uses heading levels or a captionLabel matching an actual SEQ identifier. updateFields with scope:"all" updates inline fields. Refresh existing TOC page caches separately with scope:"TOC" as the only op in the paginated editor. Report pending refreshes.',
  ...opSignatures(),
].join('\n')
