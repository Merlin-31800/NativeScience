import React, { useState } from 'react'
import {
  Loader2,
  ChevronDown,
  ChevronRight,
  Copy,
  Check,
  FileText,
  FileEdit,
  FilePlus,
  Terminal,
  FolderSearch,
  FolderTree,
  Search,
  Globe,
  Clock,
  Brain,
  Bot,
  GitBranch,
  Play,
  Cpu,
  AlertCircle
} from 'lucide-react'
import { ToolCallPayload, ToolResultPayload } from '@shared/types'
import {
  extractAgentIdFromToolCall,
  openSubagentPane,
  resolveFocusedChatSessionId,
} from '../stores/subagentsStore'
import { formatWorkedMs } from '../utils/workedDuration'
import {
  classifyToolStep,
  conciseToolPreview,
  runningUnitForCategory,
} from '../utils/toolStepPresentation'

/**
 * 根据动作名、参数与意图标题智能解析契合度最高的语义化图标
 * 摆脱千篇一律的单一终端方框图标，直观呈现文件读写、Git操作、搜索、定时、子代理等真实意图
 */
export function resolveActionIcon(toolName: string, args: any, title: string) {
  const name = (toolName || '').toLowerCase()
  const cmd = String(args?.command || args?.CommandLine || '').toLowerCase()
  const t = (title || '').toLowerCase()
  const action = String(args?.toolAction || '').toLowerCase()
  const summary = String(args?.toolSummary || '').toLowerCase()

  // 1. Git 版本控制与改动查看
  if (
    cmd.startsWith('git ') ||
    cmd.includes('git status') ||
    cmd.includes('git diff') ||
    cmd.includes('git log') ||
    cmd.includes('git commit') ||
    t.includes('提交') ||
    t.includes('改动') ||
    t.includes('分支') ||
    t.includes('git') ||
    action.includes('git') ||
    summary.includes('git')
  ) {
    return GitBranch
  }

  // 2. 测试执行
  if (
    cmd.includes('test') ||
    cmd.includes('vitest') ||
    cmd.includes('jest') ||
    cmd.includes('pytest') ||
    t.includes('测试') ||
    action.includes('test') ||
    summary.includes('test')
  ) {
    return Play
  }

  // 3. 记忆系统与偏好设置 (语言偏好、日常简报、约定、记忆召回/写入)
  if (
    name.includes('memory') ||
    t.includes('偏好') ||
    t.includes('约定') ||
    t.includes('简报') ||
    t.includes('记忆') ||
    action.includes('preference') ||
    action.includes('memory') ||
    summary.includes('memory')
  ) {
    return Brain
  }

  // 4. 定时任务与调度 (Schedule / Cron / Timer)
  if (
    name.includes('schedule') ||
    name.includes('timer') ||
    name.includes('cron') ||
    t.includes('定时') ||
    t.includes('调度') ||
    action.includes('schedule') ||
    action.includes('timer') ||
    summary.includes('schedule')
  ) {
    return Clock
  }

  // 5. 后台任务管理 (manage_task / 正在运行的任务 / kill)
  if (
    name.includes('task') ||
    name.includes('manage_task') ||
    t.includes('后台') ||
    t.includes('生成任务') ||
    t.includes('在跑') ||
    action.includes('task') ||
    summary.includes('task')
  ) {
    return Cpu
  }

  // 6. 子代理与多智能体协作
  if (
    name.includes('subagent') ||
    name.includes('agent') ||
    name.includes('delegate') ||
    t.includes('子代理') ||
    t.includes('智能体') ||
    action.includes('subagent') ||
    summary.includes('subagent')
  ) {
    return Bot
  }

  // 7. 网页搜索与外部网络抓取
  if (
    name.includes('search_web') ||
    name.includes('web') ||
    name.includes('url') ||
    name.includes('browser') ||
    name.includes('http') ||
    t.includes('网页') ||
    t.includes('搜网') ||
    t.includes('浏览') ||
    action.includes('web') ||
    action.includes('url') ||
    summary.includes('web')
  ) {
    return Globe
  }

  // 8. 代码内容全文检索 (grep_search)
  if (
    name.includes('grep') ||
    t.includes('检索代码') ||
    t.includes('搜索代码') ||
    action.includes('grep') ||
    action.includes('search code') ||
    summary.includes('code search')
  ) {
    return Search
  }

  // 9. 工作区文件扫描与活动痕迹 (find_by_name, glob, 活动痕迹)
  if (
    name.includes('find') ||
    name.includes('glob') ||
    t.includes('检索工作区') ||
    t.includes('扫描工作区') ||
    t.includes('活动痕迹') ||
    t.includes('工作区文件') ||
    action.includes('find') ||
    action.includes('glob')
  ) {
    return FolderSearch
  }

  // 10. 目录结构浏览 (list_directory)
  if (
    name.includes('list_dir') ||
    name.includes('list_directory') ||
    name.includes('ls') ||
    t.includes('浏览目录') ||
    t.includes('目录结构') ||
    action.includes('directory') ||
    summary.includes('directory')
  ) {
    return FolderTree
  }

  // 11. 文件修改与替换 (replace_file_content, edit_file)
  if (
    name.includes('replace') ||
    name.includes('edit') ||
    t.includes('修改') ||
    t.includes('编辑') ||
    action.includes('edit') ||
    action.includes('replace')
  ) {
    return FileEdit
  }

  // 12. 文件创建与写入 (write_to_file)
  if (
    name.includes('write') ||
    name.includes('create') ||
    t.includes('写入') ||
    t.includes('创建') ||
    action.includes('write') ||
    action.includes('create file')
  ) {
    return FilePlus
  }

  // 13. 文件查看与读取 (view_file, read_file)
  if (
    name.includes('view') ||
    name.includes('read') ||
    t.includes('读取') ||
    t.includes('查看文件') ||
    t.includes('核查文件') ||
    action.includes('view') ||
    action.includes('read')
  ) {
    return FileText
  }

  // 14. 终端命令与脚本执行 (run_command, bash, powershell)
  if (
    name.includes('command') ||
    name.includes('bash') ||
    name.includes('terminal') ||
    name.includes('exec') ||
    t.includes('终端') ||
    t.includes('运行') ||
    action.includes('command')
  ) {
    return Terminal
  }

  // 默认兜底：终端图标
  return Terminal
}

