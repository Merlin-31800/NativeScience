import { emptyLayout, scanLimit } from '../../shared/wordPdfLayout'

// Measure the reopened Word preview, not extracted PDF text. Each page can include
// a hidden clone of adjacent pages. Ignore rows outside the active vertical slice,
// the UI page counter, running headers/footers, watermarks and the markup gutter.
export function inspectWordPreview(pages: HTMLElement[]) {
  const layout = emptyLayout()
  const deadline = performance.now() + 1000
  let budget = 25000
  const range = document.createRange()
  for (const page of pages.slice(0, scanLimit)) {
    if (performance.now() >= deadline) break
    const sheet = page.querySelector<HTMLElement>('.pv-sheet')
    const paper = page.getBoundingClientRect()
    if (!sheet || !paper.width || !paper.height) break
    let ink = false,
      overflow = false,
      missing = false
    const tolerance = 2
    for (const box of sheet.querySelectorAll<HTMLElement>('.pv-clip,.pv-footnotes,.pv-endnotes')) {
      const clip = box.getBoundingClientRect()
      const top = Math.max(clip.top, paper.top)
      const bottom = Math.min(clip.bottom, paper.bottom)
      if (bottom <= top) continue
      const measure = (r: DOMRect) => {
        // Clipping at the end of a page is expected for a continued paragraph.
        if (!r.width || !r.height || r.bottom <= top || r.top >= bottom) return
        if (
          r.left < paper.left - tolerance ||
          r.right > paper.right + tolerance ||
          (r.top < paper.top - tolerance && clip.top < paper.top - tolerance) ||
          (r.bottom > paper.bottom + tolerance && clip.bottom > paper.bottom + tolerance)
        )
          overflow = true
        if (r.right > paper.left && r.left < paper.right) ink = true
      }
      const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT)
      for (let el = walker.nextNode(); el; el = walker.nextNode()) {
        if (--budget < 0 || (budget % 64 === 0 && performance.now() >= deadline)) return layout
        if (el instanceof Text) {
          if (
            !el.data.trim() ||
            !el.parentElement ||
            getComputedStyle(el.parentElement).visibility !== 'visible'
          )
            continue
          range.selectNodeContents(el)
          for (const rect of range.getClientRects()) measure(rect)
        } else if (el instanceof Element && el.matches('img,svg,canvas,math,hr,table')) {
          if (getComputedStyle(el).visibility !== 'visible') continue
          const rect = el.getBoundingClientRect()
          if (
            el instanceof HTMLImageElement &&
            rect.top < bottom &&
            rect.bottom >= top &&
            (!el.naturalWidth || !el.naturalHeight || !rect.width || !rect.height)
          )
            missing = true
          measure(rect)
        }
      }
    }
    const number = ++layout.checkedPages
    if (!ink) layout.possibleBlankBody.push(number)
    if (overflow) layout.possiblePaperOverflow.push(number)
    if (missing) layout.possibleMissingImage.push(number)
  }
  return layout
}
