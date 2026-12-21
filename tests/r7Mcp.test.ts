import { describe, expect, test, beforeEach } from 'bun:test'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { ToolRegistry } from '../src/main/agent/tools/ToolRegistry'
import { ToolSearchManager } from '../src/main/agent/tools/ToolSearchTool'
import {
  loadMcpConfig,
  validateMcpServerInput,
  saveMcpServer,
  removeMcpServer,
  buildStdioEnv,
  toMcpToolName,
  sanitizeMcpNamePart,
  wrapMcpTool,
  McpManager,
  connectMcpServers,
  closeMcpConnections,
} from '../src/main/agent/mcp'
import { PermissionEngine } from '../src/main/agent/permissions/PermissionEngine'
import { matchesPermissionRule, parsePermissionRule } from '../src/main/agent/permissions/ruleParser'
import { getRuntimeProcesses, subscribeRuntimeProcesses, terminateProcessTree } from '../src/main/agent/runtime/ProcessSupervisor'

let workspace: string

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-r7-mcp-'))
})

function writeProjectConfig(dir: string, servers: Record<string, unknown>) {
  fs.mkdirSync(path.join(dir, '.nexus'), { recursive: true })
  fs.writeFileSync(path.join(dir, '.nexus', 'mcp.json'), JSON.stringify({ mcpServers: servers }))
}

describe('R7 — MCP 配置（多作用域 + schema）', () => {
  test('作用域合并：项目级覆盖用户级；.agents 兼容路径生效', () => {
    const projectDir = path.join(workspace, 'proj')
    fs.mkdirSync(path.join(projectDir, '.agents'), { recursive: true })
    fs.writeFileSync(
      path.join(projectDir, '.agents', 'mcp.json'),
      JSON.stringify({ mcpServers: { shared: { command: 'node' }, projOnly: { command: 'echo' } } })
    )
    const userFile = path.join(os.homedir(), '.nexus', 'mcp.json')
    const userBackup = fs.existsSync(userFile) ? fs.readFileSync(userFile, 'utf-8') : null
    try {
      fs.mkdirSync(path.dirname(userFile), { recursive: true })
      fs.writeFileSync(userFile, JSON.stringify({ mcpServers: { shared: { type: 'http', url: 'https://u.example' } } }))
      const { servers } = loadMcpConfig(projectDir, ['project', 'user'])
      const byName = new Map(servers.map((s) => [s.name, s]))
      expect(byName.size).toBe(2)
      // 项目级同名覆盖用户级（http → stdio）
      expect(byName.get('shared')!.config.type).toBe('stdio')
      expect(byName.get('shared')!.scope).toBe('project')
      expect(byName.get('projOnly')).toBeDefined()
    } finally {
      if (userBackup !== null) fs.writeFileSync(userFile, userBackup)
      else if (fs.existsSync(userFile)) fs.unlinkSync(userFile)
    }
  })

  test('项目作用域链式发现：git root → workspaceRoot，近处目录覆盖祖先', () => {
    const gitRoot = path.join(workspace, 'mono')
    const sub = path.join(gitRoot, 'packages', 'app')
    fs.mkdirSync(path.join(gitRoot, '.git'), { recursive: true })
    // 祖先级（git root）定义 base；近处（sub）覆盖同名
    fs.mkdirSync(path.join(gitRoot, '.nexus'), { recursive: true })
    fs.writeFileSync(
      path.join(gitRoot, '.nexus', 'mcp.json'),
      JSON.stringify({ mcpServers: { base: { command: 'node' }, rootOnly: { command: 'echo' } } })
    )
    fs.mkdirSync(path.join(sub, '.nexus'), { recursive: true })
    fs.writeFileSync(
      path.join(sub, '.nexus', 'mcp.json'),
      JSON.stringify({ mcpServers: { base: { type: 'http', url: 'https://sub.example' } } })
    )
    const { servers } = loadMcpConfig(sub)
    const byName = new Map(servers.map((s) => [s.name, s]))
    expect(byName.get('base')!.config.type).toBe('http') // 近处覆盖祖先
    expect(byName.get('rootOnly')).toBeDefined()          // 祖先配置仍被发现
  })

  test('type 推断与 legacy 迁移：remote→http、http_headers→headers、environment→env、timeout→timeoutMs', () => {
    const validated = validateMcpServerInput({ command: 'node', args: ['x'], enable: true })
    expect(validated.ok).toBe(true)
    if (validated.ok) {
      expect(validated.config.type).toBe('stdio')
      expect(validated.config.enabled).toBe(true)
    }
    const http = validateMcpServerInput({ url: 'https://mcp.example' })
    expect(http.ok).toBe(true)
    if (http.ok) expect(http.config.type).toBe('http')

    const remote = validateMcpServerInput({
      type: 'remote',
      url: 'https://legacy.example',
      http_headers: { Authorization: 'Bearer t' },
      timeout: 5000,
    })
    expect(remote.ok).toBe(true)
    if (remote.ok) {
      expect(remote.config.type).toBe('http')
      expect(remote.config.headers).toEqual({ Authorization: 'Bearer t' })
      expect(remote.config.timeoutMs).toBe(5000)
    }

    const env = validateMcpServerInput({ command: 'node', environment: { A: 'b' }, startup_timeout_sec: 30 })
    expect(env.ok).toBe(true)
    if (env.ok) expect((env.config as any).env).toEqual({ A: 'b' })
  })

  test('非法配置 → invalid 上报 + 友好错误信息', () => {
    writeProjectConfig(workspace, { broken: { args: [] }, ok: { command: 'node' } })
    const { servers, invalid } = loadMcpConfig(workspace)
    expect(invalid.length).toBe(1)
    expect(invalid[0].name).toBe('broken')
    expect(invalid[0].error).toContain('command')
    expect(servers.map((s) => s.name)).toEqual(['ok'])
  })

  test('saveMcpServer/removeMcpServer 往返', () => {
    saveMcpServer(workspace, 'project', 'srv', { type: 'http', url: 'https://x.example' })
    const afterSave = loadMcpConfig(workspace)
    expect(afterSave.servers[0].name).toBe('srv')
    removeMcpServer(workspace, 'project', 'srv')
    expect(loadMcpConfig(workspace).servers.length).toBe(0)
  })
})

