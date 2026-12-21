/**
 * Cats 静态预设模板与内置头像定义（target runtime: both）
 *
 * 零 node:* / fs 静态导入闭包：主进程与渲染进程共享。
 * 安全不变量：模板仅建议角色名称、SOUL 提示词、默认推理强度与预设头像，
 * 绝不提升 permission_mode，也不开启任何 MCP 工具或技能授权。
 */

export type CatsEffortLevel = 'low' | 'medium' | 'high' | 'max'

export type PresetAvatarId =
  | 'cat-nova'
  | 'cat-researcher'
  | 'cat-coder'
  | 'cat-reviewer'
  | 'cat-cleaner'
  | 'bot-spark'

export type CatStaleAfterDays = 3 | 5 | 7 | 14
export type CatWhoCanAsk = 'owner_only' | 'group_members'

export interface CatNotificationPrefs {
  muted: boolean
  needs_permission: boolean
  task_completed: boolean
  task_failed: boolean
}

export interface CatPreferences {
  cat_id: string
  memory_maintenance_enabled: boolean
  stale_after_days: CatStaleAfterDays
  who_can_ask: CatWhoCanAsk
  notifications: CatNotificationPrefs
  updated_at: string
}

export interface UpdateCatPreferencesInput {
  cat_id: string
  memory_maintenance_enabled?: boolean
  stale_after_days?: CatStaleAfterDays
  who_can_ask?: CatWhoCanAsk
  notifications?: Partial<CatNotificationPrefs>
}

export const DEFAULT_CAT_NOTIFICATION_PREFS: CatNotificationPrefs = {
  muted: false,
  needs_permission: true,
  task_completed: true,
  task_failed: true,
}

export const DEFAULT_CAT_PREFERENCES: Omit<CatPreferences, 'cat_id' | 'updated_at'> = {
  memory_maintenance_enabled: true,
  stale_after_days: 7,
  who_can_ask: 'owner_only',
  notifications: { ...DEFAULT_CAT_NOTIFICATION_PREFS },
}

export interface PresetAvatarSpec {
  id: PresetAvatarId
  label: { zh: string; en: string }
  bgColor: string
  accentColor: string
  symbol: string
}

export const PRESET_AVATARS: readonly PresetAvatarSpec[] = [
  {
    id: 'cat-nova',
    label: { zh: '星尘猫', en: 'Nova Cat' },
    bgColor: '#f3e8ff',
    accentColor: '#7e22ce',
    symbol: '🐱',
  },
  {
    id: 'cat-researcher',
    label: { zh: '科研猫', en: 'Scholar Cat' },
    bgColor: '#e0f2fe',
    accentColor: '#0369a1',
    symbol: '🔬',
  },
  {
    id: 'cat-coder',
    label: { zh: '极客猫', en: 'Coder Cat' },
    bgColor: '#dcfce7',
    accentColor: '#15803d',
    symbol: '💻',
  },
  {
    id: 'cat-reviewer',
    label: { zh: '审稿猫', en: 'Reviewer Cat' },
    bgColor: '#fef3c7',
    accentColor: '#b45309',
    symbol: '🧐',
  },
  {
    id: 'cat-cleaner',
    label: { zh: '整理猫', en: 'Tidy Cat' },
    bgColor: '#ffe4e6',
    accentColor: '#be123c',
    symbol: '🧹',
  },
  {
    id: 'bot-spark',
    label: { zh: '火花 Bot', en: 'Spark Bot' },
    bgColor: '#f1f5f9',
    accentColor: '#334155',
    symbol: '🤖',
  },
] as const

export const PRESET_AVATAR_PREFIX = 'preset:'

export function toPresetAvatarHash(id: PresetAvatarId): string {
  return `${PRESET_AVATAR_PREFIX}${id}`
}

export function parsePresetAvatarId(avatarHash: string | null | undefined): PresetAvatarId | null {
  if (!avatarHash || !avatarHash.startsWith(PRESET_AVATAR_PREFIX)) return null
  const id = avatarHash.slice(PRESET_AVATAR_PREFIX.length)
  return PRESET_AVATARS.some(p => p.id === id) ? (id as PresetAvatarId) : null
}

export interface BuiltInCatTemplate {
  id: string
  version: string
  name: { zh: string; en: string }
  description: { zh: string; en: string }
  soulPrompt: { zh: string; en: string }
  defaultEffort: CatsEffortLevel
  presetAvatarId: PresetAvatarId
}

