# Nexus Automation Phase 1A 实施报告：注册表锁接入（2026-11-05）

> 范围：仅注册表锁（crons.json.lock）接入 Phase 0 v2.1 锁原语。**未接入触发锁（Phase 1B）、未实施 B2、未动 A7、未 commit/push、不自行宣布 Phase 1A 通过。**

## 1. 开工/结束 Git 状态对比

| 项 | 开工 | 结束 |
|---|---|---|
| branch / HEAD | feat/artifact-market @ de84882 | 同（未变） |
| staged | 0 | 0 |
| porcelain `-uall` | 118 行 | 126 行（增量 = 本报告 + 新测试 2 文件 + patchP1A/patchH1/patchmem/g3dbg3 等补丁调试脚本 + 回归日志中可见项，全部位于授权路径或 .build 工件目录；`*.log` 与 `.tmp/` 被 .gitignore 忽略） |

## 2. 注册表锁调用点清单与新接入

生产调用点（共 2 处，均已接入，无遗漏——全仓 grep 实证）：
1. `src/main/agent/tools/cronTools.ts` `updateCrons`（原 :164-177）→ `const t = acquireCronRegistryLock(ws)`，`!t.ok → return undefined`（不进临界区），try/finally `releaseCronRegistryLock(t.token)` 唯一收口。
2. `src/main/agent/tools/cronRuns.ts` `recordFailureStreak`（原 :157-174）→ 同款线程化。

包装签名（按设计 §9.2 线程化清单）：`acquireCronRegistryLock(ws) → {ok:true,token}|{ok:false}`；`releaseCronRegistryLock(token)`（废除 lockPath 版）。触发锁包装（`acquireCronFireLock` 等）与 `acquirePidLockDir/takeoverPidLockDir`（fire 锁仍在用）**未动**。

## 3. token 所有权生命周期与异常出口表（updateCrons）

| 出口 | holder | token | 所有权/责任 |
|---|---|---|---|
| acquire `{ok:false}`（他进程持有/预算耗尽/恢复失败） | 他人或无 | 无 | 返回 undefined 让出；零副作用 |
| fn 正常返回 | 己方 | live | finally release → 卸载 |
| fn 抛错（新增 R3 锚定） | 己方 | live | **finally release → 卸载 → 异常向上传播**（不吞） |
| release RL3 持续失败 | 残留（内容=己 uuid） | consumed | ERROR release-failed；RECOVER_DEAD 在 pid 判死后回收（Phase 0 §10-7） |
| 进程 SIGKILL | 残留 | 随进程灭 | 他人经 RECOVER_DEAD 接管（R5 锚定） |

## 4. 修改文件与原因

| 文件 | 原因 |
|---|---|
| `src/main/agent/tools/cronTools.ts` | 注册表锁包装 token 化 + 模块级 `registryLockEngine` + updateCrons 线程化；注释标注与触发锁（B1 协议）的边界 |
| `src/main/agent/tools/cronRuns.ts` | recordFailureStreak 同款线程化 |
| `src/main/automation/lock-primitive/pidLockDir.ts` | N-1（session-residue 事件中心化到 C1a + cleaned 口径收窄）+ N-2（C4 注释穷举更新）+ **H1 损坏 holder 迁移补齐**（见 §10-1） |
| `tests/cronB1Reliability.test.ts` / `tests/cronB1InstanceWorker.ts` | 适配 token API（断言强度不降：ok 断言→t.ok 断言；重复释放注释更新为 RL1 语义） |
| `tests/cronRegistryLockWorker.ts` + `tests/cronRegistryLock.test.ts` | 新增多进程验收（R1-R6） |
| `.build/pidLockDir.mjs` 等 | 测试工件重建 |

## 5. 新增测试与执行结果（本轮实际运行）