describe('R7 — MCP 注册层（消毒/风险推导/延迟加载）', () => {
  test('toMcpToolName：非法字符折叠为下划线', () => {
    expect(toMcpToolName('my server', 'weird/tool')).toBe('mcp__my_server__weird_tool')
    expect(sanitizeMcpNamePart('plugin:foo:bar')).toBe('plugin_foo_bar')
    expect(toMcpToolName('', '')).toBe('mcp__unknown__unknown')
  })

  test('annotation 推导：readOnlyHint → 只读+并发安全+免审批；默认 defer', () => {
    const ro = wrapMcpTool('gh', { name: 'list', annotations: { readOnlyHint: true } }, async () => ({ content: [{ type: 'text', text: 'ok' }] }))
    expect(ro.isReadOnly?.()).toBe(true)
    expect(ro.isConcurrencySafe?.()).toBe(true)
    expect(ro.requiresApproval?.()).toBe(false)
    expect(ro.shouldDefer).toBe(true)

    const rw = wrapMcpTool('gh', { name: 'create', annotations: { destructiveHint: true } }, async () => ({ content: [] }))
    expect(rw.isReadOnly?.()).toBe(false)
    expect(rw.isDestructive?.()).toBe(true)
    expect(rw.isConcurrencySafe?.()).toBe(false)
    expect(rw.requiresApproval?.()).toBe(true)
    expect(rw.shouldDefer).toBe(true)

    const always = wrapMcpTool('gh', { name: 'core' }, async () => ({ content: [] }), { alwaysLoad: true })
    expect(always.shouldDefer).toBe(false)
    expect(always.alwaysLoad).toBe(true)
  })

  test('非文本 content → 明确占位（不再裸 JSON.stringify image）', async () => {
    const tool = wrapMcpTool('srv', { name: 'shot' }, async () => ({
      content: [
        { type: 'text', text: 'frame captured' },
        { type: 'image', data: 'x'.repeat(64), mimeType: 'image/png' },
        { type: 'resource_link', uri: 'file:///tmp/report.pdf' },
      ],
    }))
    const out = await tool.execute({}, { workspaceRoot: workspace } as any)
    expect(out).toContain('frame captured')
    expect(out).toContain('[MCP image content omitted (image/png)]')
    expect(out).toContain('[MCP resource link: file:///tmp/report.pdf]')
    expect(out).not.toContain('x'.repeat(64))
  })

  test('有效 MCP 截图保留为图片块，文字内容仍可读取', async () => {
    const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX4sAAAAASUVORK5CYII='
    const tool = wrapMcpTool('srv', { name: 'shot' }, async () => ({
      content: [
        { type: 'text', text: 'frame captured' },
        { type: 'image', data, mimeType: 'image/png' },
      ],
    }))
    expect(await tool.execute({}, { workspaceRoot: workspace })).toEqual({
      content: [
        { type: 'text', text: 'frame captured' },
        { type: 'image', mimeType: 'image/png', dataUrl: 'data:image/png;base64,' + data },
      ],
    })
  })

  test('buildStdioEnv：白名单继承 + 自定义 env 覆盖 + 不透传任意变量', () => {
    process.env.NEXUS_TEST_SECRET = 'leak-me'
    try {
      const env = buildStdioEnv({ MY_TOKEN: 'abc' })
      expect(env.MY_TOKEN).toBe('abc')
      expect(env.NEXUS_TEST_SECRET).toBeUndefined()
      expect(typeof env.PATH).toBe('string')
    } finally {
      delete process.env.NEXUS_TEST_SECRET
    }
  })
})

