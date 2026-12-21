# Batch B 第一轮独立审查报告（代存）

> 代存说明：本报告由独立 Pre-PR Reviewer 子代理生成（63 工具/312.9 万 tokens），审查对象为 Batch B 修复**前**代码（HEAD de84882 工作区）。Reviewers 无仓库写入权限，由主会话按原样代存（2026-11-06 冻结归档轮落盘）。后续修复与复核见 [AUTOMATION_BATCHB_FIX_DELTA_REVIEW.md](./AUTOMATION_BATCHB_FIX_DELTA_REVIEW.md)。
> 结论：**CONDITIONAL PASS**——P2×3 建议修复或用户明确接受；P3×5。

# Pre-PR 独立审查报告 — Nexus Automation Batch B（AUTO-001 一次性/有限次任务）

## 变更概述

本轮改动把「一次性/有限次」做成一等调度语义：`NlFrequency`/FREQS 白名单与 NL 提示词枚举加入 `once`（含可选 `date` 字段与真实日历日校验，提示词锚定 host 今日日期）；`CronEntry` 新增 `maxRuns`/`runCount`（落盘 crons.json），`CronCreate` 新增 `delayMinutes`（host 用自身时钟换算 pinned cron，向上取整）与 `maxRuns`，`CronUpdate` 支持重置配额；`checkAndFire` 在注册表锁内「受理即计数」（`accountScheduledFire`），达上限自动暂停；渲染层表单/卡片/徽章/详情全链展示次数语义；新增 `tests/cronOnceFinite.test.ts`（实为 17 例，非声明的 16 例）并翻转 T1 过渡期 pin。

## 审查范围

- **基线**：调度方给定 `HEAD=de84882`（分支 feat/artifact-market），全部改动为工作区未提交态（`git status` 核实：10 个 Batch B 声明文件 modified + 2 个测试文件新增）。工作区还混有其他未提交批次（AgentEngine/PermissionEngine/mailer/Sidebar 等），按调度方声明范围排除，但其与 Batch B 的集成点（`entry.ts`、`index.ts` 的 cron:save/cron.runNow、`cronRuns.ts`）作为被改函数调用方逐一读源核对。
- **风险评级：高**——触及核心调度语义（checkAndFire 执行路径）、持久化 schema（crons.json 新字段）、NL→参数映射契约、无人值守路径。
- **加载的检查域**：通用与需求（默认必跑，含案例库 one-time-semantics-loss）、并发可靠（调度器/锁/RMW 全命中）、回归兼容（存量 crons.json 兼容 + 文档声明对账）、测试质量（新增/改测试）、安全权限（CronCreate 参数面变化；结论：时间语义闸报错不回落、writeAccess/allowBasis 链路未动、审批卡全量 JSON 可见 `delayMinutes`/`maxRuns`——未发现新增权限面）。未单列安全专章：diff 未触及权限模型/沙箱/审批机制本体。
- **声明核验（亲自运行）**：定向 4 测试文件 84 pass / 2 skip / 0 fail——与声明一致；`npm run typecheck` 0 错误——一致；cronOnceFinite 实测 **17** 例，声明写「16 例」——轻微不符（P3-5）。孤儿记账与 disabledReason 清除路径用真实模块最小脚本复现（仅写系统临时目录）。

## 需求逐项对照（三层语义标注）

| 验收条件 | 结论 | 位置 |
|---|---|---|
| nlTaskParse 增加 once 映射与测试 | 已实现 ① | src/shared/nlTaskParse.ts:8,37,165-181；tests/nlTaskParse.test.ts（6 例 + A2 同源 2 例，实跑过） |
| CronEntry/CronCreate 增加 delayMinutes 或 onceAt + maxRuns 并落盘 | 已实现（有已披露偏差）① | CronEntry maxRuns/runCount 落盘（cronTools.ts:57-60）；`delayMinutes` 仅作为 CronCreate 参数存在，host 换算 pinned cron 后落盘、原值不落盘——开发者已在修复批注中声明偏差及理由（复用既有校验/展示/下次运行机制，消除模型自算时刻陷阱）。按「验收意图已满足」接受，不列为缺陷 |
| NL 表单与审批卡可见「执行 1 次后停止」 | 已实现 ① | ScheduledTasksView.tsx:1110-1114（nl-summary-once）、1161（仅一次 pill）、1244-1256（日期输入）；ApprovalCard.tsx:553 全量参数 JSON；CronTaskCard.tsx:63-67 |
| 回归：once 不落 unconfirmed、不被静默映射为循环 | 已实现（有残余面，见 P3-2）① | pin 已翻转为永久守卫（automationDefenseRegression.test.ts:107-119）；CAP_ONCE/CAP_MAXRUNS 门控目标测试自动激活转绿（实跑确认） |
| 约束：不修改锁协议 | 符合 | Batch B 记账两处均经 `updateCrons` 注册表锁 RMW（cronTools.ts:442-447,466-470）；触发锁移交协议未动；锁顺序一致（fire→registry，无反向嵌套） |
| 约束：存量任务行为完全不变 | 符合（一处需知晓）② | 新字段均可选、无 maxRuns 不自动停用、触发节奏/去重/暂停语义不变；注意点：存量任务每次定时受理后 crons.json 会新增 `runCount` 记账字段（元数据，不影响执行行为） |
| 约束：不 commit | 符合 | git status 核实 |

