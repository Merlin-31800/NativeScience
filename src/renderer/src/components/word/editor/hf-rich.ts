/**
 * HF rich-text command layer (Word 对齐:页眉页脚富文本编辑)。
 * 编辑面是普通 contenteditable:Ribbon 的格式命令经本模块路由到聚焦的
 * `.page-hf-edit-surface`(document.execCommand,styleWithCSS);提交时由
 * hfRunsFromSurface 把带样式的 DOM 解析回 Run[](与 surface 基准样式的
 * 差异才写入),经 applyHfRich 保留段属性构造新的部件值。
 * 未产生任何样式差异时 applyHfRich 回落 applyHfText(纯文本旧行为)。
 */
import type { Editor } from '@tiptap/core'
import type { HeaderFooter, HfParagraph, Run } from '@genoffice/docx-engine'
import { applyHfText, hfParasOf } from './hf-text'

/** the header/footer editing surface commands act on (focused, else the active one) */
export function activeHfSurface(): HTMLElement | null {
  const el = document.activeElement
  if (el instanceof HTMLElement && el.classList.contains('page-hf-edit-surface')) return el
  return document.querySelector<HTMLElement>('.page-hf-editing .page-hf-edit-surface')
}

/** enable CSS-styled execCommand output (spans with inline styles, not <b>/<font>) */
export function enableHfRichEditing(): void {
  try {
    document.execCommand('styleWithCSS', false, 'true')
  } catch {
    /* headless */
  }
}

export function applyHfToggle(name: 'bold' | 'italic' | 'underline' | 'strike'): void {
  const el = activeHfSurface()
  if (!el) return
  el.focus()
  const cmd =
    name === 'bold'
      ? 'bold'
      : name === 'italic'
        ? 'italic'
        : name === 'underline'
          ? 'underline'
          : 'strikeThrough'
  try {
    document.execCommand(cmd)
  } catch {
    /* headless */
  }
}

export function applyHfTextStyle(attrs: Record<string, unknown>): void {
  const el = activeHfSurface()
  if (!el) return
  el.focus()
  try {
    if (typeof attrs.color === 'string' && attrs.color !== 'auto') {
      document.execCommand('foreColor', false, attrs.color)
    }
    if (typeof attrs.highlight === 'string') {
      if (!document.execCommand('hiliteColor', false, attrs.highlight)) {
        document.execCommand('backColor', false, attrs.highlight)
      }
    }
    if (typeof attrs.fontAscii === 'string' || typeof attrs.font === 'string') {
      document.execCommand(
        'fontName',
        false,
        String(attrs.fontAscii ?? attrs.font),
      )
    }
    if (typeof attrs.sizeHalfPoints === 'number') {
      // execCommand fontSize only accepts 1-7: wrap the selection HTML in a
      // sized span instead (collapses with the surrounding style on commit)
      const pt = attrs.sizeHalfPoints / 2
      const sel = window.getSelection()
      if (sel && !sel.isCollapsed && sel.rangeCount > 0) {
        const span = document.createElement('span')
        span.style.fontSize = `${pt}pt`
        span.appendChild(sel.getRangeAt(0).cloneContents())
        document.execCommand('insertHTML', false, span.outerHTML)
      } else {
        el.style.fontSize = `${pt}pt`
      }
    }
  } catch {
    /* headless */
  }
}

export function applyHfAlign(align: 'left' | 'center' | 'right' | 'justify'): void {
  const el = activeHfSurface()
  if (!el) return
  el.focus()
  // the explicit style is the source of truth for commit; execCommand keeps the
  // caret selection intact in engines where it works
  try {
    const cmd =
      align === 'left'
        ? 'justifyLeft'
        : align === 'center'
          ? 'justifyCenter'
          : align === 'right'
            ? 'justifyRight'
            : 'justifyFull'
    document.execCommand(cmd)
  } catch {
    /* headless */
  }
  el.style.textAlign = align
}

/** insert text (a {PAGE}/{DATE}… token) at the caret of the editing surface */
export function insertHfToken(token: string): boolean {
  const el = activeHfSurface()
  if (!el) return false
  el.focus()
  try {
    return document.execCommand('insertText', false, token)
  } catch {
    return false
  }
}