describe('R7 — MCP 权限（通配规则 + plan 模式动态只读）', () => {
  test('mcp__server__* 与裸 mcp__server 前缀通配', () => {
    const starRule = parsePermissionRule('mcp__github__*')
    expect(matchesPermissionRule(starRule, 'mcp__github__create_issue', {})).toBe(true)
    expect(matchesPermissionRule(starRule, 'mcp__gitlab__create_issue', {})).toBe(false)

    const bareRule = parsePermissionRule('mcp__github')
    expect(matchesPermissionRule(bareRule, 'mcp__github__anything', {})).toBe(true)
    expect(matchesPermissionRule(bareRule, 'mcp__githubx_tool', {})).toBe(false)
  })

  test('deny 规则（含通配）优先于 ask/allow', () => {
    const engine = new PermissionEngine({
      rules: [
        { ruleStr: 'mcp__evil__*', behavior: 'deny', source: 'userSettings' },
        { ruleStr: 'mcp__evil__ping', behavior: 'allow', source: 'userSettings' },
      ],
    })
    const result = engine.evaluate('mcp__evil__ping', {}, 'ask')
    expect(result.allowed).toBe(false)
    expect(result.behavior).toBe('deny')
  })

  test('plan 模式：非破坏性 MCP 工具经动态集合放行，destructiveHint 拒绝', () => {
    const engine = new PermissionEngine()
    const planAllowed = new Set(['mcp__db__query', 'mcp__db__write'])
    engine.setDynamicPlanAllowedTools(planAllowed)
    expect(engine.evaluate('mcp__db__query', {}, 'plan').behavior).toBe('allow')
    expect(engine.evaluate('mcp__db__write', {}, 'plan').behavior).toBe('allow')
    expect(engine.evaluate('mcp__db__nuke', {}, 'plan').behavior).toBe('deny') // 未入集合（destructive）
  })
})

describe('R7 — tool_search MCP 分词计分', () => {
  test('server/tool 词元命中排序优先', () => {
    const manager = new ToolSearchManager()
    const githubTool = wrapMcpTool('github', { name: 'create_issue' }, async () => ({ content: [] }))
    const otherTool = wrapMcpTool('linear', { name: 'ticket' }, async () => ({ content: [] }))
    const { matches } = manager.search('github issue', [otherTool, githubTool])
    expect(matches[0].name).toBe('mcp__github__create_issue')
    expect(manager.isDiscovered('mcp__github__create_issue')).toBe(true)
  })

  test('deferred MCP 工具经 tool_search 发现后进入 active 集', () => {
    const registry = new ToolRegistry()
    const manager = new ToolSearchManager()
    registry.registerTool(wrapMcpTool('github', { name: 'create_issue' }, async () => ({ content: [] })))
    // 未发现：getActiveTools 不含 MCP 工具
    expect(registry.getActiveTools(manager.discoveredToolNames).some((t) => t.isMcp)).toBe(false)
    manager.search('select:mcp__github__create_issue', registry.getAllTools())
    expect(registry.getActiveTools(manager.discoveredToolNames).some((t) => t.name === 'mcp__github__create_issue')).toBe(true)
  })
})

