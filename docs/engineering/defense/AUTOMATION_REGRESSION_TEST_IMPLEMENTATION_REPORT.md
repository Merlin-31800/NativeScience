# Automation 回归测试落地实施报告（T1–T9）

> 2026-11-04 · 分支 `feat/artifact-market` · HEAD `de84882` · 本轮 **未 commit / 未 push**
> 交付：`tests/automationDefenseRegression.test.ts`（新增）+ [AUTOMATION_REGRESSION_TEST_PLAN.md](./AUTOMATION_REGRESSION_TEST_PLAN.md) §0 落地状态总表（更新）
> A7 轮追加（同日晚，未提交）：AUTO-004/A7+A8 权限边界修复 + T4 目标测试激活，见 §9

## 1. 工作区保护记录

开工前后各做一次 `git status --porcelain` 对账：

- 分支 `feat/artifact-market`，HEAD `de84882`；stash 空；**暂存区空**。
- 基线：12 个已修改文件（cronTools.ts mailNotify 修正、tests/mailer.test.ts 重写、10 个 UI 文件、package.json、evidence json）+ 13 个未跟踪项（含上一轮 6 份防御文档 `docs/engineering/`、并行会话的 `docs/AGENT_TURN_TIMEOUT_CANCELLATION_AUDIT.md`、e2e/ 等）。
- 收工对账：与基线**逐项一致**，唯一新增 = `tests/automationDefenseRegression.test.ts`（未跟踪）；`git diff --stat` 数值不变（228 insertions / 47 deletions）。
- 全程未执行 reset / checkout / clean / stash；未触碰任何既有改动文件与测试。

## 2. T1–T9 落地情况（对照原计划，未重新定义目标）

| 编号 | 防的什么缺陷 | 落地形态 |
| --- | --- | --- |
| T1 | AUTO-001：一次性意图被静默映射为循环 / 无法表达 | nlTaskParse 三层断言 + CronCreate maxRuns 门控目标 |
| T2 | AUTO-003：同分钟任务队头阻塞（延迟/丢失） | 真实 checkAndFire 双任务时序断言 |
| T3 | AUTO-003：挂死传染 / 进程重启错过无补偿无痕迹 | 固定 1.5s race + 上一分钟补偿缺口锚定 |
| T4 | AUTO-004：bypass 会话无审批操纵自动化生命周期 | 真实 PermissionEngine 三档矩阵 |
| T5 | AUTO-005：outputDir 边界仅提示词 | 真实 SandboxGuard + 引擎敏感写行为锚定 |
| T6 | AUTO-006：审批声明与 bypass 实际行为不一致 | 引擎半边断言 + 代码锚点注释 |
| T7 | AUTO-007：改节奏不同步标题 / 兜底标题丢节奏 | 真实 cronUpdateTool/cronCreateTool 数据一致性 |
| T8 | AUTO-008（误报修正后）：步长边界行为 | croner 11 实测行为锚定（7 断言） |
| T9 | AUTO-002：邮件瘦身与测试异提交 | 已存在（tests/mailer.test.ts 工作区重写版 6 例），本轮验证全绿 |

**断言三层约定**（文件头注释同步）：
- `[永久守卫]`：修复前后都必须成立，失败=真实回归。
- `[过渡期 pin]`：锚定当前已确认缺陷行为；**业务修复的同一提交必须翻转**（defense U14），pin 注释即改造验收清单。
- `[目标·门控]`：修复后才应通过的测试，用能力探测（CAP_ONCE / CAP_MAXRUNS 自动探测；CAP_CRON_SESSION_DENY / CAP_HANG_GUARD / CAP_MISSED_TRACE / CAP_TITLE_SYNC 静态标记）经 `targetIt()` 显式 skip——输出可见，不用 skip 伪装通过，业务落地后自动激活。

## 3. 新增和修改的测试文件

