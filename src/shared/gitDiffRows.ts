import { diffLines, type DiffLine } from './remoteGit'

export interface ReviewLine extends DiffLine {
  index: number
  noNewline?: boolean
}

export interface DiffHunk {
  header: string
  lines: ReviewLine[]
}

// Reuse the protocol parser so that content beginning with '---' or '+++'
// is counted and numbered exactly as in the host and mobile previews.
export function readDiffHunks(patch: string): DiffHunk[] {
  const hunks: DiffHunk[] = []
  let current: DiffHunk | undefined
  for (const [index, line] of diffLines(patch.replace(/\r\n/g, '\n')).entries()) {
    if (line.type === 'hunk') {
      current = { header: line.text, lines: [] }
      hunks.push(current)
    } else if (line.type === 'meta') {
      const last = current?.lines.at(-1)
      if (last && line.text.startsWith('\\ ')) last.noNewline = true
    } else {
      current?.lines.push({ ...line, index })
    }
  }
  return hunks.filter(h => h.lines.length > 0)
}

export type SplitRow = [ReviewLine | undefined, ReviewLine | undefined]

// Pair runs of removed/added lines between two context anchors. Never pair
// across hunks or consume a context line to fill a missing side.
export function alignDiff(lines: ReviewLine[]): SplitRow[] {
  const rows: SplitRow[] = []
  let i = 0
  while (i < lines.length) {
    if (lines[i].type === 'context') {
      rows.push([lines[i], lines[i]])
      i++
      continue
    }
    const before: ReviewLine[] = []
    const after: ReviewLine[] = []
    while (i < lines.length && lines[i].type !== 'context') {
      const line = lines[i++]
      if (line.type === 'delete') before.push(line)
      if (line.type === 'add') after.push(line)
    }
    for (let offset = 0; offset < Math.max(before.length, after.length); offset++) {
      rows.push([before[offset], after[offset]])
    }
  }
  return rows
}