/**
 * Editor duck-type for Ribbon routing: while a header/footer surface is being
 * edited, Ribbon's chain() formatting commands (toggleMark / setMark
 * 'docTextStyle' / focus / run) land on the focused surface instead of the
 * main document — Word's "ribbon acts on the header's text". Anything else
 * chains through as a no-op so unknown commands never touch the body.
 */
export function makeHfFormatEditor(): Editor {
  type ChainProxy = { run: () => boolean } & Record<string, unknown>
  const build = (): ChainProxy => {
    const ops: Array<() => void> = []
    const target = {
      run: () => {
        for (const op of ops) op()
        return true
      },
    } as ChainProxy
    // 链式方法必须返回 Proxy 自身:返回被包装的原始对象会让第二跳
    // 掉出代理(toggleMark 等变成 undefined)
    let chainProxy: ChainProxy
    const rec =
      (fn: (...args: unknown[]) => void) =>
      (...args: unknown[]): ChainProxy => {
        ops.push(() => fn(...args))
        return chainProxy
      }
    const noop = (): ChainProxy => chainProxy
    chainProxy = new Proxy(target, {
      get(t, prop: string) {
        if (prop in t) return (t as Record<string, unknown>)[prop]
        switch (prop) {
          case 'toggleMark':
            return rec((name: unknown) => {
              if (name === 'bold' || name === 'italic' || name === 'underline' || name === 'strike') {
                applyHfToggle(name)
              }
            })
          case 'setMark':
            return rec((_name: unknown, attrs: unknown) =>
              applyHfTextStyle((attrs ?? {}) as Record<string, unknown>),
            )
          default:
            // focus() and any unrecognized chained command: chain on harmlessly
            return noop
        }
      },
    })
    return chainProxy
  }
  return { chain: build } as unknown as Editor
}

// ---- commit: surface DOM → runs (only diffs against the surface baseline) ----

const PX_TO_PT = 72 / 96

function cssColorToHex(value: string): string | null {
  const m = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(value)
  if (!m) return null
  const hex = (n: string) => Math.max(0, Math.min(255, parseInt(n, 10))).toString(16).padStart(2, '0')
  return `#${hex(m[1]!)}${hex(m[2]!)}${hex(m[3]!)}`
}

