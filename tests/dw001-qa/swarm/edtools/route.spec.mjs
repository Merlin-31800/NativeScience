// Real closed storage, simulated dispatch boundary. No GUI or AI model.
import { afterAll, beforeAll, expect, it } from 'vitest'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { ToolRegistry } from '../../../../src/main/agent/tools/ToolRegistry'
import { wordTools, closeHeadlessSessions } from '../../../../src/main/agent/tools/wordTools'
import { docxCreateTool } from '../../../../src/main/agent/tools/docxTools'
import { DocxStorage } from '../../../../src/main/docx/storage'
import { setDesktopCapabilities } from '../../../../src/main/agent/runtime/desktopCapabilities'
import { requestsWordSelection } from '../../../../src/shared/docxWriting'

const base = resolve('.tmp/edtools')
mkdirSync(base, { recursive: true })
const root = mkdtempSync(join(base, 'run-'))
const registry = new ToolRegistry()
const storage = new DocxStorage({
  library: root, recovery: root, scope: () => ({ workspaceId: 'draft', root }),
  owns: () => false, pick: async () => null, saved: () => {},
})
const trace = []
let editor
let ready = true
let following = false
const call = (name, args, ctx = {}) => registry.executeTool('docx_' + name, args, {
  workspaceRoot: root, sessionId: 'writer', agentPath: '/root', toolCallId: randomUUID(), ...ctx,
})
const newFile = async (content = '<p>private</p>') => {
  const filePath = join(root, randomUUID() + '.docx')
  const made = await call('create', {filePath, draft:true, content})
  expect(made.error).toBeUndefined()
  expect(JSON.parse(made.output).status).toBe('created')
  trace.length = 0
  return filePath
}
const missing = (code = 'NO_EDITOR', message = code) => Object.assign(new Error(message), { code })
const insert = filePath => ({ filePath, afterBlockIndex:0, html:'<p>more</p>' })
beforeAll(() => {
  for (const tool of [docxCreateTool, ...wordTools]) registry.registerTool(tool)
  setDesktopCapabilities({
    isDocsEditorReady: () => ready,
    runDocsCommandForPath: async (cmd, file, payload, ctx) => {
      expect(ctx.sessionId).toBe(payload.sessionId)
      expect(ctx.toolCallId).toBe(payload.requestId)
      trace.push(cmd)
      if (cmd.startsWith('storage.')) {
        const result = await storage.tool(cmd, file, payload)
        return cmd === 'storage.commit' && following && ctx.draftPreview
          ? { ...result, followedDraft: true } : result
      }
      return editor(cmd, file, payload)
    },
  })
})
afterAll(() => {
  closeHeadlessSessions()
  setDesktopCapabilities(undefined)
  console.log('Synthetic storage evidence', root)
})

