# Phase 0 GATE 缺陷修复报告（P2-1 / P2-2 + P3 文档收尾，2026-11-05）

> 对象：独立审查 `AUTOMATION_LOCK_PROTOCOL_PHASE0_INDEPENDENT_REVIEW.md`（CONDITIONAL PASS）的 P2-1/P2-2 修复 + P3 披露收尾。基线：分支 `feat/artifact-market`、HEAD `de848821c1aeeb001e0f96f74d6934c529e48dd7`（全程未变）、开工 porcelain `-uall` 110 行、0 staged。**未进入 Phase 1、未接入生产调用点、未 commit/push、不宣布锁系统 PASS。**

## 1. 开工前核查

- P2-1/P2-2 在当前源码**均仍成立**（独立复核：`gateC1OwnSession`:209 `throw err`；`gate()`:333-335 读失败子分支直接返回 fail 不收口），与审查报告行号一致，无源码漂移。
- 工作区 110 行 = Phase 0 遗留基线 + 审查报告，无无法区分归属的用户修改。

## 2. P2-1 根因与修复（GATE session 清理异常 → acquire 抛出 → 幻影 holder）

- **根因**：`gateC1OwnSession` 对非 ENOENT 错误 `throw`（旧 :209），GATE 在 holder 已发布后调用它，EPERM/EBUSY 异常冲出 acquire → 无 token、无日志、无人负责的活 holder。
- **修复**（pidLockDir.ts `gateC1OwnSession`）：改走 `tryIo` 有界重试（与协议 IO_RETRY 同款），仍败返回 `'failed'` **绝不抛出**；`gate()` 收到 failed → 记 **WARN `cron-lock.session-residue`** → 返回 `'pass-session-residue'` → acquire **正常交付 token**（所有权完整；session 残留语义=RL4 复清或恢复链 C3 老化回收，两者均为既有协议路径）。清理目标绑定本次 uuid 私有路径（`.session.<uuid>`），非模式匹配。
- **控制流审计**（holder 发布后出口穷举）：P3 成功后仅 GATE 一个出口段；gate 现为全分支不抛出（见 P2-2）；组合入口对 gate 另加 try/catch 兜底（意外异常经同体确认收口 `gateVerifiedCleanup` 后返回 `gate-error`）——**不存在 acquire 报错/无 token 且遗留无主活 holder 的状态**。

## 3. P2-2 根因与修复（GATE 读失败分支遗留己方活 holder）

- **根因**：GATE 读 holder 失败（ENOENT/持续不可读）时按设计文本「未发布成功，无可释放物」直接 fail——但此刻本次 acquire **已经 link 发布了 holder**，声明为假。
- **修复**（新增 `gateVerifiedCleanup` helper + `gate()` 读失败分支重写）：身份判定采用 **stat 同体确认**（holder 与本 session 的 `holder.staged` 同 inode/dev——P3 link 成功即同体，RS2 先例，不依赖内容可读）：
  - 同体成立 → 卸载己方 holder（RL3 同款对己卸载）+ C1a 清 session → `fail-cleaned`（盘面零残留）；
  - 卸载失败 → **ERROR `cron-lock.gate-residue`** + `fail-residue`（幻影 holder 如实声明，自愈边界=本进程退出，§10-4 同族）；
  - holder 已被移名（stat ENOENT，如竞态恢复者 R1）→ `gone` → fail（无可释放物成立），己方 session 尽力清理；
  - staged 缺失/ino 不等/统计异常 → **禁删**（C2「不可读即删禁止」同款安全取舍——他人 holder 可能）→ fail，己方 session 尽力清理。
- **对 uuid 明文不匹配分支**（读成功但 uuid ≠ 己方）：他人 holder 不触碰 + 己方 session 尽力清理（补上了原实现遗漏的 C1a）。
- 未修改 mkdir/link 仲裁、PUBLISH、RV/RV2/RESTORE、C1-C4 门整体、RL0-RL4、retry budget 策略（§5.1 边界遵守；新增两个 WARN/ERROR 事件入 §4.6 表）。

## 4. 新增测试（G1-G7，全部含 §5.2 终态断言）

