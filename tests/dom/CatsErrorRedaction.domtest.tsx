// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

function readRepoFile(relativePath: string): string {
  return readFileSync(resolve(process.cwd(), relativePath), 'utf8')
}

const COMPONENT_ROOT = 'src/renderer/src/components/'
const CATS_COMPONENTS = [
  'CatsWorkbench.tsx',
  'CatGroupHomeChat.tsx',
  'CatHomeActivityPanel.tsx',
  'CatHomeChat.tsx',
  'CatToolPolicyPanel.tsx',
  'CatRightSidebar.tsx',
  'FeishuOnboardingModal.tsx',
]

describe('Cats error formatting static redaction contract', () => {
  it('all seven Cats components route through the shared formatCatsError helper with no local status-dispatch copy', () => {
    for (const file of CATS_COMPONENTS) {
      const source = readRepoFile(`${COMPONENT_ROOT}cats/${file}`)
      expect(source, `${file} imports shared helper`).toContain("from './errors'")
      expect(source, `${file} uses shared helper`).toContain('formatCatsError')
      expect(source, `${file} has no local describe helper`).not.toMatch(
        /function\s+(?:describeError|describeChatError|describeGroupError|describeRedactedError)\s*\(/
      )
      expect(source, `${file} has no local 401 branch`).not.toMatch(
        /\.status\s*===\s*401/
      )
    }
  })

  it('Sidebar Cats actions use the shared helper and never concatenate raw Error.message', () => {
    const source = readRepoFile(`${COMPONENT_ROOT}Sidebar.tsx`)
    expect(source).toContain("formatCatsError as formatCatsErrorShared")
    expect(source).toContain("from './cats/errors'")
    expect(source).toContain('formatCatsErrorShared(error, catsText)')
    expect(source).not.toMatch(/function\s+formatCatsError\s*\(/)
    expect(source).not.toMatch(/\berr(?:or)?\.message\b/)
    const calls = source.match(/\$\{formatCatsError\(/g) ?? []
    expect(calls.length).toBeGreaterThanOrEqual(7)
  })

  it('CatRightSidebar uses useCatsText + shared helper and never concatenates raw Error.message', () => {
    const source = readRepoFile(`${COMPONENT_ROOT}cats/CatRightSidebar.tsx`)
    expect(source).toContain("import { formatCatsError } from './errors'")
    expect(source).toContain('useCatsText()')
    expect(source).toContain('formatCatsError(err, t)')
    expect(source).not.toMatch(/function\s+describeError\s*\(/)
    expect(source).not.toMatch(/\berr\.message\b/)
  })

  it('FeishuOnboardingModal uses useCatsText + shared helper and never concatenates raw Error.message', () => {
    const source = readRepoFile(`${COMPONENT_ROOT}cats/FeishuOnboardingModal.tsx`)
    expect(source).toContain("import { formatCatsError } from './errors'")
    expect(source).toContain('useCatsText()')
    expect(source).toContain('formatCatsError(err, t)')
    expect(source).not.toMatch(/function\s+describeError\s*\(/)
    expect(source).not.toMatch(/\berr\.message\b/)
  })
})