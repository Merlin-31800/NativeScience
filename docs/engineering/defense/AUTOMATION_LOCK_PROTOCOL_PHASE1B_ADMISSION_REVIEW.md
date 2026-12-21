> 落盘说明：本文件由调度方（主会话）于 2026-11-05 原样保存自 Pre-PR Reviewer 独立审查的最终输出，内容未作任何改动（审查者按只读纪律未落盘）。

# Phase 1B 最终准入审查报告：H1 三运行时证据独立核验（2026-11-05）

- 审查人：独立 Pre-PR Reviewer（未参与实施）
- 基线：分支 `feat/artifact-market`、HEAD `de848821c1aeeb001e0f96f74d6934c529e48dd7`、staged 0、`git status --short -uall` 141 行（开工=收工，审查全程零仓库写入、零 git 变更命令、未运行任何测试）。

## 变更概述

本轮待审对象为 H1 补测轮（H1_RUNTIME_VERIFICATION_REPORT.md）：在既有 Phase 1A 修复（F-1~F-4/F-6 已闭环、H1 原语修复已落地）基础上，向 `tests/lockproto/runPhase0.mjs` 纯增量追加 H-01/H-02/H-03 三个坏-holder 场景（39→42），补跑 Node 与 Electron 两运行时 Phase 0 全量套件并留痕，Bun 既有 39/39 证据经备份保护未覆盖。生产锁协议代码本轮零改动（pidLockDir.ts mtime 17:05:07 早于本轮全部操作，经精确时间戳核实）。

## 审查范围

