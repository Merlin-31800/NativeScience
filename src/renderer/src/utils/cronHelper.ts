/**
 * Cron Expression Helper
 * 5-field cron: minute (0-59), hour (0-23), day of month (1-31), month (1-12), day of week (0-6, Sun=0)
 * 解析/匹配/下次运行统一用 croner（DST 安全），与 host 调度器（cronTools.ts）同源。
 */
import { Cron } from 'croner'

export interface RecurrenceConfig {
  frequency: 'daily' | 'weekly' | 'monthly' | 'hourly' | 'custom' | 'once'
  time: string // "HH:mm", e.g. "09:00"
  /** 仅 once：目标日期 YYYY-MM-DD；缺省由 nextDateForTime 按 time 推算最近一次 */
  date?: string
  weekdays: number[] // 0=Sun, 1=Mon, ..., 6=Sat
  dayOfMonth: number // 1-31
  customCron?: string
}

export function cronMatchesDate(schedule: string, date: Date): boolean {
  if (schedule.trim().split(/\s+/).length !== 5) return false
  try {
    const minute = new Date(date.getTime())
    minute.setSeconds(0, 0) // croner 按 pattern 粒度精确匹配：5 字段要求秒=0
    return new Cron(schedule.trim()).match(minute)
  } catch {
    return false
  }
}

/**
 * Calculates the next occurrence date for a 5-field cron schedule.
 */
export function getNextCronOccurrence(schedule: string, fromDate = new Date()): Date | null {
  try {
    return new Cron(schedule.trim()).nextRun(fromDate) ?? null
  } catch {
    return null
  }
}

export const WEEKDAY_NAMES_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
export const WEEKDAY_NAMES_FULL_ZH = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六']
const WEEKDAY_NAMES_EN = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const MONTH_NAMES_EN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/**
 * Formats a Date object in OpenAI Codex style:
 * e.g. "10月23日 · 星期五 (时间: 9:00)" or "Oct 23 · Friday (Time: 9:00)"
 */
export function formatNextRunCodexStyle(date: Date | null, lang = 'zh'): string {
  if (!date) return lang === 'zh' ? '暂未安排' : 'Not scheduled'

  const month = date.getMonth() + 1
  const day = date.getDate()
  const weekday = date.getDay()
  const hours = date.getHours()
  const minutes = date.getMinutes().toString().padStart(2, '0')
  const timeStr = `${hours}:${minutes}`

  if (lang.startsWith('zh')) {
    return `${month}月${day}日 · ${WEEKDAY_NAMES_FULL_ZH[weekday]} (时间: ${timeStr})`
  }

  const monthEn = MONTH_NAMES_EN[date.getMonth()]
  const weekdayEn = WEEKDAY_NAMES_EN[weekday]
  return `${monthEn} ${day} · ${weekdayEn} (Time: ${timeStr})`
}

/** 紧凑下次运行（任务卡徽章用）："11月2日 09:00" / "Nov 2, 09:00" */
export function formatNextRunCompact(date: Date | null, lang = 'zh'): string {
  if (!date) return lang === 'zh' ? '暂未安排' : 'Not scheduled'
  const timeStr = `${date.getHours()}:${date.getMinutes().toString().padStart(2, '0')}`
  if (lang.startsWith('zh')) {
    return `${date.getMonth() + 1}月${date.getDate()}日 ${timeStr}`
  }
  return `${MONTH_NAMES_EN[date.getMonth()]} ${date.getDate()}, ${timeStr}`
}

/**
 * cron → 界面自然语言规则（任务卡调度徽章用，不暴露表达式）：
 * 每天/工作日/每周X/每小时/每月N日 + 时间；解析不了的表达式原样回显。
 */
export function describeCronRule(schedule: string, lang = 'zh'): string {
  const zh = lang.startsWith('zh')
  const cfg = parseCronToConfig(schedule)
  const t = cfg.time || '09:00'
  switch (cfg.frequency) {
    case 'hourly':
      return zh ? `每小时 ${t.slice(-2)} 分` : `Hourly at :${t.slice(-2)}`
    case 'daily':
      return zh ? `每天 ${t}` : `Daily at ${t}`
    case 'weekly': {
      const days = [...cfg.weekdays].sort((a, b) => a - b)
      if (days.join(',') === '1,2,3,4,5') return zh ? `工作日 ${t}` : `Weekdays ${t}`
      const names = zh
        ? days.map((d) => WEEKDAY_NAMES_ZH[d % 7]).join('、')
        : days.map((d) => WEEKDAY_NAMES_EN[d % 7].slice(0, 3)).join('/')
      return zh ? `${names} ${t}` : `${names} ${t}`
    }
    case 'monthly':
      return zh ? `每月 ${cfg.dayOfMonth} 日 ${t}` : `Monthly on day ${cfg.dayOfMonth} at ${t}`
    default:
      return zh ? '自定义周期' : 'Custom schedule'
  }
}

