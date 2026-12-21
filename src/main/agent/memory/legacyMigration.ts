import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { getProjectHash, getMemoryBaseDir } from './paths'
import { assertMemoryBoundary, atomicMemoryWrite, enqueueMemoryWrite } from './MemoryFileService'

/** Copy-only migration: the original hashed directory remains a recoverable backup. */
export async function migrateLegacyMemory(workspaceRoot: string, destination: string): Promise<void> {
  return enqueueMemoryWrite(path.join(destination, 'MEMORY.md'), () => migrate(workspaceRoot, destination))
}

async function migrate(workspaceRoot: string, destination: string): Promise<void> {
  const hash = getProjectHash(workspaceRoot)
  const source = path.join(getMemoryBaseDir(), 'projects', hash, 'memory')
  await assertMemoryBoundary(path.join(getMemoryBaseDir(), 'projects'), getMemoryBaseDir())
  await assertMemoryBoundary(source, path.join(getMemoryBaseDir(), 'projects'))
  if (path.resolve(source) === path.resolve(destination)) return
  const sourceStat = await fs.lstat(source).catch(() => null)
  if (!sourceStat?.isDirectory() || sourceStat.isSymbolicLink()) return
  const marker = path.join(destination, `.migration-${hash}`)
  if (await fs.stat(marker).catch(() => null)) return
  await fs.mkdir(destination, { recursive: true, mode: 0o700 })
  const names: string[] = []
  const scan = async (dir: string, prefix = ''): Promise<void> => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name
      const full = path.join(dir, entry.name)
      await assertMemoryBoundary(full, source)
      if (entry.isDirectory()) await scan(full, relative)
      else if (entry.isFile()) names.push(relative)
    }
  }
  await scan(source)
  const remap = new Map<string, string>()
  for (const name of names.filter(name => name !== 'MEMORY.md')) {
    const target = path.join(destination, name)
    await assertMemoryBoundary(target, destination)
    const raw = await fs.readFile(path.join(source, name))
    const existing = await fs.readFile(target).catch(() => null)
    remap.set(name, existing && !existing.equals(raw) ? path.join('legacy', hash, name).replace(/\\/g, '/') : name)
  }
  const rewriteLinks = (text: string, sourceName = 'MEMORY.md', targetName = 'MEMORY.md'): string => text.replace(/\]\(([^)]+)\)/g, (whole, link: string) => {
    const [href, anchor] = link.split('#')
    const originalTarget = path.posix.normalize(path.posix.join(path.posix.dirname(sourceName), href.replace(/\\/g, '/')))
    const mapped = remap.get(originalTarget)
    const relative = mapped && path.posix.relative(path.posix.dirname(targetName), mapped)
    return relative ? `](${relative}${anchor ? `#${anchor}` : ''})` : whole
  })
  for (const name of names.filter(name => name !== 'MEMORY.md')) {
    const target = path.join(destination, remap.get(name)!)
    await assertMemoryBoundary(target, destination)
    await fs.mkdir(path.dirname(target), { recursive: true })
    await assertMemoryBoundary(path.dirname(target), destination)
    const raw = await fs.readFile(path.join(source, name), 'utf8')
    if (!(await fs.stat(target).catch(() => null))) await atomicMemoryWrite(target, rewriteLinks(raw, name, remap.get(name)!))
  }
  const legacyIndex = await fs.readFile(path.join(source, 'MEMORY.md'), 'utf8').catch(() => '')
  if (legacyIndex) {
    const indexPath = path.join(destination, 'MEMORY.md')
    await assertMemoryBoundary(indexPath, destination)
    const current = await fs.readFile(indexPath, 'utf8').catch(() => '')
    const imported = rewriteLinks(legacyIndex)
    if (!current.includes(imported)) await atomicMemoryWrite(indexPath, current ? `${current.trimEnd()}\n\n${imported}` : imported)
  }
  await atomicMemoryWrite(marker, `Legacy source retained unchanged: ${source}\n`)
}
