import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  MEMORY_TYPES as CANONICAL_MEMORY_TYPES,
  parseMemoryFile,
  parseMemoryType as canonicalParseMemoryType,
} from '../../src/main/agent/memory/types'
import {
  MEMORY_TYPES as RE_EXPORTED_MEMORY_TYPES,
  parseMemoryType as promptParseMemoryType,
} from '../../src/main/agent/memory/memoryPromptSections'
import { MemoryFileService } from '../../src/main/agent/memory/MemoryFileService'
import { sanitizeProjectPath } from '../../src/main/agent/memory/paths'

describe('memory type parsing unification (F12)', () => {
  it('re-exports the canonical taxonomy and parser from memoryPromptSections', () => {
    expect(RE_EXPORTED_MEMORY_TYPES).toBe(CANONICAL_MEMORY_TYPES)
    expect(promptParseMemoryType).toBe(canonicalParseMemoryType)
  })

  it('parses type values case-insensitively across both call paths', () => {
    const variants = ['user', 'User', 'USER', 'uSeR']
    for (const raw of variants) {
      expect(canonicalParseMemoryType(raw)).toBe('user')
      expect(promptParseMemoryType(raw)).toBe('user')
    }
    expect(canonicalParseMemoryType('Feedback')).toBe('feedback')
    expect(promptParseMemoryType('PROJECT')).toBe('project')
    expect(canonicalParseMemoryType('Reference')).toBe('reference')
    expect(promptParseMemoryType('unknown')).toBeUndefined()
    expect(canonicalParseMemoryType(undefined)).toBeUndefined()
  })

  it('uses the same case-insensitive parse in frontmatter parsing', () => {
    const raw = '---\nname: Upper\ndescription: x\ntype: User\n---\nbody'
    expect(parseMemoryFile(raw, 'upper.md').type).toBe('user')
    expect(parseMemoryFile('---\nname: Missing\ntype: Nope\n---\nbody', 'missing.md').type).toBe('project')
    expect(parseMemoryFile('---\nname: NoType\n---\nbody', 'none.md').type).toBe('project')
  })

  describe('MemoryFileService.files', () => {
    let root: string
    let service: MemoryFileService
    let projectId: string

    beforeEach(async () => {
      root = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-memory-type-case-'))
      projectId = sanitizeProjectPath(root)
      service = new MemoryFileService({ cwd: root, configDir: path.join(root, 'config') })
    })

    afterEach(async () => {
      await fs.rm(root, { recursive: true, force: true })
    })

    it('lists type: User/USER/user consistently with types.parseMemoryType', async () => {
      const fixtures: Array<{ path: string; typeLine: string }> = [
        { path: 'topics/capitalized.md', typeLine: 'User' },
        { path: 'topics/upper.md', typeLine: 'USER' },
        { path: 'topics/lower.md', typeLine: 'user' },
        { path: 'topics/reference-case.md', typeLine: 'Reference' },
        { path: 'topics/unknown.md', typeLine: 'Unknown' },
      ]
      for (const fixture of fixtures) {
        await service.write({
          projectId,
          path: fixture.path,
          content: `---\nname: ${fixture.path}\ndescription: fixture\ntype: ${fixture.typeLine}\n---\ncontent`,
        })
      }
      await service.write({ projectId, path: 'MEMORY.md', content: '- [index](topics/lower.md)' })

      const files = await service.files(projectId)
      const byPath = new Map(files.map(file => [file.path, file]))

      for (const fixture of fixtures) {
        const listedType = byPath.get(fixture.path)?.type
        expect(listedType).toBe(canonicalParseMemoryType(fixture.typeLine))
        expect(listedType).toBe(promptParseMemoryType(fixture.typeLine))
      }
      expect(byPath.get('topics/capitalized.md')?.type).toBe('user')
      expect(byPath.get('topics/upper.md')?.type).toBe('user')
      expect(byPath.get('topics/lower.md')?.type).toBe('user')
      expect(byPath.get('topics/reference-case.md')?.type).toBe('reference')
      expect(byPath.get('topics/unknown.md')?.type).toBeUndefined()
      expect(byPath.get('MEMORY.md')?.type).toBeUndefined()
    })
  })
})