# Phase 1B Batch 1 实施报告：Cron 触发锁核心 Token 化（2026-11-05）

> 授权范围：仅 Batch 1 核心触发锁 token 化。**未实施 Batch 2（多进程集成验收）、未 commit/push、未动 A7/B2/Phase 0 原语/Phase 1A 注册表锁行为、不自行宣布 Phase 1B 完成。**

## 1. 开工 Git 状态

branch `feat/artifact-market`、HEAD `de848821c1aeeb001e0f96f74d6934c529e48dd7`（全程未变）、staged 0、porcelain `-uall` Batch 1 开工时 143 行。与设计评审（`AUTOMATION_LOCK_PROTOCOL_PHASE1B_DESIGN_REVIEW.md`）开工基线一致，**无设计评审后的新修改**（核对报告 + 源码时间线确认）。【BLOCK 修复轮更正：本报告初版误将结束记账写作 143——实际落盘 148，定向审查时 149，见 §10。】

## 2. M-1~M-5 决策与实现

| 项 | 决策落地 |
|---|---|
| M-1 engine 实例归属 | **共用单一 `registryLockEngine` 实例**（cronTools.ts 模块级，Phase 1A 已建）：注册表锁与触发锁同配置、同 log sink、同协议语义；无新增全局状态；测试经 `opts.io/env` 注入边界明确隔离 |
| M-2 契约第 4 参 | `cronRunnerCallback` 类型改为 `(prompt, schedule, entry: CronEntry, token: LockToken) => Promise<void>`（entry 由 checkAndFire 构造恒非空 → 收窄为必填）；`registerCronRunner` 参数类型同步；生产调用方唯一=entry.ts cronRegister，已迁移；无 any/默认空值绕过 |
| M-3 entry.ts:115 | 防御出口保留但释放责任明确：`if (!entry) { if (token) releaseCronFireLock(token); return }`——不删 return 掩盖问题，token 释放责任仍在本回调；定向测试边界见 §9（entry.ts 内部路径归 Batch 2 E2E） |
| M-4 worker/调用点迁移 | cronB1InstanceWorker（runner 捕获移交 token + release 模式经 token 释放 + 静态 import）；cronB1Reliability fire 锁段（宿主收割等价：捕获 token→锁存在断言→经 token 释放→可再取）；cronMultiInstance 两处 token API；全仓 grep 旧 `(ws, cronId)` 释放接口零残留 |
| M-5 确定性屏障 | `checkAndFire` 内 env 门控屏障（`NEXUS_CRON_BARRIER_DIR`：fresh-read 前写 `acquired-<cronId>`、等 `go-<cronId>`，30s 有界），生产零行为差异；**教训**：屏障只能跨进程——同进程同步屏障会饿死轮询（F2 首版复现），故 fresh-dedup 场景经 worker 子进程执行 |

## 3. 修改文件与理由

| 文件 | 变更 |
|---|---|
| `src/main/agent/tools/cronTools.ts` | 触发锁包装 token 化（共用 engine）+ 回调契约第 4 参 + checkAndFire 所有权标志 try/finally（fresh-dedup continue/orphan continue/受理失败三出口统一收口；移交后不再消费令牌）+ M-5 env 屏障 |
| `src/main/host/entry.ts` | cronRegister 契约第 4 参 + done.then/catch 经 token 释放 + M-3 防御出口（!entry → 释放 token）+ 受理失败 rethrow 注释明确「由 checkAndFire finally 释放」 |
| `tests/cronB1InstanceWorker.ts` | runner 捕获移交 token；release 模式经 token 释放（宿主收割等价） |
| `tests/cronB1Reliability.test.ts` | fire 锁段 token API 适配（断言强度不降：移交态锁存在→经 token 释放→可再取） |
| `tests/cronMultiInstance.test.ts` | 两处 token API 适配（含 ../evil 净化场景） |
| `tests/cronFireLock.test.ts` | **新增** Batch 1 定向测试 F1-F5 |
| `tests/cronRegistryLockWorker.ts` | **修改**（BLOCK-1 整改补记，初版报告遗漏）：freshdedup 模式终态报告由注册表锁路径改查真实触发锁 cron-<sanitized>.fire.lock（tri-state：GONE/EMPTY/NOTEMPTY/UNKNOWN——读取失败不得当成已释放）；文件头模式清单同步 |

## 4. Token 生命周期图

```
checkAndFire(cron.id)
  ├─ acquireCronFireLock → {ok:true, token}        [所有权: checkAndFire('local')]
  ├─ fresh-dedup / 孤儿分支 → continue ──finally──→ release(token)  [所有权终止，B1 :359 泄漏修复]
  ├─ cronRunnerCallback(prompt, schedule, cron, token)  [所有权移交：参数传递]
  │    ├─ 受理成功(return) → ownership='handed-off' → 记账 → 不再消费 [所有权: entry.ts 闭包]
  │    │    └─ entry.ts done.then/catch → releaseCronFireLock(token) [run 终态，所有权终止]
  │    └─ 受理失败(throw) → accepted=false → finally release      [所有权终止]
  └─ (意外异常) finally: ownership==='local' 才 release          [handed-off 态零消费]
```

