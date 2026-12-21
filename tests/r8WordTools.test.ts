import { afterAll, describe, expect, test } from 'bun:test'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { buildBlankDocx, parseDocx } from '../src/packages/docx-engine'
import { AGENT_TOOLS } from '../src/renderer/src/components/word/ai/tools'
import { wordTools, closeHeadlessSessions, WORD_EDIT_TOOLS, WORD_READ_ONLY_TOOLS } from '../src/main/agent/tools/wordTools'
import { toolToJSONSchema } from '../src/main/agent/utils/toolSchemas'
import { EDIT_TOOLS, READ_ONLY_TOOLS } from '../src/main/agent/permissions/PermissionEngine'

/**
 * R8-C 门禁：主进程 wordTools 目录 = 渲染层 AGENT_TOOLS 的忠实投影 +
 * filePath 注入 + live/headless 双模路由的 headless 侧真实往返。
 *
 * 捕获的真实故障：目录漂移（上游加/改名工具后 wordTools 落下）、schema
 * 复制走样（properties/required 丢失）、passthrough zod 共享实例导致
 * schema 缓存串台、headless 路由只改内存不落盘。
 */

const EXPECTED = [
  'docx_get_context', 'docx_read_blocks', 'docx_insert_content', 'docx_replace_blocks',
  'docx_replace_selection', 'docx_apply_ops', 'docx_read_revisions', 'docx_accept_changes',
  'docx_reject_changes', 'docx_read_comments', 'docx_reply_comment', 'docx_resolve_comment',
  'docx_add_comment', 'docx_delete_comment', 'docx_insert_footnote', 'docx_insert_endnote',
  'docx_delete_note', 'docx_edit_note', 'docx_read_notes', 'docx_insert_chart', 'docx_edit_chart',
  'docx_set_header_footer', 'docx_set_page_setup', 'docx_insert_section_break',
  'docx_define_style', 'docx_list_styles', 'docx_set_watermark', 'docx_insert_text_box',
  'docx_insert_picture', 'docx_insert_image',
]

const ctx = { workspaceRoot: process.cwd(), sessionId: 'r8c', toolCallId: 'r8c' } as never

afterAll(() => closeHeadlessSessions())

describe('R8-C: wordTools 目录契约', () => {
  test('30 个工具名精确对照（GenOffice 同步子集 + insert_image 的 docx_ 前缀投影）', () => {
    expect(wordTools.map((t) => t.name).sort()).toEqual([...EXPECTED].sort())
  })

  test('每个工具 schema = AGENT_TOOLS 原样 + filePath 必填首参（单一事实源）', () => {
    // 名字映射固定，抽代表性工具对逐一验证 schema 属性集与 required
    const byName = new Map(wordTools.map((t) => [t.name, t]))
    const pairs: Array<[string, string]> = [
      ['docx_read_blocks', 'read_blocks'],
      ['docx_insert_content', 'insert_content'],
      ['docx_replace_blocks', 'replace_blocks'],
      ['docx_apply_ops', 'apply_ops'],
      ['docx_accept_changes', 'accept_changes'],
      ['docx_add_comment', 'add_comment'],
      ['docx_set_page_setup', 'set_page_setup'],
      ['docx_insert_picture', 'insert_picture'],
      ['docx_edit_note', 'edit_note'],
    ]
    for (const [ours, genoffice] of pairs) {
      const tool = byName.get(ours)!
      const src = AGENT_TOOLS.find((t) => t.name === genoffice)!.inputSchema as {
        properties: Record<string, unknown>
        required?: string[]
      }
      const schema = tool.parametersJsonSchema as {
        properties: Record<string, unknown>
        required: string[]
      }
      expect(schema.properties.filePath).toBeDefined()
      for (const key of Object.keys(src.properties)) {
        expect(schema.properties[key]).toEqual(src.properties[key])
      }
      expect(schema.required).toEqual(['filePath', ...(src.required ?? [])])
    }
  })

  test('toolToJSONSchema 优先 parametersJsonSchema 且多工具不串缓存', () => {
    const a = toolToJSONSchema(wordTools.find((t) => t.name === 'docx_read_blocks')!)
    const b = toolToJSONSchema(wordTools.find((t) => t.name === 'docx_insert_content')!)
    expect(Object.keys(a.properties)).toContain('startBlockIndex')
    expect(Object.keys(b.properties)).toContain('html')
    expect(Object.keys(a.properties)).not.toContain('html')
    expect(a.required).toContain('filePath')
  })

  test('权限分类完整进入 PermissionEngine 名单', () => {
    for (const name of WORD_READ_ONLY_TOOLS) expect(READ_ONLY_TOOLS.has(name)).toBe(true)
    for (const name of WORD_EDIT_TOOLS) expect(EDIT_TOOLS.has(name)).toBe(true)
  })
})

