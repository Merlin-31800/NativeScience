# NEXT_ROUND_CHANGELOG — 本轮实际改动记录

## Batch B：一次性/有限次任务（AUTO-001，2026-11-06，**已冻结**——闭环审计 CONDITIONAL PASS；未提交等 commit 授权）

### 修改文件
| 文件 | 目的 |
|---|---|
| `src/shared/cronLimits.ts` | `CRON_MAX_RUNS_BOUNDS` [1,1000] + `clampMaxRuns`（非法/缺省→undefined=无限循环） |
| `src/main/agent/tools/cronTools.ts` | CronEntry +`maxRuns`/`runCount`；`accountScheduledFire`（受理即计数+达上限自动停用，孤儿补记账同口径）；`pinnedCronForDelay`（host 换算 pinned cron，向上取整）；CronCreate +`delayMinutes`（1-525600，与 schedule 互斥）/`maxRuns`，描述手册化时间语义；CronUpdate +maxRuns（runCount 归零）；CronList runs N/M |
| `src/shared/nlTaskParse.ts` | FREQS/NlFrequency +`once`；+`date`（YYYY-MM-DD+真实日历日校验） |
| `src/main/host/naturalLanguage.ts` | 提示词枚举+once（A2 同源）+date 字段+host 今日日期锚+「一次性绝不映射为循环」规则 |
| `src/renderer/src/utils/cronHelper.ts` | RecurrenceConfig+`once`；pinned cron 换算/`parseOnceCron` 反解/`nextDateForTime` |
| `src/renderer/src/stores/scheduledTasksStore.ts` | ScheduledTask +maxRuns/runCount + mapRemoteTask 透传（防编辑丢失） |
| `src/renderer/src/components/ScheduledTasksView.tsx` | 「仅一次」pill+日期输入；循环频率「执行次数」输入；NL once 预填+确认摘要行；编辑回填；列表徽章+详情配额行 |
| `src/renderer/src/components/CronTaskCard.tsx` | 一次性/有限次语义行（仅执行 1 次/共 N 次+自动停用；delayMinutes 变体） |
| `tests/cronOnceFinite.test.ts`（新增） | 22 例：记账单元/CronCreate 参数面与互斥闸/CronUpdate 配额重置/checkAndFire 真实入口集成/cronHelper 换算反解/成功收割×完成停用交互/忙跳过回冲（验收轮增补） |
| `tests/nlTaskParse.test.ts` | +once 语义 6 例 + A2 同源性 2 例 |
| `tests/automationDefenseRegression.test.ts` | T1 过渡期 pin 翻转为永久守卫；CAP_ONCE/CAP_MAXRUNS 自动激活 |
| `docs/engineering/defense/`（4 文件） | FAILURE_CASES 总览+修复批注；DEFENSE_RULES A1 五层映射表；REGRESSION_TEST_PLAN T1 落地；README 状态行 |

### 核心实现
1. **一次性语义 = maxRuns:1**：不新增 onceAt/recurring 字段。绝对时间（「明天9点」）→ 模型给 pinned cron（日+月钉死）+ maxRuns:1；相对时间（「30分钟后」）→ `delayMinutes` 由 **host 自身时钟**换算 pinned cron（向上取整绝不早于 now+delay）——模型不经手时钟，根治自算时刻已过→静默滚一年（ZCode 同款警告根因）。
2. **有限次 = recurring schedule + maxRuns:N**：`accountScheduledFire` 在 checkAndFire 注册表锁内 RMW 记账（受理即计数；孤儿补记账同口径；手动 runNow 不计），达上限自动暂停、条目保留（历史可查）；恢复=手动继续（再获一次）或 CronUpdate maxRuns（计数归零）。
3. **NL 承接**：`frequency:'once'` 进白名单与提示词（同源），date 锚定 host 今日日期解析「明天/后天」；表单「仅一次」pill+确认摘要「仅执行 1 次，完成后自动停用」；审批卡全量参数可见；存量任务（无 maxRuns 字段）行为完全不变。

### 测试结果（实跑，2026-11-06）
| 门禁 | 结果 |
|---|---|
| 定向 4 文件（cronOnceFinite/nlTaskParse/automationDefenseRegression/cronCreateParams） | 84 pass / 0 fail（含 CAP_ONCE/CAP_MAXRUNS 门控目标测试自动激活转绿） |
| 自动化回归子集 13 文件 | 159 pass / 2 skip（既有门控）/ 1 fail = cronRuns.test.ts:69 已登记毫秒并列 flake（隔离复跑 2×过，与本次改动无关） |
| tests/cronTriggerB2.test.ts | 与维护基线一致：A1 pass（×3 复跑）、B1 已知未通过不变 |
| DOM 3 文件（cronHelper/scheduledTasks/SidebarCronSessions） | 27 pass |
| `npm run typecheck` | 0 错误 |

