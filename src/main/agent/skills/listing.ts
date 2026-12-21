import { discoverSkills, type SkillEntry } from './discovery'

/**
 * R7 Skill 渐进披露（对齐 zcode buildSkillsSection）：
 * system prompt 只注入 name+description（+when_to_use）元数据清单——
 * 描述截断 250 字符、总预算 20k、超预算降级为 names-only；
 * 完整指令体在 Skill 工具调用时才进入上下文。
 */

export const SKILL_LISTING_DESC_LIMIT = 250
export const SKILL_LISTING_BUDGET = 20_000

function truncate(text: string, max: number): string {
  return text.length > max ? text.slice(0, max - 1) + '…' : text
}

function formatEntry(skill: SkillEntry, withDescription: boolean): string {
  if (!withDescription) return `- ${skill.name}`
  let line = `- ${skill.name}: ${truncate(skill.description, SKILL_LISTING_DESC_LIMIT)}`
  if (skill.whenToUse) line += ` - ${truncate(skill.whenToUse, SKILL_LISTING_DESC_LIMIT)}`
  return line
}

/**
 * 构建 system prompt 的 Skills 段落；无 skill 返回 null（完全不注入，
 * 避免空段落污染缓存前缀）。
 * G3 (T5): `allowedNames` 存在时只列出精确字面匹配的技能（空集合直接返回 null），
 * undefined 保持旧行为（列出全部已发现技能）。
 */
export function buildSkillsSection(
  workspaceRoot: string,
  options?: { force?: boolean; allowedNames?: ReadonlySet<string> | readonly string[] }
): string | null {
  const { allowedNames, ...discoveryOptions } = options ?? {}
  const allowedSet =
    allowedNames === undefined
      ? undefined
      : Array.isArray(allowedNames)
        ? new Set(allowedNames as readonly string[])
        : (allowedNames as ReadonlySet<string>)
  if (allowedSet && allowedSet.size === 0) return null

  const discovered = discoverSkills(workspaceRoot, discoveryOptions).skills
  const skills = allowedSet
    ? discovered.filter((skill) => allowedSet.has(skill.name))
    : discovered
  if (skills.length === 0) return null

  const header =
    'The following skills are available for use with the Skill tool. ' +
    'When a skill matches the user\'s task, invoke the Skill tool with its name ' +
    'BEFORE generating any other response about the task (blocking requirement). ' +
    'Users may also invoke them as "/<skill-name>".'

  const full = [header, '', ...skills.map((s) => formatEntry(s, true))]
  if (full.join('\n').length <= SKILL_LISTING_BUDGET) {
    return ['# Skills', ...full].join('\n')
  }
  // 超预算降级：names-only（对齐 zcode 降级策略）
  return ['# Skills', header, '', ...skills.map((s) => formatEntry(s, false))].join('\n')
}