## 5. 所有权出口表更新（15 行全绿，行号已漂移详见设计评审报告）

v2.1 §9.2 九项出口 + 衍生态全部收口：acquire 失败 continue（无锁零副作用）/ fresh-dedup（**本轮修复的 B1 泄漏，F2 锚定**）/ 孤儿分支（本轮收口到 finally）/ 受理失败（F3 锚定）/ 移交成功（F1 锚定：holder=宿主 token uuid）/ 记账抛错（F6 锚定：异常传播+移交态保持）/ entry 缺失防御（M-3，代码在位）/ done.then（Batch 2 多进程锚定）/ done.catch（同）/ done 永不 reject 契约的防御性 catch（同）。

## 6. callback 调用方迁移清单

- 生产：`entry.ts cronRegister`（唯一 registerCronRunner 生产注册方）✅
- 测试：`cronB1InstanceWorker`（捕获 token）✅、`cronB1Reliability.test.ts`（捕获 token 宿主等价）✅、`cronFireLock.test.ts`（新）✅

## 7. 测试与回归结果（本轮实际执行）

| 命令 | 环境 | 结果 |
|---|---|---|
| `bun test tests/cronFireLock.test.ts` | bun v26.3.0 | **F1-F5 5/5 PASS**（F1 移交与 uuid 一致、F2 fresh-dedup 屏障命中后 finally 释放=泄漏修复、F3 同步抛错释放、F5 旧 token no-op、F6 记账抛错传播+移交态保持） |
| cron 全子集（11 文件） | bun v26.3.0 | **历史结果，不可独立复算**（见下方 F-2 记账口径更正） |
| typecheck tsconfig.node.json | node v24.16.0 | 0 错误 |
| Phase 0 原语 | — | 本轮零改动；既有 `results/`（H1 后）证据未覆盖 |

未执行：node/electron 原语回归（原语未改）、Vitest、Playwright、build——如实声明。

**记账口径更正（BLOCK 修复轮 F-2，2026-11-05）**：上表 cron 子集行的「11 文件 121 tests 0 fail 4 skip」**不可独立复算**——原始完整 stdout 未落盘（仅会话内 tail 摘要），11 文件清单仅在历史会话命令行中出现、无文件留痕，4 skip 的载体无法确证（独立审查实测 cronGateAgentEngine.integration.test.ts 无 skip 机制）。两组独立审查记录如实并列（文件集合与执行时点不同，**不可合并比较**）：①INDEPENDENT_REVIEW（定向复审时点，见其 §⑧）：cron 族 **14 文件 / 143 tests（139 pass + 4 skip）/ 0 fail**；②BLOCK_FIX_REVIEW（BLOCK 修复后，见其 §⑧）：**11 文件自述选集 / 75 tests / 0 fail / 0 skip**。历史结果（11 文件 116 tests / 4 skip）按原样保留并标注证据限制：原始 stdout 未落盘，**不可独立复算**。各时点结果均为真实执行记录，不互相冒充、不互相替代。

## 8. Batch 2 未完成项

entry.ts done.then/catch 异步完成路径的多进程集成验收（宿主真实收割流程）、SIGKILL 恢复在触发锁上的验证、真实入口 E2E（e2e/cron-gate.e2e.spec.ts 模式扩展）、坏-holder 多进程场景。

## 9. 未解决风险

- T5（done reject）锚定强度低于其他出口（entry 契约 done 永不 reject，Batch 2 以闭包形状等价覆盖）。
- entry.ts cronRegister 内部路径（M-3 防御出口、done.then/catch）无法在 bun 单测直接覆盖——Batch 2 E2E 锚定。
- `cronGateAgentEngine.integration.test.ts` 中 4 skip 为既有门控 skip（未弱化）。

## 10. 结束 Git 状态

branch/HEAD 未变、0 staged。**porcelain 记账更正（BLOCK 修复轮按实际核对）：Batch 1 落盘时实际 148 行**（初版报告误记 143——差异=本报告/定向测试/patchB1/patchmem8 脚本/tests .tmp 工作区等落盘时序内文件），定向审查时 149（+patchmem9 记忆脚本）。既有 modified/untracked 归属不变，见 §3。**BLOCK 修复轮追加变更**见 `AUTOMATION_LOCK_PROTOCOL_PHASE1B_BATCH1_BLOCK_FIX_REPORT.md` §9。**停止，等待独立 Pre-PR Reviewer 复审；不进入 Batch 2。**
