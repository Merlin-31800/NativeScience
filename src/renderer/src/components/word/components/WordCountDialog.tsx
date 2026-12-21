// GenOffice Docs 0688a850 Apache-2.0. Copyright 2026 Mainfunc, Inc.
// Native Science DW-001 CMD-347. Use local counters and the active note lists.
/**
 * Word's Word Count dialog (Tools ▸ Word Count). Read-only counts; the
 * numbers are computed in App.tsx where the paginated DOM lives.
 */
import { useMemo, useState } from 'react'
import { asianCharCount, countWords, nonAsianWordCount } from '../word-count'
import { useI18n } from '../i18n/locale'
import { useModalKeys } from './modal-keys'

/** fields of Word's Word Count dialog */
export interface DocStats {
  pages: number
  words: number
  asianChars: number
  nonAsianWords: number
  charsNoSpace: number
  charsWithSpace: number
  paragraphs: number
  lines: number
}

const ROWS = [
  ['appStatPages', 'pages'],
  ['appStatWords', 'words'],
  ['appStatCharsNoSpaces', 'charsNoSpace'],
  ['appStatCharsWithSpaces', 'charsWithSpace'],
  ['appStatNonAsianWords', 'nonAsianWords'],
  ['appStatAsianChars', 'asianChars'],
  ['appStatParagraphs', 'paragraphs'],
  ['appStatLines', 'lines'],
] as const

const INCLUDE_NOTES_KEY = 'docs-word-count-include-notes'

export function WordCountDialog({
  stats,
  footnotes,
  endnotes,
  onClose,
}: {
  /** the document body */
  stats: DocStats
  /** what the footnotes and endnotes add to each figure */
  footnotes: readonly { text: string }[]
  endnotes: readonly { text: string }[]
  onClose: () => void
}) {
  const { t, lang } = useI18n()
  const notes = useMemo((): DocStats => {
    const text = [...footnotes, ...endnotes].map(n => n.text).join('\n')
    const paragraphs = text.split('\n').filter(p => p.trim()).length
    return {
      words: countWords(text), asianChars: asianCharCount(text),
      nonAsianWords: nonAsianWordCount(text), paragraphs, pages: 0, lines: paragraphs,
      charsNoSpace: text.replace(/\s/g, '').length,
      charsWithSpace: text.replace(/\n/g, '').length,
    }
  }, [footnotes, endnotes])
  const modalKeys = useModalKeys(onClose)
  const [includeNotes, setIncludeNotes] = useState(
    () => localStorage.getItem(INCLUDE_NOTES_KEY) !== '0',
  )

  return (
    <div
      className="modal-backdrop"
      ref={modalKeys.ref}
      onKeyDown={modalKeys.onKeyDown}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="modal word-count-dialog" role="dialog" aria-label={t('appWordCountTitle')}>
        <h2>{t('appWordCountTitle')}</h2>
        <table className="stats-table">
          <tbody>
            {ROWS.map(([labelKey, field]) => (
              <tr key={field} data-stat={field}>
                <td>{t(labelKey)}</td>
                <td>{stats[field] + (includeNotes ? notes[field] : 0)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <label className="stats-check">
          <input
            type="checkbox"
            checked={includeNotes}
            onChange={(e) => {
              setIncludeNotes(e.target.checked)
              localStorage.setItem(INCLUDE_NOTES_KEY, e.target.checked ? '1' : '0')
            }}
          />
          {lang.startsWith('zh') ? '包括脚注和尾注' : 'Include footnotes and endnotes'}
        </label>
        <div className="modal-actions">
          <button className="btn-primary" onClick={onClose}>
            {t('appClose')}
          </button>
        </div>
      </div>
    </div>
  )
}
