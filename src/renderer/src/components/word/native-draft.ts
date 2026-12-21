// Native Science. Session-scoped desktop bridge for a draft created by this turn.
// The host owns the path, lease and grant. Nothing in this file grants access
// to an existing document or sends the executor's raw document data to chat.
import { closeHistory } from '@tiptap/pm/history'
import { requestsWordSelection } from '@shared/docxWriting'
import type { Node } from '@tiptap/pm/model'
import { BLANK_BULLET_NUM_ID, BLANK_ORDERED_NUM_ID } from '@genoffice/docx-engine'
import type { Editor } from '@tiptap/core'
import type { Block } from '@genoffice/docx-engine'
import {
  draftFormatGroup,
  parseDraftFormatting,
  type DraftFormatRow,
} from '@shared/nativeDraftFormat'
import { paragraphInfo, runInfo, type Value } from './ai/format-values'
import { inspectPmTable } from './editor/convert'
import { findNumId } from './ai/protocol'
import { executeTool, markDocSeen } from './ai/tools'
import { check, WritingError } from './ai/writing-range'
import type { McpBridgeDeps } from './mcp-bridge'

const reads = new Set([
  'get_document_context',
  'read_blocks',
  'read_comments',
  'read_notes',
  'list_styles',
  'read_revisions',
])
const trackable = new Set(['insert_content', 'replace_blocks', 'apply_ops'])
const writes = new Set([
  ...trackable,
  'insert_picture',
  'insert_image',
  'insert_chart',
  'edit_chart',
  'insert_text_box',
  'set_page_setup',
  'insert_section_break',
  'set_header_footer',
  'set_watermark',
  'define_style',
  'insert_footnote',
  'insert_endnote',
  'edit_note',
  'delete_note',
  'add_comment',
  'delete_comment',
  'reply_comment',
  'resolve_comment',
  'accept_changes',
  'reject_changes',
])
// GenOffice's mutated flag describes ProseMirror only. These tools also
// have to persist changes made exclusively in the editor's side stores.
const sideWrites = new Set([
  'set_header_footer',
  'set_page_setup',
  'set_watermark',
  'define_style',
  'resolve_comment',
])
const image = /^data:image\/(png|jpeg|gif);base64,[A-Za-z0-9+/]+={0,2}$/i

function structure(doc: Node, input: Record<string, unknown>) {
  const blocks = doc.childCount
  const start = Number(input.startBlockIndex ?? 0)
  const stop = Math.min(blocks, start + 256, Number(input.endBlockIndex ?? blocks - 1) + 1)
  const structure: [number, string][] = []
  for (let i = start; i < stop; i++) {
    const node = doc.child(i)
    let kind = 'protected'
    switch (node.type.name) {
      case 'docParagraph':
        kind = 'P'
        break
      case 'docHeading': {
        const level = node.attrs.level
        kind = Number.isInteger(level) && level >= 1 && level <= 9 ? 'H' + level : 'heading'
        break
      }
      case 'docTable':
        kind = 'table'
        break
      case 'docListItem':
        kind = 'list'
        break
      case 'docProtected':
        if (node.attrs.blockType === 'image') kind = 'image'
    }
    structure.push([i, kind])
  }
  return { blocks, structure, nextBlockIndex: stop < blocks ? stop : null }
}

