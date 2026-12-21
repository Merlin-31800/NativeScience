# SUB_AGENT_E2E_TEST_REPORT — 子代理模块 UI E2E 测试建设与验收

- 日期：2026-11-04
- 分支：`feat/artifact-market`（子代理模块 R9+R10 已本地 commit `6835edc`）
- 结论速览：**4 个 UI E2E 场景全部通过（34.7s）**；发现并最小修复 1 个业务缺陷（子代理详情 pane 不可达）；无 Git 远程操作。

---

## 1. 项目审查结果

### 1.1 子代理架构与实际业务调用链

```
用户在聊天输入自然语言任务（FloatingInputDock）
  → Electron IPC → 主进程 → agent 宿主子进程（host/entry.ts submitOnce）
  → AgentEngine 真实 query 循环（权限/沙箱/工具注册表）
  → 模型输出 spawn_agent 工具调用 → SubagentManager.spawn（并发 6、角色解析、权限五件套穿透）
  → SubagentEngine 独立 query 循环（深度 1 工具面、角色指令）→ 真实文件系统工具执行
  → wait_agent 阻塞收割 / [subagent_notification] 终态注入
  → 父 Agent 总结 → AgentEvent 经 SessionManager → IPC 流式到渲染层
  → ChatPane 流式渲染 + 子代理状态轮询（SubagentsView 2s/3s、SubagentPane 1.5s 终态停轮）
```

子代理详情链路：SubagentsView 行点击 / 聊天流工具行「子代理」chip → `openSubagentPane` → 多 pane 布局右侧分屏 → SubagentPane 轮询 `subagents.detail`（内存 → 磁盘转录回退，R10）。

### 1.2 传输形态说明（对照任务书的「SSE」）

任务书假设 Web 前端 + SSE；本项目为 Electron 桌面应用，对应两条真实流：
- **LLM 侧 SSE**：主 Agent 与子代理的模型请求均为 OpenAI 兼容 SSE 流（E2E 的 Mock 服务即按此协议仿制，帧级断言）。
- **前端事件流**：AgentEvent（turn/message_delta/tool_call_start/tool_call_complete/状态）经宿主进程 IPC 推送渲染层，等价于 Web 场景的 SSE 事件流；断言方式为「Mock 服务端帧记录 + 前端 DOM 最终文本」双层验证。

### 1.3 原有测试覆盖

