# 契约：会话分叉对齐 Anthropic 官方文档

日期：2026-11-06（同日子代理审查修订 v2）
范围：会话分叉/分支（forkSession 链路 + 消息级按钮）与 Anthropic 官方文档语义对齐。

## 1. 官方语义（调研结论，含出处）

| 机制 | 官方定义（逐字引用） | 出处 |
|---|---|---|
| `--fork-session`（CLI） | "When resuming, create a new session ID instead of reusing the original (use with `--resume` or `--continue`)" | code.claude.com/docs/en/cli-reference |
| `/branch`（斜杠命令） | "Create a branch of the current conversation at this point"——尝试新方向而不丢失原会话；"Switches you into the branch and preserves the original, which you can return to with `/resume`" | code.claude.com/docs/en/commands；语义最全出处 sessions.md#branch-a-session |
| `/fork`（斜杠命令） | "Copy the current conversation into a new background session and **keep working here**."（带 prompt 时副本立即开始工作） | code.claude.com/docs/en/commands |
| `/rewind`（别名 /checkpoint、/undo） | "Rewind the conversation and/or code to a previous point, or summarize from a selected message"——原地恢复而非分叉。真源引文（checkpointing 页 NOTE，关于 Summarize）："Summarize keeps you in the same session and compresses context, like a targeted `/compact`. To branch off and try a different approach while preserving the original session intact, use `/branch` or `claude --continue --fork-session` instead." | code.claude.com/docs/en/checkpointing |
| 分叉会话的呈现 | "Sessions created with `/branch` or `--fork-session` get their own session IDs and appear as separate rows."；"The original is unchanged on disk and remains in the session picker" | code.claude.com/docs/en/sessions |

（v2 修订注：v1 曾将 "Rewinding is not a branch — it operates within the same session" 标为逐字引用，经子代理独立重取官方页面核实该句不存在，已替换为上文真实引文。语义结论本身不变。）

核心区分：官方文档中 **branch = 分支并切换**、**fork = 复制并留在当前**、**rewind = 原地恢复**，三者不可混称。

## 2. 现状审计（对齐前）

| 官方机制 | 对齐前现状 | 结论 |
|---|---|---|
| `--fork-session` | `sessionStore.forkSession`（sessionStore.ts）：新 UUID + 整文件一次性物化新文件（append-only 契约）+ `(Branch N)` 标题去重（对齐 cc-haha getUniqueForkName）+ 元数据 1:1 保留（tag/agentName/agentColor/mode）+ 每条消息 `forkedFrom` 溯源 + `branch-checkpoint` 模型上下文检查点随迁。注：我方支持**任意消息处**截断（官方 `--fork-session` 为整段复制到最新），为超集扩展 | ✅ 语义已对齐 |
| `/branch` | 行为已对齐（新会话 + `openTab` 切换过去 + 原会话保留在侧栏/标签，可随时切回 = 官方 "return via /resume" 等价物）；但 UI 命名错位：按钮叫「从此处创建分叉会话 (Fork)」+ GitFork 图标；且新分支不刷新侧栏（违反 "appear as separate rows"） | ❌ 术语需对齐为 Branch；侧栏刷新需补 |
| `/fork` | 缺失——只有"切换过去"变体，没有"复制出新会话但留在当前" | ❌ 需补齐 |
| `/rewind` | 无原地恢复 UI（后端 `setActiveBranch` 消息 DAG 分支切换存在但无 UI 消费；无代码快照体系） | ⏸ 记录为差距，另行专项 |

## 3. 对齐决策

