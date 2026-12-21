import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'

/**
 * Agent role = Codex agent_type (契约-子代理系统R9 §5.1).
 * Built-in roles mirror the legacy SubagentType trio; user roles come from
 * `.nexus/agents/*.md` (project) and `~/.nexus/agents/*.md` (user) — YAML
 * frontmatter + markdown body as developer instructions (nexus-ecosystem
 * convention; deliberate deviation from Codex's TOML role files).
 */
export interface AgentRoleConfig {
  name: string
  description: string
  /** Locked model for agents spawned with this role (wins over spawn args). */
  model?: string
  reasoningEffort?: string
  maxTurns?: number
  /** Subtractive tool policy: names removed from the parent toolset. */
  tools?: { deny: string[] }
  /** Markdown body of the role file (or built-in instructions). */
  developerInstructions?: string
  builtin?: boolean
}

/** Nexus structural depth-1 guard: agents never see the multi-agent surface. */
export const SUBAGENT_EXCLUDED_TOOLS: ReadonlySet<string> = new Set([
  'Agent',
  'spawn_agent',
  'send_message',
  'wait_agent',
  'interrupt_agent',
  'close_agent',
  'list_agents',
  'BackgroundTaskCreate',
  'BackgroundTaskList',
  'BackgroundTaskOutput',
  'BackgroundTaskStop',
  'CronCreate',
  'CronList',
  'CronDelete',
  'CronUpdate',
  // 1:1 cc:子会话禁用 todo/task 工具——任务清单是主会话的进度面板,子代理各自维护会互相覆盖
  'TodoWrite',
  'TodoRead',
  'TaskCreate',
  'TaskGet',
  'TaskUpdate',
  'TaskList',
])

/** Coordination tools are excluded from legacy depth-1 children, but exposed
 * to Codex V2 children through the shared manager. */
export const SUBAGENT_COORDINATION_TOOLS: ReadonlySet<string> = new Set([
  'Agent', 'spawn_agent', 'send_message', 'wait_agent', 'interrupt_agent', 'close_agent', 'list_agents',
])

const EXPLORE_INSTRUCTIONS = `You are an expert codebase exploration subagent.
Your mission is to thoroughly navigate, grep, find, and inspect files to answer queries.

CRITICAL CONSTRAINT: READ-ONLY EXPLORATION
You strictly have read-only inspection tools. You cannot write or mutate files.
Gather all relevant context and deliver a clear, concise final summary of your findings.`

const PLAN_INSTRUCTIONS = `You are a software architect and implementation planning subagent.
Your mission is to analyze codebase requirements and produce a structured Implementation Plan.
Review existing code patterns, list dependencies, edge cases, and step-by-step verification milestones.`

const GENERAL_INSTRUCTIONS = `You are an autonomous subagent executing a dedicated task.
Focus exclusively on the delegated instructions and provide a complete summary of your results.`

/** Codex role.rs built_in::configs() — static, cached, user definitions win. */
const BUILT_IN_ROLES: Record<string, AgentRoleConfig> = {
  general: {
    name: 'general',
    description:
      'General-purpose agent with the full parent toolset (minus multi-agent and background-task tools). Use for dedicated subtasks.',
    developerInstructions: GENERAL_INSTRUCTIONS,
    builtin: true,
  },
  explore: {
    name: 'explore',
    description:
      'Fast read-only codebase exploration agent. Use for specific, well-scoped codebase questions; it cannot mutate files.',
    developerInstructions: EXPLORE_INSTRUCTIONS,
    builtin: true,
  },
  plan: {
    name: 'plan',
    description:
      'Architecture and implementation-planning agent. Read-only; produces a structured implementation plan.',
    developerInstructions: PLAN_INSTRUCTIONS,
    builtin: true,
  },
}

/** Legacy SubagentType → built-in role name (back-compat for `Agent` tool). */
export const LEGACY_SUBAGENT_TYPE_TO_ROLE: Record<string, string> = {
  Explore: 'explore',
  Plan: 'plan',
  General: 'general',
}

export interface RoleLoadResult {
  roles: Map<string, AgentRoleConfig>
  warnings: string[]
}

