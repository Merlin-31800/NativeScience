import { describe, it, expect } from 'bun:test'
import { validateNaturalParse, extractJsonObject, normalizeForNlCompare, outputDirFormatOk } from '../src/shared/nlTaskParse'
import { buildNaturalLanguagePrompt, parseNaturalLanguageTask } from '../src/main/host/naturalLanguage'

/**
 * Batch 5 回归：NL 解析结果校验（不可信输入三道闸）。
 * - permission：缺省 readonly；allow-modify 须依据逐字出自原文 AND 命中修改语义关键词
 *   （「生成报告/摘要」等产出型说法不足以提权——额外注意 1）。
 * - outputDir：格式规则（Windows 感知）+ 用户原文交叉验证，双过才采信。
 */

const ok = (raw: unknown, text: string) => validateNaturalParse(raw, text)
const full = {
  title: '每日检查',
  instruction: '检查项目目录中的更新并生成一份摘要',
  frequency: 'daily',
  time: '09:00',
  permission: 'readonly'
}

describe('validateNaturalParse — 结构与必填', () => {
  it('非对象/缺 instruction → 整体失败', () => {
    expect(ok(null, 'x').ok).toBe(false)
    expect(ok([1], 'x').ok).toBe(false)
    expect(ok({ frequency: 'daily' }, 'x').ok).toBe(false)
    const r = ok({ instruction: '   ' }, 'x')
    expect(r.ok).toBe(false)
  })

  it('完整描述：字段全解析、无待确认', () => {
    const r = ok(full, '每天上午 9 点检查项目目录中的更新，并生成一份摘要')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.fields.instruction).toContain('检查项目目录')
      expect(r.fields.frequency).toBe('daily')
      expect(r.fields.time).toBe('09:00')
      expect(r.fields.writeAccess).toBe('readonly')
      expect(r.unconfirmed).toEqual([])
    }
  })
})

describe('validateNaturalParse — 权限（R1 + 提权依据关键词门）', () => {
  it('permission 缺失/null → 缺省只读 + 待确认', () => {
    for (const raw of [{ instruction: 'x' }, { instruction: 'x', permission: null }, { instruction: 'x', permission: 'unknown' }]) {
      const r = ok(raw, '随便什么描述')
      expect(r.ok).toBe(true)
      if (r.ok) {
        expect(r.fields.writeAccess).toBe('readonly')
        expect(r.unconfirmed).toContain('permission')
      }
    }
  })

  it('allow-modify：依据逐字出自原文且命中修改语义 → allow', () => {
    const text = '每天下午 6 点帮我更新代码里的依赖版本并提交推送'
    const r = ok({ instruction: 'x', permission: 'allow-modify', allowBasis: '提交推送' }, text)
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.fields.writeAccess).toBe('allow')
  })

  it('产出型说法（生成/摘要）不构成提权依据 → 只读', () => {
    const text = '每天上午 9 点检查更新并生成一份摘要'
    const r = ok({ instruction: 'x', permission: 'allow-modify', allowBasis: '生成一份摘要' }, text)
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.fields.writeAccess).toBe('readonly')
      expect(r.unconfirmed).toContain('permission')
    }
  })

  it('allowBasis 不在原文（模型杜撰）→ 只读', () => {
    const r = ok({ instruction: 'x', permission: 'allow-modify', allowBasis: '修改源码' }, '每天检查更新')
    if (r.ok) expect(r.fields.writeAccess).toBe('readonly')
  })
})

describe('validateNaturalParse — 时间/频率不确定不猜测', () => {
  it('缺频率或时间 → schedule 待确认，不预填时间字段', () => {
    const r1 = ok({ instruction: '检查更新' }, '检查更新')
    if (r1.ok) expect(r1.unconfirmed).toContain('schedule')
    const r2 = ok({ instruction: '检查更新', frequency: 'daily' }, '检查更新')
    if (r2.ok) {
      expect(r2.fields.time).toBeUndefined()
      expect(r2.unconfirmed).toContain('schedule')
    }
  })
  it('非法时间/越界 weekdays → 按缺失', () => {
    const r = ok({ instruction: 'x', frequency: 'daily', time: '25:99' }, 'x')
    if (r.ok) expect(r.unconfirmed).toContain('schedule')
    const r2 = ok({ instruction: 'x', frequency: 'weekly', time: '09:00', weekdays: [1, 9] }, 'x')
    if (r2.ok) expect(r2.fields.weekdays).toEqual([1])
  })
})

