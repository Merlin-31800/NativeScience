> 落盘说明：本文件由调度方（主会话）于 2026-11-05 原样保存自 Pre-PR Reviewer 定向复审的最终输出，内容未作任何改动（审查者按其只读纪律未落盘）。

# Nexus Automation Lock Protocol — Phase 0 GATE 修复定向独立复审报告

> **落盘说明**：任务授权的唯一落盘文件 `docs/engineering/defense/AUTOMATION_LOCK_PROTOCOL_GATE_FIX_DELTA_REVIEW.md` **未写入**——本审查角色的机制约束为不写报告类文件（无写入工具，且只读为行为纪律），按任务预案在最终回复给出全文，由调度方代存至上述路径。

## 变更概述

本轮修复针对上轮独立审查（CONDITIONAL PASS）判定的 GATE 段两处所有权出口缺陷：P2-1 将 `gateC1OwnSession` 改为经 `tryIo` 有界重试、绝不抛出，失败时以 WARN `cron-lock.session-residue` 声明并以 `pass-session-residue` 交付 token；P2-2 新增 `gateVerifiedCleanup`，对 GATE 读失败分支以 stat 同体确认（holder vs 本 session staged 的 ino/dev）判定归属后收口为 `fail-cleaned`/`fail-residue`/`gone`/`not-ours` 四态；组合入口另加 try/catch 兜底返回 `gate-error`；mintToken 收缩模块级导出；新增 G1-G7 测试与三处 runner/worker 基建修正；设计文档补 v2.1b 横幅与 §4.6 两事件。我独立核实的测试证据：三运行时 results JSON 各 39/39 全绿（G1-G7 全过、竞态探针三组 singleWinner=true）、`run-gatefix.log` ALL PASS、typecheck:node 0 错误亲测复现。

## 审查范围

- **基线**：分支 `feat/artifact-market`、HEAD `de848821c1aeeb001e0f96f74d6934c529e48dd7`、staged 0、`git status --short -uall` 117 行——与调度方所给开工基线逐项一致，亲自重测核实。模块与测试均为 untracked，无法 git diff，修复以「上轮报告记录缺陷行号 ↔ 当前源码」对照 + 产物语义比对核实。
- **风险评级：高**。依据：跨进程互斥/所有权生命周期语义与无人值守调度路径（触发锁未来接入点）。
- **检查域**（触发条件全命中，全量深度）：通用与需求域（需求逐字对照 + 范围无越界）；并发可靠域（P2-1/P2-2 逐出口交错推演 + 独立运行时探针复验）；回归兼容域（实现 ↔ v2.1b 设计逐项对照、不变量回归）；测试质量域（G1-G7 证据类型、断言强度、共享错误假设、注入边界）；安全域以令牌能力面/导出面/生产隔离形式覆盖（无权限面变更，未独立展开安全检查单）。
- **证据方法**：results JSON + `run-gatefix.log` + esbuild 产物（`.build/pidLockDir.mjs`）↔ TS 源码语义比对 + 文件时间线核实（TS 16:05:44.602 → 产物 16:05:45.111 → worker 16:21:48 → runner 16:23:40 → results 16:23:58-16:24:21，最终全量运行晚于全部代码，结果即当前代码）+ **五个自写探针在 %TEMP% 对真实产物独立复验**（已自清理，仓库零写入）。未重跑全量套件（避免覆写 results，符合任务约束）。

## 问题清单

### N-1 session 清理失败在部分 GATE 出口分支不发 session-residue 事件，且 'cleaned' 判定可含未清 session（观测口径缺口）

