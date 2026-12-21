# Automation 缺陷档案（PR #8 审核复盘）

> 审核基线：本地分支 `feat/automation-upgrade` 头 **c02a37a**（2026-11-02 21:36，含 B5 NL 创建与邮件 HTML 化）。
> GitHub 上 PR #8 当时可见的 head 是 8255b75（2026-11-01），比 c02a37a 落后 10 个本地提交；审核表中引用的 nlTaskParse.ts、mailer.ts:111 等只在 c02a37a 存在，故本档案以 c02a37a 为基线。
> 当前开发线（`feat/artifact-market` = c02a37a + artifacts/权限/子代理提交 + 2 个未提交改动）与基线的差异已逐项核对，每个案例标注「基线状态 → 现状」。
>
> 证据分级：**[已证实]** = 有源码证据或已执行的最小复现；**[误报修正]** = 审核声称的问题经实测不成立；**[部分证实]** = 问题存在但审核描述的机制不准确；**[待验证]** = 无法用当前源码确认。
>
> 可执行复现脚本：`node_modules/.tmp-defense-repro/repro.ts`（不入库，`bun node_modules/.tmp-defense-repro/repro.ts` 运行，四段 A–D 对应 AUTO-008/003/004/001）。持久化的回归测试代码见 [AUTOMATION_REGRESSION_TEST_PLAN.md](./AUTOMATION_REGRESSION_TEST_PLAN.md)。

## 总览

| 编号 | 名称 | 严重度 | 基线 c02a37a | 现状（feat/artifact-market 工作区） | 证据分级 |
| --- | --- | --- | --- | --- | --- |
| AUTO-001 | 一次性/有限次任务语义缺失 | P1 | 存在 | **已修复（2026-11-06 Batch B 落地，工作区未提交）**：once 进 NL 白名单、CronEntry/CronCreate 支持 maxRuns/delayMinutes、达上限自动停用、表单/审批卡/任务卡可见 | [已证实]（复现段 D）→ 修复后回归全绿 |
| AUTO-002 | 邮件正文改造 + 2 个测试失败 | P1 | 测试红 | 测试已绿（工作区未提交的重写）；「信息丢失」部分为**有意决策** | [已证实] + 定性修正 |
| AUTO-003 | 同分钟任务队头阻塞 | P2 | 存在 | **仍存在**；但「静默丢失」仅在进程退出窗口成立，进程内是「延迟」 | [部分证实]（复现段 B） |
| AUTO-004 | bypass 会话可无审批操纵自动化生命周期 | P2 | 存在 | **已修复（2026-11-04 A7 落地，未提交）**：cron 会话闸门 deny 压过 bypass；交互 bypass 不变（有意保留） | [已证实]（复现段 C） |
| AUTO-005 | outputDir 外写入仅提示词约束 | P3 | 存在 | **仍存在**（属已披露取舍，非未知缺陷） | [已证实]（源码链路） |
| AUTO-006 | 审批声明与实际行为不一致 | P3 | 存在 | **仍存在**（bypass 下自动批准）；「requiresApproval 死代码」说法不成立 | [部分证实]（源码链路） |
| AUTO-007 | CronUpdate 标题/节奏语义不一致 | P3 | 存在 | **仍存在**（与 ZCode 契约的差距，产品决策项） | [已证实]（源码） |
| AUTO-008 | 步长越界（*/70）静默通过校验 | P3 | 不成立 | 不成立（croner 11 拒绝；仅 `*/60` 恰为上限被容忍，等效整点，良性） | **[误报修正]**（复现段 A） |

---

## AUTO-001 一次性/有限次任务语义缺失 [已证实]

- **严重度**：P1（自然语言意图 → 调度语义的映射错误，静默产生错误行为）
- **状态**：基线存在 → 现状仍存在
- **涉及模块**：`src/main/agent/tools/cronTools.ts`（CronEntry/CronCreate）、`src/shared/nlTaskParse.ts`（FREQS）、`src/main/host/naturalLanguage.ts`（buildNaturalLanguagePrompt）、渲染层自动化表单（周期选择器）
- **前置条件**：用户以自然语言表达一次性意图（「明天 9 点提醒我…」「X 分钟后…」「连续 3 天每天…」）
- **最小复现**（复现脚本段 D）：
  ```ts
  validateNaturalParse({ instruction:'提醒我喝水', frequency:'once', time:'09:00' }, '明天9点提醒我喝水')
  // → frequency 被白名单丢弃，unconfirmed=['permission','schedule']（意图无法表达）
  validateNaturalParse({ instruction:'提醒我喝水', frequency:'daily', time:'09:00' }, '明天9点提醒我喝水')
  // → { freq:'daily' } 静默接受 —— 但用户要的是一次，任务将每天永久执行
  validateCronSchedule('0 9 5 11 *')  // → null（通过），语义是每年 11 月 5 日循环
  ```
