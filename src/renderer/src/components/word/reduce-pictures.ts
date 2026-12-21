// GenOffice Docs 0688a850, Copyright 2026 Mainfunc, Inc. Apache-2.0.
// Native Science DW-001: prepare only checked embedded parts. The renderer
// never follows a URL or writes a file. FS owns the undo token and serialization.
import { croppedPixelRect, rasterInfo, reducedPixelSize, type RasterInfo,
  type MediaReductionPlan } from '@genoffice/docx-engine'
/** Word's picture qualities: for printing, for the screen, for e-mail */
export const REDUCE_PPI = [220, 150, 96] as const
export type ReducePpi = (typeof REDUCE_PPI)[number]
export interface ReduceOutcome {
  /** picture parts made smaller, or cut down to what their crop shows */
  reduced: number
  /** parts already small enough, or that came out no smaller */
  smallEnough: number
  /** parts left alone: no pixels to resample, a size that cannot be read, or bytes a canvas would change */
  untouched: number
  bytesBefore: number
  bytesAfter: number
}

const JPEG_QUALITY = 0.9
interface Redraw {
  width: number
  height: number
  /** the stored pixels to keep; absent for the whole picture */
  source?: { sx: number; sy: number; sw: number; sh: number }
}

/** `mime` is what the bytes are, `output` what the redrawn picture is stored as */
async function resample(
  data: Uint8Array,
  mime: string,
  size: Redraw,
  output: string = mime,
): Promise<Uint8Array | null> {
  let bitmap: ImageBitmap
  try {
    const blob = new Blob([data as BlobPart], { type: mime })
    const resize: ImageBitmapOptions = {
      resizeWidth: size.width,
      resizeHeight: size.height,
      resizeQuality: 'high',
    }
    const { source } = size
    bitmap = source
      ? await createImageBitmap(blob, source.sx, source.sy, source.sw, source.sh, resize)
      : await createImageBitmap(blob, resize)
  } catch {
    return null
  }
  try {
    const canvas = new OffscreenCanvas(size.width, size.height)
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    ctx.drawImage(bitmap, 0, 0)
    const blob = await canvas.convertToBlob({ type: output, quality: JPEG_QUALITY })
    return blob.type === output ? new Uint8Array(await blob.arrayBuffer()) : null
  } finally {
    bitmap.close()
  }
}
export async function preparePictures(plan: MediaReductionPlan, selected: ReadonlySet<string>) {
  const outcome: ReduceOutcome = {
    reduced: 0, smallEnough: 0, untouched: plan.kept.length, bytesBefore: 0, bytesAfter: 0,
  }
  const parts: Record<string, Uint8Array> = {}
  const uncropped: string[] = []
  const stored: Record<string, RasterInfo['output']> = {}
  for (const target of plan.targets) {
    if (!selected.has(target.partPath)) continue
    const data = target.data, read = data && rasterInfo(data)
    // The local build has no asynchronous TIFF decoder. Preserve those bytes.
    if (!data || !read || read.mime !== target.mime || !read.resamplable || read.mime === 'image/tiff') {
      outcome.untouched++
      continue
    }
    const source = {data, info: read}
    const { info } = source
    const converts = read.output !== read.mime
    outcome.bytesBefore += data.length
    const { crop } = target
    let size: Redraw | null
    if (crop) {
      const { width, height, ...source } = croppedPixelRect(info, { ...target, crop })
      size = { width, height, source }
    } else {
      // lossless pixels stored again as PNG are worth it at the size they have
      size =
        reducedPixelSize(info, target) ?? (converts && read.output === 'image/png' ? info : null)
    }
    const redrawn = size && (await resample(source.data, info.mime, size, read.output))
    // resampling is only worth keeping when it saves bytes; a crop is asked for so
    // that what it hides is gone from the file, whatever the bytes come to
    if (redrawn && (crop || redrawn.length < data.length)) {
      parts[target.partPath] = redrawn
      if (converts) stored[target.partPath] = read.output
      if (crop) uncropped.push(target.partPath)
      outcome.reduced++
      outcome.bytesAfter += redrawn.length
    } else {
      outcome.smallEnough++
      outcome.bytesAfter += data.length
    }
  }
  return { parts, uncropped, stored, outcome }
}