1. **标题**：GATE fail 侧分支的 session 残留未被 §4.6 事件如实报告；`cleaned=true` 口径与 helper 注释不符。
2. **严重度**：P3（仅观测准确性，不涉所有权与互斥；残留均有 C3 老化回收路径）。
3. **位置**：`src/main/automation/lock-primitive/pidLockDir.ts:345`（uuid 不匹配分支调用 `gateC1OwnSession` 后忽略返回值）；`:373/:376/:384/:389/:394`（`gateVerifiedCleanup` 内 5 处调用，前 4 处忽略返回值，`:394` 的 `const session =` 赋值后未使用）。
4. **触发条件**：GATE 走 fail/fail-cleaned 路径的同时 `gateC1OwnSession` 恰好 `'failed'`（需 readFileSync 失败注入 + rmSync 持续失败两个注入叠加，现实介质故障族窄路径）。
5. **预期 vs 实际**：预期按 §4.6 表（`session-residue` 事件覆盖「GATE/RL4 己方 session 清理失败」）发 WARN；实际仅在 uuid 匹配分支（`:336-340`）发，fail 侧各分支只发通用 `gate-fail`，且 `'cleaned'` 判定在 session 清理失败时仍返回，gate 的 WARN 字段 `cleaned=true` 与 `gateVerifiedCleanup` 注释「cleaned=已卸载+session 已清」不符。
6. **影响范围**：日志/事件消费者对盘面状态的理解偏差；盘面实际安全（holder 已卸载或未触碰，session 残留可被后续进程 C3 回收——探针 A2 独立证实回收收敛）。
7. **源码证据**：`:345` `gateC1OwnSession(ctx.lockPath, ctx.uuid)`（返回值丢弃）；`:394-396` `const session = gateC1OwnSession(...); if (!u.ok && ...) return 'residue'; return 'cleaned'`。
8. **复现/验证方式**：静态推演 + 探针（`%TEMP%` probeB 变体未触发该叠加，属构造性窄路径；未运行时复现该复合分支，置信度中高）。
9. **判断依据**：审查者补充推断（语义层级③）——设计 v2.1b §4.6 表的字面覆盖范围 vs 实现分支覆盖面；不构成需求未实现。
10. **是否阻止 Phase 1 / 最小修复**：不阻止。建议 fail 侧分支检查返回值补发 `session-residue`，`:394` 返回值纳入 `'cleaned'` 判定（或在注释中收窄 cleaned 语义为「holder 已卸载」）。

### N-2 模块头注释 C4「holder 调用点仅三处」已过期

1. **标题**：源码头部 C4 通道穷举注释与实际 holder 变更点数不符。
2. **严重度**：P3（源内文档漂移；设计文档 v2.1b 已如实披露新通道，实现行为无偏差）。
3. **位置**：`pidLockDir.ts:16-17`。
4. **触发条件**：无需触发（静态文档问题）。
5. **预期 vs 实际**：注释称「holder 的 unlink/rename 调用点仅存在于 RL3 / R1 / E2 文件残留迁移三处」；实际 `holderPath` 的 unlink/rename 现有四处：`:393`（gateVerifiedCleanup，同体确认门控，本轮新增）、`:458`（R1）、`:661`/`:683`（RL3）；另有 `:731` releaseLegacyForMigration（pid 归属门控）。
6. **影响范围**：后续维护者对 C4 穷举边界的理解；无运行时影响。
7. **源码证据**：grep 全部 holderPath unlink/rename 调用点（见上）。
8. **复现/验证方式**：静态 grep。
9. **判断依据**：技术必要条件（语义层级②：注释作为不变量声明必须与代码一致）。
10. **是否阻止 Phase 1 / 最小修复**：不阻止。注释补记第四处（gateVerifiedCleanup，stat 同体确认门控）与迁移方法一处。

### N-3 GATE_FIX_REPORT 工作区记账与实测不符，patchmem.mjs 超出报告自述修改清单口径

