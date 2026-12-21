import { isAbsolute, relative, resolve, sep } from 'node:path'
import { open, realpath } from 'node:fs/promises'
import type { ChatAttachment } from '../../shared/types'
import { MAX_INLINE_IMAGE_BYTES, normalizeImageDataUrl, splitDataUrl, type LLMImage } from '../agent/providers/LLMProvider'

/** Remote callers may only dereference image paths under the selected workspace. */
export function isPathInsideWorkspace(candidate: string, workspaceRoot: string): boolean {
  const rel = relative(resolve(workspaceRoot), resolve(candidate))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/** Bound the total image bytes carried by one model request. */
export const MAX_TOTAL_IMAGE_BYTES = 20 * 1024 * 1024
/** Encoded request-size guard applied before attachment metadata is persisted. */
export const MAX_TOTAL_IMAGE_DATA_URL_CHARS = 30 * 1024 * 1024

export function totalImageDataUrlChars(attachments: ChatAttachment[]): number {
  return attachments.reduce((total, attachment) => total + (attachment.dataUrl?.length ?? 0), 0)
}

export function imageDataUrlByteLength(dataUrl: string): number {
  const parsed = splitDataUrl(dataUrl)
  return parsed ? Buffer.from(parsed.data, 'base64').byteLength : 0
}

/** Load an attachment only after validating the actual bytes as an image. */
export async function loadImageAttachment(
  attachment: ChatAttachment,
  workspaceRoot: string | undefined,
  allowExternalPaths: boolean,
  maxBytes = MAX_INLINE_IMAGE_BYTES
): Promise<LLMImage | null> {
  if (attachment.dataUrl) {
    const normalized = normalizeImageDataUrl(attachment.dataUrl, maxBytes)
    return normalized ? { dataUrl: normalized.dataUrl, mimeType: normalized.mimeType, name: attachment.name } : null
  }
  if (!attachment.path || !attachment.mimeType?.toLowerCase().startsWith('image/')) return null
  try {
    const resolvedPath = await realpath(attachment.path)
    if (!allowExternalPaths && (!workspaceRoot || !isPathInsideWorkspace(resolvedPath, workspaceRoot))) return null
    const handle = await open(resolvedPath, 'r')
    let bytes: Buffer
    try {
      const fileStat = await handle.stat()
      if (!fileStat.isFile() || fileStat.size > maxBytes) return null
      const buffer = Buffer.allocUnsafe(maxBytes + 1)
      const read = await handle.read(buffer, 0, buffer.length, 0)
      if (read.bytesRead > maxBytes) return null
      bytes = buffer.subarray(0, read.bytesRead)
    } finally {
      await handle.close()
    }
    const normalized = normalizeImageDataUrl(`data:${attachment.mimeType};base64,${bytes.toString('base64')}`, maxBytes)
    return normalized ? { dataUrl: normalized.dataUrl, mimeType: normalized.mimeType, name: attachment.name } : null
  } catch {
    return null
  }
}

export async function loadImageInputs(
  attachments: ChatAttachment[],
  workspaceRoot: string,
  allowExternalPaths: boolean,
  maxTotalBytes = MAX_TOTAL_IMAGE_BYTES
): Promise<LLMImage[]> {
  const images: LLMImage[] = []
  let usedBytes = 0
  for (const attachment of attachments) {
    const remaining = maxTotalBytes - usedBytes
    if (remaining <= 0) break
    const image = await loadImageAttachment(attachment, workspaceRoot, allowExternalPaths, Math.min(MAX_INLINE_IMAGE_BYTES, remaining))
    if (!image) continue
    const bytes = imageDataUrlByteLength(image.dataUrl)
    if (usedBytes + bytes > maxTotalBytes) continue
    images.push(image)
    usedBytes += bytes
  }
  return images
}
