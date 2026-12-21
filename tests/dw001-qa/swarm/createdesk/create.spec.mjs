// R8-30 in-process: production ToolRegistry, DocxStorage, app focus listener and tab store.
// The focus IPC transport is substituted. No Electron approval or rendering claim.
import { expect, it, afterAll, vi } from 'vitest'
import { randomUUID, createHash } from 'node:crypto'
import { compileFunction } from 'node:vm'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ToolRegistry } from '../../../../src/main/agent/tools/ToolRegistry'
import { docxCreateTool } from '../../../../src/main/agent/tools/docxTools'
import { setDesktopCapabilities } from '../../../../src/main/agent/runtime/desktopCapabilities'
import { DocxStorage } from '../../../../src/main/docx/storage'
import { openDocument, closeDocument } from '../../../../src/main/docx/headless/headlessDocument'
import { useLayoutStore } from '../../../../src/renderer/src/workspace/layout-store'
import { collectAllPanes } from '../../../../src/renderer/src/workspace/layout-model'
import cases from './cases.cjs'

const network = vi.fn(() => {
  throw Error('no network')
})
vi.stubGlobal('fetch', network)
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const app = readFileSync('src/renderer/src/App.tsx', 'utf8')
const listener = app.match(/const offWordFocus = window\.electronAPI[\s\S]+?\n    \}\)/)?.[0]
if (!listener) throw Error('App focus handler changed')
let focus
let clean = true
const views = []
compileFunction(listener, ['window', 'useLayoutStore', 'mayLeaveWord', 'setMainView'])(
  {
    electronAPI: {
      onWordFocus: (cb) => {
        focus = cb
      },
    },
  },
  useLayoutStore,
  () => clean,
  (v) => views.push(v),
)
const tabs = () =>
  collectAllPanes(useLayoutStore.getState().layout.root)
    .flatMap((p) => p.tabs)
    .filter((t) => t.target.kind === 'word')
const active = () => {
  const { root, focusedPaneId } = useLayoutStore.getState().layout
  const pane = collectAllPanes(root).find((p) => p.id === focusedPaneId)
  return pane.tabs.find((t) => t.tabId === pane.focusedTabId).target.path
}
const base = resolve('.tmp/createdesk')
mkdirSync(base, { recursive: true })
const root = mkdtempSync(join(base, 'run-'))
const writes = [],
  notices = [],
  calls = [],
  results = []
const storage = new DocxStorage({
  library: root,
  recovery: root,
  scope: () => ({ workspaceId: 'fixture', root }),
  owns: () => false,
  pick: async () => null,
  saved: (file, source) => writes.push([file, source]),
})
const registry = new ToolRegistry()
registry.registerTool(docxCreateTool)
setDesktopCapabilities({
  isDocsEditorReady: () => false,
  runDocsCommandForPath: (cmd, file, q, context) => {
    if (q.requestId !== context.toolCallId || q.sessionId !== context.sessionId)
      throw Error('GRANT_DENIED')
    calls.push([cmd, file])
    return storage.tool(cmd, file, q)
  },
  notifyFocusWordDoc: (filePath) => {
    notices.push([filePath, existsSync(filePath), writes.length])
    focus({ filePath })
  },
})
async function create(args, toolCallId = randomUUID()) {
  const start = performance.now()
  const result = await registry.executeTool('docx_create', args, {
    workspaceRoot: root,
    sessionId: 'fixture',
    toolCallId,
  })
  results.push({ args, result, ms: performance.now() - start })
  return result
}
afterAll(() => {
  setDesktopCapabilities()
  vi.unstubAllGlobals()
  expect(network).not.toHaveBeenCalled()
  writeFileSync(
    join(root, 'evidence.json'),
    JSON.stringify(
      {
        scope:
          'In-process registry, storage, focus callback and layout store. IPC transport substituted.',
        listener: sha(listener),
        results,
        calls,
        writes,
        notices,
        views,
        tabs: tabs(),
      },
      null,
      2,
    ),
  )
  console.log('R8-30 evidence', root)
})

it('uses only the approved name, commits once and focuses a new Word tab over an existing one', async () => {
  useLayoutStore.getState().setHydrated()
  const old = join(root, 'old.docx')
  const prior = await create({
    filePath: old,
    content: '<p>left</p><p><b>middle</b></p><p>right</p>',
  })
  expect(prior.error).toBeUndefined()
  expect(active()).toBe(old)
  const before = readFileSync(old)
  const scenario = cases[0]
  const args = { ...scenario.args, filePath: scenario.args.title + '.docx' }
  const target = join(root, args.filePath)
  const key = randomUUID()
  const result = await create(args, key)
  expect(result.error).toBeUndefined()
  expect(active()).toBe(target)
  expect(tabs().map((t) => t.target.path)).toEqual([old, target])
  expect(views).toEqual(['workspace', 'workspace'])
  expect(writes).toEqual([
    [old, 'tool'],
    [target, 'tool'],
  ])
  expect(notices).toEqual([
    [old, true, 1],
    [target, true, 2],
  ])
  const after = readFileSync(active())
  await scenario.verify({ side: 'local', before, after, output: result.output })
  const reopened = await openDocument(after)
  try {
    expect(reopened.editor.state.doc.textContent).toBe('阶段一状态：复核通过')
  } finally {
    closeDocument(reopened)
  }
  expect(await create(args, key)).toEqual(result)
  expect((await create({ ...args, type: undefined }, key)).error).toBe('IDEMPOTENCY_MISMATCH')
  expect((await create({ ...args, content: '<p>wrong</p>' }, key)).error).toBe(
    'IDEMPOTENCY_MISMATCH',
  )
  expect((await create(args)).error).toBe('TARGET_EXISTS')
  expect(writes).toHaveLength(2)
  expect(notices).toHaveLength(2)
  expect(sha(readFileSync(old))).toEqual(sha(before))
  expect(sha(readFileSync(target))).toEqual(sha(after))
})

it('rejects a different target, empty title, missing body, non-DOCX type and ambiguous inputs before leasing', async () => {
  const count = calls.length
  const args = { ...cases[0].args, filePath: 'fresh.docx', title: 'fresh' }
  for (const changes of [
    { title: 'another' },
    { title: ' ' },
    { content: undefined },
    { type: 'pdf' },
    { paragraphs: ['x'] },
  ]) {
    const result = await create({ ...args, ...changes })
    expect(result.isError).toBe(true)
    expect(result.error).toMatch(/INVALID_INPUT|Invalid tool arguments/)
  }
  expect(calls).toHaveLength(count)
  expect(existsSync(join(root, 'fresh.docx'))).toBe(false)
})

it('preserves a dirty tab and sanitizes the title without changing the approved path', async () => {
  useLayoutStore.getState().setHydrated()
  const previous = join(root, 'open.docx')
  const prior = await create({ filePath: previous, content: '<p>Existing draft</p>' })
  expect(prior.error).toBeUndefined()
  expect(active()).toBe(previous)
  const before = sha(readFileSync(previous))
  clean = false
  const result = await create({ ...cases[0].args, title: '项目:简报', filePath: '项目_简报.docx' })
  expect(result.error).toBeUndefined()
  expect(notices.at(-1)[0]).toBe(join(root, '项目_简报.docx'))
  expect(active()).toBe(previous)
  expect(sha(readFileSync(previous))).toBe(before)
  expect(tabs().map((t) => t.target.path)).not.toContain(join(root, '项目_简报.docx'))
  expect(result.output).not.toMatch(/opened/i)
})
