// @vitest-environment jsdom
/**
 * P6-2: MarkdownRenderer 流式块级增量解析缓存回归测试
 *
 * 覆盖:
 * 1. 闭合围栏外的双换行切分(未闭合围栏内部空行不切分)
 * 2. 流式增量解析节点与终态标准全文解析 nodes/HTML 完全一致
 * 3. 终态回退全文解析,跨块引用定义最终生效
 * 4. 关闭开关回退全文解析;有界 LRU 200 块 + 稳定前缀命中统计
 * 5. 长文本流式解析耗时对比(增量缓存 vs 全量重解析)
 */
import React from 'react'
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { render, cleanup } from '@testing-library/react'
import {
  MarkdownRenderer,
  parseMarkdownToNodes,
  splitStreamingMarkdownBlocks,
  setMarkdownIncrementalEnabled,
  isMarkdownIncrementalEnabled,
  getMarkdownIncrementalCacheStats,
  resetMarkdownIncrementalCache,
  MARKDOWN_BLOCK_CACHE_LIMIT,
  type RenderNode
} from '../../src/renderer/src/components/MarkdownRenderer'

function buildMixedDocument(): string {
  return [
    '# Streaming Report',
    '',
    'Intro with **bold**, `src/app.ts:12`, and [site](https://example.com/docs).',
    '',
    '| Name | Value |\n| --- | --- |\n| alpha | 1 |\n| beta | 2 |',
    '',
    '```ts\nconst x = 1\n\nconst y = 2\n```',
    '',
    '- item one\n- item two',
    '',
    'Tail paragraph with <img src=x onerror=alert(1)> sanitized.'
  ].join('\n')
}

function buildLongMarkdown(blockCount: number): string[] {
  const blocks: string[] = []
  for (let i = 0; i < blockCount; i++) {
    if (i % 12 === 0) {
      blocks.push(
        [
          `| Key ${i} | Value ${i} | Notes |`,
          '| --- | ---: | :--- |',
          `| alpha-${i} | ${i * 3} | table row **${i}** with \`inline-${i}\` |`,
          `| beta-${i} | ${i * 7} | another row with [doc](https://example.com/${i}) |`
        ].join('\n')
      )
    } else if (i % 7 === 0) {
      blocks.push(
        [
          `\`\`\`ts`,
          `export const block${i} = (value: number) => {`,
          `  const first = value + ${i}`,
          '',
          `  return first * 2`,
          '}',
          '```'
        ].join('\n')
      )
    } else {
      blocks.push(
        `Paragraph ${i}: **bold-${i}** and *italic-${i}* with \`src/module-${i}.ts:${i + 1}\` ` +
          `plus a [reference ${i}](https://example.com/docs/${i}) and enough plain text to resemble a real streamed answer.`
      )
    }
  }
  return blocks
}

function buildStreamingPrefixes(blocks: string[]): string[] {
  const prefixes: string[] = []
  let prefix = ''
  for (const block of blocks) {
    const cut = Math.max(1, Math.floor(block.length / 2))
    const firstHalf = block.slice(0, cut)
    const secondHalf = block.slice(cut)

    prefix = prefix ? `${prefix}\n\n${firstHalf}` : firstHalf
    prefixes.push(prefix)

    prefix += secondHalf
    prefixes.push(prefix)
  }
  return prefixes
}

