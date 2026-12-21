// @vitest-environment happy-dom
/**
 * 来源引用（方案 1，对齐 ZCode 实现）：
 * - 提示词层：文件引用 `file_path:line_number`（可点击）+ 证据标准 + WebSearch 的 Sources 行
 *   （ZCode 出处：context/sections/identity.ts:39、workflow-actor.ts:31、tool/handlers/websearch.ts:40）
 * - 渲染层：链接蓝色下划线（markup.link）、行内代码芯片（markup.raw.inline）、
 *   `path:line` 芯片可点击 → revealPath 定位文件
 */
import React from 'react'
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, fireEvent, screen, cleanup } from '@testing-library/react'
import { MarkdownRenderer } from '../../src/renderer/src/components/MarkdownRenderer'

describe('来源引用渲染（对齐 ZCode markdown 样式）', () => {
  beforeEach(() => {
    ;(window as unknown as Record<string, unknown>).electronAPI = { revealPath: vi.fn(async () => true) }
  })
  afterEach(() => {
    cleanup()
    ;(window as unknown as Record<string, unknown>).electronAPI = undefined
  })

  it('链接渲染为 md-link(蓝色下划线) + target=_blank', () => {
    const { container } = render(<MarkdownRenderer content="see [docs](https://example.com/a)" />)
    const a = container.querySelector('a.md-link') as HTMLAnchorElement
    expect(a).toBeTruthy()
    expect(a.getAttribute('href')).toBe('https://example.com/a')
    expect(a.getAttribute('target')).toBe('_blank')
    expect(a.getAttribute('rel')).toContain('noopener')
  })

  it('行内代码渲染为 md-code-chip 芯片', () => {
    const { container } = render(<MarkdownRenderer content="use `bun test` here" />)
    const chip = container.querySelector('code.md-code-chip')
    expect(chip).toBeTruthy()
    expect(chip?.textContent).toBe('bun test')
    expect(chip?.hasAttribute('data-file-cite')).toBe(false)
  })

  it('path:line 行内代码 → 可点击引用芯片(data-file-cite);点击调 revealPath(去掉行号)', () => {
    const { container } = render(<MarkdownRenderer content="见 `src/main/index.ts:42` 的实现" />)
    const cite = container.querySelector('[data-file-cite]') as HTMLElement
    expect(cite).toBeTruthy()
    expect(cite.getAttribute('data-file-cite')).toBe('src/main/index.ts:42')

    fireEvent.click(cite)
    expect((window as unknown as { electronAPI: { revealPath: ReturnType<typeof vi.fn> } }).electronAPI.revealPath)
      .toHaveBeenCalledWith('src/main/index.ts')
  })

  it('非 path:line 形态(如 a:b、纯文件名)不标记为引用', () => {
    const { container } = render(<MarkdownRenderer content="`README.md` 与 `key:value`" />)
    expect(container.querySelector('[data-file-cite]')).toBeNull()
  })

  it('Sources 段渲染为链接组(ZCode WebSearch 约定的收尾格式)', () => {
    const { container } = render(
      <MarkdownRenderer content={'Done.\n\nSources: [todo-tracking](https://code.claude.com/docs/en/agent-sdk/todo-tracking) · [SDK](https://github.com/anthropics/claude-agent-sdk-typescript)'} />
    )
    const links = container.querySelectorAll('a.md-link')
    expect(links.length).toBe(2)
    expect(links[0].getAttribute('href')).toContain('code.claude.com')
  })
})

describe('审查回归:转义 / 注入 / 误判 / 边界', () => {
  beforeEach(() => {
    ;(window as unknown as Record<string, unknown>).electronAPI = { revealPath: vi.fn(async () => true) }
  })
  afterEach(() => {
    cleanup()
    ;(window as unknown as Record<string, unknown>).electronAPI = undefined
  })

  it('行内代码里的 HTML 必须被转义(不渲染成真标签)', () => {
    const { container } = render(<MarkdownRenderer content={'`<img src=x onerror=alert(1)>` and `<a href="https://evil.com">x</a>`'} />)
    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector('code.md-code-chip a')).toBeNull()
    const chips = container.querySelectorAll('code.md-code-chip')
    expect(chips[0].textContent).toContain('<img')
    expect(chips[1].textContent).toContain('<a href')
  })

  it('link 的 title 不能逃逸属性(引号注入 style/data-*)', () => {
    const { container } = render(
      <MarkdownRenderer content={`[x](https://a.com 't" style="position:fixed;inset:0" data-file-cite="/etc/passwd')`} />
    )
    const a = container.querySelector('a.md-link') as HTMLAnchorElement
    expect(a).toBeTruthy()
    expect(a.getAttribute('style')).toBeNull()
    expect(a.hasAttribute('data-file-cite')).toBe(false)
    fireEvent.click(a)
    expect((window as unknown as { electronAPI: { revealPath: ReturnType<typeof vi.fn> } }).electronAPI.revealPath).not.toHaveBeenCalled()
  })

  it('引用误判:URL 端口 / IP / 版本号 / 协议前缀 不标为可点击', () => {
    const { container } = render(
      <MarkdownRenderer content={'`example.com:8080` `127.0.0.1:8080` `v1.2.3:45` `https://x.com/a.js:1` `2.5:1`'} />
    )
    expect(container.querySelector('[data-file-cite]')).toBeNull()
  })

  it('javascript:/data: URI 不产生可点击链接', () => {
    const { container } = render(<MarkdownRenderer content={'[c](javascript:alert(1)) [d](data:text/html,<b>x</b>)'} />)
    for (const a of container.querySelectorAll('a')) {
      expect(a.getAttribute('href') || '').not.toMatch(/javascript:|data:/i)
    }
  })

  it('含引号的路径形态不被标记(属性值安全)', () => {
    const { container } = render(<MarkdownRenderer content={'`a".ts:1`'} />)
    expect(container.querySelector('[data-file-cite]')).toBeNull()
  })
})
