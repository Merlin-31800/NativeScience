import { beforeEach, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { AgentHostClient } from '../../../../src/main/host/AgentHostClient'
import { disk, version, key } from '../../../../src/main/docx/atomic-write'

const api = vi.hoisted(() => ({ send: vi.fn(), pdf: vi.fn() }))
vi.mock('../../../../src/main/docx/storage', () => ({ ownerForPath: () => api.owner }))
vi.mock('../../../../src/main/docx/docsBridge', () => ({
  wordDraftTarget: () => api.wc,
  isActiveDraftOwner: () => api.owner?.wc === api.wc,
  isDraftEditorReady: () => api.owner?.wc === api.wc,
  runDocsCommandForPath: api.send,
}))
vi.mock('../../../../src/main/docx/wordPdfExport', () => ({ exportWordPdf: api.pdf }))

const child = {}
const root = resolve('.tmp/edhost')
mkdirSync(root, { recursive: true })
let host, file, draft
beforeEach(async () => {
  vi.resetAllMocks()
  file = resolve(root, randomUUID() + '.docx')
  writeFileSync(file, 'fixture')
  const base = version(await disk(file))
  api.wc = 101
  api.owner = { wc: 101, path: file, grantId: randomUUID(), expires: Date.now() + 60000, base,
    ref: { sessionId: 's', diskHash: base.hash } }
  host = new AgentHostClient('', {}, () => {})
  host.child = child
  host.active.set('s', 'run')
  draft = { wc: 101, version: base.hash, runId: 'run', sessionId: 's', used: new Set() }
  host.followedDrafts.set(key(file), draft)
})
const invoke = (command = 'draft_tool', params = {}, method = 'desktop.pathCommand') => host.executeDesktop({
  method, params: { command, docPath: file, toolCallId: 'call', sessionId: 's',
    payload: { sessionId: 's', requestId: 'call', tool: 'insert_content', args: { afterBlockIndex: 0 } },
    ...params },
}, child)
const receipt = { status: 'applied', blocks: 1, structure: [[0, 'P']], secret: 'never return' }

it('returns a large draft format range without text and rejects non-format payloads', async () => {
  const params = id => ({
    toolCallId:id, payload:{ sessionId:'s',requestId:id,tool:'read_blocks',
      args:{startBlockIndex:0,endBlockIndex:96,includeFormatting:true,fields:['font','paragraph']} },
  })
  const rows = Array.from({length:97}, (_,blockIndex) => ({blockIndex,
    font:{bold:true,italic:false,fontSizePt:12,eastAsia:'宋体',latin:'Times New Roman'},
    paragraph:{align:'both',lineRule:'auto',lineSpacing:1.5,spaceBeforeTwips:0,spaceAfterTwips:40,
      indentLeftTwips:0,indentRightTwips:0,indentFirstLineTwips:480,keepLines:true,keepNext:false,
      widowControl:true,pageBreakBefore:false,contextualSpacing:false},
  }))
  const data = {status:'read',blocks:97,structure:rows.map(r=>[r.blockIndex,'P']),
    formatting:{rows,offset:0,nextOffset:null},secret:'never return'}
  expect(JSON.stringify(data).length).toBeGreaterThan(32768)
  api.send.mockImplementation(async () => ({mutated:false,output:JSON.stringify(data)}))
  const ok = await invoke('draft_tool', params('f1'))
  expect(ok.error).toBeUndefined()
  expect(JSON.parse(ok.result.output).formatting.rows).toEqual(rows)
  expect(ok.result.output).not.toContain('never return')
  rows[0].font.text = 'private'
  expect((await invoke('draft_tool', params('f2'))).error.code).toBe('OUTCOME_UNKNOWN')
})

it('routes to the original editor, verifies save, strips text, rotates version and refuses replay', async () => {
  const old = draft.version
  api.send.mockImplementation(async (cmd, path, q) => {
    expect([cmd, path, q.expectedHash]).toEqual(['native_draft', file, old])
    writeFileSync(file, 'updated')
    const base = version(await disk(file))
    Object.assign(api.owner, { base, grantId: randomUUID() })
    api.owner.ref.diskHash = base.hash
    return { mutated: true, savedHash: base.hash, output: JSON.stringify(receipt) }
  })
  const answer = await invoke()
  expect(answer.error).toBeUndefined()
  expect(answer.result.diskHash).not.toBe(old)
  expect(answer.result.diskHash).toBe(draft.version)
  expect(JSON.parse(answer.result.output)).toEqual({ status: 'applied', blocks: 1, structure: [[0, 'P']], nextBlockIndex: null })
  expect((await invoke()).error.code).toBe('GRANT_DENIED')
  expect(api.send).toHaveBeenCalledTimes(1)
})
it.each(['run', 'session', 'window', 'turn', 'paused', 'unknown', 'path', 'disk'])('denies changed %s', async which => {
  if (which === 'run') host.active.set('s', 'later')
  if (which === 'session') api.owner.ref.sessionId = 'unrelated'
  if (which === 'window') api.wc++
  if (which === 'turn') host.writingTurns.set('s', {})
  if (which === 'paused') api.owner.paused = true
  if (which === 'unknown') api.owner.unknown = true
  if (which === 'path') file += '.docx'
  if (which === 'disk') writeFileSync(file, 'external')
  expect((await invoke()).error.code).toBe(which === 'disk' ? 'EXTERNAL_MODIFIED' : 'GRANT_DENIED')
  expect(api.send).not.toHaveBeenCalled()
})
it('blocks raw desktop and path commands', async () => {
  for (const [cmd, method] of [['native_draft', 'desktop.pathCommand'], ['native_draft', 'desktop.command'], ['draft_tool', 'desktop.command']]) {
    expect((await invoke(cmd, {}, method)).error.code).toBe('GRANT_DENIED')
  }
  expect(api.send).not.toHaveBeenCalled()
})
it('permits disk retry only for missing owner before dispatch', async () => {
  api.owner = undefined
  expect((await invoke()).error.code).toBe('NO_EDITOR')
  expect(api.send).not.toHaveBeenCalled()
}, 8000)
it('does not permit disk retry after dispatch', async () => {
  api.send.mockRejectedValue(new Error('NO_EDITOR'))
  expect((await invoke()).error.code).toBe('OUTCOME_UNKNOWN')
})
it('does not trust unsaved editor receipts', async () => {
  api.send.mockResolvedValue({ mutated: true, savedHash: draft.version, output: JSON.stringify(receipt) })
  expect((await invoke()).error.code).toBe('OUTCOME_UNKNOWN')
})
it('does not expose user text disguised as structure', async () => {
  api.send.mockResolvedValue({ mutated: false, savedHash: draft.version,
    output: JSON.stringify({ ...receipt, status: 'read', structure: [[0, 'user text']] }) })
  expect((await invoke()).error.code).toBe('OUTCOME_UNKNOWN')
})
it('only authorizes PDF export as long as this exact session, window and disk version remain active', async () => {
  api.pdf.mockImplementation(async (_, __, ___, check) => {
    const before = check()
    api.owner.ref.diskHash = 'other'
    return [before, check()]
  })
  expect((await invoke('storage.exportPdf')).result).toEqual([draft.version, undefined])
})
