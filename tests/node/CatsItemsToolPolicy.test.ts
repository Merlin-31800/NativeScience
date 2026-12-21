import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CATS_ITEMS_TOOL_NAMES } from '../../src/main/cats/CatsCollabTools'
import {
  CATS_BASE_TOOL_ALLOWLIST,
  CATS_ITEMS_READ_ONLY_TOOL_NAMES,
  CATS_ITEMS_WRITE_TOOL_NAMES,
  CATS_READ_ONLY_TOOL_NAMES,
  CATS_SHELL_TOOL_NAMES,
  deriveCatsToolAllowlist,
} from '../../src/main/cats/CatsAgentHostRunner'
import {
  CATS_ITEMS_READ_ONLY_TOOLS,
  PermissionEngine,
} from '../../src/main/agent/permissions/PermissionEngine'
import type { CatsPermissionMode } from '../../src/main/cats/CatsPermissionPolicy'

const ALL_MODES: readonly CatsPermissionMode[] = ['read_only', 'controlled', 'workspace_write']

describe('CatsItemsToolPolicy: 14 Items tools allowlist and read-only/write classification', () => {
  it('CATS_BASE_TOOL_ALLOWLIST includes all 14 Items tools once and keeps them in every derived allowlist', () => {
    expect(CATS_ITEMS_TOOL_NAMES).toHaveLength(14)
    expect(new Set(CATS_BASE_TOOL_ALLOWLIST).size).toBe(CATS_BASE_TOOL_ALLOWLIST.length)
    for (const name of CATS_ITEMS_TOOL_NAMES) {
      expect(CATS_BASE_TOOL_ALLOWLIST, name).toContain(name)
    }
    for (const mode of ALL_MODES) {
      for (const hasWorkspace of [false, true]) {
        const derived = deriveCatsToolAllowlist(mode, hasWorkspace)
        expect(new Set(derived).size, `${mode}/${hasWorkspace} duplicate`).toBe(derived.length)
        for (const name of CATS_ITEMS_TOOL_NAMES) {
          expect(derived, `${mode}/${hasWorkspace}/${name}`).toContain(name)
        }
      }
    }
  })

  it('classification is explicit, disjoint and drift-guarded against PermissionEngine whitelist', () => {
    expect([...CATS_ITEMS_READ_ONLY_TOOL_NAMES]).toEqual(['items_list', 'items_show'])
    expect([...CATS_ITEMS_READ_ONLY_TOOLS].sort()).toEqual([...CATS_ITEMS_READ_ONLY_TOOL_NAMES].sort())
    expect(CATS_ITEMS_WRITE_TOOL_NAMES).toHaveLength(12)
    const union = new Set([...CATS_ITEMS_READ_ONLY_TOOL_NAMES, ...CATS_ITEMS_WRITE_TOOL_NAMES])
    expect(union.size).toBe(14)
    expect([...union].sort()).toEqual([...CATS_ITEMS_TOOL_NAMES].sort())
    for (const ro of CATS_ITEMS_READ_ONLY_TOOL_NAMES) {
      expect(CATS_ITEMS_WRITE_TOOL_NAMES, ro).not.toContain(ro)
    }
    // Overall read-only whitelist (collab + automation list + items read-only) is a subset of the base allowlist.
    for (const name of CATS_READ_ONLY_TOOL_NAMES) {
      expect(CATS_BASE_TOOL_ALLOWLIST, name).toContain(name)
    }
    for (const ro of ['items_list', 'items_show']) {
      expect(CATS_READ_ONLY_TOOL_NAMES, ro).toContain(ro)
    }
    for (const wr of CATS_ITEMS_WRITE_TOOL_NAMES) {
      expect(CATS_READ_ONLY_TOOL_NAMES, wr).not.toContain(wr)
    }
  })

  it('shell/command names are never in the base allowlist or any derived allowlist, even if requested', () => {
    for (const shell of CATS_SHELL_TOOL_NAMES) {
      expect(CATS_BASE_TOOL_ALLOWLIST, shell).not.toContain(shell)
      for (const mode of ALL_MODES) {
        for (const hasWorkspace of [false, true]) {
          const derived = deriveCatsToolAllowlist(mode, hasWorkspace, [
            ...CATS_SHELL_TOOL_NAMES,
            ...CATS_ITEMS_TOOL_NAMES,
            'Write',
            'Read',
          ])
          for (const name of CATS_SHELL_TOOL_NAMES) {
            expect(derived, `${mode}/${hasWorkspace}/${name}`).not.toContain(name)
          }
        }
      }
    }
  })

  it('read_only: only items_list/items_show are allowed; the 12 state-changing tools are denied without approval', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'cats-items-ro-'))
    try {
      const engine = new PermissionEngine({
        catsPermissionMode: 'read_only',
        toolAllowlist: new Set(deriveCatsToolAllowlist('read_only', true)),
      })
      engine.setWorkspaceRoot(workspace)
      for (const name of CATS_ITEMS_TOOL_NAMES) {
        const res = engine.evaluate(name, {}, 'bypass')
        if ((CATS_ITEMS_READ_ONLY_TOOL_NAMES as readonly string[]).includes(name)) {
          expect(res, name).toMatchObject({
            allowed: true,
            requiresApproval: false,
            behavior: 'allow',
          })
        } else {
          expect(res, name).toMatchObject({
            allowed: false,
            requiresApproval: false,
            behavior: 'deny',
          })
        }
      }
      // Also read_only without workspace bound: Items tools are not workspace-conditional.
      const noWs = new PermissionEngine({
        catsPermissionMode: 'read_only',
        toolAllowlist: new Set(deriveCatsToolAllowlist('read_only', false)),
      })
      for (const name of CATS_ITEMS_TOOL_NAMES) {
        expect(noWs.evaluate(name, {}, 'ask'), name).toMatchObject({
          behavior: (CATS_ITEMS_READ_ONLY_TOOL_NAMES as readonly string[]).includes(name) ? 'allow' : 'deny',
        })
      }
      // Unknown items_* names are not in the allowlist or policy set: fail closed.
      const permissive = new PermissionEngine({
        catsPermissionMode: 'read_only',
        toolAllowlist: new Set([...deriveCatsToolAllowlist('read_only', true), 'items_evil']),
      })
      expect(permissive.evaluate('items_evil', {}, 'bypass')).toMatchObject({
        allowed: false,
        behavior: 'deny',
      })
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('controlled/workspace_write: all 14 canonical Items tools are allowed in Cats and denied in Native', () => {
    for (const mode of ['controlled', 'workspace_write'] as const) {
      const engine = new PermissionEngine({
        catsPermissionMode: mode,
        toolAllowlist: new Set(deriveCatsToolAllowlist(mode, true)),
      })
      for (const name of CATS_ITEMS_TOOL_NAMES) {
        expect(engine.evaluate(name, {}, 'ask'), `${mode}/${name}`).toMatchObject({
          allowed: true,
          requiresApproval: false,
          behavior: 'allow',
        })
      }
    }
    // Native chat (no catsPermissionMode) must never run Cats-only Items tools, even under bypass.
    const native = new PermissionEngine({
      toolAllowlist: new Set([...CATS_BASE_TOOL_ALLOWLIST, 'Bash', 'Write']),
    })
    for (const name of CATS_ITEMS_TOOL_NAMES) {
      expect(native.evaluate(name, {}, 'bypass'), `native/${name}`).toMatchObject({
        allowed: false,
        requiresApproval: false,
        behavior: 'deny',
      })
    }
  })

  it('accept-edits does not widen Items tools: state-changing items_* remain denied in read_only', () => {
    const engine = new PermissionEngine({
      catsPermissionMode: 'read_only',
      editAutoApprove: true,
    })
    for (const name of CATS_ITEMS_WRITE_TOOL_NAMES) {
      expect(engine.evaluate(name, {}, 'bypass'), name).toMatchObject({
        allowed: false,
        requiresApproval: false,
        behavior: 'deny',
      })
    }
    for (const name of CATS_ITEMS_READ_ONLY_TOOL_NAMES) {
      expect(engine.evaluate(name, {}, 'bypass'), name).toMatchObject({
        allowed: true,
        requiresApproval: false,
        behavior: 'allow',
      })
    }
  })
})