describe('validateNaturalParse — R1 权限否定语义（安全回归 2026-11-02）', () => {
  const attempt = (userText: string, basis: string) =>
    ok({ instruction: 'x', permission: 'allow-modify', allowBasis: basis }, userText)

  it('1. 「不要修改任何文件，只检查项目」→ readonly（否定全局否决）', () => {
    const r = attempt('不要修改任何文件，只检查项目', '修改任何文件')
    if (r.ok) {
      expect(r.fields.writeAccess).toBe('readonly')
      expect(r.unconfirmed).toContain('permission')
    }
  })
  it('2. 「禁止修改代码，只生成分析报告」→ readonly', () => {
    const r = attempt('禁止修改代码，只生成分析报告', '修改代码')
    if (r.ok) expect(r.fields.writeAccess).toBe('readonly')
  })
  it('3. 「我不希望任务修改项目文件」→ readonly（依据窗口否定）', () => {
    const r = attempt('我不希望任务修改项目文件', '修改项目文件')
    if (r.ok) expect(r.fields.writeAccess).toBe('readonly')
  })
  it('4. 「允许修改项目文件并自动保存结果」→ 明确正向授权 → allow', () => {
    const r = attempt('允许修改项目文件并自动保存结果', '修改项目文件')
    if (r.ok) {
      expect(r.fields.writeAccess).toBe('allow')
      expect(r.unconfirmed).not.toContain('permission')
    }
  })
  it('5. 正反意图冲突（允许修改但不要删除）→ readonly', () => {
    const r = attempt('允许修改项目文件，但不要删除依赖目录', '修改项目文件')
    if (r.ok) expect(r.fields.writeAccess).toBe('readonly')
  })
  it('6. 无法提取明确授权依据 → readonly', () => {
    const r = ok({ instruction: 'x', permission: 'allow-modify' }, '允许修改项目文件')
    if (r.ok) expect(r.fields.writeAccess).toBe('readonly')
  })
})

describe('validateNaturalParse — R3 路径边界（子串误匹配回归）', () => {
  it('my-reports 中的 reports 片段 → 不采信', () => {
    const r = ok({ instruction: 'x', outputDir: 'reports' }, '把结果输出到 my-reports 目录')
    if (r.ok) expect(r.fields.outputDir).toBeUndefined()
  })
  it('x/reports/weekly 中的 reports/weekly 片段 → 不采信（保守）', () => {
    const r = ok({ instruction: 'x', outputDir: 'reports/weekly' }, '输出到 x/reports/weekly')
    if (r.ok) expect(r.fields.outputDir).toBeUndefined()
  })
  it('reports-weekly 中的 reports → 不采信', () => {
    const r = ok({ instruction: 'x', outputDir: 'reports' }, '输出到 reports-weekly 目录')
    if (r.ok) expect(r.fields.outputDir).toBeUndefined()
  })
  it('完整独立路径仍采信', () => {
    const r = ok({ instruction: 'x', outputDir: 'reports/weekly' }, '输出到 reports/weekly 目录')
    if (r.ok) expect(r.fields.outputDir).toBe('reports/weekly')
  })
})

