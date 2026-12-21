# Automation（定时任务/自动化）专项防御规则

> 适用范围：`src/main/agent/tools/cronTools.ts`、`cronRuns.ts`、`src/main/host/entry.ts`（自动化执行段）、`src/main/host/naturalLanguage.ts`、`src/shared/nlTaskParse.ts`、`src/main/notifications/mailer.ts`、渲染层自动化视图/表单，以及任何触及 crons.json / runs.jsonl 的改动。
> 通用规则（[DEVELOPMENT_DEFENSE_RULES.md](./DEVELOPMENT_DEFENSE_RULES.md)）全部适用；本文件只加 Automation 特有项。

## A1 时间与频率语义

**A1 ⛔ once/有限次必须是一等公民**
- 触发：改动 NlFrequency、CronEntry 字段、CronCreate/CronUpdate 参数、自动化表单。
- 动作：对照语义空间清单——一次性（相对 delayMinutes / 绝对 onceAt）、有限次（maxRuns）、周期（daily/weekly/monthly/hourly/custom）、永久——每一项在 NL 解析、表单、工具参数、持久化、执行器五层的承接方式都要写出来；当前未实现的项列在披露注释里并附影响面。
- 验收：五层映射表存在于本文件或设计文档；新改动不缩小已覆盖的语义空间。〔AUTO-001〕
- **状态：已落地（2026-11-06 Batch B）**，五层映射表见下；过渡期 pin 已翻转为永久守卫（automationDefenseRegression.test.ts T1）。

**五层映射表（A1 验收物，2026-11-06 Batch B）**

| 语义空间 | ①NL 解析（提示词/nlTaskParse） | ②表单（ScheduledTasksView） | ③工具参数（CronCreate/CronUpdate） | ④持久化（CronEntry/crons.json） | ⑤执行器（checkAndFire） |
|---|---|---|---|---|---|
| 一次性·相对（「30分钟后」） | `frequency:'once'`+time；date 可由提示词锚定的 host 今日日期推算 | 「仅一次」pill+日期/时间输入；NL 预填 date 缺省按 time 推算最近一次 | `delayMinutes`（1-525600，与 schedule 互斥）；host `pinnedCronForDelay` 换算，模型不经手时钟 | schedule=pinned `M H D M *` + `maxRuns:1`（delayMinutes 原值不落盘） | 受理即计数（`accountScheduledFire`）→ runCount≥1 自动暂停，disabledReason=「一次性任务已执行」 |
| 一次性·绝对（「明天9点」） | 同上（date=「明天」的 YYYY-MM-DD） | 同上 | pinned schedule（日+月钉死）+ `maxRuns:1`；pinned 不带 maxRuns=每年循环，工具描述明令禁止 | 同上 | 同上 |
| 有限次（「连续3天」「共5次」） | 周期枚举承接；次数暂不进 NL 字段（表单手填，避免模型误析） | 循环频率下「执行次数」输入（留空=不限） | `maxRuns:N`（1-1000 钳制；显式非法值报错不回落） | `maxRuns:N` + `runCount` 落盘 | runCount≥maxRuns 自动暂停，reason=「已完成 N 次执行」；条目保留（历史/审计可查） |
| 周期（daily/weekly/monthly/hourly/custom） | 既有枚举行为不变 | 既有 pill 行为不变 | 既有 schedule 参数不变 | 既有字段不变 | 既有匹配/去重/锁行为不变 |
| 永久（缺省） | frequency=循环值即永久 | 执行次数留空 | maxRuns 省略 | 无 maxRuns 字段（存量兼容：无字段=无限循环） | 不做次数停用（既有行为） |

计数口径：只计**定时受理**（受理即计数；孤儿补记账同口径）；手动 runNow 不计数；恢复=手动继续（再获一次触发）或 CronUpdate maxRuns（runCount 归零重新配额）。

**A2 NL 提示词枚举与校验白名单同源**
- 触发：改 FREQS（nlTaskParse.ts）、改 buildNaturalLanguagePrompt 字段说明（naturalLanguage.ts）。
- 动作：两处枚举逐字一致（一侧加 once 另一侧同加）；测试断言「提示词字符串包含白名单每个值」。
- 验收：同源性测试存在。〔AUTO-001 的隐藏面：模型根本不会输出提示词里没有的枚举〕

**A3 cron 语义校验与执行引擎同库**
- 触发：改动 validateCronSchedule / cronMatchesNow / 渲染层 cronHelper。
- 动作：保持「手写格式检查 + croner 语义校验」双层的现有结构，两处（主进程/渲染层）用同一 croner 版本；升级 croner 须跑步长/边界用例。
- 验收：边界用例（`*/70`、`*/60`、`5/70`、`59-0/5`、超范围字段）行为有断言。〔AUTO-008 误报的教训：这类边界行为要以实测为准〕

## A2 调度循环与执行生命周期

**A4 ⛔ 触发循环只等受理**
- 触发：改动 checkAndFire、registerCronRunner 回调契约、submitCronRun。
- 动作：checkAndFire 循环内的 await 只允许覆盖「提交受理 + 记录起点」；run 终态收割、失败计数、邮件推送全部异步化。改动时必须构造同分钟双任务用例（见回归计划 T2）。
- 验收：T2/T3 回归绿。〔AUTO-003〕