/**
 * 动作流前置状态/语义图标组件
 */
const ActionTypeIcon: React.FC<{
  toolName: string
  args: any
  title: string
  status: 'running' | 'completed' | 'error'
}> = ({ toolName, args, title, status }) => {
  if (status === 'running') {
    return <Loader2 className="w-4 h-4 text-[#d97757] animate-spin shrink-0 select-none" />
  }

  if (status === 'error') {
    return <AlertCircle className="w-4 h-4 text-rose-500 dark:text-rose-400 shrink-0 select-none stroke-[1.8]" />
  }

  const IconComponent = resolveActionIcon(toolName, args, title)
  return <IconComponent className="w-4 h-4 text-[#0b0b0b] dark:text-[#f4f4f5] shrink-0 select-none stroke-[1.7]" />
}

export function resolveActionTitle(name: string, args: any): string {
  // 1. Explicit model intentions (优先使用大模型生成的业务意图中文短语)
  if (args?.toolAction && typeof args.toolAction === 'string' && args.toolAction.trim()) {
    return args.toolAction.replace(/^[▲⚡🐙\s]+/, '').trim()
  }
  if (args?.action_summary && typeof args.action_summary === 'string' && args.action_summary.trim()) {
    return args.action_summary.trim()
  }
  if (args?.toolSummary && typeof args.toolSummary === 'string' && args.toolSummary.trim()) {
    return args.toolSummary.trim()
  }
  if (args?.description && typeof args.description === 'string' && args.description.trim()) {
    return args.description.trim()
  }

  const rawPath = args?.filePath || args?.file_path || args?.path || args?.AbsolutePath || ''
  const filename = rawPath ? String(rawPath).split(/[/\\]/).pop() : ''

  // 别名与底层正名兼容
  const legacyName =
    (
      {
        Read: 'view_file',
        Write: 'write_to_file',
        Edit: 'replace_file_content',
        Bash: 'run_command',
        Glob: 'find_by_name',
        Grep: 'grep_search',
        LS: 'list_directory',
      } as Record<string, string>
    )[name] ?? name
  const nameLower = legacyName.toLowerCase()

  if (legacyName === 'view_file' || legacyName === 'read_file') {
    return filename ? `读取 ${filename}` : '读取文件'
  }
  if (legacyName === 'replace_file_content' || legacyName === 'edit_file') {
    return filename ? `修改 ${filename}` : '修改文件内容'
  }
  if (legacyName === 'write_to_file' || legacyName === 'write_file') {
    return filename ? `写入 ${filename}` : '创建或写入文件'
  }
  if (legacyName === 'run_command' || legacyName === 'execute_command' || legacyName === 'bash') {
    const cmd = args?.command || args?.CommandLine || ''
    if (cmd.includes('test')) return `运行测试: ${cmd}`
    if (cmd.includes('build')) return `编译构建: ${cmd}`
    if (cmd) {
      const shortCmd = cmd.length > 35 ? cmd.slice(0, 32) + '...' : cmd
      return `已运行 "${shortCmd}"`
    }
    return '已运行终端命令'
  }
  if (legacyName === 'grep_search') {
    const query = args?.query || args?.Query || ''
    return query ? `检索代码: ${query}` : '搜索代码内容'
  }
  if (legacyName === 'find_by_name' || legacyName === 'glob_find' || nameLower.includes('glob')) {
    const pattern = args?.pattern || args?.Pattern || ''
    return pattern ? `检索工作区文件: ${pattern}` : '扫描工作区文件'
  }
  if (legacyName === 'list_directory' || legacyName === 'list_dir') {
    const dir = filename || args?.directory || args?.dir || args?.DirectoryPath || ''
    return dir ? `浏览目录 ${dir}` : '查看目录结构'
  }
  return `执行: ${name}`
}