describe('validateNaturalParse — outputDir（R2：格式 + 原文交叉验证）', () => {
  const text = '每天检查更新并把结果输出到 reports\\weekly 目录，不要修改任何源代码'
  it('用户原文含相对路径（Windows 反斜杠）→ 采信并归一为 /', () => {
    const r = ok({ instruction: 'x', outputDir: 'reports\\weekly' }, text)
    if (r.ok) expect(r.fields.outputDir).toBe('reports/weekly')
  })
  it('绝对盘符路径 → 格式拒绝', () => {
    const r = ok({ instruction: 'x', outputDir: 'C:\\tmp\\out' }, '把结果输出到 C:\\tmp\\out')
    if (r.ok) expect(r.fields.outputDir).toBeUndefined()
    if (r.ok) expect(r.unconfirmed).toContain('outputDir')
  })
  it('含 .. 上跳 → 拒绝', () => {
    const r = ok({ instruction: 'x', outputDir: 'reports\\..\\evil' }, '输出到 reports')
    if (r.ok) expect(r.fields.outputDir).toBeUndefined()
  })
  it('模型杜撰（原文不存在该路径）→ 按缺失', () => {
    const r = ok({ instruction: 'x', outputDir: 'reports/auto-generated' }, '每天检查更新')
    if (r.ok) expect(r.fields.outputDir).toBeUndefined()
    if (r.ok) expect(r.unconfirmed).toContain('outputDir')
  })
  it('引号/控制字符/超长 → 格式拒绝', () => {
    expect(outputDirFormatOk('rep"orts')).toBe(false)
    expect(outputDirFormatOk('a\tb')).toBe(false)
    expect(outputDirFormatOk('x'.repeat(201))).toBe(false)
    expect(outputDirFormatOk('reports/weekly')).toBe(true)
  })
})

describe('extractJsonObject — 围栏/噪声提取', () => {
  it('剥 ```json 围栏与前后噪声；无 JSON 抛错', () => {
    const v = extractJsonObject('好的，解析如下：\n```json\n{"instruction":"a"}\n```\n以上') as any
    expect(v.instruction).toBe('a')
    expect(() => extractJsonObject('没有对象')).toThrow()
  })
})

describe('parseNaturalLanguageTask — host 调用（注入 factory）', () => {
  const cfg = { model: 'test' } as any

  it('成功：提取+校验+customCron 非法剔除', async () => {
    let gotPrompt = ''
    const factory = () => ({
      chatStream: async (messages: any[]) => {
        gotPrompt = messages[0].content
        return { fullContent: '```json\n{"instruction":"读取并总结","frequency":"custom","customCron":"99 99 * * *"}\n```' }
      }
    })
    const r = await parseNaturalLanguageTask('每分钟读取并总结', cfg as any, factory as any)
    expect(r.ok).toBe(true)
    expect(gotPrompt).toContain('每分钟读取并总结')
    expect(gotPrompt).toContain('cron')
    if (r.ok) {
      expect(r.fields.customCron).toBeUndefined() // 非法 cron 已剔除
      expect(r.unconfirmed).toContain('schedule')
    }
  })

  it('超时：20s 默认与注入短超时 → ok:false', async () => {
    const neverFactory = () => ({ chatStream: () => new Promise(() => {}) })
    const r = await parseNaturalLanguageTask('x', cfg as any, neverFactory as any, 30)
    expect(r.ok).toBe(false)
    expect((r as any).reason).toContain('超时')
  })

  it('调用抛错 → ok:false 带原因', async () => {
    const badFactory = () => ({ chatStream: () => Promise.reject(new Error('boom')) })
    const r = await parseNaturalLanguageTask('x', cfg as any, badFactory as any, 1000)
    expect(r.ok).toBe(false)
    expect((r as any).reason).toContain('解析失败')
  })

  it('模型输出无法提取 JSON → ok:false', async () => {
    const noise = () => ({ chatStream: async () => ({ fullContent: '抱歉我不明白' }) })
    const r = await parseNaturalLanguageTask('x', cfg as any, noise as any, 1000)
    expect(r.ok).toBe(false)
  })

  it('prompt 明确禁止猜测与提权规则', () => {
    const p = buildNaturalLanguagePrompt('每天检查')
    expect(p).toContain('禁止猜测')
    expect(p).toContain('allow-modify')
    expect(p).toContain('绝对不要编造路径')
  })
})

