import React, { useState, useEffect, useRef, useCallback } from 'react'
import { Hand, Pencil, FileJson, ChevronLeft, ChevronRight, Info } from 'lucide-react'
import { ApprovalRequest, ApprovalVerdict } from '@shared/types'
import { useApprovalCardI18n } from '../i18n/approvalCard'

interface ApprovalCardProps {
  request: ApprovalRequest
  /** 队列中排在该卡之后待处理的审批数 */
  pendingBehind?: number
  onRespond: (
    approved: boolean,
    reason?: string,
    updatedInput?: Record<string, unknown>,
    decision?: ApprovalVerdict['decision'],
    rulePrefix?: string[]
  ) => void
  /** 可选显式语言指定 ('zh' | 'en' | 'zh-TW' | 'ja' | 'ko' ...) */
  lang?: string
}

type OptionKind = 'allow' | 'allowSession' | 'allowAlways' | 'full' | 'deny' | 'tell' | 'approvePlan' | 'choice' | 'custom'

interface CardOption {
  key: string
  kind: OptionKind
  label: string
  description?: string
}

/** 从工具参数中提取主要文件路径（仅展示用，不参与任何判断） */
function pickFilePath(args: Record<string, unknown>): string | null {
  for (const key of ['filePath', 'file_path', 'path', 'targetFile', 'file']) {
    const value = args?.[key]
    if (typeof value === 'string' && value.trim()) return value
  }
  return null
}

interface ChangeSummary {
  added: number
  removed: number
  /** 新增文件（无被替换内容） */
  isNew: boolean
}

const countLines = (text: string): number =>
  text ? text.replace(/\n$/, '').split('\n').length : 0

const asString = (value: unknown): string => (typeof value === 'string' ? value : '')

/**
 * 依据工具参数推算行数变化。
 * 只有真实拿得到的内容才计数（Write 的 content / Edit 的 old/new），拿不到就返回 null，不猜。
 */
function computeChangeSummary(toolName: string, args: Record<string, unknown>): ChangeSummary | null {
  const tool = toolName.toLowerCase()

  if (['write', 'write_to_file', 'write_file', 'create_file'].includes(tool)) {
    const content = asString(args.content)
    if (!content) return null
    return { added: countLines(content), removed: 0, isNew: true }
  }

  if (['edit', 'edit_file', 'str_replace', 'replace_file_content'].includes(tool)) {
    const oldText = asString(args.old_string) || asString(args.targetContent)
    const newText = asString(args.new_string) || asString(args.replacementContent)
    if (!oldText && !newText) return null
    return { added: countLines(newText), removed: countLines(oldText), isNew: false }
  }

  if (Array.isArray(args.edits)) {
    let added = 0
    let removed = 0
    for (const edit of args.edits as Array<Record<string, unknown>>) {
      added += countLines(asString(edit?.new_string))
      removed += countLines(asString(edit?.old_string))
    }
    return added || removed ? { added, removed, isNew: false } : null
  }

  return null
}

/** 文件类型角标：优先取扩展名；点开头的配置文件取首段（.env.local → ENV）；无扩展名不显示 */
function fileBadge(filePath: string): string | null {
  const name = fileName(filePath)
  if (!name) return null
  if (name.startsWith('.')) {
    const segment = name.slice(1).split('.')[0]
    return segment ? segment.toUpperCase().slice(0, 4) : null
  }
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot === name.length - 1) return null
  return name.slice(dot + 1).toUpperCase().slice(0, 4)
}

/** 目录部分，仅展示（不含文件名） */
function fileDir(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/')
  const idx = normalized.lastIndexOf('/')
  return idx > 0 ? normalized.slice(0, idx + 1) : ''
}

function fileName(filePath: string): string {
  return filePath.split(/[\\/]/).pop() ?? filePath
}

/** 用于 diff 预览的行（保留缩进，去掉首尾空行） */
function splitLines(text: string): string[] {
  if (!text) return []
  const lines = text.replace(/\n$/, '').split('\n')
  while (lines.length && !lines[0].trim()) lines.shift()
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop()
  return lines
}

/**
 * 权限审批 / 用户提问 / 计划确认 卡片
 * - 顶部：卡片类型（需要权限 / 实施计划）
 * - 状态行：等待确认 · 工具名 · 目标文件
 * - 主体：编号选项列表，选中项浅底高亮
 * - 底栏：键盘操作提示 + 忽略 / 确认
 * 业务动作仍然只走 onRespond（以及既有的 setPermissionMode IPC），不新增协议。
 */