**A5 无人值守默认有时限**
- 触发：改 CronEntry.timeoutMs/maxTurns 缺省值或执行装配。
- 动作：不允许把缺省改成「无限时」；如需放宽，上限仍是有限值并展示在任务卡。
- 验收：缺省值测试断言有限上限。〔AUTO-003 挂死传染的前提〕

**A6 错过与跳过必须留痕**
- 触发：改触发去重（55s）、触发锁、busy-skip、启动恢复逻辑。
- 动作：任何「到点但没执行」的分支写 runs.jsonl（或等价记录），状态可区分（skipped/missed/busy）。
- 验收：构造对应场景可查到记录。〔AUTO-003 丢失形态〕

## A3 无人值守权限

**A7 ⛔ cron 会话禁操自动化注册表**
- 触发：改权限装配（entry.ts 无人值守段）、cron 工具集、PermissionEngine。
- 动作：cron 会话（引擎带 cron 上下文）对 CronCreate/CronUpdate/CronDelete 默认 deny，压过 bypass（与只读硬门同级实现）；交互会话不受影响。
- 验收：权限矩阵测试新增「cron 工具 × {ask 交互, allow+auto 无人值守, readonly 无人值守}」三档断言。〔AUTO-004〕
- **落地（2026-11-04，未提交）**：`PermissionEngine.sessionCronContext` 闸门（evaluate 1.2 段）+ `AgentEngine.setSessionCronContext` passthrough + entry.ts submitOnce 按 `sessionId.startsWith('cron-')` 装配、finally 复位。**改 cron 工具 aliases 时必须同步 `CRON_REGISTRY_LIFECYCLE_TOOLS`/`CRON_REGISTRY_READ_TOOLS`**——query.ts 权限评估用模型原样工具名，别名不归一化；防漂移断言在 automationReadonlyGate.test.ts。

**A8 只读档的过度拒绝要在矩阵中暴露**
- 触发：改 READ_ONLY_TOOLS / READONLY_SESSION_DENIED_TOOLS。
- 动作：新增工具时同步决定只读档能否调用（如 CronList 应可读），逐条进矩阵测试。
- 验收：矩阵含 CronList 档位断言。〔AUTO-004 复现的连带发现：readonly 连列表都拒〕
- **落地（2026-11-04，未提交）**：CronList/cron_list 经 `CRON_REGISTRY_READ_TOOLS` 在只读硬门内豁免（有意不进全局 READ_ONLY_TOOLS——那会顺带改变交互 ask/plan 档行为）。

**A9 输出目录边界的实现层级必须显式**
- 触发：改 buildCronExecutionDirective、CRON_WRITE_TOOLS、allowCronRoot。
- 动作：outputDir 边界当前是提示词级（allow 档）——要么升级为 deny/allow 规则实现，要么在本文件保留披露并列入 PR 检查项；不允许无声降级或无声升级。
- 验收：本节披露与代码一致（注释 cronTools.ts:94 的取舍声明仍然成立）。〔AUTO-005〕

**A10 审批语义三档对账**
- 触发：改 cron 工具的 requiresApproval、AgentEngine.handleApprovalRequired、审批超时逻辑。
- 动作：对每个 cron 工具 × {交互 ask, 交互 bypass, auto 任务, ask 任务, readonly 任务} 写出真实行为（审批卡 / 自动批准 / deny / 超时拒），文档同步更新。
- 验收：对账表更新且与实现一致（wiring 测试 T6）。〔AUTO-006〕

## A4 通知与产出

**A11 邮件格式变更走信息损失清单**
- 触发：改 buildCronRunMail / 邮件模板 / 摘要抓取（entry.ts summary 提取）。
- 动作：列旧格式信息项（任务/状态/触发/起止/耗时/错误/会话/结果），逐项标注去留及决策来源；tests/mailer.test.ts 同提交对齐。
- 验收：清单进 PR 描述；mailer 套件绿。〔AUTO-002〕

## A5 数据契约

**A12 crons.json / runs.jsonl 写入策略改动须复核合并与锁**
- 触发：改 saveCrons/loadCrons/checkAndFire 合并逻辑/finishRun 裁剪。
- 动作：保持「触发前抢锁、保存前重读按 id 合并」的现有不变量；新增字段不改合并键；runs.jsonl 保持 host 单写者。
- 验收：cronMultiInstance 现有用例全绿 + 新字段的旧数据加载用例。〔既有不变量：2026-11-01 双调度修复〕

**A13 机器特定默认值不得入共享代码**
- 触发：给任何持久化字段设默认路径/默认主机/默认邮箱。
- 动作：默认值来自设置项或用户输入；确需本机开发默认时，放配置读取的 fallback 并注释，不放共享常量。
- 验收：grep 无新增的盘符型常量（现存 DEFAULT_CRON_OUTPUT_DIR='D:\nexus-audit\tasks' 已在披露清单，待改设置项）。〔审核 P3-①〕
