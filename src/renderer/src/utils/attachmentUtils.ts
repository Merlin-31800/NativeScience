import { ComposerAttachment, formatAttachmentSize } from '../types/composerAttachments'
import type { ChatAttachment } from '@shared/types'

const TEXT_FILE_EXTENSIONS = new Set([
  'txt', 'md', 'markdown', 'json', 'js', 'jsx', 'ts', 'tsx', 'py', 'java',
  'c', 'cpp', 'h', 'hpp', 'cs', 'go', 'rs', 'rb', 'php', 'html', 'htm',
  'css', 'scss', 'sass', 'less', 'xml', 'yaml', 'yml', 'toml', 'ini',
  'sh', 'bash', 'zsh', 'bat', 'ps1', 'sql', 'log', 'env', 'prisma', 'graphql'
])

export function detectSnippetLanguage(code: string): string {
  const trimmed = code.trim()
  if (/^<\?php/i.test(trimmed)) return 'php'
  if (/^<!DOCTYPE\s+html|<html|<body|<div\b/i.test(trimmed)) return 'html'
  if (/import\s+React|export\s+default\s+function|interface\s+[A-Z]\w*|:\s*(string|number|boolean|any)\[\]/.test(code)) return 'typescript'
  if (/import\s+.*from\s+['"]|export\s+(const|let|var|function|class)/.test(code)) return 'javascript'
  if (/def\s+[a-zA-Z_]\w*\s*\(|import\s+[a-zA-Z_]\w*|from\s+[a-zA-Z_]\w*\s+import|class\s+[a-zA-Z_]\w*\(|elif\s+|print\(/.test(code)) return 'python'
  if (/(SELECT\s+.*FROM|INSERT\s+INTO|UPDATE\s+.*SET|CREATE\s+TABLE|ALTER\s+TABLE)\b/i.test(trimmed)) return 'sql'
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      JSON.parse(trimmed)
      return 'json'
    } catch {}
  }
  if (/#include\s+<|int\s+main\s*\(|std::cout|std::vector/.test(code)) return 'cpp'
  if (/package\s+main|func\s+[a-zA-Z_]\w*\s*\(|fmt\.Println/.test(code)) return 'go'
  if (/fn\s+[a-zA-Z_]\w*\s*\(|let\s+mut\s+|impl\s+[A-Z]|println!/.test(code)) return 'rust'
  if (/^#!(\/usr)?\/bin\/(bash|sh|zsh)/.test(trimmed)) return 'bash'
  if (/(\{|\})\s*body|\.[a-z0-9_-]+\s*\{|@media|@keyframes/i.test(code)) return 'css'
  return 'text'
}

export async function fileToAttachment(file: File): Promise<ComposerAttachment> {
  const id = `att-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
  const ext = file.name.split('.').pop()?.toLowerCase() || ''
  const isImage = file.type.startsWith('image/') || ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp'].includes(ext)

  const filePath = (file as unknown as { path?: string }).path

  if (isImage) {
    let previewUrl = ''
    try {
      previewUrl = URL.createObjectURL(file)
    } catch {}
    return {
      id,
      type: 'image',
      name: file.name,
      size: file.size,
      previewUrl,
      file,
      path: filePath
    }
  }

  let textContent: string | undefined
  // 文本类文件若小于 1.5MB 则直接读入文本缓存
  if (TEXT_FILE_EXTENSIONS.has(ext) && file.size < 1.5 * 1024 * 1024) {
    try {
      textContent = await file.text()
    } catch {}
  }

  return {
    id,
    type: 'file',
    name: file.name,
    size: file.size,
    ext,
    file,
    path: filePath,
    textContent
  }
}

/** Convert composer images into the durable session shape. Keep a bounded data URL
 * snapshot so reopening a chat does not depend on the original file still existing. */
export async function toChatAttachments(attachments: ComposerAttachment[]): Promise<ChatAttachment[]> {
  const result: ChatAttachment[] = []
  for (const att of attachments) {
    if (att.type !== 'image') continue
    let dataUrl: string | undefined = att.dataUrl
    if (!dataUrl && att.file && att.size <= 5 * 1024 * 1024) {
      try {
        dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader()
          reader.onload = () => resolve(String(reader.result))
          reader.onerror = () => reject(reader.error ?? new Error('Unable to read image attachment'))
          reader.readAsDataURL(att.file!)
        })
      } catch {}
    }
    result.push({
      id: att.id,
      type: 'image',
      name: att.name,
      mimeType: att.file?.type || att.mimeType || undefined,
      size: att.size,
      ...(att.path ? { path: att.path } : {}),
      ...(dataUrl ? { dataUrl } : {})
    })
  }
  return result
}

export function textToSnippet(text: string): ComposerAttachment {
  const id = `snip-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
  const lines = text.split(/\r\n|\r|\n/)
  const lang = detectSnippetLanguage(text)
  const name = lang !== 'text'
    ? `${lang.toUpperCase()} 代码片段 (${lines.length} 行)`
    : `粘贴文本 (${lines.length} 行)`

  return {
    id,
    type: 'snippet',
    name,
    language: lang,
    lineCount: lines.length,
    charCount: text.length,
    content: text
  }
}

export function buildPromptsWithAttachments(
  userPrompt: string,
  attachments: ComposerAttachment[]
): { outgoingPrompt: string; displayPrompt: string } {
  const cleanUserText = userPrompt.trim()

  if (attachments.length === 0) {
    return {
      outgoingPrompt: cleanUserText,
      displayPrompt: cleanUserText
    }
  }

  // 1. 组装给大模型引擎的完整上下文 (outgoingPrompt)
  let outgoing = cleanUserText || '请查阅并分析附带的内容与文件：'
  outgoing += '\n\n【附带上下文与附件列表】：'

  // 2. 组装在界面聊天气泡中展示的清爽摘要 (displayPrompt)
  const displayBadges: string[] = []

  for (const att of attachments) {
    if (att.type === 'snippet') {
      const codeFence = att.language && att.language !== 'text' ? att.language : ''
      outgoing += `\n\n\`\`\`${codeFence}\n// --- [${att.name}] ---\n${att.content}\n\`\`\``
      displayBadges.push(`📦 ${att.name}`)
    } else if (att.type === 'image') {
      if (att.path) {
        outgoing += `\n\n- 🖼️ 图片附件：${att.name}（本地路径：${att.path}）`
      } else {
        outgoing += `\n\n- 🖼️ 图片附件：${att.name}（${formatAttachmentSize(att.size)}）`
      }
      displayBadges.push(`🖼️ ${att.name}`)
    } else if (att.type === 'file') {
      if (att.textContent) {
        outgoing += `\n\n- 📄 文件附件：${att.name}（${formatAttachmentSize(att.size)}）：\n\`\`\`${att.ext}\n${att.textContent}\n\`\`\``
      } else if (att.path) {
        outgoing += `\n\n- 📄 文件附件：${att.name}（本地路径：${att.path}，大小：${formatAttachmentSize(att.size)}）`
      } else {
        outgoing += `\n\n- 📄 文件附件：${att.name}（大小：${formatAttachmentSize(att.size)}）`
      }
      displayBadges.push(`📎 ${att.name}`)
    }
  }

  let display = cleanUserText
  if (displayBadges.length > 0) {
    const badgeText = displayBadges.map((b) => `• ${b}`).join('\n')
    if (display) {
      display = `${display}\n\n📎 附带附件：\n${badgeText}`
    } else {
      display = `📎 附带附件：\n${badgeText}`
    }
  }

  return {
    outgoingPrompt: outgoing,
    displayPrompt: display
  }
}