export const ApprovalCard: React.FC<ApprovalCardProps> = ({
  request,
  pendingBehind = 0,
  onRespond,
  lang: langProp
}) => {
  const { t, lang } = useApprovalCardI18n(langProp)
  const isImageSearch = request.toolName === 'docx_image_search'
  const proposedKeywords = isImageSearch ? asString(request.arguments?.query).trim().slice(0, 500) : ''
  const [keywords, setKeywords] = useState(() => proposedKeywords)
  const [limit, setLimit] = useState(() =>
    isImageSearch && typeof request.arguments?.maxResults === 'number' ? String(request.arguments.maxResults) : '8'
  )
  const imageReady =
    !!keywords.trim() &&
    keywords.trim() !== proposedKeywords &&
    keywords.trim().length <= 500 &&
    Number.isInteger(Number(limit)) && Number(limit) >= 1 && Number(limit) <= 20
  const chinese = lang === 'zh' || lang === 'zh-TW'

  const [showArgsEditor, setShowArgsEditor] = useState(false)
  const [argsText, setArgsText] = useState(() => JSON.stringify(request.arguments ?? {}, null, 2))
  const [argsError, setArgsError] = useState<string | null>(null)
  const [rejectReason, setRejectReason] = useState('')
  const [showRejectInput, setShowRejectInput] = useState(false)
  const [selections, setSelections] = useState<Record<string, string[]>>({})
  const [customAnswers, setCustomAnswers] = useState<Record<string, string>>({})
  const [expandedQuestion, setExpandedQuestion] = useState<string | null>(null)
  const [page, setPage] = useState(0)
  const [activeIndex, setActiveIndex] = useState(-1)
  const cardRef = useRef<HTMLDivElement>(null)
  const customInputRef = useRef<HTMLInputElement>(null)

  const isCommand = ['Bash', 'run_command', 'bash', 'PowerShell'].includes(request.toolName)
  const commandStr = isCommand ? String(request.arguments?.command || '') : ''
  const toolLower = request.toolName.toLowerCase()
  const isWriteTool = ['write', 'write_to_file', 'write_file', 'create_file'].includes(toolLower)
  const isEditTool =
    ['edit', 'edit_file', 'str_replace', 'replace_file_content'].includes(toolLower) ||
    Array.isArray(request.arguments?.edits)

  const questions: Array<{
    question: string
    header: string
    options: Array<{ label: string; description?: string }>
    multiSelect?: boolean
  }> = Array.isArray(request.arguments?.questions) ? request.arguments.questions : []

  const isAskUserQuestion = request.toolName === 'AskUserQuestion' && questions.length > 0
  const isPlan = request.toolName === 'ExitPlanMode'
  const planText = isPlan ? String(request.arguments?.plan ?? '') : ''
  const filePath = pickFilePath(request.arguments ?? {})
  const change = computeChangeSummary(request.toolName, request.arguments ?? {})

  // 差异预览只截取首尾若干行，避免长文件撑破卡片
  const DIFF_LINE_CAP = 8
  const rawRemoved = splitLines(asString(request.arguments?.old_string) || asString(request.arguments?.targetContent))
  const rawAdded = splitLines(
    change?.isNew ? asString(request.arguments?.content) : asString(request.arguments?.new_string) || asString(request.arguments?.replacementContent)
  )
  const removedLines = rawRemoved.slice(0, DIFF_LINE_CAP)
  const addedLines = rawAdded.slice(0, DIFF_LINE_CAP)
  const diffTruncated = rawRemoved.length > DIFF_LINE_CAP || rawAdded.length > DIFF_LINE_CAP
  const totalPages = Math.max(1, questions.length)
  const currentQuestion = isAskUserQuestion ? questions[Math.min(page, questions.length - 1)] : null

  /** 某题的已选项 */
  const selectedFor = (question: string): string[] => selections[question] ?? []

  /** 某题的最终答案：优先自定义输入；多选以逗号分隔，兼容既有 answers 字符串协议 */
  const answerFor = (question: string): string | undefined =>
    customAnswers[question]?.trim() ? customAnswers[question].trim() : selectedFor(question).join(', ')

  const currentAnswer = currentQuestion ? answerFor(currentQuestion.question) : undefined
  const isQuestionCollapsed = Boolean(
    isAskUserQuestion &&
      currentQuestion &&
      !currentQuestion.multiSelect &&
      currentAnswer &&
      expandedQuestion !== currentQuestion.question
  )

  const allAnswered = isAskUserQuestion && questions.every((q) => Boolean(answerFor(q.question)))

  const buildUpdatedInput = (): Record<string, unknown> | undefined | null => {
    if (!showArgsEditor) return undefined
    let parsed: unknown
    try {
      parsed = JSON.parse(argsText)
    } catch (e: any) {
      setArgsError(t.invalidJson(e.message))
      return null
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      setArgsError(t.paramsMustBeObject)
      return null
    }
    setArgsError(null)
    const parsedObj = parsed as Record<string, unknown>
    const changed = JSON.stringify(parsedObj) !== JSON.stringify(request.arguments ?? {})
    return changed ? parsedObj : undefined
  }

  const handleApprove = useCallback(() => {
    if (isAskUserQuestion) {
      if (!allAnswered) return
      const answers: Record<string, string> = {}
      for (const q of questions) {
        const value = answerFor(q.question)
        if (value) answers[q.question] = value
      }
      onRespond(true, undefined, { ...(request.arguments ?? {}), answers })
      return
    }
    if (isImageSearch) {
      if (imageReady) onRespond(true, undefined, { query: keywords.trim(), maxResults: Number(limit) })
      return
    }
    const updatedInput = buildUpdatedInput()
    if (updatedInput === null) return
    onRespond(true, undefined, updatedInput)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAskUserQuestion, allAnswered, questions, selections, customAnswers, showArgsEditor, argsText, request.arguments, isImageSearch, imageReady, keywords, limit])

  const handleAllowOnce = handleApprove

  /** 此操作会更改电脑全局权限，手机指定权限的请求只处理当前审批。 */
  const canUseFullAccess =
    !isImageSearch && !request.skipDesktopAutoApproval &&
    typeof window !== 'undefined' && typeof (window as any).electronAPI?.setPermissionMode === 'function'

  const handleFullAccess = useCallback(() => {
    const api = (window as any).electronAPI
    void api?.setPermissionMode?.('bypass')
    handleApprove()
  }, [handleApprove])

  /** 本会话总是允许（Codex approved-for-session：ApprovalStore 缓存，同类命令免重复询问） */
  const handleAllowSession = useCallback(() => {
    onRespond(true, undefined, undefined, 'approved-for-session')
  }, [onRespond])

  /** 总是允许 <前缀>（execpolicy amendment：写入 .nexus/rules/default.rules 持久放行） */
  const handleAllowAlways = useCallback(() => {
    onRespond(true, undefined, undefined, 'approved-execpolicy-amendment', request.suggestedPrefix)
  }, [onRespond, request.suggestedPrefix])

  const handleDeny = useCallback(() => {
    onRespond(false, rejectReason.trim() ? rejectReason.trim() : undefined)
  }, [onRespond, rejectReason])

  const handleIgnore = useCallback(() => onRespond(false), [onRespond])

  const chooseOption = useCallback(
    (option: CardOption) => {
      switch (option.kind) {
        case 'allow':
          return handleAllowOnce()
        case 'allowSession':
          return handleAllowSession()
        case 'allowAlways':
          return handleAllowAlways()
        case 'full':
          return handleFullAccess()
        case 'deny':
          return handleDeny()
        case 'approvePlan':
          return handleApprove()
        case 'tell':
          return setShowRejectInput(true)
        case 'custom':
          customInputRef.current?.focus()
          return
        case 'choice': {
          if (!currentQuestion) return
          setSelections((prev) => {
            const question = currentQuestion.question
            const previous = prev[question] ?? []
            const next = currentQuestion.multiSelect
              ? previous.includes(option.label)
                ? previous.filter((label) => label !== option.label)
                : [...previous, option.label]
              : [option.label]
            return { ...prev, [question]: next }
          })
          setCustomAnswers((prev) => {
            if (!prev[currentQuestion.question]) return prev
            const next = { ...prev }
            delete next[currentQuestion.question]
            return next
          })
          setExpandedQuestion(currentQuestion.multiSelect ? currentQuestion.question : null)
          return
        }
      }
    },
    [currentQuestion, handleAllowOnce, handleAllowSession, handleAllowAlways, handleFullAccess, handleDeny, handleApprove]
  )

  const options: CardOption[] = isAskUserQuestion
    ? currentQuestion
      ? [
          ...currentQuestion.options.map((opt) => ({
            key: `opt:${opt.label}`,
            kind: 'choice' as OptionKind,
            label: opt.label,
            description: opt.description
          })),
          ...(currentQuestion.options.some((opt) => /^(other|其他|其他选项)$/i.test(opt.label.trim()))
            ? []
            : [{ key: 'custom', kind: 'custom' as OptionKind, label: t.customAnswerPlaceholder }])
        ]
      : []
    : isPlan
      ? [
          { key: 'approvePlan', kind: 'approvePlan', label: t.approvePlan, description: t.approvePlanDesc },
          { key: 'deny', kind: 'deny', label: t.denyOnce, description: t.denyOnceDesc },
          { key: 'tell', kind: 'tell', label: t.tellModel }
        ]
      : [
          { key: 'allow', kind: 'allow', label: t.allowOnce, description: t.allowOnceDesc },
          ...(isCommand && request.availableDecisions?.includes('approved-for-session')
            ? [
                {
                  key: 'allowSession',
                  kind: 'allowSession' as OptionKind,
                  label: t.allowSession,
                  description: t.allowSessionDesc
                }
              ]
            : []),
          ...(isCommand && request.suggestedPrefix && !request.prefixBanned
            ? [
                {
                  key: 'allowAlways',
                  kind: 'allowAlways' as OptionKind,
                  label: t.allowAlwaysPrefix(request.suggestedPrefix.join(' ')),
                  description: t.allowAlwaysPrefixDesc
                }
              ]
            : []),
          ...(canUseFullAccess
            ? [{ key: 'full', kind: 'full' as OptionKind, label: t.fullAccess, description: t.fullAccessDesc }]
            : []),
          { key: 'deny', kind: 'deny', label: t.denyOnce, description: t.denyOnceDesc },
          {
            key: 'tell',
            kind: 'tell',
            label: [t.tellModel, rejectReason.trim()].filter(Boolean).join(' ')
          }
        ]

  // 切页时重置高亮
  useEffect(() => {
    // 问题卡默认不预选，避免首项看起来已被选中；权限卡保留默认高亮
    setActiveIndex(isAskUserQuestion ? -1 : 0)
    setExpandedQuestion(null)
  }, [page, isAskUserQuestion])

  // 键盘导航：↑↓/Tab 移动、Enter 确认、Esc 忽略
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      const inInput = target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA'
      if (inInput && event.key !== 'Escape') return

      if (event.key === 'ArrowDown' || (event.key === 'Tab' && !event.shiftKey && cardRef.current?.contains(target))) {
        if (!cardRef.current?.contains(target) && event.key === 'Tab') return
        event.preventDefault()
        setActiveIndex((i) => (options.length ? (i + 1) % options.length : 0))
      } else if (event.key === 'ArrowUp' || (event.key === 'Tab' && event.shiftKey && cardRef.current?.contains(target))) {
        event.preventDefault()
        setActiveIndex((i) => (options.length ? (i - 1 + options.length) % options.length : 0))
      } else if (event.key === 'Enter' && !inInput) {
        event.preventDefault()
        const option = options[activeIndex]
        if (option) chooseOption(option)
      } else if (event.key === 'Escape') {
        event.preventDefault()
        handleIgnore()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [options, activeIndex, chooseOption, handleIgnore])

  const typeLabel = isAskUserQuestion ? t.answerRequired : isPlan ? t.implementationPlan : t.permissionRequired
  // 宿主下发的提示文案：默认英文模板已由上方意图行覆盖，仅展示宿主自定义文案，避免重复
  const isDefaultPromptMessage =
    typeof request.promptMessage === 'string' &&
    request.promptMessage.startsWith('Tool "') &&
    request.promptMessage.endsWith('requires your authorization.')
  const displayPromptMessage = request.promptMessage && !isDefaultPromptMessage ? request.promptMessage : null
  const primaryLabel = isAskUserQuestion ? t.submit : t.confirm
  const waitingForKeywords = isImageSearch && !imageReady && !showRejectInput && options[activeIndex]?.kind === 'allow'
  const primaryDisabled = (isAskUserQuestion && !allAnswered) || waitingForKeywords
  // 提问卡：提交全部答案；权限/计划卡：执行当前选中项（默认第 1 项，即允许）；
  // 已展开“告诉模型”输入框时，确认即提交该理由
  const primaryAction = isAskUserQuestion
    ? handleApprove
    : showRejectInput
      ? handleDeny
      : () => {
          const option = options[activeIndex]
          if (option) chooseOption(option)
        }

  const isCompactAnswerCard = isAskUserQuestion && isQuestionCollapsed

  const questionPrimaryDisabled = !currentAnswer
  const questionPrimaryLabel = page < totalPages - 1 ? t.next : t.submit
  const handleQuestionPrimary = () => {
    if (!currentQuestion || !currentAnswer) return
    if (page < totalPages - 1) {
      setPage((p) => Math.min(totalPages - 1, p + 1))
      return
    }
    handleApprove()
  }

  if (isAskUserQuestion && currentQuestion && isQuestionCollapsed && currentAnswer) {
    return (
      <div className="flex w-full items-start font-sans select-text">
        <div className="flex w-full max-w-[597px] items-start gap-3">
          <button
            type="button"
            data-testid="approval-selected-summary"
            onClick={() => setExpandedQuestion(currentQuestion.question)}
            className="flex min-h-[84px] w-full flex-col justify-center rounded-xl border border-[#e7e7e7] bg-white px-5 py-3 text-left shadow-[0_1px_2px_rgba(0,0,0,0.02)] transition-colors hover:border-[#d8d8d8]"
          >
            <div className="text-[15px] font-medium leading-6 text-[#202124]">{currentQuestion.question}</div>
            <div className="text-[15px] leading-6 text-[#7d7d7d]">{currentAnswer}</div>
          </button>
          {totalPages > 1 && (
            <span className="flex shrink-0 items-center gap-0.5 pt-1 text-[12px] text-[#8e8c86]">
              <button
                type="button"
                aria-label="previous question"
                data-testid="approval-prev-page"
                disabled={page === 0}
                onClick={() => setPage((p) => Math.max(0, p - 1))}
                className="rounded p-0.5 hover:bg-[#f0ede6] disabled:opacity-30"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
              </button>
              <span className="whitespace-nowrap tabular-nums px-0.5">{t.pageOf(page + 1, totalPages)}</span>
              <button
                type="button"
                aria-label="next question"
                data-testid="approval-next-page"
                disabled={page >= totalPages - 1}
                onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
                className="rounded p-0.5 hover:bg-[#f0ede6] disabled:opacity-30"
              >
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </span>
          )}
        </div>
      </div>
    )
  }

  if (isAskUserQuestion && currentQuestion) {
    return (
      <div className="flex w-full flex-col items-start font-sans select-text">
        <div
          ref={cardRef}
          data-testid="agent-permission-card"
          className="w-full max-w-[600px] overflow-hidden rounded-[14px] border border-[#e7e7e7] bg-white text-[#202124]"
        >
          <div className="flex min-h-[205px] items-center justify-between gap-6 bg-[#f4f4f4] px-5 py-5">
            <div className="max-w-[390px] text-[16px] leading-[1.45] text-[#2d2d2d]">
              {currentQuestion.question}
            </div>
            <div className="flex shrink-0 items-center gap-5 text-[15px] text-[#777]">
              <button
                type="button"
                aria-label="previous question"
                data-testid="approval-prev-page"
                disabled={page === 0}
                onClick={() => setPage((p) => Math.max(0, p - 1))}
                className="text-[25px] leading-none text-[#999] disabled:opacity-30"
              >
                <ChevronLeft className="h-4 w-4" strokeWidth={1.8} />
              </button>
              <span className="whitespace-nowrap tabular-nums">{t.pageOf(page + 1, totalPages)}</span>
              <button
                type="button"
                aria-label="next question"
                data-testid="approval-next-page"
                disabled={page >= totalPages - 1}
                onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
                className="text-[25px] leading-none text-[#555] disabled:opacity-30"
              >
                <ChevronRight className="h-4 w-4" strokeWidth={1.8} />
              </button>
            </div>
          </div>

          <div role="listbox" aria-label={typeLabel} className="bg-white">
            {options.map((option) => {
              const isChosen =
                option.kind === 'choice'
                  ? selectedFor(currentQuestion.question).includes(option.label)
                  : Boolean(customAnswers[currentQuestion.question]?.trim())
              const isMulti = Boolean(currentQuestion.multiSelect)
              return (
                <div
                  key={option.key}
                  role="option"
                  aria-selected={isChosen}
                  data-testid={`approval-option-${option.kind}`}
                  onClick={() => chooseOption(option)}
                  className={`flex items-start gap-5 border-b border-[#ededed] px-5 py-5 last:border-b-0 ${
                    option.description ? 'min-h-[150px]' : 'min-h-[66px]'
                  }`}
                >
                  <span
                    aria-hidden="true"
                    data-testid={isMulti ? 'approval-multi-checkbox' : 'approval-single-radio'}
                    className={
                      isMulti
                        ? `mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-[4px] border text-[13px] leading-none ${
                            isChosen ? 'border-[#2d86d8] bg-[#2d86d8] text-white' : 'border-[#d7d7d7] bg-white text-transparent'
                          }`
                        : `mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border-2 ${
                            isChosen ? 'border-[#2d86d8]' : 'border-[#dedede]'
                          }`
                    }
                  >
                    {isMulti ? '✓' : isChosen ? <span className="h-3 w-3 rounded-full bg-[#2d86d8]" /> : null}
                  </span>

                  <div className="min-w-0 flex-1">
                    {option.kind === 'custom' ? (
                      <input
                        ref={customInputRef}
                        type="text"
                        value={customAnswers[currentQuestion.question] ?? ''}
                        onChange={(e) => {
                          const value = e.target.value
                          setExpandedQuestion(currentQuestion.question)
                          setCustomAnswers((prev) => ({ ...prev, [currentQuestion.question]: value }))
                          if (value.trim()) {
                            setSelections((prev) => {
                              const next = { ...prev }
                              delete next[currentQuestion.question]
                              return next
                            })
                          }
                        }}
                        onClick={(e) => e.stopPropagation()}
                        onFocus={() => setExpandedQuestion(currentQuestion.question)}
                        placeholder={t.customAnswerPlaceholder}
                        className="w-full bg-transparent text-[16px] leading-6 text-[#333] placeholder-[#8e8e8e] focus:outline-none"
                      />
                    ) : (
                      <>
                        <div className="text-[16px] leading-6 text-[#282828]">{option.label}</div>
                        {option.description && (
                          <div className="mt-1 text-[16px] leading-6 text-[#858585]">{option.description}</div>
                        )}
                      </>
                    )}
                  </div>
                </div>
              )
            })}
          </div>

          <div className="flex items-center justify-end gap-4 border-t border-[#ededed] px-5 py-4">
            <button type="button" onClick={handleIgnore} className="rounded-[10px] bg-[#f3f3f3] px-4 py-2 text-[15px] text-[#555]">
              {t.skip}
            </button>
            <button
              type="button"
              data-testid="approval-confirm"
              disabled={questionPrimaryDisabled}
              onClick={handleQuestionPrimary}
              className="rounded-[10px] bg-[#1f1f1f] px-4 py-2 text-[15px] font-medium text-white disabled:cursor-not-allowed disabled:opacity-40"
            >
              {questionPrimaryLabel}
              <span className="ml-1.5 rounded-[4px] bg-[#333] px-1.5 py-0.5 text-[11px] font-normal leading-none text-[#cfcfcf]">
                ⌘↵
              </span>
            </button>
          </div>
        </div>

        <div className="mt-7 ml-2 flex items-center gap-2 rounded-full bg-[#fff1cf] px-2 py-1 text-[14px] font-medium text-[#b8862b]">
          <span className="flex h-4 w-4 items-center justify-center rounded-full border-2 border-[#efb84f] bg-white text-[10px]">•</span>
          {t.needsInput}
        </div>
      </div>
    )
  }

  return (
    <div
      ref={cardRef}
      data-testid="agent-permission-card"
      className={`chat-card mb-4 font-sans select-text transition-all ${
        isCompactAnswerCard
          ? 'max-w-[597px] bg-transparent text-[#1a1a1a] dark:text-[#edeae6]'
          : 'bg-white dark:bg-[#1f1e1d] border border-[#e3ded6] dark:border-[#383734] rounded-2xl shadow-[0_2px_12px_rgba(0,0,0,0.03)] dark:shadow-[0_2px_12px_rgba(0,0,0,0.25)] text-[#1a1a1a] dark:text-[#edeae6]'
      }`}
    >
      {!isCompactAnswerCard && !isAskUserQuestion && (
        <>
      {/* 顶部：类型 + 计数（问题卡一比一 ZCode 极简：无类型行） */}
      <div className="chat-card-pad flex items-center justify-between px-4 pt-3 pb-1">
        <div className="flex items-center gap-2 min-w-0">
          <Hand className="w-4 h-4 shrink-0 text-[#1a1a1a] dark:text-[#f0ede6] stroke-[1.8]" />
          <span className="text-[14px] font-medium tracking-tight shrink-0">{typeLabel}</span>
        </div>

        {pendingBehind > 0 && (
          <span className="text-[11px] font-medium text-[#8e8c86] bg-[#f4f3ef] dark:bg-[#262523] border border-[#e5dfd5] dark:border-[#383734] px-2 py-0.5 rounded-full shrink-0">
            {t.pendingCount(pendingBehind)}
          </span>
        )}
      </div>

      {/* 状态行：等待确认 · 目标文件与变更摘要（无文件时退回工具名） */}
      <div className="chat-card-pad flex items-center gap-1.5 px-4 pb-2 text-[12px] text-[#8e8c86] dark:text-[#8a8882] min-w-0">
        <Pencil className="w-3 h-3 shrink-0" />
        <span className="shrink-0">{t.awaitingConfirmation}</span>
        <span className="shrink-0">·</span>
        {filePath ? (
          <>
            {fileBadge(filePath) && (
              <span
                data-testid="approval-file-badge"
                className="shrink-0 rounded-[3px] px-1 py-[1px] text-[9.5px] font-semibold tracking-wide bg-[#ede8df] dark:bg-[#332f2a] text-[#7a6a52] dark:text-[#b3a894]"
              >
                {fileBadge(filePath)}
              </span>
            )}
            <span className="font-mono text-[11.5px] shrink-0 max-w-[40%] truncate text-[#565553] dark:text-[#c9c5be]">
              {fileName(filePath)}
            </span>
            {fileDir(filePath) && (
              <span className="font-mono text-[11px] truncate min-w-0" title={filePath}>
                {fileDir(filePath)}
              </span>
            )}
            {change && change.added > 0 && (
              <span
                data-testid="approval-diff-added"
                className="shrink-0 font-mono text-[11.5px] font-medium text-[#3f7f4a] dark:text-[#7fbf7f]"
              >
                +{change.added}
              </span>
            )}
            {change && change.removed > 0 && (
              <span
                data-testid="approval-diff-removed"
                className="shrink-0 font-mono text-[11.5px] font-medium text-[#b4544a] dark:text-[#d98a80]"
              >
                −{change.removed}
              </span>
            )}
          </>
        ) : (
          <span className="font-mono text-[11.5px] truncate">{request.toolName}</span>
        )}
        {!isImageSearch && <button
          type="button"
          onClick={() => setShowArgsEditor((v) => !v)}
          className="ml-auto shrink-0 flex items-center gap-1 text-[11.5px] text-[#8e8c86] hover:text-[#1a1a1a] dark:hover:text-[#f0ede6] transition-colors cursor-pointer"
        >
          <FileJson className="w-3 h-3" />
          {showArgsEditor ? t.editingParameters : t.editParameters}
        </button>}
      </div>
        </>
      )}

      <div className={isCompactAnswerCard ? 'p-0' : 'chat-card-pad px-4 pb-3 flex flex-col gap-2'}>
        {/* 意图说明；问题卡改为「标签 + 问题 + 页码」单行（对齐紧凑问答样式） */}
        {isAskUserQuestion && currentQuestion && !isQuestionCollapsed ? (
          <div className="flex items-start justify-between gap-3">
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 min-w-0">
              <span
                data-testid="approval-question-tag"
                className="shrink-0 rounded-md border border-[#e3ded6] dark:border-[#3a3835] bg-[#f7f5f1] dark:bg-[#262523] px-1.5 py-[1px] text-[11px] font-medium text-[#565553] dark:text-[#b5b3ad]"
              >
                {currentQuestion.header}
              </span>
              <span className="text-[13.5px] font-medium leading-snug text-[#1c1917] dark:text-[#f3f1ec]">
                {currentQuestion.question}
              </span>
            </div>
            <span className="flex items-center gap-0.5 text-[12px] text-[#8e8c86] dark:text-[#8a8882] shrink-0">
              <button
                type="button"
                aria-label="previous question"
                data-testid="approval-prev-page"
                disabled={page === 0}
                onClick={() => setPage((p) => Math.max(0, p - 1))}
                className="p-0.5 rounded hover:bg-[#f0ede6] dark:hover:bg-[#2a2927] disabled:opacity-30 disabled:hover:bg-transparent cursor-pointer disabled:cursor-default"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
              </button>
              <span className="tabular-nums px-0.5">{t.pageOf(page + 1, totalPages)}</span>
              <button
                type="button"
                aria-label="next question"
                data-testid="approval-next-page"
                disabled={page >= totalPages - 1}
                onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
                className="p-0.5 rounded hover:bg-[#f0ede6] dark:hover:bg-[#2a2927] disabled:opacity-30 disabled:hover:bg-transparent cursor-pointer disabled:cursor-default"
              >
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </span>
          </div>
        ) : (
          !isQuestionCollapsed && (
            <div className="text-[13.5px] font-medium leading-snug">
              {isPlan
                ? t.wantsToApprovePlan
                : isCommand
                  ? t.wantsToRunCommand
                  : isWriteTool
                    ? t.wantsToWriteFile
                    : isEditTool
                      ? t.wantsToEditFile
                      : t.wantsToExecute(request.toolName)}
            </div>
          )
        )}

        {displayPromptMessage && !isCompactAnswerCard && (
          <div className="text-[12px] text-[#8e8c86] dark:text-[#8a8882] leading-normal -mt-0.5">
            {displayPromptMessage}
          </div>
        )}

        {isQuestionCollapsed && currentQuestion && currentAnswer && (
          <div className="flex items-start gap-3">
            <button
              type="button"
              data-testid="approval-selected-summary"
              onClick={() => setExpandedQuestion(currentQuestion.question)}
              className="w-full min-h-[84px] rounded-xl border border-[#e7e7e7] bg-white px-5 py-4 text-left shadow-[0_1px_2px_rgba(0,0,0,0.02)] transition-colors hover:border-[#d8d8d8] dark:border-[#3a3936] dark:bg-[#262523] dark:hover:border-[#4b4945]"
            >
              <div className="text-[15px] font-medium leading-6 text-[#202124] dark:text-[#f3f1ec]">
                {currentQuestion.question}
              </div>
              <div className="text-[15px] leading-6 text-[#7d7d7d] dark:text-[#aaa7a0]">
                {currentAnswer}
              </div>
            </button>
            {totalPages > 1 && (
              <span className="flex items-center gap-0.5 pt-1 text-[12px] text-[#8e8c86] dark:text-[#8a8882] shrink-0">
                <button
                  type="button"
                  aria-label="previous question"
                  data-testid="approval-prev-page"
                  disabled={page === 0}
                  onClick={() => setPage((p) => Math.max(0, p - 1))}
                  className="p-0.5 rounded hover:bg-[#f0ede6] dark:hover:bg-[#2a2927] disabled:opacity-30 disabled:hover:bg-transparent cursor-pointer disabled:cursor-default"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                </button>
                <span className="tabular-nums px-0.5">{t.pageOf(page + 1, totalPages)}</span>
                <button
                  type="button"
                  aria-label="next question"
                  data-testid="approval-next-page"
                  disabled={page >= totalPages - 1}
                  onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
                  className="p-0.5 rounded hover:bg-[#f0ede6] dark:hover:bg-[#2a2927] disabled:opacity-30 disabled:hover:bg-transparent cursor-pointer disabled:cursor-default"
                >
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </span>
            )}
          </div>
        )}

        {/* 内容预览：计划 / 命令 / 文件差异 / 通用参数 */}
        {isImageSearch && (
          <div className="flex flex-col gap-2 text-[13px]">
            <p>{chinese
              ? '请修改搜索词后再允许。搜索词将发送至 DuckDuckGo 或 Serper，请勿包含敏感信息。'
              : 'Edit the keywords before approving. They will be sent to DuckDuckGo or Serper. Omit sensitive details.'}</p>
            <label className="flex flex-col gap-1">
              {chinese ? '图片搜索词' : 'Image search keywords'}
              <input
                data-testid="image-search-query"
                className="rounded-lg border px-3 py-2 bg-transparent"
                type="text"
                autoComplete="off"
                spellCheck={false}
                value={keywords}
                maxLength={500}
                onChange={event => setKeywords(event.target.value)}
              />
            </label>
            <label className="flex items-center gap-2">
              {chinese ? '结果数（1–20）' : 'Results (1–20)'}
              <input
                className="w-20 rounded-lg border px-2 py-1 bg-transparent"
                type="number"
                min={1}
                max={20}
                value={limit}
                onChange={event => setLimit(event.target.value)}
              />
            </label>
          </div>
        )}
        {!isImageSearch && !isAskUserQuestion && !showArgsEditor && (
          <div className="rounded-lg bg-[#faf9f6] dark:bg-[#262523] border border-[#f0ede6] dark:border-[#2d2c29] px-3 py-2 max-h-44 overflow-auto">
            {isPlan ? (
              <pre className="whitespace-pre-wrap break-words font-sans text-[12.5px] leading-relaxed text-[#2e2a24] dark:text-[#d5d3ce]">
                {planText}
              </pre>
            ) : isCommand ? (
              <div className="flex items-start gap-2 font-mono text-[12.5px] leading-relaxed text-[#1c1917] dark:text-[#eceae6]">
                <span className="text-[#8e8c86] select-none shrink-0">$</span>
                <span className="whitespace-pre-wrap break-all">{commandStr}</span>
              </div>
            ) : change ? (
              <div className="font-mono text-[11.5px] leading-relaxed">
                {removedLines.map((line, i) => (
                  <div key={`r${i}`} className="flex gap-1.5">
                    <span className="select-none shrink-0 text-[#b4544a] dark:text-[#d98a80]">−</span>
                    <span className="whitespace-pre-wrap break-all text-[#8a6560] dark:text-[#c8a09b]">
                      {line || ' '}
                    </span>
                  </div>
                ))}
                {addedLines.map((line, i) => (
                  <div key={`a${i}`} className="flex gap-1.5">
                    <span className="select-none shrink-0 text-[#3f7f4a] dark:text-[#7fbf7f]">+</span>
                    <span className="whitespace-pre-wrap break-all text-[#2e2a24] dark:text-[#d5d3ce]">
                      {line || ' '}
                    </span>
                  </div>
                ))}
                {diffTruncated && <div className="text-[#8e8c86] pl-4 pt-0.5">…</div>}
              </div>
            ) : (
              <pre className="whitespace-pre-wrap break-all font-mono text-[11.5px] text-[#565553] dark:text-[#a8a6a1]">
                {JSON.stringify(request.arguments, null, 2)}
              </pre>
            )}
          </div>
        )}

        {/* 参数编辑抽屉 */}
        {showArgsEditor && (
          <div>
            <div className="flex items-center gap-1.5 mb-1.5 text-[12px] font-medium text-[#686765] dark:text-[#a8a6a1]">
              <FileJson className="w-3.5 h-3.5" />
              <span>{t.editParametersHint}</span>
            </div>
            <textarea
              value={argsText}
              onChange={(e) => {
                setArgsText(e.target.value)
                if (argsError) setArgsError(null)
              }}
              spellCheck={false}
              rows={Math.min(10, Math.max(3, argsText.split('\n').length))}
              className={`w-full bg-white dark:bg-[#1f1e1d] rounded-lg border px-3 py-2 font-mono text-xs focus:outline-none focus:border-[#1a1a1a] dark:focus:border-[#edeae6] resize-y transition-colors ${
                argsError ? 'border-[#d97757]' : 'border-[#ded8cc] dark:border-[#383734]'
              }`}
            />
            {argsError && <div className="mt-1 text-[11.5px] font-medium text-[#d97757]">{argsError}</div>}
          </div>
        )}

        {/* 编号选项列表 */}
        {!isQuestionCollapsed && (
          <div
            role="listbox"
            aria-label={typeLabel}
            className={`flex flex-col ${
              isAskUserQuestion
                ? 'overflow-hidden rounded-xl border border-[#e7e7e7] bg-white dark:border-[#3a3936] dark:bg-[#262523]'
                : 'gap-0.5 mt-0.5'
            }`}
          >
            {options.map((option, index) => {
              const isActive = index === activeIndex
              const isAskChoice =
                isAskUserQuestion && (option.kind === 'choice' || option.kind === 'custom')
              const isChosen =
                option.kind === 'choice' && currentQuestion
                  ? selectedFor(currentQuestion.question).includes(option.label)
                  : option.kind === 'custom' && currentQuestion
                    ? Boolean(customAnswers[currentQuestion.question]?.trim())
                    : false
              return (
                <div
                  key={option.key}
                  role="option"
                  aria-selected={isActive}
                  aria-disabled={isImageSearch && option.kind === 'allow' ? !imageReady : undefined}
                  data-testid={`approval-option-${option.kind}`}
                  tabIndex={-1}
                  onMouseEnter={() => setActiveIndex(index)}
                  onClick={() => chooseOption(option)}
                  className={`flex items-start gap-3 cursor-pointer transition-colors ${
                    isAskUserQuestion
                      ? 'rounded-none border-b border-[#ededed] px-5 py-3.5 last:border-b-0 dark:border-[#393836]'
                      : 'rounded-lg px-3 py-2'
                  } ${
                    isActive
                      ? 'bg-[#f4f3ef] dark:bg-[#2a2927]'
                      : 'hover:bg-[#faf9f6] dark:hover:bg-[#252422]'
                  }`}
                >
                {isAskChoice ? (
                  currentQuestion?.multiSelect ? (
                  <span
                    aria-hidden="true"
                    data-testid="approval-multi-checkbox"
                    className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border text-[11px] leading-none transition-colors ${
                      isChosen
                        ? 'border-[#2d86d8] bg-[#2d86d8] text-white'
                        : 'border-[#d7d7d7] bg-white text-transparent dark:border-[#5a5853] dark:bg-[#1f1e1d]'
                    }`}
                  >
                    ✓
                  </span>
                  ) : (
                    <span
                      aria-hidden="true"
                      data-testid="approval-single-radio"
                      className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2 ${
                        isChosen
                          ? 'border-[#2d86d8]'
                          : 'border-[#d7d7d7] dark:border-[#5a5853]'
                      }`}
                    >
                      {isChosen && <span className="h-2.5 w-2.5 rounded-full bg-[#2d86d8]" />}
                    </span>
                  )
                ) : (
                  <span className="tabular-nums text-[13px] text-[#8e8c86] dark:text-[#8a8882] shrink-0 w-4 text-right select-none">
                    {index + 1}.
                  </span>
                )}
                <div className="flex-1 min-w-0">
                  {option.kind === 'custom' ? (
                    <input
                      ref={customInputRef}
                      type="text"
                      value={currentQuestion ? customAnswers[currentQuestion.question] ?? '' : ''}
                      onChange={(e) => {
                        const value = e.target.value
                        const question = currentQuestion?.question
                        if (!question) return
                        setExpandedQuestion(question)
                        setCustomAnswers((prev) => ({ ...prev, [question]: value }))
                        if (value.trim()) {
                          setSelections((prev) => {
                            if (!prev[question]) return prev
                            const next = { ...prev }
                            delete next[question]
                            return next
                          })
                        }
                      }}
                      onClick={(e) => e.stopPropagation()}
                      onFocus={() => {
                        setActiveIndex(index)
                        setExpandedQuestion(currentQuestion?.question ?? null)
                      }}
                      placeholder={t.customAnswerPlaceholder}
                      className="w-full bg-transparent text-[13px] px-0 py-0.5 placeholder-[#8e8c86] dark:placeholder-[#6f6d68] focus:outline-none"
                    />
                  ) : (
                    <div className={isAskUserQuestion ? 'flex flex-col gap-1' : 'flex flex-wrap items-baseline gap-x-2 gap-y-0.5'}>
                      <span
                        className={`text-[13px] ${
                          isChosen
                            ? 'font-medium text-[#1a1a1a] dark:text-[#f3f1ec]'
                            : 'text-[#1c1917] dark:text-[#eceae6]'
                        }`}
                      >
                        {option.label}
                      </span>
                      {option.description && (
                        <span className={isAskUserQuestion ? 'text-[13px] leading-5 text-[#8e8c86] dark:text-[#8a8882]' : 'text-[12px] text-[#8e8c86] dark:text-[#8a8882]'}>
                          {option.description}
                        </span>
                      )}
                      {isChosen && !isAskUserQuestion && (
                        <span className="text-[11px] text-[#1a1a1a] dark:text-[#edeae6]">✓</span>
                      )}
                    </div>
                  )}
                </div>
                </div>
              )
            })}
          </div>
        )}

        {/* 自定义反馈输入（告诉模型接下来怎么做） */}
        {showRejectInput && (
          <input
            type="text"
            value={rejectReason}
            onChange={(e) => setRejectReason(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                handleDeny()
              }
            }}
            placeholder={t.rejectFeedbackPlaceholder}
            className="w-full mt-1 bg-white dark:bg-[#1f1e1d] border border-[#ded8cc] dark:border-[#383734] rounded-lg px-3 py-2 text-[12.5px] focus:outline-none focus:border-[#1a1a1a] dark:focus:border-[#edeae6] transition-colors"
            autoFocus
          />
        )}
      </div>

      {!isCompactAnswerCard && (
        <>
      {/* 底栏：提示 + 操作 */}
      <div className="chat-card-footer chat-card-pad flex items-center justify-between gap-3 px-4 py-2.5 border-t border-[#f0ede6] dark:border-[#2d2c29]">
        <div className="flex items-center gap-1.5 text-[11.5px] text-[#8e8c86] dark:text-[#8a8882] min-w-0">
          <Info className="w-3.5 h-3.5 shrink-0" />
          <span className="chat-card-hint truncate">{isAskUserQuestion && !allAnswered ? t.answerAllFirst : t.keyHint}</span>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {isAskUserQuestion && (
            <button
              type="button"
              onClick={handleIgnore}
              className="px-3 py-1.5 rounded-lg text-[12.5px] text-[#565553] dark:text-[#a8a6a1] border border-[#e3ded6] dark:border-[#383734] hover:bg-[#faf9f6] dark:hover:bg-[#262523] transition-colors cursor-pointer"
            >
              {t.ignore}
            </button>
          )}
          <button
            type="button"
            data-testid="approval-confirm"
            disabled={primaryDisabled}
            onClick={primaryAction}
            className={`px-3.5 py-1.5 rounded-lg text-[12.5px] font-medium transition-colors ${
              primaryDisabled
                ? 'bg-[#f0ede6] dark:bg-[#262523] text-[#a8a59f] dark:text-[#6e6c67] cursor-not-allowed'
                : 'bg-[#191817] hover:bg-[#2c2a26] text-white dark:bg-[#eceae6] dark:hover:bg-white dark:text-[#1c1917] cursor-pointer'
            }`}
          >
            {primaryLabel}
          </button>
        </div>
      </div>
        </>
      )}

      {/* 安全说明（问题卡一比一 ZCode 极简：不显示） */}
      {!isAskUserQuestion && (
      <div className="chat-card-pad px-4 py-2 text-[11.5px] leading-relaxed text-[#73726e] dark:text-[#9e9c96] border-t border-[#f0ede6] dark:border-[#2d2c29]">
        {t.securityFooter}
      </div>
      )}
    </div>
  )
}
