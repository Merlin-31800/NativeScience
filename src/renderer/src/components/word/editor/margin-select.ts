import { Extension } from '@tiptap/core'
import { NodeSelection, Plugin, PluginKey, TextSelection } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'
import { sentenceRangeAround } from './extend-selection'

/**
 * Word SEL-14:左侧页边距是"选择条"——单击选中对应可视行,双击选中整段,
 * Ctrl+单击选中所在句(社区通行行为;官方支持文档无记载,见对比文件 ❓ 备注)。
 * 点击命中 .doc-page(ProseMirror 根)的左内边距区(目标必须是根元素本身,
 * 悬挂缩进探入边距的正文仍按普通点击落光标)。
 */

const key = new PluginKey('marginSelect')

/** pos 所在可视行的范围:沿同一文本块向两侧扩展,直到 coordsAtPos 的 top 跃变 */
function lineRangeAt(view: EditorView, pos: number): { from: number; to: number } | null {
  const $pos = view.state.doc.resolve(pos)
  if (!$pos.parent.isTextblock) return null
  const blockStart = $pos.start()
  const blockEnd = $pos.end()
  const topAt = (p: number, bias: number) => view.coordsAtPos(p, bias)?.top
  const lineTop = topAt(pos, -1)
  if (lineTop == null) return null
  let from = pos
  while (from > blockStart) {
    const t = topAt(from - 1, -1)
    if (t == null || t < lineTop - 2) break
    from -= 1
  }
  let to = pos
  while (to < blockEnd) {
    const t = topAt(to + 1, 1)
    if (t == null || t > lineTop + 2) break
    to += 1
  }
  return { from, to }
}

export const MarginSelectExtension = Extension.create({
  name: 'marginSelect',

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key,
        props: {
          handleDOMEvents: {
            mousedown(view, event) {
              const me = event as MouseEvent
              if (me.button !== 0 || me.target !== view.dom) return false
              const dom = view.dom as HTMLElement
              const rect = dom.getBoundingClientRect()
              const padLeft = parseFloat(getComputedStyle(dom).paddingLeft || '0')
              const contentLeft = rect.left + padLeft
              if (me.clientX >= contentLeft - 1) return false
              // probe the first text position on the clicked visual line at the
              // content edge
              const hit = view.posAtCoords({ left: contentLeft + 2, top: me.clientY })
              if (!hit) return false
              const $pos = view.state.doc.resolve(hit.pos)
              if (!$pos.parent.isTextblock) {
                // 该行是原子块(图片/受保护块):Word 点边距选中该行的对象,
                // 而不是两边(选择条/空白收起)都不管的死区
                if ($pos.depth < 1) return false
                const start = $pos.before(1)
                try {
                  const tr = view.state.tr
                  tr.setSelection(NodeSelection.create(tr.doc, start))
                  tr.scrollIntoView()
                  me.preventDefault()
                  view.dispatch(tr)
                  view.focus()
                  return true
                } catch {
                  return false
                }
              }
              let range: { from: number; to: number } | null
              if (me.detail >= 2) {
                range = { from: $pos.start(), to: $pos.end() }
              } else if (me.ctrlKey || me.metaKey) {
                range = sentenceRangeAround(view.state.doc, hit.pos)
              } else {
                range = lineRangeAt(view, hit.pos)
              }
              if (!range) return false
              me.preventDefault()
              const tr = view.state.tr
              tr.setSelection(TextSelection.create(tr.doc, range.from, range.to))
              tr.scrollIntoView()
              view.dispatch(tr)
              view.focus()
              return true
            },
          },
        },
      }),
    ]
  },
})
