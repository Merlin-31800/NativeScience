import { randomUUID } from 'node:crypto'
import { dirname, basename, join } from 'node:path'
import { open, rename as renameOrig, unlink } from 'node:fs/promises'

/** Strict replacement: never falls back to truncating the authoritative file in place. */
export async function replaceDurably(
  filePath: string,
  content: string,
  impl: { rename?: (from: string, to: string) => Promise<void> } = {}
): Promise<void> {
  const rename = impl.rename ?? renameOrig
  const temp = join(dirname(filePath), `.${basename(filePath)}.${randomUUID()}.tmp`)
  const handle = await open(temp, 'wx')
  try {
    await handle.writeFile(content, 'utf-8')
    await handle.sync()
  } catch (error) {
    await handle.close()
    await unlink(temp).catch(() => {})
    throw error
  }
  await handle.close()
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(temp, filePath)
        break
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(code ?? '') || attempt >= 4) throw error
        await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** attempt))
      }
    }
  } finally {
    await unlink(temp).catch(() => {})
  }
}
