> 落盘说明：本文件由调度方（主会话）于 2026-11-05 原样保存自 Pre-PR Reviewer 独立审查的最终输出，内容未作任何改动（审查者按只读纪律未落盘）。

# Nexus Automation Phase 1A（注册表锁接入）独立 Pre-PR 审查报告

- 审查人：独立 Pre-PR Reviewer（未参与实施）
- 日期：2026-11-05
- 审查对象：工作区未提交变更（基线 HEAD `de848821c1aeeb001e0f96f74d6934c529e48dd7`，分支 `feat/artifact-market`）
- 实施报告：`docs/engineering/defense/AUTOMATION_LOCK_PROTOCOL_PHASE1A_REPORT.md`（其中结论仅作主张清单，全部经独立核对）

## 变更概述

本轮变更为注册表锁（`.nexus/crons.json.lock`）从 B1 mkdir+rm 协议迁移到 Phase 0 v2.1 token 化锁原语：`cronTools.ts` 新增模块级 `registryLockEngine` 与 token 版 acquire/release 包装，`updateCrons` 线程化（`!t.ok → return undefined`，try/finally 唯一收口）；`cronRuns.ts` `recordFailureStreak` 同款；`pidLockDir.ts` 新增 H1 通道(d) `removeUnparseableHolder`（N-1/N-2 亦在本轮关闭）；新增 R1-R6 真实多进程验收测试与 worker；既有 B1 测试适配 token API。触发锁/fire 锁保持 B1 协议未动（Phase 1B 范围）。

## 审查范围

- **基线**：调度方明确给定 HEAD `de848821`（工作区全部未提交改动=B1+Phase 0+Phase 1A 堆叠，PR 候选=整个工作区 diff）。已核实无歧义。
- **风险评级：高**——触及跨进程互斥原语本体与持久化注册表写入路径（并发/数据一致性核心）。
- **执行检查域**：通用与需求（全量）、并发可靠（锁协议/异常出口/多进程交错）、回归兼容（B1/A7/fire 锁/调用方契约）、测试质量（R1-R6/B1 适配）、安全权限（仅边界核对：无人值守写路径收敛于注册表锁，A7 闸门文件未被本轮 patch 触及——未发现权限面变化，故未展开安全专项全量）。
- **执行方式**：静态逐行 + 全仓 grep 调用点穷举 + 证据文件时间戳/内容核对 + 独立复跑 46 个 B1/A7 回归测试（仅写 os.tmpdir）+ 独立复跑 typecheck（noEmit）。**未复跑** bun 全量、vitest、Playwright、`runPhase0.mjs`（保护 `results/*.json` 既有证据）。

## 问题清单

### F-1 生产锁引擎事件日志未接线（可观测性缺失）
1. **标题**：`createLockEngine()` 生产实例无 log sink，全部 §4.6 协议事件静默丢弃
2. **严重度**：P2
3. **位置**：`D:\nexus\src\main\agent\tools\cronTools.ts:157`；`D:\nexus\src\main\automation\lock-primitive\pidLockDir.ts:159`（`const log = options.log ?? (() => {})`）
4. **触发条件**：任何锁异常路径——release RL3 持续失败（ERROR release-failed）、gate-residue 幻影 holder、acquire-exhausted、session-residue、race-restored（CRITICAL）。锁忙竞争常态下零副作用，异常出现时触发。
5. **预期 vs 实际**：预期=设计 §4.6 事件流落日志（Phase 0 全部场景经注入 log 验证事件发射）；实际=生产实例不传 `log`，事件发往空函数。
6. **影响**：互斥性与数据正确性不受影响；但锁楔死（如 RL3 失败→holder 残留→自愈边界=进程退出）在生产完全不可观测，运维无法发现。实施报告 §3 出口表将 "ERROR release-failed" 列为可观测行为，属**报告过度声明**。
7. **源码证据**：`cronTools.ts:157` `const registryLockEngine = createLockEngine()`（无参）；全仓无其他 `createLockEngine` 生产调用点。
8. **复现/验证**：静态推断（确定性——代码路径唯一）；可在 %TEMP% 构造 RL3 失败注入验证无输出，未运行。
9. **判断依据**：技术必要条件（设计文档 §4.6 + 报告 §3 自身主张）——层级②。
10. **是否阻塞 1B**：不硬阻塞，建议随 1B 前置修复（1B 将扩 fire 锁接入，无日志会放大排障成本）。
11. **最小修复方向**：`createLockEngine({ log: (lv, ev, f) => logger.log(...) })` 接入既有 logger，一处改动。

