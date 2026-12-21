// Adapted from GenOffice Docs 0688a850, Copyright 2026 Mainfunc, Inc., Apache-2.0.
import type { CommentInfo } from '@genoffice/docx-engine'
import { getLang, t } from '../i18n/locale'

// These three labels are missing from this snapshot's shared app catalogue.
const cardLabels: Record<ReturnType<typeof getLang>, [string, string, string]> = {
  zh: ['编辑回复', '更多操作', '赞'],
  en: ['Edit reply', 'More actions', 'Like'],
  ja: ['返信を編集', 'その他の操作', 'いいね'],
  ko: ['답글 편집', '추가 작업', '좋아요'],
  fr: ['Modifier la réponse', 'Autres actions', "J'aime"],
  de: ['Antwort bearbeiten', 'Weitere Aktionen', 'Gefällt mir'],
  es: ['Editar respuesta', 'Más acciones', 'Me gusta'],
  th: ['แก้ไขการตอบกลับ', 'การดำเนินการเพิ่มเติม', 'ถูกใจ'],
  id: ['Edit balasan', 'Tindakan lainnya', 'Suka'],
  ru: ['Изменить ответ', 'Другие действия', 'Нравится'],
  ar: ['تحرير الرد', 'مزيد من الإجراءات', 'إعجاب'],
  pt: ['Editar resposta', 'Mais ações', 'Curtir'],
  it: ['Modifica risposta', 'Altre azioni', 'Mi piace'],
  pl: ['Edytuj odpowiedź', 'Więcej akcji', 'Lubię to'],
  cs: ['Upravit odpověď', 'Další akce', 'To se mi líbí'],
  nl: ['Antwoord bewerken', 'Meer acties', 'Vind ik leuk'],
  ms: ['Edit balasan', 'Tindakan lanjut', 'Suka'],
  he: ['ערוך תשובה', 'פעולות נוספות', 'אהבתי'],
  hi: ['उत्तर संपादित करें', 'अधिक क्रियाएँ', 'पसंद'],
  'zh-TW': ['編輯回覆', '更多動作', '讚'],
}

export type MarginAction =
  | { type: 'edit'; id: string; text: string }
  | { type: 'delete'; id: string }
  | { type: 'reply'; text: string }
  | { type: 'resolve'; edits: ReadonlyMap<string, string> }

type Drafts = {
  inputs: Map<string, HTMLTextAreaElement>
  active: Element | null
  focus?: HTMLTextAreaElement
  liked: Set<string>
}

// The overlay is rebuilt during pagination. Keep drafts and reactions local to the open document.
export function collectDrafts(layer: HTMLElement, scope?: number): Drafts {
  const inputs = new Map<string, HTMLTextAreaElement>()
  const liked = new Set<string>()
  if (scope !== undefined && layer.dataset.commentScope === String(scope)) {
    for (const input of layer.querySelectorAll<HTMLTextAreaElement>('.comment-edit-input')) {
      if (input.dataset.entryId) inputs.set(input.dataset.entryId, input)
    }
    for (const button of layer.querySelectorAll('.comment-like[aria-pressed=true]')) {
      const id = button.closest<HTMLElement>('.comment-bubble')?.dataset.commentId
      if (id) liked.add(id)
    }
  }
  layer.dataset.commentScope = String(scope)
  return { inputs, active: document.activeElement, liked }
}

function button(cls: string, label: string, click: () => void): HTMLButtonElement {
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = cls
  btn.textContent = label
  btn.addEventListener('click', click)
  return btn
}

