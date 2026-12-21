# Native Science × Cats 集成阶段计划

- **目标仓库**：`D:\nativeScience\ns\Native-Science\nexus-agent-main`
- **只读基座**：`D:\workspace\nexuscode\cats`（Schema v12，Slice A–G 已完备）与 `D:\workspace\nexuscode\NexusCode\gui\src\components\Cats`
- **核心架构**：Electron 主进程通过 `CatsSidecarManager` 托管 Python FastAPI `cats` 侧车（`127.0.0.1`），所有 Bearer / CSRF 凭证仅留在主进程内；渲染进程经 `window.electronAPI.cats` IPC 代理访问全部 API 与 SSE 事件流。
- **硬约束**：零 C 盘写入（`TEMP=TMP=D:\Temp`）；严禁修改 `D:\workspace\nexuscode\cats2` 与 `D:\workspace\nexuscode\cats` 既有契约。

## 当前真实导航面 / 状态更正（2026-12-21）

> 本节为最新状态说明；下方阶段表与历史 PASS 记录按当时快照保留，不篡改原始证据。

- **当前真实导航面**：旧 7-tab 工作台已退休；`CatsWorkbench` 当前只保留聊天路由与空态，不再把旧 7-tab 当作生产交付面。
- **旧面板已删除（J3B）**：三个零生产引用的旧面板 `CatGroupsPanel` / `CatWorkspacePanel` / `CatAutomationPanel` 及其旧 DOM 测试已删除；workspace diff / automation usage 等能力如仍需，由当前活跃路径 `CatRightSidebar` / 设置子页 / `CatGroupChatPane` / `CatGroupHomeChat` 承载。
- **记忆所有权**：Cats run 的记忆唯一 owner 为 Cats sidecar memory（J3A/J3A2）；native 项目记忆在 cats profile 下注入/抽取/工具/沙箱均关闭。
- **权限与错误**：权限矩阵单一来源 `src/shared/catsMcpPolicy.ts`（J1A）；错误统一走 `formatCatsError` + 脱敏（J1B）。
- **i18n**：Cats 活跃组件（`CatRightSidebar` / `CatHomeChat` / `CatGroupHomeChat` / `CatHomeActivityPanel` / `CatItemsPanel` / `CatsApprovalHistory` / `FeishuOnboardingModal`）已接入 `useCatsText()`（J2B/J2G/J2L）。Cats UI 统一使用 `useCatsText()`（`i18n/cats.ts`，内部基于 `useI18n` 读取语言）；Native 非 Cats UI 才直接使用 `useI18n()`，避免重复包翻译层。
- **preload 单源**：`src/preload/index.d.ts` 影子声明已删除（J2N）；唯一实现为 `src/preload/index.ts`，`IElectronAPI` 的 Cats bridge module augmentation 单源维护在 `src/shared/catsBridgeTypes.ts`（与当前源码一致）。

---

## 阶段总览（双栏门禁）

| 阶段 | 负责方 | 核心交付 | 机检前置 | 人工签收 |
| :--- | :--- | :--- | :--- | :--- |
| **Batch 0 · 环境与桌面入口** | Architect | `npm ci` + Electron 34.5.8 + `better-sqlite3` ABI 132 + `npm run build` + 桌面 `Native Science.lnk` | PASS | 待实测 |
| **Batch 1 · Cats Python 侧车与主进程 IPC 桥** | worker1 + reviewer | `sidecar/cats_host.py`、`src/main/cats/CatsSidecarManager.ts`、`src/main/index.ts`、`src/preload/index.ts`（原 `src/preload/index.d.ts` 影子声明已删除，batch J2N；Cats bridge 的 `IElectronAPI` module augmentation 单源维护在 `src/shared/catsBridgeTypes.ts`）、`tests/catsSidecar.test.ts` | PASS（`typecheck` + 13/13 Vitest + 24/24 & 13/13 Python 探针；含 2×P2 后续补强） | 待实测 |
| **Batch 2 · Cats Workbench 渲染层接入 + 双语适配** | worker2 + reviewer + doubao-executor | `catsApi.ts`、`components/cats/*`（7 个 Tab + `useCatsText()` 中英双语）、`Sidebar.tsx`、`App.tsx`、`CatsWorkbench.domtest.tsx` | PASS（`typecheck` + 44/44 Vitest + `doubao-executor` 独立复审 `PASS`）**（历史记录：原 44/44 PASS 仅代表当时组件级测试，不代表生产导航存在；旧 7-tab 工作台已退休，当前 `CatsWorkbench` 只保留聊天路由与空态；旧三面板已在 J3B 删除；活跃组件双语由 J2B/J2G/J2L 补齐，历史统计按当时快照保留）** | 待实测 |
| **Batch 3 · 全量构建与真机 Electron E2E** | Architect | `npm run build` + 真机桌面端侧车拉起、创建 Cat、CAS 保存、Home Chat SSE 与中文 `1:1` 截图核验 | PASS（隔离 `userData` + 本地 Mock LLM） | 待实测 |