1. **标题**：修复报告 porcelain 记数与文件清单不准确。
2. **严重度**：P3（报告准确性，非代码缺陷）。
3. **位置**：`AUTOMATION_LOCK_PROTOCOL_PHASE0_GATE_FIX_REPORT.md` §11；`tests/lockproto/.build/patchmem.mjs`（mtime 16:26:59，晚于报告 16:26:09 与最后一轮运行）。
4. **触发条件**：无需触发。
5. **预期 vs 实际**：报告记「porcelain 115 行（+报告 +3 补丁/调试脚本 +2 运行日志）」；实测：`*.log` 与 `.tmp/` 被 `.gitignore` 忽略不入 porcelain（运行日志共 5 个不可见），实际本轮 porcelain 增量 = 报告 + 6 个 `.build` 脚本（patchG/patchG2/g3dbg/g3dbg3/rw.txt/patchmem）= +7，110→117。且 `patchmem.mjs` 向仓库外用户级 agent 记忆目录（`C:/Users/Administrator/.zcode/cli/memories/...`）写入——非仓库状态、不影响工作区，但超出报告 §10「修改文件清单」的自述口径。
6. **影响范围**：审计链可信度；仓库状态本身零风险（117 行增量全部可归属，无身份不明改动）。
7. **源码证据**：`.gitignore`（`*.log`/`.tmp/`）；当前 `git status` 117 行逐文件归属核对。
8. **复现/验证方式**：`git status --short -uall | wc -l` + `.build` 目录 mtime 列表。
9. **判断依据**：需求原文（工作区逐项对比要求，语义层级①）。
10. **是否阻止 Phase 1 / 最小修复**：不阻止。报告 §11 数值更正即可；建议后续轮次把仓库外写入也纳入披露。

**观察项（非缺陷）**：G1 断言口径自 patchG2 初版（「WARN session-residue logged」）修订为最终版（「无残留事件——once 失败被 IO_RETRY 吸收」），最终语义正确且与最终 runner（16:23:40）一致，先于最终全量运行（16:23:58+），无「报告引用的测试与实际运行版本不一致」问题。

## 重点审查结论（任务 §三 逐项）

**F1（P2-1 所有权交付）——已关闭，逐项核实：**
① 清理失败后 `gate()` 返回 `pass-session-residue`，acquire 于 `:572` 交付 token（探针 A1/A2 独立复现：persistent EPERM 下 ok=true + WARN，非仅确认 tryIo 被调用）；② token.uuid = ctx.uuid，holder 由 P2 写入本 uuid/P2 内容并经 GATE 内容复验 uuid 相等，session/holder/uuid 三者一致（探针 uuid-match=true、pid-ours=true）；③ release RL4 对同路径复清，失败则 rmdir→ENOTEMPTY→`enotempty-gc` 诚实上报（探针 A3/A4 + G3）；④ 恢复链 C3 具备回收条件：他人获取者经 `holderlessCleanup→gateC3OthersSession` 按超龄删除（探针 A3：无注入引擎老化后 tries=2 接管成功、终态 dir removed，与 G3 真实多进程交接互证）；⑤ token 已交付但 holder 被他人替换的路径**不存在**——GATE 内容分支 uuid 相等要求 holder 字节含本 uuid，他人替换必先 unlink/R1 移名，替换后 GATE 读到他人 uuid → fail 分支不交付；期间他人无法发布：本 session 新鲜（< recoverMs）时 C3 豁免 → 他人 R3 rmdir ENOTEMPTY → E2 fresh-dir 阻断（完整交错推演，见下方 F2-③）；⑥ 重试耗尽残留均有报告：uuid 匹配分支 WARN session-residue；fail 侧分支的漏报即 N-1（P3）；⑦ WARN 准确性：匹配分支准确，fail 侧见 N-1。

