// GenOffice © 2026 Mainfunc, Inc. Apache-2.0 (0688a850).
// Adapted from math-pr.ts. Only display wrapping settings are consumed here.
import { attrsOf, findChild, nameOf, xmlParser, type XNode } from './xml-utils'

type Alignment = 'centerGroup' | 'center' | 'left' | 'right'
export interface MathBreaks {
  align?: Alignment
  brkBin?: 'before' | 'after' | 'repeat'
  brkBinSub?: '--' | '-+' | '+-'
  wrapIndentTwips?: number
  wrapRight?: boolean
}

export const DEFAULT_MATH_BREAKS = {
  brkBin: 'before',
  brkBinSub: '--',
  wrapIndentTwips: 1440,
} as const

function alignment(value?: string): Alignment | undefined {
  if (value === 'centerGroup' || value === 'center' || value === 'left' || value === 'right')
    return value
}

export function readMathBreaks(xml: string): MathBreaks | undefined {
  if (!xml.includes(':mathPr')) return
  try {
    const settings = (xmlParser.parse(xml) as XNode[]).find((n) => nameOf(n) === 'w:settings')
    if (!settings) return
    const prefix =
      /\sxmlns:([\w.-]+)\s*=\s*["']http:\/\/schemas\.openxmlformats\.org\/officeDocument\/2006\/math["']/.exec(
        xml,
      )?.[1] ?? 'm'
    const props = findChild(settings, prefix + ':mathPr')
    if (!props) return
    const val = (key: string) => {
      const el = findChild(props, prefix + ':' + key)
      return el ? (attrsOf(el)[prefix + ':val'] ?? '') : undefined
    }
    const brkBin = val('brkBin')
    const brkBinSub = val('brkBinSub')
    const right = val('wrapRight')
    const indent = val('wrapIndent')
    const align = alignment(val('defJc'))
    const result: MathBreaks = {}
    if (align) result.align = align
    if (brkBin === 'before' || brkBin === 'after' || brkBin === 'repeat') result.brkBin = brkBin
    if (brkBinSub === '--' || brkBinSub === '-+' || brkBinSub === '+-') result.brkBinSub = brkBinSub
    if (right !== undefined) result.wrapRight = !/^(0|false|off)$/i.test(right)
    if (indent && /^\d+$/.test(indent) && Number.isSafeInteger(Number(indent)))
      result.wrapIndentTwips = Number(indent)
    return result
  } catch {
    // A malformed optional settings part must not hide an equation.
    return
  }
}

/** A present (even empty) object marks an actual oMathPara, never an inline equation. */
export function paragraphMathBreaks(xml: string, defaults?: MathBreaks): MathBreaks {
  const align = alignment(/<m:jc\b[^>]*\sm:val=["'](\w+)["']/.exec(xml)?.[1])
  return align ? { ...defaults, align } : (defaults ?? {})
}