- **预期**：一次性（相对时间 delayMinutes / 绝对时间 onceAt）、有限次（maxRuns）是可表达、可校验、可展示的一等语义；无法确定时落入 unconfirmed 而非被替换成循环语义。
- **实际**：`NlFrequency = 'daily'|'weekly'|'monthly'|'hourly'|'custom'`（nlTaskParse.ts:8，FREQS 同处）；NL 提示词枚举同源（naturalLanguage.ts:23）；`CronEntry` 无 delayMinutes/maxRuns/onceAt 字段（cronTools.ts:17-52）；CronCreate 工具描述自称 "Create a **recurring** scheduled task"（cronTools.ts:292）。模型面对「明天 9 点」只有三条路：落入 unconfirmed（体验退化）、编 daily（语义错误且校验全绿）、编 `0 9 5 11 *`（校验通过、每年循环）。
- **调用链**：用户文本 → buildNaturalLanguagePrompt（枚举里无 once）→ LLM JSON → validateNaturalParse 白名单 → 表单预填/CronCreate → crons.json → checkAndFire 每分钟循环命中。
- **直接原因**：频率枚举从「周期型调度」心智出发设计，一次性/有限次从未进入字段集；cronTools.ts:13 头注释明确披露「无 delayMinutes/maxRuns」——是有意裁剪而非遗漏，但裁剪决策没有评估它对 NL 意图映射的破坏面。
- **为何没提前发现**：①nlTaskParse.test.ts 28 例全部围绕枚举内值的行为，无一例断言「一次性意图不得映射为循环」；②对齐 ZCode 的调研覆盖了权限/审批/描述，未覆盖 ZCode CronCreate 的时间语义契约（delayMinutes + recurring/maxRuns 及「自行换算绝对时间会静默滚一年」的明文警告）；③无端到端「说一句话→建出的任务语义正确」类测试。
- **验收条件**：nlTaskParse 增加 once 映射与测试；CronEntry/CronCreate 增加 delayMinutes 或 onceAt + maxRuns 并落盘；NL 表单与审批卡可见「执行 1 次后停止」；回归：`frequency:'once'` 不再落入 unconfirmed、`daily` 不再被静默接受于一次性意图（详见回归计划 T1）。

> ### 修复批注（2026-11-06 Batch B，工作区未提交）
>
> **验收条件逐项对照**：
> - nlTaskParse once 映射 ✅：`NlFrequency`/FREQS 白名单加 `once`（nlTaskParse.ts），可选 `date`（YYYY-MM-DD + 真实日历日校验，坏值剔除并标 schedule 待确认）；`tests/nlTaskParse.test.ts` 6 例 + A2 同源性测试（提示词枚举 ≡ 白名单，含 once）。
> - CronEntry/CronCreate 字段 ✅（**有一处偏差，见下**）：`maxRuns`/`runCount` 落盘 crons.json（cronTools.ts）；`delayMinutes` 作为 **CronCreate 工具参数**存在（1-525600），由 **host 换算为 pinned cron**（`pinnedCronForDelay`，向上取整绝不早于 now+delay）后落盘 schedule=maxRuns=1——`onceAt`/`delayMinutes` 原始值不落盘。偏差理由：调度器只有 cron 匹配一条时间路径，pinned cron 复用 100% 既有校验/展示/下次运行机制，且「模型自算相对时刻」的滚一年陷阱（ZCode 同款警告）被 host 换算从根上消除，比新增独立时间字段更小且更安全。
> - 「执行 1 次后停止」可见 ✅：NL 表单确认摘要行（nl-summary-once）+ 新建弹窗「仅一次」pill + 日期/时间输入；审批卡展示全量参数（含 maxRuns/delayMinutes）；CronTaskCard 语义行（仅执行 1 次/共 N 次+自动停用）；任务列表徽章与详情面板次数配额；自动停用后 disabledReason=「一次性任务已执行，自动停用」在列表/详情可见。
> - 回归 ✅：`automationDefenseRegression.test.ts` 过渡期 pin 已翻转为永久守卫（once 被承接且不落 unconfirmed）；CAP_ONCE/CAP_MAXRUNS 门控目标测试自动激活转绿；`tests/cronOnceFinite.test.ts` 16 例（accountScheduledFire 单元/CronCreate 参数面与互斥闸/CronUpdate 配额重置/checkAndFire 真实入口集成/cronHelper once 换算反解）。
>
> **执行语义（与原「实际」缺陷的对照）**：模型面对「明天 9 点」不再只有三条歧路——提示词已把一次性意图强制映射为 `frequency:'once'`（NL 表单路径）或 pinned schedule+maxRuns:1（对话 CronCreate 路径）；相对时间「30分钟后」走 delayMinutes 由 host 换算；「连续 3 天」走 recurring schedule+maxRuns:3。受理即计数（`accountScheduledFire`，孤儿补记账同口径），达上限自动暂停、条目保留（历史可查），手动 runNow 不计数、恢复=手动继续或 CronUpdate maxRuns（计数归零）。

