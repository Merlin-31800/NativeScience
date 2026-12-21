import * as fs from 'fs'
import * as path from 'path'
import { parseSkillFrontmatter } from './parse'
import { resolveSkillRoots, type SkillRoot } from './roots'

/**
 * R7 Skill 发现（对齐 zcode NodeSkillAdapter 核心语义）：
 * - 根阶梯扫描（每根一层子目录 + 根自身可为单 skill）
 * - 按路径去重共存；同名解析 first-wins（高优先级根优先）
 * - 校验：description 必填（有 frontmatter 时）且 ≤1024 字符；超长/缺失 → 丢弃并记诊断
 * - 快照缓存（TTL 10s）：Skill 工具调用与 system prompt 清单共享同一份发现结果
 */

export const MAX_SKILL_DESCRIPTION_CHARS = 1024
export const MAX_SKILL_BODY_BYTES = 100_000
export const SAFE_FRONTMATTER_KEYS = new Set(['name', 'description', 'when_to_use', 'whentouse', 'license', 'metadata'])

export interface SkillEntry {
  name: string
  dir: string
  file: string
  description: string
  whenToUse: string
  scope: SkillRoot['scope']
  source: SkillRoot['source']
  /** 所属根目录（排序/优先级判定用）。 */
  rootDir: string
  rootPriority: number
}

export interface SkillDiscoveryResult {
  skills: SkillEntry[]
  diagnostics: Array<{ root: string; error: string }>
}

const snapshotCache = new Map<string, { at: number; result: SkillDiscoveryResult }>()
const SNAPSHOT_TTL_MS = 10_000

export function discoverSkills(workspaceRoot: string, options?: { force?: boolean }): SkillDiscoveryResult {
  const cached = snapshotCache.get(workspaceRoot)
  if (!options?.force && cached && Date.now() - cached.at < SNAPSHOT_TTL_MS) {
    return cached.result
  }

  const diagnostics: SkillDiscoveryResult['diagnostics'] = []
  const byFile = new Map<string, SkillEntry>()

  const loadEntry = (skillFile: string, root: SkillRoot) => {
    let raw: string
    try {
      raw = fs.readFileSync(skillFile, 'utf-8')
    } catch (err: any) {
      diagnostics.push({ root: root.dir, error: `read ${skillFile}: ${err?.message ?? err}` })
      return
    }
    const { frontmatter, keys } = parseSkillFrontmatter(raw)
    const hasFrontmatter = keys.length > 0
    const dirName = path.basename(path.dirname(skillFile))
    const name = frontmatter.name || dirName
    const description = frontmatter.description ?? ''
    const whenToUse = frontmatter.when_to_use ?? frontmatter.whentouse ?? ''

    if (hasFrontmatter && !description) {
      diagnostics.push({ root: root.dir, error: `skill "${name}": missing "description" in frontmatter (dropped)` })
      return
    }
    if (description.length > MAX_SKILL_DESCRIPTION_CHARS) {
      diagnostics.push({
        root: root.dir,
        error: `skill "${name}": description exceeds ${MAX_SKILL_DESCRIPTION_CHARS} chars (dropped)`,
      })
      return
    }
    void SAFE_FRONTMATTER_KEYS
    byFile.set(path.resolve(skillFile), {
      name,
      dir: path.dirname(skillFile),
      file: path.resolve(skillFile),
      description,
      whenToUse,
      scope: root.scope,
      source: root.source,
      rootDir: root.dir,
      rootPriority: root.priority,
    })
  }

  for (const root of resolveSkillRoots(workspaceRoot)) {
    let stat: fs.Stats
    try {
      stat = fs.statSync(root.dir)
    } catch {
      continue
    }
    if (!stat.isDirectory()) continue
    // 根自身直接放置 SKILL.md（单 skill 根）
    if (fs.existsSync(path.join(root.dir, 'SKILL.md'))) {
      loadEntry(path.join(root.dir, 'SKILL.md'), root)
    }
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(root.dir, { withFileTypes: true })
    } catch (err: any) {
      diagnostics.push({ root: root.dir, error: String(err?.message ?? err) })
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const skillFile = path.join(root.dir, entry.name, 'SKILL.md')
      if (fs.existsSync(skillFile)) loadEntry(skillFile, root)
    }
  }

  // 按根优先级排序（priority 升序 → 同名解析 first-wins）
  const skills = [...byFile.values()].sort(
    (a, b) => a.rootPriority - b.rootPriority || a.name.localeCompare(b.name)
  )

  const result = { skills, diagnostics }
  snapshotCache.set(workspaceRoot, { at: Date.now(), result })
  return result
}

/** 按名称解析（大小写不敏感；frontmatter name 优先，目录名兜底）。 */
export function resolveSkillByName(skills: SkillEntry[], requested: string): SkillEntry | undefined {
  const clean = requested.replace(/^\//, '').trim().toLowerCase()
  return (
    skills.find((s) => s.name.toLowerCase() === clean) ||
    skills.find((s) => path.basename(s.dir).toLowerCase() === clean)
  )
}

/** 读取并展开 skill 正文：frontmatter 剥离、$ARGUMENTS/SKILL_DIR 展开、大小截断。 */
export function loadSkillBody(entry: SkillEntry, args?: string): { body: string; truncated: boolean } {
  const raw = fs.readFileSync(entry.file, 'utf-8')
  const { body } = parseSkillFrontmatter(raw)
  const baseDir = entry.dir
  let expanded = body
    .replace(/\$ARGUMENTS/g, args ?? '')
    .replace(/\$\{CLAUDE_SKILL_DIR\}/g, baseDir)
    .replace(/\$\{NEXUS_SKILL_DIR\}/g, baseDir)
  let truncated = false
  if (Buffer.byteLength(expanded, 'utf-8') > MAX_SKILL_BODY_BYTES) {
    expanded = Buffer.from(expanded, 'utf-8').subarray(0, MAX_SKILL_BODY_BYTES).toString('utf-8')
    truncated = true
  }
  return { body: expanded, truncated }
}