// Resolve the same effective properties as selection reads. Never serialize
// the selected text, surrounding markup or the arbitrary names in Word styles.
function readDraftFormatting(editor: Editor, original: Block[], input: Record<string, unknown>) {
  const start = Number(input.startBlockIndex)
  const end = Number(input.endBlockIndex)
  const offset = input.offset === undefined ? 0 : input.offset
  const limit = input.limit === undefined ? 256 : input.limit
  const fields = input.fields === undefined ? ['font', 'paragraph'] : input.fields
  check(
    typeof offset === 'number' &&
      Number.isSafeInteger(offset) &&
      offset >= 0 &&
      start + offset <= end &&
      typeof limit === 'number' &&
      Number.isSafeInteger(limit) &&
      limit >= 1 &&
      limit <= 256,
  )
  check(
    Array.isArray(fields) &&
      fields.length > 0 &&
      fields.length <= 5 &&
      fields.every((k) => ['font', 'paragraph', 'table', 'borders', 'image'].includes(k)),
  )
  const source = new Map(original.map((b) => [b.docxIndex, b]))
  const rows: DraftFormatRow[] = []
  const encoder = new TextEncoder()
  let size = 128
  for (let blockIndex = start + offset; blockIndex <= end && rows.length < limit; blockIndex++) {
    const block = editor.state.doc.child(blockIndex)
    const row: DraftFormatRow = { blockIndex }
    if (block.isTextblock) {
      if (fields.includes('font')) {
        const old: Node[] = []
        block.forEach((node) => {
          if (
            node.isText &&
            !node.marks.some(
              (mark) =>
                mark.attrs.vanish ||
                mark.attrs.hidden ||
                mark.attrs.redacted ||
                mark.type.name === 'del',
            )
          )
            old.push(node)
        })
        const runs = runInfo(editor, [{ index: blockIndex, old, from: 0, to: 0, text: '' }])
        const font: Record<string, unknown> = {}
        for (const key of [
          'fontSize',
          'eastAsia',
          'latin',
          'bold',
          'italic',
          'underline',
          'strike',
          'baseline',
          'charSpacing',
          'charScale',
          'color',
          'highlight',
          'rtl',
        ]) {
          const values = new Set(runs.map((run) => run.font[key].value))
          const property =
            key === 'fontSize'
              ? 'fontSizePt'
              : key === 'charSpacing'
                ? 'charSpacingTwips'
                : key === 'charScale'
                  ? 'charScalePct'
                  : key
          font[property] = values.size > 1 ? 'mixed' : runs[0]?.font[key].value
        }
        row.font = draftFormatGroup('font', font)
      }
      if (fields.includes('paragraph')) {
        const para = paragraphInfo(editor, blockIndex, (i) => source.get(i))
        const props: Record<string, unknown> = {}
        for (const [key, item] of Object.entries(para)) {
          if (key === 'styleId' || key === 'blockIndex') continue
          const field = item as Value
          const length = [
            'spaceBefore',
            'spaceAfter',
            'indentLeft',
            'indentRight',
            'indentFirstLine',
          ].includes(key)
          if (!length || field.unit === 'twip') props[length ? key + 'Twips' : key] = field.value
        }
        row.paragraph = draftFormatGroup('paragraph', props)
      }
    } else if (block.type.name === 'docTable') {
      if (fields.includes('table')) {
        const { rows, cols, headerRows } = inspectPmTable(
          block.toJSON(),
          source.get(block.attrs.docxIndex)?.table,
        )
        row.table = draftFormatGroup('table', { rows, cols, headerRows })
      }
      if (fields.includes('borders')) {
        const edges: Record<string, unknown> = {}
        for (const side of ['top', 'bottom', 'left', 'right', 'insideH', 'insideV']) {
          const edge = block.attrs.borders?.[side]
          edges[side] = edge?.style
          edges[side + 'EighthPt'] = edge?.szEighths
        }
        row.borders = draftFormatGroup('borders', edges)
      }
    } else if (
      fields.includes('image') &&
      block.type.name === 'docProtected' &&
      block.attrs.blockType === 'image'
    ) {
      row.image = draftFormatGroup('image', {
        widthPx: block.attrs.imageWidthPx,
        heightPx: block.attrs.imageHeightPx,
        wrap: block.attrs.imageWrap ?? 'inline',
      })
    }
    size += encoder.encode(JSON.stringify(row)).length + 1
    if (size > 120 * 1024) break
    rows.push(row)
  }
  const next = offset + rows.length
  return parseDraftFormatting(
    { rows, offset, nextOffset: start + next <= end ? next : null },
    editor.state.doc.childCount,
  )
}

