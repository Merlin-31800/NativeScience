import { randomBytes } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import { atomicWriteFileWithPolicy } from '../utils/atomicWrite'

/**
 * Same-dir temp file + rename, so a crash mid-write can't truncate the target.
 * Rename-over-existing fails transiently on Windows under Defender/indexer
 * locks: retry with backoff, then fall back to an in-place write — losing
 * atomicity for that one save beats failing a save the previous plain
 * writeFileSync would have completed.
 */
export async function atomicWriteFile(filePath: string, data: Buffer): Promise<void> {
  await atomicWriteFileWithPolicy(filePath, data, {
    durable: false,
    fsyncDirectory: false,
    renameRetries: 4,
    renameRetryDelayMs: 50,
    fallbackToInPlace: true,
    tempPath: (target) =>
      join(dirname(target), `.${basename(target)}.${randomBytes(6).toString('hex')}.tmp`),
  })
}

/** 'PK\x03\x04' local-file-header check — cheap docx/zip sanity test. */
export function looksLikeZip(bytes: Buffer): boolean {
  return bytes.length >= 4 && bytes.readUInt32LE(0) === 0x04034b50
}