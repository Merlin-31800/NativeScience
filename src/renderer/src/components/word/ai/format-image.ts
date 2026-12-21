// Native Science DW-001 WRAP-03. GenOffice Docs 0688a850, Apache-2.0.
// Copyright 2026 Mainfunc, Inc. Only approved, standalone original drawings.
import type { Editor } from '@tiptap/core'
import type { Block, ImageWrap } from '@genoffice/docx-engine'
import {
  allowsPictureAlign,
  isPictureEdit,
  pictureSize,
  type PictureAlign,
  type PictureOp,
  type PictureWrap,
} from '@shared/docxSelectionImage'
import type { Anchor, ChangeRequest } from '@shared/docxWriting'
import { closeHistory } from '@tiptap/pm/history'
import { NodeSelection } from '@tiptap/pm/state'
import { check, freeze } from './writing-range'
import { value } from './format-values'
import { formatResult } from './format-ops'

type Source = (index: number) => Block | undefined
type Picture = Extract<Anchor, { kind: 'node' }>
type Placement = { wrap: PictureWrap; align: PictureAlign }
const placements: Record<ImageWrap, Placement> = {
  'square-left': { wrap: 'square', align: 'left' },
  'square-right': { wrap: 'square', align: 'right' },
  'tight-left': { wrap: 'tight', align: 'left' },
  'tight-right': { wrap: 'tight', align: 'right' },
  'through-left': { wrap: 'through', align: 'left' },
  'through-right': { wrap: 'through', align: 'right' },
  topBottom: { wrap: 'topAndBottom', align: 'center' },
  behind: { wrap: 'behind', align: 'left' },
  front: { wrap: 'inFront', align: 'left' },
}

