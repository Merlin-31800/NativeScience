import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { parseSkillFrontmatter } from '../skills/parse'
import { findWorktreeRoot } from '../skills/roots'

/**
 * R7 自定义 slash 命令（对齐 zcode NodeCustomCommandAdapter 核心版）：
 * - markdown 命令文件发现：项目（workspaceRoot → git root，近者优先）
 *   `.agents/commands` + `.nexus/commands`，用户 `~/.agents/commands` + `~/.nexus/commands`
 * - 名字 = 相对路径（`/`→`:`，如 frontend/component.md → /frontend:component），
 *   校验 ^[a-z0-9][a-z0-9_:-]{0,63}$；同名 first-wins；保留名不可覆盖
 * - frontmatter：description（必填，缺失回退首行正文）、argument-hint、allowed-tools
 * - 模板展开：$ARGUMENTS / $1..$N（shell 风格分词）；有 args 但无占位符时追加
 *   "User arguments" 段
 */

export interface CustomCommand {
  name: string
  description: string
  argumentHint?: string
  allowedTools?: string[]
  body: string
  source: string
  file: string
}

export interface CustomCommandDiscovery {
  commands: CustomCommand[]
  diagnostics: Array<{ root: string; error: string }>
}

const NAME_PATTERN = /^[a-z0-9][a-z0-9_:-]{0,63}$/
const MAX_SCAN_DEPTH = 12

export const RESERVED_COMMAND_NAMES = new Set([
  'clear', 'memory', 'compact', 'undo', 'help', 'mcp', 'skill',
])

export function commandRoots(workspaceRoot: string): Array<{ dir: string; scope: 'project' | 'user' }> {
  const roots: Array<{ dir: string; scope: 'project' | 'user' }> = []
  const worktree = findWorktreeRoot(workspaceRoot)
  const chain: string[] = []
  let current = path.resolve(workspaceRoot)
  while (true) {
    chain.push(current)
    if (current === worktree) break
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  for (const dir of chain) {
    roots.push({ dir: path.join(dir, '.agents', 'commands'), scope: 'project' })
    roots.push({ dir: path.join(dir, '.nexus', 'commands'), scope: 'project' })
  }
  roots.push({ dir: path.join(os.homedir(), '.agents', 'commands'), scope: 'user' })
  roots.push({ dir: path.join(os.homedir(), '.nexus', 'commands'), scope: 'user' })
  return roots
}

function parseListValue(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (Array.isArray(parsed)) return parsed.map(String)
    } catch {
      /* fall through to comma split */
    }
  }
  const items = trimmed.split(',').map((s) => s.trim()).filter(Boolean)
  return items.length > 0 ? items : undefined
}

function scanRoot(
  root: { dir: string; scope: 'project' | 'user' },
  out: CustomCommandDiscovery
): void {
  const walk = (dir: string, rel: string, depth: number) => {
    if (depth > MAX_SCAN_DEPTH) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        walk(path.join(dir, entry.name), rel ? `${rel}/${entry.name}` : entry.name, depth + 1)
        continue
      }
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue
      const base = entry.name.replace(/\.md$/i, '')
      const name = (rel ? `${rel}/` : '') + base
      const normalized = name.toLowerCase().replace(/\//g, ':')
      if (RESERVED_COMMAND_NAMES.has(normalized)) {
        out.diagnostics.push({ root: root.dir, error: `command "${normalized}" conflicts with a built-in command (skipped)` })
        continue
      }
      if (!NAME_PATTERN.test(normalized)) {
        out.diagnostics.push({ root: root.dir, error: `command file "${name}" has an invalid name (skipped)` })
        continue
      }
      const file = path.join(dir, entry.name)
      let raw: string
      try {
        raw = fs.readFileSync(file, 'utf-8')
      } catch (err: any) {
        out.diagnostics.push({ root: root.dir, error: `read ${file}: ${err?.message ?? err}` })
        continue
      }
      const { frontmatter, body } = parseSkillFrontmatter(raw)
      const firstBodyLine = body.split(/\r?\n/).find((l) => l.trim() !== '')
      const description = frontmatter.description || firstBodyLine || ''
      if (!description) {
        out.diagnostics.push({ root: root.dir, error: `command "${normalized}" missing description (skipped)` })
        continue
      }
      out.commands.push({
        name: normalized,
        description,
        argumentHint: frontmatter['argument-hint'] || frontmatter.argumenthint,
        allowedTools: parseListValue(frontmatter['allowed-tools'] ?? frontmatter.allowedtools),
        body: body.trim(),
        source: root.scope,
        file,
      })
    }
  }
  if (!fs.existsSync(root.dir)) return
  walk(root.dir, '', 0)
}

export function discoverCustomCommands(workspaceRoot: string): CustomCommandDiscovery {
  const out: CustomCommandDiscovery = { commands: [], diagnostics: [] }
  const byName = new Map<string, CustomCommand>()
  for (const root of commandRoots(workspaceRoot)) {
    const before = out.commands.length
    scanRoot(root, out)
    // first-wins：本轮扫描出的命令若与已注册同名则丢弃（保留名同样先到先得）
    for (let i = before; i < out.commands.length; ) {
      const cmd = out.commands[i]
      if (byName.has(cmd.name)) {
        out.commands.splice(i, 1)
        continue
      }
      byName.set(cmd.name, cmd)
      i++
    }
  }
  return out
}

/** shell 风格参数分词（单双引号包裹与反斜杠转义）。 */
export function splitCommandArguments(input: string): string[] {
  const args: string[] = []
  let current = ''
  let inSingle = false
  let inDouble = false
  let hasToken = false
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (ch === '\\' && !inSingle && i + 1 < input.length) {
      current += input[i + 1]
      hasToken = true
      i++
      continue
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle
      hasToken = true
      continue
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble
      hasToken = true
      continue
    }
    if (ch === ' ' && !inSingle && !inDouble) {
      if (hasToken) args.push(current)
      current = ''
      hasToken = false
      continue
    }
    current += ch
    hasToken = true
  }
  if (hasToken) args.push(current)
  return args
}

export interface ExpandedCommandPrompt {
  prompt: string
  command: CustomCommand
}

/** 展开命令模板：$ARGUMENTS / $1..$N；无占位符但有 args 时追加 User arguments 段。 */
export function expandCommandPrompt(command: CustomCommand, args: string | undefined): ExpandedCommandPrompt {
  const positional = splitCommandArguments(args ?? '')
  let usedPlaceholder = false
  let body = command.body
  body = body.replace(/\$ARGUMENTS/g, () => {
    usedPlaceholder = true
    return args ?? ''
  })
  for (let i = 1; i <= 9; i++) {
    const placeholder = `$${i}`
    if (body.includes(placeholder)) {
      usedPlaceholder = true
      body = body.split(placeholder).join(positional[i - 1] ?? '')
    }
  }
  if (!usedPlaceholder && args && args.trim() !== '') {
    body += `\n\nUser arguments:\n${args}`
  }
  const prompt = `Run custom command /${command.name}. Command source: ${command.source} (${command.file}).\n\n${body}`
  return { prompt, command }
}
