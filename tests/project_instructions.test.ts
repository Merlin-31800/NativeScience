import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import {
  ProjectInstructions,
  readInstructionFileBounded,
  MAX_CLAUDE_MD_BYTES,
  MAX_INSTRUCTION_BYTES
} from '../src/main/agent/memory/ProjectInstructions'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'

describe('ProjectInstructions Discovery', () => {
  let tempDir: string
  let prevConfigDir: string | undefined

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-instructions-test-'))
    // 隔离 user 层(~/.nexus)查找，保证断言确定性
    prevConfigDir = process.env.NEXUS_CONFIG_DIR
    process.env.NEXUS_CONFIG_DIR = path.join(tempDir, 'config')
  })

  afterEach(() => {
    if (prevConfigDir === undefined) delete process.env.NEXUS_CONFIG_DIR
    else process.env.NEXUS_CONFIG_DIR = prevConfigDir
    try {
      fs.rmSync(tempDir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  })

  it('should return empty string if no instruction files exist', async () => {
    const instructions = new ProjectInstructions(tempDir)
    const prompt = await instructions.loadInstructionsPrompt()
    expect(prompt).toBe('')
  })

  it('should detect NEXUS.md and inject into prompt', async () => {
    const filePath = path.join(tempDir, 'NEXUS.md')
    fs.writeFileSync(filePath, '# Nexus Custom Guidelines\n- Rule 1: Always check types\n- Rule 2: Run tests', 'utf-8')

    const instructions = new ProjectInstructions(tempDir)
    const prompt = await instructions.loadInstructionsPrompt()
    expect(prompt).toContain('# Project Instructions (from NEXUS.md)')
    expect(prompt).toContain('Rule 1: Always check types')
  })

  it('should detect AGENTS.md if NEXUS.md does not exist', async () => {
    const filePath = path.join(tempDir, 'AGENTS.md')
    fs.writeFileSync(filePath, '# Agent Rules\n- Use evidence driven engineering', 'utf-8')

    const instructions = new ProjectInstructions(tempDir)
    const prompt = await instructions.loadInstructionsPrompt()
    expect(prompt).toContain('# Project Instructions (from AGENTS.md)')
    expect(prompt).toContain('Use evidence driven engineering')
  })

  it('should detect CLAUDE.md if neither NEXUS.md nor AGENTS.md exist', async () => {
    const filePath = path.join(tempDir, 'CLAUDE.md')
    fs.writeFileSync(filePath, '# Claude Guidelines\n- Build using bun test', 'utf-8')

    const instructions = new ProjectInstructions(tempDir)
    const prompt = await instructions.loadInstructionsPrompt()
    expect(prompt).toContain('# Project Instructions (from CLAUDE.md)')
    expect(prompt).toContain('Build using bun test')
  })

  it('should merge project instructions with local instructions (.local.md) if present', async () => {
    fs.writeFileSync(path.join(tempDir, 'NEXUS.md'), 'Team instruction: keep code clean', 'utf-8')
    fs.writeFileSync(path.join(tempDir, 'NEXUS.local.md'), 'Personal instruction: use dark mode theme test', 'utf-8')

    const instructions = new ProjectInstructions(tempDir)
    const prompt = await instructions.loadInstructionsPrompt()
    expect(prompt).toContain('Team instruction: keep code clean')
    expect(prompt).toContain('Personal instruction: use dark mode theme test')
  })

  // CM-2.2（Claude Code 对齐）：原始文件 4 MiB 上限 + 注入侧 32KB 截断
  it('reads at most 4 MiB of an oversized instruction file and warns', async () => {
    const big = path.join(tempDir, 'NEXUS.md')
    fs.writeFileSync(
      big,
      'HEAD-MARKER\n' + 'A'.repeat(MAX_CLAUDE_MD_BYTES) + '\nTAIL-MARKER',
      'utf-8'
    )

    const read = readInstructionFileBounded(big)
    expect(read?.oversize).toBe(true)
    expect(read?.content.startsWith('HEAD-MARKER')).toBe(true)
    expect(read?.content).not.toContain('TAIL-MARKER')
    expect(Buffer.byteLength(read!.content, 'utf-8')).toBeLessThanOrEqual(MAX_CLAUDE_MD_BYTES)

    const prompt = await new ProjectInstructions(tempDir).loadInstructionsPrompt()
    expect(prompt).toContain(`exceeds ${MAX_CLAUDE_MD_BYTES} bytes`)
  })

  it('does not flag a normal-size instruction file as oversize', async () => {
    const filePath = path.join(tempDir, 'NEXUS.md')
    fs.writeFileSync(filePath, '# Small\n- keep it tight', 'utf-8')

    const read = readInstructionFileBounded(filePath)
    expect(read?.oversize).toBe(false)

    const prompt = await new ProjectInstructions(tempDir).loadInstructionsPrompt()
    expect(prompt).not.toContain('exceeds')
    expect(prompt).not.toContain('truncated to 32KB')
  })

  it('truncates the injected instructions to the 32KB injection cap', async () => {
    fs.writeFileSync(
      path.join(tempDir, 'NEXUS.md'),
      'X'.repeat(MAX_INSTRUCTION_BYTES + 1024),
      'utf-8'
    )

    const prompt = await new ProjectInstructions(tempDir).loadInstructionsPrompt()
    expect(prompt).toContain('truncated to 32KB')
    // 注入正文不超过 32KB + 包装文本
    expect(Buffer.byteLength(prompt, 'utf-8')).toBeLessThan(MAX_INSTRUCTION_BYTES + 512)
  })

  it('caps the injected instructions by BYTES (not chars) for multi-byte content', async () => {
    // 32768 个 '中' = 98,304 UTF-8 字节，远超 32KB
    fs.writeFileSync(path.join(tempDir, 'NEXUS.md'), '中'.repeat(MAX_INSTRUCTION_BYTES), 'utf-8')

    const prompt = await new ProjectInstructions(tempDir).loadInstructionsPrompt()
    expect(prompt).toContain('truncated to 32KB')
    expect(Buffer.byteLength(prompt, 'utf-8')).toBeLessThan(MAX_INSTRUCTION_BYTES + 512)
    // 不得在多字节字符中间切断（不产生替换字符）
    expect(prompt).not.toContain('\uFFFD')
  })
})
