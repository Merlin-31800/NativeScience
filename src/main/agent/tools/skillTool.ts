/**
 * R7 起 Skill 系统迁移到 src/main/agent/skills/（根阶梯发现、平铺 YAML 块标量
 * 解析、system prompt 渐进披露清单、SKILL_DIR 展开）。
 *
 * G3 (T5): 本文件除了保留向后兼容的 `skillTool`/工具函数导出外，提供
 * `createSkillTool({ getAllowedSkills })` 工厂，按精确字面白名单校验
 * `found.name` 后才加载正文；未授权/未知技能一律返回同一泛化 denied 错误，
 * 不回显未授权技能名称、描述、正文或目录。未配置白名单时保持旧行为。
 */
import type { AgentTool } from './ToolRegistry'
import {
  skillTool as baseSkillTool,
  discoverSkills,
  resolveSkillByName,
  loadSkillBody,
} from '../skills'

export {
  discoverSkills,
  resolveSkillByName,
  loadSkillBody,
  buildSkillsSection,
  resolveSkillRoots,
  parseSkillFrontmatter,
  MAX_SKILL_DESCRIPTION_CHARS,
  MAX_SKILL_BODY_BYTES,
} from '../skills'

export interface CreateSkillToolOptions {
  /** Returns the allowed skill names (exact literal match); undefined keeps legacy behavior. */
  getAllowedSkills?: () => ReadonlySet<string> | undefined
}

const SKILL_ACCESS_DENIED_MESSAGE =
  'Skill access denied: the requested skill is not in the allowed skills list.'

export function createSkillTool(options?: CreateSkillToolOptions): AgentTool {
  return {
    ...baseSkillTool,
    execute: async (
      rawArgs: { skill: string; args?: string },
      context: Parameters<NonNullable<AgentTool['execute']>>[1]
    ) => {
      const closureAllowed = options?.getAllowedSkills?.()
      const allowed =
        closureAllowed !== undefined
          ? closureAllowed
          : (context as { allowedSkills?: ReadonlySet<string> } | undefined)?.allowedSkills
      if (allowed === undefined) {
        // 旧路径（未配置 allowedSkills）：行为完全不变。
        return baseSkillTool.execute!(rawArgs, context)
      }

      const requested =
        typeof rawArgs?.skill === 'string' ? rawArgs.skill.trim() : ''
      // 强制刷新：用户刚安装的 skill 应立即可解析/可列出（TTL 缓存仅供 system prompt 清单）
      const { skills } = discoverSkills(context.workspaceRoot, { force: true })
      const found = requested ? resolveSkillByName(skills, requested) : undefined
      if (!found || !allowed.has(found.name)) {
        // 未知与未授权统一错误，避免区分探测；绝不进入 loadSkillBody。
        throw new Error(SKILL_ACCESS_DENIED_MESSAGE)
      }

      const { body, truncated } = loadSkillBody(found, rawArgs.args)
      return [
        `Launching skill: ${found.name}`,
        body,
        rawArgs.args ? `\n---\nSkill args: ${rawArgs.args}` : '',
        `\nBase directory for this skill: ${found.dir}`,
        truncated ? '\n(skill body truncated at 100000 bytes)' : '',
      ]
        .filter(Boolean)
        .join('\n')
    },
  }
}

export const skillTool: AgentTool = createSkillTool()