## AUTO-002 邮件正文改造与测试失败 [已证实，定性修正]

- **严重度**：P1（合并门禁红；审核另指「信息丢失」隐性回归）
- **状态**：基线测试红 → **现状已绿**（工作区未提交的 tests/mailer.test.ts 重写已对齐瘦身正文；bun 11 套件 108 例全过）
- **涉及模块**：`src/main/notifications/mailer.ts`（buildCronRunMail）、`tests/mailer.test.ts`
- **前置条件**：无（提交即红）
- **复现与前后对比**（事实链，替代「复现步骤」）：
  - 8255b75 版正文（旧）：`任务/状态/触发/开始/结束/耗时/错误/执行详情见应用内会话` 9 行。
  - c02a37a 版正文（新，mailer.ts:111）：`任务：${title}` + 可选 `执行结果：` 两段；HTML 版只有标题+结果+页脚。
  - c02a37a 的 tests/mailer.test.ts:82/92 仍断言 `触发：定时执行`/`耗时：90.0 秒`/`cron-cron_a`/`触发：手动执行` → 2 例必红。
- **预期**：提交树上门禁绿；正文格式变更与测试变更同提交落地。
- **实际**：c02a37a 同时改了 mailer.ts（40 行）并新增 mailMarkdown.test.ts，但**没有改 tests/mailer.test.ts**；提交信息却声称「bun 相关 9 套件全过（…mailer+mailMarkdown…）」。
- **直接原因**：正文「瘦身」（只留任务名+执行结果）是对 **2026-11-02 用户反馈的有意执行**（mailer.ts:102 注释原文「其余元数据都是多余的（2026-11-02 用户反馈）」）——审核所报的「触发方式、耗时、会话信息彻底消失」是**产品决策而非意外回归**；真正的缺陷是**行为改动与其测试断言没有同提交更新**，且提交信息声称的验证与最终树不符。
- **为何没提前发现**：①「在某个工作状态跑过测试」≠「在最终提交树上跑过」——同一提交内后续编辑正文后未复跑全量；②无 CI/门禁在 push/PR 处强制复跑（PR head 显示的红是手工发现的）。
- **验收条件**：提交前在最终工作树上跑 `bun test tests/` 全量且绿（已有工作区重写版满足）；若产品决定保留瘦身格式，则旧格式断言永久移除即视为已验收；若要恢复元数据，另行开需求。

## AUTO-003 同分钟任务队头阻塞 [部分证实]

- **严重度**：P2（调度可靠性）
- **状态**：基线存在 → 现状仍存在（阻塞与挂死传染）；审核「静默漏执行」的机制描述不准确
- **涉及模块**：`src/main/agent/tools/cronTools.ts`（checkAndFire，循环内 `await cronRunnerCallback`，现行 264 行；`now` 在循环外一次性捕获，251 行）、`src/main/host/entry.ts`（cronRegister 回调 `await done` 等完整 run 终态，113-117 行）
- **前置条件**：两个任务的 cron 命中同一分钟；或任一 run 挂死（timeoutMs 缺省不限时）。
- **最小复现**（复现脚本段 B，真实模块）：
  - A、B 同分钟：`fired=[A,B]`；trace 显示 `start A @+2ms → end A @+3003ms → start B @+3004ms`。B 被 A 的完整执行时长推迟。
  - A 挂死（永不 resolve）：1.5s 后 checkAndFire 仍未返回，H2 从未启动——**无 timeoutMs 的挂死 run 会无限期阻塞其后所有同分钟任务**。
  - 进程在窗口期退出后重启：上一分钟错过的任务 `fired=[]`，无补偿、无任何 skipped/失败记录。