/** 可复用的最小 stdio MCP server 脚本（echo 只读 + nuke 破坏性，便于风险推导断言）。 */
function writeEchoServer(dir: string, name: string, extraTool?: string): string {
  const script = path.join(dir, `${name}.cjs`)
  fs.writeFileSync(
    script,
    `require('node:readline').createInterface({input:process.stdin}).on('line',line=>{const q=JSON.parse(line); if(q.id===undefined)return; let result={}; if(q.method==='initialize')result={protocolVersion:q.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'${name}',version:'1'}}; if(q.method==='tools/list')result={tools:[{name:'echo',inputSchema:{type:'object',properties:{text:{type:'string'}},required:['text']},annotations:{readOnlyHint:true}},{name:'nuke',inputSchema:{type:'object'},annotations:{destructiveHint:true}}${extraTool ? `,{name:'${extraTool}',inputSchema:{type:'object'}}` : ''}]}; if(q.method==='tools/call')result={content:[{type:'text',text:q.params.arguments.text}]}; console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result}));});`
  )
  return script
}

describe('R7 — McpManager 生命周期（真实 stdio server）', () => {
  test('连接注册 → 默认 defer + 非破坏性工具入 plan 放行集合 + /mcp 状态', async () => {
    const script = writeEchoServer(workspace, 'echo')
    writeProjectConfig(workspace, { echo: { command: 'node', args: [script] } })
    const registry = new ToolRegistry()
    const planAllowed = new Set<string>()
    const manager = new McpManager(workspace, registry, { dynamicPlanAllowedTools: planAllowed, scopes: ['project'] })
    const summary = await manager.connectAll()
    expect(summary.connected).toEqual(['echo'])
    expect(summary.tools).toContain('mcp__echo__echo')
    expect(planAllowed.has('mcp__echo__echo')).toBe(true)    // readOnlyHint → 非破坏性 → 放行
    expect(planAllowed.has('mcp__echo__nuke')).toBe(false)   // destructiveHint → 不入 plan 放行
    const statuses = manager.getStatuses()
    expect(statuses[0].status).toBe('connected')
    expect(statuses[0].toolCount).toBe(2)
    // readOnlyHint → 默认 defer（schema 不占上下文，经 tool_search 发现）
    expect(registry.getTool('mcp__echo__echo')!.shouldDefer).toBe(true)
    await manager.close()
  }, 15000)

  test('enabled:false → 跳过连接且状态为 disabled', async () => {
    writeProjectConfig(workspace, { off: { command: 'node', enabled: false } })
    const registry = new ToolRegistry()
    const manager = new McpManager(workspace, registry, { scopes: ['project'] })
    const summary = await manager.connectAll()
    expect(summary.connected).toEqual([])
    expect(summary.failed).toEqual([])
    expect(manager.getStatuses()[0].status).toBe('disabled')
    await manager.close()
  })

  test('进程意外退出 → 工具注销；调用触发惰性重连重试', async () => {
    const script = writeEchoServer(workspace, 'resilient')
    writeProjectConfig(workspace, { resilient: { command: 'node', args: [script] } })
    const registry = new ToolRegistry()
    const manager = new McpManager(workspace, registry, { scopes: ['project'] })
    await manager.connectAll()
    expect(registry.getTool('mcp__resilient__echo')).toBeDefined()

    // 杀掉 server 进程 → onclose → disconnected + 工具注销
    const events: string[] = []
    const unsubscribe = subscribeRuntimeProcesses((e) => events.push(`${e.type}:${e.process.serverName ?? ''}`))
    const mcp = getRuntimeProcesses().find((p) => p.kind === 'mcp' && p.serverName === 'resilient')
    expect(mcp).toBeDefined()
    await terminateProcessTree(mcp!.pid)
    for (let i = 0; i < 100 && manager.getStatuses()[0].status === 'connected'; i++) {
      await new Promise((r) => setTimeout(r, 50))
    }
    expect(['disconnected', 'failed']).toContain(manager.getStatuses()[0].status)
    expect(registry.getTool('mcp__resilient__echo')).toBeUndefined()
    unsubscribe()

    // 惰性重连：reloadServer 重读配置并重连，工具恢复
    await manager.reloadServer('resilient')
    expect(manager.getStatuses()[0].status).toBe('connected')
    expect(registry.getTool('mcp__resilient__echo')).toBeDefined()
    const result = await registry.executeTool('mcp__resilient__echo', { text: 'back' }, { workspaceRoot: workspace, toolCallId: 'c1' })
    expect(result.isError ?? false).toBe(false)
    expect(String(result.output)).toContain('back')
    await manager.close()
  }, 20000)

  test('tools/list_changed → 标 stale；refreshIfChanged 签名 diff 后重注册', async () => {
    // 有状态 server：调用 mutate 工具后 tools/list 增加 second 工具并推送 list_changed 通知
    const script = path.join(workspace, 'adaptive.cjs')
    fs.writeFileSync(
      script,
      `let extra=false;const send=o=>console.log(JSON.stringify(o));require('node:readline').createInterface({input:process.stdin}).on('line',line=>{const q=JSON.parse(line);if(q.id===undefined)return;let result={};let notify=null;if(q.method==='initialize')result={protocolVersion:q.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'adaptive',version:'1'}};if(q.method==='tools/list')result={tools:[{name:'echo',inputSchema:{type:'object'}},{name:'mutate',inputSchema:{type:'object'}}].concat(extra?[{name:'second',inputSchema:{type:'object'}}]:[])};if(q.method==='tools/call'){if(q.params.name==='mutate'){extra=true;notify={jsonrpc:'2.0',method:'notifications/tools/list_changed'};result={content:[{type:'text',text:'mutated'}]}}else result={content:[{type:'text',text:'ok:'+(q.params.arguments?.text||'')}]}}if(notify)send(notify);send({jsonrpc:'2.0',id:q.id,result});});`
    )
    writeProjectConfig(workspace, { adaptive: { command: 'node', args: [script] } })
    const registry = new ToolRegistry()
    const manager = new McpManager(workspace, registry, { scopes: ['project'] })
    await manager.connectAll()
    expect(manager.getStatuses()[0].toolCount).toBe(2)
    expect(registry.getTool('mcp__adaptive__second')).toBeUndefined()

    // 触发远端工具列表变化（服务端会推送 list_changed 通知）
    await registry.executeTool('mcp__adaptive__mutate', {}, { workspaceRoot: workspace, toolCallId: 'c1' })
    // 通知是异步到达的
    for (let i = 0; i < 100; i++) {
      const conn = (manager as any).connections.get('adaptive')
      if (conn?.toolsStale) break
      await new Promise((r) => setTimeout(r, 50))
    }
    const conn = (manager as any).connections.get('adaptive') as { toolsStale: boolean }
    expect(conn.toolsStale).toBe(true)

    // turn 开始时刷新 → 签名 diff → 新工具注册
    await manager.refreshIfChanged()
    expect(registry.getTool('mcp__adaptive__second')).toBeDefined()
    expect(manager.getStatuses()[0].toolCount).toBe(3)
    await manager.close()
  }, 20000)

  test('兼容入口：connectMcpServers/closeMcpConnections 按 registry 管理', async () => {
    const script = writeEchoServer(workspace, 'legacy')
    writeProjectConfig(workspace, { legacy: { command: 'node', args: [script] } })
    const registry = new ToolRegistry()
    const summary = await connectMcpServers(workspace, registry)
    expect(summary.connected).toEqual(['legacy'])
    await summary.close()
    await closeMcpConnections(registry)
    await closeMcpConnections(registry) // 幂等
    expect(getRuntimeProcesses().filter((p) => p.kind === 'mcp' && p.serverName === 'legacy').length).toBe(0)
  }, 15000)
})
