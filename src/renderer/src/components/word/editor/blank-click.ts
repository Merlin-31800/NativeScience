import { Extension } from '@tiptap/core'
import { Plugin, Selection } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'

/**
 * Word SEL-15:单击文档区任意空白都应收起当前选区(收成光标)。
 * ProseMirror 只处理落在文字上的点击——点在页面边距(view.dom 自身的
 * padding)、页缝或页面外灰画布(.page-wrap)时 posAtCoords 落空/事件
 * 根本不进编辑器,选区就一直挂着,用户"单击取消不掉"。
 * 这里补齐:边距上的单击把光标放到最近文本位(posAtCoords 探测),
 * 探测不到、点在页缝或灰画布时收成选区起点的光标。左选择条、页眉
 * 页脚、文字内容本身各有既有处理,全部放行。
 */

/**
 * 塌缩到最近文本光标。必须用 textOnly 搜索:TextSelection.near 对可选
 * 原子会返回 NodeSelection 自身,create 出 depth=0 的非法光标(键入会新
 * 开杂散空段)。leaveIsolating 时跳出 isolating 容器(表格):点页缝收起
 * 表内选区,光标要落到表外正文(Word:点表格外的空白即离开表格)。
 */
function collapseTo(view: EditorView, pos: number, leaveIsolating = false) {
  const doc = view.state.doc
  const p = Math.min(Math.max(pos, 0), doc.content.size)
  const $pos = doc.resolve(p)
  let caret: Selection | null = null
  if (leaveIsolating) {
    for (let d = $pos.depth; d > 0; d--) {
      if ($pos.node(d).type.spec.isolating) {
        const outside = Math.min($pos.after(d), doc.content.size)
        caret =
          Selection.findFrom(doc.resolve(outside), 1, true) ??
          Selection.findFrom(doc.resolve(outside), -1, true)
        break
      }
    }
  }
  caret ??= Selection.findFrom($pos, 1, true) ?? Selection.findFrom($pos, -1, true)
  if (!caret) return
  view.dispatch(view.state.tr.setSelection(caret))
  if (!view.hasFocus()) view.focus()
}

export const BlankClickExtension = Extension.create({
  name: 'blankClick',

  addProseMirrorPlugins() {
    const editor = this.editor
    return [
      new Plugin({
        view(initView: EditorView) {
          const onMousedown = (e: MouseEvent) => {
            if (e.button !== 0 || e.defaultPrevented) return
            const view = editor.view ?? initView
            const dom = view.dom as HTMLElement
            const target = e.target as HTMLElement | null
            if (!target) return
            const sel = view.state.selection
            if (sel.empty) return
            if (target.closest('.hf-variant-chips')) return
            if (target.closest('.page-hf')) {
              // HF 编辑模式中,页眉页脚区有自己的进出语义;正文模式下单击
              // 页眉区不动页眉(Word:双击才进编辑),但应收起正文选区,
              // 且阻止原生焦点被页眉容器抢走(否则选区挂在正文里取消不掉)。
              // preventDefault 不取消 click/dblclick,双击进入编辑不受影响。
              if (document.querySelector('.doc-mode-hf-active')) return
              e.preventDefault()
              collapseTo(view, sel.from)
              return
            }
            // 纯显示/受保护块(passthrough 等,contenteditable=false 子树):
            // PM 不处理其中的点击,wireProtectedInteractionMode 只接管带
            // move-handle / 文字容器的块——其余块上非空选区(如 Ctrl+A)单击
            // 会永远收不掉。Word:全选后点任意位置都收起。这里在 mousedown
            // 记下选区,click 后仍原样未动(没进编辑/没选对象)则塌缩到点击处;
            // 已被其它交互改过选区的路径不误伤。
            const block = target.closest('[data-doc-protected]') as HTMLElement | null
            if (block && view.dom.contains(block)) {
              const before = `${sel.from}:${sel.to}`
              const onUp = (ev: MouseEvent) => {
                clearTimeout(timer)
                document.removeEventListener('click', onUp, true)
                if (view.isDestroyed) return
                const cur = view.state.selection
                if (!cur.empty && `${cur.from}:${cur.to}` === before) {
                  const hit = view.posAtCoords({ left: ev.clientX, top: ev.clientY })
                  collapseTo(view, hit ? hit.pos : sel.from)
                }
              }
              const timer = setTimeout(() => document.removeEventListener('click', onUp, true), 800)
              document.addEventListener('click', onUp, true)
              return
            }
            if (target === dom) {
              // 左侧选择条(marginSelect)在其后触发,这里放行别抢
              const rect = dom.getBoundingClientRect()
              const padLeft = parseFloat(getComputedStyle(dom).paddingLeft || '0')
              if (e.clientX < rect.left + padLeft - 1) return
              e.preventDefault()
              const hit = view.posAtCoords({ left: e.clientX, top: e.clientY })
              collapseTo(view, hit ? hit.pos : sel.from, true)
            } else if (target.closest('.page-gap')) {
              e.preventDefault()
              collapseTo(view, sel.from, true)
            } else {
              const wrap = dom.closest('.page-wrap')
              if (wrap && wrap.contains(target) && !dom.contains(target)) {
                e.preventDefault()
                collapseTo(view, sel.from, true)
              }
            }
          }
          document.addEventListener('mousedown', onMousedown, true)
          return {
            destroy() {
              document.removeEventListener('mousedown', onMousedown, true)
            },
          }
        },
      }),
    ]
  },
})