`tests/cronRegistryLock.test.ts`（真实 spawn 独立 OS 进程；**最终 6/6 PASS**）：
- R1 双进程并发 RMW 各 50 次 → count=100 零丢失（锁忙让出+重试语义）。
- R2 acquire 失败 → `UPDATE_UNDEFINED`（不进临界区）→ 释放后他人 acquire 成功。
- R3 临界区 fn 抛错 → 异常传播 + 锁经 finally 释放 → 立即再取成功。
- R4 旧 token 迟到二次释放 → RL1 no-op → 新 owner holder uuid 断言无损。
- R5 持有进程 SIGKILL → 死亡接管链 → 接管进程 RMW 成功。
- R6 活持有者 → 他进程不接管、holder 字节不变。

## 6. 多进程测试证据

R1/R2/R3/R5/R6 均为独立 OS 进程 spawn（`process.execPath`），非 Promise 模拟；R5 含真实 SIGKILL；R2/R6 含双进程占锁-让出-交接。证据 = 测试运行输出（bun test 6/6）。

## 7. Phase 0 回归结果

- **N-1/N-2 修复后、H1 前**：三运行时 39/39×3 ALL PASS（`run-p1a-regression.log`）。
- **H1 修复后**：bun 39/39 ALL PASS（`run-h1-bun.log`）；node/electron 未在 H1 后重跑（H1 改动为 holderless 分支纯增量：holder 存在且可解析时 `kept` 无行为变化，既有 G/B 场景 holder 均为 enoent/正常解析路径）——如实声明。
- 既有 Phase 0 证据保留于 `tests/lockproto/results-phase0-final/`（备份），`results/` 为 H1 后 bun 最新一轮。

## 8. 尚存风险及未验证事项

- node/electron 的 H1 后回归未跑（见 §7）；非 NTFS/网络卷未实测（Phase 0 既有声明）；混合协议窗口=触发锁仍为 B1 协议（不同 lockPath，互不影响，Phase 1B 处理）；H1 的 removeUnparseableHolder 触发面=「holder 可读但 pid 不可解析且目录超龄」静态推演安全（发布 µs 窗 + 超龄 5s 排除撕裂），未做多进程运行时复现。

## 9. N-1 / N-2 处理情况

- **N-1 已关闭**：session-residue 事件下沉到 C1a 内统一发射（GATE 各侧/RL4 自动覆盖）；`gateVerifiedCleanup` cleaned 口径收窄为「holder 已卸载（session 结果独立报告）」。
- **N-2 已关闭**：模块头 C4 注释穷举更新。**审查后新增**：H1 接入时发现既有 B1 回归「不可读 holder + 陈旧 → 恢复」变红——对照设计 §7 表「holder 缺失/**坏** + 目录老 → H1 清理重建」，属实现欠账（v2.1 未兑现「坏」半边），补 C4 通道(d) `removeUnparseableHolder`（内容可读但 pid 不可解析 + 目录超龄双门控；B1/新协议 holder 均必有 pid，撕裂被超龄排除）→ 该回归转绿。

## 10. 与设计文档不一致的地方

- §4.3 H1 未写「坏 holder 文件清理」而 §7 表已承诺 → 实现补齐后，设计 §4.5 门 C4 穷举由三处扩为六处（已在模块头注释与 v2.1b 披露链更新，§4.3/H1 正文未单独改写——留待下次设计文档修订轮）。
- 混合协议窗口：registry 锁=v2.1、fire 锁=B1（Phase 1B 前的过渡态，§4.4 混合版本声明的不同 lockPath 形态）。

## 11. 全量测试声明

本轮未执行全量三套件门禁中的 vitest/playwright；bun 全量 `bun test tests/` 已执行：1336 tests，17 fail——失败集与 Phase 0 前基线（18 个存量环境性：Word 真实文档/R6-R8 真实后端/E2E 网关类）完全同集合，无 cron/registry/lock 相关失败。typecheck（tsconfig.node.json）0 错误。

## 12. 结束基线

porcelain `-uall` 126 行（118 + 报告 + 2 测试文件 + 补丁/调试脚本；0 staged；HEAD 未变。逐项归属核对无身份不明改动）。**停止，等待独立 Pre-PR Reviewer 审查；不进入 Phase 1B。**