- **预期**：触发循环只等「提交受理」，不等 run 终态；同一分钟多任务互不推迟；进程死亡造成的错过要么补偿要么留痕。
- **实际**：`for...of` 循环内 `await cronRunnerCallback`，而回调 `await done`（完整 run）→ 队头阻塞；B 的延迟无任何记录。
- **对审核结论的修正**：`now` 在循环外一次性捕获（cronTools.ts:251），循环恢复后 B 仍按**旧分钟**匹配——所以进程内 B 是「延迟触发」而非审核所述「下一 tick cronMatchesNow 不再命中 → 静默丢失」。真正的丢失形态需要**进程在 A 运行期间退出/崩溃**（新实例的 tick 用新时间，错过的分钟无补偿、无记录——此形态已复现）。
- **完整链路**：setInterval(60s) → `void checkAndFire(root)`（并发可重入）→ 逐任务：55s 去重 → cronMatchesNow(捕获的 now) → 触发锁 → `await callback`（=完整 run）→ 下一任务。
- **直接原因**：回调契约「等完整执行并计入连续失败」（entry.ts:111 注释）把 run 生命周期耦合进了触发循环；同分钟多任务从未被当作一个并发场景测试。
- **为何没提前发现**：cronMultiInstance.test.ts 覆盖的是**跨进程**双触发（锁互斥），没有任何用例构造「同分钟两任务 + 慢回调」的顺序断言；审核方静态阅读时假定了 `now` 按迭代刷新。
- **验收条件**：改造后（触发只等受理、run 终态异步收割）回归测试：同分钟两任务都要在触发 tick 的秒级窗口内 start；挂死 run 在默认超时后不再阻塞后续任务；进程重启后错过的分钟在 runs.jsonl 留痕（见回归计划 T2/T3）。

## AUTO-004 bypass 会话可无审批操纵自动化生命周期 [已证实]

- **严重度**：P2（无人值守权限边界）
- **状态**：基线存在 → **已修复（2026-11-04 A7/A8 落地，未提交）**：PermissionEngine 新增 cron 会话闸门（1.2 段，`CRON_REGISTRY_LIFECYCLE_TOOLS` 含全部别名），entry.ts 为 `cron-*` 会话回合装配 `setSessionCronContext(true)` 并在回合结束清除；A8 同步落地——只读硬门放行 `CRON_REGISTRY_READ_TOOLS`（CronList/cron_list）。交互会话不受影响（bypass 交互仍放行生命周期工具=有意保留，ZCode 同语义）。验收矩阵：automationReadonlyGate.test.ts「cron 会话闸门」8 例 + 回归 T4 目标测试已激活。
- **涉及模块**：`src/main/host/entry.ts:304-311`（cron auto→bypass；readonly→bypass+只读硬门）、`src/main/agent/permissions/PermissionEngine.ts`（bypass 默认全放行，492 行；只读硬门 287-318 行；READ_ONLY_TOOLS 27-78 行不含 CronCreate/CronUpdate/CronDelete）、`src/main/agent/tools/cronTools.ts`
- **前置条件**：writeAccess='allow'（或旧数据无 writeAccess 字段）且 permissionMode='auto' 的任务到期运行；或用户在 bypass 档交互。
- **最小复现**（复现脚本段 C，真实 PermissionEngine）：
  ```
  bypass + CronCreate → allowed=true requiresApproval=false
  bypass + CronDelete → allowed=true requiresApproval=false   ← 可删其他自动化
  bypass + CronUpdate → allowed=true requiresApproval=false
  只读硬门 + CronDelete → deny（fail-closed）✓
  只读硬门 + CronList  → deny（连带误伤：只读任务连列表都不可读）
  ```
- **预期**（ZCode 契约）：无人值守 run「绝不能创建/调度/配置另一个自动化」；CronCreate/CronUpdate/CronDelete 对 cron 会话默认拒绝。
- **实际**：只有 readonly 档被只读硬门兜住（fail-closed）；allow+auto 会话可自由增删改**包括其他任务在内**的注册表。
- **链路**：entry.ts:61 `permissionMode: entry.permissionMode ?? 'auto'` → :305 `auto→bypass` → PermissionEngine 1(deny 规则无) → 1.1 只读硬门(仅 readonly) → 2 显式规则(无) → mode defaults → bypass 全放行 → 工具执行写 crons.json。
- **直接原因**：只读硬门（Batch 1）按「能力维度」设计并只覆盖 readonly 档；allow 档未对「无人值守会话操纵自动化注册表」这一自指风险单独设防。
- **为何没提前发现**：automationReadonlyGate.test.ts 的引擎矩阵只枚举了 Write/Bash/MCP/未知工具，没有枚举 cron 生命周期工具 × 三种权限档；「无人值守任务的自指权限」不在任何检查清单上。
- **验收条件**：cron 会话（sessionId 以 `cron-` 开头或引擎带 cron 上下文标记）对 CronCreate/CronUpdate/CronDelete 默认 deny（压过 bypass，与只读硬门同级）；交互会话不受影响；回归：引擎矩阵测试补 cron 工具 × {ask, allow+auto, readonly} 三档断言（回归计划 T4）。