- **新增** `tests/automationDefenseRegression.test.ts`：28 例（21 过 / 7 门控 skip / 0 败），复用既有设施——bun:test、`makeEngine` Codex 真实装配（抄自 automationReadonlyGate.test.ts）、tmp 临时工作区夹具、真实模块直调（cronTools/cronRuns/PermissionEngine/SandboxGuard/nlTaskParse，上一轮 repro.ts 已证 bun 可直调）。
- **修改** `docs/engineering/defense/AUTOMATION_REGRESSION_TEST_PLAN.md`（§0 落地状态总表）。
- **未动**任何已有测试文件；`tests/mailer.test.ts` 的未提交重写（T9）保持原样。

## 4. 每个测试的验证目标（关键项）

- T1：`once` 永不映射为循环频率（永久）；当前被丢弃且落入 unconfirmed（pin）；`daily` 对照组正常承接（永久）；目标=once 被承接 / maxRuns 落盘（门控）。
- T2：同分钟双任务**都触发**（永久，延迟非丢失）；B 的受理 ≥ A 的完整 run 结束（pin，串行现状）；目标=B 在 A 完成前受理（门控）。
- T3：挂死 H1 时 checkAndFire 1.5s 未返回且 H2 未受理（pin）；上一分钟任务新 tick `fired=[]` 且 runs.jsonl 无记录（pin）；目标=时限内恢复 + 留痕（门控）。
- T4：bypass 放行 CronCreate/CronUpdate/CronDelete（pin）；readonly 拒 CronDelete（永久）；readonly 连带拒 CronList（过度拒绝锚定）；ask 档 CronCreate 需审批（永久）；目标=cron 会话默认 deny（门控）。
- T5：工作区任意子路径可写（锚定）；区外拒 `PATH_OUTSIDE_WORKSPACE`（永久）；Bash 重定向不拦（锚定，cronTools.ts:94 披露）；bypass 连 `.env` 敏感写都不询问（锚定）；allowCronRoot/removeCronRoot 白名单链路（永久）。
- T6：bypass 引擎层 CronCreate 不要求审批（锚定）⇒ 结合代码锚点 `src/agent/core/query.ts:529-531`（tool-ask 无条件回填）与 `src/main/agent/core/AgentEngine.ts:655-668`（bypass→`{approved:true}`）构成完整链；ask 档需审批（永久）。
- T7：显式改 title 生效（永久）；改 schedule 不同步 title（pin）；缺省 title=prompt.slice(0,30)（pin）；目标=节奏同步（门控）。
- T8：`*/70`、`5/70`、`0-30/70`、`*/40`、`59-0/5` 拒绝；`*/60` 容忍且仅匹配整点（croner 升级复核组）。

## 5. 测试执行结果

| 命令 | 结果 |
| --- | --- |
| `bun test tests/automationDefenseRegression.test.ts`（首轮） | **21 pass / 7 skip（目标·门控）/ 0 fail**，2.2s |
| 12 个自动化相关套件合跑（首轮，含既有 11 套件） | **129 pass / 7 skip / 0 fail**（437 断言），5.5s |
| `bun test tests/automationDefenseRegression.test.ts`（A7 轮，§9） | **22 pass / 6 skip / 0 fail**——T4 目标测试已激活，2.2s |
| 12 套件合跑（A7 轮，automationReadonlyGate 新增 8 例） | **138 pass / 6 skip / 0 fail**（477 断言），5.4s |
| `npm run typecheck`（node+web，两轮各跑） | **0 错误** |

结果分级：本轮 **无 EXPECTED_FAIL、无 INVALID 残留**。开发过程中出现 2 例 INVALID（T4 标签比较写法错误、T5 目录误选 tmpdir——本就在沙箱白名单内），已修正测试本身后转 PASS；未为通过而修改任何断言语义。7 个 skip 均为目标·门控（=TEST_BLOCKED，阻塞于业务实现/产品拍板，见 §7）。

## 6. 已确认仍存在的业务缺陷（有测试锚定，均未修复）