it('permits fresh creation next to an unrelated editor and never overwrites a target', async () => {
  const filePath = await newFile()
  const old = readFileSync(filePath)
  expect((await call('create', {filePath, draft:true, content:'<p>duplicate</p>'})).isError).toBe(true)
  expect(trace).toEqual(['storage.begin'])
  expect(readFileSync(filePath)).toEqual(old)
})
it('distinguishes literal text from a live selection target even in nested operations', async () => {
  for (const target of [{ scope:'selection' }, { selection:{} }, 'selection']) {
    expect(requestsWordSelection({ops:[{op:'setFont', target}]})).toBe(true)
  }
  expect(requestsWordSelection({afterBlockIndex:0, html:'selection'})).toBe(false)
  const filePath = await newFile('<p>selection</p>')
  editor = () => { throw missing() }
  const ops = [{op:'findReplace',find:'selection',replace:'choice'}]
  const changed = await call('apply_ops', {filePath,ops})
  expect(changed.error).toBeUndefined()
  expect(JSON.parse(changed.output).status).toBe('applied')
  expect(trace).toEqual(['draft_tool','storage.begin','storage.commit'])
})
it('waits on a followed draft before global readiness, preserving closed storage and selection rules', async () => {
  ready = false
  try {
    const offline = await newFile()
    following = true
    const filePath = await newFile()
    const ctx = {toolCallId:randomUUID()}
    const diskHash = createHash('sha256').update(readFileSync(filePath)).digest('hex')
    editor = async (cmd, file, payload) => {
      expect(cmd).toBe('draft_tool')
      expect(file).toBe(filePath)
      expect(payload.args.afterBlockIndex).toBe(0)
      return { mutated:true, diskHash, output:JSON.stringify({status:'applied',blocks:2,structure:[[0,'P'],[1,'P']]}) }
    }
    const result = await call('insert_content', insert(filePath), ctx)
    expect(JSON.parse(result.output).status).toBe('applied')
    expect((await call('insert_content', insert(filePath), ctx)).output).toBe('applied')
    expect((await call('replace_selection', {filePath,html:'<p>x</p>'})).error).toBe('NO_ANCHOR')
    expect(trace).toEqual(['draft_tool'])
    editor = () => { throw missing('GRANT_DENIED') }
    expect((await call('insert_content', insert(filePath))).error).toBe('GRANT_DENIED')
    expect(trace).toEqual(['draft_tool','draft_tool'])
    trace.length = 0
    following = false
    expect(JSON.parse((await call('insert_content', insert(offline))).output).blocks).toBe(2)
    expect(trace).toEqual(['storage.begin','storage.commit'])
  } finally {
    ready = true
    following = false
  }
})
it('accepts a verified native edit, filters metadata, suppresses replay and follows the new disk version', async () => {
  const filePath = await newFile()
  const updated = readFileSync(await newFile('<p>private</p><p>more</p>'))
  const diskHash = createHash('sha256').update(updated).digest('hex')
  editor = (cmd, file, payload) => {
    expect(cmd).toBe('draft_tool')
    expect(file).toBe(filePath)
    expect(payload.tool).toBe('insert_content')
    expect(payload.args).toEqual({afterBlockIndex:0,html:'<p>more</p>'})
    writeFileSync(file,updated)
    const output = JSON.stringify({status:'applied',blocks:2,structure:[[0,'P'],[1,'P']],deltaBlocks:1,private:'secret'})
    return {mutated:true,output,diskHash}
  }
  const ctx = {toolCallId:randomUUID()}
  const result = await call('insert_content', insert(filePath), ctx)
  expect(result.error).toBeUndefined()
  expect(JSON.parse(result.output)).toEqual({status:'applied',blocks:2,structure:[[0,'P'],[1,'P']],deltaBlocks:1})
  expect((await call('insert_content', insert(filePath),ctx)).output).toBe('applied')
  expect(trace).toEqual(['draft_tool'])
  editor = () => { throw missing() }
  const read = await call('get_context', {filePath})
  expect(JSON.parse(read.output).structure).toEqual([[0,'P'],[1,'P']])
  expect(trace).toEqual(['draft_tool','draft_tool','storage.begin'])
})
it('routes a verified missing owner to atomic storage, without exposing unrelated files', async () => {
  const filePath = await newFile()
  editor = () => { throw missing('NO_EDITOR','NO_LIVE_EDITOR_FOR_PATH') }
  const r = await call('insert_content',insert(filePath))
  expect(JSON.parse(r.output).blocks).toBe(2)
  expect(trace).toEqual(['draft_tool','storage.begin','storage.commit'])
  for (const ctx of [{sessionId:'other'},{agentId:'sub'},{agentPath:'/root/child'}]) {
    trace.length = 0
    const other = await call('get_context',{filePath},ctx)
    expect(JSON.parse(other.output)).toEqual({status:'read',blocks:2})
    expect(trace).toEqual(['read_document','storage.begin'])
  }
})
it('reads formatting of an opened draft without a selection and still protects other sessions', async () => {
  following = true
  try {
    const filePath = await newFile()
    const args = {filePath,startBlockIndex:0,endBlockIndex:0,includeFormatting:true,fields:['font','paragraph']}
    const formatting = { rows:[{blockIndex:0,font:{bold:true},paragraph:{}}], offset:0,nextOffset:null }
    editor = (cmd, file, payload) => {
      if (cmd !== 'draft_tool') throw missing('GRANT_DENIED')
      expect(payload.tool).toBe('read_blocks')
      return { mutated:false, output:JSON.stringify({status:'read',blocks:1,structure:[[0,'P']],formatting,private:'secret'}) }
    }
    const result = await call('read_blocks', args)
    expect(result.error).toBeUndefined()
    expect(JSON.parse(result.output).formatting.rows[0].font.bold).toBe(true)
    expect(result.output).not.toContain('secret')
    expect((await call('read_blocks', args, {sessionId:'other'})).isError).toBe(true)
    editor = () => { throw missing() }
    expect((await call('read_blocks', args)).isError).toBe(true)
    expect(trace).toEqual(['draft_tool','read_blocks','draft_tool'])
  } finally { following = false }
})
it('never falls back on denial, ambiguous failures, malformed replies or a selection', async () => {
  const filePath = await newFile()
  const old = readFileSync(filePath)
  for (const error of [missing('GRANT_DENIED'),missing('OUTCOME_UNKNOWN'),missing('PATH_MISMATCH'),
    missing('NO_EDITOR','invalid'),new Error('NO_EDITOR')]) {
    editor = () => { throw error }
    expect((await call('insert_content', insert(filePath))).isError).toBe(true)
  }
  editor = () => ({output:'secret',mutated:true})
  expect((await call('insert_content', insert(filePath))).error).toBe('OUTCOME_UNKNOWN')
  expect(trace).toEqual(Array(6).fill('draft_tool'))
  trace.length = 0
  editor = () => { throw missing() }
  expect((await call('apply_ops', {filePath,ops:[{op:'setFont',target:{scope:'selection'},bold:true}]})).isError).toBe(true)
  expect((await call('read_blocks', {filePath,includeFormatting:true,startBlockIndex:0,endBlockIndex:0})).isError).toBe(true)
  expect(trace).toEqual(['apply_ops','read_blocks'])
  expect(readFileSync(filePath)).toEqual(old)
})
