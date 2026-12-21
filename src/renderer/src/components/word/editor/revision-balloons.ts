// GenOffice Docs 0688a850, Copyright 2026 Mainfunc, Inc. Apache-2.0.
// DW-001 adapts revision-view.ts and balloon-markers.ts to per-editor state.
import type { CommentInfo } from '@genoffice/docx-engine'
import { Extension } from '@tiptap/core'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import type { Node as PmNode } from '@tiptap/pm/model'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { commentAnchors } from './comments'

export type BalloonMode = 'revisions' | 'inline' | 'comments'
export const BALLOON_MODE_KEY = 'aidocs.balloonMode'

export function loadBalloonMode(): BalloonMode {
  try {
    const saved = localStorage.getItem(BALLOON_MODE_KEY)
    if (saved === 'revisions' || saved === 'inline') return saved
  } catch {
    // Storage can be unavailable in an embedded document.
  }
  return 'comments'
}

type ThreadLabel = { label: string; title: string }
type TagState = { labels: Map<string, ThreadLabel>; decorations: DecorationSet }
export const inlineThreadKey = new PluginKey<TagState>('inlineThreadTags')

function threadLabels(comments: CommentInfo[]) {
  const labels = new Map<string, ThreadLabel>()
  for (const c of comments) {
    if (c.parentId || c.done) continue
    const initials = c.initials || c.author.split(/\s+/).filter(Boolean).map(w => w[0].toUpperCase()).join('')
    labels.set(c.id, { label: '[' + initials + (labels.size + 1) + ']', title: c.author + ': ' + c.text })
  }
  for (const c of comments) {
    const tag = c.parentId && labels.get(c.parentId)
    if (tag) tag.title += '\n' + c.author + ': ' + c.text
  }
  return labels
}

function tagsFor(doc: PmNode, labels: Map<string, ThreadLabel>) {
  if (!labels.size) return DecorationSet.empty
  const widgets: Decoration[] = []
  for (const { id, to } of commentAnchors(doc)) {
    const tag = labels.get(id)
    if (!tag) continue
    widgets.push(Decoration.widget(to, () => {
      const el = document.createElement('span')
      el.className = 'doc-comment-marker'
      el.dataset.commentId = id
      el.textContent = tag.label
      el.title = tag.title
      return el
    }, { side: 1 }))
  }
  return DecorationSet.create(doc, widgets)
}

// Decorations never enter DOCX content, history or the clipboard.
export const InlineThreadTags = Extension.create({
  name: 'inlineThreadTags',
  addProseMirrorPlugins() {
    return [new Plugin<TagState>({
      key: inlineThreadKey,
      state: {
        init: () => ({ labels: new Map(), decorations: DecorationSet.empty }),
        apply(tr, before) {
          const comments = tr.getMeta(inlineThreadKey) as CommentInfo[] | undefined
          if (!comments && (!tr.docChanged || !before.labels.size)) return before
          const labels = comments ? threadLabels(comments) : before.labels
          return { labels, decorations: tagsFor(tr.doc, labels) }
        },
      },
      props: {
        decorations: state => inlineThreadKey.getState(state)?.decorations,
      },
    })]
  },
})