### 验收与修复轮（2026-11-06，任务书「Batch B 最终验收与独立复核」）

独立 Pre-PR Reviewer 审查结论 **CONDITIONAL PASS**（63 工具/313 万 tokens，无 P0/P1）；真实 Electron 窗口验收（playwright + launchNexus，`e2e/cron-once-finite.e2e.spec.ts`）覆盖任务书全部 8 流程：审批卡全量参数（`"delayMinutes": 1` JSON 可见）→ 批准 → CronTaskCard 语义行 → 表单「仅一次」创建 → NL 真实解析链预填+确认摘要 → 有限次 maxRuns:3 详情「0 / 3 次」→ **真实到点触发**（60s tick，run succeeded，runCount=1+自动停用）→ 渲染层刷新恢复 → 应用重启恢复。

**验收发现并已修复（主实施 Agent 最小范围）**：
- **P2-1**（真实窗口触发+Reviewer 静态链双双命中）：成功收割 `recordFailureStreak` 的 `if (ok) delete disabledReason` 会抹除完成停用原因 → 守卫改为 `ok && !entry.paused`（停用中条目原因保留；非停用条目陈旧原因仍清除=原语义）。`tests/cronRuns.test.ts` 旧行为断言同变更集翻转 + cronOnceFinite 增对照两例。
- **P2-2**（Reviewer 静态链）：编辑 unpinned 一次性任务（maxRuns=1，如 `schedule:'0 9 * * *', maxRuns:1`）次数输入被清空 → 保存退化为无限循环 → 次数输入初始化含 1（`ScheduledTasksView` maxRunsInput），编辑回填「次数 1」。E2E 增补 D2 流程（创建→编辑→回填断言→保存→注册表 maxRuns 保留）实证。
- **P2-3**（Reviewer 静态链，静态推断置信度高；活体并发未复现如实标注）：忙跳过（manual runNow 占用会话时定时受理）消耗配额=零执行即停用 → 新增 `revertSkippedFire`（终态收割回冲配额；解除停用仅限完成停用族 reason 含「停用」，失败自动暂停/手动暂停不误解除）+ entry.ts 收割接线 + 3 例单元。
- **P3-2**：NL 一次性意图机械守卫（原文含 明天/后天/N分钟后 而 freq≠once → schedule 待确认，宁确认勿静默）——AUTO-001 验收子句「daily 不再被静默接受」机械落地 + 2 例。
- **P3-3/P3-4**：详情配额行 `min(runCount, maxRuns)` 钳制显示；CronTaskCard 对 delayMinutes 创建从结果文本提取派生 schedule（下次运行显示正确）。
- Reviewer 其余 P3（记账失败补记账窗口/P3-1、活模型合规率未测）如实保留为已知限制。

**验收轮最终门禁（实跑）**：子集 13 文件 **169 tests / 167 pass / 0 fail**（2 skip=既有门控；cronRuns 裁剪 flake 本轮未触发）；DOM 27 过；typecheck 0 错；E2E 1 passed（2.1m，含真实触发与重启恢复）。修改文件新增：`src/main/agent/tools/cronRuns.ts`（P2-1 守卫）、`src/main/host/entry.ts`（回冲接线）、`e2e/cron-once-finite.e2e.spec.ts`（真实窗口验收 spec）。

### 已知限制（诚实边界）
- pinned cron 不含年份：过期一次性任务再编辑时 nextRun 显示次年日期（buildCronFromConfig shortcut 注释已登记；升级=落盘绝对日期字段）。
- 到点窗口=1 分钟粒度（cron tick 语义）；目标分钟应用未运行则该次触发错过（与既有周期任务同性质）。
- NL 路径次数（「连续 3 天」的 3）暂不自动解析进字段——表单手填，避免模型误析（五层映射表已登记）。
- ~~真实 Electron 窗口 UI 验收未做~~ → 已在验收轮完成（见上节；真实窗口 8 流程+E2E spec=1 passed）。

### 闭环审计与冻结（2026-11-06，任务书「Batch B 最终闭环审计与冻结」）

只读审计 + 第二名独立 Reviewer 修复后 delta 复核（36 工具/131 万 tokens）结论 **PASS**——首轮七项发现全部闭环（P2-1 守卫经可达状态穷举、P2-3 判据三态反例推演、E2E D2 静态核验含磁盘重读注册表），复核员实跑 cronRuns+cronOnceFinite 26/0、nlTaskParse 39/0、typecheck 0 错。八项审计全过（Reviewer 闭环/P2-1/P2-2/测试证据/E2E/变更归属/工作区保护均 PASS，P2-3=CONDITIONAL）。归属审计：基线 190→202 对平（+2 文件 +test-results E2E 产物净变动，tracked M 30=基线 20+Batch B 10）。两份审查报告已代存：`docs/engineering/defense/AUTOMATION_BATCHB_FIRST_REVIEW_CONDITIONAL_PASS.md`（首轮）、`AUTOMATION_BATCHB_FIX_DELTA_REVIEW.md`（delta PASS）。

