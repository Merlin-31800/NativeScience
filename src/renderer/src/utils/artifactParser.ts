export interface ParsedArtifactSegment {
  type: 'artifact'
  identifier: string
  title: string
  artifactType: string
  language?: string
  content: string
  isComplete: boolean
}

export interface ParsedTextSegment {
  type: 'text'
  content: string
}

export type ParsedMessageSegment = ParsedTextSegment | ParsedArtifactSegment

/**
 * 解析 <antArtifact ...> 标签中的属性
 */
function parseAttributes(attrString: string): {
  identifier: string
  type: string
  title: string
  language?: string
} {
  const getAttr = (name: string): string => {
    // 匹配 name="value" 或 name='value'
    const reg = new RegExp(`${name}=(?:"([^"]*)"|'([^']*)')`, 'i')
    const match = attrString.match(reg)
    return (match ? (match[1] ?? match[2]) : '') || ''
  }

  const identifier = getAttr('identifier') || `art-${Math.random().toString(36).slice(2, 8)}`
  const type = getAttr('type') || 'application/vnd.ant.code'
  const title = getAttr('title') || 'Artifact'
  const language = getAttr('language') || undefined

  return { identifier, type, title, language }
}

/**
 * 将混有 <antArtifact> 的原始消息拆分为交替的文本块与产物块，支持流式未闭合状态
 */
export function parseMessageWithArtifacts(
  rawText: string,
  isStreamingMessage = false
): ParsedMessageSegment[] {
  if (!rawText) return []

  const segments: ParsedMessageSegment[] = []
  let cursor = 0

  // 正则匹配 <antArtifact ...>
  const openTagRegex = /<antArtifact\s+([^>]*?)>/gi

  while (cursor < rawText.length) {
    openTagRegex.lastIndex = cursor
    const match = openTagRegex.exec(rawText)

    if (!match) {
      // 后面没有更多的 <antArtifact> 标签了
      const remaining = rawText.slice(cursor)
      if (remaining.trim()) {
        segments.push({ type: 'text', content: remaining })
      }
      break
    }

    const openTagStart = match.index
    const openTagEnd = openTagStart + match[0].length

    // 标签之前的普通文本
    if (openTagStart > cursor) {
      const textBefore = rawText.slice(cursor, openTagStart)
      if (textBefore.trim()) {
        segments.push({ type: 'text', content: textBefore })
      }
    }

    // 解析属性
    const attrs = parseAttributes(match[1])

    // 查找闭合标签 </antArtifact>
    const closeTag = '</antArtifact>'
    const closeTagIndex = rawText.indexOf(closeTag, openTagEnd)

    if (closeTagIndex !== -1) {
      // 完整闭合的产物
      const content = rawText.slice(openTagEnd, closeTagIndex)
      segments.push({
        type: 'artifact',
        identifier: attrs.identifier,
        title: attrs.title,
        artifactType: attrs.type,
        language: attrs.language,
        content: content.replace(/^\r?\n/, ''), // 剔除起始首个多余换行
        isComplete: true
      })
      cursor = closeTagIndex + closeTag.length
    } else {
      // 未闭合（可能还在流式传输中）
      const content = rawText.slice(openTagEnd)
      segments.push({
        type: 'artifact',
        identifier: attrs.identifier,
        title: attrs.title,
        artifactType: attrs.type,
        language: attrs.language,
        content: content.replace(/^\r?\n/, ''),
        isComplete: !isStreamingMessage
      })
      cursor = rawText.length
      break
    }
  }

  return segments
}

/**
 * 仅提取消息中的所有 Artifact
 */
export function extractArtifacts(rawText: string, isStreamingMessage = false): ParsedArtifactSegment[] {
  const segments = parseMessageWithArtifacts(rawText, isStreamingMessage)
  return segments.filter((s): s is ParsedArtifactSegment => s.type === 'artifact')
}
