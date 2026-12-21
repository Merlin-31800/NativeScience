/**
 * NL 创建解析结果校验（Batch 5）：LLM 返回内容视为不可信输入。
 * 三道闸：①字段白名单+格式；②权限只降不升（allow 须有用户原文依据）；
 * ③outputDir 须用户原文可溯且过 Windows 感知格式规则。
 * 纯函数：host（预校验）与渲染层（类型/复用）共用，不做 IO。
 */

export type NlFrequency = 'daily' | 'weekly' | 'monthly' | 'hourly' | 'custom' | 'once'

export interface NlPrefillFields {
  title?: string
  instruction: string
  frequency?: NlFrequency
  time?: string
  /** 仅 once：目标日期 YYYY-MM-DD（A1/AUTO-001）；缺省由表单按 time 推算最近一次 */
  date?: string
  weekdays?: number[]
  dayOfMonth?: number
  customCron?: string
  writeAccess: 'readonly' | 'allow'
  outputDir?: string
}

export interface NlParseOk {
  ok: true
  fields: NlPrefillFields
  /** 待确认项（机器键）：schedule/permission/outputDir */
  unconfirmed: Array<'schedule' | 'permission' | 'outputDir'>
}
export interface NlParseFail {
  ok: false
  /** 校验器产生枚举值；host 侧超时/调用失败产生自由文本 */
  reason: string
}
export type NlParseResult = NlParseOk | NlParseFail

const FREQS: ReadonlySet<string> = new Set(['daily', 'weekly', 'monthly', 'hourly', 'custom', 'once'])

