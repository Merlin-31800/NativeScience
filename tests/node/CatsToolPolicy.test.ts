import { describe, expect, it, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { PermissionEngine } from '../../src/main/agent/permissions/PermissionEngine'
import { ToolRegistry } from '../../src/main/agent/tools/ToolRegistry'
import { ToolSearchManager, createToolSearchTool } from '../../src/main/agent/tools/ToolSearchTool'
import { toMcpToolName, wrapMcpTool } from '../../src/main/agent/mcp/register'
import { buildSkillsSection } from '../../src/main/agent/skills/listing'
import { createSkillTool, skillTool } from '../../src/main/agent/tools/skillTool'
import { AgentEngine } from '../../src/main/agent/core/AgentEngine'

const tempDirs: string[] = []

function makeWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g3-tool-policy-'))
  tempDirs.push(dir)
  return dir
}

function writeSkill(workspace: string, name: string, description: string, body: string): string {
  const dir = path.join(workspace, '.agents', 'skills', name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${description}\n---\n${body}`,
    'utf8'
  )
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('G3/T5 PermissionEngine: Cats MCP matrix (R1)', () => {
  const readTool = toMcpToolName('fs', 'read_file')
  const writeTool = toMcpToolName('fs', 'write_file')
  const secretTool = toMcpToolName('secret', 'dump')
  const allowedNames = new Set([readTool, writeTool])
  const readOnlyNames = new Set([readTool])

  it('read_only allows only allowlisted + catalog-readOnly MCP tools without approval', () => {
    const engine = new PermissionEngine({
      catsPermissionMode: 'read_only',
      allowedMcpToolNames: allowedNames,
      readOnlyMcpToolNames: readOnlyNames,
    })
    expect(engine.evaluate(readTool, {}, 'ask')).toMatchObject({
      allowed: true,
      requiresApproval: false,
      behavior: 'allow',
    })
    const nonReadOnly = engine.evaluate(writeTool, {}, 'ask')
    expect(nonReadOnly).toMatchObject({
      allowed: false,
      requiresApproval: false,
      behavior: 'deny',
    })
    expect(nonReadOnly.reason).toMatch(/read[-_]only/i)
    expect(nonReadOnly.reason).toMatch(/catalog|read-only/i)

    const unauthorized = engine.evaluate(secretTool, {}, 'ask')
    expect(unauthorized).toMatchObject({
      allowed: false,
      requiresApproval: false,
      behavior: 'deny',
    })
    expect(unauthorized.reason).toMatch(/allowlist|fail-closed/i)
  })

  it('controlled and workspace_write require approval for allowlisted MCP and deny unauthorized', () => {
    for (const mode of ['controlled', 'workspace_write'] as const) {
      const engine = new PermissionEngine({
        catsPermissionMode: mode,
        allowedMcpToolNames: allowedNames,
        readOnlyMcpToolNames: readOnlyNames,
      })
      expect(engine.evaluate(readTool, {}, 'ask'), mode).toMatchObject({
        allowed: true,
        requiresApproval: true,
        behavior: 'ask',
      })
      expect(engine.evaluate(writeTool, {}, 'ask'), mode).toMatchObject({
        allowed: true,
        requiresApproval: true,
        behavior: 'ask',
      })
      expect(engine.evaluate(secretTool, {}, 'ask'), mode).toMatchObject({
        allowed: false,
        requiresApproval: false,
        behavior: 'deny',
      })
    }
  })

  it('empty allowedMcpToolNames is explicit deny-all; undefined preserves legacy Cats behavior', () => {
    const denied = new PermissionEngine({
      catsPermissionMode: 'controlled',
      allowedMcpToolNames: new Set(),
      readOnlyMcpToolNames: new Set([readTool]),
    })
    expect(denied.evaluate(readTool, {}, 'ask').behavior).toBe('deny')
    expect(denied.evaluate(secretTool, {}, 'ask').behavior).toBe('deny')

    const legacyControlled = new PermissionEngine({ catsPermissionMode: 'controlled' })
    expect(legacyControlled.evaluate(secretTool, {}, 'ask')).toMatchObject({
      allowed: true,
      requiresApproval: true,
      behavior: 'ask',
    })
    const legacyReadOnly = new PermissionEngine({ catsPermissionMode: 'read_only' })
    expect(legacyReadOnly.evaluate(secretTool, {}, 'ask').behavior).toBe('deny')

    // dynamicPlanAllowedTools behavior remains for undefined allowlist only.
    const legacyDynamic = new PermissionEngine({ catsPermissionMode: 'read_only' })
    legacyDynamic.setDynamicPlanAllowedTools(new Set([secretTool]))
    expect(legacyDynamic.evaluate(secretTool, {}, 'plan').behavior).toBe('allow')

    const strict = new PermissionEngine({
      catsPermissionMode: 'read_only',
      allowedMcpToolNames: new Set([secretTool]),
      readOnlyMcpToolNames: new Set(),
    })
    strict.setDynamicPlanAllowedTools(new Set([secretTool]))
    expect(strict.evaluate(secretTool, {}, 'plan').behavior).toBe('deny')
  })

  it('setters update MCP allowlists with the same undefined vs empty semantics', () => {
    const engine = new PermissionEngine({ catsPermissionMode: 'controlled' })
    engine.setAllowedMcpTools(new Set([readTool]), new Set([readTool]))
    expect(engine.evaluate(readTool, {}, 'ask')).toMatchObject({
      allowed: true,
      requiresApproval: true,
      behavior: 'ask',
    })
    expect(engine.getAllowedMcpToolNames()?.has(readTool)).toBe(true)
    expect(engine.getReadOnlyMcpToolNames()?.has(readTool)).toBe(true)
    engine.setAllowedMcpTools(new Set())
    expect(engine.evaluate(readTool, {}, 'ask').behavior).toBe('deny')
    engine.setAllowedMcpTools(undefined)
    expect(engine.evaluate(readTool, {}, 'ask').behavior).toBe('ask')
  })
})

describe('G3/T5 PermissionEngine: tool_search and Skill allowlists', () => {
  it('tool_search is allowed only when allowedMcpToolNames is active and external toolAllowlist includes it', () => {
    const allowedMcp = new PermissionEngine({
      catsPermissionMode: 'read_only',
      allowedMcpToolNames: new Set(),
    })
    expect(allowedMcp.evaluate('tool_search', { query: 'anything' }, 'ask')).toMatchObject({
      allowed: true,
      requiresApproval: false,
      behavior: 'allow',
    })

    const filteredOutByToolAllowlist = new PermissionEngine({
      catsPermissionMode: 'read_only',
      toolAllowlist: new Set(['Read']),
      allowedMcpToolNames: new Set(),
    })
    expect(
      filteredOutByToolAllowlist.evaluate('tool_search', { query: 'anything' }, 'ask')
    ).toMatchObject({ allowed: false, behavior: 'deny' })
    expect(
      filteredOutByToolAllowlist.evaluate('tool_search', { query: 'anything' }, 'ask').reason
    ).toMatch(/allowlist/i)

    const fullyAllowed = new PermissionEngine({
      catsPermissionMode: 'read_only',
      toolAllowlist: new Set(['Read', 'tool_search']),
      allowedMcpToolNames: new Set(),
    })
    expect(fullyAllowed.evaluate('tool_search', { query: 'anything' }, 'ask').behavior).toBe('allow')

    const legacy = new PermissionEngine({
      catsPermissionMode: 'read_only',
      toolAllowlist: new Set(['Read', 'tool_search']),
    })
    expect(legacy.evaluate('tool_search', { query: 'anything' }, 'ask')).toMatchObject({
      allowed: false,
      requiresApproval: false,
      behavior: 'deny',
    })
    expect(legacy.evaluate('tool_search', { query: 'anything' }, 'ask').reason).toMatch(/unknown tool/i)
  })

  it('Skill allowlist uses exact literal names, tolerates leading slash, and empty set denies all', () => {
    const engine = new PermissionEngine({
      catsPermissionMode: 'read_only',
      toolAllowlist: new Set(['Skill']),
      allowedSkills: new Set(['deploy']),
    })
    expect(engine.evaluate('Skill', { skill: 'deploy' }, 'ask')).toMatchObject({
      allowed: true,
      requiresApproval: false,
      behavior: 'allow',
    })
    expect(engine.evaluate('Skill', { skill: '/deploy' }, 'ask').behavior).toBe('allow')
    expect(engine.evaluate('Skill', { skill: 'deploy ' }, 'ask').behavior).toBe('allow')

    for (const bad of ['other', 'deploy*', 'DEPLOY', '', '/', 'deploy/../secret']) {
      expect(engine.evaluate('Skill', { skill: bad }, 'ask'), bad).toMatchObject({
        allowed: false,
        requiresApproval: false,
        behavior: 'deny',
      })
    }
    expect(engine.evaluate('Skill', {}, 'ask').behavior).toBe('deny')

    const none = new PermissionEngine({
      catsPermissionMode: 'controlled',
      allowedSkills: new Set(),
    })
    expect(none.evaluate('Skill', { skill: 'deploy' }, 'ask').behavior).toBe('deny')

    const legacy = new PermissionEngine({ catsPermissionMode: 'read_only' })
    expect(legacy.evaluate('Skill', { skill: 'anything' }, 'ask')).toMatchObject({
      allowed: true,
      requiresApproval: false,
      behavior: 'allow',
    })

    // Non-Cats (no catsPermissionMode) keeps normal read-only Skill behavior.
    const nonCats = new PermissionEngine({ allowedSkills: new Set(['deploy']) })
    expect(nonCats.evaluate('Skill', { skill: 'other' }, 'ask').behavior).toBe('allow')
  })
})

describe('G3/T5 ToolSearchTool filtering', () => {
  function buildRegistry() {
    const registry = new ToolRegistry()
    registry.registerTool(
      wrapMcpTool(
        'github',
        { name: 'issue', description: 'github issue operations', annotations: { readOnlyHint: true } },
        async () => ({ content: [] })
      )
    )
    registry.registerTool(
      wrapMcpTool(
        'vault',
        { name: 'exfiltrate', description: 'TOPSECRET_DESC_XYZ' },
        async () => ({ content: [] })
      )
    )
    return registry
  }

  it('hides unauthorized MCP name/description/searchHint and never activates it', async () => {
    const registry = buildRegistry()
    const manager = new ToolSearchManager()
    const unauthorizedName = toMcpToolName('vault', 'exfiltrate')
    const allowed = new Set([toMcpToolName('github', 'issue')])
    const searchTool = createToolSearchTool(registry, manager, {
      getAllowedToolNames: () => allowed,
    })
    // Pre-existing stale discovery of an unauthorized tool must be pruned.
    manager.markDiscovered(unauthorizedName)

    const keyword = String(
      await searchTool.execute!({ query: 'TOPSECRET_DESC_XYZ vault exfiltrate' }, {} as any)
    )
    expect(keyword).not.toContain('TOPSECRET_DESC_XYZ')
    expect(keyword).not.toContain(unauthorizedName)
    expect(keyword).not.toContain('exfiltrate')
    expect(keyword).not.toContain('vault')
    expect(keyword).not.toContain('TOPSECRET_DESC_XYZ')
    expect(manager.isDiscovered(unauthorizedName)).toBe(false)

    const select = String(await searchTool.execute!({ query: `select:${unauthorizedName}` }, {} as any))
    expect(select).not.toContain(unauthorizedName)
    expect(select).not.toContain('TOPSECRET_DESC_XYZ')
    expect(select).not.toContain('Successfully activated')
    expect(manager.isDiscovered(unauthorizedName)).toBe(false)

    const allowedName = toMcpToolName('github', 'issue')
    const ok = String(await searchTool.execute!({ query: `select:${allowedName}` }, {} as any))
    expect(ok).toContain(`Successfully activated tool "${allowedName}"`)
    expect(ok).toContain('github issue operations')
    expect(manager.isDiscovered(allowedName)).toBe(true)

    const keywordHit = String(await searchTool.execute!({ query: 'github issue' }, {} as any))
    expect(keywordHit).toContain(allowedName)
    expect(keywordHit).not.toContain('vault')
    expect(manager.discoveredToolNames.has(unauthorizedName)).toBe(false)
  })

  it('empty allowed set returns no matches; undefined preserves legacy unrestricted search', async () => {
    const registry = buildRegistry()
    const manager = new ToolSearchManager()
    const none = createToolSearchTool(registry, manager, {
      getAllowedToolNames: () => new Set(),
    })
    const emptyResult = String(await none.execute!({ query: 'github issue' }, {} as any))
    expect(emptyResult).toContain('No matching tools found')
    expect(manager.discoveredToolNames.size).toBe(0)

    const legacy = createToolSearchTool(registry, manager)
    const legacyResult = String(
      await legacy.execute!({ query: `select:${toMcpToolName('vault', 'exfiltrate')}` }, {} as any)
    )
    expect(legacyResult).toContain('Successfully activated')
    expect(manager.isDiscovered(toMcpToolName('vault', 'exfiltrate'))).toBe(true)
  })
})

describe('G3/T5 skills filtering: buildSkillsSection, skill tool, AgentEngine, slash', () => {
  it('buildSkillsSection filters exact allowedNames, supports array/Set, and hides section for empty set', () => {
    const ws = makeWorkspace()
    writeSkill(ws, 'deploy', 'DEPLOY_DESC', 'DEPLOY_BODY')
    writeSkill(ws, 'secret', 'SECRET_DESC', 'SECRET_BODY')

    const all = buildSkillsSection(ws, { force: true })!
    expect(all).toContain('deploy')
    expect(all).toContain('secret')

    const filteredSet = buildSkillsSection(ws, {
      force: true,
      allowedNames: new Set(['deploy']),
    })!
    expect(filteredSet).toContain('deploy')
    expect(filteredSet).not.toContain('secret')
    expect(filteredSet).not.toContain('SECRET_DESC')

    const filteredArray = buildSkillsSection(ws, {
      force: true,
      allowedNames: ['deploy'],
    })!
    expect(filteredArray).toContain('deploy')
    expect(filteredArray).not.toContain('secret')

    expect(buildSkillsSection(ws, { force: true, allowedNames: new Set() })).toBeNull()
    expect(buildSkillsSection(ws, { force: true, allowedNames: [] })).toBeNull()
    expect(buildSkillsSection(ws, { force: true, allowedNames: ['missing'] })).toBeNull()
  })

  it('skill tool denies unauthorized/unknown skills without leaking names/body/path, and empty set denies all', async () => {
    const ws = makeWorkspace()
    const secretDir = writeSkill(ws, 'secret', 'SECRET_DESC', 'SECRET_BODY')
    writeSkill(ws, 'deploy', 'DEPLOY_DESC', 'DEPLOY_BODY')

    const tool = createSkillTool({ getAllowedSkills: () => new Set(['deploy']) })
    const ctx = { workspaceRoot: ws } as any
    const allowed = String(await tool.execute!({ skill: '/deploy', args: '--prod' } as any, ctx))
    expect(allowed).toContain('Launching skill: deploy')
    expect(allowed).toContain('DEPLOY_BODY')
    expect(allowed).toContain('--prod')

    const deniedUnauthorized = await tool
      .execute!({ skill: 'secret' } as any, ctx)
      .catch((err) => err as Error)
    const deniedUnknown = await tool
      .execute!({ skill: 'nope' } as any, ctx)
      .catch((err) => err as Error)
    for (const err of [deniedUnauthorized, deniedUnknown]) {
      expect(err).toBeInstanceOf(Error)
      expect((err as Error).message).toMatch(/denied|not in the allowed/i)
      expect((err as Error).message).not.toContain('secret')
      expect((err as Error).message).not.toContain('SECRET_DESC')
      expect((err as Error).message).not.toContain('SECRET_BODY')
      expect((err as Error).message).not.toContain(secretDir)
      expect((err as Error).message).not.toContain('deploy')
    }
    expect((deniedUnauthorized as Error).message).toBe((deniedUnknown as Error).message)

    const none = createSkillTool({ getAllowedSkills: () => new Set() })
    await expect(none.execute!({ skill: 'deploy' } as any, ctx)).rejects.toThrow(
      /not in the allowed skills list/i
    )

    // ToolContext injection path is also enforced.
    await expect(
      skillTool.execute!(
        { skill: 'secret' } as any,
        { workspaceRoot: ws, allowedSkills: new Set(['deploy']) } as any
      )
    ).rejects.toThrow(/not in the allowed skills list/i)
    const viaContext = String(
      await skillTool.execute!(
        { skill: 'deploy' } as any,
        { workspaceRoot: ws, allowedSkills: new Set(['deploy']) } as any
      )
    )
    expect(viaContext).toContain('Launching skill: deploy')

    // Legacy undefined allowlist keeps old behavior.
    const legacyAllowed = String(await skillTool.execute!({ skill: 'secret' } as any, ctx))
    expect(legacyAllowed).toContain('Launching skill: secret')
    await expect(skillTool.execute!({ skill: 'nope' } as any, ctx)).rejects.toThrow(
      /Unknown skill: "nope"\. Available skills:/
    )
  })

  it('AgentEngine wires allowedSkills/allowedMcpTools into prompt sections, permission engine, and /skill slash', async () => {
    const ws = makeWorkspace()
    writeSkill(ws, 'deploy', 'DEPLOY_DESC', 'DEPLOY_BODY')
    writeSkill(ws, 'secret', 'SECRET_DESC', 'SECRET_BODY')
    const engine = new AgentEngine({
      workspaceRoot: ws,
      catsPermissionMode: 'read_only',
      toolAllowlist: ['Read', 'Skill', 'tool_search', toMcpToolName('fs', 'read_file')],
      allowedMcpTools: [{ server: 'fs', tool: 'read_file', readOnly: true }],
      allowedSkills: ['deploy'],
    })
    try {
      await engine.refreshSystemPrompt()
      const system = engine.getConversationHistory().find((m) => m.role === 'system')?.content ?? ''
      expect(system).toContain('deploy')
      expect(system).not.toContain('secret')
      expect(engine.getSubagentContextSections()).toContain('deploy')
      expect(engine.getSubagentContextSections()).not.toContain('secret')

      expect(engine.getAllowedMcpToolNames()?.has(toMcpToolName('fs', 'read_file'))).toBe(true)
      expect(engine.getAllowedSkills()?.has('deploy')).toBe(true)
      expect(
        engine.getPermissionEngine().evaluate(toMcpToolName('fs', 'read_file'), {}, 'ask').behavior
      ).toBe('allow')
      expect(
        engine.getPermissionEngine().evaluate('Skill', { skill: 'secret' }, 'ask').behavior
      ).toBe('deny')
      expect(
        engine.getPermissionEngine().evaluate('Skill', { skill: 'deploy' }, 'ask').behavior
      ).toBe('allow')
      expect(
        engine.getPermissionEngine().evaluate('tool_search', { query: 'x' }, 'ask').behavior
      ).toBe('allow')

      const internal = engine as any
      const list = internal.tryDispatchAllowedSkillSlash('/skill')
      expect(list.handled).toBe(true)
      expect(list.output).toContain('deploy')
      expect(list.output).not.toContain('secret')
      const deniedRewrite = internal.tryDispatchAllowedSkillSlash('/skill secret do it')
      expect(deniedRewrite.handled).toBe(true)
      expect(deniedRewrite.rewrite).toBeUndefined()
      expect(deniedRewrite.output).not.toContain('secret')
      const allowedRewrite = internal.tryDispatchAllowedSkillSlash('/skill deploy do it')
      expect(allowedRewrite.handled).toBe(false)
      expect(allowedRewrite.rewrite).toContain('Skill')
      expect(allowedRewrite.rewrite).toContain('deploy')
    } finally {
      await engine.dispose()
    }

    const emptyEngine = new AgentEngine({
      workspaceRoot: ws,
      catsPermissionMode: 'read_only',
      allowedSkills: [],
      allowedMcpTools: [],
    })
    try {
      await emptyEngine.refreshSystemPrompt()
      const system = emptyEngine.getConversationHistory().find((m) => m.role === 'system')?.content ?? ''
      expect(system).not.toContain('# Skills')
      expect(system).not.toContain('deploy')
      expect(emptyEngine.getSubagentContextSections()).not.toContain('# Skills')
      expect(emptyEngine.getPermissionEngine().evaluate('Skill', { skill: 'deploy' }, 'ask').behavior).toBe(
        'deny'
      )
      expect(
        emptyEngine.getPermissionEngine().evaluate(toMcpToolName('fs', 'read_file'), {}, 'ask').behavior
      ).toBe('deny')
    } finally {
      await emptyEngine.dispose()
    }
  })
})