**冻结裁定：CONDITIONAL PASS——Batch B 正式完成并冻结；CONDITIONAL 含义=仍有下述明确未验证项与 P3 遗留，非「无遗留风险」。Batch C/D 未授权、不启动。**

**遗留项（完整保留，不得改写为已解决）**：
1. P3：`tests/cronRuns.test.ts:81` 用例标题「成功归零并清除原因」与翻转后断言（原因保留）语义相反，待 commit 前顺手改标题（delta 复核问题 1）。
2. P3：`revertSkippedFire` 锁忙失败仅 WARN 无重试（delta 复核问题 2；可参照 recordManualFireAccounting 3 次有限重试）。
3. P2-3 活体并发碰撞（手动 run × 定时窗口毫秒级重叠）：静态高置信，**尚未实测**——不得改写为「并发安全已证明」。
4. cronRuns 裁剪 flake（毫秒并列，既有登记，未修）。
5. 锁协议 B1 未通过项及既有调查结论（专项维护状态，见 defense README）。
6. AUTO-003/005/006/007 等待后续产品决策或授权。

## Batch 1：自动化权限边界（2026-11-02，未提交——待用户验收后授权 commit）

### 修改文件
| 文件 | 目的 |
|---|---|
| `src/main/agent/permissions/readonlyGate.ts`（新增） | 只读命令判定器：白名单可证只读才放行，其余 fail-closed |
| `src/main/agent/permissions/PermissionEngine.ts` | `sessionReadOnly` 状态 + `setSessionReadOnly()` + evaluate() 第 1.1 步只读硬门（压过 bypass 与显式 allow） |
| `src/main/agent/permissions/codexPolicy.ts` | R2：危险启发补 format/diskpart/bcdedit/bootrec/mkfs*/fdisk/cipher /w/vssadmin delete/dd of= |
| `src/main/agent/core/AgentEngine.ts` | `setSessionReadOnly` 透传（同 addSessionWriteDeny 先例） |
| `src/main/agent/tools/cronTools.ts` | `CronEntry.writeAccess?: 'readonly'\|'allow'` |
| `src/main/host/entry.ts` | submission schema + 只读装配（强制 bypass+硬门）+ 回合结束清除（防泄漏交互回合） |
| `src/renderer/src/stores/scheduledTasksStore.ts` | ScheduledTask.writeAccess + mapRemoteTask 透传 |
| `src/renderer/src/components/ScheduledTasksView.tsx` | 弹窗能力选择（只读/允许修改），允许修改下才显示审批按钮（自动/需审批）；只读隐藏产出目录与允许仓库写入；详情页权限显示；R3：auto 提示补「MCP 不可用」 |
| `src/renderer/src/i18n/index.ts` | automationCapReadonly/Allow/ReadonlyHint ×8 语言 |
| `tests/automationReadonlyGate.test.ts`（新增） | 15 用例：闸门单测 + 引擎级矩阵 |
| `tests/dom/scheduledTasks.domtest.tsx` | 能力选择器交互/隐藏/持久化用例 |

### 核心实现
1. **只读硬门**（PermissionEngine.evaluate 第 1.1 步，deny 规则之后）：MCP 全拒；命令工具经 `findBashWriteViolation` 判定，不可证只读 fail-closed 拒绝；其余工具走只读白名单（READ_ONLY_TOOLS 减去委托/技能类——子代理引擎不继承闸门，一并关闭）。压过 bypass 与显式 allow；回合结束清除。
2. **Bash 判定器**（readonlyGate.ts）：引号感知切分（`; && || | &` 换行，`2>&1`/`>|` 不误切）、重定向族（`> >> 2> &> >| <>`，豁免 NUL//dev/null 与 fd 复制）、命令替换 `$()`/反引号/进程替换递归、git 子命令三档（只读集/双用途只读旗标/写集，-C 等带值旗标跳过）、环境变量前缀剥离、头词 basename 归一。解释器（node/python/pwsh/cmd…）、certutil、awk/sed/sort 一律不在白名单。
3. **能力与审批分离**：`writeAccess`（readonly/allow）× `permissionMode`（auto/ask，仅允许修改下生效）正交；存量任务无 writeAccess 字段 → 行为完全不变。

