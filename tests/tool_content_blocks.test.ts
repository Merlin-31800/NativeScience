import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { ToolRegistry } from '../src/main/agent/tools/ToolRegistry'
import { viewImageTool } from '../src/main/agent/tools/viewImageTool'
import { anthropicToolContent } from '../src/main/agent/providers/AnthropicProvider'
import { geminiToolAttachmentParts } from '../src/main/agent/providers/GeminiProvider'
import { transcriptToModelMessages } from '../src/main/session/turnJournal'
import { responsesToolAttachmentItems } from '../src/main/agent/providers/ResponsesProvider'
import { viewFileTool } from '../src/main/agent/tools/fileTools'
import { truncateToolContentBlocks } from '../src/main/agent/tools/ToolResultStorage'

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
)

describe('typed tool content blocks', () => {
  it('keeps legacy output while returning an image block', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-tool-content-'))
    const imagePath = path.join(root, 'pixel.png')
    await fs.writeFile(imagePath, PNG_1X1)
    const registry = new ToolRegistry()
    registry.registerTool(viewImageTool)

    const result = await registry.executeTool('view_image', { path: imagePath }, { workspaceRoot: root, toolCallId: 'img-1' })
    expect(result.isError).toBe(false)
    expect(result.output).toContain('Dimensions: 1x1')
    expect(result.content?.some((block) => block.type === 'image')).toBe(true)
  })

  it('routes PDF inspection to Bash instead of a Read-specific parser', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-pdf-tool-'))
    const pdfPath = path.join(root, 'sample.pdf')
    await fs.writeFile(pdfPath, Buffer.from('%PDF-1.7\nplaceholder'))
    await expect(viewFileTool.execute!({ file_path: pdfPath }, { workspaceRoot: root } as any))
      .rejects.toThrow('Use Bash with an appropriate tool to inspect it.')
  })

  it('maps typed images to Anthropic tool_result blocks', () => {
    const mapped = anthropicToolContent([
      { type: 'text', text: 'inspect this' },
      { type: 'image', dataUrl: `data:image/png;base64,${PNG_1X1.toString('base64')}`, mimeType: 'image/png' }
    ], 'fallback') as any[]
    expect(mapped).toHaveLength(2)
    expect(mapped[1]).toMatchObject({ type: 'image', source: { type: 'base64', media_type: 'image/png' } })
  })

  it('maps typed image attachments to Gemini inlineData parts', () => {
    const parts = geminiToolAttachmentParts([
      { type: 'image', dataUrl: `data:image/png;base64,${PNG_1X1.toString('base64')}`, mimeType: 'image/png' }
    ])
    expect(parts).toEqual([{ inlineData: { mimeType: 'image/png', data: PNG_1X1.toString('base64') } }])
  })

  it('maps typed image attachments to Responses input_image items', () => {
    expect(responsesToolAttachmentItems([
      { type: 'image', dataUrl: `data:image/png;base64,${PNG_1X1.toString('base64')}`, mimeType: 'image/png', detail: 'high' }
    ])).toEqual([{
      role: 'user',
      content: [
        { type: 'input_text', text: 'Tool output attachment:' },
        { type: 'input_image', image_url: `data:image/png;base64,${PNG_1X1.toString('base64')}`, detail: 'high' }
      ]
    }])
  })

  it('preserves typed blocks when replaying a persisted transcript', async () => {
    const messages = await transcriptToModelMessages([{
      id: 'assistant-1',
      role: 'assistant',
      content: '',
      timestamp: 1,
      toolCalls: [{ id: 'call-1', name: 'view_image', arguments: {} }],
      toolResults: [{
        toolCallId: 'call-1',
        name: 'view_image',
        output: 'Image: pixel.png',
        content: [{ type: 'image', dataUrl: `data:image/png;base64,${PNG_1X1.toString('base64')}`, mimeType: 'image/png' }],
        isError: false
      }]
    }])
    expect(messages[1]?.toolContent?.[0]?.type).toBe('image')
  })

  it('truncates typed text blocks without dropping image blocks', async () => {
    const registry = new ToolRegistry()
    registry.registerTool({
      name: 'typed_payload',
      description: 'test typed payload',
      parameters: z.object({}),
      maxResultSizeChars: 20,
      execute: async () => ({
        output: 'legacy fallback',
        content: [
          { type: 'text', text: 'HEAD-' + 'x'.repeat(100) + '-TAIL' },
          { type: 'image', dataUrl: `data:image/png;base64,${PNG_1X1.toString('base64')}`, mimeType: 'image/png' },
          { type: 'text', text: 'second text item' }
        ]
      })
    })

    const result = await registry.executeTool('typed_payload', {}, {
      workspaceRoot: await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-typed-budget-')),
      toolCallId: 'typed-1'
    })
    expect(result.content?.[0]).toMatchObject({ type: 'text' })
    expect(result.content?.[0]?.type === 'text' && result.content[0].text).toContain('HEAD-')
    expect(result.content?.[0]?.type === 'text' && result.content[0].text).toContain('-TAIL')
    expect(result.content?.some((block) => block.type === 'image')).toBe(true)
    expect(result.content?.some((block) => block.type === 'text' && block.text.includes('omitted 1 text items'))).toBe(true)
  })

  it('uses one UTF-8 budget for legacy output and typed content', async () => {
    const registry = new ToolRegistry()
    registry.registerTool({
      name: 'cjk_payload',
      description: 'test CJK payload',
      parameters: z.object({}),
      maxResultSizeChars: 20,
      execute: async () => ({
        output: '中'.repeat(30),
        content: [{ type: 'text', text: '中'.repeat(30) }]
      })
    })

    const result = await registry.executeTool('cjk_payload', {}, {
      workspaceRoot: await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-cjk-budget-')),
      toolCallId: 'cjk-1'
    })
    expect(result.output).toContain('<persisted-output>')
    expect(result.content?.[0]?.type === 'text' && result.content[0].text).toContain('Warning: truncated output (original token count: 23)')
  })

  it('merges all-text blocks for truncation and drops empty text blocks', () => {
    const result = truncateToolContentBlocks([
      { type: 'text', text: '' },
      { type: 'text', text: 'a'.repeat(20) },
      { type: 'text', text: 'b'.repeat(20) }
    ], 20)
    expect(result).toHaveLength(1)
    expect(result?.[0]).toMatchObject({ type: 'text' })
    expect(result?.[0]?.type === 'text' && result[0].text).toContain('Warning: truncated output (original token count: 11)')
  })
})
