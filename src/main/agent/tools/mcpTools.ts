/**
 * R7 起 MCP 客户端实现迁移到 src/main/agent/mcp/（多作用域配置、http/sse 传输、
 * 超时/重连/list_changed、annotation 风险推导、默认延迟加载）。本文件保留为
 * 兼容 re-export（既有测试与外部导入路径不变）。
 */
export {
  connectMcpServers,
  closeMcpConnections,
  ensureMcpManager,
  getMcpManager,
  McpManager,
  wrapMcpTool,
  toMcpToolName,
  sanitizeMcpNamePart,
  describeMcpContentItem,
  buildStdioEnv,
  withTimeout,
  DEFAULT_MCP_TIMEOUT_MS,
  loadMcpConfig,
  saveMcpServer,
  removeMcpServer,
  mcpConfigPaths,
} from '../mcp'
export type {
  McpConnectionSummary,
  McpServerStatusEntry,
  McpManagerOptions,
  McpResolvedServer,
  McpConfigScope,
  McpConfigDiagnostic,
  McpListedTool,
  McpConnectionStatus,
} from '../mcp'
