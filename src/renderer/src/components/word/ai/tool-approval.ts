// Native Science DW-001, 2026-12-20. GenOffice Docs 0688a850, Apache-2.0.
// Copyright 2026 Mainfunc, Inc. Local selection-only agent approval and format readback.
import { isPictureEdit, pictureSize } from '@shared/docxSelectionImage'
import type { ChangeRequest } from '@shared/docxWriting'
import { check, parts, WritingError } from './writing-range'

type Rows = ReturnType<typeof parts>
export { formatSelection } from './format-values'
export function validateToolSelection(i: ChangeRequest, rows: Rows) {
  check(i.target.kind === 'anchor', 'NO_ANCHOR')
  const a = i.target.anchor
  const table = a.kind === 'cell'
  check(table || a.kind === 'node' || rows.length, 'NO_ANCHOR')
  const args = i.args
  check(args && typeof args === 'object' && !Array.isArray(args))
  if (a.kind === 'node') {
    const img = a.image
    const block = a.blockIds[0]?.match(/^(0|[1-9]\d*)-image-([0-9a-f]{64})$/)
    check(
      block &&
        a.blockIds.length === 1 &&
        block[2] === img?.objectId &&
        Number.isSafeInteger(Number(block[1])) &&
        a.from >= 0 &&
        Number.isSafeInteger(a.from) &&
        a.to === a.from + 1 &&
        a.direction === 'forward' &&
        a.storyId === 'body' &&
        [img.widthEmu, img.heightEmu].every((n) => Number.isSafeInteger(n) && n > 0),
      'NO_ANCHOR',
    )
    if (i.command === 'read_blocks') {
      check(
        i.mode === 'ask' &&
          Object.keys(args).length === 4 &&
          args.includeFormatting === true &&
          Array.isArray(args.fields) &&
          args.fields.length === 1 &&
          args.fields[0] === 'image',
        'UNSUPPORTED_RANGE',
      )
      check(
        args.startBlockIndex === Number(block[1]) && args.endBlockIndex === Number(block[1]),
        'STALE_RANGE',
      )
      return
    }
    check(
      i.command === 'apply_ops' && isPictureEdit(args) && pictureSize(img, args.ops[0]) &&
        i.mode === (args.dryRun === true ? 'dryRun' : 'execute'),
      'UNSUPPORTED_RANGE',
    )
    return
  }
  if (i.command === 'read_blocks') {
    check(
      i.mode === 'ask' &&
        Object.keys(args).every((k) =>
          [
            'startBlockIndex',
            'endBlockIndex',
            'includeFormatting',
            'fields',
            'limit',
            'offset',
          ].includes(k),
        ),
    )
    const allowed = table ? ['table', 'borders'] : ['font', 'paragraph']
    const { offset = 0, limit = 32, fields = allowed } = args
    check(
      Array.isArray(fields) &&
        fields.length &&
        fields.length === new Set(fields).size &&
        fields.every((f) => allowed.includes(f)),
    )
    check(
      Number.isSafeInteger(offset) &&
        Number(offset) >= 0 &&
        Number.isSafeInteger(limit) &&
        Number(limit) >= 1 &&
        Number(limit) <= 64,
    )
    check(
      args.includeFormatting === true ||
        (!table &&
          args.fields === undefined &&
          args.limit === undefined &&
          offset === 0 &&
          (args.includeFormatting === undefined || args.includeFormatting === false)),
    )
    const index = Number(a.blockIds[0]?.split('-')[0])
    check(
      args.startBlockIndex === (table ? index : rows[0].index) &&
        args.endBlockIndex === (table ? index : rows.at(-1)!.index),
      'STALE_RANGE',
    )
    return
  }
  check(
    i.command === 'apply_ops' && Object.keys(args).every((k) => k === 'ops' || k === 'dryRun'),
    'GRANT_DENIED',
  )
  check(args.dryRun === undefined || typeof args.dryRun === 'boolean')
  check(Array.isArray(args.ops) && args.ops.length)
  check(args.ops.length <= 64)
  for (const op of args.ops) {
    check(op?.target?.scope === 'selection' && Object.keys(op.target).length === 1, 'UNSUPPORTED_RANGE')
    if (table) {
      check(
        args.ops.length === 1 &&
          op.op === 'setThreeLineTable' &&
          Object.keys(op).every((k) => ['op', 'target', 'headerRows'].includes(k)) &&
          Number.isSafeInteger(op.headerRows) &&
          op.headerRows > 0,
        'UNSUPPORTED_RANGE',
      )
      continue
    }
    check(
      op.op === 'setFont' &&
        Object.keys(op).every((k) =>
          ['op', 'target', 'fontSize', 'bold', 'italic', 'fontFamily', 'color'].includes(k),
        ),
      'UNSUPPORTED_RANGE',
    )
    check(Object.keys(op).length > 2)
    for (const k of ['bold', 'italic']) check(op[k] === undefined || typeof op[k] === 'boolean')
    check(
      op.fontSize === undefined ||
        (typeof op.fontSize === 'number' &&
          op.fontSize > 0 &&
          op.fontSize <= 1638 &&
          Number.isInteger(op.fontSize * 2)),
    )
    check(
      op.fontFamily === undefined ||
        (typeof op.fontFamily === 'string' &&
          op.fontFamily.trim() === op.fontFamily &&
          /^[\p{L}\p{N} ._-]{1,80}$/u.test(op.fontFamily)),
    )
    check(op.color === undefined || (typeof op.color === 'string' && /^#[0-9a-f]{6}$/i.test(op.color)))
  }
}

export async function waitForApproval(signal: AbortSignal, work: () => Promise<boolean>) {
  check(!signal.aborted, 'CANCELED')
  let cancel!: () => void
  const canceled = new Promise<never>((_, reject) => {
    cancel = () => reject(new WritingError('CANCELED'))
    signal.addEventListener('abort', cancel, { once: true })
  })
  try {
    check((await Promise.race([work(), canceled])) === true, 'GRANT_DENIED')
    check(!signal.aborted, 'CANCELED')
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}