function requested(layout: ReturnType<typeof describe>, op: PictureOp) {
  const wrap = op.wrap ?? layout.wrap
  let align = op.align ?? layout.align
  if (op.align === undefined && wrap !== layout.wrap) {
    if (wrap === 'topAndBottom') align = 'center'
    else if (!allowsPictureAlign(wrap, align)) align = 'left'
  }
  check(allowsPictureAlign(wrap, align), 'UNSUPPORTED_RANGE')
  const imageWrap =
    wrap === 'inline'
      ? null
      : (Object.keys(placements) as ImageWrap[]).find(
          (k) => placements[k].wrap === wrap && placements[k].align === align,
        )
  check(imageWrap !== undefined, 'UNSUPPORTED_RANGE')
  return { wrap, align, imageWrap }
}
function describe(editor: Editor, a: Picture) {
  const { doc } = editor.state
  const node = doc.nodeAt(a.from)
  check(node?.type.name === 'docProtected' && node.attrs.blockType === 'image', 'STALE_RANGE')
  const p = node.attrs
  const blockIndex = doc.resolve(a.from).index()
  const floating = p.imageWrap != null
  check(p.imageAlign == null || ['left', 'center', 'right'].includes(p.imageAlign), 'UNSUPPORTED_RANGE')
  const placement = floating ? placements[p.imageWrap as ImageWrap] : null
  check(!floating || placement, 'UNSUPPORTED_RANGE')
  const align: PictureAlign | null = placement?.align ?? p.imageAlign ?? null
  const { widthEmu, heightEmu, objectId } = a.image
  return {
    objectId,
    blockIndex,
    widthEmu,
    heightEmu,
    widthCm: widthEmu / 360000,
    heightCm: heightEmu / 360000,
    wrap: placement?.wrap ?? 'inline',
    align,
    relativeFromH: floating ? 'column' : null,
    relativeFromV: floating ? 'paragraph' : null,
    offsetXEmu: null,
    offsetYEmu: floating ? 0 : null,
    anchor: { storyId: 'body', from: a.from, to: a.to },
    aspectSource: 'drawingExtent',
    aspectRatio: widthEmu / heightEmu,
  }
}
export function inspectImage(editor: Editor, i: ChangeRequest, original?: Source) {
  check(i.target.kind === 'anchor' && i.target.anchor.kind === 'node', 'NO_ANCHOR')
  const a = i.target.anchor
  const attrs = editor.state.doc.nodeAt(a.from)?.attrs
  check(attrs, 'STALE_RANGE')
  const source = original?.(attrs.docxIndex)
  check(
    source?.type === 'image' &&
      source.docxIndex === attrs.docxIndex &&
      !!source.imageDrawingId &&
      source.imageDrawingId === attrs.imageDrawingId &&
      source.imageDataUrl === attrs.imageDataUrl,
    'STALE_RANGE',
  )
  const xml = source.originalXml
  check(
    xml &&
      xml.match(/<w:drawing\b/g)?.length === 1 &&
      xml.match(/<wp:docPr\b/g)?.length === 1 &&
      !/<(?:v:|w:(?:object|pict|ins|del|moveFrom|moveTo|vanish|fldChar|instrText|sdt)\b|a:blip\b[^>]*\br:link=)/.test(
        xml,
      ),
    'UNSUPPORTED_RANGE',
  )
  const id = xml.match(/<wp:docPr\b[^>]*\sid=["'](\d+)["']/)?.[1]
  check(id && id === String(attrs.imageDrawingId), 'STALE_RANGE')
  // Only the canonical column/paragraph placement maps exactly to the existing command.
  if (source.imageWrap) {
    const placement = placements[source.imageWrap]
    const wrapTag: Record<PictureWrap, string> = {
      inline: '',
      square: 'Square',
      tight: 'Tight',
      through: 'Through',
      topAndBottom: 'TopAndBottom',
      behind: 'None',
      inFront: 'None',
    }
    const h = xml.match(
      /<wp:positionH\b[^>]*relativeFrom=["']column["'][^>]*>\s*<wp:align>(left|center|right)<\/wp:align>/,
    )?.[1]
    check(
      placement &&
        h === placement.align &&
        /<wp:positionV\b[^>]*relativeFrom=["']paragraph["'][^>]*>\s*<wp:posOffset>0<\/wp:posOffset>/.test(
          xml,
        ) &&
        xml.match(/<wp:wrap(Square|Tight|Through|TopAndBottom|None)\b/)?.[1] === wrapTag[placement.wrap],
      'UNSUPPORTED_RANGE',
    )
  } else check(/<wp:inline\b/.test(xml), 'UNSUPPORTED_RANGE')
  return { anchor: a, layout: describe(editor, a) }
}
export function imagePage(
  editor: Editor,
  i: ChangeRequest,
  original: Source | undefined,
  editable: boolean,
) {
  const { layout } = inspectImage(editor, i, original)
  return {
    objectId: layout.objectId,
    storyId: 'body',
    revision: i.ref.revision,
    text: '',
    runs: [],
    total: 1,
    truncated: false,
    nextOffset: null,
    image: { ...layout, availableOps: editable ? ['setImageProperties'] : [] },
  }
}
export function imagePatch(editor: Editor, i: ChangeRequest, dirty: boolean, original?: Source) {
  const { anchor, layout } = inspectImage(editor, i, original)
  const { from } = anchor
  const before = editor.state.doc
  check(isPictureEdit(i.args), 'UNSUPPORTED_RANGE')
  const op = i.args.ops[0]
  const size = pictureSize(anchor.image, op)
  check(size, 'UNSUPPORTED_RANGE')
  const { wrap, align, imageWrap } = requested(layout, op)
  const expected = { widthCm: size.width / 360000, heightCm: size.height / 360000, wrap, align }
  // A default inline alignment is unset. It is not a requested change or
  // an unverified field in a width-only receipt.
  const fields = (['widthCm', 'heightCm', 'wrap', 'align'] as const).filter((field) => {
    if (field === 'align') return op.align !== undefined || layout.align !== align
    if (field === 'wrap') return op.wrap !== undefined
    return op.widthCm !== undefined
  })
  const dry = i.mode === 'dryRun'
  const need = fields.some((k) => layout[k] !== expected[k])
  if (!dry && need) {
    const n = before.nodeAt(from)!
    const tr = closeHistory(editor.state.tr).setNodeMarkup(from, undefined, {
      ...n.attrs,
      imageWrap,
      ...(wrap === 'inline' ? { imageAlign: align } : {}),
      ...(layout.wrap !== wrap ? { imageOffsetYEmu: null } : {}),
      imageWidthPx: size.width / 9525,
      imageHeightPx: size.height / 9525,
    })
    // A replacement of the markup must preserve the single original NodeSelection.
    tr.setSelection(NodeSelection.create(tr.doc, from))
    tr.setMeta('writingTurnId', i.runId ?? i.requestId).setMeta('docsOps', {
      source: 'ai',
      ops: ['setImageProperties'],
    })
    check(editor.state.doc === before, 'STALE_REVISION')
    editor.view.dispatch(tr)
  }
  const mutated = !editor.state.doc.eq(before)
  let actual: typeof layout | undefined
  try {
    const fresh = freeze(editor)
    if (
      fresh.kind === 'node' &&
      fresh.from === from &&
      fresh.to === anchor.to &&
      fresh.image.objectId === layout.objectId
    )
      actual = describe(editor, fresh)
  } catch {
    /* A displaced selection cannot attest to a committed update. */
  }
  const items = fields.map((field) => {
    const unit = field.endsWith('Cm') ? 'cm' : 'enum'
    const source =
      unit === 'cm'
        ? 'drawingExtent'
        : field === 'wrap'
          ? 'drawing'
          : layout.wrap !== 'inline'
            ? 'positionH'
            : 'paragraph'
    const was = layout[field],
      want = expected[field],
      now = actual?.[field]
    const verified = now === want
    const status = dry
      ? 'preview'
      : !actual
        ? 'unverified'
        : !verified
          ? mutated
            ? 'unverified'
            : 'failed'
          : was === want
            ? 'already'
            : 'verified'
    return {
      op: 'setImageProperties',
      field,
      objectId: layout.objectId,
      blockIndex: layout.blockIndex,
      before: value(was, unit, source, was),
      target: value(want, unit, 'requested', want),
      actual: actual
        ? value(
            now ?? null,
            unit,
            field === 'align' ? (actual.wrap === 'inline' ? 'paragraph' : 'positionH') : source,
            now ?? null,
          )
        : value(null, unit, 'unknown', null, 'unknown'),
      matched: 1,
      changed: mutated && verified && was !== want ? 1 : 0,
      status,
      reason:
        status === 'preview'
          ? 'DRY_RUN'
          : status === 'already'
            ? 'ALREADY_MATCHES'
            : status === 'unverified'
              ? 'UNVERIFIED'
              : status === 'failed'
                ? 'NO_CHANGE'
                : null,
    }
  })
  const status = dry
    ? 'preview'
    : !actual
      ? 'unverified'
      : need && !mutated
        ? 'failed'
        : items.some((it) => it.status === 'unverified')
          ? 'unverified'
          : need
            ? 'verified'
            : 'already'
  return formatResult(items, mutated, dirty, status)
}

export function layoutReceipt(layout: ReturnType<typeof describe>) {
  const {
    widthEmu,
    heightEmu,
    widthCm,
    heightCm,
    wrap,
    align,
    relativeFromH,
    relativeFromV,
    aspectSource,
  } = layout
  return {
    widthEmu,
    heightEmu,
    widthCm,
    heightCm,
    unit: 'cm',
    wrap,
    align,
    relativeFromH,
    relativeFromV,
    aspectSource,
  }
}
