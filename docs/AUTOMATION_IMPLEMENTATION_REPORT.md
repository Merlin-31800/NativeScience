# AUTOMATION_IMPLEMENTATION_REPORT — 实际修改内容、测试结果与遗留问题

> 分支：feat/automation-upgrade（基于 main@bd2a5be）· 日期：2026-11-01

## 一、修改清单（真实 diff）

### 数据与共享层
- `src/shared/types.ts`：新增 `CronRun`/`CronRunStatus`；ElectronAPI 增 `listCronRuns`/`onCronRunFinished`/`onCronNavigate`。
- `src/shared/agentHostProtocol.ts`：HostMessage 新增 `{ type: 'cron-run'; run: CronRun }` 变体（host→main 推送）。

### 后端（host 进程）
- `src/main/agent/tools/cronRuns.ts`（**新文件**）：runs.jsonl 存储——`startRun/finishRun`（含按 cronId 裁剪最近 100 条、error 截断 500 字符）、`loadRuns`（按任务过滤、新者在前）、`recordFailureStreak`（连续失败 5 次自动 `paused + disabledReason`，成功归零并清除原因）。
- `src/main/agent/tools/cronTools.ts`：`CronEntry` 增 `permissionMode/trigger/disabledReason/failStreak`；`cronMatchesNow` 改 croner（先归零秒位）；`validateCronSchedule` 保留原有格式检查（兼容既有错误文案契约）+ 追加 croner 语义校验；`registerCronRunner` 用模块级 workspace（支持切工作区重挂）。
- `src/main/host/entry.ts`：
  - `submitCronRun(entry, workspace, trigger)`：startRun → 推送 running → `submit`（**per-task 会话 `cron-<entryId>`**，`permissionMode` 默认 auto→该回合 bypass）→ `waitTurnOutcome` 收割终态 → finishRun → 推送终态；409=skipped。
  - `cronRegister`：cron 到期回调等完整执行并计入失败连击（阈值自动暂停）。
  - dispatch 新 case：`cron.runNow`（提交受理即返回，不阻塞 IPC 超时）、`cron.runs`、`cron.setWorkspace`。
  - 审批看门：`cron-*` 会话的 `approval_required` 10 分钟无响应自动拒绝（`scheduleCronApprovalTimeout` + 抽取 `resolveApproval` 供 'approval' case 复用）。
  - 回合结束把引擎权限模式重置为全局默认（防 bypass 泄漏到用户在同会话的交互回合）。
  - Turn 增加 `reason/error` 字段 + `turnOutcomes` Map（runId→终态）。
- `src/main/host/smoke.ts`：新增自动化端到端段（见 §三）。

### main 进程
- `src/main/index.ts`：`createAgentHost` 挂 `onCronRun` → 转发渲染层 `cron:run-finished` + 窗口未聚焦时系统通知（标题=任务名，点击恢复窗口并推送 `cron:navigate`）；`cron:runNow` 改走 host `cron.runNow`；新增 `cron:runs` IPC；`workspace:select-folder` 成功后调 `cron.setWorkspace`（修复调度器与 UI 的 workspace 错位）。
- `src/main/host/AgentHostClient.ts`：receive 处理 `cron-run` 消息 → 公开属性 `onCronRun`。

### preload
- `src/preload/index.ts`：`listCronRuns`/`onCronRunFinished`/`onCronNavigate`。

