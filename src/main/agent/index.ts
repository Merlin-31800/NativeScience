import { AgentEngine, AgentEngineOptions } from './core/AgentEngine'
import {
  viewFileTool,
  writeToFileTool,
  replaceFileContentTool,
  listDirectoryTool
} from './tools/fileTools'
import { runCommandTool } from './tools/commandTool'
import { globTool, grepTool } from './tools/globGrepTools'
import { docxCreateTool } from './tools/docxTools'
import { wordTools, openHeadlessSessionForTool } from './tools/wordTools'
import {
  docxImageSearchTool,
  docxGenerateImageTool,
  createDocxWriteDocumentTool,
} from './tools/wordCloudTools'
import { writeGenerated } from '../docx/headless/headlessDocument'
import { createAgentTool } from './tools/agentTool'
import { createSubagentTools, loadAgentRoles, SubagentManager } from './subagents'
import { createSessionReadTool, createSessionListTool } from './tools/sessionTools'
import {
  createMemoriesListTool,
  createMemoriesReadTool,
  createMemoriesSearchTool
} from './tools/memoryTools'
import { createToolSearchTool } from './tools/ToolSearchTool'
import { notebookEditTool } from './tools/notebookTool'
import { askUserQuestionTool } from './tools/askUserQuestionTool'
import { enterPlanModeTool, exitPlanModeTool } from './tools/planModeTools'
import { createSkillTool } from './tools/skillTool'
import { taskCreateTool, taskListTool, taskOutputTool, taskStopTool } from './tools/taskTools'
import { connectMcpServers, closeMcpConnections, ensureMcpManager } from './tools/mcpTools'
import { cronCreateTool, cronListTool, cronDeleteTool, cronUpdateTool, registerCronRunner } from './tools/cronTools'
import { viewImageTool } from './tools/viewImageTool'
import { todoWriteTool, todoReadTool, webFetchTool, webSearchTool } from './tools/coreTools'
import { browserTaskTool, browserPlanTool, browserExecutePlanTool } from './tools/browserTools'
import { taskItemCreateTool, taskItemGetTool, taskItemUpdateTool, taskItemListTool } from './tools/taskListTools'
import path from 'node:path'


export * from './core/AgentEngine'
export * from './tools/ToolRegistry'
export * from './tools/ToolResultStorage'
export * from './tools/ToolHooks'
export * from './tools/ToolSearchTool'
export * from './tools/fileTools'
export * from './tools/commandTool'
export * from './tools/viewImageTool'
export * from './tools/globGrepTools'
export * from './tools/docxTools'
export * from './tools/wordTools'
export * from './tools/wordCloudTools'
export * from './tools/agentTool'
export { createSkillTool } from './tools/skillTool'
export * from './providers/LLMProvider'
export * from './commands'
export * from './skills'
export * from './mcp'
export * from './subagents'
export * from './permissions'
export * from './sandbox'
export * from './memory'


