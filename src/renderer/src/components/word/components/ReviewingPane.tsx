import { useEffect, useMemo, useState } from 'react'
import type { Editor } from '@tiptap/core'
import { TextSelection } from '@tiptap/pm/state'
import type { CommentInfo } from '@genoffice/docx-engine'
import { useI18n, type StringKey } from '../i18n/locale'
import {
  reviewingPaneItems,
  reviewingPaneSummary,
  type ReviewingItem,
} from '../editor/reviewing-pane'
import { revisionAuthorColor } from '../editor/rev-colors'

const GROUP_LABEL: Record<'ins' | 'del' | 'fmt' | 'both', StringKey> = {
  ins: 'appRevKindIns',
  del: 'appRevKindDel',
  fmt: 'appRevKindFmt',
  both: 'appRevKindBoth',
}

/**
 * Word CMT-10 审阅窗格:垂直(文档侧)/ 水平(文档下)窗格,按文档顺序列出
 * 全部修订与批注线程;顶部统计摘要(可见修订与批注的确切数量);点击条目
 * 定位并选中正文锚点(批注复用闪烁动画)。
 */
export function ReviewingPane({
  editor,
  comments,
  placement,
  onClose,
}: {
  editor: Editor
  comments: CommentInfo[]
  placement: 'vertical' | 'horizontal'
  onClose: () => void
}) {
  const { t } = useI18n()
  const [version, setVersion] = useState(0)

  // doc edits refresh the list (selection-only moves don't)
  useEffect(() => {
    const update = () => setVersion((v) => v + 1)
    editor.on('update', update)
    return () => {
      editor.off('update', update)
    }
  }, [editor])

  const items = useMemo(
    () => reviewingPaneItems(editor.state.doc, comments),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [editor, comments, version],
  )
  const summary = reviewingPaneSummary(items)

  const jump = (item: ReviewingItem) => {
    if (item.from === Number.MAX_SAFE_INTEGER) return
    const view = editor.view
    const tr = view.state.tr
    tr.setSelection(
      TextSelection.between(tr.doc.resolve(item.from), tr.doc.resolve(Math.max(item.from + 1, item.to))),
    )
    tr.scrollIntoView()
    view.dispatch(tr)
    editor.commands.focus()
    if (item.type === 'comment') {
      try {
        for (const el of document.querySelectorAll<HTMLElement>('.ProseMirror .doc-comment')) {
          if ((el.dataset.commentIds ?? '').split(' ').includes(item.id)) {
            el.classList.remove('doc-comment-flash')
            void el.offsetWidth
            el.classList.add('doc-comment-flash')
          }
        }
      } catch {
        /* headless */
      }
    }
  }

  return (
    <aside className={`reviewing-pane ${placement}`}>
      <div className="reviewing-pane-head">
        <span className="reviewing-pane-title">{t('ribbonReviewingPane')}</span>
        <span className="reviewing-pane-summary">
          {t('appReviewingSummary', { rev: summary.revisions, cmt: summary.comments })}
        </span>
        <button className="reviewing-pane-close" aria-label={t('appClose')} onClick={onClose}>
          ×
        </button>
      </div>
      <div className="reviewing-pane-list">
        {items.length === 0 && <div className="reviewing-pane-empty">{t('appReviewingEmpty')}</div>}
        {items.map((item, i) => {
          if (item.type === 'revision') {
            const { ink } = revisionAuthorColor(item.author)
            return (
              <button key={`r${i}`} className="reviewing-item" onClick={() => jump(item)}>
                <span className="reviewing-item-tag rev" style={{ color: ink }}>
                  {t(GROUP_LABEL[item.group])}
                </span>
                <span className="reviewing-item-body">
                  <span className="reviewing-item-snippet">{item.snippet || '¶'}</span>
                  <span className="reviewing-item-meta">
                    {item.author || t('appUnknownAuthor')}
                    {item.date ? ` · ${item.date.slice(0, 10)}` : ''}
                  </span>
                </span>
              </button>
            )
          }
          return (
            <button key={`c${item.id}`} className="reviewing-item" onClick={() => jump(item)}>
              <span className="reviewing-item-tag cmt">{t('ribbonTabReview')}</span>
              <span className="reviewing-item-body">
                <span className="reviewing-item-snippet">{item.snippet}</span>
                <span className="reviewing-item-meta">
                  {item.author || t('appUnknownAuthor')}
                  {item.replyCount > 0 ? ` · ${t('appReviewingReplies', { n: item.replyCount })}` : ''}
                  {item.done ? ` · ${t('appReviewingResolved')}` : ''}
                </span>
              </span>
            </button>
          )
        })}
      </div>
    </aside>
  )
}