### F-2 cron.runNow 手动触发记账静默丢失（无 undefined 检查、无日志）
1. **标题**：entry.ts:501 手动触发 lastFiredAt 记账不检查 updateCrons 返回值
2. **严重度**：P2（属 B1 批未提交代码，在 PR 候选范围内；非 Phase 1A 新增回归）
3. **位置**：`D:\nexus\src\main\host\entry.ts:501-505`
4. **触发条件**：`cron.runNow` 受理后记账瞬间注册表锁被其他进程/线程持有（host 异步收割 recordFailureStreak 与手动触发并发）。
5. **预期 vs 实际**：预期=与 `cronTools.ts:397` 自动路径对齐（undefined → console.error 披露）；实际=返回值丢弃、无日志，记账静默丢失。
6. **影响**：数据正确性轻度受损——lastFiredAt 缺失使 55s 去重锚丢失；若手动 run 快速结束释放触发锁且调度在高频匹配窗口（如 `* * * * *`），同/邻分钟可重复触发；run 已终结时孤儿判据（status=running）不兜底，不自愈。
7. **源码证据**：`updateCrons(p.workspace, (crons) => {...})` 无接收变量、无 log；对照 `cronTools.ts:392-397` 有 `accounted === undefined → console.error`。
8. **复现/验证**：静态推演+置信度中高；可在 %TEMP% 双进程构造（持锁 + runNow），未运行。
9. **判断依据**：调用方契约对称性（同一函数另一调用点已按此处理）+ 静默丢失即缺陷——层级②。
10. **是否阻塞 1B**：不阻塞。
11. **最小修复方向**：补 `=== undefined` 分支 + logger.warn，与 ：397 对称。

### F-3 checkAndFire 孤儿记账分支忽略返回值且无日志
1. **标题**：孤儿补记账锁忙时静默失败，与同函数 ：397 观测不对称
2. **严重度**：P3
3. **位置**：`D:\nexus\src\main\agent\tools\cronTools.ts:371-375`
4. **触发条件**：孤儿判据成立且注册表锁忙。
5. **预期 vs 实际**：预期=失败可观测；实际=无检查无日志。
6. **影响**：可观测性；正确性自愈（孤儿条件持续成立，下一 tick 重试），无错误成功状态。
7. **证据**：`updateCrons(workspaceRoot, (fresh) => {...})` 返回值丢弃。
8. **验证**：静态（确定性）。
9. **依据**：层级③（加固建议，写得出具体场景：连续锁忙期间孤儿窗口拉长且无任何日志线索）。
10. **阻塞 1B**：否。**修复方向**：补日志。

### F-4 recordFailureStreak 锁忙返回值与成功语义塌缩
1. **标题**：锁忙返回 `{failStreak:0, autoPaused:false}` 与"成功归零"不可区分，失败计数永久丢失
2. **严重度**：P3（B1 既有语义，Phase 1A 原样沿用，未引入回归）
3. **位置**：`D:\nexus\src\main\agent\tools\cronRuns.ts:157-158`；调用方 `entry.ts:123,137`
4. **触发条件**：run 终态收割时注册表锁忙。
5. **预期 vs 实际**：预期（合理语义）=区分"未计数"与"归零"；实际=同一返回值，该次失败计数永不补记，极端连续竞争下 auto-pause 可被无限推迟。
6. **影响**：可靠性——失败阈值保护可能失效；概率低（锁持有 ms 级）。实施报告 §2"下一 tick 自然补上"仅对 lastFiredAt 成立，对 failStreak 不成立（报告轻微过度概括）。
7. **证据**：`if (!t.ok) return { failStreak: 0, autoPaused: false }`；调用方仅消费 `autoPaused`。
8. **验证**：静态（确定性）。
9. **依据**：层级③（加固建议）。
10. **阻塞 1B**：否。**修复方向**：返回增加 `counted:false` 判别字段或锁忙时 WARN。

