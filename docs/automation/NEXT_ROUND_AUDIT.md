# NEXT_ROUND_AUDIT — Automation 下一轮开发前置审计（阶段 0）

- 日期：2026-11-02 · 分支 `feat/automation-upgrade` · HEAD `c376e74` · 审计人：本轮开发会话
- 方法：沿真实调用链读源码 + 可复现脚本实测权限矩阵（§4）；所有行号为 `c376e74` 下真实行号（函数名锚定）。
- 证据分级：已验证（源码/实测）/ 技术推断（注明）/ 未验证（明确标出）。

## 1. 版本与 Git 状态（已验证）

- 分支 `feat/automation-upgrade`，HEAD `c376e74`（docs 批）。PR #8 OPEN（base main）。
- 工作区未提交项（**保持不动**）：`docs/agent-host/evidence/development.json`（M，冒烟证据churn）、未跟踪 `cron-pr-test-note.md`（PR#9 产物）、`permission-check.txt`、`ui-reference/`。
- 测试基线（本轮实跑）：
  - `npm run test:vitest`：23 文件 **125/125 通过**，0 跳过 0 失败。
  - `bun test tests/`：**1172 测试 / 146 文件，13 fail + 1 error**——全部属于已知环境依赖集合（DuckDuckGo 真实网络、华中大论文附件缺失、Word 页眉真实文档、WS 网关 E2E 4 例；R6 本轮自愈通过）。与上一轮 14 fail 相比少 1 个（R6 时序型波动），无 automation 相关失败。
  - 命令：typecheck `npm run typecheck`；DOM `npm run test:vitest`；bun `bun test tests/`；构建 `npm run build`；真实宿主冒烟 `node scripts/test-agent-host.mjs`。

## 2. 当前架构与调用链（已验证，只列与六项需求相关的主干）

```mermaid
flowchart LR
  U[任务弹窗/模板卡] --> ST[store.saveTask] --> IPC[cron:save] --> CJ[(crons.json)]
  SCH[checkAndFire cronTools.ts:234\n60s tick+触发锁] -- fire --> SUB[submitCronRun entry.ts:45]
  SUB -- auto→bypass / ask\nentry.ts:268 --> ENG[AgentEngine\napplyCodexPolicyForMode :253]
  ENG --> PE[PermissionEngine.evaluate :250\ndeny规则→敏感写→显式规则→plan门→Codex矩阵→模式默认]
  ENG --> SG[SandboxGuard]
  SUB --> RN[finishRun cronRuns.ts:53\nruns.jsonl 状态机]
  RN -- cron-run 消息 --> UI[历史 Tab 表格]
```

- **Scheduler**：60s tick 现读磁盘 → paused/55s 去重/cronMatchesNow → O_EXCL 跨进程锁（cronTools.ts:153-181）→ `cronRunnerCallback`；保存前按 id 合并（:249-259）。
- **Runtime 接收**：`submitCronRun`（entry.ts:45-72）→ per-task 会话 `cron-<id>` → `submit`；`permissionMode ?? 'auto'`，auto 映射引擎 bypass（entry.ts:268）。
- **Run 持久化**：`startRun` 追加 running → `finishRun` 写终态（succeeded/failed/skipped，durationMs，error≤500）→ 按 cronId 裁 100 条；run↔session 经 `run.sessionId` 关联，UI 点击打开会话。
- **取消机制已存在可复用**：entry.ts:415 `turn.cancelled=true; manager.abort(sid)`，turn reason='aborted'（:279）；会话级 `engine.abort()`（:181）。
- **token 用量**：`token_usage` 事件**类型存在**（shared/types.ts:79：promptTokens/completionTokens/totalTokens）但 AgentEngine 与全部 6 个 provider **零发射**（全仓 grep 无产出点）；turn 终态只含 `{reason,error}`（entry.ts:224）。
- **maxSteps**：引擎全局默认 25（AgentEngine.ts:157），submission 无任务级覆盖字段。
- **任务创建**：弹窗=结构化表单（周期选择器/cronHelper），无 NL 输入；**对话内自然语言创建已真实可用**（Agent 的 CronCreate 工具，需审批）；host 侧已有可复用的轻量 LLM 调用先例（AI 会话标题摘要，entry.ts:240）。
- **历史**：`cron:runs` IPC 全量返回（新者在前），UI 表格（触发时间/来源/状态/时长/操作），**无筛选**；运行中=RunStatusDot+文案。

