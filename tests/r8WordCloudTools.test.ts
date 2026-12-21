import { afterAll, describe, expect, test } from 'bun:test'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { buildBlankDocx, parseDocx } from '../src/packages/docx-engine'
import {
  docxImageSearchTool,
  docxGenerateImageTool,
  createDocxWriteDocumentTool,
  imageSearch,
} from '../src/main/agent/tools/wordCloudTools'
import { wordTools, closeHeadlessSessions } from '../src/main/agent/tools/wordTools'
import { docxCreateTool } from '../src/main/agent/tools/docxTools'
import { MockLLMProvider } from '../src/main/agent/providers/LLMProvider'

/**
 * R8-D 门禁：异步/云尾部工具。
 *
 * 捕获的真实故障：image_search 后端不可达被误读为空画廊（模型编造图片选
 * 择）、generate_image 未配置仍被承诺、write_document 生成内容未落盘或
 * 落了非受限 HTML、docx_create content 模式格式丢失。
 */

const ctx = { workspaceRoot: process.cwd(), sessionId: 'r8d', toolCallId: 'r8d' } as never

afterAll(() => closeHeadlessSessions())

describe('R8-D: 目录与分类', () => {
  test('wordTools 含 insert_image（29 个）', () => {
    expect(wordTools.map((t) => t.name)).toContain('docx_insert_image')
    expect(wordTools).toHaveLength(29)
  })

  test('generate_image 未配置 provider → 诚实报错（不假装可用）', async () => {
    expect(docxGenerateImageTool.description).toContain('NOT AVAILABLE')
    await expect(docxGenerateImageTool.execute({ prompt: 'x' }, ctx)).rejects.toThrow(
      'no image-generation provider',
    )
  })
})

describe('R8-D: docx_image_search（真实 DuckDuckGo 后端）', () => {
  test(
    '真实查询返回 imageUrl 条目列表',
    async () => {
      const r = await imageSearch('office desk photo', 3)
      if (r.method === 'error') {
        // 网络不可达必须显式暴露为 service error（不是空画廊）
        expect(r.error).toBeDefined()
        return
      }
      expect(r.images.length).toBeGreaterThan(0)
      expect(r.images[0]!.imageUrl).toMatch(/^https?:\/\//)
    },
    60_000,
  )

  test('空 query 拒绝', async () => {
    await expect(docxImageSearchTool.execute({ query: '' }, ctx)).rejects.toThrow(
      'query must not be empty',
    )
  })
})

describe('R8-D: docx_write_document（Mock provider → 真实 headless 落盘）', () => {
  const FRAGMENT = '<h1>Writer Test</h1><p>written by the <strong>one-shot writer</strong></p>'
  const provider = new MockLLMProvider()
  provider.queueResponse({ content: '```html\n' + FRAGMENT + '\n```' })
  const tool = createDocxWriteDocumentTool({
    getProvider: () => provider,
    openSession: (full) =>
      import('../src/main/agent/tools/wordTools').then((m) => m.openHeadlessSessionForTool(full)),
    writeGenerated: (doc, html, position) =>
      import('../src/main/docx/headless/headlessDocument').then((m) =>
        m.writeGenerated(doc, html, position),
      ),
  })
  let tmp = ''
  let file = ''

  test('生成 → 落盘 → 重解析（围栏剥离 + 全文替换语义）', async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'r8d-'))
    file = path.join(tmp, 'w.docx')
    await fs.writeFile(file, await buildBlankDocx())
    const out = await tool.execute(
      { filePath: file, plan: 'one heading, one paragraph about the writer', title: 'Writer Test' },
      ctx,
    )
    expect(out).toContain('Content written by the system (2 block(s))')
    const reparsed = await parseDocx(new Uint8Array(await fs.readFile(file)))
    const text = reparsed.blocks
      .map((b: { runs?: Array<{ text?: string }> }) => (b.runs ?? []).map((r) => r.text ?? '').join(''))
      .join('|')
    expect(text).toContain('one-shot writer')
    // 生成路径不残留旧空段
    expect(reparsed.blocks.filter((b: { hidden?: boolean }) => !b.hidden)).toHaveLength(2)
    await fs.rm(tmp, { recursive: true, force: true })
  })

  test('无 provider → 报错不动文档', async () => {
    const noProviderTool = createDocxWriteDocumentTool({
      getProvider: () => null,
      openSession: () => Promise.reject(new Error('unreachable')),
      writeGenerated: () => 0,
    })
    await expect(
      noProviderTool.execute({ filePath: 'x.docx', plan: 'p' }, ctx),
    ).rejects.toThrow('no language-model provider')
  })
})

describe('R8-D: docx_create content 模式（create_document 对齐）', () => {
  test('受限 HTML 全格式落盘', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'r8d-create-'))
    const file = path.join(tmp, 'created.docx')
    const out = await docxCreateTool.execute(
      {
        filePath: file,
        content: '<h1>Quarterly</h1><p>revenue up <em>sharply</em></p>',
      },
      ctx,
    )
    expect(out).toContain('content mode')
    const reparsed = await parseDocx(new Uint8Array(await fs.readFile(file)))
    const heading = reparsed.blocks[0]!
    expect(heading.type).toBe('heading')
    expect((heading.runs ?? []).map((r: { text?: string }) => r.text ?? '').join('')).toBe('Quarterly')
    const para = reparsed.blocks[1]!
    expect((para.runs ?? []).some((r: { italic?: boolean }) => r.italic)).toBe(true)
    await fs.rm(tmp, { recursive: true, force: true })
  })

  test('两种模式都缺 → 明确报错', async () => {
    await expect(
      docxCreateTool.execute({ filePath: 'x.docx' } as never, ctx),
    ).rejects.toThrow('give `content`')
  })
})
