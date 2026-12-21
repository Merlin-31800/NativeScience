import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { normalizeKeyPath, samePath } from '../../src/shared/paths'
import { resolvePathBoundary, resolveWithinWorkspace, type PathBoundaryPolicy } from '../../src/main/utils/workspacePath'
import { legacyPathKey, pathKey } from '../../src/main/workspaces/routing'
import { WorkspaceRegistry } from '../../src/main/workspaces/WorkspaceRegistry'

interface KeyCase {
  name: string
  input: string
  expected: string
}
interface SamePathCase {
  name: string
  a: string
  b: string
  expected: boolean
}
interface BoundaryCase {
  name: string
  platform?: 'win32' | 'posix'
  base: string
  target: string
  policy: PathBoundaryPolicy
  expect: 'allow' | 'deny'
  expectedPath?: string
  expectedExisted?: boolean
  reason?: string
}
interface Fixture {
  version: number
  keyCases: KeyCase[]
  samePathCases: SamePathCase[]
  boundaryCases: BoundaryCase[]
}

const fixture = JSON.parse(
  readFileSync(new URL('../fixtures/pathIdentityCases.json', import.meta.url), 'utf8')
) as Fixture

const hostFamily = process.platform === 'win32' ? 'win32' : 'posix'

describe('J2I path identity fixtures (normalizeKeyPath / samePath)', () => {
  it('fixture declares versioned contract', () => {
    expect(fixture.version).toBe(1)
    expect(fixture.keyCases.length).toBeGreaterThan(0)
    expect(fixture.boundaryCases.length).toBeGreaterThan(0)
  })

  for (const c of fixture.keyCases) {
    it(`key: ${c.name}`, () => {
      expect(normalizeKeyPath(c.input)).toBe(c.expected)
    })
  }

  for (const c of fixture.samePathCases) {
    it(`samePath: ${c.name}`, () => {
      expect(samePath(c.a, c.b)).toBe(c.expected)
    })
  }
})

describe('J2I workspace boundary fixtures (resolvePathBoundary)', () => {
  let tmpDir = ''

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'nexus-j2i-'))
    await mkdir(path.join(tmpDir, 'workspace'), { recursive: true })
  })

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true })
  })

  const expand = (s: string) => s.replaceAll('${TMP}', tmpDir)

  for (const c of fixture.boundaryCases.filter(c => !c.platform || c.platform === hostFamily)) {
    it(`boundary: ${c.name}`, () => {
      const base = expand(c.base)
      const target = expand(c.target)
      const result = resolvePathBoundary(base, target, c.policy)
      if (c.expect === 'allow') {
        expect(result.ok).toBe(true)
        if (result.ok) {
          if (c.expectedPath) expect(path.resolve(result.path)).toBe(path.resolve(expand(c.expectedPath)))
          if (c.expectedExisted !== undefined) expect(result.existed).toBe(c.expectedExisted)
        }
      } else {
        expect(result.ok).toBe(false)
        if (!result.ok && c.reason) expect(result.reason).toBe(c.reason)
      }
    })
  }

  it('parent-fallback rejects a non-existent target under an escaping directory symlink', async () => {
    const ws = path.join(tmpDir, 'ws')
    const outside = path.join(tmpDir, 'outside')
    await mkdir(ws)
    await mkdir(outside)
    await symlink(outside, path.join(ws, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
    const result = resolvePathBoundary(ws, 'link/new/file.txt', {
      rejectUnc: true,
      allowRoot: false,
      trim: false,
      realpath: 'parent-fallback'
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe('escape')
  })

  it('parent-fallback fails closed for an existing-but-unresolvable link (dangling symlink)', async () => {
    const ws = path.join(tmpDir, 'ws')
    await mkdir(ws)
    const link = path.join(ws, 'dangling.txt')
    try {
      await symlink(path.join(tmpDir, 'missing-target.txt'), link, 'file')
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? ''
      if (['EPERM', 'EBADF', 'EINVAL', 'ENOSYS', 'UNKNOWN'].includes(code)) return // host cannot create dangling file symlinks
      throw error
    }
    const result = resolvePathBoundary(ws, 'dangling.txt', {
      rejectUnc: true,
      allowRoot: false,
      trim: false,
      realpath: 'parent-fallback'
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe('io_error')
  })

  it('resolveWithinWorkspace inherits NUL rejection and lexical-only policy', () => {
    expect(resolveWithinWorkspace('bad\u0000name.txt', tmpDir)).toBeNull()
    expect(resolveWithinWorkspace('ok.txt', tmpDir)).toBe(path.resolve(tmpDir, 'ok.txt'))
  })
})

describe('J2I pathKey adapter and persisted workspace hash compatibility', () => {
  let tmpDir = ''

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'nexus-j2i-key-'))
  })

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('pathKey resolves first and then follows shared normalizeKeyPath semantics', () => {
    const absolute = path.join(tmpDir, 'Sub')
    expect(pathKey(absolute + path.sep)).toBe(normalizeKeyPath(path.resolve(absolute + path.sep)))
    expect(pathKey(absolute)).toBe(normalizeKeyPath(absolute))
    expect(pathKey('')).toBe('')
    expect(pathKey('   ')).toBe('')
    expect(pathKey('bad\u0000key')).toBe('')
    if (process.platform === 'win32') {
      expect(pathKey('D:\\Repo\\')).toBe('d:/repo')
      expect(pathKey('file:///D:/Repo/')).toBe('d:/repo')
      expect(pathKey('\\\\wsl$\\Ubuntu\\Home\\A.Txt')).toBe('//wsl$/Ubuntu/Home/A.Txt')
    } else {
      expect(pathKey('/Work/Repo/')).toBe('/work/repo')
    }
  })

  it('workspace request replay dual-reads pre-J2I legacy request hashes without rewriting storage', async () => {
    const dataDir = path.join(tmpDir, 'data')
    const root = path.join(tmpDir, 'repo')
    await mkdir(root)
    const registry = new WorkspaceRegistry(dataDir)
    const project = await registry.ensureProject(root)
    const input = { projectId: project.id, name: 'Legacy', requestId: 'legacy-request' }
    const created = await registry.createWorkspace(input)

    const catalogFile = path.join(dataDir, 'workspace-catalog.json')
    const stored = JSON.parse(await readFile(catalogFile, 'utf8')) as {
      requestHashes: Record<string, string>
    }
    const digestFor = (key: string) =>
      createHash('sha256')
        .update(JSON.stringify([project.id, key, 'Legacy', 'local', undefined]))
        .digest('hex')
    const newDigest = digestFor(pathKey(root))
    const legacyDigest = digestFor(legacyPathKey(root))
    expect(stored.requestHashes[created.id]).toBe(newDigest)

    stored.requestHashes[created.id] = legacyDigest
    await writeFile(catalogFile, JSON.stringify(stored, null, 2), 'utf8')

    const replayed = await new WorkspaceRegistry(dataDir).createWorkspace(input)
    expect(replayed.id).toBe(created.id)
    expect(replayed).toEqual(created)
    await expect(
      new WorkspaceRegistry(dataDir).createWorkspace({ ...input, name: 'Conflict' })
    ).rejects.toThrow('Workspace request conflict')
    const afterReplay = JSON.parse(await readFile(catalogFile, 'utf8')) as {
      requestHashes: Record<string, string>
    }
    expect(afterReplay.requestHashes[created.id]).toBe(legacyDigest)
  })
})