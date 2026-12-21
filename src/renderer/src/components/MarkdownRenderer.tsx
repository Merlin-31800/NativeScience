import React, { useState, useMemo, memo, useRef, useEffect, useCallback } from 'react'
import { marked, Renderer, Tokens } from 'marked'
import { showToast } from './word/components/toast-bus'
import DOMPurify, { type Config } from 'dompurify'
import { Check, Copy, Download, Maximize2, X } from 'lucide-react'

// DOMPurify configuration
// HTML 转义(marked 默认 renderer 内部同款语义):覆盖 renderer 后必须自行调用
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

// 文件引用形态:path/to/file.ext:行号。要求已知代码/文本扩展名,借此排除
// URL 端口(example.com:8080)、IP、版本号(v1.2.3:45)、协议前缀(https://…)。
const FILE_CITE_RE = /^(?:\.{0,2}\/)?[\w.@\-/\\]+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|rb|go|rs|java|kt|kts|scala|c|h|cc|cpp|hpp|cs|php|swift|m|mm|sh|bash|zsh|ps1|bat|cmd|sql|md|markdown|mdx|json|jsonc|ya?ml|toml|ini|env|cfg|conf|properties|css|scss|sass|less|html?|vue|svelte|astro|xml|txt|log|lock|csv|tsv):\d{1,6}$/

// 链接 scheme 白名单:只有这些才生成 <a>;其余(javascript:/data:/vbscript: 等)
// 退化为纯文本,不产生可点击入口。
const SAFE_HREF_RE = /^(?:https?:\/\/|mailto:|docnav:\/\/)/i

const SANITIZE_CONFIG: Config = {
  ADD_ATTR: ['target', 'rel'],
  FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form'],
  FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover', 'style'],
  ALLOWED_URI_REGEXP: /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|cid|xmpp|docnav):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i
}

function getPurifier(): { sanitize: (html: string, cfg?: any) => string } {
  if (typeof window !== 'undefined') {
    if (typeof (DOMPurify as any).sanitize === 'function') {
      return DOMPurify as any
    }
    return (DOMPurify as any)(window)
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { Window } = require('happy-dom')
    const happyWin = new Window()
    if (happyWin.Node && happyWin.Node.prototype) {
      Object.defineProperty(happyWin.Node.prototype, 'nodeName', {
        get() {
          if (this.nodeType === 1) return this.tagName
          if (this.nodeType === 3) return '#text'
          if (this.nodeType === 8) return '#comment'
          if (this.nodeType === 9) return '#document'
          if (this.nodeType === 11) return '#document-fragment'
          return ''
        },
        configurable: true
      })
    }
    return (DOMPurify as any)(happyWin)
  } catch {
    return {
      sanitize: (html: string) => html.replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
    }
  }
}

export const purifier = getPurifier()

/**
 * Automatically close open markdown fences during streaming to prevent layout breaks.
 */
export function closeUnclosedFences(text: string): string {
  if (!text) return ''
  const fenceRegex = /^ {0,3}(`{3,}|~{3,})/gm
  let fenceCount = 0
  while (fenceRegex.exec(text) !== null) {
    fenceCount++
  }
  if (fenceCount % 2 !== 0) {
    return text + '\n```'
  }
  return text
}

export interface CodeBlockData {
  id: string
  code: string
  language?: string
}

interface CodeBlockProps {
  code: string
  language?: string
}