export function addCardActions({
  bubble,
  head,
  text,
  comment,
  root,
  replyCount,
  act,
  drafts,
  restack,
}: {
  bubble: HTMLElement
  head: HTMLElement
  text: HTMLElement
  comment: CommentInfo
  root: CommentInfo
  replyCount: number
  act: (action: MarginAction) => boolean
  drafts: Drafts
  restack: () => void
}): void {
  const { id } = comment
  const isRoot = id === root.id
  const [editReply, moreActions, likeLabel] = cardLabels[getLang()]
  const editLabel = isRoot ? t('appEditComment') : editReply
  const deleteLabel = isRoot
    ? t(replyCount ? 'appDeleteCommentWithReplies' : 'appDeleteComment')
    : t('appDeleteReply')
  const actions = document.createElement('span')
  actions.className = 'comment-card-actions'
  actions.addEventListener('click', (e) => e.stopPropagation())
  head.appendChild(actions)

  function startEdit(old?: HTMLTextAreaElement): void {
    if (!text.parentElement) return
    const box = document.createElement('div')
    box.className = 'comment-reply-compose'
    box.addEventListener('click', (e) => e.stopPropagation())
    const input = document.createElement('textarea')
    input.className = 'comment-edit-input'
    input.dataset.entryId = id
    input.dataset.rootId = root.id
    input.setAttribute('aria-label', editLabel)
    input.defaultValue = comment.text
    input.value = old?.value ?? comment.text
    const row = document.createElement('div')
    row.className = 'comment-compose-actions'
    const cancel = () => {
      box.replaceWith(text)
      restack()
    }
    const save = () => {
      const value = input.value.trim()
      if (!value || !input.isConnected) return
      if (value !== comment.text && !act({ type: 'edit', id, text: value })) return
      cancel()
    }
    row.append(button('', t('appCancel'), cancel), button('primary', t('appSave'), save))
    input.addEventListener('keydown', (e) => {
      e.stopPropagation()
      if (e.isComposing || e.keyCode === 229) return
      if (e.key === 'Escape') cancel()
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault()
        save()
      }
    })
    box.append(input, row)
    text.replaceWith(box)
    if (old) {
      input.setSelectionRange(old.selectionStart, old.selectionEnd, old.selectionDirection)
      if (old === drafts.active) drafts.focus = input
    } else {
      restack()
      input.focus()
    }
  }

  const old = drafts.inputs.get(id)
  if (old?.dataset.rootId === root.id && old.defaultValue === comment.text) startEdit(old)
  const menu = document.createElement('div')
  menu.className = 'comment-menu'
  menu.setAttribute('role', 'menu')
  const more = button('comment-more', '⋯', () => showMenu(menu.hidden))
  more.setAttribute('aria-haspopup', 'menu')
  more.setAttribute('aria-label', moreActions)
  function showMenu(open: boolean): void {
    menu.hidden = !open
    more.setAttribute('aria-expanded', String(open))
  }
  showMenu(false)
  const edit = button('comment-card-edit', editLabel, () => {
    showMenu(false)
    startEdit()
  })
  const remove = button('comment-card-del', deleteLabel, () => {
    showMenu(false)
    act({ type: 'delete', id })
  })
  edit.setAttribute('role', 'menuitem')
  remove.setAttribute('role', 'menuitem')
  menu.append(edit, remove)
  actions.addEventListener('focusout', (e) => {
    if (!actions.contains(e.relatedTarget as Node | null)) showMenu(false)
  })
  actions.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation()
      showMenu(false)
      more.focus()
    }
  })
  if (isRoot) {
    const resolve = button('comment-resolve', '', () => {
      const edits = new Map<string, string>()
      for (const input of bubble.querySelectorAll<HTMLTextAreaElement>('.comment-edit-input')) {
        if (input.dataset.entryId) edits.set(input.dataset.entryId, input.value)
      }
      act({ type: 'resolve', edits })
    })
    resolve.innerHTML =
      '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.8 8.6 6.2 12l7-7.5"/></svg>'
    resolve.setAttribute('aria-label', t('appResolve'))
    resolve.title = t('appResolve')
    actions.appendChild(resolve)
  }
  actions.append(more, menu)
  if (isRoot) {
    const like = button('comment-like', '', () => {
      like.setAttribute('aria-pressed', String(like.getAttribute('aria-pressed') !== 'true'))
    })
    like.innerHTML =
      '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" aria-hidden="true"><path d="M5 7.5v6H2.5v-6zM5 7.5l2.6-5.2c1 0 1.7.8 1.5 1.8L8.7 6.5h3.6c.9 0 1.5.8 1.3 1.7l-1 4.3c-.2.6-.7 1-1.3 1H5"/></svg>'
    like.setAttribute('aria-pressed', String(drafts.liked.has(id)))
    like.setAttribute('aria-label', likeLabel)
    actions.appendChild(like)
  }
}