**F2（P2-2 inode 同体清理）——已关闭，对抗构造全部落安全侧：**
① 同体足以证明所有权：P3 link 成功 ⇒ holder 与本 staged 共享 inode；协议内他方只能 link **自己** session 的 staged（不同 inode），不知他人 uuid/路径；同 inode ⟹ 发布者是本次 acquire（文件写权限攻击者在 §5.4 威胁边界外，非新增暴露）。② stat 窗口：read 失败→stat(holder) 之间他人发布新 holder → ino 不等 → not-ours 禁删；stat(holder)→unlink 之间 holder 被移名 → unlink ENOENT → cleaned（不删任何在位物）；他人要在该窗**替换** holder 须先 unlink 我方 holder，而其发布链被「我方新鲜 session：C3 豁免→rmdir ENOTEMPTY→fresh-dir」三重阻断，唯一绕过 = 我方进程停滞 ≥ recoverMs（声明族），此时 session 已被 C3 连同 staged 删除 → staged-ENOENT → not-ours 禁删（探针 E 证实同体证据失效时保守禁删方向）。③ rename/unlink/替换三构造：G7（移名产物 reaping 保留）、G6（他人 holder 字节原样、仅清己方 session）、探针 D 独立复现同结果；无误删路径。④ 清理操作仅 `unlink(holderPath)`（同体门控）+ `gateC1OwnSession(.session.<本uuid>)` 按名绑定，无模式匹配删 holder。⑤ 两终态真实成立：探针 B（fail-cleaned：holder=null、entries=[]、仅 WARN）+ 探针 C（fail-residue：幻影 uuid=本次 uuid、pid=本进程、ERROR gate-residue + WARN residue:true）独立复现；G5 另以真实多进程证自愈边界（W1 活→holder-alive 阻断，kill→接管收敛）。⑥ 他方对象零变化：G6/G7 字节级断言。⑦ `gateVerifiedCleanup` 全分支内部不抛（statSync 包裹、tryIo 不抛、gateC1OwnSession 不抛），组合入口 catch 为近不可达 belt，触发时经同体确认收口后返回 `gate-error`，无无主出口。

**F3（所有权出口穷举）——逐行独立完成（未引用实施报告结论）**：created 分支 12 个出口 = p1 continue（无残留）/p1 error（无）/p2 continue（空 session，C3 可回收）/p2 error（session+半写 staged，C3）/p3 continue（session+staged，C3）/p3 error（同前）/gate pass→token（RL 义务）/gate pass-session-residue→token+WARN（残留 RL4/C3）/gate fail-cleaned→gate-fail（零残留，N-1 口径缺口）/gate fail-residue→gate-fail（幻影归属己方，ERROR+WARN，自愈=进程退出）/gate fail→gate-fail（他人 holder 不触碰或 holder gone，session 尽力清）/gate throw→belt→gate-error（收口）。EVALUATE/E2 分支出口（self/alive/unreadable/fresh/stat-error/budget-exhausted/r1-error）逐一核对：无 holder 发布、无未声明残留。`gateC1OwnSession` 现经 tryIo 全路径不抛，acquire 契约恢复为「恒返回 AcquireResult」（唯一例外 = 调用方自供 log 抛错，契约外）。

**F4（测试真实性）**：G1-G3 注入位于 worker 对真实 fs 的包装边界（fn+matchPath 命中单原语，once/persistent 两模式），断言为目录终态（entries 集 + holder 字节 + uuid 精确相等）+ release 返回 + ledger 重放；G3/G4/G5 含真实第二进程交接与 SIGKILL 自愈实证；**能区分错误实现**——G1-G3 对旧代码（gateC1OwnSession throw）必然场景级失败，G4 对旧代码（读失败直返 fail 留幻影）holder=null 断言必红，G6/G7 对旧代码（不清 session）entries 断言必红。无测试↔实现共享错误假设（同体确认用真实 statSync，未注入）。**G6 如实保持注入式等价定位**：夹具由 runner 直接 unlink+writeFile 构造他人新 inode（非协议 link 发布、非自然交错），场景注释与修复报告均标注「夹具/模拟」，未宣称自然复现——该分支代码仅比较 ino/dev，注入写与协议 link 发布在被审分支上观测量等价，等价覆盖成立。

**F5（协议不变量）——未被破坏**：tryCreate/p1/p2/p3 与 GATE 必选位置逐行同旧版（行号位移、逻辑不变）；RV/RV2/RS1/RS2/RS3/R2/R3/H1/H2 与上轮审查记录的语义逐项一致；C1b/C2/C3 门未动；C1a 语义收窄为不抛（修复本身）；RL0-RL4、retry budget、fsSupportProbe 未动；mintToken 模块级导出已移除（产物 export 块亲验仅 8 个名字），威胁模型（文件读权限者可伪造 token）不变。

