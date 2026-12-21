import { useState } from 'react'
import type { Editor } from '@tiptap/core'
import type { Block } from '@genoffice/docx-engine'
import { useModalKeys } from './modal-keys'
import { useI18n } from '../i18n/locale'
import { insertToc, titleRanges, updateTocField } from '../editor/title-toc'

export function TocSettings({
  editor, blocks, headingPages, onClose,
}: {
  editor: Editor
  blocks: Block[]
  headingPages: () => number[] | null
  onClose: () => void
}) {
  const { t } = useI18n()
  const modalKeys = useModalKeys(onClose)
  const [initial] = useState(() => editor.state.doc)
  const [range] = useState(() => titleRanges(initial, blocks)[0])
  const [levels, setLevels] = useState(() =>
    Number(/\\o\s+"1-([1-9])"/.exec(range?.instr.replace(/&quot;/g, '"') ?? '')?.[1] ?? 3),
  )
  return (
    <div className="modal-backdrop" ref={modalKeys.ref} onKeyDown={modalKeys.onKeyDown}
      onMouseDown={e => e.target === e.currentTarget && onClose()}>
      <form className="modal gs-form index-tables-dialog" aria-labelledby="toc-heading" role="dialog"
        aria-modal="true" onSubmit={e => {
          e.preventDefault()
          onClose()
          if (!editor.isEditable || editor.state.doc !== initial || range?.locked) return
          if (range) updateTocField(editor, blocks, headingPages, range.from, levels)
          else insertToc(editor, headingPages, levels)
        }}>
        <h2 id="toc-heading">{t('ribbonItTitle')}</h2>
        <p>{t('ribbonItTocHint')}</p>
        <div className="modal-row margin-row">
          <label>{t('ribbonItShowLevels')}
            <input type="number" min={1} max={9} data-it="levels" autoFocus
              value={levels} onChange={e => setLevels(Math.min(9, Math.max(1, Math.round(Number(e.target.value)) || 1)))}/>
          </label>
        </div>
        <div className="modal-actions">
          <button type="button" onClick={onClose}>{t('ribbonCancel')}</button>
          <button type="submit" className="primary" disabled={!!range?.locked}>{t('ribbonOk')}</button>
        </div>
      </form>
    </div>
  )
}
