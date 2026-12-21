import { z } from 'zod'
import { AgentTool } from '../tools/ToolRegistry'
import { discoverSkills, loadSkillBody, resolveSkillByName } from './discovery'

/**
 * R7 Skill 工具（对齐 zcode skillHandler，inline 模式）：
 * - 名称解析走根阶梯快照（项目 .agents/.claude 走 git root + 用户 home）
 * - 正文加载：frontmatter 剥离、$ARGUMENTS/${CLAUDE_SKILL_DIR}/${NEXUS_SKILL_DIR} 展开、
 *   100k 截断，并附 "Base directory" 行
 * - 可用清单注入 system prompt（见 listing.ts），工具描述指向该清单
 */
export const skillTool: AgentTool = {
  name: 'Skill',
  aliases: ['skill'],
  description:
    'Launch a named skill by reading its SKILL.md instructions into context. ' +
    'Available skills are listed in the system prompt ("# Skills" section). ' +
    'Call this BEFORE generating any other response when a skill matches the task. ' +
    'The user may also invoke a skill as "/<skill-name>".',
  searchHint: 'skill launch slash command workflow instructions',
  isReadOnly: () => true,
  maxResultSizeChars: 50_000,
  parameters: z.object({
    skill: z.string().describe('The skill name from the "# Skills" listing (leading "/" is tolerated)'),
    args: z.string().optional().describe('Optional arguments passed to the skill ($ARGUMENTS placeholder)'),
  }),
  execute: async ({ skill, args }: { skill: string; args?: string }, context) => {
    // 强制刷新：用户刚安装的 skill 应立即可解析/可列出（TTL 缓存仅供 system prompt 清单）
    const { skills } = discoverSkills(context.workspaceRoot, { force: true })
    const found = resolveSkillByName(skills, skill)

    if (!found) {
      const available = skills.map((s) => s.name).join(', ') || '(none discovered)'
      throw new Error(`Unknown skill: "${skill.replace(/^\//, '')}". Available skills: ${available}`)
    }

    const { body, truncated } = loadSkillBody(found, args)

    return [
      `Launching skill: ${found.name}`,
      body,
      args ? `\n---\nSkill args: ${args}` : '',
      `\nBase directory for this skill: ${found.dir}`,
      truncated ? '\n(skill body truncated at 100000 bytes)' : '',
    ]
      .filter(Boolean)
      .join('\n')
  },
}
