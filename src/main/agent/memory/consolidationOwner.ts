import * as fs from 'node:fs'
import * as path from 'node:path'
import { randomUUID } from 'node:crypto'
import { assertMemoryBoundary } from './MemoryFileService'

/** Ephemeral OS-level owner; .consolidate-lock remains the reference's mtime watermark. */
export async function acquireConsolidationOwner(memoryDir: string): Promise<(() => void) | null> {
  const ownerDir = path.join(memoryDir, '.consolidate-owner')
  const ownerPath = path.join(ownerDir, 'owner')
  await assertMemoryBoundary(ownerDir, memoryDir)
  await assertMemoryBoundary(ownerPath, memoryDir)
  try { fs.mkdirSync(ownerDir, { mode: 0o700 }) } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    let owner: string, age: number
    try {
      owner = fs.readFileSync(ownerPath, 'utf8')
      age = Date.now() - fs.statSync(ownerDir).mtimeMs
    } catch {
      // A creator between mkdir and owner write is actively acquiring; fail closed.
      return null
    }
    const pid = Number.parseInt(owner, 10)
    if (!Number.isFinite(pid) || pid <= 0) return null
    if (age < 60 * 60 * 1000) {
      try { process.kill(pid, 0); return null } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return null
      }
    }
    try {
      if (fs.readFileSync(ownerPath, 'utf8') !== owner) return null
      fs.unlinkSync(ownerPath)
      fs.rmdirSync(ownerDir)
      fs.mkdirSync(ownerDir, { mode: 0o700 })
    } catch { return null }
  }
  const token = `${process.pid}:${randomUUID()}`
  try { fs.writeFileSync(ownerPath, token, { flag: 'wx', mode: 0o600 }) } catch (error) {
    try { fs.rmdirSync(ownerDir) } catch {}
    throw error
  }
  return () => {
    try {
      if (fs.readFileSync(ownerPath, 'utf8') !== token) return
      fs.unlinkSync(ownerPath)
      fs.rmdirSync(ownerDir)
    } catch {}
  }
}