function firstFamily(value: string): string | null {
  const fam = value.split(',')[0]?.trim() ?? ''
  return fam ? fam.replace(/^["']|["']$/g, '') : null
}

/**
 * Runs carrying the surface's inline formatting. Style properties equal to the
 * surface's own baseline are omitted (they stay inherited/paragraph-level);
 * `<br>` becomes a '\n' run so applyHfRich can split paragraphs.
 */
export function hfRunsFromSurface(el: HTMLElement): Run[] {
  const runs: Run[] = []
  // 折叠光标路径把字号写在 surface 自身(applyHfTextStyle 的 else 分支):
  // 直接拿 computed 当基准会把该值吸进 base,提交后字号静默弹回默认。
  // 基准先剥掉 surface 的 inline 字号,再把它作为提升值补到无显式字号的
  // run(攻击修复)。
  const surfaceSize = el.style.fontSize || ''
  if (surfaceSize) el.style.fontSize = ''
  const restore = () => {
    if (surfaceSize) el.style.fontSize = surfaceSize
  }
  let base: CSSStyleDeclaration
  try {
    base = getComputedStyle(el)
  } catch {
    restore()
    return [{ text: el.innerText }]
  }
  const liftHalfPoints = (() => {
    const liftPt = parseFloat(surfaceSize) || 0
    const basePt = (parseFloat(base.fontSize) || 0) * PX_TO_PT
    return liftPt > 0 && Math.abs(liftPt - basePt) > 0.5 ? Math.round(liftPt * 2) : 0
  })()
  const push = (run: Run) => {
    const last = runs[runs.length - 1]
    if (last && Object.keys(run).length === 1 && Object.keys(last).length === 1) {
      last.text += run.text
    } else runs.push(run)
  }
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.nodeValue ?? ''
      if (!text) return
      const parent = node.parentElement ?? el
      let st: CSSStyleDeclaration
      try {
        st = getComputedStyle(parent)
      } catch {
        push({ text })
        return
      }
      const run: Run = { text }
      const bolder = (w: string, b: string) =>
        parseInt(w, 10) > parseInt(b, 10) || (w === 'bold' && b !== 'bold')
      if (bolder(st.fontWeight, base.fontWeight)) run.bold = true
      else if (parseInt(st.fontWeight, 10) < parseInt(base.fontWeight, 10)) run.bold = false
      if (st.fontStyle === 'italic' && base.fontStyle !== 'italic') run.italic = true
      const deco = (st.textDecorationLine || st.textDecoration || '').toLowerCase()
      const baseDeco = (base.textDecorationLine || base.textDecoration || '').toLowerCase()
      if (deco.includes('underline') && !baseDeco.includes('underline')) run.underline = true
      if (deco.includes('line-through') && !baseDeco.includes('line-through')) run.strike = true
      if (st.color && st.color !== base.color) {
        const hex = cssColorToHex(st.color)
        if (hex) run.color = hex
      }
      const pt = (parseFloat(st.fontSize) || 0) * PX_TO_PT
      const basePt = (parseFloat(base.fontSize) || 0) * PX_TO_PT
      if (pt > 0 && Math.abs(pt - basePt) > 0.5) run.sizeHalfPoints = Math.round(pt * 2)
      else if (liftHalfPoints) run.sizeHalfPoints = liftHalfPoints
      if (st.fontFamily && st.fontFamily !== base.fontFamily) {
        const fam = firstFamily(st.fontFamily)
        if (fam) run.font = fam
      }
      push(run)
      return
    }
    if (node.nodeType === Node.ELEMENT_NODE) {
      const tag = (node as Element).tagName
      if (tag === 'BR') {
        push({ text: '\n' })
        return
      }
      // style spans and the divs contenteditable creates per line
      node.childNodes.forEach(walk)
    }
  }
  el.childNodes.forEach(walk)
  restore()
  return runs
}

/**
 * Rich commit: builds the next part value from the editing surface. Zero style
 * diff → identical to the plain-text path (applyHfText); with styling, the
 * first text paragraph carries the parsed runs (paragraph props preserved,
 * alignment overridden by the surface's own textAlign), '\n' runs split
 * paragraphs reusing the original templates like applyHfText.
 */
export function applyHfRich(value: HeaderFooter | null, el: HTMLElement): HeaderFooter {
  let runs: Run[]
  let align: string | null = null
  try {
    runs = hfRunsFromSurface(el)
    align = el.style.textAlign || null
  } catch {
    return applyHfText(value, el.innerText)
  }
  const styled = runs.some((r) => Object.keys(r).length > 1)
  if (!styled && !align) return applyHfText(value, el.innerText)
  const base = value ?? { text: '' }
  const paras = hfParasOf(base)
  const templates = paras.filter((p) => !p.cells)
  // split the run stream into lines on '\n' run text
  const lines: Run[][] = [[]]
  for (const run of runs) {
    const parts = run.text.split('\n')
    parts.forEach((piece, i) => {
      if (i > 0) lines.push([])
      if (piece) lines[lines.length - 1]!.push({ ...run, text: piece })
    })
  }
  const edited: HfParagraph[] = lines.map((lineRuns, i) => {
    const template = templates[Math.min(i, templates.length - 1)] ?? {
      align: 'center',
      runs: [],
    }
    const nextAlign =
      i === 0 && align && align !== 'start'
        ? (align as HfParagraph['align'])
        : template.align
    return { ...template, align: nextAlign, runs: lineRuns }
  })
  const nextParas: HfParagraph[] = []
  let ei = 0
  for (const p of paras) {
    if (p.cells) nextParas.push(p)
    else if (ei < edited.length) nextParas.push(edited[ei++]!)
  }
  nextParas.push(...edited.slice(ei))
  const nextText = edited.map((p) => p.runs.map((r) => r.text).join('')).join('')
  return { ...base, text: nextText, paras: nextParas }
}