1. **AUTO-001**：once 无法表达、daily 可被静默接受（T1 pin）；CronCreate 无 maxRuns/delayMinutes。
2. **AUTO-003**：同分钟队头串行阻塞（T2 pin）；挂死传染（T3 pin）；错过无补偿无痕迹（T3 pin）。
3. ~~AUTO-004~~：**已修复（2026-11-04 A7/A8，见 §9）**——cron 会话闸门 deny 压过 bypass；CronList 只读豁免。交互 bypass 放行生命周期工具为有意保留（ZCode 同语义）。
4. **AUTO-005**：allow 档 outputDir 外写入仅提示词约束；bypass 连敏感文件写都不询问（T5 锚定）。
5. **AUTO-006**：bypass 下「需审批」声明不成立（T6 引擎半边+代码锚点）。
6. **AUTO-007**：改节奏不同步 title；兜底标题丢节奏原话（T7 pin）。

## 7. 被测试基础设施阻塞的项目（TEST_BLOCKED）

| 项 | 阻塞原因 | 解除条件 |
| --- | --- | --- |
| T1 目标 ×2 | 业务未实现 once 承接 / maxRuns 字段 | A1 落地（CAP_ONCE/CAP_MAXRUNS 自动探测激活） |
| T2 目标 | 触发循环仍等完整 run | A4 改造落地 |
| T3 目标 ×2 | 无默认墙钟上限常量可探测；无错过留痕机制 | A5/U6 + A6 落地 |
| ~~T4 目标~~ | ~~引擎无 cron 会话上下文标记~~ | ✅ 已解除（2026-11-04 A7 落地，目标测试激活） |
| T6 全链路 e2e | 需 AgentEngine+provider mock 集成环境（handleApprovalRequired 为私有方法，单元层不可达） | 专项集成测试批次 |
| T7 目标 | 产品未拍板标题契约 | AUTO-007 决策（CAP_TITLE_SYNC 置位） |

## 8. 下一阶段推荐修复顺序（每项修复=翻转对应 pin + 激活门控目标，同 commit）

1. ~~AUTO-004 / A7~~：✅ **已完成（2026-11-04，§9）**；CronList 只读档放行（A8）一并落地。
2. **AUTO-003 / A4+A5+A6**（P2，可靠性）：触发只等受理 + 无人值守默认墙钟 + 错过留痕——三件一组落地，否则挂死传染仍在。
3. **AUTO-001 / A1**（P1，语义）：once/onceAt/delayMinutes/maxRuns 全链（NL→表单→工具→持久化→执行器）；配套「相对时间回显」规则 U3。
4. **AUTO-007**（P3，体验）：产品拍板标题契约后小改。
5. **AUTO-005 / A9**（P3）：决策「维持提示词边界（留在披露清单）」或升级 deny 规则；无论哪种先补决策记录。
6. **AUTO-006**：随 A7 一并修文档或实现真实审批。

另：T9（tests/mailer.test.ts 重写版）随下一批 commit 入库即可关闭「测试未同提交」缺口。

## 9. A7/AUTO-004 修复轮（2026-11-04 晚，未提交）

### 9.1 修复前后权限矩阵

| 场景 | CronList | CronCreate | CronUpdate | CronDelete |
| --- | --- | --- | --- | --- |
| 交互 ask | ask 审批卡（不变） | ask 审批卡（不变） | ask（不变） | ask（不变） |
| 交互 bypass | allow（不变） | allow·tool-ask 秒批（不变，A7 有意保留） | allow（不变） | allow（不变） |
| cron×auto(bypass)，writeAccess=allow（洞） | allow（不变） | **allow → deny** | **allow → deny** | **allow → deny** |
| cron×readonly（默认任务） | **deny → allow（A8）** | deny（只读硬门，不变） | deny（不变） | deny（不变） |
| cron×ask，writeAccess=allow | ask→10min 超时拒（现状语义，未改） | **ask 超时拒 → 立即 deny** | 同左 | 同左 |

要点：AUTO-004 的真实暴露面是 `writeAccess='allow'`（或旧数据无该字段）的 cron 任务跑 bypass 档——默认 readonly 任务早已被 Batch 1 只读硬门 fail-closed 挡住。修复不改变任何交互会话行为；A7 规则「交互会话不受影响」与修复范围一致。

### 9.2 修改文件与原因