export function buildCronFromConfig(cfg: RecurrenceConfig): string {
  if (cfg.frequency === 'custom' && cfg.customCron) {
    return cfg.customCron.trim()
  }

  const [hStr, mStr] = (cfg.time || '09:00').split(':')
  const minute = parseInt(mStr || '0', 10) || 0
  const hour = parseInt(hStr || '9', 10) || 0

  // 一次性（AUTO-001/A1）：按选定日期生成 pinned cron（分 时 日 月 *），配 maxRuns=1 停用一次后不再循环
  if (cfg.frequency === 'once') {
    const [, moStr, dStr] = (cfg.date || nextDateForTime(cfg.time || '09:00')).split('-')
    return `${minute} ${hour} ${parseInt(dStr || '1', 10) || 1} ${parseInt(moStr || '1', 10) || 1} *`
    // shortcut: 未含年份——过期一次性任务再编辑时 nextRun 会显示次年日期；升级=落盘绝对日期字段
  }

  switch (cfg.frequency) {
    case 'hourly':
      return `${minute} * * * *`
    case 'daily':
      return `${minute} ${hour} * * *`
    case 'weekly': {
      const days = cfg.weekdays.length > 0 ? [...cfg.weekdays].sort().join(',') : '1'
      return `${minute} ${hour} * * ${days}`
    }
    case 'monthly': {
      const dom = Math.min(31, Math.max(1, cfg.dayOfMonth || 1))
      return `${minute} ${hour} ${dom} * *`
    }
    default:
      return `${minute} ${hour} * * *`
  }
}

export function parseCronToConfig(schedule: string): RecurrenceConfig {
  const fields = schedule.trim().split(/\s+/)
  if (fields.length !== 5) {
    return {
      frequency: 'custom',
      time: '09:00',
      weekdays: [1],
      dayOfMonth: 1,
      customCron: schedule
    }
  }

  const [minField, hourField, domField, monField, dowField] = fields

  // Hourly: "M * * * *"
  if (hourField === '*' && domField === '*' && monField === '*' && dowField === '*') {
    const min = minField === '*' ? '00' : minField.padStart(2, '0')
    return {
      frequency: 'hourly',
      time: `00:${min}`,
      weekdays: [1],
      dayOfMonth: 1
    }
  }

  // Check if minute and hour are fixed numbers
  const isFixedTime = /^\d+$/.test(minField) && /^\d+$/.test(hourField)
  const timeStr = isFixedTime
    ? `${hourField.padStart(2, '0')}:${minField.padStart(2, '0')}`
    : '09:00'

  // Daily: "M H * * *"
  if (isFixedTime && domField === '*' && monField === '*' && dowField === '*') {
    return {
      frequency: 'daily',
      time: timeStr,
      weekdays: [1, 2, 3, 4, 5],
      dayOfMonth: 1
    }
  }

  // Weekly: "M H * * DOW"（dow 支持逗号与 a-b 范围）
  if (isFixedTime && domField === '*' && monField === '*' && dowField !== '*') {
    const days = dowField
      .split(',')
      .flatMap((part) => {
        const range = /^(\d+)-(\d+)$/.exec(part)
        if (range) {
          const a = Number(range[1])
          const b = Number(range[2])
          return a <= b && a >= 0 && b <= 6 ? Array.from({ length: b - a + 1 }, (_, i) => a + i) : []
        }
        const n = Number(part)
        return !isNaN(n) && n >= 0 && n <= 6 ? [n] : []
      })
    return {
      frequency: 'weekly',
      time: timeStr,
      weekdays: days.length > 0 ? days : [1],
      dayOfMonth: 1
    }
  }

  // Monthly: "M H DOM * *"
  if (isFixedTime && /^\d+$/.test(domField) && monField === '*' && dowField === '*') {
    return {
      frequency: 'monthly',
      time: timeStr,
      weekdays: [1],
      dayOfMonth: parseInt(domField, 10)
    }
  }

  return {
    frequency: 'custom',
    time: timeStr,
    weekdays: [1],
    dayOfMonth: 1,
    customCron: schedule
  }
}

/** 一次性日期推算（AUTO-001/A1）：今天的 time 仍未到 → 今天，否则明天。返回 YYYY-MM-DD */
export function nextDateForTime(time: string, from = new Date()): string {
  const [h, m] = time.split(':').map((n) => parseInt(n, 10) || 0)
  const target = new Date(from.getFullYear(), from.getMonth(), from.getDate(), h, m)
  if (target.getTime() <= from.getTime()) target.setDate(target.getDate() + 1)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${target.getFullYear()}-${pad(target.getMonth() + 1)}-${pad(target.getDate())}`
}

/**
 * pinned cron（分 时 日 月 *）→ 一次性日期/时间反解（编辑回填用）。
 * 日期取下次触发日（未过期的一次性任务即正确目标日）；非 pinned 形态返回 null。
 */
export function parseOnceCron(schedule: string, from = new Date()): { date: string; time: string } | null {
  const fields = schedule.trim().split(/\s+/)
  if (fields.length !== 5) return null
  const [minF, hourF, domF, monF] = fields
  if (!/^\d+$/.test(minF) || !/^\d+$/.test(hourF) || !/^\d+$/.test(domF) || !/^\d+$/.test(monF)) return null
  const next = getNextCronOccurrence(schedule, from)
  if (!next) return null
  const pad = (n: number) => String(n).padStart(2, '0')
  return {
    date: `${next.getFullYear()}-${pad(next.getMonth() + 1)}-${pad(next.getDate())}`,
    time: `${pad(Number(hourF))}:${pad(Number(minF))}`
  }
}
