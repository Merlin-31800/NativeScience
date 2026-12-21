// Only page numbers from a bounded preview scan may cross the document boundary.
// Empty lists never imply a visual sign-off, especially when checkedPages < pages.
export const scanLimit = 200
export type WordPdfLayout = {
  checkedPages: number
  possibleBlankBody: number[]
  possiblePaperOverflow: number[]
  possibleMissingImage: number[]
}

export function emptyLayout(): WordPdfLayout {
  return {
    checkedPages: 0,
    possibleBlankBody: [],
    possiblePaperOverflow: [],
    possibleMissingImage: [],
  }
}

// Project explicitly at both the renderer->main and host->tool boundaries.
// A malformed optional probe must not prevent exporting an otherwise valid PDF.
export function projectLayout(raw: unknown, pages: number): WordPdfLayout {
  if (!raw || typeof raw !== 'object') return emptyLayout()
  const { checkedPages, possibleBlankBody, possiblePaperOverflow, possibleMissingImage } =
    raw as WordPdfLayout
  if (
    !Number.isSafeInteger(checkedPages) ||
    checkedPages < 0 ||
    checkedPages > Math.min(pages, scanLimit)
  )
    return emptyLayout()
  const lists: number[][] = []
  for (const items of [possibleBlankBody, possiblePaperOverflow, possibleMissingImage]) {
    if (!Array.isArray(items) || items.length > checkedPages) return emptyLayout()
    const copy: number[] = []
    for (const page of items) {
      if (!Number.isSafeInteger(page) || page <= (copy.at(-1) ?? 0) || page > checkedPages)
        return emptyLayout()
      copy.push(page)
    }
    lists.push(copy)
  }
  return {
    checkedPages,
    possibleBlankBody: lists[0],
    possiblePaperOverflow: lists[1],
    possibleMissingImage: lists[2],
  }
}