## 3. 六项需求的当前实现状态

| # | 需求 | 状态 | 证据 |
|---|---|---|---|
| 1 | 权限边界核实 | **部分实现，实测 4 项缺陷**（§4 矩阵） | PermissionEngine.ts:250-447 |
| 2 | 任务级 maxTurns/timeoutMs | **未实现**（maxSteps=25 全局；无墙钟超时；取消机制可复用） | AgentEngine.ts:157、entry.ts:415 |
| 3 | Run 状态语义 | **部分**（running/succeeded/failed/skipped；缺 cancelled/timed_out/pending；skipped 已不计失败） | cronRuns.ts:37-117 |
| 4 | Token 用量 | **暂不可实现**（类型有、引擎零发射；按纪律不做估算、不重构 Runtime） | types.ts:79、entry.ts:224 |
| 5 | 历史筛选/运行中提示 | **未实现筛选**；运行中提示已有 | ScheduledTasksView 历史 Tab |
| 6 | NL 创建+方案确认 | **对话路径已有**；表单路径无 NL；无确认摘要环节 | cronTools CronCreate、entry.ts:240 先例 |

## 4. 权限边界审计——实测矩阵（已验证，临时脚本驱动 PermissionEngine 真实代码，脚本已删）

装配事实：**cron auto → 引擎 bypass + Codex 预设 `(never, danger-full-access)`**；cron ask → `(untrusted, workspace-write)`（AgentEngine.ts:253-265、entry.ts:268）。

| 场景 | 工具调用 | 实测结果 |
|---|---|---|
| bypass(auto) | Write 工作区内 / 工作区外 / `.git` 内 | **全部 ALLOW**（danger-full-access 无路径约束） |
| bypass(auto) | Bash `echo > 工作区外`、`node -e writeFileSync`、`&&` 链写 | **全部 ALLOW**（重定向无检测；unrestricted FS） |
| bypass(auto) | `mcp__*` 任意工具 | **DENY**（policy=never 语义，PermissionEngine.ts:376-385）——**cron auto 任务实际无法使用 MCP** |
| bypass(auto) | Bash `format C:` | **ALLOW**（危险启发未覆盖 format） |
| bypass+禁写 deny（当前默认 cron） | Write 类 | DENY（session deny 压 bypass，:255-269）✓ |
| bypass+禁写 deny | **Bash 重定向/子进程写** | **ALLOW**——禁写名单（CRON_WRITE_TOOLS，cronTools.ts:84）不含 Bash，实证坐实既有边界 |
| ask（untrusted+workspace-write） | Write 工作区内 ALLOW / 工作区外 ASK / Bash 重定向外 ASK / MCP ASK | 符合预期（untrusted 写被降级 on-request 处理，PermissionEngine.ts:415） |
| 只读候选预设（on-request+read-only） | Write → **ASK**（无人值守=10 分钟超时拒绝，慢速拒绝）；**Bash 重定向 → ALLOW（绕过只读！）**；MCP → ALLOW | read-only 预设**不能**直接当自动化「只读」用 |

**结论**：①「只读」目前不存在真实工具层保障——禁写 deny 名单挡得住 Write 类、挡不住 Bash；read-only 沙箱预设在本项目（无 OS 沙箱）下同样被 Bash 绕过。②bypass 的 MCP 全拒是 fail-closed 设计，但对 cron 任务是静默能力缺失。③`format C:` 未被危险启发拦截。④普通聊天会话走 ask/untrusted，行为与上述 ask 行一致，未被 cron 逻辑污染（回合结束重置，entry.ts:308）。