### F-5 设计文档 C4 通道穷举声明与实现漂移
1. **标题**：REDESIGN.md §4.5/§5.4 仍称 holder 移除通道"穷举仅三条、不存在第四条"，实现为六通道
2. **严重度**：P3（文档-实现不一致；实施报告 §10 已如实披露，判定为准确记录）
3. **位置**：`docs/engineering/defense/AUTOMATION_LOCK_PROTOCOL_REDESIGN.md:309,339,349`；实现=模块头 `pidLockDir.ts:16-19`
4. **触发条件**：读者按设计文档审计/维护时。
5. **影响**：审计误导风险；无运行时影响。
6. **验证**：静态（已逐处比对）。
7. **依据**：层级②（文档与实现一致性为审查域要求）。
8. **阻塞 1B**：否。**修复方向**：下次设计文档修订轮统一改写 §4.3/§4.5/§5.4（报告已承诺）。

### F-6 bun 全量失败数声明自相矛盾且无留痕
1. **标题**：报告称"17 fail 与基线 18 完全同集合"——集合相同则数量应相等；无失败清单落盘可核对
2. **严重度**：P3（流程/证据问题）
3. **位置**：`AUTOMATION_LOCK_PROTOCOL_PHASE1A_REPORT.md:78`
4. **影响**：G 项"有无新增变化"无法独立核实；17<18 差异（1 个消失的失败）无解释——可能是环境波动，也可能是行为变化被误读为环境性。
5. **验证方式**：需实施方留存 `bun test tests/` 失败名清单并与基线清单 diff。
6. **依据**：层级②（验证证据完整性）。**待验证事项**，不伪装成确定缺陷。

