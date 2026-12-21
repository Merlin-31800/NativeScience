import type { AgentEngine } from '../core/AgentEngine'
import { discoverSkills } from '../skills'
import { getMcpManager } from '../mcp'
import { discoverCustomCommands, expandCommandPrompt, RESERVED_COMMAND_NAMES } from './customCommands'

export interface SlashCommandResult {
  handled: boolean
  output?: string
  /**
   * R7：把用户输入重写为另一个 prompt 后按普通 user turn 继续（zcode 语义）。
   * 自定义命令与 /skill <name> [task] 走此路径；handled 必须为 false。
   */
  rewrite?: string
  /** 随 rewrite 生效的 turn 级工具白名单（allowed-tools frontmatter）。 */
  allowedTools?: string[]
}

export class SlashCommandDispatcher {
  constructor(private engine: AgentEngine) {}

  /**
   * Evaluates input for slash commands: built-ins (/clear /memory /compact
   * /undo /help /mcp /skill) first (reserved names), then custom markdown
   * commands from .agents/commands & .nexus/commands (project + user roots).
   */
  public async dispatch(input: string): Promise<SlashCommandResult> {
    const trimmed = input.trim()
    if (!trimmed.startsWith('/')) {
      return { handled: false }
    }

    const spaceIndex = trimmed.search(/\s/)
    const command = (spaceIndex === -1 ? trimmed : trimmed.slice(0, spaceIndex)).toLowerCase()
    const rest = spaceIndex === -1 ? '' : trimmed.slice(spaceIndex + 1).trim()

    const builtin = await this.dispatchBuiltin(command, rest)
    if (builtin) return builtin

    // 自定义 markdown 命令（保留名已由内置分支处理，不会到这里）
    const { commands } = discoverCustomCommands(this.engine.getWorkspaceRoot())
    const custom = commands.find((c) => c.name === command.slice(1))
    if (custom) {
      const { prompt } = expandCommandPrompt(custom, rest || undefined)
      return { handled: false, rewrite: prompt, allowedTools: custom.allowedTools }
    }

    return { handled: false }
  }