## 问题清单

### P2-1 一次性任务执行成功后，「自动停用」原因被既有成功路径抹除，声明可见性不成立
1. **标题**：成功 run 收割删除 disabledReason，与 `accountScheduledFire` 写入冲突
2. **严重度**：P2
3. **位置**：src/main/agent/tools/cronTools.ts:404（写入 reason）；src/main/agent/tools/cronRuns.ts:175（`if (ok) delete entry.disabledReason`）；src/main/host/entry.ts:126（`shouldCountFailure(result)` 对成功 run 为 true → 必然调用）；src/renderer/src/components/ScheduledTasksView.tsx:465-466、643-646
4. **触发条件**：一次性/有限次任务正常执行成功（主路径，非罕见）。受理时 `accountScheduledFire` 置 `paused=true` + reason；run 结束后收割回调以 ok=true 走 `recordFailureStreak`，把 reason 删掉（`paused` 保留）
5. **预期 vs 实际**：预期（修复批注声明）「自动停用后 disabledReason=『一次性任务已执行，自动停用』在列表/详情可见」；实际——run 成功结束后 reason 被删，列表显示通用「已暂停执行」，详情面板无原因行，自动停用与手动暂停不可区分
6. **影响范围**：所有 maxRuns 任务的常规完成态展示；文档声明与实现不符
7. **源码证据**：cronRuns.ts:175 `if (ok) delete entry.disabledReason`（HEAD 即存在）；cronTools.ts:404 `entry.disabledReason = entry.maxRuns <= 1 ? '一次性任务已执行，自动停用' : ...`
8. **复现/验证**：已用真实模块最小脚本复现（临时目录）：accountScheduledFire 后 reason 在盘；`recordFailureStreak(ws,'once1',true,...)` 后 `paused=true, reason=undefined`
9. **判断依据**：②技术必要（状态机每个迁移的可见出口）+ ①验收声明对账（defense 修复批注）；调用链事实（entry.ts:126→cronRuns.ts:175）

### P2-2 UI 编辑会把「非 pinned 形态的一次性任务」静默转成永久循环（AUTO-001 缺陷类经编辑路径复发）
1. **标题**：TaskModal 编辑回填仅认 pinned schedule，maxRuns=1 的 unpinned 任务保存后配额丢失
2. **严重度**：P2
3. **位置**：src/renderer/src/components/ScheduledTasksView.tsx:865-870（`task?.maxRuns === 1` 才试 `parseOnceCron`，null 则回落 `parseCronToConfig`→daily）、874（`maxRunsInput` 对 maxRuns=1 置空串）、1039（`clampMaxRuns('')`→undefined）；src/renderer/src/utils/cronHelper.ts:235-247；src/main/index.ts:665-676（cron:save `{...crons[idx], ...task}` 覆写）
4. **触发条件**：编辑任何「maxRuns=1 但 schedule 非 pinned」的任务。该形态是 CronCreate 一等支持并校验放行的（工具描述仅"建议"pinned，未强制；`tests/cronOnceFinite.test.ts:126` 自己就创建 `schedule:'0 9 * * *', maxRuns:1`）
5. **预期 vs 实际**：预期一次性语义保留；实际——回填为 daily pill、次数输入为空，保存时 `maxRuns: undefined` 经 IPC（structured clone 保留 undefined 键，已用 bun 验证）覆写盘上 `maxRuns:1`，任务变成无限循环——正是 AUTO-001 要消灭的「一次性→循环静默替换」
6. **影响范围**：对话 CronCreate 创建的 unpinned 一次性任务，一经 UI 编辑即永久循环
7. **源码证据**：已实跑 `parseOnceCron('0 9 * * *') = null`、`parseCronToConfig('0 9 * * *').frequency = 'daily'`；`{maxRuns:1,...} 与 {maxRuns:undefined,...}` spread 后 `maxRuns: undefined`
8. **复现/验证**：静态链 + 纯函数实跑；渲染器窗口内全流程未跑（标注：静态推断+纯函数复现，置信度高）
9. **判断依据**：②技术必要（新功能自身支持形态的数据一致性；①验收「一次性是一等语义」在编辑层不成立）