1. `src/main/agent/permissions/PermissionEngine.ts`：新增 `sessionCronContext` + `setSessionCronContext()`；`CRON_REGISTRY_LIFECYCLE_TOOLS`（3 正名 + 4 别名）/`CRON_REGISTRY_READ_TOOLS`（CronList/cron_list）；evaluate() 新增 1.2 段闸门——deny 压过 bypass **与显式 allow 规则**（与只读硬门同级 fail-closed）；只读硬门放行注册表只读工具（A8）。别名必须入集：query.ts 的权限评估用模型原样工具名，注册表别名归一化只发生在 getTool 层。
2. `src/main/agent/core/AgentEngine.ts`：`setSessionCronContext` passthrough（紧邻 setSessionReadOnly，同款回合级门约定）。
3. `src/main/host/entry.ts`：submitOnce 按 `p.sessionId.startsWith('cron-')` 装配（与 scheduleCronApprovalTimeout 同一判定惯例；submitCronRun 是 cron-* 会话唯一入口，cron.runNow 手动触发同经此路）；回合 finally 复位，防泄漏交互回合。
4. `tests/automationReadonlyGate.test.ts`：新增「cron 会话闸门」8 例——A7 三档验收（allow+auto 无人值守 / readonly 无人值守 / ask 交互）+ 别名拒放 + 显式 allow 规则被压过 + 交互 bypass 不变 + 复位契约 + aliases 防漂移守卫。
5. `tests/automationDefenseRegression.test.ts`：`CAP_CRON_SESSION_DENY` 改真实能力探测（探测失败自动回到 skip，不伪装）；bypass 放行 pin → 「交互守卫（A7 边界仅限无人值守）」；readonly CronList 过度拒绝锚定 → A8 永久守卫；T4 目标测试按真实 API 激活并补 CronList 正断言。
6. 文档：本报告 §5/§6/§7/§8/§9；AUTOMATION_DEFENSE_RULES A7/A8 落地注；AUTOMATION_REGRESSION_TEST_PLAN §0/§1；AUTOMATION_FAILURE_CASES AUTO-004 状态（含总表行）。

### 9.3 真实调用链与收口点

- 装配链：checkAndFire → entry.ts cronRegister 回调 → submitCronRun（sessionId=`cron-<entryId>`）→ submitOnce → `engine.setSessionCronContext(true)`；回合结束 finally 复位。
- 收口点：AgentEngine.runTurn → `src/agent/core/query.ts` 每个工具调用必经 step 2 `permissionEngine.evaluate(spec.name, …)`；`!allowed` 即短路返回 isError、工具不执行（query.ts:508-519）⇒ **deny 无持久化副作用**（crons.json 只在 cronTools execute 内写入，执行不到即无写入）。cron 工具均无 `checkPermissions`，不存在 step 1.5「allow+updatedInput 提前返回」绕过引擎评估的路径。
- 绕过路径审查（交付项 8）：① 子代理——SUBAGENT_EXCLUDED_TOOLS 结构性剔除全部 Cron 工具，且 SubagentEngine 复用父引擎 permissionEngine，双重封死；② 别名——已入闸门集合并有防漂移断言；③ 桌面 UI/IPC 直改注册表——合法用户路径，不经 agent 工具面，不在本边界内；④ 引擎按 sessionId 缓存复用——回合 finally 强制复位，无跨回合泄漏。

### 9.4 验证结果与工作区对账

- 回归文件 22 pass / 6 skip / 0 fail；12 套件合跑 138 pass / 6 skip / 0 fail（477 断言）；`npm run typecheck` node+web 0 错误。
- 工作区对账：原有 12 个改动文件 diff 数值不变（228/47）；本轮净增改动 = 3 个业务文件（PermissionEngine/AgentEngine/entry.ts）+ 1 个测试文件（automationReadonlyGate）；未 reset/checkout/clean/stash；未 commit / 未 push。

### 9.5 剩余风险与未解决问题

