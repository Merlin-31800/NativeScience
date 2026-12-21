import { Extension } from '@tiptap/core'
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'

/**
 * Word KEY-07:Shift+F5 / Ctrl+Alt+Z —— 在最近的编辑位置之间循环跳转。
 * 官方快捷键表:"Move the cursor to the location of the previous revision.";
 * 通行行为:最多记忆 4 处编辑位置,按 Shift+F5 逆序循环(最后一处 → 最早 → 回绕)。
 * 连续在同一处编辑(±2)只记一条;跳转本身(selection-only)不计入。
 * Word 还能在刚打开的文档里跳到上次保存前的最后编辑处——跨会话持久化未做,
 * 见对比文件 TRK/KEY 备注。
 */

/** 纯状态机:编辑位置环形栈 + 游标(独立导出以便单测) */
export class LastEditTracker {
  private stack: number[] = []
  private ptr = -1

  /** 记录一次编辑的落点;与栈顶距离 ≤2 视为同一处(连续键入不产生新条目) */
  push(pos: number): void {
    const top = this.stack[this.stack.length - 1]
    if (top != null && Math.abs(top - pos) <= 2) {
      this.ptr = this.stack.length - 1
      return
    }
    this.stack.push(pos)
    if (this.stack.length > 4) this.stack.shift()
    this.ptr = this.stack.length - 1
  }

  /** 逆序取下一处编辑位置;不足两处(无"上一处"可言)返回 null */
  jump(): number | null {
    if (this.stack.length < 2) return null
    this.ptr -= 1
    if (this.ptr < 0) this.ptr = this.stack.length - 1
    return this.stack[this.ptr] ?? null
  }

  get size(): number {
    return this.stack.length
  }
}

const key = new PluginKey('lastEditJump')

export const LastEditJumpExtension = Extension.create({
  name: 'lastEditJump',

  addProseMirrorPlugins() {
    const tracker = new LastEditTracker()
    return [
      new Plugin({
        key,
        appendTransaction(transactions, _oldState, newState) {
          // record the caret's resting spot after each edit batch; our own
          // jump dispatches are selection-only (docChanged false) and skip this
          if (transactions.some((tr) => tr.docChanged)) {
            tracker.push(newState.selection.head)
          }
          return null
        },
        props: {
          handleKeyDown(view: EditorView, event: KeyboardEvent) {
            const isShiftF5 = event.key === 'F5' && event.shiftKey
            const isCtrlAltZ =
              (event.ctrlKey || event.metaKey) && event.altKey && !event.shiftKey &&
              event.key.toLowerCase() === 'z'
            if (!isShiftF5 && !isCtrlAltZ) return false
            if (isShiftF5 && (event.ctrlKey || event.metaKey || event.altKey)) return false
            // Shift+F5 即便无处置跳(刚打开/不足两处编辑)也必须拦截:
            // 放行会触发 Chromium 默认的"重新加载",未保存内容被硬刷
            if (isShiftF5) event.preventDefault()
            const pos = tracker.jump()
            if (pos == null) return true
            const tr = view.state.tr
            // 文档收缩后环形栈里的旧位置可能已越界(大删后 resolve 抛
            // RangeError → 跳转静默失败),先钳制到当前文档范围
            const clamped = Math.min(Math.max(pos, 0), tr.doc.content.size)
            tr.setSelection(TextSelection.near(tr.doc.resolve(clamped)))
            tr.scrollIntoView()
            view.dispatch(tr)
            return true
          },
        },
      }),
    ]
  },
})
