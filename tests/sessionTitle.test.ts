import { describe, it, expect } from 'bun:test'
import { generateSessionTitle, sanitizeSessionTitle } from '../src/main/host/sessionTitle'

/** AI 摘要式会话标题：清洗规则与失败回退（2026-11-01 三轮反馈追加）。 */

describe('sanitizeSessionTitle — 模型输出清洗', () => {
  it('去除包裹符号与句读', () => {
    expect(sanitizeSessionTitle('每日简报')).toBe('每日简报')
    expect(sanitizeSessionTitle('《每日简报》')).toBe('每日简报')
    expect(sanitizeSessionTitle('“每日简报”')).toBe('每日简报')
    expect(sanitizeSessionTitle('每日简报。')).toBe('每日简报')
    expect(sanitizeSessionTitle('  标题: 帮我写周报！ ')).toBe('标题: 帮我写周报')
  })

  it('超长（>40 字，模型未遵循指令）或过短/空 → null 回退截断名', () => {
    expect(sanitizeSessionTitle('')).toBeNull()
    expect(sanitizeSessionTitle('   ')).toBeNull()
    expect(sanitizeSessionTitle('好')).toBeNull()
    expect(sanitizeSessionTitle('字'.repeat(41))).toBeNull()
  })

  it('25~40 字截断到 24 字', () => {
    expect(sanitizeSessionTitle('标'.repeat(30))?.length).toBe(24)
  })
})

describe('generateSessionTitle — 注入 provider 的生成与回退', () => {
  const okFactory = (content: string) => () => ({ chatStream: async () => ({ fullContent: content }) })

  it('成功：返回清洗后的标题；指令包含原文与格式要求', async () => {
    const calls: string[] = []
    const factory = () => ({ chatStream: async (messages: any) => { calls.push(messages[0].content); return { fullContent: '构建部署排查' } } })
    const title = await generateSessionTitle('帮我排查构建失败', {} as any, factory as any)
    expect(title).toBe('构建部署排查')
    expect(calls[0]).toContain('帮我排查构建失败')
    expect(calls[0]).toContain('不超过 16 个字')
  })

  it('失败回退：provider 抛错 / 输出不可用 → null（调用方保留截断名）', async () => {
    const throwFactory = () => ({ chatStream: async () => { throw new Error('401') } })
    expect(await generateSessionTitle('p', {} as any, throwFactory as any)).toBeNull()
    expect(await generateSessionTitle('p', {} as any, okFactory('') as any)).toBeNull()
    expect(await generateSessionTitle('p', {} as any, okFactory('x'.repeat(60)) as any)).toBeNull()
  })
})