// ============ T1 一次性语义（AUTO-001/A1，2026-11-06 Batch B 落地） ============
describe('validateNaturalParse — 一次性 once（AUTO-001/A1）', () => {
  it('T1 目标：once+time 被承接且不落入 unconfirmed（不再被白名单丢弃）', () => {
    const r = ok({ instruction: '提醒我喝水', frequency: 'once', time: '09:00' }, '明天9点提醒我喝水')
    expect(r.ok && r.fields.frequency === 'once' && !r.unconfirmed.includes('schedule')).toBe(true)
  })

  it('once 无 time → schedule 待确认（frequency 保留 once，不静默补默认）', () => {
    const r = ok({ instruction: 'x', frequency: 'once' }, 'x')
    expect(r.ok && r.fields.frequency).toBe('once')
    expect(r.ok && r.unconfirmed.includes('schedule')).toBe(true)
  })

  it('once 永不映射为循环频率（承接失败宁可 unconfirmed）', () => {
    const r = ok({ instruction: 'x', frequency: 'once', time: '09:00' }, 'x')
    expect(r.ok && ['daily', 'weekly', 'monthly', 'hourly', 'custom']).not.toContain(r.ok ? r.fields.frequency : undefined)
  })

  it('once 合法 date 被采信（YYYY-MM-DD）', () => {
    const r = ok({ instruction: 'x', frequency: 'once', time: '09:00', date: '2026-11-07' }, '明天9点提醒我喝水')
    expect(r.ok && r.fields.date).toBe('2026-11-07')
    expect(r.ok && r.unconfirmed.includes('schedule')).toBe(false)
  })

  it('once 非法 date（假日历日/坏格式）→ 剔除 + schedule 待确认', () => {
    for (const date of ['2026-02-30', '2026-13-01', '明天', '2026/11/07']) {
      const r = ok({ instruction: 'x', frequency: 'once', time: '09:00', date }, 'x')
      expect(r.ok && r.fields.date).toBeUndefined()
      expect(r.ok && r.unconfirmed.includes('schedule')).toBe(true)
    }
  })

  it('循环频率不受 date 污染（date 仅 once 语义）', () => {
    const r = ok({ instruction: 'x', frequency: 'daily', time: '09:00', date: '2026-11-07' }, '每天9点')
    expect(r.ok && r.fields.date).toBeUndefined()
    expect(r.ok && r.unconfirmed.includes('schedule')).toBe(false)
  })
})

// ============ A2 同源性（AUTO-001 隐藏面）：提示词枚举 ≡ 校验白名单 ============
describe('A2 — buildNaturalLanguagePrompt 与 FREQS 同源', () => {
  it('提示词包含白名单每个频率值（模型不会输出提示词里没有的枚举）', () => {
    const p = buildNaturalLanguagePrompt('x')
    for (const f of ['daily', 'weekly', 'monthly', 'hourly', 'custom', 'once']) {
      expect(p.includes(f)).toBe(true)
    }
  })

  it('一次性意图解析规则写入提示词（禁止映射为循环）', () => {
    const p = buildNaturalLanguagePrompt('x')
    expect(p).toContain('once')
    expect(p).toContain('绝不映射为 daily')
    expect(p).toContain('date')
  })
})

// ============ P3-2 一次性意图机械守卫：daily 不再被静默接受于一次性意图 ============
describe('validateNaturalParse — 一次性意图机械守卫', () => {
  it('原文含「明天/分钟后」而模型给 daily → schedule 待确认（不静默接受）', () => {
    const r = ok({ instruction: 'x', frequency: 'daily', time: '09:00' }, '明天9点提醒我喝水')
    expect(r.ok && r.unconfirmed.includes('schedule')).toBe(true)
    const r2 = ok({ instruction: 'x', frequency: 'weekly', time: '09:00', weekdays: [1] }, '30分钟后开会提醒')
    expect(r2.ok && r2.unconfirmed.includes('schedule')).toBe(true)
  })

  it('纯循环表述不受守卫误伤（无一次性信号词）', () => {
    const r = ok({ instruction: 'x', frequency: 'daily', time: '09:00' }, '每天9点提醒我喝水')
    expect(r.ok && r.unconfirmed.includes('schedule')).toBe(false)
  })
})
