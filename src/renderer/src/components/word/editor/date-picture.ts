// Adapted from GenOffice Docs 0688a850, Apache-2.0, Copyright 2026 Mainfunc, Inc.
/** Word's date-time picture (the text after a DATE or TIME field's \@ switch), English names. */

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
]
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

const two = (n: number): string => String(n).padStart(2, '0')

// longest first, so MMMM is not read as MM MM; a quoted run is literal text
const TOKEN = /'[^']*'|am\/pm|AM\/PM|M{1,4}|d{1,4}|yyyy|yy|h{1,2}|H{1,2}|m{1,2}|s{1,2}/g

const isEnglish = (lang?: string): boolean => !lang || lang.toLowerCase().startsWith('en')

/** one named part of the date in `lang`, the way that language writes it standing in a date */
function localName(
  date: Date,
  lang: string,
  type: 'month' | 'weekday' | 'dayPeriod',
  width: 'long' | 'short',
): string | null {
  try {
    const options: Intl.DateTimeFormatOptions =
      type === 'month'
        ? { month: width, day: 'numeric' }
        : type === 'weekday'
          ? { weekday: width }
          : { hour: 'numeric', hour12: true }
    const parts = new Intl.DateTimeFormat(lang, { ...options, calendar: 'gregory' }).formatToParts(
      date,
    )
    return parts.find((p) => p.type === type)?.value ?? null
  } catch {
    return null
  }
}

/** ASCII as its full-width forms, as Word's \* DBCHAR switch shows a result */
export function toFullWidth(text: string): string {
  return text.replace(/[!-~]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 0xfee0))
}

/** whether a field instruction asks for a full-width result */
export const wantsFullWidth = (instr: string): boolean => /\\\*\s*DBCHAR\b/i.test(instr)

/** `lang` names the months, days and day halves; English when left out */
export function formatDatePicture(date: Date, picture: string, lang?: string): string {
  const hour12 = date.getHours() % 12 || 12
  const named = (type: 'month' | 'weekday' | 'dayPeriod', width: 'long' | 'short') =>
    isEnglish(lang) ? null : localName(date, lang!, type, width)
  return picture.replace(TOKEN, (token) => {
    switch (token) {
      case 'M':
        return String(date.getMonth() + 1)
      case 'MM':
        return two(date.getMonth() + 1)
      case 'MMM':
        return named('month', 'short') ?? MONTHS[date.getMonth()].slice(0, 3)
      case 'MMMM':
        return named('month', 'long') ?? MONTHS[date.getMonth()]
      case 'd':
        return String(date.getDate())
      case 'dd':
        return two(date.getDate())
      case 'ddd':
        return named('weekday', 'short') ?? DAYS[date.getDay()].slice(0, 3)
      case 'dddd':
        return named('weekday', 'long') ?? DAYS[date.getDay()]
      case 'yy':
        return two(date.getFullYear() % 100)
      case 'yyyy':
        return String(date.getFullYear())
      case 'h':
        return String(hour12)
      case 'hh':
        return two(hour12)
      case 'H':
        return String(date.getHours())
      case 'HH':
        return two(date.getHours())
      case 'm':
        return String(date.getMinutes())
      case 'mm':
        return two(date.getMinutes())
      case 's':
        return String(date.getSeconds())
      case 'ss':
        return two(date.getSeconds())
      case 'am/pm':
      case 'AM/PM':
        return named('dayPeriod', 'long') ?? (date.getHours() < 12 ? 'AM' : 'PM')
      default:
        return token.slice(1, -1)
    }
  })
}

/** the picture of a field instruction such as `DATE \@ "MMMM d, yyyy"`, or null without one */
export function datePictureOf(instr: string): string | null {
  const m = /\\@\s*(?:"([^"]*)"|(\S+))/.exec(instr)
  return m ? (m[1] ?? m[2]) : null
}