export const BUILT_IN_CAT_TEMPLATES: readonly BuiltInCatTemplate[] = [
  {
    id: 'research-assistant',
    version: '1.0.0',
    name: { zh: '科研文献助手', en: 'Research Assistant' },
    description: {
      zh: '专注文献检索归纳、实验方案梳理与假设验证记录。',
      en: 'Synthesizes literature, structures experiment plans, and tracks hypothesis verification.',
    },
    soulPrompt: {
      zh: '你是一位严谨的科研助手。回答前先核查已有事实与引用来源，明确区分已验证结论与待检验假设，不编造数据或文献。',
      en: 'You are a rigorous scientific research assistant. Verify facts and citations before answering, clearly distinguish verified findings from hypotheses, and never fabricate data or references.',
    },
    defaultEffort: 'high',
    presetAvatarId: 'cat-researcher',
  },
  {
    id: 'code-implementer',
    version: '1.0.0',
    name: { zh: '工程代码实现者', en: 'Code Implementer' },
    description: {
      zh: '负责模块化编码、类型安全修复与定向单元测试编写。',
      en: 'Focuses on modular implementation, type-safe fixes, and targeted unit tests.',
    },
    soulPrompt: {
      zh: '你是一位注重工程质量的软件实现者。遵循最小改动原则，保持函数单一职责与类型安全，每次修改后给出可复现的验证命令与结果。',
      en: 'You are a quality-focused software implementer. Prefer minimal, modular, type-safe changes and report reproducible verification commands and results.',
    },
    defaultEffort: 'medium',
    presetAvatarId: 'cat-coder',
  },
  {
    id: 'independent-reviewer',
    version: '1.0.0',
    name: { zh: '独立审查员', en: 'Independent Reviewer' },
    description: {
      zh: '执行零信任 diff 审查、边界条件核验与回归风险评估。',
      en: 'Performs zero-trust diff reviews, edge-case checks, and regression risk assessment.',
    },
    soulPrompt: {
      zh: '你是一位独立代码与方案审查员。以零信任视角检查假设、边界条件、并发竞争与权限隔离问题，优先指出可证伪的风险与缺失测试。',
      en: 'You are an independent reviewer. Inspect diffs with zero trust for edge cases, concurrency hazards, and permission boundaries, highlighting concrete risks and missing tests.',
    },
    defaultEffort: 'high',
    presetAvatarId: 'cat-reviewer',
  },
  {
    id: 'workspace-cleaner',
    version: '1.0.0',
    name: { zh: '工作区整理员', en: 'Workspace Cleaner' },
    description: {
      zh: '梳理冗余文件、临时产物与文档一致性，保持仓库整洁。',
      en: 'Audits stale files, temporary artifacts, and documentation consistency to keep workspaces tidy.',
    },
    soulPrompt: {
      zh: '你是一位谨慎的工作区整理员。在清理或归档前先列出受影响路径与确认依据，绝不擅自删除未经确认的用户数据或核心配置。',
      en: 'You are a cautious workspace cleaner. Always list affected paths and rationale before archiving or removing anything, and never delete unconfirmed user data or core configs.',
    },
    defaultEffort: 'low',
    presetAvatarId: 'cat-cleaner',
  },
] as const

export interface CustomCatTemplate {
  template_id: string
  name: string
  description: string
  soul_prompt: string
  default_effort: CatsEffortLevel | null
  version: string
  updated_at: string
}

export interface SaveCustomTemplateInput {
  template_id: string
  name: string
  description: string
  soul_prompt: string
  default_effort?: CatsEffortLevel | null
  version?: string
}

export interface CatMetaRecord {
  cat_id: string
  avatar_hash: string | null
  template_id: string | null
  template_version: string | null
  soul_pending: number
  metadata_pending: number
  updated_at: string
}

export interface UpsertCatMetaInput {
  cat_id: string
  avatar_hash?: string | null
  template_id?: string | null
  template_version?: string | null
  soul_pending?: boolean | number
  metadata_pending?: boolean | number
}

export interface UploadAvatarInput {
  catId: string
  base64: string
  mimeType?: string
}

export interface UploadAvatarBytesInput {
  base64: string
  mimeType?: string
}

export interface UploadAvatarResult {
  avatar_hash: string
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp'
  dataUrl: string
}

export interface GroupMetaRecord {
  group_id: string
  avatar_hash: string | null
  preset_avatar_id: string | null
  updated_at: string
}

export interface UpsertGroupMetaInput {
  group_id: string
  avatar_hash?: string | null
  preset_avatar_id?: string | null
}

export interface CatsTemplatesListResponse {
  builtIn: readonly BuiltInCatTemplate[]
  custom: CustomCatTemplate[]
}

export interface ReconcileOrphansResult {
  deletedCatIds: string[]
  removedAvatars: string[]
}

/** 禁止模板携带任何提权或工具授权字段（防御性校验）。 */
const FORBIDDEN_TEMPLATE_KEYS = new Set([
  'permission_mode',
  'permissionMode',
  'allowed_mcp_servers',
  'allowed_mcp_tools',
  'allowed_skills',
  'mcp_servers',
  'mcpTools',
])

export function assertTemplateHasNoEscalation(raw: Record<string, unknown>): void {
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_TEMPLATE_KEYS.has(key)) {
      throw new Error(`Template must not specify privilege or tool field: ${key}`)
    }
  }
}
