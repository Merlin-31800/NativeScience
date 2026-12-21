import type { Node as PmNode } from '@tiptap/pm/model'
import type { CommentInfo } from '@genoffice/docx-engine'
import type { RevisionRange } from './revisions'
import { collectRevisions } from './revisions'
import { commentAnchors } from './comments'

/** 审阅窗格条目(CMT-10):修订(Word 全部 13 种 kind 归并为四类展示标签)
 *  或批注线程(回复计数并入线程条目,如 Word) */
export type ReviewingItem =
  | {
      type: 'revision'
      from: number
      to: number
      kind: RevisionRange['kind']
      /** 四类展示分组:ins / del / fmt / both */
      group: 'ins' | 'del' | 'fmt' | 'both'
      author: string
      date?: string
      snippet: string
    }
  | {
      type: 'comment'
      from: number
      to: number
      id: string
      author: string
      snippet: string
      done: boolean
      replyCount: number
    }

const GROUP_OF: Record<RevisionRange['kind'], 'ins' | 'del' | 'fmt' | 'both'> = {
  ins: 'ins',
  moveTo: 'ins',
  rowIns: 'ins',
  cellIns: 'ins',
  blockIns: 'ins',
  del: 'del',
  moveFrom: 'del',
  rowDel: 'del',
  cellDel: 'del',
  blockDel: 'del',
  pPrChange: 'fmt',
  rPrChange: 'fmt',
  both: 'both',
}

/** Word CMT-10:审阅窗格按文档顺序列出全部修订与批注线程 */
export function reviewingPaneItems(doc: PmNode, comments: CommentInfo[]): ReviewingItem[] {
  const items: ReviewingItem[] = []
  for (const r of collectRevisions(doc)) {
    const snippet = doc
      .textBetween(Math.max(0, r.from), Math.min(doc.content.size, r.to), ' ', ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80)
    items.push({
      type: 'revision',
      from: r.from,
      to: r.to,
      kind: r.kind,
      group: GROUP_OF[r.kind] ?? 'fmt',
      author: r.author,
      ...(r.date ? { date: r.date } : {}),
      snippet,
    })
  }
  const anchors = new Map(commentAnchors(doc).map((a) => [a.id, a]))
  for (const c of comments) {
    if (c.parentId) continue // replies are counted into their thread entry
    const a = anchors.get(c.id)
    items.push({
      type: 'comment',
      from: a?.from ?? Number.MAX_SAFE_INTEGER,
      to: a?.to ?? Number.MAX_SAFE_INTEGER,
      id: c.id,
      author: c.author,
      snippet: (c.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 80),
      done: !!c.done,
      replyCount: comments.filter((r) => r.parentId === c.id).length,
    })
  }
  items.sort((x, y) => x.from - y.from)
  return items
}

/** 顶部统计摘要(Word:"显示可见修订与批注的确切数量";批注含回复) */
export function reviewingPaneSummary(items: ReviewingItem[]): {
  revisions: number
  comments: number
} {
  return {
    revisions: items.filter((i) => i.type === 'revision').length,
    comments: items.reduce(
      (n, i) => n + (i.type === 'comment' ? 1 + i.replyCount : 0),
      0,
    ),
  }
}