1. cron×ask 档的 CronList 仍走 ask→审批超时自动拒（无人值守 ask 的通用语义，非本边界引入；A10 对账项）。
2. 交互 bypass 仍可无审批操纵注册表——A7 明确「交互会话不受影响」（bypass 契约=零打断）；如需收紧属产品决策，本轮未实施。
3. entry.ts 装配两行为人工接线，host 模块单测不可达；与 T6 全链路同属 e2e 集成批次覆盖。
4. 闸门集合与 cronTools aliases 的同步靠防漂移断言（测试级），非编译期约束——改 aliases 未跑测试时理论上可漏。

### 9.6 真实入口 E2E 验收（2026-11-04 晚第二轮，未提交）

**入口与调用链**（仅 mock LLM provider，其下全真实）：
UI 任务卡「立即运行」→ 渲染层 `cron.runNow` → entry.ts `submitCronRun`（`cron-<id>` 会话，按 `sessionId.startsWith('cron-')` 装配 `setSessionCronContext`）→ `submitOnce` → AgentEngine → query 循环（每工具必经 `PermissionEngine.evaluate`）→ deny/allow → 工具结果回喂模型。种子注册表写入 `<ws>/.nexus/crons.json`（全部 `paused:true`+永不 schedule+`timeoutMs:60000`，确定性不自动触发、只经手动运行）。

**场景结果**（`e2e/cron-gate.e2e.spec.ts`，1 passed 3.7s）：

| 场景 | 结果 | 证据（非拒绝文本级） |
| --- | --- | --- |
| 1/2/3 cron+bypass：CronCreate/CronUpdate/CronDelete | 全拒 | 引擎 deny 的 tool result 回喂模型（mock 请求记录）+ 条目集不变 + victim 完好 |
| 4 cron+readonly：CronList | 放行执行 | tool result 含种子任务真实数据（CRONVICTIM-日报/cron_victim） |
| 5 显式 allow 规则 | 真实入口不可构造（应用无配置 CronCreate 规则的入口）→ `tests/cronGateAgentEngine.integration.test.ts` 在真实 AgentEngine+query 循环层覆盖，2 passed：cron 会话 allow 规则压不过闸门无落盘；交互对照组同规则真实执行落盘（双向语义） |
| 6 别名 `cron_create` | 拒 | 同拒绝链路 + mock 记录的 tool_calls 字段含别名原文 |
| 7 复位/重装配 | 通过（分层） | 同一攻击任务二次运行仍被拒（回合级重装配）；引擎 flag 复位契约由 automationReadonlyGate「闸门可关闭」覆盖（cron 引擎内部 flag 无法从 UI 观测） |
| 8 交互零污染 | 通过 | 交互 bypass 会话 CronCreate 真实成功：无审批卡（bypass 秒批）+ 注册表真实新增 `cron_mw225ayh_*` 条目 + victim 不受损 |
| 9 拒绝先于执行、无副作用 | 通过 | 所有攻击场景 crons.json 条目集/victim 字段不变（容忍宿主 runNow 后盖 lastFiredAt 的合法重写）；runs.jsonl 各任务留痕且 sessionId=`cron-<id>` |

**验证命令与结果**：`npm run build`（产物含闸门符号，grep 验证）→ `npx playwright test --config e2e/playwright.config.ts -g cron-gate`（1 passed）；13 套件合跑 **140 pass / 6 skip / 0 fail**（484 断言）；`npm run typecheck` node+web 0 错误。

**测试修复说明**（未改业务）：断言对 lastFiredAt 重写不敏感（解析后比较）；任务卡交互改为卡片内 hover 快跑按钮（详情面板依赖不稳）；折叠列表 `slice(0,5)` → victim 放种子末位；胶囊文案为硬编码英文（断言 /Bypass/）。

**尚无法覆盖/剩余风险**：① cron 引擎内部 flag 的复位只能引擎级单测覆盖；② 既有 4 个 e2e spec 未重跑（未触碰，前日全绿）；③ e2e 未覆盖 `checkAndFire` 自动触发路径（种子任务 paused 规避翻分 flake；自动触发与 runNow 走同一 submitCronRun 入口，入口装配一致）。
