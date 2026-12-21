import { describe, expect, it } from 'vitest'
import { evaluateCatsMcpPolicy, type CatsMcpPolicyMeta } from '../../src/shared/catsMcpPolicy'
import { PermissionEngine } from '../../src/main/agent/permissions/PermissionEngine'
import { CatsPermissionPolicy } from '../../src/main/cats/CatsPermissionPolicy'

const MODES = ['read_only', 'controlled', 'workspace_write'] as const
const TOOL = 'mcp__demo__write'

const META_CASES: Array<{ name: string; meta: CatsMcpPolicyMeta | undefined }> = [
  { name: 'readOnlyHint=true', meta: { readOnlyHint: true } },
  { name: 'readOnly fallback', meta: { readOnly: true } },
  { name: 'explicit non-destructive', meta: { readOnlyHint: false, destructiveHint: false } },
  { name: 'destructive', meta: { readOnlyHint: false, destructiveHint: true } },
  { name: 'empty annotations', meta: {} },
  { name: 'missing annotations', meta: undefined },
]

function behaviorOfDecision(decision: ReturnType<CatsPermissionPolicy['evaluateMcp']>) {
  if (decision.allowed) return 'allow'
  if (decision.requiresApproval) return 'ask'
  return 'deny'
}

describe('CatsMcpPolicy parity: shared matrix adapters', () => {
  const policy = new CatsPermissionPolicy()

  it('CatsPermissionPolicy.evaluateMcp and PermissionEngine agree without an allowlist', () => {
    for (const mode of MODES) {
      for (const { name, meta } of META_CASES) {
        const decision = policy.evaluateMcp(mode, meta, TOOL)
        const engine = new PermissionEngine({ catsPermissionMode: mode })
        const result = engine.evaluate(TOOL, {}, 'ask', { mcpMeta: meta })

        expect(behaviorOfDecision(decision), `${mode}/${name}`).toBe(result.behavior)
        expect(Boolean(decision.requiresApproval), `${mode}/${name}`).toBe(result.requiresApproval)
        // CatsPolicyDecision encodes ask as allowed:false + requiresApproval:true;
        // PermissionEngine keeps allowed:true for ask. Compare admission semantics.
        expect(decision.allowed || decision.requiresApproval === true, `${mode}/${name}`).toBe(
          result.allowed
        )
        if (result.behavior === 'ask') {
          expect(decision).toMatchObject({
            allowed: false,
            requiresApproval: true,
            code: 'permission_denied',
          })
        } else if (result.behavior === 'allow') {
          expect(decision).toEqual({ allowed: true })
        } else {
          expect(decision).toMatchObject({ allowed: false, code: 'permission_denied' })
        }
      }
    }
  })

  it('invalid or blank permission modes fail closed in both shared adapters', () => {
    for (const badMode of ['', '   ', 'unrestricted', 'READ_ONLY']) {
      const shared = evaluateCatsMcpPolicy({ permissionMode: badMode, toolName: TOOL })
      expect(shared).toMatchObject({
        behavior: 'deny',
        allowed: false,
        requiresApproval: false,
      })
      expect(shared.reason).toMatch(/permission_mode|unsupported/i)

      const decision = policy.evaluateMcp(badMode, { readOnlyHint: true }, TOOL)
      expect(decision).toMatchObject({
        allowed: false,
        code: 'permission_denied',
      })

      // PermissionEngine only enters Cats policy for a truthy catsPermissionMode;
      // empty/blank are still covered directly via shared + CatsPermissionPolicy.
      if (badMode.trim()) {
        const engine = new PermissionEngine({ catsPermissionMode: badMode as never })
        expect(engine.evaluate(TOOL, {}, 'ask', { mcpMeta: { readOnlyHint: true } })).toMatchObject({
          behavior: 'deny',
          allowed: false,
          requiresApproval: false,
        })
      }
    }
  })

  it('PermissionEngine allowlist matrix matches evaluateCatsMcpPolicy across modes and metadata', () => {
    const allowlistCases: Array<{
      name: string
      allowed: ReadonlySet<string>
      readOnly: ReadonlySet<string>
    }> = [
      { name: 'empty allowlist', allowed: new Set(), readOnly: new Set() },
      { name: 'out of allowlist', allowed: new Set(['mcp__other']), readOnly: new Set() },
      { name: 'allowlisted non-readonly', allowed: new Set([TOOL]), readOnly: new Set() },
      { name: 'allowlisted catalog-readonly', allowed: new Set([TOOL]), readOnly: new Set([TOOL]) },
    ]

    for (const mode of MODES) {
      for (const { name, meta } of META_CASES) {
        for (const entry of allowlistCases) {
          const expected = evaluateCatsMcpPolicy({
            permissionMode: mode,
            toolName: TOOL,
            meta,
            allowedMcpToolNames: entry.allowed,
            readOnlyMcpToolNames: entry.readOnly,
          })
          const engine = new PermissionEngine({
            catsPermissionMode: mode,
            allowedMcpToolNames: entry.allowed,
            readOnlyMcpToolNames: entry.readOnly,
          })
          const result = engine.evaluate(TOOL, {}, 'ask', { mcpMeta: meta })
          expect(result, `${mode}/${name}/${entry.name}`).toMatchObject({
            behavior: expected.behavior,
            allowed: expected.allowed,
            requiresApproval: expected.requiresApproval,
            reason: expected.reason,
          })

          if (entry.name === 'empty allowlist' || entry.name === 'out of allowlist') {
            expect(result.behavior, `${mode}/${entry.name}`).toBe('deny')
            expect(result.requiresApproval).toBe(false)
          } else if (mode === 'read_only') {
            expect(result.behavior, `${name}/${entry.name}`).toBe(
              entry.readOnly.has(TOOL) ? 'allow' : 'deny'
            )
          } else {
            // G3/T5: every allowlisted MCP tool asks in controlled/workspace_write,
            // even when the catalog marks it read-only.
            expect(result).toMatchObject({
              behavior: 'ask',
              allowed: true,
              requiresApproval: true,
            })
          }
        }
      }
    }
  })

  it('workspace_write no longer auto-allows explicit non-destructive MCP tools', () => {
    const meta: CatsMcpPolicyMeta = { readOnlyHint: false, destructiveHint: false }
    const policyDecision = policy.evaluateMcp('workspace_write', meta, TOOL)
    expect(policyDecision).toMatchObject({
      allowed: false,
      requiresApproval: true,
      code: 'permission_denied',
    })
    const engine = new PermissionEngine({ catsPermissionMode: 'workspace_write' })
    expect(engine.evaluate(TOOL, {}, 'ask', { mcpMeta: meta })).toMatchObject({
      behavior: 'ask',
      allowed: true,
      requiresApproval: true,
    })
  })

  it('dynamic plan allow only applies when the allowlist is undefined', () => {
    const legacy = new PermissionEngine({ catsPermissionMode: 'read_only' })
    legacy.setDynamicPlanAllowedTools(new Set([TOOL]))
    expect(legacy.evaluate(TOOL, {}, 'plan')).toMatchObject({
      behavior: 'allow',
      allowed: true,
      requiresApproval: false,
    })

    const strict = new PermissionEngine({
      catsPermissionMode: 'read_only',
      allowedMcpToolNames: new Set([TOOL]),
      readOnlyMcpToolNames: new Set(),
    })
    strict.setDynamicPlanAllowedTools(new Set([TOOL]))
    expect(strict.evaluate(TOOL, {}, 'plan')).toMatchObject({
      behavior: 'deny',
      allowed: false,
      requiresApproval: false,
    })
  })
})