/** allow-modify 依据必须命中明确修改语义（额外注意 1）：「生成报告/摘要」等产出型说法不算 */
const ALLOW_MODIFY_BASIS_RE = /写|修改|编辑|提交|推送|删除|重构|部署|创建文件|更新代码|commit|push|write|edit|modify|delete|refactor|deploy/i
const NEGATED_MODIFY_RE = /(不要|不想|不需|不必|勿|禁止|不得|不能|不可以|别|避免|无需|不希望|don'?t|do not|never|without|avoid)[^。；;！\n]{0,12}(修改|写入|编辑|更改|变更|删除|提交|推送|创建|更新)/i

/**
 * 机械提权闸（Batch 6 供 CronCreate 复用，与 validateNaturalParse 同一判定）：
 * allow 依据须 ①逐字出自用户文本 ②命中修改语义关键词
 * ③依据窗口无否定词 ④原文无「否定+修改」共现。任一不满足 → 只读。
 */
export function allowBasisGate(basis: string | undefined | null, userText: string): boolean {
  const b = typeof basis === 'string' ? basis.trim().slice(0, 60) : ''
  if (!b) return false
  const hay = normalizeForNlCompare(userText)
  const basisNorm = normalizeForNlCompare(b)
  const occ = hay.indexOf(basisNorm)
  if (occ < 0) return false
  const windowBefore = hay.slice(Math.max(0, occ - 8), occ)
  const basisNegated = /(^|[^a-z0-9])(不要|勿|禁止|不得|不能|不可以|别|避免|无需|不希望|不|don'?t|do not|never|without|avoid)\s*$/i.test(windowBefore)
  if (basisNegated) return false
  if (NEGATED_MODIFY_RE.test(userText)) return false
  return ALLOW_MODIFY_BASIS_RE.test(b)
}

/** 路径边界感知子串（R3）：'reports' 不得命中 'my-reports'/'x/reports/weekly' 的片段 */
function containsPathToken(hayNorm: string, needleNorm: string): boolean {
  if (!needleNorm) return false
  let idx = hayNorm.indexOf(needleNorm)
  while (idx !== -1) {
    const before = idx === 0 ? ' ' : hayNorm[idx - 1]
    const afterIdx = idx + needleNorm.length
    const after = afterIdx >= hayNorm.length ? ' ' : hayNorm[afterIdx]
    if (!/[a-z0-9_.\-/]/.test(before) && !/[a-z0-9_.\-/]/.test(after)) return true
    idx = hayNorm.indexOf(needleNorm, idx + 1)
  }
  return false
}
const TIME_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/

/** 归一化（Windows 感知）：反斜杠→斜杠、去尾斜杠、小写——用于路径/短语交叉验证 */
export function normalizeForNlCompare(s: string): string {
  return s.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/** outputDir 格式规则：相对路径、无 .. 段、无盘符/开头斜杠/引号/控制字符、≤200 */
export function outputDirFormatOk(dir: string): boolean {
  const d = dir.trim()
  if (!d || d.length > 200) return false
  if (/[<>:"|?*\u0000-\u001f]/.test(d)) return false // Windows 非法字符与引号
  if (/^[a-zA-Z]:/.test(d)) return false // 盘符绝对路径
  if (/^[\\/]/.test(d)) return false // 根相对
  if (/(^|[\\/])\.\.($|[\\/])/.test(d)) return false // 上跳
  return true
}

function cleanStr(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined
  const t = v.trim()
  return t ? t.slice(0, max) : undefined
}

/**
 * 校验并归一 LLM 解析结果。
 * @param raw 已从模型文本中提取的 JSON 对象（不可信）
 * @param userText 用户原始描述（ground truth，用于 allowBasis/outputDir 交叉验证）
 */
export function validateNaturalParse(raw: unknown, userText: string): NlParseResult {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, reason: 'invalid_payload' }
  const obj = raw as Record<string, unknown>

  const instruction = cleanStr(obj.instruction, 2000)
  if (!instruction) return { ok: false, reason: 'empty_instruction' }

  const fields: NlPrefillFields = { instruction, writeAccess: 'readonly' }
  const unconfirmed: NlParseOk['unconfirmed'] = []

  const title = cleanStr(obj.title, 60)
  if (title) fields.title = title

  // 权限（R1）：仅 explicit allow-modify 且依据短语能在用户原文中找到才预填 allow；否则只读+待确认
  const permission = obj.permission
  if (permission === 'allow-modify') {
    // R1：否定语义机械化判定（复用 allowBasisGate，与 CronCreate 同一闸）
    const basis = cleanStr((obj as any).allowBasis, 60)
    const basisOk = allowBasisGate(basis, userText)
    if (basisOk) {
      fields.writeAccess = 'allow'
    } else {
      fields.writeAccess = 'readonly'
      unconfirmed.push('permission')
    }
  } else {
    // readonly 或缺失：按 R1 缺省只读，标记待确认（用户可手动改允许修改）
    if (permission !== 'readonly') unconfirmed.push('permission')
    fields.writeAccess = 'readonly'
  }

  // 频率/时间（不确定一律按缺失处理，表单保持默认并标记待确认）
  const freq = typeof obj.frequency === 'string' && FREQS.has(obj.frequency) ? (obj.frequency as NlFrequency) : undefined
  if (!freq) {
    unconfirmed.push('schedule')
  } else {
    fields.frequency = freq
    const tm = typeof obj.time === 'string' ? obj.time.trim() : ''
    const m = TIME_RE.exec(tm)
    if (m) {
      fields.time = `${m[1].padStart(2, '0')}:${m[2]}`
    } else {
      unconfirmed.push('schedule')
    }
    if (freq === 'weekly') {
      const wd = Array.isArray(obj.weekdays) ? obj.weekdays.filter((n): n is number => Number.isInteger(n) && n >= 0 && n <= 6) : []
      if (wd.length > 0) {
        fields.weekdays = [...new Set(wd)].sort((a, b) => a - b)
      } else {
        unconfirmed.push('schedule')
      }
    }
    if (freq === 'monthly') {
      const dom = typeof obj.dayOfMonth === 'number' && Number.isInteger(obj.dayOfMonth) && obj.dayOfMonth >= 1 && obj.dayOfMonth <= 31 ? obj.dayOfMonth : undefined
      if (dom) fields.dayOfMonth = dom
      else unconfirmed.push('schedule')
    }
    if (freq === 'hourly') {
      // 每小时：无 time 语义；分钟由 time 字段承载（可选）
    }
    if (freq === 'once') {
      // 一次性（A1/AUTO-001）：time 必填（上方流程已保证），date 可选——缺省由表单按 time 推算最近一次；
      // 非空 date 必须是真实日历日（如 2026-02-30、坏格式均拒绝），否则剔除并标记待确认
      const rawDate = typeof obj.date === 'string' ? obj.date.trim() : ''
      if (rawDate) {
        const dm = DATE_RE.exec(rawDate)
        const okDate = dm ? (() => {
          const y = Number(dm[1]); const mo = Number(dm[2]); const d = Number(dm[3])
          const dt = new Date(y, mo - 1, d)
          return dt.getFullYear() === y && dt.getMonth() === mo - 1 && dt.getDate() === d
        })() : false
        if (okDate) fields.date = rawDate
        else unconfirmed.push('schedule')
      }
    }
  }

  const ONCE_INTENT_RE = /(明天|后天|大后天|[0-9０-９]+\s*(分钟|小时)后)/
  if (freq && freq !== 'once' && ONCE_INTENT_RE.test(userText) && !unconfirmed.includes('schedule')) {
    unconfirmed.push('schedule')
  }

  const customCron = cleanStr(obj.customCron, 100)
  if (freq === 'custom' && customCron) fields.customCron = customCron // cron 语义合法性由 host 侧 validateCronSchedule 复核，非法剔除

  // 输出位置（R2）：LLM 声称用户提供 → 格式规则 + 用户原文交叉验证，双过才采信
  const outDir = cleanStr((obj as any).outputDir, 200)
  if (outDir) {
    if (outputDirFormatOk(outDir) && containsPathToken(normalizeForNlCompare(userText), normalizeForNlCompare(outDir))) {
      fields.outputDir = outDir.replace(/\\/g, '/')
    } else {
      unconfirmed.push('outputDir')
    }
  }

  return { ok: true, fields, unconfirmed }
}

/** 从模型文本提取 JSON：剥 ```json 围栏，取首个 { 到最后一个 } */
export function extractJsonObject(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text)
  const body = fenced ? fenced[1] : text
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start === -1 || end <= start) throw new Error('no json object')
  return JSON.parse(body.slice(start, end + 1))
}