**F6（Phase 0 隔离）——成立**：`src/bin/scripts` 全文 grep `automation/lock-primitive|pidLockDir` 零命中；`out/{main,preload,renderer}` grep 协议事件串零命中；cronTools.ts/entry.ts 的未提交 diff 命中的是 B1 修复轮旧式 `acquirePidLockDir/takeoverPidLockDir`（存量改动，先于本轮，上轮 109/110 行基线已含），**不含**新模块任何引用；`cronRuns.ts` 同前；未发现 Phase 1 授权范围扩大。

## 待验证事项

1. 我未亲跑 117 项全量套件（避免覆写 results）——已以 results JSON + run-gatefix.log + 产物↔源码时间线/语义比对 + 5 个独立探针交叉弥补；若需消除该残余，调度方可自行重跑（命令副作用仅为覆写 `tests/lockproto/results/*.json` 与 `.tmp/`）。
2. N-1 的复合触发（读失败+rmSync 持续失败叠加）为静态推演 + 同族探针推断，未做双注入运行时复现（G 套件无该组合场景）；不影响其 P3 定级。
3. POSIX/exFAT/网络卷仍未实测——上轮已声明的范围外项，fsSupportProbe fail-closed 为唯一防线（Phase 1 接入义务，非本轮对象）。

## 结论

**PASS（定向复审通过）**。① 基线明确；② 六个重点审查面全部执行完毕无中途放弃；③ 无 P0/P1，两个 P2 修复经源码逐行交错推演 + 独立探针运行时复验关闭；④ 无未解决 P0/P1（3 项 P3 附带列出，均不阻塞）；⑤ 无影响结论的重大待验证事项。上一轮三道前置全部核实关闭：P2-1 修复+G1-G3、P2-2 修复+G4-G7+v2.1b 设计文本改写、P3-6 三项披露（v2.1b 横幅六项 + §4.6 两事件在 REDESIGN.md:7/330-331 亲验）。

---

### 交付六问

1. **最终裁定**：PASS（定向复审通过；非 CONDITIONAL——上轮三前置已全部真实关闭）。
2. **报告文件**：未落盘（本角色机制禁止写报告文件），全文见上，请调度方代存至 `D:\nexus\docs\engineering\defense\AUTOMATION_LOCK_PROTOCOL_GATE_FIX_DELTA_REVIEW.md`。
3. **P2-1/P2-2**：P2-1 **已真实关闭**（gateC1OwnSession 全路径不抛 + token 在清理失败下正确交付 + WARN 如实 + release/C3 双回收路径探针实证）；P2-2 **已真实关闭**（stat 同体确认四态收口，fail-cleaned/fail-residue 终态与他方对象零变化均独立复现，禁删保守方向经对抗探针证实）。
4. **新发现清单**：N-1 / P3 / GATE fail 侧分支 session 残留漏发 session-residue 事件且 'cleaned' 口径可含未清 session（仅观测缺口）；N-2 / P3 / 源内 C4 注释「holder 调用点仅三处」过期（gateVerifiedCleanup :393 第四处未记）；N-3 / P3 / 修复报告 porcelain 记数 115 与实测 117 不符、patchmem.mjs 仓库外写入超出报告修改清单口径。无 P0/P1/P2。
5. **Phase 1 生产接入**：技术上允许进入 Phase 1（上轮三前置全部关闭）；按协议本次审查到此停止，最终准入授权归用户。遗留 P3（N-1/N-2/N-3 及上轮 P3-3/P3-5 引擎导出面收缩）建议随 Phase 1 接口评审顺带处理，均不阻塞。
6. **工作区基线对比**：开工=结束——分支 `feat/artifact-market`、HEAD `de848821c1aeeb001e0f96f74d6934c529e48dd7`、staged 0、`git status --short -uall` 117 行（19 M + 98 untracked），逐项一致；本审查仓库写入字节数 = 0，全部探针位于 `%TEMP%/lockreview-delta` 且已自清理，未执行任何 git 写操作、未清理工作区、未进入 Phase 1。

**停止声明**：本复审未修改任何源码/测试/配置/文档，未修复所列 P3，未 commit/push。等待用户授权。
