import { describe, it, expect } from 'bun:test'
import { renderMarkdownToHtml, escapeHtml } from '../src/main/notifications/markdown'

/**
 * 邮件 Markdown 渲染回归（Batch 6 追加：邮件 HTML 化）。
 * LLM 输出视为不可信：先整体转义，再套白名单标签；链接仅 http(s)。
 */

describe('renderMarkdownToHtml — 基础排版', () => {
  it('标题/加粗/列表/链接（ZCode 简报形态）', () => {
    const md = '## 近24小时要闻\n\n**一、OpenAI 收紧内容管控**，细节见 [TechCrunch](https://techcrunch.com/x)。\n\n- 条目 A\n- 条目 B'
    const html = renderMarkdownToHtml(md)
    expect(html).toContain('<h2')
    expect(html).toContain('<strong>一、OpenAI 收紧内容管控</strong>')
    expect(html).toContain('<a href="https://techcrunch.com/x">TechCrunch</a>')
    expect(html).toContain('<ul')
    expect(html).toContain('<li')
  })

  it('有序列表与分隔线', () => {
    const html = renderMarkdownToHtml('1. 第一条\n2. 第二条\n\n---')
    expect(html).toContain('<ol')
    expect(html).toContain('<li')
    expect(html).toContain('<hr')
  })
})

describe('renderMarkdownToHtml — 不可信输入转义', () => {
  it('HTML/脚本注入被转义，不产生可执行标签', () => {
    const html = renderMarkdownToHtml('hello <script>alert(1)</script> & <img src=x onerror=alert(2)>')
    expect(html).not.toContain('<script>')
    expect(html).not.toContain('<img')
    expect(html).toContain('&lt;script&gt;')
  })

  it('非 http(s) 链接不生成 <a>（javascript: 留作转义纯文本）', () => {
    const html = renderMarkdownToHtml('[点我](javascript:alert(1))')
    expect(html).not.toContain('<a ')
    expect(html).not.toContain('href="javascript')
  })
})
