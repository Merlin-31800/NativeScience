# Native Science × Cats 接入交接文档

- **交接时间**：2026-12-18 14:56 CST
- **目标仓库**：`D:\nativeScience\ns\Native-Science\nexus-agent-main`
- **权威计划文档**：
  - 功能与阶段基线：[CATS_NATIVE_SCIENCE_PLAN.md](file:///D:/nativeScience/ns/Native-Science/nexus-agent-main/docs/CATS_NATIVE_SCIENCE_PLAN.md)
  - 性能剖析、对齐与 Phase P6 收口看板：[CATS_PERF_AUDIT_PLAN.md](file:///D:/nativeScience/ns/Native-Science/nexus-agent-main/docs/CATS_PERF_AUDIT_PLAN.md)
- **只读基座**：`D:\workspace\nexuscode\cats`（Schema v12，Slice A–G 已完备）、`D:\workspace\nexuscode\NexusCode\gui\src\components\Cats`
- **硬性红线**：
  1. **零 C 盘写入**：所有命令与临时目录强制 `TEMP=D:\Temp`、`TMP=D:\Temp`、`npm_config_cache=D:\Temp\npm-cache`、`PYTHONDONTWRITEBYTECODE=1`（注：`C:\Users\Administrator\AppData\Local\doubao_cli\logs` 已建 NTFS Junction 指向 `D:\doubao_cli_logs`，Windows Defender 已对 `D:\nativeScience` / `D:\workspace` / `D:\Temp` / `D:\doubao_cli_logs` / `C:\Users\Administrator\orca\workspaces` 配置排除项）。
  2. **严禁触碰 `D:\workspace\nexuscode\cats2`**，严禁修改 `D:\workspace\nexuscode\cats` 源码与 `cats.db` 核心 Schema。
  3. **双栏验收纪律**：未经主人亲手实测点头前，永远保持 `人工签收：待实测`；严禁使用“100% 解决 / 零风险 / 彻底根治”等绝对化措辞。
  4. **单命题微批纪律**：每次向执行层派单仅攻 1 个独立主题、收敛在 `≤ 3` 个核心文件，执行前先明确运行面、Cons 与回退路径；执行层汇报后须先 `/compact` 再派下一单。

## 当前真实状态 / 已收口批次 J1/J2/J3 摘要（2026-12-21 更正）

> 本节为最新状态更正；下方历史阶段表、旧 PASS 与实测基线按当时快照保留，不篡改原始证据。

- **当前真实导航面**：旧 7-tab 工作台已退休；`CatsWorkbench` 当前只保留聊天路由与空态，不再把旧 7-tab 当作生产交付面。
- **旧面板已删除（J3B）**：`CatGroupsPanel` / `CatWorkspacePanel` / `CatAutomationPanel` 三个零生产引用旧面板及对应旧 DOM 测试已删除；workspace diff / automation usage 等能力如仍需，由当前活跃路径 `CatRightSidebar` / 设置子页 / `CatGroupChatPane` / `CatGroupHomeChat` 承载。
- **已收口单一实现（J1/J2/J3）**：cron 校验/匹配/阈值共享逻辑、权限矩阵单一来源 `src/shared/catsMcpPolicy.ts`（J1A）、Cats run 记忆唯一 owner 为 Cats sidecar memory（J3A/J3A2，native 项目记忆在 cats profile 下注入/抽取/工具/沙箱均关闭）、错误统一 `formatCatsError` + 脱敏（J1B）、活跃组件 i18n 统一 `useCatsText()`（J2B/J2G/J2L）、ipc/atomic/path/Feishu/redaction/context-window/preload 清理（含 J2N 删除 `src/preload/index.d.ts`，唯一实现 `src/preload/index.ts`，唯一 augmentation `src/shared/catsBridgeTypes.ts`）。
- **当前剩余事项（按现有文档可确认）**：D1 域内重构（`CatsWorkbench` 内联新建面板与 `NewCatModal` 共享逻辑抽取，中风险单独立项）；真实公网长输出/断网重连体验验证 + 主人桌面 `Native Science.lnk` 人工实测签收；如后续排 B-10，仅剩可能的 formatter 小迁移。历史 P5/P6 性能数据仅按当时快照保留，不代表当前导航面。

---

## 一、当前精确进度（已实跑核验 `[E3]`）

| 阶段 / 批次 | 状态（机检前置 / 人工签收） | 关键产物与实测基线 |
| :--- | :--- | :--- |
| **Phase 1（Batch 0–3 + i18n）** | `PASS` / `待实测` | Python 侧车 + Main IPC 桥 + 7 面板中英双语适配 + `npm run build`（Electron 34.5.8 ABI 132）+ 桌面 `Native Science.lnk`。（历史记录：旧 7-tab 工作台已退休，`CatsWorkbench` 现只保留聊天路由与空态；原双语统计按当时快照保留，活跃组件双语由 J2B/J2G/J2L 补齐；旧三面板已在 J3B 删除） |
| **Phase 2（P2-1 ~ P2-4b）** | `PASS` / `待实测` | `CatsHostMetaStore`（`host_meta.db`）、`CatsGroupRelayService`（`mentions_only` / `all_bots` `GroupTurn` 状态机）、`CatsToolBroker` + `CatsPermissionPolicy` + `CatsApprovalBridge`（参数哈希绑定 `Needs You` 审批）。 |
| **Phase 3（P3-1 ~ P3-2b）** | `PASS` / `待实测` | 侧栏 `Cats` 树与右键菜单、`CatHandoffModal`、原生 Tab `cat_chat`（`CatChatPane` + `CatHomeChat fullBleed`）与 `cat_group_chat`（`CatGroupChatPane` + `CatGroupsPanel variant=fullscreen`；J3B：旧面板 `CatGroupsPanel` 已删除，能力由当前 `CatGroupChatPane`/`CatGroupHomeChat` 承载）、`NewCatModal`（居中模态 + focus trap + 自动回填默认可用模型）、`GitBranch` / `GitFork`；`CatHomeChat` 复用原生 `MarkdownRenderer` / `ThinkingBlock` / `ActionStepRow` / `ModelSelector` / `PermissionModeSelector`。（历史记录：旧 7-tab 与本行旧面板引用仅作历史，现行导航见顶部更正） |
| **Phase 4（P4-1 ~ P4-2）** | `PASS` / `待实测` | `P4-1`：Native `McpManager` 工具经 `/internal/cats/tool-catalog` + `CatsPermissionPolicy.evaluateMcp` + `Needs You` 注入 OpenAI/Anthropic 运行时；`CatToolPolicyPanel` 嵌入原生 `McpSettingsPanel`。<br>`P4-2`：`CatHomeChat fullBleed` 输入框左下角 `+` 附件（文本摘要 ≤400 字、图片粘贴/本地引用、上限 5 个）。 |
| **Phase P1–P6 + P6-Fix1（性能剖析与优化）** | `PASS` / `待实测` | • **P2-1 + P5-Fix1**：`HostProviderTransport` 共享 `httpx.Client` 连接池 + `_drain_stream_tail` 排空至 EOF（HTTPS 建连 P50 `415.19 → 102.24 ms`，6 次流式 TCP 端口 `6 → 1`）。<br>• **P2-2**：`src/main/index.ts` 主窗 `show()` 后 `setImmediate` 非阻塞后台预热（支持 `CATS_DISABLE_PREWARM=1` 回退）。<br>• **P3-1 + P6-2 + P6-Fix1**：修 `chat.delta` 抢跑 `POST` 竞态、`CatChatMessageRow`（`React.memo` + `content-visibility: auto`）、rAF/30ms 合帧与 rAF 读写分离自动贴底、`MarkdownRenderer` 块级增量 LRU 缓存（4x CPU 下 72 条历史 + 20 轮流式 Long Task **`28 次 / 3572 ms → 0 次 / 0 ms`**，切回 74 行长 Tab Long Task 归 0）。<br>• **P5-Fix2 + P6-4**：`CatsGroupRelayService` `25→50→100ms` 退避 + `cats:group-turn-updated` IPC 直推（3 步接力 `798.1 → 293.5 ms`）；`CatChatPane` 隐藏空闲 5s 释放 SSE，切回 52ms 重连对账。<br>• **P6-3 + P6-5**：`RunTraceStore` 有界内存 LRU（128 已结束 Run）+ SQLite 1000 条保留与 `256KiB` 截断；`CatsToolBroker` Run 级 MCP 快照锁定（LRU 64）与 `64KiB` 输出截断。<br>• **P6-1**：3 轮稳态内存与 Handoff 分段归因（Main/AgentHost/MCP 零增长，Renderer 边际收敛，Handoff 首次 `~1001ms` 为 Cat 运行时冷初始化，热态 `82–101ms`）。 |

### 最新全量机检证据（均于本轮实跑通过 `[E3]`）
- `D:\workspace\nexuscode\cats\.venv\Scripts\python.exe -m pytest -q sidecar/tests/test_cats_host.py`：**64 passed**（含连接池、TCP 端口复用、MCP 工具目录/调用、LRU 驱逐与 SQLite 修剪）
- `npm run typecheck`：**exit 0**（`typecheck:node` + `typecheck:web`）
- `npx vitest run`（11 个 Cats/Markdown 核心测试文件，最近一次分批全跑累计）：
  - `CatHomeChatRace`（12）+ `CatHomeBranchFork`（2）+ `CatsWorkbench`（29）= **43 passed**（含 P6-Fix1 后最新实跑）
  - 其余 8 文件（`workspaceLayout` 6 + `catsSidecar` 16 + `catsApprovalBridge` 6 + `catsMcpBridge` 9 + `catsToolBroker` 10 + `catsGroupRelay` 11 + `MarkdownRendererIncremental` 6 + `SidebarCatsHandoff` 14）= **78 passed**（同构建基线实跑全绿）
- `npm run build`：**exit 0**
- 桌面端独立 E2E（已清理临时目录，正式体验请直接启动桌面 `Native Science.lnk`）：`ok: true`，`consoleErrors: []`，`pageErrors: []`

---

## 二、既有外部 Doubao 执行层终端句柄

- **Doubao-1**（`doubao-perf-bench`）：`term_006572bb-626e-4445-8d5f-c93b6037c90e`（已 `/compact` 待命）
- **Doubao-2**（`doubao-sidecar-prof`）：`term_ea876e44-ad47-4744-95de-608b1f9d07cb`（已 `/compact` 待命）
- **Doubao-3**（`doubao-renderer-audit`）：`term_3845a75f-acd4-4462-8fcd-08d6d5837027`（已 `/compact` 待命）
- 提示：上述终端运行 `doubao` CLI，派单使用 `orca terminal send --terminal <handle> --text "<prompt>" --enter --json`，回信让其通过 `orca orchestration send --to orca_session_id:<新会话ID> ...` 或写 `D:\Temp\...` 汇报；若终端在重启后关闭，可用 `orca terminal create --worktree "path:C:/Users/Administrator/orca/workspaces/cats/conger" --title "<name>" --command "doubao -C D:\nativeScience\ns\Native-Science\nexus-agent-main" --keep-open --json` 重拉。

---

## 三、P1/P2 优化收口状态与剩余待办（2026-12-18 实时更新）

1. **已完成（`机检前置：PASS` / `人工签收：待实测` `[E3]`）**：
   - **P1-1**：`McpSettingsPanel.tsx` 编辑已有 Server 全字段回填 + `cwd` + 类型切换防 `.strict()` 报错（`typecheck` + `McpSettingsPanelEdit.domtest.tsx` 4/4）。
   - **P1-2**：群聊 `mentions_only` 双源解析（`input.mentions` + 正文 `@`）与默认 sender 自提及防呆（`typecheck` + `catsGroupRelay` 14/14 + `CatGroupsPanelMentions` 4/4 + `CatsWorkbench` 29/29；J3B：旧面板 `CatGroupsPanel` 及旧 DOM 测试已删除，解析能力由 `CatsGroupRelayService`/`CatGroupHomeChat` 承载并保留纯逻辑测试；历史 PASS 按当时快照保留）。
   - **P2-1**：`CatsWorkbench.tsx` 新建/配置页统一为原生 `ModelSelector`（无损保留 `provider_account_id`；`typecheck` + `CatsWorkbench` 33/33 + `CatHomeChatRace` 12/12）。
   - **P2-2**：`NewCatModal` Fork 预填（名称/来源/可编辑 `seedPrompt`）+ `CatGroupsPanel.handleRefresh` `Promise.all` 并发化（`CatHomeBranchFork` 3/3 + `CatGroupsPanelMentions` 5/5；J3B：旧面板 `CatGroupsPanel` 及旧 DOM 测试已删除；历史 PASS 按当时快照保留）。
   - **P2-3**：`App.tsx` 启动 `getCurrentWorkspace` 惰性化 & `listSessions` 去重 + `AgentHostClient`/`index.ts` `session:list` shutdown 竞态守卫（`typecheck` + `AppStartupAndShutdownRace` 7/7）。
   - **P2-4（只测不改 `PASS`）**：固定 2 成员 10 轮（36 Run）未达 128 上限呈 +351–455 KB/round；160 Run（16KB thinking）跨过 `RunTraceStore` 128 LRU 拐点后，WS 斜率 80.79→12.00 KB/Run（-85.1%）、Private 84.38→5.39 KB/Run（-93.6%）近似收敛（[p2_sidecar_rss_slope_report.md](file:///D:/Temp/p2_sidecar_rss_slope_report.md)）。
   - **去重 P5-1 ~ P5-4（`PASS` / 仅历史记录）**：`CatWorkspacePanel` 只读 Diff 统一复用原生 `GitDiffView`（3/3；J3B：旧面板 `CatWorkspacePanel` 及旧 DOM 测试已删除，原生 `GitDiffView` 与活跃工作区路径保留；**旧面板已删除（J3B）/仅历史记录，不代表当前生产导航存在**）；已删除 0 引用死代码 `CatModelPicker.tsx`；`CatHomeChat` `ModelSelector` 补齐 `externalCatalog`、多账户 `provider_account_id` 编解码与 `effortOptions`（5/5）；`CatChatMessageRow` 非 `fullBleed` assistant 分支复用 `MarkdownRenderer`（5/5）。（历史 PASS 均按当时快照保留；活跃组件 i18n 见顶部 J2B/J2G/J2L 摘要）
   - **Cats `AskUserQuestion` 闭环（Batch A1 + A2 + B，`PASS` / `待实测`）**：`shared/catsApproval.ts` + `CatsApprovalBridge.ts` + `CatsPermissionPolicy.ts` 扩展 `tool_args` / `updated_input` 与三模式受控策略（9/9）；`sidecar/cats_host.py` 暴露 `AskUserQuestion` Schema（`pytest` 67/67）+ `CatsToolBroker.ts` 复用 `askUserQuestionTool`（14/14）；`CatHomeChat.tsx` 直接复用原生 `ApprovalCard.tsx`（3/3）。
2. **剩余待办**：
   - **域内重构（D1，中风险单独立项）**：`CatsWorkbench` 内联新建面板与 `NewCatModal` 共享逻辑抽取。
   - **外部/人工验证**：真实公网长输出/断网重连体验验证 + 主人桌面实测签收（`Native Science.lnk`）。
   - **旧计划裁剪记录**：`CATS_NATIVE_SCIENCE_PLAN.md` 中 `P3-4` 已由全局 `McpManager` + `CatToolPolicyPanel` 覆盖予以裁剪；`P3-3` 降级为按需复用 Native `ApprovalCard`。