### renderer
- `src/renderer/src/utils/cronHelper.ts`：`getNextCronOccurrence`/`cronMatchesDate` 改 croner（删除 1 年逐分钟暴力扫描；与 host 同源）。
- `src/renderer/src/stores/scheduledTasksStore.ts`：**删除** localStorage 镜像与假种子任务；`ScheduledTask` 增 `permissionMode/disabledReason`；state 增 `runs/runsLoaded`；`loadTasks` 同步拉取 runs；`handleCronRunFinished` 实时 upsert；`runNow` 不再本地伪造。
- `src/renderer/src/components/ScheduledTasksView.tsx`：详情卡升级「执行设置 | 执行历史」双 tab；历史行（状态点/来源/耗时/开始时间/错误/查看执行会话 → `onOpenSession`）；侧栏任务项加最近执行状态点与自动暂停原因；弹窗加「执行权限」二选一（默认自动执行+提示文案）；立即运行 spinner 绑定真实 run 状态；新 prop `onOpenSession`。
- `src/renderer/src/App.tsx`：传入 `onOpenSession`（`openTab({kind:'chat', sessionId})` + 切回工作区）；监听 `onCronNavigate`（通知点击 → 跳自动化视图并选中任务）。
- `src/renderer/src/i18n/index.ts`：`scheduled/scheduledTitle` 8 语言改名「自动化/Automation/…」；新增 17 个 automation key × 8 语言。

### 测试
- 新增 `tests/cronRuns.test.ts`（4 用例：落盘/终态/裁剪/失败连击自动暂停/边界）。
- 更新 `tests/dom/scheduledTasks.domtest.tsx`（6 用例：改名断言、权限选择保存、历史渲染、历史空态等）。
- 扩展 `src/main/host/smoke.ts` 真实宿主冒烟：cron.runNow 真实执行 + skipped 记录 + 会话内容校验。
- 依赖：`package.json` 仅新增 `croner@^11.0.0`。

## 二、测试结果（已验证事实）

| 套件 | 结果 |
|---|---|
| `npm run typecheck`（node + web） | ✅ 双侧通过 |
| `bun test tests/cronRuns.test.ts` | ✅ 4 pass |
| `bun test tests/readFirstAndCron.test.ts`（croner 化后回归） | ✅ 7 pass |
| `npm run test:vitest`（全量 DOM，23 文件） | ✅ 120 pass（含 6 个自动化用例） |
| `bun test tests/` 全量 | ✅ 1110 pass；14 fail 中 13 个为**历史遗留**（已用 `git stash` 在干净 main 上复现同样失败：真实网络/进程/docx 依赖），1 个为本次测试时间戳精度问题（已修复为 5ms 间隔后通过） |
| **真实宿主冒烟** `node scripts/test-agent-host.mjs`（构建产物 + UtilityProcess 真实链路） | ✅ passed，`cronRunRecorded: true, cronSkippedRecorded: true`——cron.runNow 真实执行 per-task 会话回合、run 落盘 succeeded、并发触发记录 skipped、会话含执行内容 |

## 三、安全自查
- auto bypass 仅作用于自动化回合：回合结束重置引擎模式（entry.ts finally）；chat 路径不传 `permissionMode`，行为不变。
- ask 任务无人值守：审批 10 分钟超时自动拒绝 → run 记为 failed（error=超时文案），不永久挂起、不卡死后续触发（忙=skipped 可见）。
- run.error 仅错误 message（≤500 字符），无凭证通道；凭证脱敏沿用 logger 既有机制。
- 连续失败 5 次自动暂停，无无限重试。