---

## Phase 2 · 对标 Orca Bots 完整体验（红队会审共识修订版）

> 经 2026-12-17 外部红队评审「有条件可行」收敛，保持 `D:\workspace\nexuscode\cats`（Schema v12）只读不改，先冻结契约、再按安全依赖顺序推进：

1. **P2-1 · Bot Identity & Creation**：独立宿主库 `<userData>/cats/host_meta.db`（SQLite，非 JSON）+ 静态内置模板 JSON + 内容哈希头像目录（PNG/JPEG/WebP，禁 SVG）+ 创建弹窗角色描述（`SOUL.md` Saga 重试恢复）与一键工作区关联。
2. **P2-2 · Model Picker & Group Management UI**：Provider 分组搜索 + 模型/推理强度双栏联动选择器；Bots & 群组直达视图与新建群组弹窗（≥2 成员，暂不开放自动接力）。（状态更正：历史计划项；旧面板 `CatGroupsPanel` 已在 J3B 删除，当前活跃路径为 `CatsWorkbench` / `CatRightSidebar` / `CatGroupChatPane` / `CatGroupHomeChat`；活跃组件双语与导航面见顶部 2026-12-21 更正）
3. **P2-4a · HostToolBroker + Read-only Tools**：冻结 Main–Sidecar 类型化 Tool RPC，Electron Main 统一做权限裁决，先打通只读文件/Diff 工具与 `Needs You` 审批通道。
4. **P2-3a · Mentions-only GroupTurn**：有限状态机 `GroupTurn`（禁止 Bot 回复自动创建新轮次），仅人类明确 `@mention` 成员单层接力，含步数/Token 预算/超时/幂等取消。
5. **P2-4b · Controlled / Workspace Write**：真实文件写入、`Needs You` 绑定 `(run_id, tool_call_id, tool_name, normalized_args_hash, workspace_id, permission_version, expires_at)` 与 Diff 核验。
6. **P2-3b · All-bots Free Relay**：在预算、去重、取消与串行租约防死锁验证通过后，最后开放全员顺序接力。

### Phase 2 四份前置冻结契约
- **HostMeta Contract**：`cats_host_meta.db` 仅存宿主扩展（头像映射、自定义模板、群组接力偏好），不复制 `cats.db` 核心表；跨库采用 Saga + `metadata_pending` 对账 + 孤儿清理。
- **Workspace Binding Contract**：规范化 `projectId` / `worktree` 路径、授权边界与失效行为（fail-closed）。
- **GroupTurn Contract**：固定 `member_snapshot`、`current_step`、`max_steps`、`token_budget`、`deadline`、`cancel_epoch` 与去重/租约锁。
- **HostTool RPC Contract**：Main–Sidecar 独立内部通道（不复用 Renderer `request()`），禁止任意 Shell 字符串直通与模型自报权限。

---

## Phase 3 · Orca Bots 1:1 体验补齐（待开发阶段）

> 基于 2026-12-17 对照 Orca 桌面端 UI 与 `orca bot` 能力清单的逐项核对，以下功能已正式纳入待开发阶段：

