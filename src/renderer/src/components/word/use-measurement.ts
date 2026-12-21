// GenOffice Docs 0688a850 · Copyright 2026 Mainfunc, Inc. · Apache-2.0
// Native Science DW-001 adaptation. See third-party/GenOffice-0688a850.
import { useSyncExternalStore } from 'react'
import { useI18n } from './i18n/locale'
import {
  defaultMeasurementUnit,
  formatLength,
  fromUnit,
  isMeasurementUnit,
  parseLength,
  toUnit,
  UNIT_SUFFIX,
  type MeasurementUnit,
} from './components/ruler-measurement'

const localized: Record<string, Partial<Record<MeasurementUnit, string>>> = {
  ar: { cm: 'سم', mm: 'مم', pt: 'نقطة', pi: 'بيكا' },
  cs: { pt: 'b.' },
  es: { pt: 'pto' },
  he: { cm: 'ס"מ', mm: 'מ"מ', pt: "נק'", pi: 'פיקה' },
  hi: { cm: 'सेमी', mm: 'मिमी' },
  pl: { pt: 'pkt' },
  ru: { cm: 'см', mm: 'мм', pt: 'пт', pi: 'пк' },
  th: { cm: 'ซม.', mm: 'มม.', pt: 'พ.', pi: 'ไพกา' },
  zh: { in: '英寸', cm: '厘米', mm: '毫米', pt: '磅', pi: '派卡' },
  'zh-TW': { in: '英吋', cm: '公分', mm: '公釐', pt: '點' },
}

function watchUnit(update: () => void) {
  window.addEventListener('storage', update)
  window.addEventListener('nexus-ruler-unit', update)
  return () => {
    window.removeEventListener('storage', update)
    window.removeEventListener('nexus-ruler-unit', update)
  }
}

function readUnit(): MeasurementUnit {
  const fallback = defaultMeasurementUnit(globalThis.navigator?.language ?? 'en-US')
  try {
    const raw = globalThis.localStorage?.getItem('nexus.ruler.unit')
    return raw === 'inch' ? 'in' : isMeasurementUnit(raw) ? raw : fallback
  } catch {
    return fallback
  }
}

export function useMeasurement() {
  const { lang } = useI18n()
  const unit = useSyncExternalStore(watchUnit, readUnit, readUnit)
  const suffixes = { ...UNIT_SUFFIX, ...localized[lang] }
  return {
    unit,
    suffix: suffixes[unit],
    format: (twips: number) => formatLength(twips, unit, suffixes[unit]),
    parse: (text: string) => parseLength(text, unit, suffixes),
    toUnit: (twips: number) => toUnit(twips, unit),
    fromUnit: (value: number) => fromUnit(value, unit),
  }
}
