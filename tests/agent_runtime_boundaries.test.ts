import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import {
  applyDesktopSnapshot, canFallbackToHeadless, isDocsEditorReady,
  setDesktopCapabilities, runDocsCommandForPath, withDocumentExecution,
} from '../src/main/agent/runtime/desktopCapabilities'
import { SandboxGuard } from '../src/main/agent/sandbox/SandboxGuard'
import {
  closeRuntimeProcesses, getRuntimeProcesses, registerChildProcess, subscribeRuntimeProcesses,
} from '../src/main/agent/runtime/ProcessSupervisor'
import { connectMcpServers, closeMcpConnections, wrapMcpTool } from '../src/main/agent/tools/mcpTools'
import { ToolRegistry } from '../src/main/agent/tools/ToolRegistry'

const temporaryDirs: string[] = []
async function temporaryDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'nexus-runtime-'))
  temporaryDirs.push(dir)
  return dir
}
afterEach(async () => {
  setDesktopCapabilities()
  applyDesktopSnapshot({ ready: false, allowedRoots: [] })
  await closeMcpConnections()
  await closeRuntimeProcesses()
  await Promise.all(temporaryDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('Electron-free document runtime', () => {
  test('desktop snapshots grant and revoke external document roots without bypassing sensitive-file protection', async () => {
    const workspace = await temporaryDir()
    const external = await temporaryDir()
    const guard = new SandboxGuard({ workspaceRoot: workspace, allowTempDirs: false })
    expect(guard.validateFileTarget(path.join(external, 'report.docx')).passed).toBe(false)
    applyDesktopSnapshot({ ready: true, allowedRoots: [external] })
    expect(isDocsEditorReady()).toBe(true)
    expect(guard.validateFileTarget(path.join(external, 'report.docx')).passed).toBe(true)
    expect(guard.validateFileTarget(path.join(external, '.ssh', 'id_rsa')).passed).toBe(false)
    applyDesktopSnapshot({ ready: false, allowedRoots: [] })
    expect(guard.validateFileTarget(path.join(external, 'report.docx')).passed).toBe(false)
  })

  test('only explicit no-editor and path-mismatch failures permit offline fallback', async () => {
    await expect(runDocsCommandForPath('insert_content', 'example.docx', {})).rejects.toThrow('NO_LIVE_EDITOR_FOR_PATH:')
    expect(canFallbackToHeadless(new Error('NO_LIVE_EDITOR_FOR_PATH:example.docx'))).toBe(true)
    expect(canFallbackToHeadless(new Error('__path_mismatch__'))).toBe(true)
    expect(canFallbackToHeadless(Object.assign(new Error('missing editor'), { code: 'NO_EDITOR' }))).toBe(true)
    expect(canFallbackToHeadless(new Error('OUTCOME_UNKNOWN: document timed out'))).toBe(false)
    expect(canFallbackToHeadless(new Error('Tool input mentions NO_LIVE_EDITOR_FOR_PATH:'))).toBe(false)
  })

  test('document queue serializes sessions and skips cancelled queued work after a failed predecessor', async () => {
    const dir = await temporaryDir()
    const file = path.join(dir, 'report.docx')
    await writeFile(file, '')
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const order: number[] = []
    const first = withDocumentExecution(file, async () => { order.push(1); await gate; throw new Error('first failed') })
    const failure = first.catch(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 20))
    const controller = new AbortController()
    const second = withDocumentExecution(file, async () => { order.push(2) }, controller.signal)
    const cancelled = second.catch((error) => error)
    const third = withDocumentExecution(file, async () => { order.push(3) })
    controller.abort()
    release()
    await failure
    expect((await cancelled).message).toContain('cancelled before invocation')
    await third
    expect(order).toEqual([1, 3])
  })

  test('live mutation save failure cannot replay the mutation against headless disk state', async () => {
    const { buildBlankDocx } = await import('../src/packages/docx-engine')
    const { wordTools } = await import('../src/main/agent/tools/wordTools')
    const dir = await temporaryDir()
    const file = path.join(dir, 'report.docx')
    const before = Buffer.from(await buildBlankDocx())
    await writeFile(file, before)
    const commands: string[] = []
    setDesktopCapabilities({
      isDocsEditorReady: () => true,
      runDocsCommand: async () => undefined,
      runDocsCommandForPath: async (command) => {
        commands.push(command)
        if (command === 'save_document') throw Object.assign(new Error('NO_LIVE_EDITOR_FOR_PATH:editor switched'), { code: 'NO_EDITOR' })
        return { mutated: true, output: 'edited in visible canvas' }
      },
      notifyFocusWordDoc: () => {}, notifyWordFileChanged: () => {},
    })
    await expect(wordTools.find((tool) => tool.name === 'docx_insert_content')!.execute({ filePath: file, html: '<p>never replay</p>' }, { workspaceRoot: dir })).rejects.toThrow('saving could not be confirmed')
    expect(commands).toEqual(['insert_content', 'save_document'])
    expect(await readFile(file)).toEqual(before)
  })
})

describe('runtime process ownership', () => {
  test('shutdown terminates a real shell descendant and emits spawn/exit ownership', async () => {
    const events: string[] = []
    const unsubscribe = subscribeRuntimeProcesses((event) => events.push(event.type))
    const child = spawn('node', ['-e', `const {spawn}=require('node:child_process'); const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}); console.log(child.pid); setInterval(()=>{},1000);`], { windowsHide: true })
    registerChildProcess(child, { kind: 'shell', sessionId: 'test' })
    const descendantPid = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('child did not start')), 5000)
      child.stdout.once('data', (chunk) => { clearTimeout(timer); resolve(Number(chunk.toString().trim())) })
      child.once('error', reject)
    })
    expect(getRuntimeProcesses().some((item) => item.pid === child.pid)).toBe(true)
    await closeRuntimeProcesses()
    const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
    for (let attempt = 0; attempt < 30 && alive(descendantPid); attempt++) await new Promise((resolve) => setTimeout(resolve, 50))
    expect(alive(descendantPid)).toBe(false)
    expect(getRuntimeProcesses()).toEqual([])
    expect(events).toContain('spawn')
    expect(events).toContain('exit')
    unsubscribe()
  }, 10000)

  test('MCP preserves schemas, propagates cancellation and defaults to serialized execution', async () => {
    const controller = new AbortController()
    let receivedSignal: AbortSignal | undefined
    const schema = { type: 'object', properties: { count: { type: 'integer' } }, required: ['count'] }
    const tool = wrapMcpTool('example', { name: 'counter', inputSchema: schema }, async (_name, _args, signal) => {
      receivedSignal = signal
      return { content: [{ type: 'text', text: 'ok' }] }
    })
    expect(tool.parametersJsonSchema).toEqual(schema)
    expect(tool.isConcurrencySafe?.()).toBe(false)
    expect(await tool.execute({ count: 1 }, { workspaceRoot: '.', signal: controller.signal })).toBe('ok')
    expect(receivedSignal).toBe(controller.signal)
  })

  test('MCP connection summary owns and closes a real configured stdio server', async () => {
    const dir = await temporaryDir()
    const script = path.join(dir, 'server.cjs')
    await writeFile(script, `require('node:readline').createInterface({input:process.stdin}).on('line',line=>{const q=JSON.parse(line); if(q.id===undefined)return; let result={}; if(q.method==='initialize')result={protocolVersion:q.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'test',version:'1'}}; if(q.method==='tools/list')result={tools:[{name:'echo',inputSchema:{type:'object',properties:{text:{type:'string'}},required:['text']}}]}; if(q.method==='tools/call')result={content:[{type:'text',text:q.params.arguments.text}]}; console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result}));});`)
    await mkdir(path.join(dir, '.nexus'))
    await writeFile(path.join(dir, '.nexus', 'mcp.json'), JSON.stringify({ mcpServers: { test: { command: 'node', args: [script] } } }))
    const registry = new ToolRegistry()
    const summary = await connectMcpServers(dir, registry)
    expect(summary.failed).toEqual([])
    expect(summary.connected).toEqual(['test'])
    expect(getRuntimeProcesses().some((item) => item.kind === 'mcp')).toBe(true)
    expect(await registry.getTool('mcp__test__echo')!.execute({ text: 'real transport' }, { workspaceRoot: dir })).toBe('real transport')
    await summary.close()
    await summary.close()
    expect(getRuntimeProcesses()).toEqual([])
  }, 10000)

  test('MCP child ownership is published before a stalled initialization and teardown cancels startup', async () => {
    const dir = await temporaryDir()
    const script = path.join(dir, 'stalled.cjs')
    await writeFile(script, `process.stdin.resume(); setInterval(()=>{},1000);`)
    await mkdir(path.join(dir, '.nexus'))
    await writeFile(path.join(dir, '.nexus', 'mcp.json'), JSON.stringify({ mcpServers: { stalled: { command: 'node', args: [script] } } }))
    const registry = new ToolRegistry()
    const connecting = connectMcpServers(dir, registry)
    for (let attempt = 0; attempt < 50 && !getRuntimeProcesses().some((item) => item.serverName === 'stalled'); attempt++) await new Promise((resolve) => setTimeout(resolve, 20))
    expect(getRuntimeProcesses().some((item) => item.serverName === 'stalled')).toBe(true)
    await closeMcpConnections(registry)
    const summary = await connecting
    expect(summary.connected).toEqual([])
    expect(summary.failed.length).toBe(1)
    expect(getRuntimeProcesses()).toEqual([])
  }, 10000)
})
