/**
 * 轻量 Markdown → HTML（自动化邮件正文用，Batch 6）。
 * 设计边界：
 * - 先整体 HTML 转义再套有限的 Markdown 标签——LLM 输出视为不可信，<script> 等一律被转义。
 * - 支持：# ~ ###### 标题、- / * 无序列表、1. 有序列表、> 引用、--- 分隔线、
 *   **加粗**、`行内代码`、[文本](http(s)://链接)、空行分段。
 * - 不支持块级 HTML/表格/图片——邮件场景不需要，未识别行按段落原样转义输出。
 */

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function inline(md: string): string {
  return md
    .replace(/`([^`]+)`/g, (_, c) => `<code>${c}</code>`)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2">$1</a>')
}

/** Markdown → HTML 片段（无外层 html/body，供邮件模板拼装） */
export function renderMarkdownToHtml(md: string): string {
  const lines = escapeHtml(md.replace(/\r\n/g, '\n')).split('\n')
  const out: string[] = []
  let list: 'ul' | 'ol' | null = null
  let para: string[] = []

  const closeList = () => {
    if (list) {
      out.push(`</${list}>`)
      list = null
    }
  }
  const closePara = () => {
    if (para.length) {
      out.push(`<p>${inline(para.join(' '))}</p>`)
      para = []
    }
  }
  const heading = (level: number, text: string) =>
    `<h${level} style="margin:18px 0 8px;font-size:${level === 1 ? 19 : level === 2 ? 16 : 14}px;line-height:1.5">${inline(text)}</h${level}>`

  for (const raw of lines) {
    const line = raw.trimEnd()
    const t = line.trim()
    if (!t) {
      closeList()
      closePara()
      continue
    }
    const h = /^(#{1,4})\s+(.*)$/.exec(t)
    if (h) {
      closeList()
      closePara()
      out.push(heading(h[1].length, h[2]))
      continue
    }
    if (/^(-{3}|\*{3})$/.test(t)) {
      closeList()
      closePara()
      out.push('<hr style="border:none;border-top:1px solid #e5e5e5;margin:14px 0" />')
      continue
    }
    const ul = /^[-*]\s+(.*)$/.exec(t)
    if (ul) {
      closePara()
      if (list !== 'ul') {
        closeList()
        out.push('<ul style="margin:6px 0;padding-left:22px">')
        list = 'ul'
      }
      out.push(`<li style="margin:3px 0">${inline(ul[1])}</li>`)
      continue
    }
    const ol = /^(\d+)[.、]\s+(.*)$/.exec(t)
    if (ol) {
      closePara()
      if (list !== 'ol') {
        closeList()
        out.push('<ol style="margin:6px 0;padding-left:22px">')
        list = 'ol'
      }
      out.push(`<li style="margin:3px 0">${inline(ol[2])}</li>`)
      continue
    }
    const bq = /^&gt;\s?(.*)$/.exec(t)
    if (bq) {
      closeList()
      closePara()
      out.push(`<blockquote style="margin:6px 0;padding:4px 12px;border-left:3px solid #ddd;color:#555">${inline(bq[1])}</blockquote>`)
      continue
    }
    closeList()
    para.push(t)
  }
  closeList()
  closePara()
  return out.join('\n')
}