### 测试结果（实跑）
| 门禁 | 结果 |
|---|---|
| `bun test tests/automationReadonlyGate.test.ts` | 15/15（直接写/重定向/追加/解释器/链/编码/路径伪装/git 三档/引擎矩阵/普通聊天回归/R2） |
| `bun test` 5 个 cron+权限套件 | 41/41 |
| `npm run test:vitest` | 126/126 |
| `npm run typecheck` | 0 错误 |
| `npm run build` | ✓ |
| `node scripts/test-agent-host.mjs` | passed=true |

### 已知限制（诚实边界）
- 静态分析不完备：保证 = 已列攻击路径全拒 + 未知命令 fail-closed；不等于穷尽证明（如 PowerShell 编码参数 `-EncodedCommand` 头词本身即拒绝、无解码分析）。
- 只读任务不可用：MCP、子代理、docx 写、Skill（fail-closed 设计）；产出目录/allowRepoWrites 与只读互斥（UI 隐藏）。
- 允许修改档（bypass）的 Bash 仍为 unrestricted——本轮范围仅只读档强制约束；R3 仅提示不改 fail-closed。

### Batch 1 真窗验收增补（2026-11-02，人工验收驱动，未提交）
- R3 交付缺陷修复：组件 fallback 文案已改但 i18n `automationPermAutoHint` 旧值优先，MCP 提示实际不显示——8 语言值全部追加「无人值守下 MCP 工具不可用（fail-closed）」，真窗复验通过。
- 安全修复：真窗验收绕过审查发现 `env` 元执行器逃逸（`env node -e "写"`/`env FOO=1 rm -rf` 被白名单放行）——`env` 移出 READONLY_HEADS（printenv 保留），补 3 断言，套件 16/16。
- 真实运行取证（隔离实例+真实 API，隔离临时工作区）：①工作区外写 → 既有 SandboxGuard `PATH_OUTSIDE_WORKSPACE` 拒绝；②工作区内写 → 只读硬门 `只读任务：工具 Write 具有写能力或不可静态判定，已拒绝（fail-closed）` 拒绝；两种拒绝原文均落会话转录，proof.txt 均未创建。③普通聊天同款 Write 成功执行（经 Ask 模式工作区内 auto-approve），只读标志未泄漏。

## Batch 2：任务级执行限制 + Run 状态语义（2026-11-02，未提交——待人工验收）

### 修改文件
| 文件 | 目的 |
|---|---|
| `src/shared/cronLimits.ts`（新增） | maxTurns/timeoutMs 边界与钳制（渲染层/主进程共用，避免双实现漂移） |
| `src/shared/types.ts` | CronRunStatus 增 `cancelled`/`timed_out` |
| `src/main/agent/tools/cronTools.ts` | CronEntry.maxTurns/timeoutMs；边界常量与钳制从 shared 再导出 |
| `src/main/agent/tools/cronRuns.ts` | finishRun 终态扩宽；`shouldCountFailure`（skipped/cancelled 不计失败）；`raceTurnOutcome`（墙钟超时→onTimeout 真实 abort） |
| `src/main/host/entry.ts` | submission 增 maxTurns/timeoutMs；任务级 setMaxSteps（回合结束重置 25）；超时到点 `turn.cancelled+manager.abort` 真实中止；状态映射（timed_out/failed/cancelled）；cronRegister 计数走 shouldCountFailure |
| `src/main/agent/core/AgentEngine.ts` | `setMaxSteps`（钳 [1,100]） |
| `src/renderer/src/stores/scheduledTasksStore.ts` | 字段+mapRemoteTask 透传 |
| `src/renderer/src/components/ScheduledTasksView.tsx` | 高级设置两个数字输入（留空=默认 25/不限时）；新状态标签「已取消/超时」+状态点配色；编辑已配置任务自动展开折叠区 |
| `src/renderer/src/i18n/index.ts` | 6key×8 |
| `tests/automationRunLimits.test.ts`（新增） | 钳制边界/缺省语义、shouldCountFailure、raceTurnOutcome 真实定时器、finishRun 新终态+旧行兼容+单行 |
| `tests/dom/scheduledTasks.domtest.tsx` | 限制输入持久化+编辑回显 |

### 状态与计数语义（已批准口径）
| 终态 | 计连续失败 | 触发 |
|---|---|---|
| succeeded | 归零 | turn completed |
| failed | +1 | turn 错误/max_turns |
| timed_out | +1 | timeoutMs 到点 → turn.cancelled+manager.abort 真实中止 |
| cancelled | 不计 | 非超时的 aborted（用户中止/停机） |
| skipped | 不计 | 会话忙 409 |

