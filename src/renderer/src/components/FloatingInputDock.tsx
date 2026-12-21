import React, { useRef, useEffect, useState } from 'react'
import { Plus, ArrowDown, ArrowUp, Square, Package } from 'lucide-react'
import { ModelSelector } from './ModelSelector'
import { PermissionModeSelector } from './PermissionModeSelector'
import { AgentStatus, ModelProvider, PermissionMode, ReasoningEffort } from '@shared/types'
import {
  extractMentionQuery,
  filterMentionCandidates,
  type MentionCandidate
} from '../utils/mentions'
import { parseSlashQuery, filterSlashCommands, type SlashCommandName } from '../utils/slashCommands'
import { useI18n } from '../i18n'
import { useDesktopText } from '../i18n/desktop'
import { useArtifactStore } from '../stores/artifactStore'
import { ComposerAttachment } from '../types/composerAttachments'
import { fileToAttachment, textToSnippet } from '../utils/attachmentUtils'
import { ComposerAttachmentTray } from './ComposerAttachmentTray'
import { CatAvatarBadge } from './cats/CatAvatarBadge'

interface FloatingInputDockProps {
  promptInput: string
  onChange: (e: React.ChangeEvent<HTMLTextAreaElement>) => void
  onKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void
  onSend: () => void
  onAbort?: () => void
  onScrollToBottom: () => void
  currentModelId: string
  currentProviderId?: string
  onModelChange: (modelId: string, providerId?: string) => void
  reasoningEffort?: ReasoningEffort
  onReasoningEffortChange?: (effort?: ReasoningEffort) => void
  status: AgentStatus
  onOpenSettings?: () => void
  providers?: ModelProvider[]
  permissionMode?: PermissionMode
  onPermissionModeChange?: (mode: PermissionMode) => void
  /** 当前会话 id（传给模型选择器，用于上下文容量弹层）。 */
  sessionId?: string
  /** 随事件流实时下发的上下文用量快照。 */
  contextUsage?: import('@shared/types').ContextUsage | null
  /** @ 提及候选(§6.7):会话+文档;缺省无弹层 */
  mentionCandidates?: MentionCandidate[]
  /** 当前标签页是否处于前台活跃状态 */
  active?: boolean
  /** Ctrl+R reverse-search status shown above the composer. */
  historySearchStatus?: string | null
  /** 外部托管的附件列表（图片、文件、折叠代码/长文本片段） */
  attachments?: ComposerAttachment[]
  onAttachmentsChange?: React.Dispatch<React.SetStateAction<ComposerAttachment[]>>
  /** Optional pass-through props for external model catalogs (e.g. Cats). */
  externalCatalog?: boolean
  effortOptions?: Array<{ value?: ReasoningEffort | string; label: string }>
  onEffortSelect?: (effort?: ReasoningEffort | string) => void
  composerPlaceholder?: string
  /** Increment to focus the textarea and place the caret at the end (composer prefill). */
  focusSignal?: number
  /** Hide the model selector capsule (group chats: each Cat uses its own model). */
  hideModelSelector?: boolean
  /** Hide the permission mode selector (group chats: permissions are per-Cat). */
  hidePermissionMode?: boolean
  /** Optional accessory rendered at the far-left of the composer actions row. */
  leadingAccessory?: React.ReactNode
}