## AUTO-005 outputDir 之外写入仅提示词约束 [已证实；属已披露取舍]

- **严重度**：P3
- **状态**：基线存在 → 现状仍存在
- **涉及模块**：`src/main/agent/tools/cronTools.ts`（buildCronExecutionDirective 108-129 行；CRON_WRITE_TOOLS 95 行不含 Bash——94 行注释明示「Bash 不拦——巡检命令合法，靠指令层约束重定向写」）、`src/main/host/entry.ts:56-60`（directive + allowCronRoot）、`src/main/agent/sandbox/SandboxGuard.ts`（牢笼=workspace+tmp+~/.nexus+extraAllowedRoots；validateCommand 只拦灾难模式）
- **前置条件**：writeAccess='allow' 且设置了 outputDir 的任务。
- **最小复现**：读源码即证——outputDir 存在时 directive 返回 `restrictFileWrites: false`（cronTools.ts:119-123），没有任何 deny 规则；「不要写入其他目录」只存在于注入的系统指令文本里。allow+auto 会话在 bypass 下可把文件工具写到全工作区任意处、可用 Bash 重定向写到牢笼内任意处（含 tmp、~/.nexus）。
- **预期（安全语义）**：「任务只能写 outputDir」应是权限事实而非礼貌请求。
- **实际**：对 allow 档，outputDir 边界=提示词；对 readonly 档才有真实硬门。
- **定性**：这是**有注释披露的取舍**（94 行），且产出目录沙箱白名单（allowCronRoot）解决的是「工作区外目录放行」而非「工作区内收敛」。但它与自动化文件写入策略的用户指令（2026-11-01「产出须入指定目录」）存在落差，应显式记录为风险并给出升级路径（如 outputDir 相对路径时对 Write/Edit 加 allow-list 形 deny），而非当作已满足。
- **为何没提前发现**：cronWritePolicy.test.ts 断言的是**注入文本与 restrictFileWrites 标志**，没有用例回答「allow 档任务实际能写到哪」。
- **验收条件**：决策记录（保持提示词约束则写入披露清单 + PR 检查项；升级则用 session allow/deny 规则实现目录白名单）+ 对应引擎矩阵测试（回归计划 T5）。

## AUTO-006 审批声明与实际行为不一致 [部分证实]

- **严重度**：P3
- **状态**：基线存在 → 现状仍存在（bypass 下自动批准）；「requiresApproval: () => true 是死代码」的说法不成立
- **涉及模块**：`src/main/agent/tools/cronTools.ts:295`（requiresApproval）、`src/agent/core/query.ts:506-531`（引擎覆盖后 **529-531 行 tool-ask 强制回填**）、`src/main/agent/core/AgentEngine.ts:655-667`（handleApprovalRequired：bypass → 立即 `{approved:true}`）、`docs/automation/CREATION_UX_COMPETITOR_RESEARCH.md:23/28/92/133/138`、`docs/automation/NEXT_ROUND_AUDIT.md:35`（均声称「CronCreate 需审批」「审批卡确认」）
- **机制澄清**（审核修正）：引擎接管路径中 `requiresApproval = evalRes.requiresApproval`（query.ts:521）之后，**529-531 行 `if (requiresApprovalFromTool) requiresApproval = true` 把工具级 ask 无条件回填**——工具声明并非死代码；它在 ask 档交互会话真实产生审批卡。
- **真实缺口**：bypass 档（每一条 auto 任务会话 + 用户全局 bypass 交互）中该 ask 进入 handleApprovalRequired 即被 `approved:true` 秒批（AgentEngine.ts:656-658）——「需审批」的文档声明在 bypass 语境下不成立。CronDelete/CronUpdate 则连 ask 声明都没有（requiresApproval: false）。
- **最小复现**：代码链路复现（复现脚本段 C 给出引擎半边；query→engine 半边为纯代码引用）。ask 档交互手测可见审批卡；auto 任务运行日志中无审批事件。
- **直接原因**：①文档写作先于/独立于权限实现，且未随 P0 权限缺省与 auto→bypass 引入而复核；②「审批」一词混用了「有 ask 事件」与「用户真的被询问」两个语义。
- **为何没提前发现**：无任何测试断言「bypass 下 CronCreate 的 ask 到达用户/不到达」；文档与行为的一致性不在 PR 检查项里。
- **验收条件**：二选一并留痕——(a) 文档改为如实描述三档行为（ask=审批卡；auto/bypass=自动批准，因此生命周期工具默认 deny 见 AUTO-004）；(b) 实现 bypass 下 CronCreate 真实审批（与 AUTO-004 一起做）。回归：wiring 级测试断言 bypass+cron 会话的 CronCreate 决策路径（回归计划 T6）。

