import { Cron } from 'croner'

/**
 * Shared 5-field cron schedule primitives (minute hour day-of-month month day-of-week).
 * Consumed by NativeScience host tools / renderer helpers and Cats automation runner
 * so validation, matching and next-occurrence stay on one croner-backed implementation.
 */

export function validateCronSchedule(schedule: string): string | null {
  const fields = schedule.trim().split(/\s+/)
  if (fields.length !== 5) return 'Cron schedule must have exactly 5 fields: minute hour day-of-month month day-of-week'
  const ranges: Array<[number, number]> = [
    [0, 59],
    [0, 23],
    [1, 31],
    [1, 12],
    [0, 6],
  ]
  for (let i = 0; i < 5; i++) {
    const field = fields[i]
    if (field === '*') continue
    for (const part of field.split(',')) {
      const stepParts = part.split('/')
      const base = stepParts[0]
      const rangeForm = /^(\*|\d+)(-\d+)?$/.exec(base)
      if (!rangeForm) return `Invalid cron field "${field}" (position ${i + 1})`
      if (base !== '*') {
        const num = parseInt(base, 10)
        const [min, max] = ranges[i]
        const hi = base.includes('-') ? parseInt(base.split('-')[1], 10) : num
        if (num < min || hi > max) return `Cron field "${field}" out of range (${min}-${max}) at position ${i + 1}`
      }
      if (stepParts[1] !== undefined && !/^\d+$/.test(stepParts[1])) {
        return `Invalid step in cron field "${field}"`
      }
    }
  }
  // 语义校验交给 croner（与渲染层下次运行计算同源），覆盖手写检查遗漏的形态
  try {
    new Cron(schedule.trim())
    return null
  } catch (error) {
    return error instanceof Error ? error.message : 'Invalid cron schedule'
  }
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

export function getNextCronOccurrence(schedule: string, fromDate = new Date()): Date | null {
  try {
    return new Cron(schedule.trim()).nextRun(fromDate) ?? null
  } catch {
    return null
  }
}