import { describe, expect, test, beforeEach } from 'bun:test'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  discoverCustomCommands,
  splitCommandArguments,
  expandCommandPrompt,
  commandRoots,
} from '../src/main/agent/commands/customCommands'
import { SlashCommandDispatcher } from '../src/main/agent/commands/SlashCommandDispatcher'
import { ToolRegistry } from '../src/main/agent/tools/ToolRegistry'

let workspace: string

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-r7-cmd-'))
})

function writeCommand(root: string, rel: string, content: string) {
  const file = path.join(root, rel)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

/** 最小 engine 桩：/skill 与自定义命令只需 workspaceRoot + toolRegistry。 */
function makeEngine(ws: string) {
  return {
    getWorkspaceRoot: () => ws,
    getToolRegistry: () => new ToolRegistry(),
  } as any
}

describe('R7 — 自定义命令发现', () => {
  test('项目 .agents/commands + .nexus/commands；嵌套路径 / → :；frontmatter 解析', () => {
    writeCommand(
      path.join(workspace, '.agents', 'commands'),
      'deploy.md',
      '---\ndescription: deploy the stack\nargument-hint: <env>\nallowed-tools: Bash, Read\n---\nRun $ARGUMENTS now.'
    )
    writeCommand(
      path.join(workspace, '.nexus', 'commands'),
      'frontend/component.md',
      '---\ndescription: scaffold a component\n---\nCreate component.'
    )
    const { commands, diagnostics } = discoverCustomCommands(workspace)
    expect(commands.map((c) => c.name).sort()).toEqual(['deploy', 'frontend:component'])
    const deploy = commands.find((c) => c.name === 'deploy')!
    expect(deploy.argumentHint).toBe('<env>')
    expect(deploy.allowedTools).toEqual(['Bash', 'Read'])
    expect(diagnostics.length).toBe(0)
  })

  test('同名 first-wins（.agents 优先于 .nexus）+ 保留名被拒 + 非法名被拒', () => {
    writeCommand(path.join(workspace, '.agents', 'commands'), 'dup.md', '---\ndescription: agents wins\n---\nA')
    writeCommand(path.join(workspace, '.nexus', 'commands'), 'dup.md', '---\ndescription: nexus loses\n---\nB')
    writeCommand(path.join(workspace, '.agents', 'commands'), 'clear.md', '---\ndescription: try to override builtin\n---\nC')
    writeCommand(path.join(workspace, '.agents', 'commands'), 'Bad Name!.md', '---\ndescription: invalid\n---\nD')
    const { commands, diagnostics } = discoverCustomCommands(workspace)
    expect(commands.length).toBe(1)
    expect(commands[0].description).toBe('agents wins')
    expect(diagnostics.some((d) => d.error.includes('clear'))).toBe(true)
    expect(diagnostics.some((d) => d.error.includes('invalid name'))).toBe(true)
  })

  test('缺 description（无正文首行可用）→ 丢弃并诊断；正文首行可兜底', () => {
    writeCommand(path.join(workspace, '.agents', 'commands'), 'noDesc.md', '---\nargument-hint: x\n---\n\n')
    writeCommand(path.join(workspace, '.agents', 'commands'), 'firstLine.md', 'Just use the first line as description.\nBody.')
    const { commands, diagnostics } = discoverCustomCommands(workspace)
    expect(commands.map((c) => c.name)).toEqual(['firstline'])
    expect(commands[0].description).toBe('Just use the first line as description.')
    expect(diagnostics.some((d) => d.error.includes('nodesc'))).toBe(true)
  })

  test('commandRoots 走 git root（近者优先，.agents 先于 .nexus）', () => {
    const gitRoot = path.join(workspace, 'repo')
    const ws = path.join(gitRoot, 'sub')
    fs.mkdirSync(path.join(gitRoot, '.git'), { recursive: true })
    const roots = commandRoots(ws)
    expect(roots[0].dir).toBe(path.join(ws, '.agents', 'commands'))
    expect(roots[1].dir).toBe(path.join(ws, '.nexus', 'commands'))
    expect(roots.some((r) => r.dir === path.join(gitRoot, '.agents', 'commands'))).toBe(true)
    // 用户根在最末
    const lastTwo = roots.slice(-2).map((r) => r.scope)
    expect(lastTwo).toEqual(['user', 'user'])
  })
})

describe('R7 — 命令模板展开', () => {
  test('splitCommandArguments：引号包裹与反斜杠转义', () => {
    expect(splitCommandArguments('a "b c" \'d e\' f\\ g')).toEqual(['a', 'b c', 'd e', 'f g'])
    expect(splitCommandArguments('')).toEqual([])
  })

  test('$ARGUMENTS / $1..$N 替换；无占位符但有 args → 追加 User arguments 段', () => {
    const base = { name: 'x', description: 'd', body: '', source: 'project', file: 'x.md' }
    // $ARGUMENTS = 原始整串
    const whole = expandCommandPrompt({ ...base, body: 'Deploy $ARGUMENTS.' }, 'prod --dry-run')
    expect(whole.prompt).toContain('Deploy prod --dry-run.')
    // 位置参数 = shell 风格分词后的 $1..$N
    const positional = expandCommandPrompt({ ...base, body: 'Ship $1 to $2.' }, '"v1.2" prod')
    expect(positional.prompt).toContain('Ship v1.2 to prod.')
    expect(positional.prompt).toContain('Run custom command /x')

    const noPlaceholder = expandCommandPrompt({ ...base, body: 'Do the thing.' }, 'extra input')
    expect(noPlaceholder.prompt).toContain('User arguments:\nextra input')
  })
})

describe('R7 — SlashCommandDispatcher（/skill 与自定义命令）', () => {
  test('/skill 裸命令列出技能；/skill <name> [task] 重写为 Skill 工具调用 prompt', async () => {
    const skillDir = path.join(workspace, '.agents', 'skills', 'review')
    fs.mkdirSync(skillDir, { recursive: true })
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: review\ndescription: review the diff\n---\nReview it.')

    const dispatcher = new SlashCommandDispatcher(makeEngine(workspace))
    const list = await dispatcher.dispatch('/skill')
    expect(list.handled).toBe(true)
    expect(list.output).toContain('review')

    const rewritten = await dispatcher.dispatch('/skill review the latest PR')
    expect(rewritten.handled).toBe(false)
    expect(rewritten.rewrite).toContain('First call the `Skill` tool')
    expect(rewritten.rewrite).toContain('review')
    expect(rewritten.rewrite).toContain('the latest PR')

    const unknown = await dispatcher.dispatch('/skill nope')
    expect(unknown.handled).toBe(true)
    expect(unknown.output).toContain('Unknown skill')
  })

  test('自定义命令分发：rewrite + allowedTools 透传；未知名回落 LLM', async () => {
    writeCommand(
      path.join(workspace, '.agents', 'commands'),
      'ship.md',
      '---\ndescription: ship it\nallowed-tools: Bash, Read\n---\nShip $ARGUMENTS.'
    )
    const dispatcher = new SlashCommandDispatcher(makeEngine(workspace))
    const custom = await dispatcher.dispatch('/ship v1.2')
    expect(custom.handled).toBe(false)
    expect(custom.rewrite).toContain('Ship v1.2.')
    expect(custom.allowedTools).toEqual(['Bash', 'Read'])

    const fallback = await dispatcher.dispatch('/totally-unknown')
    expect(fallback.handled).toBe(false)
    expect(fallback.rewrite).toBeUndefined()
  })

  test('/mcp 无管理器时优雅提示', async () => {
    const dispatcher = new SlashCommandDispatcher(makeEngine(workspace))
    const result = await dispatcher.dispatch('/mcp')
    expect(result.handled).toBe(true)
    expect(result.output).toContain('not initialized')
  })
})
