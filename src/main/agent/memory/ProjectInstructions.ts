import * as fs from 'fs'
import {
  CANDIDATE_INSTRUCTION_FILES,
  MAX_CLAUDE_MD_BYTES,
  MAX_INSTRUCTION_BYTES,
  MAX_ONDEMAND_FILE_CHARS,
  MAX_ONDEMAND_FILE_CHARS_LARGE,
  readInstructionFileBounded,
  truncateToUtf8Bytes,
  type BoundedInstructionRead
} from './instructionFiles'
import { InstructionResolver, type ResolvedInstruction } from './InstructionResolver'

// 常量与有界读取保留在此处的再导出，维持既有导入路径（测试与调用方）。
export {
  CANDIDATE_INSTRUCTION_FILES,
  MAX_CLAUDE_MD_BYTES,
  MAX_INSTRUCTION_BYTES,
  MAX_ONDEMAND_FILE_CHARS,
  MAX_ONDEMAND_FILE_CHARS_LARGE,
  readInstructionFileBounded
}
export type { BoundedInstructionRead }

export interface ProjectInstructionsOptions {
  /** user 层目录（默认 `~/.nexus`）。 */
  configDir?: string
  /** managed 层目录（默认 `NEXUS_MANAGED_INSTRUCTIONS`）。 */
  managedDir?: string
  /** 排除 glob（默认 `NEXUS_CLAUDE_MD_EXCLUDES`）。 */
  excludes?: string[]
  /** 1M 上下文窗口模型 → 按需文件上限放宽。 */
  largeContext?: boolean
}

function levelTitle(level: ResolvedInstruction['level']): string {
  switch (level) {
    case 'managed':
      return 'Managed'
    case 'user':
      return 'User'
    case 'project':
      return 'Project'
    case 'local':
      return 'Developer Local Preferences'
    case 'rules':
      return 'Rules'
  }
}

export class ProjectInstructions {
  private workspaceRoot: string
  private options: ProjectInstructionsOptions

  constructor(workspaceRoot: string, options: ProjectInstructionsOptions = {}) {
    this.workspaceRoot = workspaceRoot
    this.options = options
  }

  /**
   * Discovers and loads project instructions across the managed/user/project/local
   * hierarchy (CM-2.3, Claude Code alignment), expands `@import` directives, and
   * applies the injection cap. Legacy single-file projects produce the same output
   * shape as before.
   */
  public async loadInstructionsPrompt(): Promise<string> {
    if (!this.workspaceRoot || !fs.existsSync(this.workspaceRoot)) {
      return ''
    }

    const resolver = new InstructionResolver({
      workspaceRoot: this.workspaceRoot,
      configDir: this.options.configDir,
      managedDir: this.options.managedDir,
      excludes: this.options.excludes,
      largeContext: this.options.largeContext
    })
    const resolved = resolver.resolve()
    if (resolved.length === 0) {
      return ''
    }

    const primary = resolved[0]
    const blocks: string[] = [primary.content]
    for (const item of resolved.slice(1)) {
      blocks.push(`## ${levelTitle(item.level)} (${item.name})\n${item.content}`)
    }

    let merged = blocks.join('\n\n')

    const warnings: string[] = []
    if (resolved.some((item) => item.oversize)) {
      warnings.push(`> WARNING: instruction file exceeds ${MAX_CLAUDE_MD_BYTES} bytes; only the first ${MAX_CLAUDE_MD_BYTES} bytes were read.`)
    }
    if (Buffer.byteLength(merged, 'utf-8') > MAX_INSTRUCTION_BYTES) {
      merged = truncateToUtf8Bytes(merged, MAX_INSTRUCTION_BYTES)
      warnings.push('> WARNING: Project instructions truncated to 32KB.')
    }

    return [
      `# Project Instructions (from ${primary.name})`,
      'The following project-specific guidelines were discovered in the repository:',
      '',
      merged,
      ...warnings,
      ''
    ].join('\n')
  }
}