### P2-3 与手动执行碰撞的定时受理「计数即停用」，但实际执行被忙跳过
1. **标题**：busy-skip 的定时触发消耗 maxRuns 配额，一次性任务可能「未执行即停用」
2. **严重度**：P2（静态推断+置信度高；需运行时并发复现佐证）
3. **位置**：src/main/host/entry.ts:276（`turns.has(sessionId)` busy 抛错发生在 async 函数内=rejected promise，不是同步 throw）；entry.ts:98-103（`done` 捕获后记 `skipped`，回调本身正常 resolve）；src/main/agent/tools/cronTools.ts:457-470（回调 resolve → `accepted=true` → 无条件计数）；entry.ts:497-513（手动 cron.runNow 不取触发锁）
4. **触发条件**：同一任务的手动 run 仍在进行且超过 55s 去重窗时，定时窗口命中（如「立即运行」后任务运行超过 1 分钟，或 pinned 时刻前手动触发长任务）。定时触发被受理、按 maxRuns=1 计数并自动暂停，而实际 turn 因会话忙被 skipped——零执行
5. **预期 vs 实际**：预期（UI 承诺）「仅执行 1 次，完成后自动停用」；实际可能「执行 0 次即停用」，runs.jsonl 留 skipped 记录
6. **影响范围**：手动/定时碰撞窗口内的一次性与有限次任务
7. **源码证据**：entry.ts:276 throw 在 `submitOnce`（async）内；checkAndFire 只等回调 resolve（受理=startRun+submit 返回），busy 与否在 `accepted` promise 的下游
8. **复现/验证**：静态调用链推演（未在活 host 中复现；如需可加「受理后 discovered skipped → 回冲计数」的集成用例）
9. **判断依据**：①验收意图（执行 N 次）与「受理即计数」口径在忙跳过分支的冲突；调用链事实

### P3-1 记账失败（updateCrons 返回 undefined）后无可靠补记账，日志声明「下一窗口将补记账」只在 run 仍在进行时成立
- **位置**：cronTools.ts:471、448（对照孤儿分支 441-450）；**触发**：受理→记账的毫秒级窗口恰逢注册表锁被其他进程持有，且 run 在下一 tick 前结束（<60s，常态）；**预期 vs 实际**：声明补记账；实际孤儿判据要求 `latest.status==='running'`，run 已终态则永不补记——unpinned 的 maxRuns=1 任务次日再触发一次（多执行一次）后才自愈，pinned 任务静默保持 armed；**依据**：③加固建议（概率窗口低，与既有 lastFiredAt 失败窗口同性质，但新语义把后果从「去重锚丢失」扩大为「停用语义丢失」）；**验证**：静态分析

### P3-2 「明天9点→daily」的残余静默映射无机械守卫
- **位置**：naturalLanguage.ts:37（提示词规则）、nlTaskParse.ts:136-148（无基于 userText 一次性词的校验）；**触发**：模型不合规输出 `frequency:'daily'`；**预期 vs 实际**：验收子句「daily 不再被静默接受于一次性意图」目前仅由提示词概率性承接，host 侧无守卫（如 userText 含 明天/后天/X分钟后 而 freq≠once → 落 unconfirmed）；**依据**：①验收子句 + ③机械守卫建议；**验证**：静态（活模型 e2e 未做，开发者已自曝）

### P3-3 runCount 可超过 maxRuns，详情配额行显示「N / M 次」误导
- **位置**：ScheduledTasksView.tsx:599-606；**触发**：配额耗尽任务手动「继续」后再触发（cronTools.ts:399-406 只增不清），或 UI 编辑不改计数（重置仅在 CronUpdate，cronTools.ts:645-648）；**实际**：显示如「2 / 1 次（完成后自动停用）」；**依据**：③口径一致性建议（行为本身在文档中已披露为「手动继续=再获一次」）

### P3-4 CronTaskCard 对 delayMinutes 创建显示「自定义周期／暂未安排」
- **位置**：CronTaskCard.tsx:24,34（`args.schedule` 为空→describeCronRule=自定义周期、next=暂未安排），实际 pinned 时刻在结果文本 `Schedule:` 行中未被解析；**依据**：③展示加固；不误导核心语义（次数行已给出「N 分钟后」）

### P3-5 变更日志测试计数不符
- **位置**：docs/automation/NEXT_ROUND_CHANGELOG.md「16 例」；实跑 cronOnceFinite.test.ts = 17 pass。其余测试声明（84 pass/0 fail、typecheck 0 错误）经复跑均属实

## 待验证事项

1. **P2-3 的运行时复现**：需要活 host 中「手动长 run + 定时窗口命中」的并发用例；缺此证据前按静态推断（置信度高）处理。
2. **真实 Electron 窗口 UI 验收**：开发者已自曝未做；P2-2/P3-3/P3-4 的渲染层全流程（打开编辑→保存→列表刷新）只在纯函数/合并语义层面验证。
3. **NL 活模型合规率**：「明天9点」「30分钟后」经真实 LLM 是否稳定产出 `once`，无 e2e（涉密钥/网络，本审查未代跑）。

## 结论

**CONDITIONAL PASS**（协议 NEEDS_REVIEW 档）：基线明确、声明的检查域全部执行完毕、无 P0/P1，AUTO-001 四项验收条件经实跑核实成立、两项约束（锁协议不动、存量行为不变）成立；但存在 3 项 P2（成功路径抹除自动停用原因、UI 编辑丢失一次性语义、忙跳过消耗配额）建议在 commit 前修复或由用户明确接受——其中 P2-1/P2-2 与本批次的验收声明/核心承诺直接相悖，不宜带着进主分支。
