// GenOffice Docs (Apache-2.0), Copyright 2026 Mainfunc, Inc.
// DW-001: resolve only visible document pictures, with no ambient media access.
import type { Editor } from '@tiptap/core'
import type { AgentToolCall } from '../../shared/ipc'
import { t } from '../i18n/locale'
import { isTrackedDeleted, isWithheldPicture, shownPictures } from './doc-utils'
import type { ToolExecution } from './tools'

/**
 * Supplied only by the owning host. A provider credential is not a grant.
 * Before reading a file or sending media, the host must validate the current
 * document, sender, call id, destination and each approved source. No fallback
 * to window.desktop, a path loader or a provider exists here.
 */
export interface MediaAnalysisAccess {
  /** Check again after an approval dialog and immediately before using any source. */
  isCurrent?(): boolean
  analyzeAuthorized(
    request: { callId: string; mediaUrls: string[]; requirements: string },
    signal: AbortSignal | undefined,
    isCurrent: () => boolean,
  ): Promise<{ text?: string; error?: string }>
}

export function blockPictureSource(
  editor: Editor,
  index: unknown,
  pictureIndex: unknown = 0,
): string | null {
  if (!Number.isInteger(index) || !Number.isInteger(pictureIndex)) return null
  const i = Number(index)
  const doc = editor.state.doc
  if (i < 0 || i >= doc.childCount || Number(pictureIndex) < 0) return null
  const block = doc.child(i)
  if (isTrackedDeleted(block) || isWithheldPicture(block)) return null
  const src =
    block.type.name === 'docProtected'
      ? block.attrs.blockType === 'image' && pictureIndex === 0 && block.attrs.imageDataUrl
      : shownPictures(block)[Number(pictureIndex)]?.node.attrs.dataUrl
  return typeof src === 'string' && src ? src : null
}

export async function analyzeMedia(
  editor: Editor,
  call: AgentToolCall,
  access?: MediaAnalysisAccess,
  signal?: AbortSignal,
): Promise<ToolExecution> {
  const fail = (output: string): ToolExecution => ({
    output,
    isError: true,
    mutated: false,
    summary: t('aiSumAnalyzeMedia'),
  })
  const { blockIndex, pictureIndex, mediaUrls } = call.input
  const requirements =
    typeof call.input.requirements === 'string' ? call.input.requirements.trim() : ''
  if (!requirements) return fail('requirements must not be empty')
  if (
    mediaUrls !== undefined &&
    (!Array.isArray(mediaUrls) ||
      mediaUrls.some((src) => typeof src !== 'string' || !src.trim() || src.includes('\0')))
  )
    return fail('mediaUrls must contain only nonempty strings')
  if (pictureIndex !== undefined && (blockIndex === undefined || pictureIndex === null))
    return fail('pictureIndex requires a document block and a valid picture number')
  const unavailable = 'analyze_media is unavailable without authorized media access'
  if (
    typeof access?.analyzeAuthorized !== 'function' ||
    typeof call.id !== 'string' ||
    !call.id.trim() ||
    call.truncated ||
    call.inputError
  )
    return fail(unavailable)
  if (signal?.aborted) return fail('CANCELED')
  if (editor.isDestroyed) return fail('STALE_RANGE')
  const urls: string[] = Array.isArray(mediaUrls) ? [...mediaUrls] : []
  if (blockIndex !== undefined) {
    const src = blockPictureSource(editor, blockIndex, pictureIndex ?? 0)
    if (!src) {
      return fail(
        `block ${String(blockIndex)} has no picture${pictureIndex === undefined ? '' : ` ${String(pictureIndex)}`}; call get_document_context for the current block list`,
      )
    }
    urls.unshift(src)
  }
  if (!urls.length)
    return fail(
      'give blockIndex (a block of the document that holds a picture) or mediaUrls (URLs / local file paths)',
    )
  const snapshot = editor.state.doc
  const isCurrent = () =>
    !signal?.aborted &&
    !editor.isDestroyed &&
    snapshot === editor.state.doc &&
    (!access.isCurrent || access.isCurrent() === true)
  try {
    if (!isCurrent()) return fail(unavailable)
    const result = await access.analyzeAuthorized(
      { callId: call.id, mediaUrls: urls, requirements },
      signal,
      isCurrent,
    )
    if (signal?.aborted) return fail('CANCELED')
    if (editor.isDestroyed || snapshot !== editor.state.doc) return fail('STALE_RANGE')
    if (!isCurrent()) return fail(unavailable)
    if (!result.text) return fail(result.error ?? 'media analysis failed')
    const output =
      result.text.length > 6000 ? `${result.text.slice(0, 6000)}\n…(truncated)` : result.text
    return { output, mutated: false, summary: t('aiSumAnalyzeMediaDone') }
  } catch {
    // Transport errors may contain filenames, endpoint details or credentials.
    return fail(signal?.aborted ? 'CANCELED' : 'media analysis failed')
  }
}
