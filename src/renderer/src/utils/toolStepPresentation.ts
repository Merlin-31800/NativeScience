export type ToolStepCategory = 'read' | 'command' | 'search' | 'edit' | 'other'

export interface ToolStepPresentationInput {
  name: string
  arguments?: Record<string, unknown> | null
}

function normalizeToolName(name: string): string {
  return (name || '').trim().toLowerCase().replace(/[\s-]+/g, '_')
}

export function classifyToolStep(name: string): ToolStepCategory {
  const n = normalizeToolName(name)
  if (!n) return 'other'

  const isWebSearch =
    n.includes('websearch') ||
    n.includes('web_search') ||
    n.includes('search_web') ||
    n.includes('webfetch') ||
    n.includes('web_fetch') ||
    n === 'fetch' ||
    n === 'fetch_url'
  if (isWebSearch) return 'search'

  const isRead =
    n === 'read' ||
    n === 'read_file' ||
    n === 'view' ||
    n === 'view_file' ||
    n === 'ls' ||
    n === 'dir' ||
    n.startsWith('list_dir') ||
    n === 'list_directory' ||
    n.includes('glob') ||
    n === 'find_by_name' ||
    n.includes('grep')
  if (isRead) return 'read'

  const isCommand =
    n === 'bash' ||
    n === 'shell' ||
    n === 'sh' ||
    n === 'exec' ||
    n === 'execute' ||
    n === 'terminal' ||
    n === 'powershell' ||
    n === 'command' ||
    n.includes('bash') ||
    n.includes('shell') ||
    n.includes('exec') ||
    n === 'run_command' ||
    n === 'execute_command'
  if (isCommand) return 'command'

  const isEdit =
    n === 'write' ||
    n === 'edit' ||
    n === 'write_file' ||
    n === 'write_to_file' ||
    n === 'edit_file' ||
    n === 'replace_file_content' ||
    n.includes('write_to_file') ||
    n.includes('replace_file')
  if (isEdit) return 'edit'

  return 'other'
}

function stringifyArg(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return value.map(stringifyArg).filter(Boolean).join(' ')
  try {
    return JSON.stringify(value)
  } catch {
    return ''
  }
}

function firstArg(args: Record<string, unknown> | null | undefined, keys: string[]): string {
  if (!args) return ''
  for (const key of keys) {
    const value = stringifyArg(args[key]).trim()
    if (value) return value
  }
  return ''
}

function collapseAndTruncate(text: string, maxLength: number): string {
  const oneLine = text.replace(/\s+/g, ' ').trim()
  if (oneLine.length <= maxLength) return oneLine
  return `${oneLine.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`
}

/** Compact one-line command/target preview used by both running rows and the sidebar live preview. */
export function conciseToolPreview(
  name: string,
  args?: Record<string, unknown> | null,
  maxLength = 88
): string {
  const category = classifyToolStep(name)
  let raw = ''
  if (category === 'command') {
    raw = firstArg(args, ['command', 'CommandLine', 'command_line', 'cmd', 'script'])
  } else if (category === 'search') {
    raw = firstArg(args, ['query', 'q', 'search_query', 'url', 'urls', 'url_list'])
  } else if (category === 'read' || category === 'edit') {
    raw = firstArg(args, [
      'filePath',
      'file_path',
      'path',
      'AbsolutePath',
      'TargetFile',
      'directory',
      'dir',
      'DirectoryPath',
      'pattern',
      'Pattern',
      'query',
      'Query',
    ])
  } else {
    raw = firstArg(args, ['command', 'file_path', 'filePath', 'path', 'query', 'description'])
  }
  if (!raw) {
    const firstString = Object.values(args ?? {}).find(
      value => typeof value === 'string' && value.trim().length > 0
    )
    raw = typeof firstString === 'string' ? firstString : name
  }
  return collapseAndTruncate(raw, maxLength)
}

/** `execute: gh api ...` / `read: ...` / `search: ...` preview for the sidebar identity row. */
export function describeLiveAction(name: string, args?: Record<string, unknown> | null): string {
  const category = classifyToolStep(name)
  const prefix =
    category === 'command'
      ? 'execute'
      : category === 'read'
        ? 'read'
        : category === 'search'
          ? 'search'
          : category === 'edit'
            ? 'edit'
            : (name || 'tool').toLowerCase()
  return `${prefix}: ${conciseToolPreview(name, args, 120)}`
}

export function runningUnitForCategory(category: ToolStepCategory): string {
  switch (category) {
    case 'command':
      return '条命令'
    case 'read':
      return '个文件'
    case 'search':
      return '次搜索'
    case 'edit':
      return '个文件'
    default:
      return '个工具'
  }
}

export interface ToolStepCounts {
  read: number
  command: number
  search: number
  edit: number
  other: number
}

export function countToolSteps(steps: ToolStepPresentationInput[]): ToolStepCounts {
  const counts: ToolStepCounts = { read: 0, command: 0, search: 0, edit: 0, other: 0 }
  for (const step of steps) counts[classifyToolStep(step.name)] += 1
  return counts
}

/** Exact Chinese aggregate summary, e.g. 已读取 2 个文件、已运行 6 条命令、已搜索网页 1 次 */
export function formatToolStepsSummary(steps: ToolStepPresentationInput[]): string {
  const counts = countToolSteps(steps)
  const parts: string[] = []
  if (counts.read > 0) parts.push(`已读取 ${counts.read} 个文件`)
  if (counts.command > 0) parts.push(`已运行 ${counts.command} 条命令`)
  if (counts.search > 0) parts.push(`已搜索网页 ${counts.search} 次`)
  if (counts.edit > 0) parts.push(`已编辑 ${counts.edit} 个文件`)
  if (counts.other > 0) parts.push(`已执行 ${counts.other} 个操作`)
  return parts.join('、')
}