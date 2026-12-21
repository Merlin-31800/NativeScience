import { describe, it, expect } from 'vitest'
import {
  parseCronToConfig,
  buildCronFromConfig,
  getNextCronOccurrence,
  formatNextRunCodexStyle,
  formatNextRunCompact,
  describeCronRule
} from '../../src/renderer/src/utils/cronHelper'

describe('cronHelper unit tests', () => {
  it('parses standard daily cron expressions into RecurrenceConfig', () => {
    const config = parseCronToConfig('30 14 * * *')
    expect(config.frequency).toBe('daily')
    expect(config.time).toBe('14:30')
  })

  it('parses weekly cron expressions into RecurrenceConfig', () => {
    const config = parseCronToConfig('0 9 * * 1,5')
    expect(config.frequency).toBe('weekly')
    expect(config.time).toBe('09:00')
    expect(config.weekdays).toEqual([1, 5])
  })

  it('parses monthly cron expressions into RecurrenceConfig', () => {
    const config = parseCronToConfig('15 10 1 * *')
    expect(config.frequency).toBe('monthly')
    expect(config.time).toBe('10:15')
    expect(config.dayOfMonth).toBe(1)
  })

  it('parses hourly cron expressions into RecurrenceConfig', () => {
    const config = parseCronToConfig('0 * * * *')
    expect(config.frequency).toBe('hourly')
  })

  it('parses irregular or complex cron as custom mode', () => {
    const config = parseCronToConfig('*/15 8-18 * * 1-5')
    expect(config.frequency).toBe('custom')
    expect(config.customCron).toBe('*/15 8-18 * * 1-5')
  })

  it('builds cron expressions accurately from RecurrenceConfig', () => {
    expect(buildCronFromConfig({ frequency: 'daily', time: '08:45', weekdays: [1], dayOfMonth: 1 })).toBe('45 8 * * *')
    expect(buildCronFromConfig({ frequency: 'weekly', time: '09:00', weekdays: [1, 3, 5], dayOfMonth: 1 })).toBe('0 9 * * 1,3,5')
    expect(buildCronFromConfig({ frequency: 'monthly', time: '12:00', weekdays: [1], dayOfMonth: 15 })).toBe('0 12 15 * *')
    expect(buildCronFromConfig({ frequency: 'hourly', time: '09:00', weekdays: [1], dayOfMonth: 1 })).toBe('0 * * * *')
    expect(buildCronFromConfig({ frequency: 'custom', time: '09:00', weekdays: [1], dayOfMonth: 1, customCron: '*/5 * * * *' })).toBe('*/5 * * * *')
  })

  it('calculates the next cron occurrence in the future', () => {
    const nextDate = getNextCronOccurrence('0 9 * * *')
    expect(nextDate).not.toBeNull()
    if (nextDate) {
      expect(nextDate.getHours()).toBe(9)
      expect(nextDate.getMinutes()).toBe(0)
      expect(nextDate.getTime()).toBeGreaterThan(Date.now() - 60000)
    }
  })

  it('formats dates in OpenAI Codex style (Chinese and English)', () => {
    const fixedDate = new Date(2026, 9, 23, 9, 0, 0) // Oct 23, 2026 (Friday)
    const formattedZh = formatNextRunCodexStyle(fixedDate, 'zh')
    expect(formattedZh).toContain('10月23日')
    expect(formattedZh).toContain('星期五')
    expect(formattedZh).toContain('(时间: 9:00)')

    const formattedEn = formatNextRunCodexStyle(fixedDate, 'en')
    expect(formattedEn).toContain('Oct 23')
    expect(formattedEn).toContain('Friday')
    expect(formattedEn).toContain('(Time: 9:00)')
  })

  it('describeCronRule: 每日/工作日/每周/每小时/每月/自定义（徽章文案，不暴露表达式）', () => {
    expect(describeCronRule('30 9 * * *')).toBe('每天 09:30')
    expect(describeCronRule('0 9 * * 1,2,3,4,5')).toBe('工作日 09:00')
    expect(describeCronRule('0 9 * * 1,5')).toBe('周一、周五 09:00')
    expect(describeCronRule('30 * * * *')).toBe('每小时 30 分')
    expect(describeCronRule('0 10 1 * *')).toBe('每月 1 日 10:00')
    expect(describeCronRule('*/7 9-17 * * *')).toBe('自定义周期')
    expect(describeCronRule('0 9 * * 1-5', 'en')).toBe('Weekdays 09:00')
  })

  it('formatNextRunCompact: 紧凑下次运行', () => {
    const d = new Date(2026, 10, 2, 9, 5)
    expect(formatNextRunCompact(d, 'zh')).toBe('11月2日 9:05')
    expect(formatNextRunCompact(d, 'en')).toBe('Nov 2, 9:05')
    expect(formatNextRunCompact(null)).toBe('暂未安排')
  })
})