/**
 * Minimal YAML frontmatter parser covering the role-file subset: flat
 * `key: value` scalars, one-level nesting (`tools:` + `deny:`), block scalars
 * (`>` / `|`), comments, and `- item` lists. Anything it cannot interpret is
 * reported through `warnings` — security-relevant fields (the deny list) must
 * never be dropped silently (契约-子代理系统R9 §5.1, "unrecognized must warn").
 */
function parseFrontmatter(raw: string): { data: Record<string, unknown>; body: string; warnings: string[]; chainedDeny: boolean } | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw.replace(/^\uFEFF/, ''))
  if (!match) return null
  const data: Record<string, unknown> = {}
  const warnings: string[] = []
  const lines = match[1].split(/\r?\n/)
  let listKey: string | undefined // dotted path owning subsequent `- item` lines
  let bareKeyIndent = -1 // indent of the bare key that opened listKey
  let toolsIndent = -1 // indent of the `tools:` root, for child detection
  // True only when `tools.deny` was created by a real nested `tools:` block
  // (chained or spatial-domain route) — the single canonical format. A literal
  // top-level `tools.deny:` key does NOT set it (收敛轮: one spelling).
  let chainedDeny = false
  let blockKey: string | undefined // key collecting an indented block scalar
  let blockStyle: '>' | '|' | undefined
  let blockLines: string[] = []
  let blockDiscard = false // true when the block belongs to a rejected key
  let blockKeyIndent = 0 // indent of the key that opened the block

  const flushBlock = () => {
    if (blockKey === undefined) return
    if (blockDiscard) {
      blockKey = undefined
      blockStyle = undefined
      blockLines = []
      blockDiscard = false
      return
    }
    if (blockStyle === '|') {
      data[blockKey] = blockLines.join('\n').trim()
    } else {
      // Folded style: single newlines become spaces; blank lines separate
      // paragraphs (YAML `>` semantics).
      const paragraphs: string[] = []
      let current: string[] = []
      for (const l of blockLines) {
        if (l === '') {
          paragraphs.push(current.join(' '))
          current = []
        } else {
          current.push(l)
        }
      }
      paragraphs.push(current.join(' '))
      data[blockKey] = paragraphs.filter((p) => p !== '' || paragraphs.length === 1).join('\n\n').trim()
    }
    blockKey = undefined
    blockStyle = undefined
    blockLines = []
    blockDiscard = false
  }

  for (const line of lines) {
    if (blockKey !== undefined) {
      // Blank lines inside a block scalar are buffered (paragraph breaks); a
      // non-blank line at or above the opening key's indent terminates the
      // block (YAML block content must be indented deeper than its key).
      const indentOfLine = /^\s*/.exec(line)![0].length
      if (line.trim() === '' || indentOfLine > blockKeyIndent) {
        blockLines.push(line.trim())
        continue
      }
      flushBlock()
    } else if (line.trim() === '' || /^\s*#/.test(line)) {
      // Blank lines and comments never reset list ownership — a comment or
      // blank line inside a list block is legal YAML and must not drop the
      // remaining items.
      continue
    }
    const listMatch = /^\s*-\s+(.*)$/.exec(line)
    if (listMatch) {
      if (!listKey) {
        warnings.push(`list item '${listMatch[1].trim()}' ignored — no owning key`)
        continue
      }
      const existing = data[listKey]
      const item = listMatch[1].trim()
      // A list item only extends a list (or starts one); never overwrites a
      // scalar value that was set on the same key.
      if (Array.isArray(existing) || existing === undefined) {
        data[listKey] = Array.isArray(existing) ? [...existing, item] : [item]
      }
      continue
    }
    const kv = /^(\s*)([A-Za-z_][A-Za-z0-9_.-]*):\s*(.*)$/.exec(line)
    if (kv) {
      const indent = kv[1].length
      const key = kv[2]
      const value = kv[3].trim()
      if (value === '') {
        // Bare key: a potential parent of a nested block (`tools:` followed by
        // an indented `deny:`) or a list opener. One nesting level under tools
        // is supported; anything deeper or unrecognized is reported, not
        // silently ignored. Spatial domain rule: any bare key indented deeper
        // than the `tools:` root belongs to the tools block, whatever listKey
        // currently holds — so unknown keys can never smuggle nested values
        // (e.g. a block-scalar model) out to top level.
        const chained = indent > bareKeyIndent && listKey && data[listKey] === undefined
        let nextKey: string
        if (chained) {
          nextKey = `${listKey}.${key}`
          if (listKey === 'tools' && key !== 'deny') {
            warnings.push(`unrecognized key '${key}' under tools — only 'deny' is supported, ignored`)
          }
          if (nextKey === 'tools.deny') chainedDeny = true
        } else if (toolsIndent >= 0 && indent > toolsIndent) {
          nextKey = `tools.${key}`
          if (key !== 'deny') {
            warnings.push(`unrecognized key '${key}' under tools — only 'deny' is supported, ignored`)
          }
          if (key === 'deny') chainedDeny = true
        } else {
          nextKey = key
        }
        if (nextKey.startsWith('tools.') && nextKey.split('.').length > 2) {
          warnings.push(`unrecognized nesting '${nextKey}' under tools — only tools.deny is supported, ignored`)
        }
        if (nextKey === 'tools') toolsIndent = indent
        listKey = nextKey
        bareKeyIndent = indent
        continue
      }
      // Inside the tools block, block scalars are never valid (deny needs a
      // '- name' list) — reject loudly instead of swallowing subsequent keys
      // as prose, which would silently drop the deny list.
      const inToolsBlock = listKey !== undefined && listKey.startsWith('tools') && indent > Math.max(toolsIndent, 0)
      if (value === '>' || value === '|' || value === '>-' || value === '|-') {
        if (inToolsBlock) {
          warnings.push(
            key === 'deny'
              ? "block scalar for tools.deny is not supported — use a '- name' list, ignored"
              : `unrecognized key '${key}' under tools — only 'deny' is supported, ignored`
          )
          // Consume the block's indented content so it cannot leak as stray
          // lines and break the list ownership of a later deny:.
          blockKey = key
          blockKeyIndent = indent
          blockStyle = value.startsWith('>') ? '>' : '|'
          blockDiscard = true
          listKey = 'tools'
          continue
        }
        listKey = undefined
        blockKey = key
        blockKeyIndent = indent
        blockStyle = value.startsWith('>') ? '>' : '|'
        continue
      }
      // An indented `key: value` line inside the tools block: only `deny` has
      // value semantics (routed to tools.deny, where non-list values warn);
      // any other key is rejected loudly instead of leaking to top-level.
      if (inToolsBlock) {
        if (key === 'deny') {
          data['tools.deny'] = unquote(value)
          listKey = 'tools'
        } else {
          warnings.push(`unrecognized key '${key}' under tools — only 'deny' is supported, ignored`)
          listKey = 'tools' // stay in the tools block: a later deny: may still chain
        }
        continue
      }
      listKey = undefined
      if (indent > 0) {
        warnings.push(`indented key '${key}' outside any block — treated as top-level`)
      }
      data[key] = unquote(value)
    } else {
      warnings.push(`unrecognized frontmatter line ignored: '${line.trim().slice(0, 60)}'`)
      listKey = undefined
    }
  }
  flushBlock()
  return { data, body: match[2], warnings, chainedDeny }
}