const CodeBlock: React.FC<CodeBlockProps> = memo(({ code, language: _language }) => {
  const [copied, setCopied] = useState(false)

  const handleCopy = async () => {
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(code)
      } else {
        const textArea = document.createElement('textarea')
        textArea.value = code
        document.body.appendChild(textArea)
        textArea.select()
        document.execCommand('copy')
        document.body.removeChild(textArea)
      }
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch (err) {
      console.error('Failed to copy code block:', err)
    }
  }

  return (
    <div className="relative group my-3 rounded-xl bg-[#f7f5f0] dark:bg-[#1a1815] border border-[#e8e2d5] dark:border-[#2d2922] overflow-hidden text-xs transition-all">
      {/* Bare minimalist copy button (1:1 with reference: no white pill, no border, pure line-art icon) */}
      <div className="absolute top-2.5 right-2.5 z-10">
        <button
          onClick={handleCopy}
          className={`flex items-center justify-center p-1 text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200 bg-transparent border-0 shadow-none transition-opacity duration-200 cursor-pointer ${
            copied ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
          }`}
          title="复制代码"
        >
          {copied ? (
            <Check className="w-4 h-4 text-emerald-600" />
          ) : (
            <Copy className="w-4 h-4" />
          )}
        </button>
      </div>

      {/* Code body (1:1 Claude.ai code typography) */}
      <pre className="p-3.5 pr-12 overflow-x-auto font-mono text-[13.5px] leading-relaxed text-[#14181f] dark:text-[#f4f2ee] selection:bg-blue-100 dark:selection:bg-blue-900/40">
        <code>{code}</code>
      </pre>
    </div>
  )
})

CodeBlock.displayName = 'CodeBlock'

export interface TableBlockData {
  id: string
  html: string
  raw: string
}

/**
 * Clipboard tables need explicit borders — Word/Excel render pasted HTML
 * tables without gridlines otherwise. marked's table output has a fixed
 * `<table>/<th>/<td>` shape, so attribute injection is deterministic here.
 */
export function buildTableClipboardHtml(html: string): string {
  return html
    .replace(/<table\b/i, '<table border="1" cellspacing="0" style="border-collapse:collapse"')
    .replace(/<(th|td)\b/gi, '<$1 style="border:1px solid #9ca3af;padding:6px"')
}

/**
 * Rich table copy (streamdown / Cherry Studio pattern): one ClipboardItem
 * carrying both `text/html` (table markup for Word/Excel/Notion) and
 * `text/plain` (markdown source). Falls back to plain-text-only writes.
 */
async function writeTableToClipboard(html: string, raw: string): Promise<void> {
  const ClipboardItemCtor = (globalThis as any).ClipboardItem
  if (typeof navigator !== 'undefined' && navigator.clipboard?.write && typeof ClipboardItemCtor === 'function') {
    const item = new ClipboardItemCtor({
      'text/html': new Blob([buildTableClipboardHtml(html)], { type: 'text/html' }),
      'text/plain': new Blob([raw], { type: 'text/plain' })
    })
    await navigator.clipboard.write([item])
    return
  }
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(raw)
    return
  }
  const textArea = document.createElement('textarea')
  textArea.value = raw
  document.body.appendChild(textArea)
  textArea.select()
  document.execCommand('copy')
  document.body.removeChild(textArea)
}

interface TableBlockProps {
  html: string
  raw: string
}

// —— 以下 helpers 逐字移植 ZCode packages/ui markdown-table.tsx(文案同 locales/zh-CN.ts)——