export async function runNativeDraft(
  deps: McpBridgeDeps,
  payload: unknown,
  signal: AbortSignal,
  current: () => boolean,
) {
  const ctx = deps.getCtx()
  const { editor, doc } = ctx
  check(payload && typeof payload === 'object' && !Array.isArray(payload))
  const { sessionId, requestId, tool, args, expectedHash } = payload as Record<string, unknown>
  check(
    typeof sessionId === 'string' &&
      sessionId &&
      typeof requestId === 'string' &&
      requestId &&
      typeof expectedHash === 'string' &&
      /^[a-f\d]{64}$/i.test(expectedHash) &&
      typeof tool === 'string' &&
      args &&
      typeof args === 'object' &&
      !Array.isArray(args),
    'GRANT_DENIED',
  )
  let name = tool === 'read_document' ? 'get_document_context' : tool
  const read = reads.has(name)
  check(read || writes.has(name), 'GRANT_DENIED')
  const input: Record<string, unknown> = { ...args }
  check(
    !requestsWordSelection(input) && !('filePath' in input) && !('mode' in input),
    'NO_ANCHOR',
  )
  check(
    ![
      'requestId',
      'sessionId',
      'grantId',
      'sendGrantId',
      'approvalId',
      'gestureId',
      'ref',
      'target',
      'unlock',
      'password',
      'modifyUnlocked',
      'protection',
      'writeProtection',
      'editRestriction',
      'commentsAllowed',
      'trackChangesForced',
      'removePersonalInfo',
      'readOnly',
    ].some((key) => key in input),
    'GRANT_DENIED',
  )
  check(
    input.includeFormatting === undefined ||
      (name === 'read_blocks' && typeof input.includeFormatting === 'boolean'),
  )
  check(input.dryRun === undefined || (name === 'apply_ops' && typeof input.dryRun === 'boolean'))
  const dry = input.dryRun === true
  check(
    input.trackChanges === undefined ||
      (typeof input.trackChanges === 'boolean' && (!input.trackChanges || trackable.has(name))),
  )
  const track =
    input.trackChanges === true
      ? {
          author:
            typeof input.author === 'string' && input.author.trim() ? input.author : 'Nexus Agent',
        }
      : undefined
  if (name === 'accept_changes' || name === 'reject_changes') {
    check(!('ids' in input) && (!('area' in input) || input.area === 'body'), 'UNSUPPORTED_RANGE')
    input.area = 'body'
  }
  if (
    name === 'insert_image' ||
    name === 'insert_picture' ||
    (name === 'set_watermark' && input.image != null)
  ) {
    const source = name === 'set_watermark' ? input.image : input.url
    check(
      typeof source === 'string' && source.startsWith('data:') && image.test(source),
      'GRANT_DENIED',
    )
  }
  check(
    editor && doc && editor.isEditable && !editor.isDestroyed && !ctx.writingReadOnly,
    'PROTECTED',
  )
  check(
    doc.hash === expectedHash &&
      !ctx.dirtyRef.current &&
      !ctx.saveInFlightRef.current &&
      !ctx.pendingInput?.(),
    'STALE_RANGE',
  )
  const before = editor.state.doc
  if (name === 'insert_content') check(input.afterBlockIndex !== undefined, 'NO_ANCHOR')
  if (input.afterBlockIndex !== undefined)
    check(
      Number.isSafeInteger(input.afterBlockIndex) &&
        Number(input.afterBlockIndex) >= -1 &&
        Number(input.afterBlockIndex) < before.childCount,
      'INVALID_BLOCK_RANGE',
    )
  if (name === 'insert_chart' && input.afterBlockIndex === undefined)
    input.afterBlockIndex = before.childCount - 1
  if (name === 'read_blocks') {
    const { startBlockIndex: start, endBlockIndex: end } = input
    check(
      Number.isSafeInteger(start) &&
        Number.isSafeInteger(end) &&
        Number(start) >= 0 &&
        Number(start) <= Number(end) &&
        Number(end) < before.childCount,
      'INVALID_BLOCK_RANGE',
    )
  }
  // The user may be selecting text. Disk drafts append images at the end;
  // never use the interactive insert_image cursor path for these requests.
  if (name === 'insert_image') {
    const max = input.maxWidthPx ?? 480
    check(Number.isSafeInteger(max) && Number(max) > 0)
    name = 'insert_picture'
    input.afterBlockIndex ??= before.childCount - 1
    delete input.height
    delete input.float
    delete input.width
    if (max !== 480) {
      const img = new Image()
      img.src = String(input.url)
      await img.decode()
      input.width = Math.min(Number(max), img.naturalWidth) + 'px'
    }
  }
  const ensureCurrent = () => {
    check(
      !signal.aborted && current() && deps.getCtx().editor === editor && !editor.isDestroyed,
      'CANCELED',
    )
  }
  ensureCurrent()
  check(
    deps.saveDraft && deps.endDraft && deps.beginDraft?.(sessionId, expectedHash) === true,
    'GRANT_DENIED',
  )
  try {
    check(editor.state.doc === before, 'STALE_RANGE')
    if (name === 'read_blocks' && input.includeFormatting === true) {
      const formatting = readDraftFormatting(editor, doc.parsed.blocks, input)
      const startBlockIndex = formatting.rows[0].blockIndex
      const endBlockIndex = startBlockIndex + formatting.rows.length - 1
      const data = structure(before, { startBlockIndex, endBlockIndex })
      ensureCurrent()
      const output = JSON.stringify({ status: 'read', ...data, formatting })
      check(new TextEncoder().encode(output).length <= 128 * 1024)
      return { mutated: false, savedHash: expectedHash, output }
    }
    const numIds = {
      bullet: findNumId(doc.parsed.blocks, 'bullet') ?? (doc.isBlank ? BLANK_BULLET_NUM_ID : null),
      ordered:
        findNumId(doc.parsed.blocks, 'ordered') ?? (doc.isBlank ? BLANK_ORDERED_NUM_ID : null),
    }
    if (!read && !dry) editor.view.dispatch(closeHistory(editor.state.tr))
    markDocSeen(editor)
    const result = await executeTool(
      editor,
      { id: requestId, name, input },
      numIds,
      track,
      signal,
      null,
      deps.getComments?.(),
      deps.getHf?.(),
      undefined,
      deps.getPageSetup?.(),
      deps.getExtras?.(),
      deps.getNotes?.(),
    )
    ensureCurrent()
    if (result.isError)
      throw new WritingError(name === 'apply_ops' ? 'INVALID_OP_BATCH' : 'INVALID_INPUT')
    const mutated =
      result.mutated ||
      editor.state.doc !== before ||
      sideWrites.has(name) ||
      deps.getCtx().dirtyRef.current
    check(!(mutated && (read || dry)), 'OUTCOME_UNKNOWN')
    let savedHash = expectedHash
    if (mutated) {
      try {
        savedHash = await deps.saveDraft(expectedHash)
      } catch {
        throw new WritingError('OUTCOME_UNKNOWN')
      }
    }
    ensureCurrent()
    check(typeof savedHash === 'string' && /^[a-f\d]{64}$/i.test(savedHash), 'OUTCOME_UNKNOWN')
    const status = mutated ? 'applied' : read ? 'read' : dry ? 'planned' : 'unchanged'
    const data = structure(editor.state.doc, name === 'read_blocks' ? input : {})
    return {
      mutated,
      savedHash,
      output: JSON.stringify({
        status,
        ...data,
        ...(mutated ? { deltaBlocks: data.blocks - before.childCount } : {}),
      }),
    }
  } finally {
    deps.endDraft()
  }
}