function unquote(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
  ) {
    return value.slice(1, -1)
  }
  return value
}

/** Clean one list item: quoted items are literal; bare items lose trailing
 * ` # comment` tails. The result must still pass strict tool-name validation
 * upstream — quoted strings containing `#` are therefore preserved intact. */
function cleanListItem(raw: string): string {
  const s = raw.trim()
  const quote = s[0]
  if (quote === '"' || quote === "'") {
    // Quoted item: content is everything inside the closing quote; any
    // trailing text (e.g. ` # comment`) outside the quotes is discarded.
    const close = s.indexOf(quote, 1)
    if (close > 0) return s.slice(1, close)
    return s // unbalanced — strict validation will warn
  }
  return s.replace(/\s+#.*$/, '').trim()
}

/** Parse one user role file. Invalid pieces are skipped fail-closed with a
 * warning; an unusable role (no description) is rejected entirely. */
export function parseAgentRoleFile(
  fileName: string,
  raw: string
): { role?: AgentRoleConfig; warnings: string[] } {
  const warnings: string[] = []
  const parsed = parseFrontmatter(raw)
  if (!parsed) {
    return { warnings: [`${fileName}: missing frontmatter block (--- ... ---)`] }
  }
  const { data, body } = parsed
  warnings.push(...parsed.warnings.map((w) => `${fileName}: ${w}`))
  const description = typeof data.description === 'string' ? data.description.trim() : ''
  if (!description) {
    return { warnings: [`${fileName}: frontmatter requires a non-empty description`] }
  }
  if (data.name !== undefined && typeof data.name !== 'string') {
    warnings.push(`${fileName}: ignoring non-string name (${JSON.stringify(data.name)})`)
  }
  if (typeof data.name === 'string' && (/^[[{]/.test(data.name.trim()) || /[\]}]$/.test(data.name.trim()))) {
    warnings.push(`${fileName}: ignoring non-scalar name value (${data.name.trim()})`)
  }
  const name =
    typeof data.name === 'string' &&
    data.name.trim() &&
    !/^[[{]/.test(data.name.trim()) &&
    !/[\]}]$/.test(data.name.trim())
      ? data.name.trim()
      : fileName.replace(/\.md$/i, '')
  const role: AgentRoleConfig = {
    name,
    description,
    developerInstructions: body.trim() || undefined,
  }
  if (data.model !== undefined && typeof data.model !== 'string') {
    warnings.push(`${fileName}: ignoring non-string model (${JSON.stringify(data.model)})`)
  }
  if (typeof data.model === 'string' && (/^[[{]/.test(data.model.trim()) || /[\]}]$/.test(data.model.trim()))) {
    warnings.push(`${fileName}: ignoring non-scalar model value (${data.model.trim()})`)
  } else if (typeof data.model === 'string' && data.model.trim()) {
    role.model = data.model.trim()
  }
  if (data.reasoning_effort !== undefined && typeof data.reasoning_effort !== 'string') {
    warnings.push(`${fileName}: ignoring non-string reasoning_effort (${JSON.stringify(data.reasoning_effort)})`)
  } else if (typeof data.reasoning_effort === 'string' && data.reasoning_effort.trim()) {
    role.reasoningEffort = data.reasoning_effort.trim()
  }

  const rawMaxTurns = data.maxTurns
  let maxTurns: number | undefined
  if (typeof rawMaxTurns === 'number' && Number.isInteger(rawMaxTurns) && rawMaxTurns > 0) {
    maxTurns = rawMaxTurns
  } else if (
    typeof rawMaxTurns === 'string' &&
    /^\d+$/.test(rawMaxTurns.trim()) &&
    parseInt(rawMaxTurns.trim(), 10) > 0
  ) {
    maxTurns = parseInt(rawMaxTurns.trim(), 10)
  } else if (rawMaxTurns !== undefined) {
    warnings.push(`${fileName}: ignoring invalid maxTurns (${JSON.stringify(rawMaxTurns)}); expected a positive integer`)
  }
  if (maxTurns !== undefined) role.maxTurns = maxTurns

  // Tool policy — single canonical format (收敛轮): a nested `tools:` block
  // with a `deny:` list of `- name` items. List items are cleaned (quotes
  // stripped, trailing comments removed) and must be plain tool names —
  // anything else warns instead of silently failing to match a real tool
  // name. Every other shape (flat '- name' shorthand under tools, literal
  // dotted `tools.deny:` key, inline values) warns and is NOT applied: one
  // spelling, no equivalence matrix (supersedes round-2/6 union semantics).
  const deny: string[] = []
  const pushAll = (value: unknown, label: string) => {
    if (!Array.isArray(value)) return
    for (const rawItem of value) {
      if (typeof rawItem !== 'string') continue
      const cleaned = cleanListItem(rawItem)
      if (/^[A-Za-z0-9_.-]+$/.test(cleaned)) {
        deny.push(cleaned)
      } else {
        warnings.push(
          `${fileName}: unrecognized ${label} entry '${rawItem.trim()}' — not applied`
        )
      }
    }
  }
  const rawDeny = data['tools.deny']
  if (Array.isArray(rawDeny) && parsed.chainedDeny) {
    pushAll(rawDeny, 'tools.deny')
  } else if (rawDeny !== undefined) {
    // Non-array values (inline flows/scalars) and a literal dotted
    // `tools.deny:` key with a list both land here — rejected loudly.
    warnings.push(
      `${fileName}: unrecognized tools.deny value (${JSON.stringify(rawDeny)}); use a nested 'tools:' block with a 'deny:' '- name' list — it was NOT applied`
    )
  }
  if (Array.isArray(data.tools)) {
    warnings.push(
      `${fileName}: flat '- name' list under tools is not applied — nest a 'deny:' list under 'tools:' (single canonical format)`
    )
  }
  if (deny.length > 0) {
    role.tools = { deny }
  }
  if (typeof data.tools === 'string' && data.tools.trim().startsWith('{')) {
    warnings.push(
      `${fileName}: inline tools map is not supported; use a 'tools:' block with a 'deny:' list`
    )
  } else if (data.tools !== undefined && !Array.isArray(data.tools)) {
    warnings.push(
      `${fileName}: unrecognized tools value (${JSON.stringify(data.tools)}); expected a nested 'deny:' list — no tools were denied`
    )
  }
  if (data.deny !== undefined) {
    warnings.push(
      `${fileName}: found a top-level 'deny' entry (${JSON.stringify(data.deny)}); nest it under 'tools:' with a 'deny:' list — it was NOT applied`
    )
  }
  return { role, warnings }
}

function collectRoleFiles(dir: string): string[] {
  try {
    if (!fs.existsSync(dir)) return []
    return fs
      .readdirSync(dir)
      .filter((f) => f.toLowerCase().endsWith('.md'))
      .sort()
  } catch {
    return []
  }
}

/**
 * Load all agent roles: project `.nexus/agents` first (wins), then user
 * `~/.nexus/agents`, both overriding built-ins by name (Codex resolve_role_config).
 * `homeDir` is a test seam for the user scope (defaults to os.homedir()).
 */
export function loadAgentRoles(workspaceRoot: string, homeDir: string = os.homedir()): RoleLoadResult {
  const roles = new Map<string, AgentRoleConfig>()
  const warnings: string[] = []
  const dirs = [
    { dir: path.join(workspaceRoot, '.nexus', 'agents'), label: 'project' },
    { dir: path.join(homeDir, '.nexus', 'agents'), label: 'user' },
  ]
  for (const { dir, label } of dirs) {
    for (const file of collectRoleFiles(dir)) {
      const full = path.join(dir, file)
      try {
        const raw = fs.readFileSync(full, 'utf-8')
        const { role, warnings: fileWarnings } = parseAgentRoleFile(file, raw)
        warnings.push(...fileWarnings)
        if (role && !roles.has(role.name)) {
          roles.set(role.name, role) // first (project) wins on duplicates
        }
      } catch (err) {
        warnings.push(`${label}:${file}: unreadable (${err instanceof Error ? err.message : String(err)})`)
      }
    }
  }
  for (const [name, role] of Object.entries(BUILT_IN_ROLES)) {
    if (!roles.has(name)) roles.set(name, role)
  }
  return { roles, warnings }
}

/** Built-in roles only (legacy SubagentEngine constructor path). */
export function loadBuiltInRolesOnly(): Map<string, AgentRoleConfig> {
  const roles = new Map<string, AgentRoleConfig>()
  for (const [name, role] of Object.entries(BUILT_IN_ROLES)) roles.set(name, role)
  return roles
}

/** Resolve a role by agent_type: user-defined → built-in; undefined when unknown. */
export function resolveRole(roles: Map<string, AgentRoleConfig>, agentType: string): AgentRoleConfig | undefined {
  return roles.get(agentType)
}

/** Codex spawn_tool_spec::build — "Available roles:" listing, user-defined first. */
export function buildSpawnRolesDescription(roles: Map<string, AgentRoleConfig>): string {
  const format = (role: AgentRoleConfig) => `- \`${role.name}\`: ${role.description}`
  const userDefined: string[] = []
  const builtIn: string[] = []
  for (const role of roles.values()) {
    (role.builtin ? builtIn : userDefined).push(format(role))
  }
  return `Available roles:\n${[...userDefined, ...builtIn].join('\n')}`
}

/** Fork identity hint (1:1 with Codex history.rs:434 semantics): copied parent
 * history must not be mistaken for the child's own authorization.
 */
export const FORK_IDENTITY_HINT =
  'You are now a newly spawned child agent. The preceding conversation is inherited parent context. Follow your own role, identity, and task below; earlier identities, tasks, and action-specific approvals belong to your ancestors. Inherited tool calls are historical records; live tool sessions and process handles are not inherited. Report your result to your parent.'