| 层 | 框架 | 覆盖 |
|---|---|---|
| 单元/集成 | bun test（tests/*.test.ts，1267 用例） | 子代理 Manager/Engine 全生命周期 B1–B44、工具面、权限、持久化——但全部直构内存对象，**无 UI** |
| DOM | vitest+happy-dom（tests/dom，174 用例） | openSubagentPane 布局语义（mock store），不渲染真实组件 |
| 网关 E2E | bun tests/e2e | 真实 WS + 真实 DeepSeek API 的 spawn/wait 链路——**存量失败**（真实 API 延迟 > 用例 5s 超时，非回归） |
| UI E2E | **无**（本次新建） | — |

### 1.4 发现的架构问题（阻碍验收）与最小修复

**问题**：子代理详情 pane 打开后**永远不可见**。`SplitRenderer` 协作模式（默认 workMode）的聚焦 pane 选择强制回落「含聊天 tab 的 pane」——`openSubagentPane` 已把新 pane 置为聚焦，但渲染层无视它，用户点击子代理行/chip 后右侧 pane 不出现（功能不可达，违反其注释声明的产品意图「点击子代理即右侧实时看到它在做什么」）。

**影响**：子代理详情（状态/对话/活动）的两大入口（列表行、聊天工具行 chip）全部失效；本测试场景 C 首次运行即暴露。

**最小修复**（`src/renderer/src/workspace/SplitRenderer.tsx` 1 处条件）：聚焦 pane 优先渲染，无聚焦 pane 时回落聊天 pane。修复后场景 C 通过，既有 DOM/bun 测试零回归。

## 2. 测试实施结果

### 2.1 新增文件与改动

| 文件 | 作用 |
|---|---|
| `e2e/mock-llm-server.ts` | 脚本化 Mock LLM：OpenAI 兼容 SSE（帧格式与真实 Provider 1:1）、内容路由（父子请求按标记区分）、请求全量记录（扁平化消息/最后工具结果/流完成标记）、故障注入（`hang` 挂起/`delayMs` 窗口）、未脚本化请求默认挂起（宁失败不假绿）、仅绑 127.0.0.1 |
| `e2e/helpers.ts` | 临时 userData（`NEXUS_TEST_USERDATA` 接缝）+ 临时工作区（预埋真实文件）+ agent-config.json 指向本地 Mock + `electron.launch`（绝对路径入口、cwd=工作区）+ 主进程 stdout/渲染进程 console 落盘 + 清理 |
| `e2e/sub-agent-happy-path.e2e.spec.ts` | 场景 A 正常链路 |
| `e2e/sub-agent-timeout.e2e.spec.ts` | 场景 B1 超时降级 |
| `e2e/sub-agent-tool-failure.e2e.spec.ts` | 场景 B2 工具失败 |
| `e2e/sub-agent-ui-state.e2e.spec.ts` | 场景 C UI 状态一致性 + 应用重启磁盘还原 |
| `e2e/playwright.config.ts` | workers=1、trace/screenshot retain-on-failure、JSON 报告输出 |
| `package.json` | 新增 script `test:ui-e2e`；devDependency `@playwright/test`（Electron 走 `_electron`，无需浏览器下载） |
| `src/renderer/src/workspace/SplitRenderer.tsx` | **业务修复**（见 §1.4，唯一业务代码改动） |

运行方式：`npm run build && npm run test:ui-e2e`（自动启动 Mock 服务与 Electron 应用，自动写入临时环境，结束自动清理临时目录/进程/连接，无任何手动步骤）。

### 2.2 Mock 与真实调用的边界（明确区分）

**Mock（唯一）**：LLM Provider 本身（外部不稳定依赖，任务书允许）。脚本化响应决定「主 Agent 何时决定调度」；不伪造任何业务结果。

**真实（其余全部）**：前端输入与发送 → IPC → 宿主进程 → AgentEngine/query 循环 → spawn_agent 真实调度（SubagentManager 状态机、并发槽、角色工具面裁剪）→ 子代理独立循环 → **真实文件系统工具**（list_directory/view_file 读临时工作区真实文件）→ wait_agent 真实阻塞收割 → 终态通知注入 → AgentEvent IPC 流 → 渲染层轮询与 pane 渲染 → 应用重启后的磁盘转录还原。

**真实性铁证设计**：子代理「真实执行了工具」的唯一可能是它的下一次 LLM 请求中出现工具输出（预埋文件名只能来自真实文件系统遍历）；主 Agent「真实调度」的铁证是 spawn 工具结果（agent_id/status）回流父请求。两者均为 E2E 硬断言。

## 3. 测试场景及结果

| 测试场景 | 验证内容 | 执行结果 | 证据 |
|---|---|---|---|
| A 正常链路 | 主 Agent 调度子代理（spawn 结果回流父请求） | ✅ 通过 | Mock 请求记录 req#4 `{"agent_id":…,"status":"running"}` |
| A 正常链路 | 子代理真实工具调用 | ✅ 通过 | 子代理第 2 次请求 tool 消息 = `Directory: . Total items: 4 [FILE] alpha-e2e.txt…`（真实 FS 输出） |
| A 正常链路 | SSE 流式响应（LLM 侧帧 + 前端事件流） | ✅ 通过 | 全部请求 `servedFrames>0 && finished`；前端 DOM 渲染 FINAL 文本 |
| A 正常链路 | wait_agent 真实收割 | ✅ 通过 | 父请求 tool 消息含 `"timed_out":false` + 子代理真实 final_message |
| A/C | 前端最终结果渲染 + 子代理列表状态（运行中→已结束/已完成） | ✅ 通过 | Playwright DOM 断言 + 截图 |
| B1 网络超时 | 子代理流挂起（故障注入）→ wait_agent 真实超时（10s clamp）→ interrupt 中止 → 前端展示失败说明与「已中断」 | ✅ 通过 | 父请求 tool 消息 `"timed_out":true` → `"status":"interrupted"`；DOM `TIMEOUT-HANDLED-5152` + chip「已中断」 |
| B2 工具失败 | view_file 读不存在文件（真实失败，非注入）→ 错误回喂子代理模型 → 父收割上报 → 前端如实展示 | ✅ 通过 | 子代理第 2 次请求 tool 消息 = `File does not exist. Note: your current working directory is C:\…nexus-e2e-ws-…`；DOM `FINAL-B2-6215` |
| B2 | 设计行为如实验证：工具错误回喂模型后 run 收敛为 completed（无自动重试机制，未粉饰为失败或成功） | ✅ 通过 | 子代理行 chip「已完成」 |
| C UI 状态 | 运行中分区/运行中 chip（6s 观察窗口）→ 完成转「已结束」 | ✅ 通过 | DOM 断言 |
| C 详情 pane | 聊天流「子代理」chip → 右侧 pane 渲染真实转录 | ✅ 通过（**修复 SplitRenderer 缺陷后**） | DOM `EXPLORE-C-DONE` |
| C 持久化 | **应用重启**（同 userData）→ 子代理列表从磁盘还原 → 详情从磁盘转录只读还原 | ✅ 通过 | 重启后列表行 + pane 转录均渲染（R10 O2 真实链路） |

## 4. 实际执行数据

- 测试总数：**4**（每场景 1 个端到端用例）；通过 **4**；失败 **0**；跳过 **0**；总耗时 **34.7s**（含 5 次完整 Electron 冷启动）。
- 单场景耗时：A 4.9s / B1 14.0s（含 10s 真实等待）/ B2 4.7s / C 12.6s（含一次完整应用重启）。
- 回归：bun 全量 1245 pass / 13 fail（全部为**既有**环境性失败：真实 DeepSeek API 超 5s 超时、缺 docx 附件 fixture、真实外网；已用 HEAD 基线逐一对照确认，本次且比基线少 1 个失败——环境波动，无新增回归）；vitest DOM 174 全过；typecheck node+web 通过。
- 调试过程中修复的问题（按序）：Electron 入口需绝对路径（cwd=临时工作区）→ ESM 无 `__dirname` → 断言字符串笔误 → **标题生成辅助请求抢占“第一个请求”路由**（改内容标记路由，父子请求按隔离上下文区分）→ **工具结果为内容块数组导致文本转义**（Mock 归一化）→ **对话历史累积导致路由误命中无限 wait 循环**（改匹配最后一条工具结果）→ spawn 结果实际为 `"status":"running"`（正则兼容）→ sed 行号错位导致的结构损坏（测试代码自身）→ **业务缺陷：详情 pane 不可达**（§1.4 修复）。

## 5. 遗留问题

1. **纯真实 LLM 决策链路未纳入本套件**：场景 A 的「模型自主决定调度」由脚本给出；真实 DeepSeek 决策链路由既有 `tests/e2e/*.e2e.test.ts` 覆盖（真实 WS + 真实 API，日志证明多轮流式与工具调用真实发生），但其 5s 用例超时 < 真实 API 延迟，属**存量失败**，需单独放宽超时（本批次不动，避免掩盖其它信号）。可重复验证方案：将上述文件超时调至 120s 后 `bun test tests/e2e/`（需真实 API 凭据与网络）。
2. **R10 活动徽标（“正在：…”）未做 E2E 断言**：真实工具执行为毫秒级，1.5–2s 轮询窗口内断言必然脆弱；数据面已由单测 B37 覆盖。可选后续：Mock 工具层挂一个可控慢工具后补断言。
3. **server 网关（WS）路径的 UI 未覆盖**：本套件验证桌面主链路；网关侧已有 bun E2E（真实 WS）。
4. **B2 错误文本不含文件名**：view_file 真实错误为 `File does not exist`，文件名仅出现在任务消息——断言已按实际行为校准；若希望错误回显路径，属业务改进项非测试问题。

## 6. 最终验收结论（四层分离）

| 层次 | 结论 |
|---|---|
| ① 代码实现完成 | ✅ 子代理模块（R9+R10）功能完整；本次另修复 1 个 pane 不可达缺陷 |
| ② 测试脚本可以运行 | ✅ `npm run build && npm run test:ui-e2e` 一条命令全自动执行，本机可重复 |
| ③ Mock 故障注入测试通过 | ✅ B1（LLM 流挂起→超时→中止）、B2（真实工具失败）均通过；Mock 严格限定在 LLM 边界 |
| ④ 真实业务链路 E2E 通过 | ✅（按 §2.2 边界定义）前端→IPC→宿主→调度→子代理→真实工具→事件流→渲染→持久化全链路真实且通过；唯一脚本化的 LLM 决策层，其真实行为由既有真实 API 用例另行覆盖（见遗留 1，当前为存量超时失败） |

**验收：通过**（附上述边界说明）。

---

### 附：证据文件位置

- 失败自动留档：`test-results/ui-e2e/**`（trace.zip、截图、error-context）
- 主进程 + 渲染进程日志：`test-results/ui-e2e-logs/*.log`
- JSON 结果：`test-results/ui-e2e-report.json`