| 切片 | 对标 Orca 能力 | 核心改动范围 | 状态 |
| :--- | :--- | :--- | :--- |
| **P3-1 · 右击会话交给 Cat 与侧栏 Bots 树** | 侧栏会话/工作区右键「交给 bot...」；侧栏 Bots 折叠树（群组 + 单 Bot 主聊天、最近消息摘要、搜索与 `+` 快捷创建） | `Sidebar.tsx`、`App.tsx`、`CatHandoffModal.tsx`、`CatsWorkbench.tsx`、`cats.ts` | PASS（机检前置：5 DOM + E2E + 1:1 截图；人工签收：待实测） |
| **P3-1b · Bot 与群组右键菜单及状态徽标** | 侧栏 Bot 右键（设置/内联重命名/暂停/复制路径/未读/静音/停用清理）与群组右键（详情/复制 ID/未读/静音/归档）及未读点/静音/暂停图标 | `Sidebar.tsx`、`CatsWorkbench.tsx`、`cats.ts`、`SidebarCatsHandoff.domtest.tsx` | PASS（机检前置：9 files / 87 passed + build；人工签收：待实测） |
| **P3-2 · 创建弹窗与自定义模板管理** | 新建弹窗内嵌「搜索项目 / 无（独立） / + 添加项目」、自定义模板保存/删除 UI、群组头像 | `CatsWorkbench.tsx`、`CatGroupsPanel.tsx`、`CatsHostMetaStore.ts`（J3B：旧面板 `CatGroupsPanel` 已删除，能力由当前活跃路径 `CatsWorkbench`/`NewCatModal` 等承载；历史 PASS 仅代表当时组件测试，按快照保留） | PASS（机检前置：1 单测 + 3 DOM + build；人工签收：待实测） |
| **P3-3 · 单 Cat 多聊天会话与提案卡片** | 对标 `orca bot chats`（单 Cat 多历史会话切换与命名）及聊天内结构化 Ask / 提案卡片 | `CatHomeChat.tsx`、复用 Native `ApprovalCard` + `askUserQuestionTool` | **提案/Ask 卡片已通过复用 Native 闭环（`PASS` / `待实测`）**：Batch A1+A2+B 打通 `AskUserQuestion` 协议、`CatsToolBroker`、`cats_host.py` 与 `CatHomeChat` 复用 `ApprovalCard`；单 Cat 多历史会话暂留作按需（已有 `New Session (Forget)` + `Branch`/`Fork`） |
| **P3-4 · 单 Cat 自定义 MCP Server 管理** | 对标 `orca bot tools add/rm`：为单只 Cat 增删独立 MCP Server（URL/命令）与连接状态 | `CatToolPolicyPanel.tsx`、`McpSettingsPanel.tsx` | **已裁剪（已有基座覆盖）**（已内嵌 Native `McpSettingsPanel` 并通过 `/internal/cats/tool-catalog` + `CatsPermissionPolicy` 注入，不另造连接器） |

---

## Phase 5 · P1/P2 优化收口与去重待办（2026-12-18）

> J3B 变更注记：审计 B-01 已删除三个零生产引用的旧面板 `CatGroupsPanel.tsx` / `CatWorkspacePanel.tsx` / `CatAutomationPanel.tsx` 及其旧 DOM 测试；群聊、工作区/审批、自动化用量等能力由当前活跃路径（`CatGroupChatPane`/`CatGroupHomeChat`、`CatRightSidebar`/`CatsWorkbench` 等）承载，共享逻辑测试保留。
> 历史记录说明：下表旧 PASS 行仅按当时快照保留，不代表当前生产导航存在；Cats 活跃组件 i18n 已由 J2B/J2G/J2L 补到 `useCatsText()`，旧“双语 PASS”统计不覆盖后续新增组件。