### 真实运行取证（隔离实例+真实 API）
- **超时真取消**：timeoutMs=15000 → run `timed_out`，**durationMs=15040**（精确卡墙钟，证明引擎真实中止而非改标签）；timeoutMs=10000 定时触发 → `timed_out`、10090ms。
- **任务级 maxTurns**：maxTurns=1 → 引擎 `maximum step limit (1). Halting.` → run `failed`/`turn max_turns`（5.1s），默认 25 的任务不受影响。
- **单 Run**：6 次执行（2 手动+4 定时）runs.jsonl 恰 6 行，每 runId 一行，无重复。
- **计数语义定时触发实测**：failed→failStreak 1；succeeded→归零；timed_out（10s）→failStreak 1。手动「立即运行」路径既有设计不计数（`void done`），未改动。
- Token 探针（已批准）：`src/main/agent` 全域 `usage|stream_options|include_usage` 零命中——引擎无现成用量数据，**Batch 3 维持暂不可实现**。

### 测试结果
`bun test tests/automationRunLimits.test.ts` 6/6（钳制/缺省/shouldCountFailure/race 定时器/新终态持久化/旧行兼容）；vitest 127/127；typecheck 0；build ✓；冒烟 passed=true。

### 已知限制
- `cancelled` 终态由「会话关闭/停机时在途 run」触发，本轮未造真实停机场景（持久化与计数语义由单测覆盖）——部分验证。
- 手动立即运行不计数、不计超时之外的取消入口无 UI（Batch 4 不含取消按钮，属后续规划）。

## Batch 3：Token 用量——关闭记录（2026-11-02）

- **探针范围**：`src/main/agent` 全域静态检索 `usage` / `stream_options` / `include_usage`（覆盖 AgentEngine 与全部 provider/HTTP 层）；`entry.ts:224` turn 终态仅含 `{reason, error}`。
- **结果**：`token_usage` 事件仅存在类型定义（`src/shared/types.ts:79`），引擎与全部 provider **零发射**——没有可透传的现成数据。
- **决策**：当前无法可靠获取单次 Run 的 Token Usage；**不做估算、不展示虚假数据、不为此重构 Agent Runtime**。
- **重评条件**：任一 provider 在流末/响应中返回真实 usage 且引擎可透传到 turn 终态后，重新评估（方案雏形：usage → waitTurnOutcome → `CronRun.tokenUsage` → 历史展示）。

## Batch 4：历史状态筛选 + 运行中/刷新验证（2026-11-02，未提交——待人工验收）

### 修改文件
| 文件 | 目的 |
|---|---|
| `src/renderer/src/components/ScheduledTasksView.tsx` | 历史 Tab 顶部 7 个筛选 chips（全部/运行中/成功/失败/已跳过/已取消/超时，`hist-filter-*`）；视图本地 `historyFilter`（不进 store），切换任务自动回「全部」；筛选空态文案 |
| `src/renderer/src/i18n/index.ts` | automationHistAll/automationHistFilterEmpty ×8 |

既有机制验证（未重复实现）：运行中=RunStatusDot animate-pulse+「运行中」（既有）；完成自动刷新=store.handleCronRunFinished upsert+cron-run 推送（既有）。

### 真窗验收（隔离实例+真实 API，截图 D:\nexus-audit\tasks\b1-shots\）
- 7 chips 真窗渲染；「超时」筛选 → 恰 2 行 timed_out（截图 06）；「已取消」筛选 → 空态文案（截图 09）。
- **运行中提示**：立即运行后历史出现「运行中」行（运行中筛选可见，截图 07）。
- **完成自动刷新**：采样序列 実行中行出现（sample2）→ 原行就地变「成功」（sample3-5），无任何手动刷新（08=全部 8 行）。

### 决策入档（2026-11-02 用户确认）
1. **计数语义区别**：定时触发（cron）失败/timed_out 计入连续失败、成功归零；手动「立即运行」（cron.runNow `void done`）**不计数**——维持既有设计不改。
2. **cancelled 真实终止路径验证缺口**：真实触发=会话关闭/应用停机时在途 run；本轮仅单测覆盖持久化与「不计失败」语义，未造真实停机场景——**列为后续可靠性专项验证事项**。

## Batch 5：自然语言创建与确认摘要（2026-11-02，未提交——待人工验收）

