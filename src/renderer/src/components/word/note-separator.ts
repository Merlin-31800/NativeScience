// GenOffice 0688a850. Copyright 2026 Mainfunc, Inc. Apache-2.0.
// Keep the measurements with their own pane; two documents can have different grids.
import type { SectionSettings } from '@genoffice/docx-engine'
import { FOOTNOTE_SEPARATOR_H, noteLineHeightPx, type NoteStyleOpts } from './line-metrics'

export const defaultRow = { height: FOOTNOTE_SEPARATOR_H, rule: 11 }
export type SeparatorRow = typeof defaultRow

export function separatorRow(
  grid: SectionSettings['docGrid'],
  style?: NoteStyleOpts,
): SeparatorRow {
  if (!style) return defaultRow
  const line = noteLineHeightPx(grid, style)
  const before = (style.spaceBeforeTwips ?? 0) / 15
  return {
    height: line + before + (style.spaceAfterTwips ?? 0) / 15,
    rule: Math.round(before + line * 0.56),
  }
}