### 核对通过、无问题的域（摘要）
- **A 项（接入完整性）**：全仓 grep 穷举——生产 `updateCrons` 调用 8 处、`recordFailureStreak` 2 处，全部经注册表锁；`saveCrons` 仅被 updateCrons/recordFailureStreak 调用（外加 `smoke.ts:155` 冒烟种子直写，host 启动前单写者、非生产路径，不构成绕过）；旧 `releaseCronRegistryLock(workspaceRoot)` lockPath 版接口全仓零残留（仅 `.build` 补丁脚本历史副本）；锁保护范围覆盖完整 RMW（读-改-写均在锁内，无锁外持旧快照写）。fire 锁保留 B1 协议=设计声明的混合协议窗口。
- **B 项（token 所有权与异常出口）**：完整出口表已建立——acquire `{ok:false}` 在 try 之前返回（零副作用不进临界区）；两个接入点均为 try/finally 单点收口，fn 抛错/提前 return/`result===false` 三类出口均释放后传播；engine.release 全路径不抛出（tryIo/readOrState/C1a 均内捕获），不会吞 fn 异常；重复/迟到释放经 RL1 状态机 + RL2 盘面 uuid 双防线（R4/B1 测试锚定，浅拷贝克隆向量由 RL2 兜住且 Phase 0 已声明边界）；无释放后写入路径。已知取舍（RL3 失败自持楔死至进程退出、§10-4 族）为 Phase 0 已披露设计决策，非本轮缺陷。`cronTools↔cronRuns` 循环 import 仅函数体内引用，typecheck+运行时已证安全。
- **C 项（锁忙语义）**：8+2 个调用方逐一核对了 undefined 处理、重试存在性与上限（详见 F-2/F-3/F-4 及正文表格：IPC 两处 throw 用户可见、工具三处 throw 回喂模型、自动记账两处自然下窗口重试+其中一处有日志、手动记账一处静默、failStreak 两处静默丢计数）。
- **D 项（H1）**：双门控核实为真——"目录超龄"由 E2 判定（mtime ≥ RECOVER_MS=5s）前置 + 函数内自校验（enoent→gone；unreadable→kept；pid 可解析→kept），仅"内容可读但 pid 不可解析"且目录超龄才 unlink。误删活锁推演不可达：活 owner holder 必含 pid（发布走 staged 全量写+link 原子发布，撕裂读不可能）；发布中目录因条目增加刷新 mtime 落 fresh 侧；进程冻结 >5s 的发布者恢复后 P2 写入 ENOENT→continue→安全放弃（无双持）。清理失败落安全侧（kept→rmdir ENOTEMPTY→budget 耗尽 fail）。全仓唯一调用点=acquire holderless 分支（`pidLockDir.ts:628`）。原 holderless（cronB1Reliability :276）/坏 holder（:292）/陈旧目录三场景分别锚定，坏 holder 锚定真实转绿依赖 H1（已由我复跑证实）。
- **F 项（测试真实性）**：R1-R6 均为 `spawn(process.execPath, [worker.ts…])` 独立 OS 进程；ready/go 文件轮询为确定性同步屏障；断言可区分错误实现（R1 恰 100 计数、R2 UPDATE_UNDEFINED+intruder 不落盘、R4 uuid 不等即红、R5 SIGKILL 后接管链 RMW 成功、R6 holder 字节不变）；30s 超时兜底 + SIGKILL。卫生问题一处：测试写 `tests/.tmp/p1a-*`（仓库内 gitignored 目录）且运行后不清理——P3 卫生项，未污染 git 状态与 results 证据。未复跑（避免仓库内写入），以上为静态核实；R1-R6 的 6/6 PASS 主张采信为"实施方历史运行证据"，我未独立复现（缺 %TEMP% 改造，成本>收益，静态足以判定测试设计真实性）。

## 待验证事项

1. **bun 全量 1336 tests / 17 fail 无留痕**：需实施方提供失败名清单并与基线 18 个存量环境性失败集 diff（F-6）。缺失期间不得将"全量与基线同集合"视为已验证。
2. **vitest、Playwright、build 未执行**（报告如实声明）——维持未验证状态，不得写入通过。
3. **R1-R6 我未独立复跑**（测试写仓库内 `tests/.tmp`，遵守只读纪律）；实施方 bun 6/6 为历史运行证据。如需独立复现，可将 worker/ws 根重定向至 %TEMP% 后由实施方或下一轮执行。
4. **H1 非多进程运行时复现**（报告 §8 自报）：本审查以完整交错推演替代（见 D 项），风险已界定；多进程坏-holder 竞争用例可在 1B 前补入 lockproto 套件（fixture 加 `{torn` holder 场景）。

## 结论

**CONDITIONAL PASS**——无 P0/P1；互斥性与数据正确性核心链路经独立核实成立；但放行 Phase 1B 须先满足以下条件：

1. **（硬条件）H1 后 node/electron 三运行时回归补跑**：已证实 H1 改动后仅 bun 重跑（`results/node.json`/`electron.json` 时间戳 17:02 早于 H1 的 17:05 bun 轮；`run-p1a-regression.log` 39/39×3 属 N-1/N-2 后、H1 前代码）。H1 为共享原语生产分支，且 **Phase 0 39 场景对坏-holder 路径零覆盖**（全部 fixture holder 为可解析 JSON 或缺失，我逐 fixture 核实）——即三运行时门禁对 H1 代码既未重跑也无场景覆盖，唯一覆盖是 bun 单测 `cronB1Reliability.test.ts:292-303`。按 Phase 0 自立的三运行时门禁协议，此项未闭环，**构成放行阻塞条件而非可豁免事项**；不构成对既有结论的否定（H1 纯增量、T14 矩阵证明同机三运行时 FS 语义一致，故非 BLOCK 级风险）。旧 node/electron 结果不得计入新代码验证。
2. **（应修）F-1 生产 log 接线**（建议随 1B 前置）。
3. **（应补）bun 全量失败清单留痕并核对差集**（F-6）。

