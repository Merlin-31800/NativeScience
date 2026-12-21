import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PermissionEngine } from '../../src/main/agent/permissions/PermissionEngine'
import { deriveCatsToolAllowlist } from '../../src/main/cats/CatsAgentHostRunner'
import { resolveEffectivePermission } from '../../src/main/cats/CatsPermissionResolver'

const tempDirs: string[] = []
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function controlledAcceptEditsEngine(workspace: string): PermissionEngine {
  const engine = new PermissionEngine({
    catsPermissionMode: 'controlled',
    // Canonical runner allowlist plus branch-specific names so delete/MCP/background
    // branches are actually reached instead of failing closed at step 0.
    toolAllowlist: new Set([
      ...deriveCatsToolAllowlist('controlled', true),
      'delete_file',
      'remove_file',
      'BackgroundTaskCreate',
      'BackgroundTaskStop',
      'mcp__srv__write',
      'mcp__srv__read',
    ]),
  })
  engine.setWorkspaceRoot(workspace)
  engine.setSessionEditAutoApprove(true)
  return engine
}

describe('CatsPermissionDowngrade T9: accept-edits (controlled + sessionEditAutoApprove)', () => {
  it('auto-allows only EDIT_TOOLS whose every target realpath is inside the bound workspace', () => {
    const workspace = makeTemp('cats-wp5a-ws-')
    const outside = makeTemp('cats-wp5a-out-')
    writeFileSync(join(workspace, 'inside.txt'), 'inside', 'utf8')
    writeFileSync(join(outside, 'evil.txt'), 'outside', 'utf8')
    const linkPath = join(workspace, 'junction-out')
    symlinkSync(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
    const engine = controlledAcceptEditsEngine(workspace)

    // Inside workspace: relative path, absolute path, nested new file -> auto allow.
    for (const [tool, args] of [
      ['Write', { file_path: 'new-inside.txt', content: 'x' }],
      ['Write', { file_path: join(workspace, 'inside.txt'), content: 'x' }],
      ['Edit', { file_path: 'inside.txt', old_string: 'inside', new_string: 'changed' }],
      ['MultiEdit', { file_path: 'inside.txt', edits: [] }],
      ['NotebookEdit', { notebook_path: 'nested/new.ipynb' }],
    ] as Array<[string, Record<string, unknown>]>) {
      expect(engine.evaluate(tool, args, 'ask'), tool).toMatchObject({
        allowed: true,
        requiresApproval: false,
        behavior: 'allow',
      })
    }

    // Outside workspace: absolute, traversal, junction escape, or mixed targets -> never allow,
    // must fall back to controlled ask.
    for (const [tool, args] of [
      ['Write', { file_path: join(outside, 'evil.txt'), content: 'x' }],
      ['Write', { file_path: join(outside, 'new-evil.txt'), content: 'x' }],
      ['Edit', { file_path: '../escape.txt' }],
      ['Write', { file_path: join(linkPath, 'evil.txt'), content: 'x' }],
      ['MultiEdit', { file_path: 'inside.txt', path: join(outside, 'evil.txt') }],
    ] as Array<[string, Record<string, unknown>]>) {
      const res = engine.evaluate(tool, args, 'ask')
      expect(res, `${tool} ${JSON.stringify(args)}`).toMatchObject({
        behavior: 'ask',
        allowed: true,
        requiresApproval: true,
      })
    }

    // Targetless / malformed EDIT_TOOLS args fail closed back to controlled ask.
    for (const args of [{}, { file_path: '' }, { file_path: 42 }, { file_path: '   ' }]) {
      expect(engine.evaluate('Write', args as Record<string, unknown>, 'ask')).toMatchObject({
        behavior: 'ask',
        requiresApproval: true,
      })
      expect(engine.evaluate('Edit', args as Record<string, unknown>, 'ask')).toMatchObject({
        behavior: 'ask',
        requiresApproval: true,
      })
    }
    // Background task / alias write tools are never auto-approved, even when they
    // carry a path-like argument inside the workspace (they can spawn commands).
    expect(engine.evaluate('BackgroundTaskCreate', { command: 'echo hi' }, 'ask')).toMatchObject({
      behavior: 'ask',
      requiresApproval: true,
    })
    expect(
      engine.evaluate('BackgroundTaskCreate', { command: 'echo hi', outputPath: 'inside.log' }, 'ask')
    ).toMatchObject({ behavior: 'ask', requiresApproval: true })
    expect(
      engine.evaluate('BackgroundTaskStop', { output_path: join(workspace, 'inside.log') }, 'ask')
    ).toMatchObject({ behavior: 'ask', requiresApproval: true })

    // Delete tools are never auto-approved by accept-edits.
    for (const args of [{ file_path: 'inside.txt' }, { path: join(workspace, 'inside.txt') }]) {
      expect(engine.evaluate('delete_file', args, 'ask')).toMatchObject({
        behavior: 'ask',
        requiresApproval: true,
      })
    }

    // Shell/command tools stay denied in every mode, even with bypass mode argument.
    for (const tool of ['Bash', 'bash', 'Shell', 'shell', 'powershell', 'exec', 'sh', 'run_command']) {
      expect(engine.evaluate(tool, { command: 'echo hi' }, 'bypass'), tool).toMatchObject({
        allowed: false,
        requiresApproval: false,
        behavior: 'deny',
      })
    }

    // MCP non-read-only write stays ask (never auto-allowed); no allowlist configured.
    expect(
      engine.evaluate('mcp__srv__write', {}, 'bypass', {
        mcpMeta: { readOnlyHint: false, destructiveHint: false },
      })
    ).toMatchObject({ behavior: 'ask', allowed: true, requiresApproval: true })
    // Read-only MCP tool keeps existing allow semantics (not escalated by accept-edits).
    expect(
      engine.evaluate('mcp__srv__read', {}, 'bypass', { mcpMeta: { readOnlyHint: true } })
    ).toMatchObject({ behavior: 'allow', requiresApproval: false })
  })

  it('fails closed when no workspace is bound or when the session switch is off', () => {
    const workspace = makeTemp('cats-wp5a-ws2-')
    const unbound = new PermissionEngine({
      catsPermissionMode: 'controlled',
      toolAllowlist: new Set(deriveCatsToolAllowlist('controlled', true)),
    })
    unbound.setSessionEditAutoApprove(true)
    expect(unbound.evaluate('Write', { file_path: join(workspace, 'inside.txt') }, 'ask')).toMatchObject({
      behavior: 'ask',
      requiresApproval: true,
    })
    expect(unbound.evaluate('Write', { file_path: 'relative.txt' }, 'ask')).toMatchObject({
      behavior: 'ask',
      requiresApproval: true,
    })

    const engine = controlledAcceptEditsEngine(workspace)
    expect(engine.isSessionEditAutoApprove()).toBe(true)
    expect(engine.evaluate('Write', { file_path: 'inside.txt' }, 'ask')).toMatchObject({
      behavior: 'allow',
      requiresApproval: false,
    })
    engine.setSessionEditAutoApprove(false)
    expect(engine.isSessionEditAutoApprove()).toBe(false)
    expect(engine.evaluate('Write', { file_path: 'inside.txt' }, 'ask')).toMatchObject({
      behavior: 'ask',
      requiresApproval: true,
    })
    // Constructor option is equivalent to calling the setter; non-true values fail closed.
    const viaCtor = new PermissionEngine({
      catsPermissionMode: 'controlled',
      editAutoApprove: true,
    })
    viaCtor.setWorkspaceRoot(workspace)
    expect(viaCtor.evaluate('Write', { file_path: 'inside.txt' }, 'ask')).toMatchObject({
      behavior: 'allow',
      requiresApproval: false,
    })
    const coercedCtor = new PermissionEngine({
      catsPermissionMode: 'controlled',
      editAutoApprove: 'yes' as any,
    })
    coercedCtor.setWorkspaceRoot(workspace)
    expect(coercedCtor.isSessionEditAutoApprove()).toBe(false)
    expect(coercedCtor.evaluate('Write', { file_path: 'inside.txt' }, 'ask')).toMatchObject({
      behavior: 'ask',
      requiresApproval: true,
    })
  })

  it('system read_only override wins over accept-edits in both resolver and engine', () => {
    const workspace = makeTemp('cats-wp5a-ws3-')
    const resolved = resolveEffectivePermission({
      agent: 'native',
      turnMode: 'accept-edits',
      writeAccess: 'readonly',
    })
    expect(resolved).toMatchObject({
      readOnly: true,
      catsMode: 'read_only',
      editAutoApprove: false,
      reason: 'system_readonly_override',
    })
    const engine = new PermissionEngine({
      catsPermissionMode: resolved.catsMode,
      editAutoApprove: resolved.editAutoApprove,
    })
    engine.setWorkspaceRoot(workspace)
    engine.setSessionEditAutoApprove(true) // even if a caller wrongly forces the switch
    expect(engine.evaluate('Write', { file_path: 'inside.txt' }, 'bypass')).toMatchObject({
      allowed: false,
      requiresApproval: false,
      behavior: 'deny',
    })
  })
})

describe('CatsPermissionDowngrade T8/T10/T11: runtime downgrade and no-yolo invariants', () => {
  it('T8/T10: cats full-access resolves to runtime workspace_write, never true yolo', () => {
    const resolved = resolveEffectivePermission({ agent: 'cats', turnMode: 'full-access' })
    expect(resolved.effective).toBe('full-access')
    expect(resolved.downgraded).toBe(true)
    expect(resolved.reason).toBe('cats_full_access_runtime_downgrade')
    expect(resolved.catsMode).toBe('workspace_write')
    expect(resolved.editAutoApprove).toBe(false)
    expect(resolved.nativeMode).toBe('bypass')

    const workspace = makeTemp('cats-wp5a-ws4-')
    const outside = makeTemp('cats-wp5a-out4-')
    writeFileSync(join(workspace, 'inside.txt'), 'inside', 'utf8')
    mkdirSync(join(workspace, 'nested'), { recursive: true })
    // Exercise the Cats policy branches directly (no allowlist short-circuit);
    // allowlist/shell exclusion is asserted in CatsItemsToolPolicy.test.ts.
    const engine = new PermissionEngine({ catsPermissionMode: resolved.catsMode })
    engine.setWorkspaceRoot(workspace)

    // Shell stays denied even when host asks with bypass.
    for (const tool of ['Bash', 'bash', 'Shell', 'shell', 'powershell', 'PowerShell', 'exec', 'sh', 'run_command']) {
      expect(engine.evaluate(tool, { command: 'whoami' }, 'bypass'), tool).toMatchObject({
        allowed: false,
        requiresApproval: false,
        behavior: 'deny',
      })
    }
    // Out-of-workspace write denied; junction escape denied; in-workspace write allowed.
    expect(engine.evaluate('Write', { file_path: join(outside, 'evil.txt') }, 'bypass')).toMatchObject({
      allowed: false,
      behavior: 'deny',
    })
    const linkPath = join(workspace, 'junction-out')
    symlinkSync(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
    expect(engine.evaluate('Write', { file_path: join(linkPath, 'evil.txt') }, 'bypass')).toMatchObject({
      allowed: false,
      behavior: 'deny',
    })
    expect(engine.evaluate('Write', { file_path: 'new-inside.txt' }, 'bypass')).toMatchObject({
      allowed: true,
      requiresApproval: false,
      behavior: 'allow',
    })
    expect(engine.evaluate('Edit', { file_path: 'inside.txt' }, 'bypass')).toMatchObject({
      allowed: true,
      requiresApproval: false,
      behavior: 'allow',
    })
  })

  it('T11: AskUserQuestion still asks in every Cats mode including downgraded full-access', () => {
    const workspace = makeTemp('cats-wp5a-ws5-')
    for (const mode of ['controlled', 'workspace_write'] as const) {
      const engine = new PermissionEngine({
        catsPermissionMode: mode,
        toolAllowlist: new Set(deriveCatsToolAllowlist(mode, true)),
      })
      engine.setWorkspaceRoot(workspace)
      expect(engine.evaluate('AskUserQuestion', { questions: [] }, 'bypass'), mode).toMatchObject({
        allowed: true,
        requiresApproval: true,
        behavior: 'ask',
      })
    }
  })

  it('T8 downgraded effective modes never retain accept-edits auto approval', () => {
    // Unknown agent requesting accept-edits downgrades to ask -> controlled ask, no auto approve.
    const unknown = resolveEffectivePermission({ agent: 'mystery', turnMode: 'accept-edits' })
    expect(unknown).toMatchObject({
      effective: 'ask',
      downgraded: true,
      reason: 'agent_does_not_support_mode',
      editAutoApprove: false,
      catsMode: 'controlled',
    })
    // Auto/full-access mappings never set editAutoApprove.
    for (const tier of ['own', 'ask', 'auto', 'full-access'] as const) {
      for (const agent of ['native', 'cats'] as const) {
        expect(resolveEffectivePermission({ agent, turnMode: tier }).editAutoApprove, `${agent}/${tier}`).toBe(false)
      }
    }
  })
})