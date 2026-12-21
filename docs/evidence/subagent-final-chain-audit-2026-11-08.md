# 子代理全链路最终复审证据（2026-11-08）

本报告以仓库内的 Codex 源码分析为对照基线：
`docs/Codex子代理系统源码分析.md`。该基线明确记录了树级 prompt cache key、full-history fork 前缀、独立 rollout、持久化 spawn graph、V2 执行/驻留容量、hooks、RolloutBudget 与 service tier 语义。

## 复审结论

P1/P2/P3 的主链路已贯通，且关键行为有真实被测对象和负向断言覆盖。复审中修正了两个实际差异：

1. 数值 `fork_turns` 改为 Codex 的 full-history 兼容语义，不再错误截断最近 N 轮。
2. V2 `spawn_agent` 要求 `task_name`；旧 `fork_context` 调用在工具边界转换为 `fork_turns=all/none`，manager 内部对 V2 残留 `fork_context` fail-closed。

最终复审又修正了一个可复现的宿主链路缺口：Windows+Bun 下环境变量名为 `Path`，MCP stdio 白名单此前只读取大写 `PATH`，导致配置为 `node` 的真实 MCP 子进程启动失败；现在按大小写不敏感方式继承 PATH，并保留 Bun 运行时目录前缀。

## 链路对照

| 链路 | Codex 对照证据 | 当前实现证据 | 状态 |
|---|---|---|---|
| 权限与审批缓存 | `Codex子代理系统源码分析.md:542-544`、`child_config.rs` 语义 | 根 `ApprovalStore` 在 `AgentEngine` 建立并传入 query；`ToolContext`/`buildSubagentExecutionContext`/`SubagentEngine` 连续传递（`AgentEngine.ts:177,917`、`ToolRegistry.ts:33`、`SubagentEngine.ts:31,220`） | 已对齐；P1 回归通过 |
| 树级 prompt cache key | `Codex子代理系统源码分析.md:690-694` | 根 key 为 `nexus:<sessionId>`（`AgentEngine.ts:699-702`），manager/child/query/provider 全链路传递（`index.ts:171`、`query.ts:804-807`）；OpenAI/Responses 发 `prompt_cache_key`（`LLMProvider.ts:123-125`、`ResponsesProvider.ts:47-49`） | 已对齐 |
| Anthropic 缓存 | Anthropic 依赖 cache breakpoint；Codex 仍要求树级缓存亲和 | Anthropic 用 `metadata.user_id` 保留树亲和，system/tool/最后消息设置 `cache_control`，并发 prompt-caching beta header（`AnthropicProvider.ts:85-121`） | 已实现；Anthropic 无原生 `prompt_cache_key` 字段，属于供应商语义限制 |
| fork 前缀与 `fork_turns` | `Codex子代理系统源码分析.md:367-383,475-493` | `preservePromptPrefix` 在 child/query/provider 传递（`SubagentEngine.ts:189-220`）；`none/all/正整数` 解析，正整数按 full-history（`SubagentManager.ts:833-846`） | 已对齐 |
| 任务路径与递归 | `Codex子代理系统源码分析.md:348-365,591-595` | V2 schema 要求 `task_name`（`subagentTools.ts:68-72`）；`parentPath/parentAgentId` 传递，子代理 V2 保留协调工具（`subagentTools.ts:104-112`、`SubagentManager.ts:416-463`） | 已对齐；旧 Agent 入口保留自动路径兼容 |
| 状态、通知、hooks | `Codex子代理系统源码分析.md:596-600,723-728` | 状态通知与终态通知分别发出，Start/Stop hook 在 run 边界调用（`SubagentManager.ts:471-522,755-779`） | 已对齐 |
| 持久化图与 rollout | `Codex子代理系统源码分析.md:440-458,648-651,728` | state store 原子保存 records/graph/budget，独立 rollout 文件写入 `rollouts/<agent_id>.json`；驱逐记录、graph edge、mailbox 可按需恢复，驻留满且目标未加载时 `send_message` 直接写入持久化 mailbox，宿主通过 execution-context getter 重绑当前权限上下文（`SubagentStateStore.ts:47-64,75-96`；`SubagentManager.ts:229-255,615-640,724-840`） | 已实现 |
| 共享预算 | `Codex子代理系统源码分析.md:702-704` | 按 completion + 非缓存 input 加权累加并在超限中断（`SubagentManager.ts:740-751`） | 已对齐 |
| residency / execution | `Codex子代理系统源码分析.md:591-595,706-708` | V2 有 execution limit、residency LRU、终态落盘、open edge 保留与 lazy reload（`SubagentManager.ts:394-403,724-840`） | 已对齐 |
| reasoning effort / service tier | `Codex子代理系统源码分析.md:542-544,710-719` | spawn 时校验支持列表并写入 provider config；请求体透传（`SubagentManager.ts:339-365`、`LLMProvider.ts:124-125`、`ResponsesProvider.ts:49`） | 已对齐 |

## 测试证据

执行环境：Windows、Bun 1.4.2、Node TypeScript 项目。

```text
npm run typecheck:node  -> 通过
npm run typecheck:web   -> 通过
git diff --check        -> 无差异错误（仅 CRLF 提示）
```

关键门禁：

```text
bun test tests/r9SubagentManager.test.ts tests/r9Subagents.test.ts \
  tests/subagent_execution.test.ts tests/agent_tool.test.ts tests/toolSchemas.test.ts \
  tests/agent_runtime_boundaries.test.ts

80 pass / 0 fail / 344 expect() calls
```

修复后的定向复测：

```text
bun test tests/r9SubagentManager.test.ts tests/agent_runtime_boundaries.test.ts
56 pass / 0 fail / 202 expect() calls
```

覆盖的高价值断言包括：ApprovalStore 命中、树级 cache key 与 fork 前缀、终态恢复、数值 `fork_turns` 全历史、V2 task path/递归、执行/驻留限制、图恢复、状态通知、Start/Stop hook、独立 rollout 文件、共享预算、service tier。

## 剩余差异与不能宣称的结论

1. **独立 manager 使用者必须提供 execution-context getter**：正式宿主已通过 `index.ts` 注入当前 permission engine、sandbox guard、ApprovalStore 和 approval callback；没有宿主 getter 的 standalone manager 仍按 fail-closed 处理，这是安全默认值。
2. **重启后的权限运行时上下文仍不完整**：显式 child model、reasoning effort、service tier 已写入 state 并通过恢复测试；但 permission engine、sandbox guard、approval callback 属于进程内运行时对象，当前不会跨进程序列化恢复。provider override 连续性已补齐，权限上下文仍需按宿主会话重新绑定。
3. **Anthropic 的 key 是兼容映射**：`metadata.user_id` 不是 Anthropic 原生缓存键；实际缓存命中依赖稳定的 system/tool/message 前缀和 cache breakpoint。该限制来自供应商协议，不能把它表述为与 OpenAI `prompt_cache_key` 完全同构。
4. **MCP Windows 环境链路已修复**：`buildStdioEnv` 现在兼容 `Path`/`PATH`，真实 MCP stdio 子进程和 stalled 初始化清理门禁均通过；不再保留此前的 `node` 环境阻塞结论。

因此最终结论是：**P1/P2/P3 主链路已具备可复现证据；子代理权限、缓存、fork、路径、递归、状态/hooks、持久化、residency、预算、reasoning/service tier 均已贯通。node/web 类型门禁和 MCP 运行时门禁均已通过；仅 Anthropic 没有原生 `prompt_cache_key` 字段，当前实现采用 `metadata.user_id` + 稳定前缀/cache breakpoint 的供应商兼容语义。**
