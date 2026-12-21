import { splitXmlChildren } from './generate'
import { childrenOf, nameOf, serializeXNode, xmlParser, type XNode } from './xml-utils'

/** Replace just the identified MathType runs. Preserve all unrelated XML verbatim. */
export function patchMathTypeRuns(
  xml: string,
  replacements: ReadonlyMap<string, string>,
): string | null {
  if (!replacements.size || /<!--|<!\[CDATA\[|<w:txbxContent\b/.test(xml)) return null
  const start = /^<w:p(?:\s[^<>]*?)?>/.exec(xml)?.[0]
  if (!start || !xml.endsWith('</w:p>')) return null
  const found = new Set<string>()
  let cursor = start.length
  let output = start
  for (const child of splitXmlChildren(xml.slice(cursor, -6))) {
    const at = xml.indexOf(child.xml, cursor)
    if (at < 0) return null
    output += xml.slice(cursor, at)
    cursor = at + child.xml.length
    if (child.name !== 'w:r' || !child.xml.includes('<w:object')) {
      output += child.xml
      continue
    }
    const run = (xmlParser.parse(child.xml) as XNode[])[0]
    const key = serializeXNode(run)
    const replacement = replacements.get(key)
    if (replacement === undefined) {
      output += child.xml
      continue
    }
    // Ambiguous duplicates or a compound run must stay protected.
    const parts = childrenOf(run).map(nameOf).filter(Boolean).join(',')
    if (found.has(key) || (parts !== 'w:object' && parts !== 'w:rPr,w:object')) return null
    output += replacement
    found.add(key)
  }
  return found.size === replacements.size ? output + xml.slice(cursor) : null
}
