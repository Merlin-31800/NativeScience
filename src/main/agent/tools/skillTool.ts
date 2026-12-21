/**
 * R7 起 Skill 系统迁移到 src/main/agent/skills/（根阶梯发现、平铺 YAML 块标量
 * 解析、system prompt 渐进披露清单、SKILL_DIR 展开）。本文件保留为兼容
 * re-export（既有测试与外部导入路径不变）。
 */
export { skillTool } from '../skills'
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