describe('R8-C: headless 路由真实往返（无画布环境自动落 headless）', () => {
  let tmp = ''
  let file = ''

  test('准备：空白 docx 落盘', async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'r8c-'))
    file = path.join(tmp, 'doc.docx')
    await fs.writeFile(file, await buildBlankDocx())
  })

  test('docx_get_context 读到块列表', async () => {
    const tool = wordTools.find((t) => t.name === 'docx_get_context')!
    const out = await tool.execute({ filePath: file }, ctx)
    expect(out).toContain('The document has')
  })

  test('docx_insert_content 落盘：执行后磁盘字节真实变化', async () => {
    const before = (await fs.readFile(file)).length
    const tool = wordTools.find((t) => t.name === 'docx_insert_content')!
    const out = await tool.execute(
      { filePath: file, html: '<h2>R8C</h2><p>inserted via wordTools</p>' },
      ctx,
    )
    expect(out).toContain('Inserted 2 block(s)')
    const after = await fs.readFile(file)
    expect(after.length).not.toBe(before)
    const reparsed = await parseDocx(new Uint8Array(after))
    const text = reparsed.blocks
      .map((b: { runs?: Array<{ text?: string }> }) => (b.runs ?? []).map((r) => r.text ?? '').join(''))
      .join('|')
    expect(text).toContain('inserted via wordTools')
  })

  test('docx_read_blocks 读回受限 HTML（同一 headless 会话复用）', async () => {
    const tool = wordTools.find((t) => t.name === 'docx_read_blocks')!
    const out = await tool.execute({ filePath: file, startBlockIndex: 0, endBlockIndex: 1 }, ctx)
    expect(out).toContain('<h2>R8C</h2>')
  })

  test('docx_apply_ops 经路由执行（原子批 + 落盘）', async () => {
    const tool = wordTools.find((t) => t.name === 'docx_apply_ops')!
    const out = await tool.execute(
      {
        filePath: file,
        ops: [{ op: 'setFont', target: { nodeType: 'docHeading' }, color: '#0000FF' }],
      },
      ctx,
    )
    expect(out).toContain('Updated text style on 1 block')
    const reparsed = await parseDocx(new Uint8Array(await fs.readFile(file)))
    const heading = reparsed.blocks.find((b: { type?: string }) => b.type === 'heading') as
      | { runs?: Array<{ text?: string; color?: string }> }
      | undefined
    expect(heading?.runs?.find((r) => r.text?.includes('R8C'))?.color).toBe('0000FF')
  })

  test('负面：缺 filePath 抛错', async () => {
    const tool = wordTools.find((t) => t.name === 'docx_read_blocks')!
    expect(tool.execute({ startBlockIndex: 0, endBlockIndex: 0 } as never, ctx)).rejects.toThrow(
      'filePath is required',
    )
  })

  test('trackChanges 按调用记录修订（本仓扩展参数，双模透传）', async () => {
    const tmp2 = await fs.mkdtemp(path.join(os.tmpdir(), 'r8c-track-'))
    const file2 = path.join(tmp2, 'track.docx')
    await fs.writeFile(file2, await buildBlankDocx())
    try {
      const insert = wordTools.find((t) => t.name === 'docx_insert_content')!
      await insert.execute({ filePath: file2, html: '<p>original sentence</p>' }, ctx)
      const replace = wordTools.find((t) => t.name === 'docx_replace_blocks')!
      const out = await replace.execute(
        {
          filePath: file2,
          startBlockIndex: 0,
          endBlockIndex: 0,
          html: '<p>revised sentence</p>',
          trackChanges: true,
          author: 'Track Tester',
        },
        ctx,
      )
      expect(out).toContain('Replaced blocks')
      // 引擎级断言：重开落盘文件，修订条目在场（防假 track；docx 是 zip，不能直读 XML）
      const { openDocument, closeDocument, listRevisions } = await import(
        '../src/main/docx/headless/headlessDocument'
      )
      const reopened = await openDocument(new Uint8Array(await fs.readFile(file2)))
      try {
        const revs = listRevisions(reopened)
        expect(revs.length).toBeGreaterThan(0)
        expect(revs[0]!.author).toBe('Track Tester')
      } finally {
        closeDocument(reopened)
      }
      // schema 上 trackChanges 已声明（模型可见）
      const schema = replace.parametersJsonSchema as { properties: Record<string, unknown> }
      expect(schema.properties.trackChanges).toBeDefined()
    } finally {
      await fs.rm(tmp2, { recursive: true, force: true })
    }
  })

  test('负面：工具错误原样上抛（GenOffice 可重试文本）', async () => {
    const tool = wordTools.find((t) => t.name === 'docx_read_blocks')!
    try {
      await tool.execute({ filePath: file, startBlockIndex: 0, endBlockIndex: 999 }, ctx)
      throw new Error('should have thrown')
    } catch (e) {
      expect((e as Error).message).toContain('block index invalid or out of range')
    }
  })

  test('R8-G P0 回归：side-state 工具（mutated:false）headless 下必须落盘', async () => {
    const tmp3 = await fs.mkdtemp(path.join(os.tmpdir(), 'r8g-side-'))
    const file3 = path.join(tmp3, 'side.docx')
    await fs.writeFile(file3, await buildBlankDocx())
    try {
      // set_header_footer / set_watermark / define_style 均为 side-state 写（executor 报 mutated:false）
      const hf = wordTools.find((t) => t.name === 'docx_set_header_footer')!
      await hf.execute({ filePath: file3, kind: 'footer', text: 'R8G side state' }, ctx)
      const wm = wordTools.find((t) => t.name === 'docx_set_watermark')!
      await wm.execute({ filePath: file3, text: 'DRAFT' }, ctx)
      const reparsed = await parseDocx(new Uint8Array(await fs.readFile(file3)))
      expect(reparsed.footerText).toBe('R8G side state')
      expect(reparsed.watermarkText).toBe('DRAFT')
    } finally {
      await fs.rm(tmp3, { recursive: true, force: true })
    }
  })

  test('R8-G P1 回归：accept_changes 的 author 过滤器不被剥离（原生字段透传）', async () => {
    const tmp4 = await fs.mkdtemp(path.join(os.tmpdir(), 'r8g-auth-'))
    const file4 = path.join(tmp4, 'auth.docx')
    await fs.writeFile(file4, await buildBlankDocx())
    try {
      const insert = wordTools.find((t) => t.name === 'docx_insert_content')!
      await insert.execute(
        { filePath: file4, html: '<p>alpha edit</p>', trackChanges: true, author: 'Alice' },
        ctx,
      )
      await insert.execute(
        { filePath: file4, html: '<p>beta edit</p>', trackChanges: true, author: 'Bob' },
        ctx,
      )
      const accept = wordTools.find((t) => t.name === 'docx_accept_changes')!
      const out = await accept.execute({ filePath: file4, author: 'Alice' }, ctx)
      expect(out).toContain('Accepted 1 tracked change')
      // Bob 的插入仍在
      const headless = await import('../src/main/docx/headless/headlessDocument')
      const reopen = await headless.openDocument(new Uint8Array(await fs.readFile(file4)))
      try {
        const left = headless.listRevisions(reopen)
        expect(left).toHaveLength(1)
        expect(left[0]!.author).toBe('Bob')
      } finally {
        headless.closeDocument(reopen)
      }
    } finally {
      await fs.rm(tmp4, { recursive: true, force: true })
    }
  })

  test('R8-G P1 回归：add_comment 的原生 author 用作评论作者', async () => {
    const tmp5 = await fs.mkdtemp(path.join(os.tmpdir(), 'r8g-ca-'))
    const file5 = path.join(tmp5, 'ca.docx')
    await fs.writeFile(file5, await buildBlankDocx())
    try {
      const insert = wordTools.find((t) => t.name === 'docx_insert_content')!
      await insert.execute({ filePath: file5, html: '<p>commented text</p>' }, ctx)
      const add = wordTools.find((t) => t.name === 'docx_add_comment')!
      await add.execute(
        { filePath: file5, blockIndex: 0, comment: 'please review', author: 'Dr. Zhang' },
        ctx,
      )
      const reparsed = await parseDocx(new Uint8Array(await fs.readFile(file5)))
      expect(reparsed.comments[0]!.author).toBe('Dr. Zhang')
    } finally {
      await fs.rm(tmp5, { recursive: true, force: true })
    }
  })

  test('清理', async () => {
    await fs.rm(tmp, { recursive: true, force: true })
  })
})
