// Adapted from GenOffice Docs 0688a850, Copyright 2026 Mainfunc, Inc., Apache-2.0.
import { useState } from 'react'
import type { Editor } from '@tiptap/core'
import type { Node } from '@tiptap/pm/model'
import { decodeEntities, generateTocFieldXml, type Block } from '@genoffice/docx-engine'
import { useI18n } from '../i18n/locale'
import { IconRefresh, IconToc } from './icons'
import { BIG } from './ribbon-tabs'
import { showToast } from './toast-bus'
import { figureTableLabels } from './figure-table-labels'

type Caption = { label: string; text: string; pos: number }
type List = {
  label: string
  from: number
  to: number
  locked: boolean
  instruction: string
}

function instructionLabel(instruction: string) {
  const m = /^\s*SEQ\s+(?:"([^"]+)"|([^\s\\]+))/i.exec(instruction)
  return m?.[1] ?? m?.[2]
}

function caption(node: Node, xml: string, pos: number): Caption | null {
  let label: string | undefined
  node.forEach((child) => {
    const mark = child.marks.find((m) => m.type.name === 'instrField')
    if (mark) label ??= instructionLabel(String(mark.attrs.instr ?? ''))
  })
  if (!label && node.type.name === 'docProtected' && /^<w:p[\s>]/.test(xml)) {
    for (const m of xml.matchAll(
      /<w:instrText\b[^>]*>([^<]+)<\/w:instrText>|<w:fldSimple\b[^>]*\bw:instr="([^"]+)"/g,
    )) {
      label = instructionLabel(decodeEntities(m[1] ?? m[2]))
      if (label) break
    }
  }
  const text = node.textContent.trim() || String(node.attrs.fieldDisplay?.left ?? '').trim()
  return label && text ? { label, text, pos } : null
}

function scan(editor: Editor, blocks: Block[]) {
  const source = new Map(blocks.map((b) => [b.docxIndex, b.originalXml]))
  const captions: Caption[] = []
  let table: List | undefined
  let depth = 0
  editor.state.doc.forEach((node, pos) => {
    const xml = String(node.attrs.genXml ?? source.get(node.attrs.docxIndex) ?? '')
    if (!table && node.type.name === 'docProtected') {
      const instruction =
        /<w:instrText\b[^>]*>(\s*TOC\b[^<]*\\c\s*(?:"[^"]+"|[^\s\\]+)[^<]*)<\/w:instrText>/i.exec(
          xml,
        )?.[1]
      const label = instruction && /\\c\s*(?:"([^"]+)"|([^\s\\]+))/i.exec(instruction)
      if (instruction && label) {
        table = {
          label: decodeEntities(label[1] ?? label[2]),
          instruction,
          from: pos,
          to: -1,
          locked: /\bw:fldLock=["'](?:1|true|on)["']/i.test(xml),
        }
      }
    }
    if (table && table.to === -1) {
      depth += (xml.match(/w:fldCharType=["']begin["']/g) ?? []).length
      depth -= (xml.match(/w:fldCharType=["']end["']/g) ?? []).length
      if (depth === 0 && /w:fldCharType=["']end["']/.test(xml)) table.to = pos + node.nodeSize
      return
    }
    const found = caption(node, xml, pos)
    if (found) captions.push(found)
  })
  return { captions, table: table as List | undefined }
}

export function FigureTableControls({
  editor,
  blocks,
  hasDoc,
  pagesOf,
}: {
  editor: Editor
  blocks: Block[]
  hasDoc: boolean
  pagesOf?: (positions?: number[]) => number[] | null
}) {
  const { t, lang } = useI18n()
  const [name, insert, missing, notFound, locked] = figureTableLabels[lang]
  const [labels, setLabels] = useState<string[]>([])
  function apply(update: boolean, chosen?: string) {
    if (!hasDoc || !editor.isEditable) return
    const { captions, table } = scan(editor, blocks)
    const target = update ? table : undefined
    if (update && (!target || target.to < 0)) return showToast(notFound)
    if (target?.locked) return showToast(locked)
    const kinds = [...new Set(captions.map((c) => c.label))]
    if (!update && !chosen && kinds.length > 1) return setLabels(kinds)
    const label = target?.label ?? chosen ?? kinds[0]
    const entries = captions.filter((c) => c.label === label)
    if (!entries.length) return showToast(missing)
    const pages = pagesOf?.(entries.map((c) => c.pos))
    const lines = entries.map((c, i) => ({
      text: c.text,
      pageNo: pages?.[i],
      level: 1,
    }))
    const escaped = label
      .replace(/"/g, '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
    const instr = target?.instruction ?? ' TOC \\h \\z \\c "' + escaped + '" '
    const nodes = generateTocFieldXml(lines).map((xml, i) => ({
      type: 'docProtected',
      attrs: {
        docxIndex: null,
        blockType: 'passthrough',
        label: name,
        styleId: 'TableofFigures',
        genXml: xml
          .replace('w:val="TOC1"', 'w:val="TableofFigures"')
          .replace(/(<w:instrText\b[^>]*>)[^<]*/, (_, open) => open + instr),
        fieldDisplay: {
          kind: 'tocLine',
          left: lines[i].text,
          right: String(lines[i].pageNo ?? ''),
          level: 1,
          leader: 'dot',
        },
      },
    }))
    if (target) editor.chain().focus().deleteRange(target).insertContentAt(target.from, nodes).run()
    else editor.chain().focus().insertContent(nodes).run()
  }
  return (
    <>
      <button className="rb-big" disabled={!hasDoc} data-tip={insert} onClick={() => apply(false)}>
        <span className="rb-big-icon">
          <IconToc size={BIG} />
        </span>
        <span>{insert}</span>
      </button>
      <button
        className="rb-small"
        disabled={!hasDoc}
        data-tip={t('ribbonTocUpdate')}
        aria-label={name + ' ' + t('ribbonTocUpdate')}
        onClick={() => apply(true)}
      >
        <IconRefresh size={14} />
        <span className="rb-small-label">{t('ribbonTocUpdate')}</span>
      </button>
      {labels.length > 0 && (
        <div className="modal-backdrop" onClick={() => setLabels([])}>
          <form
            className="modal"
            role="dialog"
            aria-label={name}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setLabels([])
            }}
            onSubmit={(e) => {
              e.preventDefault()
              const label = String(new FormData(e.currentTarget).get('label'))
              setLabels([])
              apply(false, label)
            }}
          >
            <h2>{name}</h2>
            <label>
              {t('ribbonCaptionLabel')}
              <select autoFocus data-it="label" name="label">
                {labels.map((l) => (
                  <option key={l}>{l}</option>
                ))}
              </select>
            </label>
            <div className="modal-actions">
              <button type="button" onClick={() => setLabels([])}>
                {t('ribbonCancel')}
              </button>
              <button type="submit" className="primary">
                {t('ribbonOk')}
              </button>
            </div>
          </form>
        </div>
      )}
    </>
  )
}