- 基线：调度方给定 HEAD `de848821`（分支 `feat/artifact-market`，PR 候选=整个工作区未提交堆叠），经实测核实无歧义。
- 变更风险评级：高——H1 为跨进程互斥原语的删除通道变更（原语本体），且本轮为准入裁决性审查。
- 执行检查域：通用与需求（全量逐项对照）、并发可靠（锁协议清理门控/多进程交错/时间线）、回归兼容（锚定场景集合比对、results 覆盖关系）、测试质量（fixture 真实性/断言强度/红绿性质）。安全权限未展开专项：本轮 diff 无权限面变化（A7/B2/触发锁未被触碰，createLockEngine 生产调用方全仓 grep 仅 cronTools.ts:159 一处）。
- 执行方式：静态逐行 + 证据文件内容/时间戳/字节级比对 + 独立复算（PASS 计数、失败集合 diff、场景 id 集合比对）+ runner/worker/probe/镜像/生产源码五方交叉核对。未运行任何测试、未覆写任何证据文件（保护 results/ 与 .build/*.log）。

## ① 总体结论

**PASS** —— Phase 1A 独立审查提出的全部前置条件（含唯一硬前置 H1 三运行时补测）已闭环，当前代码与证据满足 Phase 1B 准入条件。剩余事项均为 P3 非阻塞顺延项，应列入 Phase 1B 接口评审清单。**本审查不实施 Phase 1B、不宣布授权，最终放行归用户。**

## ② 三运行时证据核验结果

**Node —— 核验通过。**
- `run-h1-node.log`（mtime 18:05:45）与 `results/node.json` 同分钟产出；JSON matrix.runtime 块 `node: v24.16.0`、`execPath: D:\nodejs\node.exe`，与实测 PATH 上 node.exe（v24.16.0）一致。
- 42/42 独立复算成立：日志场景 PASS 行 grep 计数 = 42，`pass: true` 计数 = 42，场景 id 去重列表 = 42 且与套件定义逐一对应（A1~A6/A1b、B1~B9、C1~C7、D1~D8、G1~G7、H-01~03、T14）；日志无 FAIL/SKIP 行、JSON 无 `pass: false`；三组竞态探针 `ok` 合计均 = ROUNDS(50)，`singleWinner: true`；T14 fs-matrix 10 项检查全 ok。runner 存在 electron 缺失时的 SKIPPED 分支，本轮日志无任何 SKIPPED——无被跳过或未执行场景。

**Electron —— 核验通过，非冒充。**
- runner 源码核实：electron 运行时 cmd = `path.join(repo,'node_modules','electron','dist','electron.exe')`、env `ELECTRON_RUN_AS_NODE: '1'`，worker 与 probe 均经此 spawn。该二进制存在（dist/version = 34.5.8，与 package.json 一致）。
- `results/electron.json` matrix.runtime 块为 probe 子进程动态自报（fsSupportProbe 读 `process.version/process.versions.electron/process.execPath`）：`node: v20.19.1`、`electron: "34.5.8"`、`execPath: D:\nexus\node_modules\electron\dist\electron.exe`——Electron 内置 Node 身份自证，普通 Node 测试无法产生此块。
- 42/42 独立复算成立（方法同 Node）；无 FAIL/SKIP。

**Bun —— 核验通过（引用既有证据，未重复执行，符合任务书豁免）。**
- `run-h1-bun.log`（17:05:44，`TOTAL 39/39 PASS`）与 `results/bun.json` 同分钟产出；39 个场景 id 与 H1 前备份 `results-pre-h1-node-electron/bun.json` 的 id 集合逐项一致（diff 判定匹配）——引用的测试集合未被偷换。
- 未被覆盖的硬证据：`cmp` 判定 `results/bun.json` 与备份目录 bun.json **字节级相同**；精确时间戳链条证明 bun 轮跑在 H1 修复之后（pidLockDir.ts 17:05:07.9 → 镜像同步 17:05:08.4 → bun 完成 17:05:44.3）；bun.json runtime 块自报 bun.exe/node v26.3.0，无 H 组场景（符合「bun 不跑 H 场景」声明）。

**证据完整性附加核实**：测试引擎为 `.build/pidLockDir.mjs`（worker/probe import），该镜像与生产 `src/main/automation/lock-primitive/pidLockDir.ts` 经逐函数比对一致（函数名集合 diff 为空；关键函数与默认参数逐一核对）——测试证据代表生产代码语义。三份日志-JSON-场景 id 三方一致，runtime 块非硬编码。

## ③ H-01~H-03 坏-holder fixture 审查结果

**H-01（超龄坏字节 → 迁移清理重建 → 零残留）—— 通过。** fixture 经 worker `fabricate`（真实 fs.writeFileSync，非 mock）写入 `not-json-{{{torn`、`age` 经真实 `utimesSync` 老化 2000ms > recoverMs 1500；路径与实现逐环吻合（E1 parseHolder pid=undefined→to-e2 → E2 aged→holderless → holderlessCleanup → removeUnparseableHolder unlink → rmdir → 重建接管）。终态断言为字节/目录级：snapshot（真实 readdirSync+readFileSync）断言 holder=新 owner 协议字节含 uuid、`entries === ['holder']` 严格相等（零残留）+ ledger replay 无 ALIVE open-held。红绿性质成立：无 H1 时该场景必以 budget-exhausted 失败。

**H-02（新鲜坏字节 → kept + fail-safe false）—— 通过。** 不老化直接 acquire，断言 `reason === 'fresh-dir'` + `st.holder === bad` 字节级原样——反向回归守卫（防误删），与 removeUnparseableHolder 的「目录新鲜不满足门控」行为一致。

**H-03（超龄、pid 为字符串活进程号）—— 通过。** fixture 为合法 JSON 但 `pid: String(process.pid)`（活进程号以字符串写入=非协议产物）；parseHolder 强制 `typeof pid === 'number'` → 判不可解析 → 不走内嵌 pid 判活探针 → 超龄后迁移清理接管；断言 acquire ok + `entries === ['holder']` + ledger clean。该边界与 E1/设计 §7 表行一致。

**锚定测试未弱化 —— 核实成立。** patchH2.mjs 为纯增量插入；B5/D2/D3/B1/D4/B9/G6 全部在套件中且断言完整；pre-h1 备份的 39 个 id 与当前套件基础 39 个 id 集合相同，且这 39 个在 node/electron 42 轮中同样全 PASS。

**「目录超龄 + holder 稳定读失败」未单独建场景的解释 —— 合理，不构成准入缺口。** 该排列在代码上坍缩为「holder 读失败」：E1 的 unreadable 分支在任何清理动作之前即时返回 fail-safe（零破坏面），removeUnparseableHolder 自身 unreadable→kept 为第二道禁删门，目录超龄与否不可达。报告如实声明了该边界及原因。附 P3 加固建议见问题清单 N-1。

## ④ F-1~F-6 历史审查问题闭环情况

| 项 | 判定 | 独立核实证据 |
|---|---|---|
| F-1 生产 log sink | **已闭环** | cronTools.ts:159-166 四级映射闭包在位；全仓生产 `createLockEngine` 调用仅此一处；R7 经生产单例断言 `cron-lock.release-noop` 到达 console.warn；全量日志有 R8/R9 运行期真实发射的 `[cron-lock] cron-lock.holder-alive` 行（非注入 sink） |
| F-2 手动触发记账 | **已闭环** | `recordManualFireAccounting`（3 次×150ms 有界重试）+ entry.ts:502-507 接入 + busy-exhausted→logger.warn；R8 真实持锁进程验证 busy-exhausted/recorded/lastFiredAt 落盘三态 |
| F-3 孤儿记账可观测 | **已闭环** | cronTools.ts:401 `orphanAccounted === undefined → console.error` 在位 |
| F-4 failStreak 可观测 | **已闭环（WARN 层面）** | console.warn 在位、返回形状不变；**counted 根治未做**，如实顺延 Phase 1B 接口评审（非已修复，不得误报） |
| F-6 失败清单独立复算 | **已闭环** | 两份留痕在位；独立复算：日志 `Ran 1339 tests across 160 files`、34 行 `(fail)` = 17 唯一，与清单逐条 diff 仅差时长后缀；cron/registry/lock 相关失败 = 0；「历史基线逐项同集合无法证明」声明如实保留 |
| H1 三运行时 | **已闭环** | 见②；上一轮 delta review 的唯一硬条件逐项满足 |

## ⑤ 问题清单（P0/P1/P2：无）

**本轮新发现：**
- **N-1 / P3**：E1 `holder-unreadable`（读抛错）分支在 Phase 0 套件无直接锚定场景——行为经静态核实为即时 fail-safe 零破坏面（不阻塞）；建议 Phase 1B 顺带补一个 `failIo readFileSync persistent` 打在 E1 相位的场景。
- **N-2 / P3（沿承 G-2，未更正）**：`AUTOMATION_LOCK_PROTOCOL_PHASE1A_GATE_FIX_REPORT.md:33` 仍写「1336 tests」，留痕日志实为 1339——报告转述数字错误未随审查发现更正；证据文件本身成立。

**确认仍开放、必须带入 Phase 1B 接口评审的 P3 顺延项（均为未修复状态，核实无误报）：**
1. **G-1**：`recorded` 返回值含「条目已被并发删除、saveCrons 跳过」情形，口径不严格（cronTools.ts:178 现状核实仍如此）。
2. **G-2**：即 N-2。
3. **G-3**：F-2 阻塞口径 ≤300ms 仅指等待部分（实际约 300ms+I/O ε；cronTools.ts:169 注释口径 ≤450ms）。
4. **G-4**：write 回调抛错时 runNow 以错误收场但 run 已受理（entry.ts dispatch 外层捕获，显式不吞；现实概率低）。
5. **F-4 counted 根治**：需改返回契约，明确顺延 1B 接口评审。
6. **F-5 设计文档漂移（仍在）**：REDESIGN.md :309/:339/:349 仍称 holder 移除通道「穷举仅三条、不存在第四条」，实现为六通道；§7 表 ：489 已含 H 行——正文修订承诺未兑现，审计者按旧文审读会漏掉 H1 通道。

## ⑥ 尚存风险与未验证事项（全部沿承既有披露，非本轮新增）

1. bun 未跑 H-01~03（任务书明确豁免；39 场景不触发 H1 unlink 路径，不构成缺口）。
2. Vitest / Playwright / build 未执行（各轮报告均如实声明，维持未验证状态）。
3. 非 NTFS/网络卷未实测；POSIX 探针未跑（Phase 0 既定边界）。
4. bun-full-p1bgate.log 未记录命令行本身，「bun 全量」属性系日志内容静态推定（置信度高）。
5. 历史 Phase 0 前基线失败清单未留痕，「与历史基线同集合」不可证明（报告已如实声明并停止引用该比较）。
6. results JSON 的 runtime 身份由 runner 子进程自报（已核实为动态读取、日志-JSON-源码三方交叉一致）；如需更强证据可在 1B 轮补一次带 `node --version`/`electron --version` 的独立留痕，非必需。

## ⑦ Phase 1B 准入条件判定

**满足。** Phase 1A 审查（CONDITIONAL PASS）所列三项放行前置：①H1 后 node/electron 三运行时补跑（含坏-holder fixture 建议）——已闭环（本轮 42/42×2，含 H 组三场景）；②F-1 log 接线——已闭环；③bun 全量失败清单留痕核对——已闭环。G-1~G-4/F-4 counted/F-5 文档均为非阻塞顺延项，**构成 Phase 1B 开工前的接口评审事项清单（⑤节 6 条），应在 1B 接口设计时逐项处置**，不构成准入阻塞。无最小必要阻塞项。

## ⑧ 报告落盘说明

只读纪律不允许写入仓库文件。全文见本回复，由调度方代存至 `D:\nexus\docs\engineering\defense\AUTOMATION_LOCK_PROTOCOL_PHASE1B_ADMISSION_REVIEW.md`。

## ⑨ 审查前后 Git 状态对比

branch/HEAD/staged/stash 全部一致，porcelain -uall 开工 141 行 = 收工 141 行；审查全程零仓库写入、零 git 变更命令、未运行任何测试。
