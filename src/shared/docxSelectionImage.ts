// Single approved original picture. This contract is shared by the agent,
// main process and renderer. The original request is never normalized for approval.
export const pictureWraps = [
  'inline',
  'square',
  'tight',
  'through',
  'topAndBottom',
  'behind',
  'inFront',
] as const
export type PictureWrap = (typeof pictureWraps)[number]
export type PictureAlign = 'left' | 'center' | 'right'
export type PictureOp = {
  op: 'setImageProperties'
  target: { scope: 'selection' }
  keepAspect: true
  widthCm?: number
  wrap?: PictureWrap
  align?: PictureAlign
}
export function isPictureWrap(wrap: unknown): wrap is PictureWrap {
  return typeof wrap === 'string' && (pictureWraps as readonly string[]).includes(wrap)
}

export function allowsPictureAlign(wrap: PictureWrap, align: PictureAlign | null) {
  if (wrap === 'inline') return true
  if (wrap === 'topAndBottom') return align === 'center'
  if (wrap === 'behind' || wrap === 'inFront') return align === 'left'
  return align === 'left' || align === 'right'
}

function record(x: unknown): x is Record<string, unknown> {
  return !!x && typeof x === 'object' && !Array.isArray(x)
}
export function isPictureEdit(args: unknown): args is { ops: [PictureOp]; dryRun?: true } {
  if (
    !record(args) ||
    !Array.isArray(args.ops) ||
    args.ops.length !== 1 ||
    Object.keys(args).some((k) => k !== 'ops' && k !== 'dryRun') ||
    ('dryRun' in args && args.dryRun !== true)
  )
    return false
  const op: unknown = args.ops[0]
  if (
    !record(op) ||
    op.op !== 'setImageProperties' ||
    !record(op.target) ||
    Object.keys(op.target).length !== 1 ||
    op.target.scope !== 'selection' ||
    op.keepAspect !== true ||
    Object.keys(op).some((k) => !['op', 'target', 'keepAspect', 'widthCm', 'wrap', 'align'].includes(k))
  )
    return false
  if (
    'widthCm' in op &&
    (typeof op.widthCm !== 'number' ||
      !Number.isFinite(op.widthCm) ||
      op.widthCm < 0.1 ||
      op.widthCm > 55.87)
  )
    return false
  if ('wrap' in op && !isPictureWrap(op.wrap)) return false
  if ('align' in op) {
    const a = op.align
    if (a !== 'left' && a !== 'center' && a !== 'right') return false
    if (isPictureWrap(op.wrap) && !allowsPictureAlign(op.wrap, a)) return false
  }
  return 'widthCm' in op || 'wrap' in op || 'align' in op
}

// Round the computed height exactly once, to the nearest EMU.
export function pictureSize(size: { widthEmu: number; heightEmu: number }, op: PictureOp) {
  const { widthEmu: w, heightEmu: h } = size
  if (![w, h].every((n) => Number.isSafeInteger(n) && n > 0 && n <= 2147483647)) return
  const width = op.widthCm === undefined ? w : Math.round(op.widthCm * 360000)
  const height = Number((BigInt(width) * BigInt(h) + BigInt(w) / 2n) / BigInt(w))
  if (height < 1 || height > 2147483647) return
  return { width, height }
}
