import type { MergeRecord } from '../editor/merge-value'

// UTF-8 CSV only. Quoted fields may span lines or contain commas and doubled quotes.
// Bound cell counts separately so a sparse file cannot expand into a huge grid.
export async function readRecipients(file: File): Promise<MergeRecord[]> {
  if (!/\.csv$/i.test(file.name) || file.size > 8 * 1024 * 1024) throw Error('CSV')
  const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
  const fields: string[] = [],
    rows: MergeRecord[] = []
  let row: string[] = [],
    field = '',
    quoted = false,
    closed = false
  function finishRow() {
    if (row.length > 1024) throw Error('CSV')
    if (!fields.length) {
      const seen = new Map<string, number>()
      row.forEach((raw, i) => {
        const name = raw.trim() || 'Column' + (i + 1)
        const count = seen.get(name) ?? 0
        fields.push(count ? name + (count + 1) : name)
        seen.set(name, count + 1)
      })
    } else {
      if (rows.length >= 100000 || (rows.length + 1) * fields.length > 1000000) throw Error('CSV')
      const record: MergeRecord = Object.create(null)
      fields.forEach((name, i) => {
        record[name] = row[i] ?? ''
      })
      rows.push(record)
    }
    row = []
  }
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quoted) {
      if (ch !== '"') field += ch
      else if (text[i + 1] === '"') {
        field += '"'
        i++
      } else {
        quoted = false
        closed = true
      }
    } else if (ch === ',' || ch === '\r' || ch === '\n') {
      row.push(field)
      if (row.length > 1024) throw Error('CSV')
      field = ''
      closed = false
      if (ch !== ',') finishRow()
      if (ch === '\r' && text[i + 1] === '\n') i++
    } else if (closed) throw Error('CSV')
    else if (ch === '"' && !field) quoted = true
    else field += ch
  }
  if (quoted) throw Error('CSV')
  if (field || row.length || closed) {
    row.push(field)
    finishRow()
  }
  if (!rows.length) throw Error('CSV')
  return rows
}
