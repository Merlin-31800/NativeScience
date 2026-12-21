# 契约：TodoWrite/TodoRead 对齐 Claude Code 官方语义

日期：2026-11-07（v3：出处分层修正 + deleted 第四态 + nudges 落地 + Task* 正名）
范围：任务清单工具（工具层 + 事件层 + 子代理 + 系统提示 + UI 呈现）。

## 1. 语义与出处（v3 分层标注，勿再混称"官方"）

**图例**：`【官方】`= 可访问的官方文档逐字可核；`【镜像】`= Claude Code 系统提示转录（社区镜像 Piebald-AI/claude-code-system-prompts），**非官方文档**；`【观察】`= 第三方机制分析。

| 主题 | 表述 | 出处 |
|---|---|---|
| 工具构成 | 【官方】"Claude Code provides the four Task tools, or `TodoWrite` instead when you set `CLAUDE_CODE_ENABLE_TASKS=0`."（四件套 = TaskCreate/TaskGet/TaskUpdate/TaskList） | code.claude.com/docs/en/agent-sdk/todo-tracking |
| 生命周期 | 【官方】**四态**：Created(`pending`) → Activated(`in_progress`) → Completed(`completed`) → Removed（`status:"deleted"` via TaskUpdate）；"Claude may skip todos for very short or single-step requests." | 同上 |
| 使用时机 | 【官方】3+ 步复杂任务 / 用户给清单 / 长任务 / 显式请求 | 同上 |
| 提醒注入 | 【官方】"**Task list nudges**: in a session that has the task-tracking tools, a prompt to update the task list when Claude hasn't touched it for several turns"；可用 `CLAUDE_CODE_DISABLE_ATTACHMENTS=1` 关闭 | code.claude.com/docs/en/agent-sdk/modifying-system-prompts |
| 核心规则（三条） | 【镜像】"Exactly ONE task must be in_progress at any time (not less, not more)"；"Mark tasks complete IMMEDIATELY after finishing (don't batch completions)"；"When in doubt, use this tool" | Piebald-AI/claude-code-system-prompts（**非官方**，官方 todo-tracking 页无这些表述） |
| Schema | 【镜像】todos: [{content, status, activeForm}]；【官方】Task 侧为 subject/description/activeForm + status | 镜像 + 官方 |
| 存储 | 【观察】cc 存 `_app_state["todos"]` 按 session_id 键控的内存态，不入对话历史、不落工作区文件 | 第三方机制分析（掘金 7646621524199833641） |
| UI | 【观察】实时清单面板；in_progress 显示 activeForm | 同上 |
| 子会话 | 【镜像】子会话禁用 todowrite/todoread | 社区对比表（8ツール比較） |
| 成功返回 | 【镜像】固定确认语 "Todos have been modified successfully. …" | 镜像 |

**v3 更正**：v1/v2 把【镜像】三条当【官方】引用（含一次虚构逐字引文），已全部改正并按来源分层。官方文档**没有**"唯一 in_progress"这条规则。

## 2. 现状审计（对齐前）

| 项 | 现状 | 结论 |
|---|---|---|
| TodoWrite 语义 | content/status/activeForm schema ✓、全部完成清空 ✓、固定确认语 ✓ | 已对齐 |
| TodoRead | **缺失** | 需补 |
| 存储 | 工作区全局 `.nexus/todos.json`——**跨会话污染**（A 会话清单出现在 B 会话）且落盘于用户工作区 | 需改会话级内存态 |
| 工具描述 | 三句话简写，无 cc 的使用时机/禁用场景/立即完成/相关性剔除/阻塞规则 | 需重写为 cc 语义 |
| 事件/UI | 工具执行后无任何事件，renderer 无从感知；无清单面板 | 需补 todo_updated 事件 + TodoCard |
| 子代理 | 未排除，子代理可调用且共享全局文件 | 需排除 |
| 系统提示 | 无任务追踪指引 | 需补节 |
| 提醒注入 | 无 | 记录延后（注入时机启发式需单独设计） |

## 3. 对齐决策（本次落地）

1. **工具层**：TodoWrite 重写描述（cc 语义：3+ 步/立即完成/单一 in_progress/相关性剔除/阻塞建新任务/when in doubt）；存储改会话级内存 Map（sessionId 键控，host 进程内，重启即清——cc 同款）；空数组显式清空；保留固定确认语。新增 TodoRead（返回当前会话清单 JSON）。
2. **事件层**：新增 AgentEvent `todo_updated {todos}`；工具写入后经 `context.emitAgentEvent` → StreamingToolExecutor hooks.onEvent → host → main 批量通道 → renderer sessionEventBus → chatReducer（ChatState 增加 todos 字段）。
3. **子代理**：`SUBAGENT_EXCLUDED_TOOLS` 加入 TodoWrite/TodoRead（cc 子会话禁用语义）。
4. **系统提示**：getBaseSystemPrompt 增加 TASK TRACKING 节（cc 语义英文，含 3+ 步时机/单一 in_progress/立即完成/全部完成清空/琐碎任务不建清单）。
5. **UI**：ChatPane 时间线上方常驻 TodoCard（非空才显示）：⬜/🔄/✅ 三态、in_progress 显示 activeForm 并高亮、completed 置灰划线、头部 "任务清单 · x/y 完成"；todo_updated 携带空数组时面板自动消失（=全部完成清空语义）。
6. **延后项**：未使用提醒注入（时机启发式：多步工作 N 轮未用 → 注入 user 消息，需防循环）；清单跨重启持久化（cc 亦不持久）；Task 四件套（TaskCreate/Get/Update/List 新原语，独立专项）。