| 场景 | 覆盖 | 证据类型 |
|---|---|---|
| G1 | GATE 清理单次 EPERM → IO_RETRY 吸收 → token 交付 + 无残留事件 + release 复清 dir removed | 故障注入等价覆盖（真实 FS 边界注入，非 mock 返回值） |
| G2 | EBUSY 单次同款 | 同上 |
| G3 | persistent EPERM → token 交付 + WARN session-residue + session 残留如实存在 + release enotempty-gc + **真实多进程** W2 老化后 C3 清残留接管 → dir removed | 故障注入 + 真实多进程 |
| G4 | 读失败+同体成立 → fail-cleaned：holder 卸载、entries 零残留、WARN gate-fail、后续进程（真实多进程）正常 acquire/release | 故障注入 + 真实多进程 |
| G5 | 读失败+卸载持续失败 → fail-residue：ERROR gate-residue、幻影 holder 归属=本次 uuid、W1 存活阻断他人（holder-alive）、W1 退出后接管（自愈边界实证） | 故障注入 + 真实多进程 |
| G6 | 读失败+**同体不成立**（夹具=unlink 我方 holder 后以新 inode 写入他人字节，模拟协议可达的「他人发布」）→ fail 禁删、他人 holder 字节原样、他人对象零变化 | 故障注入等价覆盖 |
| G7 | holder 被移名（模拟竞态 R1）→ fail-cleaned、移名产物未被误删、session 清理、发布名空缺如实 | 故障注入等价覆盖 |

测试基建修正（随本轮）：worker 注入规格改数组（G5 需同时注入读+卸载）；waitFile 支持相对 ws 路径（场景 JSON 传绝对 Windows 路径会被 bun argv 反斜杠转义破坏参数边界——G3/G7 复现过）；runner `done` 绑 `close` 而非 `exit`（Windows 管道尾部 data 事件竞态）；`--one` 模式补场景目录清场。

## 5. 三运行时验证（本轮实际执行）

`bun tests/lockproto/runPhase0.mjs bun,node,electron` → **bun v26.3.0：39/39、node v24.16.0：39/39、Electron 内置 Node v20.19.1（electron 34.5.8，ELECTRON_RUN_AS_NODE=1）：39/39，ALL PASS**（32 既有场景回归 + 7 新增 G 场景；竞态探针 50 轮×3 组×3 运行时全 singleWinner）。日志 `tests/lockproto/.build/run-gatefix.log`，逐场景结果 `tests/lockproto/results/*.json`。

## 6. 检查结果

- typecheck（tsconfig.node.json）：**0 错误**。
- 生产引用：`grep -rl "automation/lock-primitive"` 于 src/bin/scripts（排除模块自身）= **空**。
- 构建产物：`out/`（main/preload/renderer）grep 协议事件字符串 = **空**，模块未进入生产 bundle。
- 隔离边界：`tests/lockproto/` 文件均为非 `.test.` 命名，bun test 主门禁不扫描（本轮主门禁失败集与 Phase 0 前基线同集，均为存量环境性）。

## 7. P3 文档修订清单

REDESIGN.md：横幅新增 **v2.1b** 块（GATE 修复语义 + 六项披露：自然 EEXIST 证据边界/垃圾残留族含 holder/50 轮如实/1500ms 裕量证据边界/RL3 确认读非阻塞风险/mintToken 收缩）+ §4.6 表新增 session-residue/gate-residue 两事件。V2_1_REVISION_REPORT.md：横幅加 v2.1b 指针（§1-§11 不受影响）。PHASE0_REPORT.md：附录补 D-8（GATE 修复后行为差异指针）。

## 8. 设计↔实现偏离（增量）

- GATE 出口语义较 v2.1 原文扩展（pass-session-residue/fail-cleaned/fail-residue）——属 P2 修复必需，已回写设计横幅；未触碰协议核心不变量（§5.1 清单逐项未动）。
- P3-5 RL3 确认读：核实成立（µs 窗并发复原可致误报 release-failed；不删对象、token 已消费、无安全影响），标记已知非阻塞风险，未改 release 协议。
- P3-6 mintToken：模块级 export 已移除（无行为变化；worker 仅经 engine.mintToken，grep 实证）。

## 9. 未解决风险

继承 Phase 0 报告 §9 全部五项（判活两向/µs 窗/FS 经验性/非 NTFS 未实测/混合版本），另加：垃圾 holder 永久阻断（G5 残留变体的自然恢复边界=进程退出，人工干预兜底）、RL3 确认读误报（非阻塞，§7-⑤）。

## 10. 修改文件清单

`src/main/automation/lock-primitive/pidLockDir.ts`（修复+导出收缩+两事件）；`tests/lockproto/worker.mjs`（注入数组+相对路径）；`tests/lockproto/runPhase0.mjs`（G1-G7+runner 三处竞态修复）；上述三份文档；本报告。**未触碰** cronTools/entry/cronRuns/生产调用点/其他业务。

## 11. 结束工作区状态

branch `feat/artifact-market`、HEAD `de84882` 未变、0 staged、porcelain `-uall` 115 行（开工 110 + 本轮新增：本报告 + 3 个补丁/调试脚本 + 2 个运行日志，均位于授权目录内）。逐项与开工对照：既有 modified/untracked 未触碰，无 git 写操作。

**P2-1：已关闭（实测）。P2-2：已关闭（实测）。等待独立 Pre-PR Reviewer 定向复审。**
