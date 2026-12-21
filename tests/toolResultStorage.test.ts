import { describe, expect, it } from 'bun:test'
import { buildLargeToolResultMessage, generatePreview } from '../src/main/agent/tools/ToolResultStorage'

describe('tool result preview truncation', () => {
  it('keeps both the beginning and end with a Codex-style middle marker', () => {
    const result = generatePreview('HEAD-' + 'x'.repeat(100) + '-TAIL', 20)

    expect(result.hasMore).toBe(true)
    expect(result.preview.startsWith('HEAD-')).toBe(true)
    expect(result.preview.endsWith('-TAIL')).toBe(true)
    expect(result.preview).toContain('chars truncated')
  })

  it('keeps UTF-8 boundaries while truncating', () => {
    const result = generatePreview('前缀-' + '中'.repeat(100) + '-后缀', 20)

    expect(result.hasMore).toBe(true)
    expect(result.preview).toContain('前缀-')
    expect(result.preview).toContain('-后缀')
    expect(result.preview).not.toContain('�')
  })

  it('returns the original content when it fits', () => {
    expect(generatePreview('short', 20)).toEqual({ preview: 'short', hasMore: false })
  })

  it('does not append a second legacy ellipsis after the Codex marker', () => {
    const message = buildLargeToolResultMessage({
      filepath: 'out.txt',
      originalSize: 100,
      isJson: false,
      preview: 'HEAD…90 chars truncated…TAIL',
      hasMore: true,
    })

    expect(message).toContain('HEAD…90 chars truncated…TAIL')
    expect(message).not.toContain('\n...\n')
  })
})
