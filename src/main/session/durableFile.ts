import { atomicWriteFileWithPolicy } from '../utils/atomicWrite'

/** Strict replacement: never falls back to truncating the authoritative file in place. */
export async function replaceDurably(
  filePath: string,
  content: string,
  impl: { rename?: (from: string, to: string) => Promise<void> } = {}
): Promise<void> {
  await atomicWriteFileWithPolicy(filePath, content, {
    durable: true,
    fsyncDirectory: true,
    renameRetries: 4,
    renameRetryDelayMs: 50,
    fallbackToInPlace: false,
    ...(impl.rename ? { rename: impl.rename } : {}),
  })
}