## 四、遗留问题与后续建议
1. **cron 到期触发未进 smoke**（smoke 用 cron.runNow 手动路径覆盖同一条执行链；`* * * * *` 到期路径由 `tests/dom/cronIntegration.domtest.ts` + `readFirstAndCron.test.ts` 的 `checkAndFire` 用例覆盖到调度边界）。建议后续在 smoke 中加等待 60s 的真实到期用例（会拉长冒烟时长，暂缓）。
2. **token 成本**：`token_usage` 仍未 emit；CronRun 结构可平滑加 `tokenUsage` 字段。
3. **通知仅 Windows 原生通知默认样式**：未设 AppUserModelId，开发模式下通知可能显示 Electron 图标（打包后建议 `app.setAppUserModelId`）。
4. **`cron.runNow` 对 paused 任务放行**（视为显式手动覆盖），UI 侧边栏对 paused 任务仍显示运行按钮——符合预期但值得产品确认。
5. **跨任务全局执行历史页**未做（当前单任务历史已满足需求 D）；任务数增长后可加 n8n 式 All Executions 视图。
6. **ui-reference/（14+3 张参考截图）未提交**，保留在工作区 `D:\nexus\ui-reference\`；是否入库由仓库所有者决定。

## 六、三轮反馈修订（2026-11-01 会话命名）

**用户反馈**：会话列表全部同名；定时任务执行后会话名称没有同步；后端日志有报错待改进。

**排查结论（真实运行数据：`%APPDATA%\nexus-agent\`）**：
1. 同名主体是 6 个 "New Task" 会话——`App.tsx handleNewConversation` 固定以 'New Task' 创建，且 sessionStore 读取层把 title 回填进 customTitle（`sessionStore.ts` L796），使占位名被当成"用户命名"而永不更新。
2. cron 会话标题 = displayPrompt 前 60 字（`entry.ts submitOnce` 的 `p.prompt.slice(0,60)`——实际生效的是 displayPrompt 风格长串），未使用任务 title 字段。
3. 日志 11 条 ERROR 全部为 2026-10-30 的 DeepSeek 401（API Key 当时配置错误），10-31 起已正常运行；非代码缺陷，UI 侧已有"检查 API Key"的友好映射。

**修复（`src/main/host/entry.ts`）**：
- submission 增 `sessionTitle`；新建会话用它命名。
- 已存在会话：占位符标题（'New Task'/'New Conversation'/空）在首条消息后自动重命名为消息前 60 字；`sessionTitle`（自动化任务）每次执行同步为任务标题；`customTitle ≠ title`（用户手动命名）不覆盖。
- `submitCronRun` 传 `sessionTitle: entry.title`。
- 惰性自愈：存量错误命名的会话（含用户当前的 6 个 New Task）在下一次发消息/任务执行时自动纠正，无需迁移脚本。
- 真实宿主冒烟新增两条断言：cron 会话 title === 任务标题；'New Task' 会话首条消息后 title === 消息截断。

## 七、验证产物路径（历次）
- 冒烟证据：`docs/agent-host/evidence/development.log`、`docs/agent-host/evidence/development.json`（test-agent-host.mjs 自动生成）
- 参考截图：`D:\nexus\ui-reference\{zcode,trae,nexus}\`
- 本文档同级：AUDIT / GITHUB_RESEARCH / UI_DESIGN / UPGRADE_PLAN

## 八、第四轮：真实 cron 端到端测试后续 + 竞品对照修复批（2026-11-01/02）

> 依据：会话交接（.zcode/handoffs/session-handoff-2026-11-01-2255.md）+ 十阶段任务（审计/竞品/差距/方案四份文档同日交付）。分支新增 commit：`2d6835e`、`63fcfc0`、`5e8849c`、`a8e1ee7`、`4fc51df`、`bd4fcae`（均已 push，PR #8 更新并追加迭代评论）。

### 真实测试结论（已验证）
- PR 任务：定时任务全自动 create branch→file→commit→push→gh pr create，41 秒 succeeded，产物=PR #9（test/cron-pr-check → feat/automation-upgrade），diff 干净——即 `allowRepoWrites` 开启后的目标链路。
- 审查任务：3 commit 范围耗尽 max_turns（默认 25，AgentEngine.ts:157）失败；收敛到 1 commit 后 35-60s 稳定完成——由此落地「代码审查」模板（prompt 限定 1 commit）+ 测试文档第 9 节指引。
- 多实例双触发 + 已删任务复活：根因为 checkAndFire 全程无互斥 + 尾部全量回写（非调度器 bug）。

### 修改清单
- **`2d6835e`**：①跨进程触发锁 `acquireCronFireLock`（O_EXCL，pid 存活跳过/死接管，cronId 净化）+ checkAndFire 保存前重读磁盘按 id 合并（不复活已删任务，cronTools.ts:153-181、249-259）；②`CronEntry.allowRepoWrites` 显式仓库写口子（不加 deny/不注禁写指令，cronTools.ts:97-114），弹窗「更多设置」开关+i18n×8；③mapRemoteTask 透传 mailNotify/mailAttachOutputs/allowRepoWrites（修「编辑→保存开关静默回退」丢字段 bug）；④「代码审查」预设模板；⑤测试文档第 9 节。
- **`63fcfc0`**：任务弹窗限高——展开「更多设置」超视口时头部/底栏被裁不可点；卡片 max-h-full+表单内部滚动+底栏固定。
- **`5e8849c`**：测试文档脱敏（收件邮箱不入库）+ 冒烟证据更新。
- **`a8e1ee7`**：**P1 修复** busy-skip 不计入连续失败——`isCronBusySkip`（cronRuns.ts）分类 409，`submitCronRun` done 返回 skipped 标记，cronRegister 对 skipped 跳过 recordFailureStreak（修复链证据：entry.ts:65→78-80→cronRuns.ts:107）；契约测试 `tests/cronFailStreak.test.ts`。
- **`4fc51df`**：任务卡调度徽章（`describeCronRule` 规则·下次 + 累计运行次数，不暴露表达式）+ 历史表格化（触发时间/来源/状态/时长/操作，保留错误友好文案与打开会话）；`formatNextRunCompact`；修 `parseCronToConfig` 周字段不认 `a-b` 范围（`0 9 * * 1-5` 此前退化为每周一，编辑弹窗同样受益）；i18n 6key×8。
- **`bd4fcae`**：`app.setAppUserModelId('ai.nexus.agent')`（Windows 通知身份，关闭 v1 遗留 #3）。

### 测试结果（已验证事实）
| 门禁 | 结果 |
|---|---|
| `npm run typecheck` | ✅ 0 错误 |
| `npm run test:vitest` | ✅ 125/125（新增：跨进程锁/合并保存 6 例、allowRepoWrites 指令 2 例、allowRepoWrites 开关 2 例、describeCronRule/紧凑下次运行 2 例、徽章/表头/次数断言） |
| `bun test` cron 相关 4 文件 | ✅ 26 pass（含 409 分类/skip 契约/锁互斥/死进程接管/防复活） |
| `npm run build` | ✅ |
| `node scripts/test-agent-host.mjs` | ✅ passed=true（cronRunRecorded/cronSkippedRecorded） |
| `bun test tests/` 全量 | 1145 pass / 14 fail——14 个失败经 git stash 干净树复跑确认为存量环境依赖型（真实网络/论文附件/WS E2E），与本轮无关 |
| 真实 cron 链路 | PR #9 全自动创建（上一会话实测）；本轮未重跑真实 API，代码验证+冒烟覆盖 |

### 遗留更新
- ~~v1 遗留 #3 AppUserModelId~~ ✅ 已修（bd4fcae）。
- v1 遗留 #1（smoke 未含真实到期 tick）、#2（token_usage）、#4（runNow 放行 paused，维持产品语义）、#5（跨任务全局历史页）不变；新增后续规划项（任务级 maxTurns、UI 第二批状态过滤/未读/通知条）见 `AUTOMATION_UPGRADE_PLAN.md` v2 决策表。
- PR #9（定时任务测试产物）仍 OPEN，等仓库所有者决定关/留。
- 本轮新增文档：`AUTOMATION_COMPETITIVE_ANALYSIS.md`（新）、`AUTOMATION_GAP_ANALYSIS.md`（新）、`AUTOMATION_ARCHITECTURE_AUDIT.md`（v2 复审章节）、`AUTOMATION_UPGRADE_PLAN.md`（v2 决策表）、本文档第四轮章节。
