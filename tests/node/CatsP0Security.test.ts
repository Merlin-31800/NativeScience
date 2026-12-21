import { describe, expect, it } from 'vitest'
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PermissionEngine } from '../../src/main/agent/permissions/PermissionEngine'
import { deriveCatsToolAllowlist } from '../../src/main/cats/CatsAgentHostRunner'
import { CATS_MAIL_TOOL_NAMES } from '../../src/main/cats/CatsMailTools'
import { CATS_COLLAB_TOOL_NAMES } from '../../src/main/cats/CatsCollabTools'
import { viewFileTool, listDirectoryTool } from '../../src/main/agent/tools/fileTools'
import { globTool, grepTool } from '../../src/main/agent/tools/globGrepTools'

const OUTSIDE_REASON = 'Path is outside the bound workspace'

function makeCatsEngine(
  mode: 'read_only' | 'controlled' | 'workspace_write',
  workspaceRoot?: string
): PermissionEngine {
  const engine = new PermissionEngine({
    catsPermissionMode: mode,
    toolAllowlist: new Set(deriveCatsToolAllowlist(mode, Boolean(workspaceRoot))),
  })
  if (workspaceRoot) engine.setWorkspaceRoot(workspaceRoot)
  return engine
}

describe('Batch SEC-1 P0 security: CATS-004 / CATS-005', () => {
  it('CATS-004 read_only denies every side-effecting / outbound tool without approval', () => {
    const engine = makeCatsEngine('read_only')
    const denied = [
      'send_feishu_message',
      'send_qq_email',
      'complete_handoff_item',
      'cat_todo_write',
      'create_automation',
      'toggle_automation',
      ...CATS_MAIL_TOOL_NAMES,
      'Write',
      'Edit',
      'delete_file',
      'Bash',
    ]
    for (const tool of denied) {
      expect(engine.evaluate(tool, {}, 'bypass'), tool).toMatchObject({
        allowed: false,
        requiresApproval: false,
        behavior: 'deny',
      })
    }

    const allowed = [
      'list_cat_mail',
      'list_my_handoff_items',
      'todo_get',
      'list_automations',
      ...CATS_COLLAB_TOOL_NAMES.filter(
        (name) => name !== 'complete_handoff_item' && name !== 'cat_todo_write'
      ),
    ]
    for (const tool of allowed) {
      expect(engine.evaluate(tool, {}, 'bypass'), tool).toMatchObject({
        allowed: true,
        requiresApproval: false,
        behavior: 'allow',
      })
    }

    // Cat Mail remains allowed for non-read-only Cats modes (no approval needed).
    for (const mode of ['controlled', 'workspace_write'] as const) {
      for (const tool of CATS_MAIL_TOOL_NAMES) {
        expect(makeCatsEngine(mode).evaluate(tool, {}, 'bypass'), `${mode}:${tool}`).toMatchObject({
          allowed: true,
          requiresApproval: false,
          behavior: 'allow',
        })
      }
    }
  })

  it('CATS-004 user explicit deny rules take precedence over evaluateCatsPolicy', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'cats-sec-deny-'))
    try {
      writeFileSync(join(workspace, 'a.txt'), 'hello')
      const engine = makeCatsEngine('workspace_write', workspace)
      engine.addRule({ ruleStr: 'Read', behavior: 'deny', source: 'userSettings' })
      engine.addRule({ ruleStr: 'ask_cat', behavior: 'deny', source: 'userSettings' })
      engine.addRule({ ruleStr: 'Write', behavior: 'deny', source: 'userSettings' })

      for (const [tool, args] of [
        ['Read', { file_path: join(workspace, 'a.txt') }],
        ['ask_cat', {}],
        ['Write', { file_path: join(workspace, 'b.txt') }],
      ] as const) {
        const decision = engine.evaluate(tool, args as Record<string, unknown>, 'bypass')
        expect(decision, tool).toMatchObject({
          allowed: false,
          requiresApproval: false,
          behavior: 'deny',
        })
        expect(decision.reason).toContain('denied by policy')
      }

      // Same deny precedence in read_only mode, where Cat Mail is denied by the Cats policy anyway.
      const readOnly = makeCatsEngine('read_only', workspace)
      readOnly.addRule({ ruleStr: 'handoff_cat', behavior: 'deny', source: 'userSettings' })
      expect(readOnly.evaluate('handoff_cat', {}, 'bypass')).toMatchObject({
        allowed: false,
        behavior: 'deny',
      })
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('CATS-005 Cats Read/LS/Glob/Grep deny paths outside the bound workspace', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'cats-sec-ws-'))
    const outside = mkdtempSync(join(tmpdir(), 'cats-sec-out-'))
    try {
      writeFileSync(join(workspace, 'inside.txt'), 'inside')
      writeFileSync(join(outside, 'secret.txt'), 'outside-secret')
      mkdirSync(join(workspace, 'sub'))
      const linkPath = join(workspace, 'escape-link')
      let linked = true
      try {
        symlinkSync(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
      } catch {
        linked = false
      }
      const engine = makeCatsEngine('read_only', workspace)

      const allowedCases: Array<[string, Record<string, unknown>]> = [
        ['Read', { file_path: 'inside.txt' }],
        ['Read', { file_path: join(workspace, 'inside.txt') }],
        ['LS', {}],
        ['LS', { dirPath: '.' }],
        ['LS', { dirPath: 'sub' }],
        ['LS', { dirPath: join(workspace, 'sub') }],
        ['Glob', { pattern: '*.txt' }],
        ['Glob', { pattern: '*.txt', path: 'sub' }],
        ['Glob', { pattern: '*.txt', path: join(workspace, 'sub') }],
        ['Grep', { pattern: 'inside' }],
        ['Grep', { pattern: 'inside', path: 'sub' }],
        ['Grep', { pattern: 'inside', path: join(workspace, 'sub') }],
      ]
      for (const [tool, args] of allowedCases) {
        expect(engine.evaluate(tool, args, 'bypass'), `${tool}:${JSON.stringify(args)}`).toMatchObject({
          allowed: true,
          behavior: 'allow',
        })
      }

      const outsideCases: Array<[string, Record<string, unknown>]> = [
        ['Read', { file_path: 'C:\\Windows\\System32\\config\\SAM' }],
        ['Read', { file_path: '../outside/secret.txt' }],
        ['Read', { file_path: join(outside, 'secret.txt') }],
        ['LS', { dirPath: 'C:\\Windows\\System32' }],
        ['LS', { dirPath: '..' }],
        ['LS', { dirPath: outside }],
        ['Glob', { pattern: '*', path: 'C:\\Windows\\System32' }],
        ['Glob', { pattern: '*', path: '..' }],
        ['Glob', { pattern: join(outside, '*') }],
        ['Grep', { pattern: 'secret', path: 'C:\\Windows\\System32' }],
        ['Grep', { pattern: 'secret', path: '..' }],
        ['Grep', { pattern: 'secret', path: outside }],
      ]
      for (const [tool, args] of outsideCases) {
        const decision = engine.evaluate(tool, args, 'bypass')
        expect(decision, `${tool}:${JSON.stringify(args)}`).toMatchObject({
          allowed: false,
          requiresApproval: false,
          behavior: 'deny',
          reason: OUTSIDE_REASON,
        })
      }

      if (linked) {
        for (const [tool, args] of [
          ['LS', { dirPath: linkPath }],
          ['Read', { file_path: join(linkPath, 'secret.txt') }],
          ['Glob', { pattern: '*', path: linkPath }],
          ['Grep', { pattern: 'secret', path: linkPath }],
        ] as Array<[string, Record<string, unknown>]>) {
          expect(engine.evaluate(tool, args, 'bypass'), `${tool}:symlink`).toMatchObject({
            allowed: false,
            requiresApproval: false,
            behavior: 'deny',
            reason: OUTSIDE_REASON,
          })
        }
      }
    } finally {
      rmSync(workspace, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it('CATS-005 fileTools execution defense blocks Cats escapes but leaves Native chats untouched', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'cats-sec-tool-ws-'))
    const outside = mkdtempSync(join(tmpdir(), 'cats-sec-tool-out-'))
    try {
      writeFileSync(join(workspace, 'inside.txt'), 'inside-content')
      writeFileSync(join(outside, 'secret.txt'), 'outside-secret')
      const catsCtx = { workspaceRoot: workspace, sessionId: 'cats:cat-alpha:g1', catId: 'cat-alpha' }
      const nativeCtx = { workspaceRoot: workspace, sessionId: 'native-session' }

      await expect(
        viewFileTool.execute({ file_path: join(outside, 'secret.txt') }, catsCtx)
      ).rejects.toThrow(OUTSIDE_REASON)
      await expect(
        listDirectoryTool.execute({ dirPath: outside }, catsCtx)
      ).rejects.toThrow(OUTSIDE_REASON)
      await expect(
        globTool.execute({ pattern: '*', path: outside }, catsCtx)
      ).rejects.toThrow(OUTSIDE_REASON)
      await expect(
        grepTool.execute({ pattern: 'secret', path: outside }, catsCtx)
      ).rejects.toThrow(OUTSIDE_REASON)

      const insideRead = await viewFileTool.execute({ file_path: 'inside.txt' }, catsCtx)
      expect(String(insideRead)).toContain('inside-content')
      const insideList = await listDirectoryTool.execute({ dirPath: '.' }, catsCtx)
      expect(String(insideList)).toContain('inside.txt')

      // Native普通聊天不受 Cats 硬边界影响（越界读取仍放行）。
      const nativeRead = await viewFileTool.execute(
        { file_path: join(outside, 'secret.txt') },
        nativeCtx
      )
      expect(String(nativeRead)).toContain('outside-secret')
    } finally {
      rmSync(workspace, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  })
})

describe('Batch SEC-2 P1 security: CATS-006 workspace_write realpath boundary', () => {
  it('CATS-006 Write/Edit/MultiEdit/NotebookEdit use realpath and deny symlink/junction escapes', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'cats-sec2-ws-'))
    const outside = mkdtempSync(join(tmpdir(), 'cats-sec2-out-'))
    try {
      writeFileSync(join(workspace, 'inside.txt'), 'inside')
      writeFileSync(join(outside, 'secret.txt'), 'outside')
      const linkPath = join(workspace, 'escape-dir')
      let linked = true
      try {
        symlinkSync(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
      } catch {
        linked = false
      }
      const engine = makeCatsEngine('workspace_write', workspace)

      for (const [tool, args] of [
        ['Write', { file_path: join(workspace, 'new-inside.txt') }],
        ['Write', { file_path: 'relative-inside.txt' }],
        ['Edit', { file_path: join(workspace, 'inside.txt') }],
        ['MultiEdit', { file_path: join(workspace, 'inside.txt') }],
        ['NotebookEdit', { notebook_path: join(workspace, 'nb.ipynb') }],
        ['NotebookEdit', { notebookPath: join(workspace, 'nb2.ipynb') }],
      ] as Array<[string, Record<string, unknown>]>) {
        expect(engine.evaluate(tool, args, 'bypass'), `${tool}:${JSON.stringify(args)}`).toMatchObject({
          allowed: true,
          requiresApproval: false,
          behavior: 'allow',
        })
      }

      for (const [tool, args] of [
        ['Write', { file_path: join(outside, 'evil.txt') }],
        ['Write', { file_path: '../escape.txt' }],
        ['Edit', { file_path: join(outside, 'secret.txt') }],
        ['MultiEdit', { file_path: join(outside, 'secret.txt') }],
        ['NotebookEdit', { notebook_path: join(outside, 'evil.ipynb') }],
        ['NotebookEdit', { notebook_path: 'sub/../../escape.ipynb' }],
        ['NotebookEdit', { notebookPath: join(outside, 'evil2.ipynb') }],
        ['Write', {}],
      ] as Array<[string, Record<string, unknown>]>) {
        expect(engine.evaluate(tool, args, 'bypass'), `${tool}:${JSON.stringify(args)}`).toMatchObject({
          allowed: false,
          requiresApproval: false,
          behavior: 'deny',
        })
      }

      if (linked) {
        for (const [tool, args] of [
          ['Write', { file_path: join(linkPath, 'evil.txt') }],
          ['Edit', { file_path: join(linkPath, 'secret.txt') }],
          ['MultiEdit', { file_path: join(linkPath, 'secret.txt') }],
          ['NotebookEdit', { notebook_path: join(linkPath, 'evil.ipynb') }],
          ['NotebookEdit', { notebookPath: join(linkPath, 'evil2.ipynb') }],
        ] as Array<[string, Record<string, unknown>]>) {
          expect(engine.evaluate(tool, args, 'bypass'), `${tool}:symlink`).toMatchObject({
            allowed: false,
            requiresApproval: false,
            behavior: 'deny',
          })
        }
      }
    } finally {
      rmSync(workspace, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  })
})