export interface ActionStepRowProps {
  toolCall: ToolCallPayload
  result?: ToolResultPayload
  status?: 'running' | 'completed' | 'error'
  className?: string
  /** Client-measured or backend-provided tool duration in milliseconds. */
  workedMs?: number
  /** Number of concurrently running tool steps represented by this live row. */
  runningCount?: number
}

export const ActionStepRow: React.FC<ActionStepRowProps> = ({
  toolCall,
  result,
  status = 'completed',
  className = '',
  workedMs,
  runningCount,
}) => {
  const [isExpanded, setIsExpanded] = useState(false)
  const [copied, setCopied] = useState(false)

  const isFailed = status === 'error' || Boolean(result?.isError)
  const effectiveStatus = isFailed ? 'error' : status

  // R9:子代理工具行可点击——解析 agent_id,一键在多 pane 布局打开详情
  const subagentAgentId = extractAgentIdFromToolCall(toolCall.name, toolCall.arguments, result?.output)
  const handleOpenSubagent = (e: React.MouseEvent) => {
    e.stopPropagation()
    if (!subagentAgentId) return
    const sessionId = resolveFocusedChatSessionId()
    if (!sessionId) return
    openSubagentPane(sessionId, subagentAgentId)
  }

  let title = resolveActionTitle(toolCall.name, toolCall.arguments)
  if (isFailed && !title.startsWith('失败：') && !title.startsWith('失败:')) {
    title = `失败：${title}`
  }
  const isRunning = effectiveStatus === 'running'
  const category = classifyToolStep(toolCall.name)
  const runningLabel = `正在运行 ${Math.max(1, runningCount ?? 1)} ${runningUnitForCategory(category)} ${conciseToolPreview(toolCall.name, toolCall.arguments, 72)}`
  const workedLabel =
    typeof workedMs === 'number' && Number.isFinite(workedMs) && workedMs >= 0
      ? formatWorkedMs(workedMs)
      : ''
  const statusMeta = isRunning
    ? ''
    : `${isFailed ? '失败' : '完成'}${workedLabel ? ` · ${workedLabel}` : ''}`

  const handleCopyResult = async (e: React.MouseEvent) => {
    e.stopPropagation()
    const contentToCopy = result?.isError
      ? result?.error || ''
      : result?.output || JSON.stringify(toolCall.arguments, null, 2)
    try {
      await navigator.clipboard.writeText(contentToCopy)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch (err) {
      console.error('Failed to copy action result:', err)
    }
  }

  return (
    <div className={`group my-1 select-none font-sans ${className}`}>
      {/* 极简透明内联单行（1:1 OpenAI Codex 风格） */}
      <div
        data-testid="action-step-row"
        data-status={effectiveStatus}
        onClick={() => setIsExpanded(!isExpanded)}
        className="flex w-full min-w-0 items-center gap-1.5 py-1 px-1.5 -ml-1.5 rounded-md bg-transparent hover:bg-black/[0.04] dark:hover:bg-white/[0.05] active:bg-black/[0.07] dark:active:bg-white/[0.08] cursor-pointer transition-colors max-w-full overflow-hidden text-[14px] leading-5 text-[#0b0b0b] dark:text-[#f4f4f5] font-[450]"
        title="点击查看执行详情"
      >
        <ActionTypeIcon
          toolName={toolCall.name}
          args={toolCall.arguments}
          title={title}
          status={effectiveStatus}
        />

        <span
          data-testid="action-step-title"
          className="min-w-0 flex-1 truncate whitespace-nowrap"
        >
          {isRunning ? runningLabel : title}
        </span>

        {statusMeta && (
          <span
            data-testid="action-step-meta"
            className="shrink-0 whitespace-nowrap text-[12px] font-normal text-neutral-400 dark:text-neutral-500"
          >
            {statusMeta}
          </span>
        )}

        {/* R9:子代理工具行的直达入口(点击在多 pane 中打开该子代理详情) */}
        {subagentAgentId && (
          <button
            type="button"
            onClick={handleOpenSubagent}
            className="shrink-0 inline-flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded-md text-[#d97757] hover:bg-[#d97757]/10 transition-colors"
            title="查看子代理详情(多 pane)"
          >
            <Bot className="w-3 h-3" />
            子代理
          </button>
        )}

        {/* 紧随文字末尾的常驻单色微箭头：未展开为 >，展开为 ⌵ */}
        <span className="text-neutral-400 dark:text-neutral-500 shrink-0 inline-flex items-center">
          {isExpanded ? (
            <ChevronDown className="w-3.5 h-3.5 stroke-[1.8]" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5 stroke-[1.8]" />
          )}
        </span>
      </div>

      {/* 展开正文：轻量通透左边线缩进，无厚重实底色块 */}
      {isExpanded && (
        <div className="ml-3 pl-3 mt-1.5 border-l border-neutral-300/60 dark:border-neutral-700/60 max-w-full text-xs text-neutral-600 dark:text-neutral-400 space-y-2 select-text transition-all duration-150 animate-in fade-in-0">
          <div className="flex items-center justify-between text-[11.5px] text-neutral-400 pt-0.5">
            <span className="font-mono text-[#8a8882]">
              {toolCall.name} {isFailed ? '• 失败' : isRunning ? '• 正在运行' : '• 已完成'}
            </span>
            <button
              onClick={handleCopyResult}
              className="flex items-center gap-1 text-[11px] text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-200 px-1.5 py-0.5 rounded transition-colors"
            >
              {copied ? (
                <>
                  <Check className="w-3 h-3 text-emerald-500" />
                  <span className="text-emerald-500">已复制</span>
                </>
              ) : (
                <>
                  <Copy className="w-3 h-3" />
                  <span>复制结果</span>
                </>
              )}
            </button>
          </div>

          {/* 目标参数展示 */}
          {toolCall.arguments && Object.keys(toolCall.arguments).length > 0 && (
            <div className="space-y-1">
              <div className="text-[11px] font-medium text-neutral-400">调用参数:</div>
              <pre className="text-[11.5px] leading-relaxed font-mono p-2.5 rounded-lg bg-black/[0.025] dark:bg-white/[0.035] border border-black/[0.05] dark:border-white/[0.08] text-neutral-800 dark:text-neutral-200 overflow-auto max-h-48 whitespace-pre-wrap">
                {JSON.stringify(toolCall.arguments, null, 2)}
              </pre>
            </div>
          )}

          {/* Diff preview for modifications */}
          {(['replace_file_content', 'edit_file', 'write_to_file', 'write_file', 'Edit', 'Write'].includes(toolCall.name)) && (
            <div className="space-y-1">
              <div className="text-[11px] font-medium text-neutral-400">
                目标文件：{String((toolCall.arguments as any)?.file_path || (toolCall.arguments as any)?.filePath || (toolCall.arguments as any)?.path || (toolCall.arguments as any)?.TargetFile || '')}
              </div>
              {['replace_file_content', 'edit_file', 'Edit'].includes(toolCall.name) ? (
                <div className="flex flex-col gap-1">
                  <pre className="text-rose-600 dark:text-rose-400 bg-rose-500/10 border border-rose-500/20 p-2 rounded-lg font-mono text-[11px] whitespace-pre-wrap max-h-48 overflow-auto">
                    - {String((toolCall.arguments as any)?.old_string || (toolCall.arguments as any)?.targetContent || (toolCall.arguments as any)?.TargetContent || '')}
                  </pre>
                  <pre className="text-emerald-600 dark:text-emerald-400 bg-emerald-500/10 border border-emerald-500/20 p-2 rounded-lg font-mono text-[11px] whitespace-pre-wrap max-h-48 overflow-auto">
                    + {String((toolCall.arguments as any)?.new_string || (toolCall.arguments as any)?.replacementContent || (toolCall.arguments as any)?.ReplacementContent || '')}
                  </pre>
                </div>
              ) : (
                <pre className="text-neutral-800 dark:text-neutral-200 bg-black/[0.025] dark:bg-white/[0.035] border border-black/[0.05] dark:border-white/[0.08] p-2.5 rounded-lg font-mono text-[11px] whitespace-pre-wrap max-h-48 overflow-auto">
                  {String((toolCall.arguments as any)?.content || (toolCall.arguments as any)?.CodeContent || '')}
                </pre>
              )}
            </div>
          )}

          {/* Output / result */}
          {result && (
            <div className="space-y-1">
              <div className="text-[11px] font-medium text-neutral-400">输出结果:</div>
              <pre
                className={`p-2.5 rounded-lg font-mono text-[11.5px] leading-relaxed max-h-56 overflow-auto whitespace-pre-wrap ${
                  isFailed
                    ? 'text-rose-600 dark:text-rose-400 bg-rose-500/10 border border-rose-500/25'
                    : 'text-neutral-800 dark:text-neutral-200 bg-black/[0.025] dark:bg-white/[0.035] border border-black/[0.05] dark:border-white/[0.08]'
                }`}
              >
                {result.isError ? result.error : result.output || '(无返回内容)'}
              </pre>
              {result.content?.filter((block) => block.type === 'image').map((block, index) => (
                <img
                  key={`${block.name || block.mimeType}-${index}`}
                  src={block.dataUrl}
                  alt={block.name || 'Tool output image'}
                  className="max-w-full max-h-80 rounded-lg border border-black/[0.08] dark:border-white/[0.12] object-contain"
                />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