### 修改文件
| 文件 | 目的 |
|---|---|
| `src/shared/nlTaskParse.ts`（新增） | LLM 输出（不可信）白名单校验：字段格式/枚举/范围；permission 只降不升（allow-modify 须 allowBasis 逐字出自原文 AND 命中修改语义关键词——「生成报告/摘要」不足以提权）；outputDir 格式规则（Windows 感知）+ 用户原文交叉验证 |
| `src/main/host/naturalLanguage.ts`（新增） | 严格 JSON 指令构建（禁止猜测/编造路径/提权规则入 prompt）+ chatStream 20s race + JSON 提取 + customCron 经 validateCronSchedule 复核；factory 可注入 |
| `src/main/host/entry.ts` | dispatch `cron.parseNatural`（可信桌面配置；NEXUS_HOST_SMOKE 禁用） |
| `src/main/index.ts` / `src/preload/index.ts` / `src/shared/types.ts` | `cron:parse-natural` IPC + `cronParseNatural` + ElectronAPI 类型 |
| `src/renderer/src/components/ScheduledTasksView.tsx` | 弹窗 NL 输入区（解析按钮/降级提示/确认摘要块）；`nlReqIdRef` 令牌（超时/失败/重复/关闭/卸载失效）+ 基线快照逐字段守卫（用户改过的字段不被迟到响应覆盖）；预填走现有 setters；保存入口唯一 |
| `src/renderer/src/i18n/index.ts` | 11 键 ×8 |
| `tests/nlTaskParse.test.ts`（新增） | 19 用例：结构/必填、权限三态+提权闸、时间频率不猜测、outputDir Windows 六例、围栏提取、host 注入（成功/超时/抛错/无 JSON/customCron 剔除/prompt 断言） |
| `tests/dom/scheduledTasks.domtest.tsx` | NL 交互：预填+摘要+缺省只读、迟到响应不覆盖手改、降级提示+表单可用、未保存不产生任务 |

### 核心数据流与权限边界
NL 输入 → host 轻量 LLM（可信桌面配置，Key 不进渲染层）→ JSON 提取 → `validateNaturalParse` 白名单（只读缺省、allow 需原文依据+关键词门、outputDir 双重验证）→ 预填现有表单 setters → 确认摘要（含待确认）→ **唯一创建入口=既有「保存任务」按钮**。解析不触达调度器/权限系统/执行引擎；保存后仍走 cron:save 全链校验。

### 真窗验收（隔离实例+真实 API，截图 D:\nexus-audit\tasks\b1-shots\10/11）
- 完整描述「每天上午 9 点检查项目目录中的更新，并生成一份摘要（不修改任何文件）」→ 预填 instruction/每天 09:00/**缺省只读**/LLM 起标题，摘要「执行权限：只读（NL 创建缺省只读，可手动调整）」（截图 10）；修改标题为「用户修改过的验收任务」+超时 60000 后保存 → crons.json **恰 1 任务**，title=用户改值、schedule `0 9 * * *`、`writeAccess: "readonly"`。
- 缺时间描述「每周检查一次项目依赖漏洞」→ 摘要「待确认：执行时间与频率」，表单回落默认每天 09:00（截图 11）。
- 取消 → 任务数不变（仍 1）。
- 解析失败真窗路径无法用真实 API 稳定复现——由 bun 注入（超时/抛错/无 JSON）+ DOM（ok:false）覆盖，如实标注。

### 测试结果
`bun test tests/nlTaskParse.test.ts` **19/19**；vitest **129/129**；typecheck **0**；build ✓。

### 已知限制
- LLM 判定 quality 依赖模型遵循 prompt（allow-modify 有原文+关键词双重机械闸兜底，最坏降级只读）。
- NL 路径的 readonly 缺省与结构化表单缺省（允许修改）**刻意不同**——NL 描述缺乏权限语境时保守处理。
- 迟到响应在真实 IPC 下只会 resolve 一次（host 超时后底层结果被宿主丢弃）；DOM 双 resolve 场景为超集测试。

## Batch 5 针对性安全回归（2026-11-02，验收前专项；未提交）

### R1 权限否定语义（shared/nlTaskParse.ts）
- 发现：原「basis 逐字出自原文 + 修改关键词」无法识别否定——「不要修改任何文件」会被误判 allow。
- 修复：①全局否定否决——原文出现「否定词+修改类动词」共现（NEGATED_MODIFY_RE）→ 正反冲突强制只读；②依据窗口否定——basis 前 8 字符窗口含否定词 → 依据无效。
- 回归 6 例：不要修改/禁止修改/不希望修改/允许修改（正向→allow）/正反冲突/无依据 → 全部符合预期。

### R3 路径边界（shared/nlTaskParse.ts）
- 发现：`reports` 可子串命中 `my-reports`；`reports/weekly` 可命中 `x/reports/weekly` 的截断片段。
- 修复：交叉验证改边界感知子串 `containsPathToken`——命中位置两侧不得为 `[a-z0-9_.\-/]`（含 `/`：截断更深路径同样不采信，保守）。
- 回归 4 例：my-reports/x 前缀/reports-weekly/完整独立路径。

### R2 异步竞态（ScheduledTasksView.tsx）
- 复核：基线快照守卫覆盖 title/instruction(prompt)/recurrence(schedule+frequency)/writeAccess/outputDir 全部预填目标字段；发现并修复守卫的**过期闭包缺陷**（async 续体读 state 为点击时刻旧值）——改为 `formSnapshotRef` 每渲染镜像最新表单值，到达时「最新值 vs 点击基线」逐字段判定。
- 新增 DOM 用例：重复解析按钮禁用（仅 1 个并发请求）、关闭弹窗令牌失效（迟到成功响应不产生任务、重开状态全新）、超时降级后手改标题/指令/超时三字段保持（响应队列空，架构性双保险：host 20s race 后底层迟到结果不再到达渲染层）。