export function createDefaultAgentEngine(options: AgentEngineOptions): AgentEngine {
  // Production engines use LLM-based memory extraction (1:1 Claude Code);
  // direct construction (tests, CLI) keeps the zero-cost regex default.
  const engine = new AgentEngine({ ...options, memoryExtraction: options.memoryExtraction ?? 'llm' })
  const registry = engine.getToolRegistry()

  // Register standard ACI tools
  registry.registerTool(viewFileTool)
  registry.registerTool(writeToFileTool)
  registry.registerTool(replaceFileContentTool)
  registry.registerTool(listDirectoryTool)
  registry.registerTool(runCommandTool)
  registry.registerTool(globTool)
  registry.registerTool(grepTool)
  registry.registerTool(viewImageTool)

  // R5 core tool parity: TodoWrite / TodoRead / WebFetch / WebSearch
  registry.registerTool(todoWriteTool)
  registry.registerTool(todoReadTool)
  // 官方 Task 四件套(todo-tracking):TaskCreate/Get/Update/List,四态含 deleted
  registry.registerTool(taskItemCreateTool)
  registry.registerTool(taskItemGetTool)
  registry.registerTool(taskItemUpdateTool)
  registry.registerTool(taskItemListTool)
  registry.registerTool(webFetchTool)
  registry.registerTool(webSearchTool)
  registry.registerTool(browserTaskTool)
  registry.registerTool(browserPlanTool)
  registry.registerTool(browserExecutePlanTool)

  // CM-1 Codex memories 对齐:有界摘要注入(MemoryManager summary mode)+
  // 按需检索三件套(codex-rs/ext/memories backend.list/read/search 语义)。
  // J3A: Cats profile 的唯一记忆 owner 是 Cats sidecar memory，不暴露 native
  // 项目记忆检索工具；native profile 保持原样。
  if (options.systemPromptProfile?.kind !== 'cats') {
    registry.registerTool(createMemoriesListTool(() => engine.getMemoryManager()))
    registry.registerTool(createMemoriesReadTool(() => engine.getMemoryManager()))
    registry.registerTool(createMemoriesSearchTool(() => engine.getMemoryManager()))
  }

  // R6 tool parity: NotebookEdit / AskUserQuestion / PlanMode / Skill / Task 系列
  registry.registerTool(notebookEditTool)
  registry.registerTool(askUserQuestionTool)
  registry.registerTool(enterPlanModeTool)
  registry.registerTool(exitPlanModeTool)
  registry.registerTool(createSkillTool({ getAllowedSkills: () => engine.getAllowedSkills() }))
  registry.registerTool(taskCreateTool)
  registry.registerTool(taskListTool)
  registry.registerTool(taskOutputTool)
  registry.registerTool(taskStopTool)

  // R7 Cron 四件套（1:1 cc ScheduleCronTool 家族，核心版）
  registry.registerTool(cronCreateTool)
  registry.registerTool(cronListTool)
  registry.registerTool(cronDeleteTool)
  registry.registerTool(cronUpdateTool)

  // R7 MCP 客户端：多作用域配置（项目 .nexus/.agents + 用户 ~/.nexus/~/.agents）、
  // stdio/http/sse 三传输、默认延迟加载（tool_search 发现）、非破坏性工具注入
  // plan 模式放行集合；连接后台进行，不阻塞启动。
  const mcpPlanAllowed = new Set<string>()
  engine.getPermissionEngine().setDynamicPlanAllowedTools(mcpPlanAllowed)
  const mcpManager = ensureMcpManager(registry, options.workspaceRoot, {
    dynamicPlanAllowedTools: mcpPlanAllowed,
    scopes: ['project', 'user'],
  })
  engine.setMcpRefresher(() => mcpManager.refreshIfChanged())
  const mcpConnection = connectMcpServers(options.workspaceRoot, registry, {
    dynamicPlanAllowedTools: mcpPlanAllowed,
  }).then((summary) => {
    if (summary.connected.length || summary.failed.length) {
      console.log(
        `[MCP] connected: ${summary.connected.join(', ') || 'none'} | tools: ${summary.tools.length} | failed: ${summary.failed.map((f) => `${f.name}(${f.error})`).join(', ') || 'none'}`
      )
    }
    return summary
  })
  engine.addDisposer(async () => {
    engine.setMcpRefresher(undefined)
    await closeMcpConnections(registry)
    await (await mcpConnection).close()
  })
  void mcpConnection.catch((error) => console.warn('[MCP] connection initialization failed:', error instanceof Error ? error.message : String(error)))

  // Register Word (.docx) tools.
  // R8-C: the GenOffice AGENT_TOOLS catalog (29 sync tools, schemas 1:1 with
  // the renderer, live-canvas-first routing with a jsdom headless fallback).
  // The legacy docx_* executors stay in tools/docxTools.ts as unregistered
  // implementation-level test subjects; docx_create awaits its R8-D
  // create_document alignment.
  for (const tool of wordTools) {
    registry.registerTool(tool)
  }
  registry.registerTool(docxCreateTool)

  // R8-D async/cloud tail of the GenOffice catalog
  registry.registerTool(docxImageSearchTool)
  registry.registerTool(docxGenerateImageTool)
  registry.registerTool(
    createDocxWriteDocumentTool({
      getProvider: () => engine.getProvider(),
      openSession: openHeadlessSessionForTool,
      writeGenerated,
    }),
  )

  // R9 multi-agent system (Codex MAv1 semantics, 契约-子代理系统R9):
  // role discovery (.nexus/agents + ~/.nexus/agents, user wins over built-ins),
  // async spawn/mailbox/wait lifecycle, depth-1 tool scoping, concurrency 6.
  const { roles: agentRoles, warnings: roleWarnings } = loadAgentRoles(options.workspaceRoot)
  for (const warning of roleWarnings) {
    console.warn(`[subagents] role file ignored: ${warning}`)
  }
  const subagentManager = new SubagentManager({
    workspaceRoot: options.workspaceRoot,
    toolRegistry: registry,
    getProvider: () => engine.getProvider(),
    providerConfig: options.providerConfig,
    promptCacheKey: engine.getPromptCacheKey(options.sessionId),
    persistencePath: options.sessionId
      ? path.join(options.workspaceRoot, '.nexus', 'sessions', options.sessionId, 'subagents.json')
      : undefined,
    multiAgentV2: true,
    agentPath: '/root',
    serviceTier: options.serviceTier ?? options.providerConfig?.serviceTier,
    rolloutBudget: options.rolloutBudget,
    notifyStatus: options.subagentHooks?.onStatus,
    runHook: options.subagentHooks?.runHook,
    getExecutionContext: () => ({
      permissionMode: engine.getPermissionMode(),
      permissionEngine: engine.getPermissionEngine(),
      sandboxGuard: engine.getSandboxGuard(),
      approvalStore: engine.getApprovalStore(),
      onApprovalRequired: (request) => engine.requestApproval(request),
    }),
    roles: agentRoles,
    // R9: 子代理继承父引擎的项目指令/skills/memory 段(Codex AGENTS.md 继承)。
    getInheritedInstructions: () => engine.getSubagentContextSections(),
    // R9: 终态通知入队引擎,turn 开始冲刷/turn 内模型请求边界注入(Codex V1
    // SubagentNotification inject-without-turn 语义)。只带状态不带内容,
    // 模型经 wait_agent 收割。
    notifyTerminal: (n) => {
      engine.queueSubagentNotification(
        `[subagent_notification] ${JSON.stringify(n)} (collect results with wait_agent)`
      )
    },
    // R10 (O2): 子代理转录持久化——桌面宿主两个值齐备即落盘;server 网关不传
    // (其子代理随 turn dispose,契约 R9 §8.5),不传则零落盘零行为变化。
    sessionId: options.sessionId,
    transcriptDir: options.transcriptDir,
  })
  // 宿主 IPC 检查口(侧栏/子代理面板经 subagents.list / subagents.detail)
  engine.subagentManager = subagentManager
  for (const tool of createSubagentTools({
    getManager: () => subagentManager,
    roles: agentRoles,
    // Server 网关每消息重建引擎,须注入 query 的 live 父消息快照;桌面路径
    // 引擎跨 turn 积累历史,用引擎自身历史即可。
    getParentMessages:
      options.subagentParentMessages ?? (() => engine.getConversationHistory()),
  })) {
    registry.registerTool(tool)
  }
  engine.addDisposer(async () => {
    await subagentManager.closeAll()
  })

  // Register Subagent delegation tool (legacy sync surface on top of the manager)
  registry.registerTool(
    createAgentTool({
      workspaceRoot: options.workspaceRoot,
      getProvider: () => engine.getProvider(),
      toolRegistry: registry,
      getManager: () => subagentManager,
    })
  )

  // Register Tool Search Tool (dynamic deferred loading).
  // G3/T5: when allowedMcpTools is configured, searchable tools = effective
  // toolAllowlist (if any) restricted to built-ins + mapped allowlisted MCP tools.
  registry.registerTool(
    createToolSearchTool(registry, engine.getToolSearchManager(), {
      getAllowedToolNames: () => {
        const mcpAllowed = engine.getAllowedMcpToolNames()
        if (mcpAllowed === undefined) return undefined
        const effectiveAllowlist = engine.getPermissionEngine().getToolAllowlist()
        const allowed = new Set<string>()
        for (const tool of registry.getAllTools()) {
          if (effectiveAllowlist && !effectiveAllowlist.has(tool.name)) continue
          const isMcp = tool.isMcp === true || tool.name.startsWith('mcp__')
          if (isMcp) {
            if (mcpAllowed.has(tool.name)) allowed.add(tool.name)
          } else {
            allowed.add(tool.name)
          }
        }
        return allowed
      },
    })
  )

  return engine
}
