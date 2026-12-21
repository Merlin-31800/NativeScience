/**
 * Batch J2AB (NEW-02) static regression guard.
 *
 * Cats renderer components must not hardcode user-visible Chinese text in JSX/strings/templates
 * and must not hand-roll `isZh ? '中文' : 'English'` branches. All UI copy goes through
 * `useCatsText()` (catalog: `src/renderer/src/i18n/cats.ts`); locale-dependent *data* (built-in
 * template names, avatar preset labels) comes from shared catalogs and is picked by locale index
 * inside the component.
 *
 * Scope: every `src/renderer/src/components/cats/**\/*.tsx` file (the four J2AB components plus
 * all other active Cats components). No whitelist is needed today: comments are ignored by the AST
 * scanner, and no component legitimately needs a CJK literal outside comments. If a future
 * component ever does, add a narrowly-scoped entry to ALLOWED_EXCEPTIONS with a reason.
 */
import { describe, expect, it } from 'vitest'
import ts from 'typescript'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const CATS_COMPONENTS_DIR = resolve(REPO_ROOT, 'src/renderer/src/components/cats')

/** CJK Unified Ideographs (+ Extension A / Compatibility Ideographs). */
const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/

export type UiTextViolationKind = 'cjk-string' | 'cjk-template' | 'cjk-jsx-text' | 'manual-isZh'

export interface UiTextViolation {
  file: string
  line: number
  kind: UiTextViolationKind
  snippet: string
}

interface AllowedException {
  file: string
  kind: UiTextViolationKind
  snippet: string
  reason: string
}

/**
 * Intentionally empty. Every legitimate Chinese string lives in `i18n/cats.ts` values (which are
 * not scanned here) or in `src/shared/catsTemplates.ts` data; source comments are allowed and
 * never visited by the AST scanner.
 */
const ALLOWED_EXCEPTIONS: readonly AllowedException[] = []

/**
 * AST-based scanner: comments (`//`, `/* *\/`, `{/* *\/}`) are never visited, so they may contain
 * Chinese. Any CJK text in a string literal, template literal chunk, or JSX text node is flagged.
 * Any identifier literally named `isZh` is flagged as a manual dual-language branch.
 */
export function scanCatsUiSource(fileName: string, source: string): UiTextViolation[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const violations: UiTextViolation[] = []
  const lineOf = (node: ts.Node) =>
    sf.getLineAndCharacterOfPosition(node.getStart(sf, false)).line + 1
  const record = (kind: UiTextViolationKind, node: ts.Node, raw: string) => {
    violations.push({
      file: fileName,
      line: lineOf(node),
      kind,
      snippet: raw.replace(/\s+/g, ' ').trim().slice(0, 80),
    })
  }

  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (CJK_RE.test(node.text)) record('cjk-string', node, node.text)
    } else if (
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      if (CJK_RE.test(node.text)) record('cjk-template', node, node.text)
    } else if (ts.isJsxText(node)) {
      if (CJK_RE.test(node.text)) record('cjk-jsx-text', node, node.text)
    }
    if (ts.isIdentifier(node) && node.text === 'isZh') {
      record('manual-isZh', node, node.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return violations
}

function listCatsTsxFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listCatsTsxFiles(full))
    else if (entry.isFile() && entry.name.endsWith('.tsx')) out.push(full)
  }
  return out.sort()
}

describe('J2AB (NEW-02): Cats components have no hardcoded Chinese UI text and no manual isZh', () => {
  it('scanner self-check: flags CJK in JSX text / string / template / JSX attribute and isZh, ignores comments', () => {
    const bad = `
      // 这是允许的中文注释
      /* 块注释也允许 */
      export function Demo() {
        const isZh = true
        const label = isZh ? '中文硬编码' : 'English'
        const tpl = \`共 \${label} 项\`
        return (
          <div title="中文属性">
            {/* JSX 注释允许 */}
            <span>直接写在 JSX 里的中文</span>
            {tpl}
          </div>
        )
      }
    `
    const violations = scanCatsUiSource('Demo.tsx', bad)
    const kinds = new Set(violations.map(v => v.kind))
    expect(kinds).toEqual(new Set(['manual-isZh', 'cjk-string', 'cjk-template', 'cjk-jsx-text']))
    // Comments never appear as violations.
    expect(violations.some(v => v.snippet.includes('允许'))).toBe(false)
    // Attribute string literal is caught as a string literal violation.
    expect(violations.some(v => v.kind === 'cjk-string' && v.snippet.includes('中文属性'))).toBe(true)
  })

  it('scanner self-check: clean localized component produces zero violations', () => {
    const good = `
      // 中文注释允许
      export function Good({ t }: { t: (k: string) => string }) {
        return <div title={t('Change avatar')}>{t('Name')}</div>
      }
    `
    expect(scanCatsUiSource('Good.tsx', good)).toEqual([])
  })

  it('scans every active cats component (.tsx) and finds zero CJK literals / manual isZh', () => {
    expect(existsSync(CATS_COMPONENTS_DIR)).toBe(true)
    const files = listCatsTsxFiles(CATS_COMPONENTS_DIR)
    expect(files.length).toBeGreaterThanOrEqual(12)

    const relFiles = files.map(f => relative(REPO_ROOT, f).replace(/\\/g, '/'))
    for (const required of [
      'src/renderer/src/components/cats/NewCatModal.tsx',
      'src/renderer/src/components/cats/CatsWorkbench.tsx',
      'src/renderer/src/components/cats/CatChatMessageRow.tsx',
      'src/renderer/src/components/cats/CatHandoffModal.tsx',
    ]) {
      expect(relFiles).toContain(required)
    }

    const allViolations: UiTextViolation[] = []
    for (const file of files) {
      const source = readFileSync(file, 'utf8')
      for (const v of scanCatsUiSource(file, source)) {
        allViolations.push({ ...v, file: relative(REPO_ROOT, file).replace(/\\/g, '/') })
      }
    }

    const unexpected = allViolations.filter(
      v =>
        !ALLOWED_EXCEPTIONS.some(
          e => e.file === v.file && e.kind === v.kind && e.snippet === v.snippet
        )
    )

    // Every exception must carry a non-empty reason (prevents silent allow-listing).
    for (const e of ALLOWED_EXCEPTIONS) expect(e.reason.trim().length).toBeGreaterThan(0)

    expect(
      unexpected.map(v => `${v.file}:${v.line} [${v.kind}] ${v.snippet}`)
    ).toEqual([])
  })

  it('the four J2AB components route their UI copy through useCatsText()', () => {
    for (const rel of [
      'src/renderer/src/components/cats/NewCatModal.tsx',
      'src/renderer/src/components/cats/CatsWorkbench.tsx',
      'src/renderer/src/components/cats/CatChatMessageRow.tsx',
      'src/renderer/src/components/cats/CatHandoffModal.tsx',
    ]) {
      const source = readFileSync(join(REPO_ROOT, rel), 'utf8')
      expect(source).toContain('useCatsText()')
      expect(source).not.toMatch(/\bisZh\b/)
    }
  })
})