| 批次 | 状态（机检前置 / 人工签收） | 核心变更与验收证据 `[E3]` |
| :--- | :--- | :--- |
| **P1-1 · `McpSettingsPanel` 编辑不丢字段** | `PASS` / `待实测` | `types.ts` + `entry.ts` 透传 `config` 快照，`McpSettingsPanel.tsx` 全字段回填 + `cwd` + 类型切换清空防 `.strict()` 报错；`typecheck` + `McpSettingsPanelEdit` 4/4 |
| **P1-2 · 群聊 `mentions_only` 与自提及防呆** | `PASS` / `待实测` | `catsRelay.ts` + `CatsGroupRelayService.ts` 双源解析（`input.mentions` + 正文 `@`），`CatGroupsPanel.tsx` 透传 `mentions` + 默认冲突自动切换/显式拦截（J3B：旧面板 `CatGroupsPanel` 已删除，`@` 解析与群聊接力由活跃路径 `CatGroupHomeChat`/`CatsGroupRelayService` 承载，纯逻辑测试已保留；历史 PASS 仅代表当时组件测试，按快照保留）；`typecheck` + 4 文件 61/61 |
| **P2-1 · `CatsWorkbench` 统一为原生 `ModelSelector`** | `PASS` / `待实测` | `ModelSelector.tsx`（`externalCatalog`/`effortOptions`）+ `CatsWorkbench.tsx` 两处替换并无损保留 `provider_account_id`；`typecheck` + `CatsWorkbench` 33/33 + `CatHomeChatRace` 12/12 |
| **P2-2 · Fork 预填与群组并发刷新** | `PASS` / `待实测` | `CatHomeChat.tsx` + `NewCatModal.tsx` Fork 名称/来源/可编辑 `seedPrompt`；`CatGroupsPanel.tsx` `handleRefresh` 改 `Promise.all`（J3B：旧面板 `CatGroupsPanel` 及旧 DOM 测试 `CatGroupsPanelMentions` 已删除，能力由当前活跃路径承载；历史 PASS 仅代表当时组件测试，按快照保留）；`CatHomeBranchFork` 3/3 + `CatGroupsPanelMentions` 5/5 |
| **P2-3 · `App.tsx` 惰性初始化与 `shutdown` 竞态** | `PASS` / `待实测` | `App.tsx` 惰性 `getCurrentWorkspace` + 启动 `listSessions` 复用；`AgentHostClient.ts` + `index.ts` `listSessionsGuarded`；`typecheck` + `AppStartupAndShutdownRace` 7/7 |
| **P2-4 · Python Sidecar 10 轮 & 160 Run RSS 斜率复核** | `PASS（只测不改）` / `待实测` | 10 轮固定 2 成员（36 Run）因未达 128 上限呈 +351–455 KB/round；160 Run 跨过 `128 LRU` 后斜率由 80.8→12.0 KB/Run（WS）、84.4→5.4 KB/Run（Private），降幅 85%–95% 近似收敛；`pytest` 64/64 |
| **去重 P5-1 · `CatWorkspacePanel` 复用 `GitDiffView`** | `PASS` / `待实测` | 删除手写 `parseUnifiedDiff`/`LINE_STYLE`，适配原生 `GitDiffView` 只读视图（J3B：旧面板 `CatWorkspacePanel` 及其旧 DOM 测试 `CatWorkspaceDiffReuse` 已删除；原生 `GitDiffView` 复用与测试保留；**历史记录：原 PASS 仅覆盖当时独立组件测试，不代表当前生产导航存在，按快照保留**）；`typecheck` + `CatWorkspaceDiffReuse` 3/3 + `CatsWorkbench` 33/33 |
| **去重 P5-2 · `CatModelPicker.tsx` 清理与全量盘点** | `PASS` / `待实测` | 核查 0 引用后删除 `CatModelPicker.tsx`，输出 `cats/*.tsx` 全量去重盘点（锁定 C1/C2 与 D1）（历史记录：当时盘点 PASS 按快照保留；当前活跃组件双语见顶部 J2B/J2G/J2L 更正） |
| **去重 P5-3 · `CatHomeChat` `ModelSelector` 契约补齐（C1）** | `PASS` / `待实测` | 补齐 `externalCatalog` + 多账户 `provider_account_id` 编解码（消除 `default` 硬编码与全局 `switchModel` 副作用）+ `effortOptions`；`CatHomeChatModelSelector` 5/5 + `CatHomeChatRace` 12/12（历史记录：当时契约测试 PASS 按快照保留） |
| **去重 P5-4 · `CatChatMessageRow` 非 `fullBleed` 复用 `MarkdownRenderer`（C2）** | `PASS` / `待实测` | Workbench 嵌入态 assistant 正文复用 `MarkdownRenderer`（保留 `aria-live` 与用户纯文本）；`CatChatMessageRowMarkdown` 5/5（历史记录：当时测试 PASS 按快照保留） |

### 后续待办（Backlog）
1. **域内重构（D1，中风险单独立项）**：抽取 `CatsWorkbench` 内联新建面板与 `NewCatModal` 的共享逻辑（头像/模型/项目/模板），先做纯逻辑共享再评估弹窗统一。
2. **反重复造轮子守则**：后续新增或改造 Cats UI 时，严格复用 Native `GitDiffView` / `MarkdownRenderer` / `ModelSelector`（外部目录模式需传 `externalCatalog`）/ `ApprovalCard`；Cats UI 统一使用 `useCatsText()`（`i18n/cats.ts`，内部基于 `useI18n` 读取语言），Native 非 Cats UI 才直接使用 `useI18n()`，避免重复包翻译层。
3. **人工实测签收**：桌面 `Native Science.lnk` 实测（含公网长输出/断网重连体验）。

> **显式边界（暂不纳入本地 1:1 范围）**：Orca Cloud 跨机配对（`--on-client`）、Slack/Linear/GitHub OAuth 托管、Google/Composio 云端触发器及 OpenClaw/Hermes 导入依赖外部云端基础设施，按需另行立项。

---

## 冻结契约：`window.electronAPI.cats`

```ts
export interface CatsBridgeStatus {
  state: 'stopped' | 'starting' | 'ready' | 'error'
  port?: number
  baseUrl?: string
  error?: string
}

export interface CatsBridgeRequest {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  path: string
  body?: unknown
  headers?: Record<string, string>
  responseType?: 'json' | 'blob'
}

export interface CatsBridgeResponse {
  ok: boolean
  status: number
  data?: unknown
  base64?: string
  contentType?: string
  error?: { code: string; message: string }
}
```

方法签名：`getStatus()`, `ensureStarted()`, `request(req)`, `openSse({ subId, catId?, lastEventId? })`, `closeSse(subId)`, `onSseEvent(cb)`, `onSseError(cb)`。