  private async dispatchBuiltin(command: string, rest: string): Promise<SlashCommandResult | undefined> {
    switch (command) {
      case '/clear': {
        this.engine.setConversationHistory([])
        return {
          handled: true,
          output: 'Conversation cleared. Context reset to initial system state.'
        }
      }

      case '/memory': {
        const memManager = this.engine.getMemoryManager()
        const items = await memManager.listMemories()
        const entrypoint = memManager.getEntrypointContent()

        let report = '### Persistent Project Memory (`~/.nexus/projects/{hash}/memory/`)\n\n'
        report += `**Active Index (` + memManager.getEntrypointPath() + `)**:\n`
        report += (entrypoint || '*(Index is currently empty)*') + '\n\n'

        if (items.length > 0) {
          report += '#### Stored Memory Items (' + items.length + '):\n'
          for (const it of items) {
            report += `- **[${it.type}] ${it.name}** (\`${it.filename}\`): ${it.description}\n`
          }
        } else {
          report += '*(No topic memory files stored yet. Facts will be extracted as you converse.)*\n'
        }

        return {
          handled: true,
          output: report
        }
      }

      case '/compact': {
        const history = this.engine.getConversationHistory()
        const compactor = this.engine.getCompactor()

        // 1. Run microcompaction first
        const microRes = compactor.microcompactToolResults(history)
        let currentHistory = history
        let totalSaved = 0

        if (microRes.compacted) {
          currentHistory = microRes.messages
          totalSaved += microRes.savedTokens
        }

        // 2. Force macro-compaction if requested（对齐 Codex CompactionTrigger::Manual；
        // LLM 摘要失败 → 如实报告并保留原历史）
        let res: Awaited<ReturnType<typeof compactor.compactHistory>>
        try {
          res = await compactor.compactHistory(currentHistory, { force: true })
        } catch (error) {
          return {
            handled: true,
            output: `Compaction failed: ${error instanceof Error ? error.message : String(error)}. History preserved.`
          }
        }
        if (res.compacted) {
          totalSaved += res.savedTokens
          this.engine.setConversationHistory(res.messages)
          return {
            handled: true,
            output: `Conversation successfully compacted! Saved approximately ~${totalSaved} tokens.`
          }
        }

        if (microRes.compacted) {
          this.engine.setConversationHistory(currentHistory)
          return {
            handled: true,
            output: `Microcompaction cleared ${microRes.clearedCount} historical tool output(s)! Saved approximately ~${totalSaved} tokens.`
          }
        }

        return {
          handled: true,
          output: 'Conversation is already compact (insufficient earlier rounds to compress).'
        }
      }

      case '/undo': {
        const tracker = this.engine.getFileHistoryTracker()
        if (!tracker || !tracker.canRewind()) {
          return {
            handled: true,
            output: 'No file modifications available to undo.'
          }
        }

        const res = await tracker.rewindLastSnapshot(this.engine.getWorkspaceRoot())
        const total = res.restored.length + res.deleted.length
        if (total === 0) {
          return {
            handled: true,
            output: 'No file modifications found in the most recent snapshot.'
          }
        }

        const lines = [`Successfully reverted ${total} file modification(s):`]
        for (const f of res.restored) {
          lines.push(`- Restored: \`${f}\``)
        }
        for (const f of res.deleted) {
          lines.push(`- Removed created file: \`${f}\``)
        }
        return {
          handled: true,
          output: lines.join('\n')
        }
      }

      case '/mcp': {
        const manager = getMcpManager(this.engine.getToolRegistry())
        if (!manager) {
          return { handled: true, output: 'MCP is not initialized for this session.' }
        }
        const sub = rest.split(/\s+/).filter(Boolean)
        const action = sub[0]?.toLowerCase()
        if (action === 'connect' && sub[1]) {
          try {
            await manager.reconnectServer(sub[1])
            return { handled: true, output: `MCP server "${sub[1]}" connected.` }
          } catch (err: any) {
            return { handled: true, output: `MCP server "${sub[1]}" failed to connect: ${err?.message ?? err}` }
          }
        }
        if (action === 'disconnect' && sub[1]) {
          await manager.disconnectServer(sub[1])
          return { handled: true, output: `MCP server "${sub[1]}" disconnected.` }
        }
        const statuses = manager.getStatuses()
        const diagnostics = manager.getDiagnostics()
        if (statuses.length === 0 && diagnostics.length === 0) {
          return { handled: true, output: 'No MCP servers configured. Add servers via Settings → MCP Servers (.nexus/mcp.json or ~/.nexus/mcp.json).' }
        }
        const lines = statuses.map(
          (s) => `- ${s.name}: ${s.status} via ${s.type} (${s.scope})${s.toolCount ? `, ${s.toolCount} tools` : ''}${s.error ? ` — ${s.error}` : ''}`
        )
        for (const d of diagnostics) lines.push(`- config: ${d.error}`)
        return { handled: true, output: ['### MCP Servers', ...lines].join('\n') }
      }

      case '/skill': {
        const { skills, diagnostics } = discoverSkills(this.engine.getWorkspaceRoot(), { force: true })
        const parts = rest.split(/\s+/).filter(Boolean)
        if (parts.length === 0) {
          if (skills.length === 0) {
            return { handled: true, output: 'No skills discovered. Place skills under .agents/skills/<name>/SKILL.md (project) or ~/.agents/skills (user).' }
          }
          const lines = skills.map((s) => `- ${s.name}: ${s.description}${s.whenToUse ? ` - ${s.whenToUse}` : ''} (${s.scope})`)
          for (const d of diagnostics) lines.push(`- ${d.error}`)
          return { handled: true, output: ['### Available Skills', ...lines].join('\n') }
        }
        // /skill <name> [task] → 重写为"先加载该 skill"的普通 prompt（对齐 zcode buildManualSkillPrompt）
        const skillName = parts[0]
        const task = parts.slice(1).join(' ')
        const target = skills.find(
          (s) => s.name.toLowerCase() === skillName.toLowerCase()
        )
        if (!target) {
          const available = skills.map((s) => s.name).join(', ') || '(none discovered)'
          return { handled: true, output: `Unknown skill: "${skillName}". Available skills: ${available}` }
        }
        return {
          handled: false,
          rewrite: `First call the \`Skill\` tool with skill "${target.name}" to load its instructions, then follow them to complete the task${task ? `: ${task}` : '.'}`
        }
      }

      case '/help': {
        const custom = discoverCustomCommands(this.engine.getWorkspaceRoot())
        const lines = [
          '### Available Slash Commands',
          '- `/clear`: Clear conversation history and reset context.',
          '- `/memory`: Inspect active persistent memory index and saved items.',
          '- `/compact`: Manually compress earlier conversation turns into a compact summary.',
          '- `/undo`: Revert file modifications made during the most recent turn.',
          '- `/mcp [list|connect <name>|disconnect <name>]`: Inspect MCP server status and connections.',
          '- `/skill [name] [task]`: List skills, or load a skill before executing a task.'
        ]
        if (custom.commands.length > 0) {
          lines.push('', '### Custom Commands')
          for (const c of custom.commands) {
            lines.push(`- \`/${c.name}\`${c.argumentHint ? ` (${c.argumentHint})` : ''}: ${c.description}`)
          }
        }
        return {
          handled: true,
          output: lines.join('\n')
        }
      }

      default:
        return undefined
    }
  }
}

export { RESERVED_COMMAND_NAMES }
