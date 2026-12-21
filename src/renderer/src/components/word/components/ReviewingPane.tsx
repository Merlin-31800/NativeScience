// GenOffice Docs 0688a850, Copyright 2026 Mainfunc, Inc. Apache-2.0.
// Native Science DW-001 2026-12-20: visible body revisions, document-local jumps.
import { revisionShown, storyName, type StoryRevision, type RevisionFilter } from '../editor/revisions'
import { useEffect, useMemo, useState } from 'react'
import type { Editor } from '@tiptap/core'
import { TextSelection } from '@tiptap/pm/state'
import type { CommentInfo } from '@genoffice/docx-engine'
import { useI18n } from '../i18n/locale'
import {
  reviewingPaneItems,
  reviewingPaneSummary,
  type ReviewingItem,
} from '../editor/reviewing-pane'
import { revisionAuthorColor } from '../editor/rev-colors'

// WR9: use the 0688a850 ReviewingPane labels for the kinds in this schema.
// Only the four generic groups are present in the local locale catalog.
export function useRevisionLabels(): Record<StoryRevision['kind'], string> {
  const { t, lang } = useI18n()
  const zh = lang.startsWith('zh')
  return {
    ins: t('appRevKindIns'), del: t('appRevKindDel'), both: t('appRevKindBoth'),
    rPrChange: t('appRevKindFmt'),
    pPrChange: zh ? '段落格式' : 'Paragraph formatted',
    moveFrom: zh ? '移出' : 'Moved from', moveTo: zh ? '移入' : 'Moved to',
    rowIns: zh ? '插入行' : 'Row inserted', rowDel: zh ? '删除行' : 'Row deleted',
    cellIns: zh ? '插入单元格' : 'Cell inserted', cellDel: zh ? '删除单元格' : 'Cell deleted',
    blockIns: zh ? '插入块' : 'Block inserted', blockDel: zh ? '删除块' : 'Block deleted',
  }
}

/**
 * Word CMT-10 审阅窗格:垂直(文档侧)/ 水平(文档下)窗格,按文档顺序列出
 * 全部修订与批注线程;顶部统计摘要(可见修订与批注的确切数量);点击条目
 * 定位并选中正文锚点(批注复用闪烁动画)。
 */
export function ReviewingPane({
  editor,
  revisionFilter,
  storyRevisions,
  showStoryRevision,
  comments,
  placement,
  onClose,
}: {
  editor: Editor
  revisionFilter?: RevisionFilter
  storyRevisions?: StoryRevision[]
  showStoryRevision?: (target: StoryRevision) => void
  comments: CommentInfo[]
  placement: 'vertical' | 'horizontal'
  onClose: () => void
}) {
  const { t, lang } = useI18n()
  const zh = lang.startsWith('zh')
  const labels = useRevisionLabels()
  const outside = storyRevisions?.filter(r => revisionShown(r, revisionFilter))
  const [version, setVersion] = useState(0)

  // doc edits refresh the list (selection-only moves don't)
  useEffect(() => {
    const update = () => setVersion((v) => v + 1)
    editor.on('update', update)
    return () => {
      editor.off('update', update)
    }
  }, [editor])

  const doc = editor.state.doc
  const items = useMemo(() => reviewingPaneItems(doc, comments).filter(item =>
    item.type === 'comment' || !revisionFilter ||
    (!revisionFilter.hiddenAuthors.includes(item.author) &&
      (item.group === 'fmt' ? revisionFilter.format : revisionFilter.insDel))),
    [doc, comments, version, revisionFilter])
  const summary = reviewingPaneSummary(items)

  const jump = (item: ReviewingItem) => {
    if (editor.isDestroyed || doc !== editor.state.doc || item.from === Number.MAX_SAFE_INTEGER) return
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
        for (const el of view.dom.querySelectorAll<HTMLElement>('.doc-comment')) {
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
          {zh ? '正文' : 'Body'} {summary.revisions} · {zh ? '其他区域' : 'Other areas'} {outside?.length ?? '—'}
          {' · '}{zh ? '批注' : 'Comments'} {summary.comments}
        </span>
        <button className="reviewing-pane-close" aria-label={t('appClose')} onClick={onClose}>
          ×
        </button>
      </div>
      <div className="reviewing-pane-list">
        {items.length === 0 && !outside?.length && <div className="reviewing-pane-empty">
          {zh ? '正文无可见修订或批注' : 'No visible changes or comments in the body'}
        </div>}
        {items.map((item, i) => {
          if (item.type === 'revision') {
            const { ink } = revisionAuthorColor(item.author)
            return (
              <button key={`r${i}`} className="reviewing-item" onClick={() => jump(item)}>
                <span className="reviewing-item-tag rev" style={{ color: ink }}>
                  {labels[item.kind]}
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
        {outside?.map(r => (
          <button key={r.story.id} className="reviewing-item dw-story-revision"
            disabled={!showStoryRevision} onClick={() => showStoryRevision?.(r)}>
            <span className="reviewing-item-tag rev" style={{ color: revisionAuthorColor(r.author).ink }}>
              {storyName(r.story.kind, zh)}
            </span>
            <span className="reviewing-item-body">
              <span className="reviewing-item-snippet">{r.story.text.slice(0, 80) || '¶'}</span>
              <span className="reviewing-item-meta">
                {r.author || t('appUnknownAuthor')} · {labels[r.kind]}
                {r.date ? ` · ${r.date.slice(0, 10)}` : ''}
              </span>
            </span>
          </button>
        ))}
      </div>
    </aside>
  )
}