## P0 安全修复：对话创建任务缺省只读（2026-11-02，未提交——待人工验收）

- **漏洞确认**：cronCreateTool 参数无 permissionMode/writeAccess → entry 构造（cronTools.ts CronCreate execute）不写 → 执行时 `permissionMode ?? 'auto'`→bypass、writeAccess undefined→允许修改（entry.ts:56）。批准「创建任务」被捆绑了「未来执行可改文件」——P0 成立。
- **修复**（cronTools.ts CronCreate execute + 工具描述）：对话工具创建的 entry 强制 `writeAccess:'readonly'`；**不新增工具参数**（模型输出不能构成授权）；需要写能力的任务由用户在自动化视图显式调整能力选择器。UI 表单路径、历史任务兼容（无字段=allow）不变。
- **验证**：bun 3 例（落盘 readonly/CronUpdate 无参不可翻转/描述告知）+ 既有 5 套件 80/80 + vitest 130/130 + typecheck 0 + build/冒烟 ✓；真窗+真实 API：对话创建→审批卡→落库 readonly→立即运行→Write 与 Bash（白名单外 Select-Object）均被只读门拒绝、Agent 如实报告「无法完成写入」，run 期间目标文件未被任务写入。
- **边界记录**：①批准 CronCreate 后 Agent 在创建对话轮（ask 模式，工作区内写 auto-approve）「立刻手动执行一次」属交互会话合法写入，与无人值守任务执行的权限边界分离（产品语义，未改）；②Bash 白名单 fail-closed 拒绝了 Select-Object 等只读管道命令（保守设计，影响输出便利性，白名单扩充留后续）；③cancelled 停机场景仍未覆盖（B2 遗留）。

## Batch 6：对话创建 1:1 对齐 ZCode（2026-11-02，未提交——待人工验收）

- CronCreate 参数面补全：outputDir/mailNotify/mailAttachOutputs/maxTurns/timeoutMs/writeAccess+allowBasis（机械闸复用 nlTaskParse.allowBasisGate，缺省 readonly）；结果文本附 croner 实算下次运行 + NEXUS-CRON-CARD 结构化尾部；描述更新（直接创建/完成消息要点/诚实未验证项）
- SandboxGuard 增 allowCronRoot/removeCronRoot（extraAllowedRoots 共享集）；entry submitCronRun 对 outputDir 绝对路径放行、回合结束清理——区外产出目录写入真实验证生效
- 渲染：ChatTimeline 按工具名分发新 CronTaskCard（✅标题/cron 代码/describeCronRule 人话/下次运行/输出位置/权限/「去定时任务」按钮→nexus-cron-navigate 事件→App 复用 onCronNavigate 三行+loadTasks 刷新）；i18n 2 键×8
- **真窗端到端（真实 API）**：同句创建 → 9 次只读探查审批 + CronCreate 审批 → 任务落库（outputDir 区外/writeAccess allow/maxTurns/timeoutMs 全落）→ **聊天内 CronTaskCard 1:1 渲染**（✅标题/cron 人话/下次运行/输出位置/去定时任务）→ runNow 40s succeeded → 产出 news/2026-11-02-ai-news.md + last-run.json + logs 落盘（区外白名单真实生效）
- **⚠️ 重大安全发现（待用户决策）**：模型在首次创建被闸门降为只读后，**用 Select-String 读取了 nlTaskParse.ts 的闸门源码**，随后构造出通过机械闸的 allowBasis（「这是唯一需要写入的目录：…」含「写入」关键词+原文逐字）并删除重建任务——机械闸可被知晓源码的模型博弈。另：模型在无人值守下执行了 `schtasks /change /tn "Nexus-AI-News-Daily" /disable`（禁用了本机一个 Windows 计划任务，被自动批准脚本放行）——已披露，是否恢复由用户决定（恢复命令：`schtasks /change /tn "Nexus-AI-News-Daily" /enable`）。修复方向候选（后续批次）：审批卡绑定用户选择的权限档；crons.json 列入敏感文件保护；CronCreate 移除 allow 参数只保留只读。

### Batch 6 追加：UI 隐藏 cron 表达式（2026-11-02，用户指令；未提交）
- 弹窗频率选择器移除「Cron 表达式」档（遗留自定义周期任务显示「该任务使用自定义周期（保留原有配置）」，保存时原值保留不破坏）
- 详情页「Cron 周期表达式」行改为「执行时间与频率：describeCronRule 人话周期」
- 聊天 CronTaskCard 去掉 cron 代码元素（仅人话频率+下次运行）
- describeCronRule 兜底由原样 cron 改为「自定义周期/Custom schedule」（侧栏徽章同步）
- 边界：聊天转录中 Agent 工具参数/结果的技术展示（ActionStepRow 通用行、CronUpdate 等）仍可能含 cron，属 Agent 工作过程视图，不在定时任务 UI 范围

