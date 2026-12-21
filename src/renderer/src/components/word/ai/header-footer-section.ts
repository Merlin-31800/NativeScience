import type { SectionInfo } from '@genoffice/docx-engine'

/** GenOffice targets the first header and last footer. Explicit section is local. */
export function resolveHfSection(
  sections: readonly SectionInfo[],
  kind: 'header' | 'footer',
  view: 'default' | 'first' | 'even',
  section?: number,
): { index: number } | { error: string } {
  const index = section ?? (kind === 'header' ? 0 : sections.length - 1)
  const target = sections[index]
  if (!target) return { error: 'No such section. Read the section list before editing.' }
  if (target.pendingBreak) return { error: 'Save and reopen the new section break first.' }
  if (view === 'first' && index < sections.length - 1 && !target.titlePg) {
    return { error: 'Set titlePg:true on the target section with set_page_setup first.' }
  }
  // Rewriting a shared part would also change another explicitly linked section.
  // Missing refs, by contrast, inherit from the preceding section as in Word.
  const key = kind === 'header' ? 'headerRefs' : 'footerRefs'
  const id = target[key][view]
  if (
    id &&
    sections.some((s, i) =>
      Object.entries(s[key]).some(
        ([variant, ref]) => ref === id && (i !== index || variant !== view),
      ),
    )
  )
    return { error: 'Shared header/footer part. Unlink it before editing.' }
  return { index }
}