describe('P6-2: MarkdownRenderer 流式块级增量解析缓存', () => {
  beforeEach(() => {
    setMarkdownIncrementalEnabled(true)
    resetMarkdownIncrementalCache()
    window.localStorage.clear()
  })

  afterEach(() => {
    cleanup()
    setMarkdownIncrementalEnabled(true)
    resetMarkdownIncrementalCache()
    window.localStorage.clear()
  })

  it('仅在闭合围栏外的双换行边界切分稳定前缀块,未闭合围栏内部空行保持活跃块', () => {
    const fenced = [
      '# Intro',
      '',
      'Paragraph one.',
      '',
      '```ts',
      'const a = 1',
      '',
      'const b = 2',
      '```',
      '',
      'After fence'
    ].join('\n')

    const split = splitStreamingMarkdownBlocks(fenced)
    expect(split.stable).toHaveLength(3)
    expect(split.stable[0]).toContain('# Intro')
    expect(split.stable[1]).toContain('Paragraph one.')
    expect(split.stable[2]).toContain('const a = 1\n\nconst b = 2')
    expect(split.active).toBe('After fence')

    const withTrailingBlank = fenced + '\n\n'
    const settled = splitStreamingMarkdownBlocks(withTrailingBlank)
    expect(settled.stable).toHaveLength(4)
    expect(settled.stable[3]).toBe('After fence\n')
    expect(settled.active).toBe('')

    const unclosed = 'Before\n\n```js\nline1\n\nline2'
    const openSplit = splitStreamingMarkdownBlocks(unclosed)
    expect(openSplit.stable).toHaveLength(1)
    expect(openSplit.active).toBe('```js\nline1\n\nline2')
  })

  it('流式增量解析的 nodes 与终态全文解析完全一致,且逐帧渲染 HTML 与终态一致', () => {
    const finalContent = buildMixedDocument()

    const streamingNodes = parseMarkdownToNodes(finalContent, true)
    const terminalNodes = parseMarkdownToNodes(finalContent, false)
    expect(streamingNodes).toEqual(terminalNodes)
    expect(streamingNodes.some((node) => node.type === 'table')).toBe(true)
    expect(streamingNodes.some((node) => node.type === 'code')).toBe(true)

    const { container, rerender } = render(<MarkdownRenderer content="Warmup" isStreaming />)
    const prefixes = buildStreamingPrefixes([
      '# Streaming Report',
      'Intro with **bold**, `src/app.ts:12`, and [site](https://example.com/docs).',
      '| Name | Value |\n| --- | --- |\n| alpha | 1 |\n| beta | 2 |',
      '```ts\nconst x = 1\n\nconst y = 2\n```',
      '- item one\n- item two',
      'Tail paragraph with <img src=x onerror=alert(1)> sanitized.'
    ])
    for (const prefix of prefixes) {
      rerender(<MarkdownRenderer content={prefix} isStreaming />)
    }
    const streamingFinalHtml = container.innerHTML
    rerender(<MarkdownRenderer content={finalContent} isStreaming />)
    expect(container.innerHTML).toBe(streamingFinalHtml)

    cleanup()
    const terminalView = render(<MarkdownRenderer content={finalContent} isStreaming={false} />)
    expect(terminalView.container.innerHTML).toBe(streamingFinalHtml)
    expect(parseMarkdownToNodes(finalContent, true)).toEqual(terminalNodes)
  })

  it('终态 isStreaming=false 回退全文解析,跨块引用定义在流式终态与终态输出完全一致', () => {
    const refDoc = [
      'Read the [handbook][guide] for details.',
      '',
      '[guide]: https://example.com/guide',
      '',
      '```txt',
      'reference body',
      '```'
    ].join('\n')

    const streamingRefNodes = parseMarkdownToNodes(refDoc, true)
    const terminalNodes = parseMarkdownToNodes(refDoc, false)
    expect(streamingRefNodes).toEqual(terminalNodes)
    const html = terminalNodes
      .filter((node): node is Extract<RenderNode, { type: 'html' }> => node.type === 'html')
      .map((node) => node.content)
      .join('')
    expect(html).toContain('<a href="https://example.com/guide"')
    expect(html).not.toContain('[handbook][guide]')

    const { container, rerender } = render(<MarkdownRenderer content={refDoc} isStreaming />)
    rerender(<MarkdownRenderer content={refDoc} isStreaming={false} />)
    const anchor = container.querySelector('a.md-link') as HTMLAnchorElement | null
    expect(anchor?.getAttribute('href')).toBe('https://example.com/guide')
    expect(container.textContent).toContain('handbook')
  })

  it('关闭开关立即回退全文解析且不写入块缓存', () => {
    const doc = ['# Title', 'Paragraph A', '```ts\nconst x = 1\n```', 'Tail'].join('\n\n') + '\n\n'

    setMarkdownIncrementalEnabled(false)
    expect(isMarkdownIncrementalEnabled()).toBe(false)
    const disabledNodes = parseMarkdownToNodes(doc, true)
    expect(getMarkdownIncrementalCacheStats()).toMatchObject({
      size: 0,
      hits: 0,
      misses: 0
    })

    setMarkdownIncrementalEnabled(true)
    expect(isMarkdownIncrementalEnabled()).toBe(true)
    const enabledNodes = parseMarkdownToNodes(doc, true)
    expect(enabledNodes).toEqual(disabledNodes)
    expect(getMarkdownIncrementalCacheStats().size).toBeGreaterThan(0)

    // 运行时 localStorage 开关(不改构建):清除代码覆盖后读 nexus_markdown_incremental=0 回退全文解析
    setMarkdownIncrementalEnabled(null)
    window.localStorage.setItem('nexus_markdown_incremental', '0')
    expect(isMarkdownIncrementalEnabled()).toBe(false)
    window.localStorage.removeItem('nexus_markdown_incremental')
    expect(isMarkdownIncrementalEnabled()).toBe(true)
  })

  it('稳定前缀块按内容缓存命中,缓存数量受 200 块有界 LRU 限制', () => {
    const doc = ['# Title', 'Paragraph A', '```ts\nconst x = 1\n```', 'Tail'].join('\n\n') + '\n\n'

    parseMarkdownToNodes(doc, true)
    const first = getMarkdownIncrementalCacheStats()
    expect(first).toMatchObject({ size: 4, hits: 0, misses: 4, limit: MARKDOWN_BLOCK_CACHE_LIMIT })

    parseMarkdownToNodes(doc, true)
    const second = getMarkdownIncrementalCacheStats()
    expect(second).toMatchObject({ size: 4, hits: 4, misses: 4, limit: 200 })

    resetMarkdownIncrementalCache()
    const blocks = Array.from({ length: 215 }, (_, i) => `Unique block ${i} with **bold-${i}**`)
    parseMarkdownToNodes(blocks.join('\n\n') + '\n\n', true)
    const bounded = getMarkdownIncrementalCacheStats()
    expect(bounded.limit).toBe(200)
    expect(bounded.size).toBe(200)
    expect(bounded.misses).toBe(215)
  })

  it('长文本流式解析耗时对比:增量缓存显著低于每帧全文重解析', () => {
    const blocks = buildLongMarkdown(40)
    const prefixes = buildStreamingPrefixes(blocks)
    const finalContent = prefixes[prefixes.length - 1]

    // 预热 marked / DOMPurify 路径,避免首次 JIT 噪声主导差异
    const warmBlocks = buildLongMarkdown(6)
    parseMarkdownToNodes(buildStreamingPrefixes(warmBlocks).join('\n\n'), true)
    parseMarkdownToNodes(buildStreamingPrefixes(warmBlocks).join('\n\n'), false)

    const measure = (incremental: boolean) => {
      resetMarkdownIncrementalCache()
      setMarkdownIncrementalEnabled(incremental)
      const started = performance.now()
      let nodes: RenderNode[] = []
      for (const prefix of prefixes) {
        nodes = parseMarkdownToNodes(prefix, true)
      }
      return {
        elapsedMs: performance.now() - started,
        nodes,
        stats: getMarkdownIncrementalCacheStats()
      }
    }

    const full = measure(false)
    const incremental = measure(true)
    setMarkdownIncrementalEnabled(true)

    expect(incremental.nodes).toEqual(full.nodes)
    expect(incremental.stats.hits).toBeGreaterThan(0)
    expect(incremental.stats.misses).toBeLessThanOrEqual(blocks.length)
    expect(full.stats.hits + full.stats.misses).toBe(0)

    // 仅做宽松下限断言避免机器抖动误报;真实对比数据由日志输出/报告记录。
    expect(incremental.elapsedMs).toBeLessThan(full.elapsedMs)
    console.log(
      `[P6-2] long-text streaming parse: full=${full.elapsedMs.toFixed(1)}ms, ` +
        `incremental=${incremental.elapsedMs.toFixed(1)}ms, ` +
        `speedup=${(full.elapsedMs / Math.max(incremental.elapsedMs, 0.001)).toFixed(2)}x, ` +
        `blocks=${blocks.length}, steps=${prefixes.length}, ` +
        `cacheHits=${incremental.stats.hits}, cacheMisses=${incremental.stats.misses}`
    )
  }, 20000)
})