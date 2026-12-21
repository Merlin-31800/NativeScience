import { describe, expect, test, beforeEach } from 'bun:test'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  parseSkillFrontmatter,
  resolveSkillRoots,
  discoverSkills,
  resolveSkillByName,
  loadSkillBody,
  buildSkillsSection,
  skillTool,
  SKILL_LISTING_DESC_LIMIT,
} from '../src/main/agent/skills'

let workspace: string

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-r7-skill-'))
})

function writeSkill(root: string, name: string, frontmatter: string, body = 'do the thing') {
  const dir = path.join(root, name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\n${frontmatter}\n---\n${body}`)
  return dir
}

describe('R7 — frontmatter 解析（平铺 YAML + 块标量）', () => {
  test('折叠块 description: > 多行合并为单行', () => {
    const raw = [
      '---',
      'name: folded',
      'description: >',
      '  This skill does everything you need:',
      '  search, summarize, and report.',
      'when_to_use: use for research tasks',
      '---',
      'body here',
    ].join('\n')
    const { frontmatter, body } = parseSkillFrontmatter(raw)
    expect(frontmatter.name).toBe('folded')
    expect(frontmatter.description).toBe('This skill does everything you need: search, summarize, and report.')
    expect(frontmatter.when_to_use).toBe('use for research tasks')
    expect(body).toBe('body here')
  })

  test('字面块 | 保留换行；strip 修饰符去尾换行', () => {
    const raw = '---\nname: lit\ndescription: |-\n  line1\n  line2\n---\nbody'
    const { frontmatter } = parseSkillFrontmatter(raw)
    expect(frontmatter.description).toBe('line1\nline2')
  })

  test('引号剥离、无 frontmatter、CRLF 容忍', () => {
    const quoted = parseSkillFrontmatter('---\nname: "quoted skill"\ndescription: \'d\'\n---\nb')
    expect(quoted.frontmatter.name).toBe('quoted skill')
    expect(quoted.frontmatter.description).toBe('d')

    const none = parseSkillFrontmatter('just a body')
    expect(none.frontmatter).toEqual({})
    expect(none.body).toBe('just a body')

    const crlf = parseSkillFrontmatter('---\r\nname: crlf\r\ndescription: d\r\n---\r\nbody')
    expect(crlf.frontmatter.name).toBe('crlf')
  })
})

describe('R7 — Skill 根阶梯与去重', () => {
  test('近处项目根优先：workspace 本级 .agents 优先于 git root 级与 .claude', () => {
    const gitRoot = path.join(workspace, 'repo')
    const ws = path.join(gitRoot, 'sub', 'ws')
    fs.mkdirSync(path.join(gitRoot, '.git'), { recursive: true })
    writeSkill(path.join(ws, '.agents', 'skills'), 'shared', 'name: shared\ndescription: nearest wins')
    writeSkill(path.join(gitRoot, '.agents', 'skills'), 'shared', 'name: shared\ndescription: root level')
    writeSkill(path.join(ws, '.claude', 'skills'), 'legacy', 'name: legacy\ndescription: claude compat')
    writeSkill(path.join(gitRoot, '.agents', 'skills'), 'rootonly', 'name: rootonly\ndescription: only at root')

    const roots = resolveSkillRoots(ws)
    const agentsRoots = roots.filter((r) => r.source === 'agents').map((r) => r.dir)
    expect(agentsRoots[0]).toBe(path.join(ws, '.agents', 'skills'))

    const { skills } = discoverSkills(ws)
    const shared = resolveSkillByName(skills, 'shared')!
    expect(shared.description).toBe('nearest wins')
    expect(resolveSkillByName(skills, 'rootonly')).toBeDefined()
    expect(resolveSkillByName(skills, 'legacy')).toBeDefined()
    // 同名共存（按路径去重，解析 first-wins）
    expect(skills.filter((s) => s.name === 'shared').length).toBe(2)
  })

  test('校验：缺 description（有 frontmatter）与超长 description → 丢弃并诊断', () => {
    const root = path.join(workspace, '.agents', 'skills')
    writeSkill(root, 'nodesc', 'name: nodesc')
    writeSkill(root, 'toolong', `name: toolong\ndescription: ${'x'.repeat(1100)}`)
    writeSkill(root, 'good', 'name: good\ndescription: fine')
    const { skills, diagnostics } = discoverSkills(workspace)
    expect(skills.map((s) => s.name)).toEqual(['good'])
    expect(diagnostics.length).toBe(2)
    expect(diagnostics.some((d) => d.error.includes('nodesc'))).toBe(true)
    expect(diagnostics.some((d) => d.error.includes('toolong'))).toBe(true)
  })

  test('无 frontmatter 的 skill 仍可发现（目录名兜底）', () => {
    const dir = path.join(workspace, '.agents', 'skills', 'bare')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'SKILL.md'), 'just instructions')
    const { skills } = discoverSkills(workspace)
    expect(skills[0].name).toBe('bare')
  })
})

describe('R7 — 渐进披露清单（system prompt 段落）', () => {
  test('无 skill → null；有 skill → name+desc+when_to_use 且描述截断 250', () => {
    expect(buildSkillsSection(workspace)).toBeNull()
    const root = path.join(workspace, '.agents', 'skills')
    writeSkill(root, 'commit', `name: commit\ndescription: ${'c'.repeat(400)}\nwhen_to_use: user asks to commit`)
    const section = buildSkillsSection(workspace, { force: true })!
    expect(section).toContain('# Skills')
    expect(section).toContain('- commit:')
    expect(section).toContain('user asks to commit')
    expect(section.length).toBeLessThan(600)
    expect(section.includes('c'.repeat(300))).toBe(false)
    void SKILL_LISTING_DESC_LIMIT
  })

  test('超总预算 → 降级为 names-only', () => {
    const root = path.join(workspace, '.agents', 'skills')
    for (let i = 0; i < 120; i++) {
      writeSkill(root, `skill-${i}`, `name: skill-${i}\ndescription: ${'d'.repeat(250)}`)
    }
    const section = buildSkillsSection(workspace, { force: true })!
    expect(section).toContain('- skill-0')
    expect(section).not.toContain(`- skill-1: ${'d'.repeat(50)}`)
  })
})

describe('R7 — Skill 工具（加载与展开）', () => {
  test('$ARGUMENTS + SKILL_DIR 展开 + Base directory 行', async () => {
    const dir = writeSkill(
      workspace + path.sep + '.agents' + path.sep + 'skills',
      'deploy',
      'name: deploy\ndescription: deploy the app',
      'Run deploy from \${NEXUS_SKILL_DIR}/scripts with $ARGUMENTS and \${CLAUDE_SKILL_DIR} alias.'
    )
    const result = await skillTool.execute!({ skill: 'deploy', args: '--prod' } as any, { workspaceRoot: workspace } as any)
    expect(String(result)).toContain('Launching skill: deploy')
    expect(String(result)).toContain('--prod')
    expect(String(result)).toContain(dir)
    expect(String(result)).toContain(`Base directory for this skill: ${dir}`)
    expect(String(result)).not.toContain('$ARGUMENTS')
    expect(String(result)).not.toContain('${NEXUS_SKILL_DIR}')
  })

  test('loadSkillBody 超过 100k 截断标记', () => {
    const dir = writeSkill(workspace, '.agents/skills/big', 'name: big\ndescription: big skill', 'x'.repeat(150_000))
    void dir
    const skillDir = path.join(workspace, '.agents', 'skills', 'big')
    const { body, truncated } = loadSkillBody(
      { name: 'big', dir: skillDir, file: path.join(skillDir, 'SKILL.md'), description: '', whenToUse: '', scope: 'project', source: 'agents', rootDir: '', rootPriority: 0 },
      undefined
    )
    expect(truncated).toBe(true)
    expect(Buffer.byteLength(body, 'utf-8')).toBeLessThanOrEqual(100_010)
  })
})
