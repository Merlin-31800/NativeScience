import { describe, expect, test } from 'bun:test'
import { OPS_GUIDE, HTML_RULES } from '../src/renderer/src/components/word/ai/protocol'
import { opSignatures } from '../src/renderer/src/components/word/ai/ops'
import { AgentEngine } from '../src/main/agent/core/AgentEngine'

/**
 * R8-E 门禁：主 agent 系统提示词携带完整 GenOffice Word 协议，
 * 且 op 目录从 ops.ts 注册表动态生成（与实现零漂移）。
 *
 * 捕获的真实故障：提示词引用不存在/已改名的工具（模型追逐幻影工具）、
 * op 签名清单与注册表脱节（模型按旧签名构造 op 被原子批拒绝）。
 */

const basePrompt = () => (new AgentEngine({ workspaceRoot: process.cwd() }) as unknown as {
  getBaseSystemPrompt: () => string
}).getBaseSystemPrompt()

describe('R8-E: 系统提示词 Word 协议（GenOffice 1:1）', () => {
  test('OPS_GUIDE 含全部 23 个 op 的签名行（动态生成，零漂移）', () => {
    for (const sig of opSignatures()) {
      expect(OPS_GUIDE).toContain(sig)
    }
    expect(opSignatures()).toHaveLength(23)
  })

  test('HTML_RULES 原文（受限标签白名单 + formula 语义）', () => {
    expect(HTML_RULES).toContain('h1 h2 h3 h4 h5 h6 p ul ol li')
    expect(HTML_RULES).toContain('<formula>LaTeX</formula>')
    expect(basePrompt()).toContain(HTML_RULES)
    // R8-G 审计缺口补齐：OPS_GUIDE 整体必须在最终提示词在场（此前只有 HTML_RULES 有在场断言）
    expect(basePrompt()).toContain(OPS_GUIDE)
  })

  test('基础提示词含 GenOffice 协议要素与 docx_* 工具面', () => {
    const p = basePrompt()
    // 意图解析
    expect(p).toContain('Consultation')
    expect(p).toContain('never invent facts')
    // 评论逐条流程
    expect(p).toContain('one thread at a time')
    // 修订红线
    expect(p).toContain('Potential concerns')
    // docnav 引用
    expect(p).toContain('docnav://block/X')
    // 工具面（新目录名）
    for (const name of [
      'docx_get_context', 'docx_read_blocks', 'docx_insert_content', 'docx_replace_blocks',
      'docx_apply_ops', 'docx_write_document', 'docx_accept_changes', 'docx_add_comment',
      'docx_insert_footnote', 'docx_set_header_footer', 'docx_set_page_setup',
      'docx_define_style', 'docx_set_watermark', 'docx_insert_chart', 'docx_image_search',
    ]) {
      expect(p).toContain(name)
    }
    // WebSearch 等价说明 + filePath 约定 + 双模路由说明
    expect(p).toContain('equivalent of the in-app web_search')
    expect(p).toContain('filePath` first parameter')
    expect(p).toContain('headless')
    // 禁令
    expect(p).toContain('NEVER use "Bash" or Python scripts')
    // 旧工具名不得残留（防幻影）
    expect(p).not.toContain('"docx_read"')
    expect(p).not.toContain('docx_modify_block')
    expect(p).not.toContain('docx_append_content')
  })

  test('系统提示词包含 Rule 9 专业工程师语调并严禁滥用 Emoji', () => {
    const p = basePrompt()
    expect(p).toContain('PROFESSIONAL TONE & DEMEANOR')
    expect(p).toContain('NEVER use gratuitous emojis')
    expect(p).toContain('calm, objective, precise, and understated engineering demeanor')
    // 确保清理了误导模型的 SVG 动画/静态图幻影示例
    expect(p).not.toContain('让 DeepSeek 以 High 等级完成 SVG 动画')
    expect(p).not.toContain('结束静态图反复检查')
  })
})