## 4. 落点

- `src/main/agent/tools/coreTools.ts`（重写 TodoWrite + 新增 todoReadTool + 会话级存储）
- `src/main/agent/index.ts`（注册 TodoRead）
- `src/main/agent/subagents/roles.ts`（排除集 +2）
- `src/main/agent/core/AgentEngine.ts`（系统提示 Task Tracking 节）
- `src/shared/types.ts`（TodoItem + todo_updated 事件）
- `src/shared/chatReducer.ts`（ChatState.todos + reducer case）
- `src/renderer/src/components/TodoCard.tsx`（新组件）+ `ChatPane.tsx`（挂载）
- 测试：`tests/todo_tools.test.ts`（bun）、`tests/dom/TodoCard.domtest.tsx`（vitest，含 ChatPane 事件链 e2e）

## 5. 门禁

bun 全量 + vitest 全量 + typecheck 双端 + build 三端（见 docs/进度.md 当日条目）。

## 6. v3 落地（2026-11-07，按官方原文证据修正）

1. **出处分层**：`coreTools.ts` 头注 / `AgentEngine` 系统提示 §10 / `roles.ts` 注释改为按【官方】/【镜像】标注；删除"1:1 Claude Code"的笼统表述。
2. **补 `deleted` 第四态**：工具入参 zod enum 增 `deleted`；`execute` 过滤掉 deleted 项（= 官方 "Removed" 语义），存储与 `todo_updated` 事件只带非 deleted 项，过滤后为空即清空。`TodoItem` 显示类型保持三态（UI 不变）。
3. **Task list nudges**：`AgentEngine` 计数"自上次 TodoWrite 以来的工具完成步数"（阈值 10，`NEXUS_TODO_NUDGE_STEPS` 可配），经 `drainPendingInput`（模型请求边界，与子代理通知同通道）注入一条 user 提醒；仅在会话已有在用清单时触发（避免噪音）；注入后归零；`NEXUS_DISABLE_TODO_NUDGE=1` 可关。
4. **Task\* 正名**：后台进程四工具 `TaskCreate/TaskList/TaskOutput/TaskStop` → `BackgroundTaskCreate/List/Output/Stop`（旧名保留 alias 过渡）；权限集/子代理排除集新旧并存（权限按"被调用名"匹配）；修正 taskTools 头注的"1:1 cc Task*"错误表述。**不新建** cc 四件套清单原语（跨会话持久化属独立专项），`TaskCreate/TaskList` 名字腾出待后续。
5. **移除 in_progress 硬校验**：该规则无官方依据（仅镜像），`>1 → throw` 删除；描述与系统提示同步去掉该表述。

## 7. 门禁

bun 全量 + vitest 全量 + typecheck 双端 + build 三端 + 真链路 GUI E2E（见 docs/进度.md 当日条目）。

## 8. v4（2026-11-07）：官方 Task 四件套落地

依据用户提供的官方文档原文（todo-tracking 全文），实现此前缺失的四件套与四态生命周期：

1. **新文件 `src/main/agent/tools/taskListTools.ts`**：
   - `TaskCreate {subject, activeForm?}`——ID 由工具分配（`task_<ts>_<n>`），**结构化输出 TaskCreateOutput `{task:{id,subject}}`**（结果文本 JSON 交付）；创建即 `pending`。
   - `TaskUpdate {taskId|id|task_id, status?, activeForm?|active_form?}`——官方键名修复逐字对齐；`status:"deleted"` = Removed（直接移除）；其余三态就地更新。
   - `TaskGet {taskId|id|task_id}` 单任务详情；`TaskList {}` 全表。
   - 存储：会话级内存 Map（千会话有界），与 TodoWrite 同语义；每次变更 emit `todo_updated`（subject→content 映射），**TodoCard 面板零改动复用**。
2. **接线**：index.ts 注册四件套；`READ_ONLY_TOOLS` +4（仅会话内存态，无审批）；`SUBAGENT_EXCLUDED_TOOLS` +4（任务清单是主会话进度面板）；BackgroundTask* 释放 `TaskCreate`/`TaskList` 旧别名（名字归还清单原语，snake_case 后台别名保留）。
3. **提醒联动**：query 循环的 task-list 提醒同步认可 `TaskCreate/TaskUpdate` 为"已触碰清单"，文案改为 "The task list tools haven't been used yet…"。
4. **测试**：`tests/task_list_tools.test.ts` 6 例（生命周期/TaskCreateOutput/键名修复三写/deleted 移除+空事件/负向+会话隔离/UI 映射/权限+排除接线）；`todo_engine_e2e` 新增引擎级四件套全链路用例（Create 取 ID→Update 键修复→List→deleted→面板空事件）。
5. **门禁**：vitest 29 文件 151 例；bun 1203 pass / 1 fail（DuckDuckGo 真实网络，既有非改动域）；typecheck 0 错；build 三端；真链路 GUI E2E 9/9（含 R4 提醒链路）。

仍保留：TodoWrite/TodoRead（legacy 路径，cc `CLAUDE_CODE_ENABLE_TASKS=0` 同位）；`CLAUDE_CODE_ENABLE_TODO_TOOLS` 类开关未做（我们恒启用，无按模型分级的诉求）。