## AUTO-007 CronUpdate 标题/节奏语义不一致 [已证实]

- **严重度**：P3
- **状态**：基线存在 → 现状仍存在（属与 ZCode 契约的差距，需产品拍板）
- **涉及模块**：`src/main/agent/tools/cronTools.ts:404-418`（CronUpdate）、`:321`（创建时 `title?.trim() || prompt.slice(0, 30)`）
- **事实**：①CronUpdate 改 schedule/prompt 时不联动 title，任务卡与邮件主题的标题保留旧节奏语义（ZCode 契约：改节奏必须同步改标题）；②缺省标题取 prompt 前 30 字，用户节奏原话（「每天 9 点」「每 20 分钟」）不保证保留。
- **影响**：任务列表可读性下降；自动化视图按「下次执行时间」排序时，标题失去辨识度。
- **直接原因**：ZCode 对齐批次（B6）覆盖了参数面与缺省只读，未覆盖标题/节奏同步契约。
- **为何没提前发现**：无标题语义断言的测试；契约清单没有逐条核对该项。
- **验收条件**：产品决策记录（采纳或不采纳）；若采纳：CronUpdate 改 schedule 时要求/自动同步 title + 测试（回归计划 T7）。

## AUTO-008 步长越界静默通过校验 [误报修正]

- **严重度**：原判 P3；实测降级为「误报 + 良性边角」
- **状态**：任何候选基线（4d00abd/8255b75/c02a37a/当前）均不成立
- **实测**（复现脚本段 A，croner 11.0.0，与渲染层同源）：
  ```
  */70 * * * *  → "CronPattern: Syntax error, steps cannot be greater than maximum value of part (60)"  被拒
  5/70 * * * *  → 被拒（数字前缀步长不允许）
  0-30/70 * * * * → 被拒
  0 9 */40 * *  → 被拒
  */60 * * * *  → 通过；匹配分钟 = [0]（恰为字段上限，等效整点触发，良性）
  ```
- **结论**：croner 语义校验自首个自动化提交（4d00abd）就内置于 validateCronSchedule（「语义校验交给 croner（与渲染层下次运行计算同源）」），`*/70` 一类越界步长不可能静默通过。审核示例「croner 接受 */70」与事实不符，推测未实际运行验证。唯一残留：恰等于字段上限的步长（分钟 `*/60`）被容忍，语义收敛为整点，无正确性风险；如需更严可在手写层补「step < 字段宽度」提示性告警。
- **为何产生误报**：审核结论未附可执行复现——这正是本轮防御机制要堵的流程缺口（规则：行为类审核声称必须附最小复现或注明「静态推断」）。

## 附：流程层发现（跨案例）

1. **验证时点缺口**（AUTO-002）：提交信息声称的测试结果与最终提交树不符。「跑过」必须锚定最终树。
2. **静态推断当结论**（AUTO-003/008）：两处审核机制描述与代码实行为不符（stale-now、croner 拒绝）。行为类结论必须运行最小复现。
3. **披露性裁剪的失察**（AUTO-001/005）：cronTools.ts:13 的「无 delayMinutes/maxRuns」与 94 行的「Bash 不拦」都是显式披露的简化，但披露≠评估过影响面。裁剪决策需要影响面注记。
4. **文档先于实现**（AUTO-006）：竞品调研/差距文档中的行为声明未随实现复核，形成「文档即负债」。
5. **权限矩阵的枚举不完整**（AUTO-004）：已有矩阵测试漏掉「元/生命周期类工具」，恰好是风险最高的类别。
