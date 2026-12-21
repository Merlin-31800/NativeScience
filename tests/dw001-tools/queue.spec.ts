import { it, expect, vi } from 'vitest'
import { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { EditQueueCard } from '../../src/renderer/src/components/word/ai/EditQueueCard'
import { addQueueAnchor } from '../../src/renderer/src/components/word/editor/ai-queue-anchors'
import { openDocument, closeDocument } from '../../src/main/docx/headless/headlessDocument'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

it('AI-10 offline send is unavailable while local edit and removal remain active', async () => {
  const doc = await openDocument(readFileSync(join(process.env.DW_TOOLS_DIR!, 'qa/shared/repeat.docx')))
  const editor = doc.editor
  addQueueAnchor(editor, 'ok', 19, 31)
  const div = document.createElement('div')
  document.body.appendChild(div)
  const root = createRoot(div)
  const send = vi.fn(),
    remove = vi.fn()
  const items = ['ok', 'lost'].map((qid) => ({ qid, capturedText: 'synthetic', instruction: 'edit' }))
  const render = (onSend?: () => void, busy = false) =>
    flushSync(() =>
      root.render(
        createElement(EditQueueCard, {
          editor,
          items,
          onSend,
          busy,
          onRemove: remove,
          onEditInstruction: vi.fn(),
          onDiscardAll: vi.fn(),
          onFocus: vi.fn(),
        }),
      ),
    )
  try {
    render()
    const button = div.querySelector<HTMLButtonElement>('.ai-queue-send')!
    expect(button.disabled).toBe(true)
    button.focus()
    expect(document.activeElement).not.toBe(button)
    button.click()
    expect(div.querySelectorAll('.ai-queue-row.stale').length).toBe(1)
    const [edit, del] = div.querySelectorAll<HTMLButtonElement>('.ai-queue-row-btn')
    expect(edit.disabled || del.disabled).toBe(false)
    del.click()
    expect(remove).toHaveBeenCalledWith('ok')
    render(send)
    expect(button.disabled).toBe(false)
    button.click()
    expect(send).toHaveBeenCalledTimes(1)
    render(send, true)
    expect(button.disabled).toBe(true)
    flushSync(() => root.unmount())
  } finally {
    div.remove()
    closeDocument(doc)
  }
})