---

## 最终回复七项

**① 最终裁定：CONDITIONAL PASS**（无 P0/P1；两项 P2、四项 P3；Phase 1B 放行附条件）。

**② 报告文件**：只读纪律不允许落盘，全文见上方，请调度方代存至 `D:\nexus\docs\engineering\defense\AUTOMATION_LOCK_PROTOCOL_PHASE1A_REVIEW.md`。

**③ C 项结论**：8 个 updateCrons + 2 个 recordFailureStreak 调用方逐一核实——IPC/工具五处 undefined→throw 显式暴露、调度自动记账两处有"下一窗口自然重试"（其一有日志、孤儿分支静默自愈）、手动 runNow 记账一处静默丢失（F-2）、failStreak 两处锁忙丢计数且不可区分成功（F-4）；无任何调用方产生错误成功状态或覆盖他人更新，"重试"仅存在于调度记账的自然下窗口路径、无次数上限（worker 的 spins 上限仅测试内），实施报告"下一 tick 自然补上"对 lastFiredAt 成立、对 failStreak 不成立。

**④ D/E 结论**：D——H1 双门控（内容可读但 pid 不可解析 + 目录超龄）经完整交错推演确认无误删活锁/新发布 holder 路径、失败落安全侧、与 C1-C4/H2/reaping 通道一致，设计文档不一致处已被报告 §10 准确记录（文档正文本身待修订，F-5）；E——H1 后仅 bun 重跑属实且构成放行阻塞条件（node/electron 结果属 H1 前代码，Phase 0 套件对坏-holder 分支零覆盖，不得以旧运行结果充当新代码验证）。

**⑤ 新发现清单**：
- F-1 / P2：生产锁引擎 log 未接线，全部协议事件静默丢弃，报告 §3 可观测性过度声明。
- F-2 / P2：entry.ts:501 手动触发记账不检查 undefined、无日志，lastFiredAt 静默丢失可致高频调度重复触发。
- F-3 / P3：checkAndFire 孤儿记账分支无 undefined 检查无日志（自愈但不可观测）。
- F-4 / P3：recordFailureStreak 锁忙返回值与成功归零语义塌缩，失败计数永久丢失、auto-pause 可推迟。
- F-5 / P3：REDESIGN.md §4.5/§5.4"穷举三条"与实现六通道漂移（报告已披露，正文未改）。
- F-6 / P3：bun 全量 17 fail 与基线 18"完全同集合"自相矛盾且无留痕，无法独立核对。
- （卫生注记）R1-R6 测试写仓库内 `tests/.tmp` 且不清理；`smoke.ts:155` 冒烟种子直写 crons.json（host 启动前单写者，非生产绕过）。

**⑥ Phase 1B 放行建议**：暂不放行，先完成①H1 后 node/electron 三运行时补跑（含建议新增坏-holder fixture 场景）、②F-1 log 接线、③bun 全量失败清单留痕核对；三者闭环后可放行 Phase 1B。

**⑦ 工作区基线对比**：开工=branch `feat/artifact-market`、HEAD `de848821c1aeeb001e0f96f74d6934c529e48dd7`、staged 0、`status --short -uall` 127 行；结束=逐项完全一致（同 HEAD、同分支、staged 0、127 行且首部条目逐一相同）。审查期间未修改/新增/删除任何仓库文件；bun 测试仅写 `os.tmpdir`（`cron-b1-*`），tsc 为 `--noEmit`；未执行任何会覆写 `tests/lockproto/results/*.json` 的命令；无临时探针残留（未在 %TEMP% 之外落任何文件）。