export function normalizeTableCellText(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

export function escapeCsvCell(value: string): string {
  // assistant markdown 属于不可信输入，CSV 被 Excel/Numbers/LibreOffice
  // 打开时会解释公式前缀。下载前统一把公式型单元格降级成纯文本。
  const safeValue = /^[\t\r\n]/u.test(value) || /^[\s]*[=+\-@]/u.test(value) ? `'${value}` : value

  if (!/[",\r\n]/u.test(safeValue)) {
    return safeValue
  }

  return `"${safeValue.replace(/"/g, '""')}"`
}

export function buildCsvTableText(rows: string[][]): string {
  const csv = rows.map((row) => row.map((cell) => escapeCsvCell(cell)).join(',')).join('\r\n')
  // Blob 的 charset 不会写入文件字节，Excel 会把无 BOM 的 UTF-8 CSV
  // 按本地代码页解析，导致中文乱码；显式添加 UTF-8 BOM 让表格软件可靠识别编码。
  return `\uFEFF${csv}`
}

function readRowsFromTable(table: HTMLTableElement | null): string[][] {
  if (!table) {
    return []
  }
  return Array.from(table.querySelectorAll('tr'))
    .map((row) =>
      Array.from(row.querySelectorAll('th,td')).map((cell) =>
        normalizeTableCellText(cell.textContent ?? '')
      )
    )
    .filter((row) => row.length > 0)
}

const TableToolbarButton: React.FC<{
  label: string
  onClick: () => void
  children: React.ReactNode
}> = ({ label, onClick, children }) => (
  <button
    type="button"
    aria-label={label}
    title={label}
    onClick={onClick}
    className="flex items-center justify-center p-1.5 rounded-md text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800 bg-transparent border-0 shadow-none transition-colors cursor-pointer"
  >
    {children}
  </button>
)

const TableBlock: React.FC<TableBlockProps> = memo(({ html, raw }) => {
  const [copied, setCopied] = useState(false)
  const [previewOpen, setPreviewOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)

  const handleCopy = useCallback(async () => {
    try {
      await writeTableToClipboard(html, raw)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch (err) {
      console.error('Failed to copy table:', err)
      try {
        await navigator?.clipboard?.writeText?.(raw)
      } catch {
        /* clipboard unavailable */
      }
    }
  }, [html, raw])

  const handleDownloadCsv = useCallback(() => {
    try {
      const rows = readRowsFromTable(rootRef.current?.querySelector('table') ?? null)
      const blob = new Blob([buildCsvTableText(rows)], { type: 'text/csv;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = 'table.csv'
      document.body.appendChild(link)
      link.click()
      link.remove()
      URL.revokeObjectURL(url)
    } catch (err) {
      console.error('Failed to download table:', err)
    }
  }, [])

  useEffect(() => {
    if (!previewOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPreviewOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [previewOpen])

  return (
    <div ref={rootRef} className="nexus-table-block flex min-w-0 flex-col gap-2">
      {/* 工具条(表格外部上方右对齐, 1:1 对齐 ZCode data-markdown-table-toolbar) */}
      <div className="flex items-center justify-end gap-1" data-markdown-table-toolbar="">
        <TableToolbarButton label="复制 Markdown" onClick={() => void handleCopy()}>
          {copied ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
        </TableToolbarButton>
        <TableToolbarButton label="下载 CSV" onClick={handleDownloadCsv}>
          <Download className="w-3.5 h-3.5" />
        </TableToolbarButton>
        <TableToolbarButton label="预览表格" onClick={() => setPreviewOpen(true)}>
          <Maximize2 className="w-3.5 h-3.5" />
        </TableToolbarButton>
      </div>
      <div dangerouslySetInnerHTML={{ __html: html }} />

      {/* 预览弹窗(更大可滚动视图 + 粘性表头, 对齐 ZCode 表格预览) */}
      {previewOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-6"
          onClick={() => setPreviewOpen(false)}
        >
          <div
            className="flex flex-col gap-3 max-w-[min(960px,92vw)] max-h-[82vh] w-full rounded-2xl bg-white dark:bg-neutral-900 shadow-xl overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between pr-4 pl-5 pt-4">
              <div>
                <div className="text-sm font-medium text-neutral-800 dark:text-neutral-100">表格预览</div>
                <div className="text-xs text-neutral-400 mt-0.5">在更大的可滚动视图中查看表格。</div>
              </div>
              <TableToolbarButton label="关闭" onClick={() => setPreviewOpen(false)}>
                <X className="w-3.5 h-3.5" />
              </TableToolbarButton>
            </div>
            <div className="nexus-table-preview min-h-0 overflow-auto mx-5 mb-5 rounded-xl border border-neutral-200 dark:border-neutral-700">
              <div dangerouslySetInnerHTML={{ __html: html }} />
            </div>
          </div>
        </div>
      )}
    </div>
  )
})

TableBlock.displayName = 'TableBlock'

export type RenderNode =
  | { type: 'html'; content: string; key: string }
  | { type: 'code'; code: string; language?: string; key: string }
  | { type: 'table'; html: string; raw: string; key: string }

type ExtractedBlock =
  | { kind: 'code'; data: CodeBlockData }
  | { kind: 'table'; data: TableBlockData }

function parseFullMarkdownToNodes(content: string, isStreaming = false): RenderNode[] {
  if (!content || !content.trim()) return []

  const rawText = isStreaming ? closeUnclosedFences(content) : content
  const extracted: ExtractedBlock[] = []

  const baseRenderer = new marked.Renderer()
  const customRenderer = new marked.Renderer()
  customRenderer.code = function ({ text, lang }: Tokens.Code) {
    const id = `cb-${extracted.length}`
    const data: CodeBlockData = {
      id,
      code: text,
      language: lang ? lang.trim().split(/\s+/)[0]?.toLowerCase() : undefined
    }
    extracted.push({ kind: 'code', data })
    return `<div data-codeblock-id="${id}"></div>`
  }
  customRenderer.table = function (this: Renderer, token: Tokens.Table) {
    const id = `tb-${extracted.length}`
    const data: TableBlockData = {
      id,
      html: purifier.sanitize(baseRenderer.table.call(this, token), SANITIZE_CONFIG),
      raw: (token.raw || '').trim()
    }
    extracted.push({ kind: 'table', data })
    return `<div data-tableblock-id="${id}"></div>`
  }
  // 行内代码 → 芯片样式(对齐 ZCode markup.raw.inline:面板底 + 代码色)。
  // 形如 path/to/file.ts:42 的引用额外标记为可点击(data-file-cite),点击定位到文件。
  // 注意:覆盖 marked 默认 renderer 会丢掉它自带的 escape(),必须自行转义,
  // 否则行内代码里的 HTML 会被当成真标签渲染(渲染探针实测 <img>/<a> 存活)。
  customRenderer.codespan = function ({ text }: Tokens.Codespan) {
    const safe = escapeHtml(text)
    return FILE_CITE_RE.test(text)
      ? `<code class="md-code-chip md-file-cite" data-file-cite="${safe}" title="点击在文件管理器中定位">${safe}</code>`
      : `<code class="md-code-chip">${safe}</code>`
  }
  // 链接 → 蓝色下划线(对齐 ZCode markup.link);target=_blank 走主进程 setWindowOpenHandler
  // 交给系统浏览器,避免渲染进程被导航走。href/title 必须转义:title 未转义时
  // 引号可逃逸出属性(实测注入 style 全屏覆盖层 / data-file-cite)。
  // scheme 白名单在渲染层自己做,不依赖下游 sanitize 配置(实测同一条 javascript:
  // 直连 DOMPurify 被拦、走本文件配置却存活);非白名单 scheme 退化为纯文本。
  customRenderer.link = function (this: Renderer, token: Tokens.Link) {
    const label = this.parser.parseInline(token.tokens)
    if (!SAFE_HREF_RE.test(token.href)) return label
    const titleAttr = token.title ? ` title="${escapeHtml(token.title)}"` : ''
    return `<a href="${escapeHtml(token.href)}"${titleAttr} target="_blank" rel="noopener noreferrer" class="md-link">${label}</a>`
  }

  let fullHtml = ''
  try {
    fullHtml = marked.parse(rawText, {
      renderer: customRenderer,
      gfm: true,
      breaks: true
    }) as string
  } catch (err) {
    console.error('marked parse error:', err)
    return [{ type: 'html', content: purifier.sanitize(rawText, SANITIZE_CONFIG), key: 'fallback' }]
  }

  if (extracted.length === 0) {
    const clean = purifier.sanitize(fullHtml, SANITIZE_CONFIG)
    return clean.trim() ? [{ type: 'html', content: clean, key: 'html-single' }] : []
  }

  const nodes: RenderNode[] = []
  let remaining = fullHtml

  for (const block of extracted) {
    const marker =
      block.kind === 'code'
        ? `<div data-codeblock-id="${block.data.id}"></div>`
        : `<div data-tableblock-id="${block.data.id}"></div>`
    const idx = remaining.indexOf(marker)
    if (idx === -1) continue

    const before = remaining.slice(0, idx)
    if (before.trim()) {
      nodes.push({
        type: 'html',
        content: purifier.sanitize(before, SANITIZE_CONFIG),
        key: `html-before-${block.data.id}`
      })
    }

    if (block.kind === 'code') {
      nodes.push({
        type: 'code',
        code: block.data.code,
        language: block.data.language,
        key: `code-${block.data.id}`
      })
    } else {
      nodes.push({
        type: 'table',
        html: block.data.html,
        raw: block.data.raw,
        key: `table-${block.data.id}`
      })
    }

    remaining = remaining.slice(idx + marker.length)
  }

  if (remaining.trim()) {
    nodes.push({
      type: 'html',
      content: purifier.sanitize(remaining, SANITIZE_CONFIG),
      key: 'html-remaining'
    })
  }

  return nodes
}

/**
 * 流式 Markdown 块级增量缓存:
 * - 仅在闭合围栏之外的双换行边界切分稳定前缀块与末尾活跃块；未闭合围栏内部即使有空行也保持为同一块。
 * - 稳定前缀块按原文内容缓存完整解析结果(RenderNode[])，命中时按 LRU 刷新；
 *   每帧只把末尾活跃块交给 marked + DOMPurify。
 * - 终态或关闭开关时回退标准全文解析，跨块引用定义/松散列表/表格/代码块最终与全文结果一致。
 */
export interface StreamingMarkdownBlockSplit {
  stable: string[]
  active: string
}

interface FenceState {
  marker: string
  length: number
}

function matchOpeningFence(line: string): FenceState | null {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
  if (!match) return null
  const fence = match[1]
  // CommonMark: 反引号围栏的 info string 不允许再包含反引号(避免把行内代码误判为围栏)。
  if (fence[0] === '`' && match[2].includes('`')) return null
  return { marker: fence[0], length: fence.length }
}

function isClosingFence(line: string, fence: FenceState): boolean {
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
  if (!match) return false
  return match[1][0] === fence.marker && match[1].length >= fence.length
}

export function splitStreamingMarkdownBlocks(content: string): StreamingMarkdownBlockSplit {
  if (!content) return { stable: [], active: '' }

  const stable: string[] = []
  let openFence: FenceState | null = null
  let blockStart = 0
  let pos = 0

  while (pos < content.length) {
    const newlineIdx = content.indexOf('\n', pos)
    const lineEnd = newlineIdx === -1 ? content.length : newlineIdx
    let line = content.slice(pos, lineEnd)
    if (line.endsWith('\r')) line = line.slice(0, -1)
    const nextPos = newlineIdx === -1 ? content.length : newlineIdx + 1

    if (openFence) {
      if (isClosingFence(line, openFence)) openFence = null
    } else if (line.trim() === '') {
      // 空行(仅含空格/Tab 也算)且不在未闭合围栏内 → 前一段已经稳定。
      // 切片保留段落自身末尾换行，缓存 key 不随后续追加而变化。
      const block = content.slice(blockStart, pos)
      if (block.trim()) stable.push(block)
      blockStart = nextPos
    } else {
      const fence = matchOpeningFence(line)
      if (fence) openFence = fence
    }

    if (newlineIdx === -1) break
    pos = nextPos
  }

  return { stable, active: content.slice(blockStart) }
}

export const MARKDOWN_BLOCK_CACHE_LIMIT = 200

// 引用式链接定义会被处于更早稳定块里的引用使用；检测到定义时流式阶段也回退全文解析，
// 避免块级缓存看不到后文定义而输出未解析的 [text][ref]。
const REFERENCE_DEFINITION_RE = /^ {0,3}\[[^\]\n]+\]:/m

let incrementalEnabledOverride: boolean | null = null
const blockNodeCache = new Map<string, RenderNode[]>()
let blockCacheHits = 0
let blockCacheMisses = 0

export function setMarkdownIncrementalEnabled(enabled: boolean | null): void {
  incrementalEnabledOverride = enabled
}

export function isMarkdownIncrementalEnabled(): boolean {
  if (incrementalEnabledOverride !== null) return incrementalEnabledOverride
  try {
    const viteEnv = (import.meta as unknown as { env?: Record<string, string | boolean | undefined> }).env
    const flag = viteEnv?.VITE_MARKDOWN_INCREMENTAL
    if (flag === '0' || flag === 'false' || flag === false) return false
  } catch {
    /* import.meta.env 不可用时按默认开启处理 */
  }
  try {
    if (typeof localStorage !== 'undefined' && localStorage.getItem('nexus_markdown_incremental') === '0') {
      return false
    }
  } catch {
    /* localStorage 不可用(隐私模式/Node)时按默认开启处理 */
  }
  return true
}

export function getMarkdownIncrementalCacheStats(): {
  size: number
  hits: number
  misses: number
  limit: number
} {
  return {
    size: blockNodeCache.size,
    hits: blockCacheHits,
    misses: blockCacheMisses,
    limit: MARKDOWN_BLOCK_CACHE_LIMIT
  }
}

export function resetMarkdownIncrementalCache(): void {
  blockNodeCache.clear()
  blockCacheHits = 0
  blockCacheMisses = 0
}

function parseStableBlockCached(block: string): RenderNode[] {
  const cached = blockNodeCache.get(block)
  if (cached) {
    blockCacheHits++
    // LRU: 命中后刷新到 Map 末尾
    blockNodeCache.delete(block)
    blockNodeCache.set(block, cached)
    return cached
  }

  blockCacheMisses++
  const parsed = parseFullMarkdownToNodes(block, false)
  blockNodeCache.set(block, parsed)
  if (blockNodeCache.size > MARKDOWN_BLOCK_CACHE_LIMIT) {
    const oldest = blockNodeCache.keys().next().value
    if (oldest !== undefined) blockNodeCache.delete(oldest)
  }
  return parsed
}

function combineIncrementalNodes(nodeGroups: RenderNode[][]): RenderNode[] {
  const hasExtracted = nodeGroups.some((group) => group.some((node) => node.type !== 'html'))
  if (!hasExtracted) {
    let content = ''
    for (const group of nodeGroups) {
      for (const node of group) {
        if (node.type === 'html') content += node.content
      }
    }
    return content.trim() ? [{ type: 'html', content, key: 'html-single' }] : []
  }

  const nodes: RenderNode[] = []
  let htmlBuffer = ''
  let extractedIndex = 0

  for (const group of nodeGroups) {
    for (const node of group) {
      if (node.type === 'html') {
        htmlBuffer += node.content
        continue
      }

      const id = node.type === 'code' ? `cb-${extractedIndex}` : `tb-${extractedIndex}`
      if (htmlBuffer.trim()) {
        nodes.push({ type: 'html', content: htmlBuffer, key: `html-before-${id}` })
      }
      htmlBuffer = ''

      if (node.type === 'code') {
        nodes.push({
          type: 'code',
          code: node.code,
          language: node.language,
          key: `code-${id}`
        })
      } else {
        nodes.push({
          type: 'table',
          html: node.html,
          raw: node.raw,
          key: `table-${id}`
        })
      }
      extractedIndex++
    }
  }

  if (htmlBuffer.trim()) {
    nodes.push({ type: 'html', content: htmlBuffer, key: 'html-remaining' })
  }
  return nodes
}

export function parseMarkdownToNodes(content: string, isStreaming = false): RenderNode[] {
  if (!content || !content.trim()) return []

  // 终态必须走标准全文解析:跨块引用定义、表格与代码块的全局语义只在全文解析中最终收敛。
  // 含引用式链接定义时流式阶段也走全文解析，保证流式最终输出与终态一致。
  if (!isStreaming || !isMarkdownIncrementalEnabled() || REFERENCE_DEFINITION_RE.test(content)) {
    return parseFullMarkdownToNodes(content, isStreaming)
  }

  const { stable, active } = splitStreamingMarkdownBlocks(content)
  if (stable.length === 0) {
    return parseFullMarkdownToNodes(content, true)
  }

  const nodeGroups: RenderNode[][] = stable.map(parseStableBlockCached)
  if (active.trim()) {
    // 活跃块每帧重新解析(含未闭合围栏虚拟补全)，但不触碰已缓存的稳定前缀。
    nodeGroups.push(parseFullMarkdownToNodes(active, true))
  }
  return combineIncrementalNodes(nodeGroups)
}

interface MarkdownRendererProps {
  content: string
  isStreaming?: boolean
  className?: string
}

export const MarkdownRenderer: React.FC<MarkdownRendererProps> = memo(
  ({ content, isStreaming = false, className = '' }) => {
    const renderNodes = useMemo(() => {
      return parseMarkdownToNodes(content, isStreaming)
    }, [content, isStreaming])

    if (!renderNodes || renderNodes.length === 0) {
      return null
    }

    const handleLinkClick = (e: React.MouseEvent<HTMLDivElement>) => {
      // 引用跳转:path/to/file.ts:42 芯片 → 定位到文件(仅定位,不执行)
      const cite = (e.target as HTMLElement).closest('[data-file-cite]')
      if (cite) {
        const raw = cite.getAttribute('data-file-cite') || ''
        const filePath = raw.replace(/:\d+$/, '')
        e.preventDefault()
        e.stopPropagation()
        void window.electronAPI?.revealPath?.(filePath).then((ok) => {
          // 定位失败(工作区外/不存在)不再静默:明确告知,否则用户以为点了没反应
          if (ok === false) showToast(`未能在工作区中定位该文件:${filePath}`, 'error')
        })
        return
      }
      const anchor = (e.target as HTMLElement).closest('a')
      if (!anchor) return
      const href = anchor.getAttribute('href')
      if (href?.startsWith('docnav://block/')) {
        e.preventDefault()
        e.stopPropagation()
        const rawIndex = href.replace('docnav://block/', '')
        const blockIndex = parseInt(rawIndex, 10)
        if (!isNaN(blockIndex)) {
          // 确保打开右侧工作台（派发 nexus-word-focus）
          window.dispatchEvent(new CustomEvent('nexus-word-focus'))
          // 派发 nexus-word-navigate-block，通知 Word 画布平滑滚动至目标块
          window.dispatchEvent(
            new CustomEvent('nexus-word-navigate-block', {
              detail: { blockIndex }
            })
          )
        }
      }
    }

    return (
      <div className={`nexus-markdown ${className}`} onClick={handleLinkClick}>
        {renderNodes.map((node) => {
          if (node.type === 'code') {
            return <CodeBlock key={node.key} code={node.code} language={node.language} />
          }
          if (node.type === 'table') {
            return <TableBlock key={node.key} html={node.html} raw={node.raw} />
          }
          return (
            <div
              key={node.key}
              dangerouslySetInnerHTML={{ __html: node.content }}
            />
          )
        })}
      </div>
    )
  }
)

MarkdownRenderer.displayName = 'MarkdownRenderer'
export default MarkdownRenderer
