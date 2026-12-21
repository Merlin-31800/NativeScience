// GenOffice Docs 0688a850 (Apache-2.0, Copyright 2026 Mainfunc, Inc.)
// OS/2 xAvgCharWidth / unitsPerEm from packages/font-metrics/word-faces.json.
// Keep the common Word Latin slots here. An unresolved or East Asian face
// retains the 1/4 em seam rather than guessing from browser glyph widths.
const averageWidth = new Map<string, number>([
  ['arial', 0.4414],
  ['arial narrow', 0.3618],
  ['aptos', 0.5605],
  ['aptos display', 0.5669],
  ['calibri', 0.521],
  ['calibri light', 0.52],
  ['cambria', 0.6152],
  ['cambria math', 0.6152],
  ['consolas', 0.5498],
  ['candara', 0.5215],
  ['garamond', 0.3872],
  ['segoe ui', 0.5386],
  ['times new roman', 0.4009],
  ['tahoma', 0.4443],
  ['verdana', 0.5083],
  ['book antiqua', 0.4453],
  ['trebuchet ms', 0.4814],
  ['franklin gothic medium', 0.4287],
  ['century gothic', 0.4858],
  ['century', 0.4644],
  ['comic sans ms', 0.4951],
  ['corbel', 0.5293],
  ['constantia', 0.542],
  ['bahnschrift', 0.5708],
  ['palatino linotype', 0.4453],
  ['lato', 0.554],
])

/** Latin to East Asian takes half of the Latin face's average character
 * width, in units of the 1/8 em pad. The opposite direction stays 2. */
export function latinPadScale(face: string | null | undefined): number {
  return Math.round((averageWidth.get(face?.trim().toLowerCase() ?? '') ?? 0.5) * 4000) / 1000
}

export const isSongFace = (face?: string | null): boolean =>
  !!face && /^(simsun|宋体)$/i.test(face)
