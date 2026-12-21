/**
 * R7 Skill frontmatter 解析（对齐 zcode 平铺 YAML 解析器核心版）：
 * - 顶层 `key: value` 标量 + 折叠/字面块标量（`>`/`>-`/`>+`/`|`/`|-`/`|+`），
 *   长多行 description（.agents 生态常见 `description: >` 写法）可正确解析
 * - BOM/CRLF 容忍；不解析嵌套结构（skill frontmatter 无此需求）
 */

export interface ParsedFrontmatter {
  frontmatter: Record<string, string>
  body: string
  /** frontmatter 中出现过的全部键（诊断/安全键判定用）。 */
  keys: string[]
}

function unquote(value: string): string {
  const trimmed = value.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

/** 解析块标量（`>` 折叠 / `|` 字面；`-` strip / `+` keep / 默认 clip）。 */
function parseBlockScalar(lines: string[], header: string): { value: string; consumed: number } {
  const m = /^([>|])([+-]?)\s*$/.exec(header)
  const style = m?.[1] ?? '|'
  const chomp = m?.[2] ?? ''

  const contentLines: string[] = []
  let i = 0
  let baseIndent: number | undefined
  while (i < lines.length) {
    const line = lines[i]
    if (line.trim() === '') {
      contentLines.push('')
      i++
      continue
    }
    const indent = line.match(/^[ \t]*/)![0].length
    if (baseIndent === undefined) {
      if (indent === 0) break // 无缩进 → 块结束
      baseIndent = indent
    }
    if (indent < baseIndent!) break
    contentLines.push(line.slice(baseIndent))
    i++
  }
  // 去掉尾部空行（clip/strip 语义），chomp 之后再决定补回几个换行
  while (contentLines.length > 0 && contentLines[contentLines.length - 1] === '') {
    contentLines.pop()
  }
  let value: string
  if (style === '>') {
    // 折叠：多行合并为单行（描述文本用途，尾部换行无意义）
    value = contentLines.join(' ').replace(/\s+/g, ' ').trim()
  } else {
    value = contentLines.join('\n')
    if (chomp !== '-') value += '\n'
  }
  return { value, consumed: i }
}

export function parseSkillFrontmatter(raw: string): ParsedFrontmatter {
  const text = raw.startsWith('\uFEFF') ? raw.slice(1) : raw
  const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/.exec(text)
  if (!m) return { frontmatter: {}, body: text, keys: [] }

  const frontmatter: Record<string, string> = {}
  const keys: string[] = []
  const lines = m[1].split(/\r?\n/)
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const kv = /^([a-zA-Z_][a-zA-Z0-9_-]*):[ \t]*(.*)$/.exec(line)
    if (!kv) {
      i++
      continue
    }
    const key = kv[1]
    keys.push(key)
    const rest = kv[2]
    if (rest.trim() === '' || /^[>|][+-]?\s*$/.test(rest)) {
      if (rest.trim() === '' && i + 1 < lines.length && /^[ \t]+\S/.test(lines[i + 1] ?? '')) {
        // 空值后跟缩进内容：按块标量处理（宽容写法）
        const block = parseBlockScalar(lines.slice(i + 1), '|')
        frontmatter[key.toLowerCase()] = block.value.trim()
        i += block.consumed + 1
        continue
      }
      if (/^[>|][+-]?\s*$/.test(rest)) {
        const block = parseBlockScalar(lines.slice(i + 1), rest.trim())
        frontmatter[key.toLowerCase()] = block.value
        i += block.consumed + 1
        continue
      }
      frontmatter[key.toLowerCase()] = ''
      i++
      continue
    }
    frontmatter[key.toLowerCase()] = unquote(rest)
    i++
  }

  return { frontmatter, body: m[2], keys }
}