1. **术语对齐（已落地）**：消息级现有按钮改为「从此处创建分支会话 (Branch)」+ GitBranch 图标，行为不变（创建新会话并切换）。官方 `/branch` 分支点是"当前对话头部"，我们支持**任意消息处**分支——是超集扩展，非偏离。
2. **补齐 `/fork` 变体（已落地）**：每条消息新增「复制到新会话，留在当前 (Fork)」按钮（GitFork 图标）→ `forkSession(sessionId, messageId)` 成功后**不切换 tab**，派发窗口事件 `nexus-sessions-changed`；Sidebar 监听该事件刷新会话列表，副本立即可见。
3. **延后项（记录不实现）**：
   - `/fork` 带 prompt 副本立即开工（"the copy starts on it immediately"）——需副本 prompt 输入 UI，另接 sendMessage 链路；
   - `/fork` 副本的 worktree 隔离指令（官方要求副本改代码前自建 worktree，需 worktree 基建）；
   - `/rewind` 原地恢复体系（代码快照/恢复菜单/Esc Esc/从此点摘要）——独立专项；
   - `/branch [name]` 可选命名参数与确认时打印两个 session ID 的反馈；
   - 分叉树可视化（forkedFrom 溯源已有数据，展示层另做）。

## 4. 已知语义差异（审查补记，v2）

| 差异 | 官方行为 | 我方行为 | 处置 |
|---|---|---|---|
| /branch 的进程内切换 | "/branch copies the transcript and switches the running Claude Code process to write to it"；在途后台子代理/后台 Bash 的输出进入新分支；权限授权随分支带入（--fork-session 则不带） | 静态快照复制（更接近官方 --fork-session 语义）：在途工作输出留在原会话 | 记录为已知差异；若后续要做"分支带走在途子代理输出"需事件流重定向，另行专项 |
| Fork 副本命名 | 官方默认按会话首条 prompt 命名（"names the new branch after the first prompt"），无 "(Branch N)" 官方记载 | 副本沿用 `(Branch N)`（cc-haha getUniqueForkName 对齐） | 记录；后续可给 Fork 副本独立命名策略 |

## 5. 落点清单

- `src/renderer/src/components/ChatTimeline.tsx`：props 拆分为 `onBranchMessage` / `onForkCopyMessage`；用户/助手消息 hover 操作各两键（Branch=GitBranch 切换、Fork=GitFork 留在当前）；hover 容器补 `focus-within:opacity-100`（键盘可达性）。
- `src/renderer/src/workspace/pane-content/ChatPane.tsx`：`handleBranchMessage`（fork + openTab 切换 + 派发事件）/ `handleForkCopyMessage`（fork + 不切 tab + 派发事件 + toast 反馈）；两 handler 共享 `forkInFlightRef` 防重入（连点只产生一个副本）；`created=null`/异常路径弹错误 toast。
- `src/renderer/src/components/Sidebar.tsx`：新增 `nexus-sessions-changed` 监听 → `loadSessions()`（Branch/Fork 新会话均即时入列）。
- `src/renderer/src/App.tsx`：根挂全局唯一 `<ToastHost />`（word 子应用内实例移除——模块级 emitter 单槽，双实例"最后挂载者胜"会把 toast 落进隐藏容器）。
- `src/main/session/sessionStore.ts`：`forkSession` 临界区（读列表→算唯一名→写入）按源会话 `enqueueSession` 串行化——并发 fork 不再双双算出同名 "(Branch N)"。
- 测试：`tests/dom/sessionForkAlignment.domtest.tsx`（ChatTimeline 双键契约 + 旧命名回归 + 侧栏事件刷新）、`tests/dom/branchForkPane.domtest.tsx`（真实 ChatPane 语义不对称：Branch 开 tab/Fork 不开 tab/null 零副作用）。

## 6. 子代理审查修订记录（v2）

三个并行子代理（官方文档对比 / 分叉实现 / 资料库）对抗审查后，与本契约相关的修订：
1. [P1] §1 /rewind 行替换虚构引文为 checkpointing 页真实 NOTE 引文；出处表补 sessions.md。
2. [P2] Branch 也派发 `nexus-sessions-changed`（对齐官方 "appear as separate rows"）——已修。
3. [P2] §4 已知差异表补 /branch 进程内切换差异、Fork 副本命名差异。
4. [P2] §3 延后项补 worktree 隔离与 /branch [name]。
5. 实现层修复（详见 docs/进度.md 当日条目）：fork 防重入 + toast 反馈闭环 + forkSession 串行化。

## 7. 门禁

bun test tests/ 全量、vitest DOM 全量、typecheck 双端 0 错（见 docs/进度.md 当日条目）。
