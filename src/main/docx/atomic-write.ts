// Native Science DW-001 · 2026-12-19. No in-place fallback.
import { randomUUID, createHash } from 'node:crypto'
import { open, rename, unlink, lstat, realpath, link, access, constants } from 'node:fs/promises'
import { dirname, join, resolve, parse, relative, isAbsolute } from 'node:path'
import { commitWindows } from './windows-commit'

export function fail(code: string): never {
  throw Object.assign(new Error(code), { code })
}
export const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
export const key = (path: string) =>
  process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path)
const id = (s: { dev: bigint; ino: bigint }) => s.dev + '-' + s.ino
export function within(root: string, file: string) {
  const tail = relative(root, file)
  return tail !== '' && !isAbsolute(tail) && !/^\.\.(?:[\\/]|$)/.test(tail)
}
export async function parentId(file: string) {
  if (
    !isAbsolute(file) ||
    file.includes('\0') ||
    file.startsWith('\\\\') ||
    file.startsWith('//') ||
    /[:*?"<>|]|[ .](?:[\\/]|$)|(?:^|[\\/])(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|[\\/]|$)/i.test(
      file.slice(parse(file).root.length),
    )
  )
    fail('GRANT_DENIED')
  const dir = dirname(resolve(file))
  if (key(dir) !== key(await realpath(dir))) fail('GRANT_DENIED')
  const stat = await lstat(dir, { bigint: true })
  if (!stat.isDirectory() || stat.isSymbolicLink()) fail('GRANT_DENIED')
  return id(stat)
}
export type Version = { parent: string; fileId: string; hash: string }
export type Disk = Version & { bytes: Buffer; readOnly: boolean }
export async function disk(file: string): Promise<Disk | null> {
  const parent = await parentId(file)
  const st = await lstat(file, { bigint: true }).catch((e) =>
    e.code === 'ENOENT' ? null : Promise.reject(e),
  )
  if (!st) return null
  if (!st.isFile() || st.nlink !== 1n || key(await realpath(file)) !== key(file))
    fail('GRANT_DENIED')
  if (st.size > 512n * 1024n * 1024n) fail('CORRUPT_PACKAGE')
  const handle = await open(file, 'r')
  try {
    if (id(await handle.stat({ bigint: true })) !== id(st)) fail('EXTERNAL_MODIFIED')
    const bytes = await handle.readFile()
    if (id(await lstat(file, { bigint: true })) !== id(st) || parent !== (await parentId(file)))
      fail('EXTERNAL_MODIFIED')
    const readOnly =
      !(Number(st.mode) & 0o222) ||
      !(await access(file, constants.W_OK).then(
        () => true,
        () => false,
      ))
    return { parent, fileId: id(st), hash: digest(bytes), bytes, readOnly }
  } finally {
    await handle.close()
  }
}
export const version = (s: Disk): Version => ({ fileId: s.fileId, hash: s.hash, parent: s.parent })
export function assertVersion(old: Version | null, current: Disk | null) {
  if (
    old
      ? !current ||
        current.fileId !== old.fileId ||
        current.hash !== old.hash ||
        current.parent !== old.parent
      : current !== null
  )
    fail(old ? 'EXTERNAL_MODIFIED' : 'TARGET_EXISTS')
}

async function staged<T>(
  file: string,
  data: Buffer,
  run: (tmp: string, tmpId: string) => Promise<T>,
) {
  const tmp = join(dirname(file), '.dw-' + randomUUID() + '.tmp')
  const handle = await open(tmp, 'wx', 0o600)
  let tmpId = ''
  try {
    try {
      tmpId = id(await handle.stat({ bigint: true }))
      await handle.writeFile(data)
      await handle.sync()
    } finally {
      await handle.close()
    }
    return await run(tmp, tmpId)
  } finally {
    const stat = await lstat(tmp, { bigint: true }).catch(() => null)
    if (stat && id(stat) === tmpId) await unlink(tmp).catch(() => {})
  }
}

export async function replaceVerified(
  file: string,
  data: Buffer,
  base: Version | null,
  parent: string,
  guard: () => void,
  committing?: () => void,
) {
  const hash = digest(data)
  if ((await parentId(file)) !== parent) fail('EXTERNAL_MODIFIED')
  return staged(file, data, async (tmp, tmpId) => {
    const check = await disk(tmp)
    if (!check || check.hash !== hash || check.fileId !== tmpId || check.parent !== parent)
      fail('IO_FAILED')
    const current = await disk(file)
    assertVersion(base, current)
    if (current?.readOnly) fail('PROTECTED')
    if ((await parentId(file)) !== parent) fail('EXTERNAL_MODIFIED')
    guard()
    if (process.platform === 'win32') {
      await commitWindows(
        {
          dir: dirname(file),
          parent,
          tmp,
          tmpId,
          hash,
          target: file,
          oldId: base?.fileId,
          oldHash: base?.hash,
        },
        () => {
          guard()
          committing?.()
        },
      )
    } else if (!base) {
      committing?.()
      await link(tmp, file)
      await unlink(tmp).catch(() => fail('OUTCOME_UNKNOWN'))
    } else fail('UNSAFE_REPLACEMENT')
    const landed = await disk(file).catch(() => null)
    if (!landed || landed.fileId !== tmpId || landed.hash !== hash || landed.parent !== parent)
      fail('OUTCOME_UNKNOWN')
    return version(landed)
  })
}

export async function atomicWriteFile(filePath: string, data: Buffer): Promise<void> {
  if (/\.docx$/i.test(filePath)) fail('GRANT_DENIED')
  await staged(filePath, data, async (tmp) => {
    for (let n = 0; ; n++) {
      try {
        return await rename(tmp, filePath)
      } catch (e) {
        if (
          n >= 4 ||
          !['EBUSY', 'EPERM', 'EACCES'].includes((e as NodeJS.ErrnoException).code ?? '')
        )
          throw e
        await new Promise((r) => setTimeout(r, 50 * 2 ** n))
      }
    }
  })
}
export function looksLikeZip(bytes: Buffer): boolean {
  return bytes.length >= 4 && bytes.readUInt32LE(0) === 0x04034b50
}