**未验证项**：MCP 工具在 ask 会话经用户批准后的实际执行路径未端到端跑（矩阵为引擎级验证）；SandboxGuard 对 Bash 子进程的覆盖未逐行审计（下一批实施时先补读 src/main/agent/sandbox）。

## 5. 已存在问题与风险（按严重度）

1. **R1（P0）**：「只读/禁写」对 Bash 无工具层约束——间接写（重定向/`node -e`/子进程）完全放行（§4 实证）。
2. **R2（P1）**：`format C:` 等破坏性命令未被危险启发拦截，bypass 下直接放行。
3. **R3（P2）**：cron auto 下 MCP 全 DENY 属隐式行为，任务创建时无任何提示，任务会以「工具不存在/失败」收场。
4. **R4（P2）**：无墙钟超时——挂起回合只能靠 maxSteps 或审批超时兜底；长任务可无限占用。
5. **R5（P3）**：历史无筛选；cancelled/timed_out 无独立状态。

## 6. 历史文档与当前源码差异核对（任务指定专项）

- **「Architecture Audit 曾指出 skipped 影响 failStreak；Gap Analysis 说已修 a8e1ee7」**：`git show a8e1ee7` 实查——diff 恰为「isCronBusySkip 分类 409 + done 返回 skipped + cronRegister 跳过计数」，`tests/cronFailStreak.test.ts` 4 用例钉住语义。**当前源码行为=已修复**，两份历史文档分别记录的是修复前/后状态，无矛盾。本轮不需要再改。
- v1 报告「Bash 不拦是设计」的表述需精确化：Bash **并非不评估**——evaluateCommand 有 execpolicy 规则+`;`/`&&`/管道切分（codexPolicy.ts:248、268）+危险启发；缺口在 (a) bypass=unrestricted 无 FS 约束 (b) **无重定向目标检测** (c) 启发未含 format 类命令。

## 7. 可复用的现有实现（极简主义清单）

- 权限：session deny 机制+`addSessionWriteDeny`（压 bypass 已有决定性测试）、`applyCodexPolicyForMode` 预设映射、SandboxGuard、`ApprovalStore`。
- 限制/取消：`manager.abort`+`turn.cancelled`+reason='aborted' 全链（entry.ts:415、:279）；maxSteps 传参通道（submission→engine）。
- Run：cronRuns.ts 状态机与裁剪、runs.jsonl、`cron-run` 推送、历史表格+RunStatusDot。
- NL：对话内 CronCreate（已可用）；host 侧轻量 LLM 调用先例（AI 标题，entry.ts:240）；cronHelper 的 parseCronToConfig/buildCronFromConfig（解析结果→表单预填）。

## 8. 建议修改的文件（按批次，详情见随批方案）

| 批次 | 文件 | 原因 |
|---|---|---|
| B1 权限 | cronTools.ts（CRON_WRITE_TOOLS→只读语义/模式定义）、entry.ts（任务模式→引擎装配）、PermissionEngine/codexPolicy（Bash 重定向检测、危险启发补 format）、tests（边界矩阵测试入库） | 工具层强制只读，不靠 prompt |
| B2 限制+状态 | cronTools.ts（CronEntry.maxTurns/timeoutMs+校验）、entry.ts（submission 透传+墙钟定时器→复用 abort）、cronRuns.ts（cancelled/timed_out 终态+计数语义）、ScheduledTasksView（状态文案）、tests | 任务级限制+状态区分 |
| B3 token | 视 B2 时确认的引擎事件管道而定；当前判定**暂不可实现**（零发射），只留类型与「不展示」 | 不估算不重构 |
| B4 筛选 | scheduledTasksStore/ScheduledTasksView（状态筛选 chips+计数）、tests | 复用现有 runs 数据流 |
| B5 NL 创建 | ScheduledTasksView（描述输入+确认摘要）、新解析 IPC（复用 entry.ts:240 的 LLM 调用先例）、i18n×8 | 复用对话创建的解析先例 |
