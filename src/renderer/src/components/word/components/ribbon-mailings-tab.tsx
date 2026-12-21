// Adapted for Native Science from GenOffice Docs 0688a850, Copyright 2026 Mainfunc, Inc., Apache-2.0.
import { useLayoutEffect, useRef, useState } from 'react'
import type { Editor } from '@tiptap/core'
import { useI18n } from '../i18n/locale'
import { collectFields } from '../editor/field-codes'
import { mergeFieldName } from '../editor/merge-value'
import { showMergeRecord } from '../editor/merge-preview'
import type { MergeRecord } from '../editor/merge-value'
import { readRecipients } from './merge-csv'
import { IconEye } from './icons'
import './ribbon-mailings-tab.css'

export function useMailPreview(editor: Editor, hasDoc: boolean, path: string | null) {
  const [rows, setRows] = useState<MergeRecord[]>([])
  const [index, setIndex] = useState(0)
  const [preview, setPreview] = useState(false)
  const [noFields, setNoFields] = useState(false)
  const [failed, setFailed] = useState(false)
  const generation = useRef(0)
  useLayoutEffect(() => {
    setRows((old) => (old.length ? [] : old))
    setNoFields(false)
    setIndex(0)
    setPreview(false)
    setFailed(false)
    return () => {
      generation.current++
      showMergeRecord(editor, null)
    }
  }, [editor, hasDoc, path])
  const record = preview ? rows[index] : null
  useLayoutEffect(() => {
    showMergeRecord(editor, record ?? null)
  }, [editor, record])

  async function choose(file: File) {
    const token = ++generation.current
    try {
      const records = await readRecipients(file)
      if (generation.current !== token) return
      setNoFields(!collectFields(editor.state.doc).some((field) => mergeFieldName(field.instr)))
      setRows(records)
      setIndex(0)
      setFailed(false)
    } catch {
      if (generation.current === token) setFailed(true)
    }
  }
  return {
    hasDoc,
    choose,
    failed,
    noFields,
    count: rows.length,
    index,
    setIndex,
    preview,
    setPreview,
  }
}

export function MailingsTab({
  hasDoc,
  choose,
  failed,
  noFields,
  count,
  index,
  setIndex,
  preview,
  setPreview,
}: ReturnType<typeof useMailPreview>) {
  const input = useRef<HTMLInputElement>(null)
  const { t } = useI18n()
  function move(label: string, to: number, path: string) {
    return (
      <button
        className="rb-icon"
        disabled={!count}
        data-tip={label}
        aria-label={label}
        onClick={() => setIndex(Math.min(Math.max(to, 0), count - 1))}
      >
        <svg
          width="16"
          height="16"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.3"
        >
          <path d={path} />
        </svg>
      </button>
    )
  }
  return (
    <>
      <div className="ribbon-group">
        <div className="ribbon-group-items">
          <input
            hidden
            type="file"
            accept=".csv"
            ref={input}
            onChange={(e) => {
              const file = e.currentTarget.files?.[0]
              e.currentTarget.value = ''
              if (file) void choose(file)
            }}
          />
          <button
            className="rb-big"
            disabled={!hasDoc}
            data-tip="CSV (UTF-8)"
            onClick={() => input.current?.click()}
          >
            <svg width="28" height="28" viewBox="0 0 16 16" fill="none" stroke="currentColor">
              <circle cx="6.2" cy="5.66" r="1.98" />
              <path d="M2.78 12.5c.27-2.16 1.53-3.24 3.42-3.24s3.15 1.08 3.42 3.24M10.34 3.86a1.89 1.89 0 0 1 0 3.6M11.24 9.44c1.17.45 1.8 1.44 1.98 3.06" />
            </svg>
            <span>{t('ribbonSelectRecipients')}</span>
          </button>
        </div>
        <div className="ribbon-group-label">{t('ribbonMailingsSource')} · CSV (UTF-8)</div>
      </div>
      <div className="ribbon-sep" />
      <div className="ribbon-group">
        <div className="ribbon-group-items">
          <button
            className={'rb-big' + (preview ? ' active' : '')}
            aria-pressed={preview}
            disabled={!count}
            onClick={() => setPreview(!preview)}
          >
            <IconEye size={28} />
            <span>{t('ribbonPreviewResults')}</span>
          </button>
          <div className="rb-col rb-pair">
            <div className="rb-row">
              {move(t('ribbonMailingsFirst'), 0, 'M4 3.4v9.2M11.6 3.6 7 8l4.6 4.4')}
              {move(t('ribbonMailingsPrev'), index - 1, 'M10 3.5 5.5 8l4.5 4.5')}
              <label className="layout-num mailings-field">
                <span>{t('ribbonMailingsRecordBox')}</span>
                <input
                  type="number"
                  min={1}
                  max={Math.max(count, 1)}
                  step={1}
                  disabled={!count}
                  aria-label={t('ribbonMailingsRecordBox')}
                  key={index + ':' + count}
                  defaultValue={count ? index + 1 : ''}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      e.currentTarget.blur()
                    }
                  }}
                  onBlur={(e) => {
                    const value = e.currentTarget.valueAsNumber
                    const next = Number.isInteger(value)
                      ? Math.min(Math.max(value, 1), count) - 1
                      : index
                    e.currentTarget.value = String(next + 1)
                    if (next !== index) setIndex(next)
                  }}
                />
              </label>
              {move(t('ribbonMailingsNext'), index + 1, 'M6 3.5 10.5 8 6 12.5')}
              {move(t('ribbonMailingsLast'), count - 1, 'M12 3.4v9.2M4.4 3.6 9 8l-4.6 4.4')}
            </div>
            <div className="rb-row">
              <span className="mailings-status" role="status" data-testid="mailings-record-status">
                {count
                  ? t('ribbonMailingsRecord', { n: index + 1, total: count })
                  : t('ribbonMailingsNoSource')}
              </span>
              {noFields && !failed && <span>{t('ribbonMailingsNoFields')}</span>}
              {failed && <span role="alert">CSV · {t('ribbonMailingsNoFields')}</span>}
            </div>
          </div>
        </div>
        <div className="ribbon-group-label">{t('ribbonPreviewResults')}</div>
      </div>
    </>
  )
}
