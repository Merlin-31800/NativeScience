import { Extension } from '@tiptap/core'
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state'
import type { Node as PmNode } from '@tiptap/pm/model'
import type { EditorView } from '@tiptap/pm/view'

/**
 * Word SEL-12: F8 扩展选择模式。
 * 官方快捷键表:F8 "Start extending the selection"(再按逐级扩展
 * 词 → 句 → 段 → 整篇;Word 还有"节"级,单节文档等价于整篇,此处并入),
 * Shift+F8 "Reduce the selection"(逐级缩小,词级再缩即停止),
 * Esc "Stop extending the selection"(KEY-10)。
 * 输入或非本插件的选区变化自动退出(Word 中键入同样终止扩展)。
 */

const key = new PluginKey<ExtendState>('f8ExtendSelection')

interface ExtendState {
  active: boolean
  /** 扩展锚点:最初按 F8 时光标所在的文档位置 */
  anchor: number
  /** 1=词 2=句 3=段 4=整篇 */
  level: number
}

const OFF: ExtendState = { active: false, anchor: 0, level: 0 }

const WORD_SEGMENTER: Intl.Segmenter | null =
  typeof Intl !== 'undefined' && 'Segmenter' in Intl
    ? new Intl.Segmenter(undefined, { granularity: 'word' })
    : null
const SENTENCE_SEGMENTER: Intl.Segmenter | null =
  typeof Intl !== 'undefined' && 'Segmenter' in Intl
    ? new Intl.Segmenter(undefined, { granularity: 'sentence' })
    : null

/** the segment containing `off`, or the one ending exactly at it (caret right after) */
function segmentAt(
  segmenter: Intl.Segmenter | null,
  text: string,
  off: number,
  wordLike: boolean,
): { start: number; end: number } | null {
  if (!segmenter) return null
  let before: { start: number; end: number } | null = null
  for (const seg of segmenter.segment(text)) {
    const start = seg.index
    const end = seg.index + seg.segment.length
    if (start > off) break
    if (wordLike && !seg.isWordLike) continue
    if (off < end) return { start, end }
    if (end === off) before = { start, end }
  }
  return before
}

/** SEL-14(边距 Ctrl+点击选句):pos 所在句子的文档范围 */
export function sentenceRangeAround(
  doc: PmNode,
  pos: number,
): { from: number; to: number } | null {
  const $a = doc.resolve(Math.min(Math.max(pos, 0), doc.content.size))
  if (!$a.parent.isTextblock) return null
  const start = $a.start()
  const text = $a.parent.textBetween(0, $a.parent.content.size, '\0', '\0')
  const seg = segmentAt(SENTENCE_SEGMENTER, text, $a.parentOffset, false)
  if (!seg) return null
  return { from: start + seg.start, to: start + seg.end }
}

/** selection range of `level` around `anchor` in doc coordinates; null when the
 *  level has no extent there (e.g. word/sentence in an empty paragraph) */
export function levelRange(
  doc: PmNode,
  anchor: number,
  level: number,
): { from: number; to: number } | null {
  if (level >= 4) return { from: 0, to: doc.content.size }
  const $a = doc.resolve(Math.min(Math.max(anchor, 0), doc.content.size))
  if (!$a.parent.isTextblock) {
    return level >= 3 ? { from: $a.before(), to: $a.after() } : null
  }
  const start = $a.start()
  const end = $a.end()
  if (level === 3) return { from: start, to: end }
  // NUL stands in for leaf nodes: never word/sentence text, offsets stay aligned
  const text = $a.parent.textBetween(0, $a.parent.content.size, '\0', '\0')
  const off = $a.parentOffset
  if (level === 2) {
    const seg = segmentAt(SENTENCE_SEGMENTER, text, off, false)
    if (seg) return { from: start + seg.start, to: start + seg.end }
    return { from: start, to: end }
  }
  const seg = segmentAt(WORD_SEGMENTER, text, off, true)
  if (seg) return { from: start + seg.start, to: start + seg.end }
  // caret between words (spaces/punctuation): fall back to the single character
  if (text.length > 0 && off < text.length) return { from: start + off, to: start + off + 1 }
  if (off > 0) return { from: start + off - 1, to: start + off }
  return null
}

function applyLevel(view: EditorView, anchor: number, level: number): void {  const tr = view.state.tr
  tr.setMeta(key, { active: true, anchor, level })
  const range = levelRange(tr.doc, anchor, level)
  if (range) {
    const from = Math.min(range.from, range.to)
    const to = Math.max(range.from, range.to)
    tr.setSelection(TextSelection.create(tr.doc, from, to))
    tr.scrollIntoView()
  }
  view.dispatch(tr)
}

/** one F8 (dir +1) or Shift+F8 (dir -1) press */
export function stepExtend(view: EditorView, dir: 1 | -1): void {
  const st = key.getState(view.state) ?? OFF
  if (dir === 1) {
    if (!st.active) {
      applyLevel(view, view.state.selection.head, 1)
      return
    }
    let lvl = st.level + 1
    while (lvl <= 4 && !levelRange(view.state.doc, st.anchor, lvl)) lvl += 1
    if (lvl <= 4) applyLevel(view, st.anchor, lvl)
    return
  }
  if (!st.active) return
  let lvl = st.level - 1
  while (lvl >= 1 && !levelRange(view.state.doc, st.anchor, lvl)) lvl -= 1
  if (lvl >= 1) {
    applyLevel(view, st.anchor, lvl)
    return
  }
  // below word level: stop extending, collapse the caret back to the anchor
  const tr = view.state.tr
  tr.setSelection(TextSelection.near(tr.doc.resolve(st.anchor)))
  tr.setMeta(key, OFF)
  view.dispatch(tr)
}

export const F8ExtendSelectionExtension = Extension.create({
  name: 'f8ExtendSelection',

  addProseMirrorPlugins() {
    return [
      new Plugin<ExtendState>({
        key,
        state: {
          init: () => OFF,
          apply(tr, value) {
            const meta = tr.getMeta(key)
            if (meta) return meta
            // typing or any foreign selection change (mouse click, caret move)
            // ends extend mode, matching Word
            if (tr.docChanged || tr.selectionSet) return OFF
            return value
          },
        },
        props: {
          handleKeyDown(view, event) {
            if (event.key === 'F8') {
              if (event.ctrlKey || event.metaKey || event.altKey) return false
              event.preventDefault()
              stepExtend(view, event.shiftKey ? -1 : 1)
              return true
            }
            if (event.key === 'Escape') {
              const st = key.getState(view.state)
              if (st?.active) {
                event.preventDefault()
                view.dispatch(view.state.tr.setMeta(key, OFF))
                return true
              }
            }
            return false
          },
        },
        // Word:Esc 在任意位置(含焦点被 Ribbon/面板拿走时)都停止扩展模式。
        // 编辑器路径由 handleKeyDown 覆盖,这里补 document 捕获兜底。
        view(view) {
          const onKey = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return
            if (!key.getState(view.state)?.active) return
            event.preventDefault()
            view.dispatch(view.state.tr.setMeta(key, OFF))
          }
          document.addEventListener('keydown', onKey, true)
          return {
            destroy() {
              document.removeEventListener('keydown', onKey, true)
            },
          }
        },
      }),
    ]
  },
})
