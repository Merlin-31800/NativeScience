import type { NoteInfo } from '@genoffice/docx-engine'
import { noteMarkText } from '../note-format'
import { useI18n } from '../i18n/locale'

function NoteRow({
  marker,
  note,
  editTip,
  deleteTip,
  onEdit,
  onDelete,
}: {
  marker: string
  note: NoteInfo
  editTip: string
  deleteTip: string
  onEdit: (id: string) => void
  onDelete: (id: string) => void
}) {
  const runs = note.richParas?.[0]
  const index = runs?.findIndex((r) => r.refMark) ?? -1
  const lead = runs && index > 0 ? runs.slice(0, index).map((r) => r.text).join('') : ''
  const inline = !!lead && !note.noRefMark && note.text.startsWith(lead)
  return (
    <div className="page-note">
      {!note.noRefMark && !inline && <sup>{marker}</sup>}
      <span className="page-note-text">
        {inline ? (
          <>
            {lead}
            <sup className="page-note-inline-mark">{marker}</sup>
            {note.text.slice(lead.length)}
          </>
        ) : note.text}
      </span>
      <button
        className="page-note-btn"
        data-tip={editTip}
        aria-label={editTip}
        onClick={() => onEdit(note.id)}
      >
        ✎
      </button>
      <button
        className="page-note-btn"
        data-tip={deleteTip}
        aria-label={deleteTip}
        onClick={() => onDelete(note.id)}
      >
        ×
      </button>
    </div>
  )
}

/** End-of-document footnote list; entries already shown in canvas page gaps are skipped (numbering keeps full-list order) */
export function PageFootnotes({
  notes,
  skipIds,
  numberOf,
  markerOf,
  onEdit,
  onDelete,
}: {
  notes: NoteInfo[]
  skipIds: ReadonlySet<string>
  /** display number of a note (document reference order); default = list position */
  numberOf?: (note: NoteInfo, index: number) => number
  markerOf?: (note: NoteInfo, index: number) => string
  onEdit: (id: string) => void
  onDelete: (id: string) => void
}) {
  const { t } = useI18n()
  const shown = notes.filter((n) => !skipIds.has(n.id))
  if (shown.length === 0) return null
  return (
    <div className="page-notes">
      {shown.map((n) => (
        <NoteRow
          key={`f${n.id}`}
          marker={markerOf?.(n, notes.indexOf(n)) ?? noteMarkText('footnote', numberOf?.(n, notes.indexOf(n)) ?? notes.indexOf(n) + 1)}
          note={n}
          editTip={t('appEditFootnote')}
          deleteTip={t('appDeleteFootnote')}
          onEdit={onEdit}
          onDelete={onDelete}
        />
      ))}
    </div>
  )
}

/**
 * Endnote area (lowerRoman unless w:endnotePr says otherwise), never mixed into the footnote block. Word shows
 * no heading and places it right after the last body line, so when the measured
 * flow-end anchor is available the area is absolutely positioned there instead
 * of stacking after the (page-tall) editor.
 */
export function PageEndnotes({
  notes,
  top,
  numberOf,
  markerOf,
  onEdit,
  onDelete,
}: {
  notes: NoteInfo[]
  /** flow-end anchor (layout px from the page-wrap top); null = not measured yet */
  top: number | null
  numberOf?: (note: NoteInfo, index: number) => number
  markerOf?: (note: NoteInfo, index: number) => string
  onEdit: (id: string) => void
  onDelete: (id: string) => void
}) {
  const { t } = useI18n()
  if (notes.length === 0) return null
  return (
    <div
      className={`page-notes page-endnotes${top != null ? ' page-endnotes-anchored' : ''}`}
      style={top != null ? { top } : undefined}
    >
      {notes.map((n, i) => (
        <NoteRow
          key={`e${n.id}`}
          marker={markerOf?.(n, i) ?? noteMarkText('endnote', numberOf?.(n, i) ?? i + 1)}
          note={n}
          editTip={t('appEditEndnote')}
          deleteTip={t('appDeleteEndnote')}
          onEdit={onEdit}
          onDelete={onDelete}
        />
      ))}
    </div>
  )
}