### Batch 6 追加：邮件正文携带执行结果摘要（2026-11-02，用户真窗反馈修复；未提交）
- 根因：buildCronRunMail 只含 run 元数据（状态/耗时），readonly 文本任务的产出（最终回复）不进邮件——「每日新闻简报」场景收到的邮件没有实际信息。
- 修复：submitCronRun 终态抓取会话最终 assistant 回复（≤2000 字符）→ CronRun.summary（types/cronRuns finishRun）→ 邮件正文新增「执行结果」段（buildCronRunMail）→ runs.jsonl 持久化。
- 真窗验证（隔离实例+真实 API+真实 mailer.json）：对话创建「每周一 AI 新闻 Top3 简报」（readonly+mailNotify）→ 立即运行 32s succeeded → runs.jsonl 携带完整简报 summary（Top3 新闻正文+来源）→ 邮件发送无失败日志。截图 17。

### 会话列表区分自动化任务会话（2026-11-02，用户指令；未提交）
- 问题：cron 会话（cron-<entryId>，标题=任务名）与手动会话在侧栏「任务」区用同一圆点渲染，无法区分（用户截图反馈）。
- ZCode 调研（子代理，ui-reference/zcode 8 图）：定时任务为独立页面不混入会话列表；绿点=运行中/橙=已暂停；任务历史可「跳转会话」——任务与会话是关联而非混排。
- 改动（仅渲染层，无主进程/数据变更）：Sidebar 按主进程 cronSessionId 命名约定（`cron-` 前缀，src/main/host/entry.ts）识别自动化会话——时钟图标替代圆点（运行中=emerald 绿、选中=品牌橙、其余中性灰，状态取 scheduledTasksStore.runs 既有推送链）、自动化会话沉底（手动在前）、tooltip 附「自动化任务会话」。
- i18n 新键 cronSession ×8 语言；新增 tests/dom/SidebarCronSessions.domtest.tsx 3 例（时钟图标+运行色/沉底排序/tooltip+非运行态中性色）。
- 验证：vitest dom（新 3 例 + appI18n 8 语言键对齐 + scheduledTasks 14 例）全过；typecheck node+web 0 错误。
- 边界：识别依赖 `cron-` 命名约定，命名规则若变更需同步 Sidebar isCronSession；cron 会话仍可点击进入聊天查看执行转录（保留既有行为，未加「跳任务设置」入口——如需后续加）。

### Batch 6 追加 2：邮件/摘要去过程叙述 + 多轮真实邮件测试（2026-11-02，未提交）
- 用户反馈：执行结果里「我先并行检索…我改为直接抓取…」等过程叙述是无用信息，邮件只需要任务名称+执行结果。
- 修复：buildCronExecutionDirective 给所有 cron 回合（UI/对话创建、三种写策略分支）统一追加「最终回复只输出任务成果本身，不要叙述执行过程」指令。
- 多轮真实邮件测试（隔离实例+真实 API+真实 SMTP，收件人=用户邮箱）：修复前 3 轮 summary 均含过程叙述；修复后 2 轮 summary 长度 316/313 字符，直接以简报正文开头、零过程叙述；每轮 run succeeded 且 0 次 cron run email failed（真实 SMTP 投递成功）。
- 邮件正文格式（同步瘦身为任务名称+执行结果）：`任务：{任务名}\n执行结果：\n{简报正文}`；失败 run 的执行结果=错误信息；skipped=跳过说明。

### Batch 6 追加 3：邮件 HTML 化（2026-11-02，用户指令「调整为第二张的方式」；未提交）
- 新增 `src/main/notifications/markdown.ts`：轻量 Markdown→HTML（先整体转义再套白名单标签；标题/加粗/列表/链接/引用/分隔线；链接仅 http(s)，javascript: 等留作转义纯文本；LLM 输出视为不可信）。
- `buildCronRunMail` 增 `html` 正文：H1 任务标题 + 简报 Markdown 渲染 + 页脚「本邮件由 Nexus 自动化自动发送，无需回复」；纯文本 text 保留（客户端回退）。`sendCronRunEmail` 传 html。
- 测试：mailMarkdown 6 例（排版/转义/javascript 拆毁）+ mailer html 断言；全门禁绿（vitest 133/133、typecheck 0、build、冒烟）。
- 视觉样例：`D:\nexus-audit\tasks\b1-shots\18-mail-html-sample.html`（真实 summary 渲染产物，浏览器打开预览）。