export const FloatingInputDock: React.FC<FloatingInputDockProps> = ({
  promptInput,
  onChange,
  onKeyDown,
  onSend,
  onAbort,
  onScrollToBottom,
  currentModelId,
  currentProviderId,
  onModelChange,
  reasoningEffort,
  onReasoningEffortChange,
  status,
  onOpenSettings,
  providers,
  permissionMode = 'ask',
  onPermissionModeChange,
  sessionId,
  contextUsage,
  mentionCandidates,
  active = true,
  historySearchStatus,
  attachments: propAttachments,
  onAttachmentsChange: propOnAttachmentsChange,
  externalCatalog,
  effortOptions,
  onEffortSelect,
  composerPlaceholder,
  focusSignal,
  hideModelSelector = false,
  hidePermissionMode = false,
  leadingAccessory
}) => {
  const { t } = useI18n()
  const text = useDesktopText()
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (typeof focusSignal !== 'number') return
    const el = textareaRef.current
    if (!el) return
    el.focus()
    const end = el.value.length
    try {
      el.setSelectionRange(end, end)
    } catch {
      // ignore selection errors in test shims
    }
  }, [focusSignal])
  const [internalAttachments, setInternalAttachments] = useState<ComposerAttachment[]>([])
  const [isDragOver, setIsDragOver] = useState(false)

  const attachments = propAttachments ?? internalAttachments
  const setAttachments = propOnAttachmentsChange ?? setInternalAttachments

  const mention = mentionCandidates ? extractMentionQuery(promptInput) : null
  const mentionList = mention && mentionCandidates ? filterMentionCandidates(mentionCandidates, mention.query).slice(0, 6) : []
  const [mentionIndex, setMentionIndex] = useState(0)
  const [mentionDismissed, setMentionDismissed] = useState(false)
  const mentionOpen = Boolean(mention && mentionList.length > 0 && !mentionDismissed)

  useEffect(() => {
    setMentionIndex(0)
    setMentionDismissed(false)
  }, [promptInput])

  useEffect(() => {
    if (mentionIndex >= mentionList.length) setMentionIndex(0)
  }, [mentionIndex, mentionList.length])

  const insertMention = (c: MentionCandidate) => {
    if (!mention) return
    const prefix = promptInput.slice(0, mention.start)
    const needsLeadingSpace = prefix.length > 0 && !/\s/.test(prefix[prefix.length - 1])
    const next = prefix + (needsLeadingSpace ? ' ' : '') + '@' + c.name + ' '
    // 复用受控 onChange 管道(父级读取 e.target.value)
    onChange({ target: { value: next } } as unknown as React.ChangeEvent<HTMLTextAreaElement>)
    textareaRef.current?.focus()
  }

  // ===== 斜杠命令菜单（/slides /design /doc /artifacts）=====
  const [slashIndex, setSlashIndex] = useState(0)
  const [slashDismissed, setSlashDismissed] = useState(false)
  const artifactsEnabled = useArtifactStore((s) => s.enabled)
  const slashQuery = artifactsEnabled ? parseSlashQuery(promptInput) : null
  const slashMatches = slashQuery !== null ? filterSlashCommands(slashQuery) : []
  const slashOpen = slashQuery !== null && slashMatches.length > 0 && !slashDismissed

  // 输入变化时重置菜单高亮与 Esc 关闭态
  useEffect(() => {
    setSlashIndex(0)
    setSlashDismissed(false)
  }, [promptInput])

  useEffect(() => {
    if (slashIndex >= slashMatches.length) setSlashIndex(0)
  }, [slashIndex, slashMatches.length])

  const acceptSlash = (name: SlashCommandName) => {
    // /artifacts 一次回车直达列表模态，不落输入框
    if (name === 'artifacts') {
      onChange({ target: { value: '' } } as unknown as React.ChangeEvent<HTMLTextAreaElement>)
      useArtifactStore.getState().openGallery()
      return
    }
    onChange({ target: { value: `/${name} ` } } as unknown as React.ChangeEvent<HTMLTextAreaElement>)
    textareaRef.current?.focus()
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229 || (e.key === 'Enter' && e.repeat)) return
    if (mentionOpen) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setMentionIndex((i) => (i + 1) % mentionList.length)
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setMentionIndex((i) => (i - 1 + mentionList.length) % mentionList.length)
        return
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault()
        const selected = mentionList[mentionIndex] ?? mentionList[0]
        if (selected) insertMention(selected)
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        setMentionDismissed(true)
        return
      }
    }
    if (slashOpen) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setSlashIndex((i) => (i + 1) % slashMatches.length)
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setSlashIndex((i) => (i - 1 + slashMatches.length) % slashMatches.length)
        return
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault()
        acceptSlash(slashMatches[slashIndex])
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        setSlashDismissed(true)
        return
      }
    }
    onKeyDown(e)
  }

  const isBusy = status === 'thinking' || status === 'tool_executing'
  const canSend = (promptInput.trim().length > 0 || attachments.length > 0) && !isBusy

  // 最近产物胶囊（Ctrl+] 同源）：仅 enabled 且存在打开记录时显示
  const reopenLast = useArtifactStore((s) => s.reopenLast)
  const lastArtifact = useArtifactStore((s) => (s.lastOpenedId ? s.artifacts[s.lastOpenedId] ?? null : null))
  const artifactCount = useArtifactStore((s) => Object.keys(s.artifacts).length)

  const slashLabels: Record<SlashCommandName, { label: string; desc: string }> = {
    slides: { label: t.slashSlides, desc: t.slashSlidesDesc },
    design: { label: t.slashDesign, desc: t.slashDesignDesc },
    doc: { label: t.slashDoc, desc: t.slashDocDesc },
    artifacts: { label: t.artifactOpenList, desc: t.slashArtifactsDesc }
  }

  // 粘贴事件监听：自动捕获图片、文件以及超长大文本/代码段并折叠为卡片
  const handlePaste = async (e: React.ClipboardEvent) => {
    // 1. 剪贴板文件（如系统复制的文件、截图等）
    const clipboardFiles = Array.from(e.clipboardData.files || [])
    if (clipboardFiles.length > 0) {
      e.preventDefault()
      const newAtts = await Promise.all(clipboardFiles.map(fileToAttachment))
      setAttachments((prev) => [...prev, ...newAtts])
      return
    }

    // 2. 剪贴板 items（浏览器截图或图片数据）
    const items = Array.from(e.clipboardData.items || [])
    const imageItem = items.find((item) => item.type.startsWith('image/'))
    if (imageItem) {
      const file = imageItem.getAsFile()
      if (file) {
        e.preventDefault()
        const att = await fileToAttachment(file)
        setAttachments((prev) => [...prev, att])
        return
      }
    }

    // 3. 超长大文本 / 代码片段折叠（>=15 行 或 >=600 字符）
    const text = e.clipboardData.getData('text')
    if (text) {
      const lines = text.split(/\r\n|\r|\n/)
      if (lines.length >= 15 || text.length >= 600) {
        e.preventDefault()
        const snippet = textToSnippet(text)
        setAttachments((prev) => [...prev, snippet])
        return
      }
    }
  }

  // 点击 + 上传附件
  const handleFileInputChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || [])
    if (files.length > 0) {
      const newAtts = await Promise.all(files.map(fileToAttachment))
      setAttachments((prev) => [...prev, ...newAtts])
    }
    e.target.value = ''
  }

  // 动态计算 textarea 高度：设置 50px 保底（约 2 行以上舒展高度），最高可自适应至 220px
  const adjustHeight = React.useCallback(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    const scrollH = el.scrollHeight
    // 当 scrollHeight 为 0（元素处于隐藏容器 display:none 或尚未测量完成）时保底 50px
    const targetH = scrollH > 0 ? Math.max(50, Math.min(scrollH, 220)) : 50
    el.style.height = `${targetH}px`
  }, [])

  // Auto-resize textarea height on input change
  useEffect(() => {
    adjustHeight()
  }, [promptInput, adjustHeight])

  // 当标签页切回前台（active 变为 true）或窗口大小改变时重新校准高度
  useEffect(() => {
    if (active) {
      const raf = requestAnimationFrame(() => {
        adjustHeight()
      })
      return () => cancelAnimationFrame(raf)
    }
  }, [active, adjustHeight])

  useEffect(() => {
    window.addEventListener('resize', adjustHeight)
    return () => window.removeEventListener('resize', adjustHeight)
  }, [adjustHeight])

  return (
    <div className="chat-content ns-dock-wrap shrink-0 pointer-events-auto">
      <div
        className={isDragOver ? 'ns-composer ns-drag-over' : 'ns-composer'}
        onDragOver={(e) => {
          e.preventDefault()
          e.stopPropagation()
          if (!isDragOver) setIsDragOver(true)
        }}
        onDragLeave={(e) => {
          e.preventDefault()
          e.stopPropagation()
          if (!e.currentTarget.contains(e.relatedTarget as Node)) {
            setIsDragOver(false)
          }
        }}
        onDrop={async (e) => {
          e.preventDefault()
          e.stopPropagation()
          setIsDragOver(false)
          const files = Array.from(e.dataTransfer.files || [])
          if (files.length > 0) {
            const newAtts = await Promise.all(files.map(fileToAttachment))
            setAttachments((prev) => [...prev, ...newAtts])
          }
        }}
        onClick={(e) => {
          const target = e.target as HTMLElement
          if (!target.closest('button, [role="button"], a, input, select, [data-testid="mention-popup"]')) {
            textareaRef.current?.focus()
          }
        }}
      >
        {/* 附件与折叠代码片段卡片区 (Attachment & Snippet Tray) */}
        <ComposerAttachmentTray
          attachments={attachments}
          onRemove={(id) => setAttachments((prev) => prev.filter((a) => a.id !== id))}
        />

        {historySearchStatus && (
          <div data-testid="composer-history-search" className="px-1 text-[11px] text-neutral-500 dark:text-neutral-400 truncate">
            {historySearchStatus}
          </div>
        )}

        {mentionOpen && (
          <div
            data-testid="mention-popup"
            role="listbox"
            aria-label="提及候选"
            className="absolute bottom-full left-0 right-0 mb-2.5 rounded-xl border border-[var(--nn-hairline)] bg-[var(--nn-surface-1)] shadow-[var(--nn-shadow-composer)] py-1.5 z-40"
          >
            {mentionList.map((c, i) => (
              <button
                key={c.type + c.id}
                type="button"
                role="option"
                aria-selected={i === mentionIndex}
                data-testid={`mention-${c.type}`}
                data-active={i === mentionIndex ? 'true' : 'false'}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setMentionIndex(i)}
                onClick={() => insertMention(c)}
                className={`w-full text-left px-3 py-1.5 text-xs flex items-center gap-2 ${
                  i === mentionIndex
                    ? 'bg-neutral-100 dark:bg-neutral-800'
                    : 'hover:bg-neutral-100 dark:hover:bg-neutral-800'
                }`}
              >
                {c.kind === 'cat' ? (
                  c.avatar ? (
                    <img
                      data-testid={`mention-avatar-${c.id}`}
                      src={c.avatar}
                      alt={c.name}
                      className="h-[18px] w-[18px] shrink-0 rounded-full object-cover"
                    />
                  ) : (
                    <span data-testid={`mention-avatar-${c.id}`} className="inline-flex shrink-0">
                      <CatAvatarBadge avatarHash={c.avatarHash} displayName={c.name} size={18} />
                    </span>
                  )
                ) : (
                  <span className="text-neutral-400">{c.type === 'session' ? '💬' : '📄'}</span>
                )}
                <span className="truncate text-neutral-700 dark:text-neutral-200">{c.name}</span>
                <span className="ml-auto text-[10px] text-neutral-400">
                  {c.kind === 'cat' ? 'Cat' : c.type === 'session' ? t.mentionDelegate : t.mentionContext}
                </span>
              </button>
            ))}
          </div>
        )}
        {slashOpen && (
          <div data-testid="slash-menu" className="absolute bottom-full left-0 right-0 mb-2.5 rounded-xl border border-[var(--nn-hairline)] bg-[var(--nn-surface-1)] shadow-[var(--nn-shadow-composer)] py-1.5 z-40">
            {slashMatches.map((name, i) => (
              <button
                key={name}
                type="button"
                data-testid={`slash-item-${name}`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => acceptSlash(name)}
                className={`w-full text-left px-3 py-1.5 text-xs flex items-center gap-2 transition-colors ${
                  i === slashIndex
                    ? 'bg-neutral-100 dark:bg-neutral-800'
                    : 'hover:bg-neutral-100 dark:hover:bg-neutral-800'
                }`}
              >
                <span className="font-mono text-[#c96442] dark:text-[#d97757] shrink-0">/{name}</span>
                <span className="truncate text-neutral-700 dark:text-neutral-200">{slashLabels[name].label}</span>
                <span className="ml-auto truncate max-w-[45%] text-[10px] text-neutral-400">{slashLabels[name].desc}</span>
              </button>
            ))}
          </div>
        )}
        {/* Multi-line Textarea Input */}
        <textarea
          ref={textareaRef}
          value={promptInput}
          onChange={onChange}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          onFocus={adjustHeight}
          rows={2}
          style={{ minHeight: '50px' }}
          placeholder={composerPlaceholder ?? text('Work with Native Science')}
          className="w-full bg-transparent px-1 py-1 text-[15px] font-[450] text-[#141413] dark:text-neutral-100 placeholder-[#8c8a84] dark:placeholder-neutral-500 placeholder:text-[15px] placeholder:font-normal focus:outline-none resize-none max-h-56 min-h-[50px] leading-6 font-sans caret-[#141413] dark:caret-[#f8f6f0] cursor-text overflow-y-auto"
        />

        <div className="ns-actions">
          {/* Left Action Buttons: + Attachment, Model Capsule & Permission Capsule */}
          <div className="flex items-center gap-1.5">
            {leadingAccessory}
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="p-1 text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800 rounded-md transition-colors"
              title={t.addAttachment}
            >
              <Plus className="w-4 h-4" />
            </button>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={handleFileInputChange}
            />

            {!hidePermissionMode && (
              <PermissionModeSelector permissionMode={permissionMode} onChange={onPermissionModeChange} />
            )}

            {/* 最近产物胶囊：点击开/合画布（同 Ctrl+]） */}
            {artifactsEnabled && lastArtifact && (
              <button
                type="button"
                data-testid="artifact-pill"
                onClick={reopenLast}
                title={`${t.artifactPillTitle} (Ctrl+])`}
                className="flex items-center gap-1 px-2 py-1 rounded-md text-[11px] text-neutral-500 dark:text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-800 hover:text-neutral-700 dark:hover:text-neutral-200 max-w-[220px] transition-colors"
              >
                <Package className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">{lastArtifact.title}</span>
                <span className="shrink-0 px-1.5 py-px rounded-full bg-neutral-200/70 dark:bg-neutral-800 font-mono text-[10px]">
                  {artifactCount}
                </span>
              </button>
            )}
          </div>


          {/* Right Action Buttons: Scroll to bottom & Send / Abort */}
          <div className="flex items-center gap-2 min-w-0">
            {/* Inlined Model Selector Capsule with Dropup (hidden for group chats) */}
            {!hideModelSelector && (
              <ModelSelector className="ns-model"
                currentModelId={currentModelId}
                currentProviderId={currentProviderId}
                onModelChange={onModelChange}
                reasoningEffort={reasoningEffort}
                onReasoningEffortChange={onReasoningEffortChange}
                effortOptions={effortOptions}
                onEffortSelect={onEffortSelect}
                externalCatalog={externalCatalog}
                dropDirection="up"
                onOpenSettings={onOpenSettings}
                providers={providers}
                sessionId={sessionId}
                contextUsage={contextUsage}
              />
            )}

            <button
              type="button"
              onClick={onScrollToBottom}
              className="p-1 text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800 rounded-md transition-colors"
              title={text('Scroll to bottom')}
            >
              <ArrowDown className="w-3.5 h-3.5" />
            </button>

            {isBusy ? (
              <button
                type="button"
                onClick={onAbort}
                className="ns-send"
                title={text('Stop generation')}
              >
                <Square className="w-2.5 h-2.5 fill-current" />
              </button>
            ) : (
              <button
                type="button"
                onClick={onSend}
                disabled={!canSend}
                className="ns-send"
                title={t.send}
              >
                <ArrowUp className="w-3.5 h-3.5 stroke-[1.8]" />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

export default FloatingInputDock





