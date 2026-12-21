/**
 * DEFLATE compression is CPU-heavy: run the zip splice in the main process so
 * saving a large document never freezes the renderer (typing keeps working).
 * Native Science DW-001, 2026-12-20. Use local serialization only in a host
 * without the bridge. Preserve an explicit refusal from the engine.
 */
import {
  saveDocx,
  type ParsedDocFull,
  type SaveBlock,
  type SaveOptions,
} from '@genoffice/docx-engine'

export async function zipDocxBytes(
  parsed: ParsedDocFull,
  finalBlocks: SaveBlock[],
  options: SaveOptions,
): Promise<Uint8Array> {
  const bridge = (
    window as unknown as {
      desktop?: {
        zipSave?: (payload: {
          parsed: unknown
          finalBlocks: unknown[]
          options?: unknown
        }) => Promise<{ ok: boolean; data?: ArrayBuffer; error?: string }>
      }
    }
  ).desktop
  if (bridge?.zipSave) {
    const res = await bridge.zipSave({ parsed, finalBlocks, options })
    if (res.ok && res.data) return new Uint8Array(res.data)
    throw new Error(res.error ?? 'docs:zip-save failed')
  }
  return saveDocx(parsed, finalBlocks, options)
}
