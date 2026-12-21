# Automation 锁协议 Phase 1B（Cron 触发锁接入）接口设计评审报告

- 评审人：Phase 1B 接口设计评审员（独立评审，未实施）
- 日期：2026-11-05
- 性质：**纯设计评审轮。零生产代码/测试/既有文档改动；本报告文件是本轮唯一仓库写入。**
- 依据：Phase 0 原语 v2.1（`src/main/automation/lock-primitive/pidLockDir.ts`，三运行时 42/42 + 两轮独立审查 PASS）、Phase 1A 注册表锁接入、`AUTOMATION_LOCK_PROTOCOL_REDESIGN.md` v2.1b（§9.2 九项所有权出口 + 出口结构要求 + §8.1 测试基建）、`AUTOMATION_LOCK_PROTOCOL_PHASE1B_ADMISSION_REVIEW.md`（⑤节 6 条顺延项清单）。

## 0. 总结论

**设计可行（无 BLOCK）。** 触发锁接入 Phase 0 原语的全部所有权出口均有明确归宿；跨模块移交契约（cronRunnerCallback 第 4 参）在 §9.2 #8 已定义且 entry.ts 现行形状满足「宿主仅受理成功后登记 token 消费闭包」义务；原语零改动；不存在无法安全解决的所有权交接问题。发现 2 项设计级新确认（E12 死代码出口、B1 遗留疑问注释）与 5 项实施前必须定案的接口决策（M-1~M-5），均已给出推荐方案，无阻塞项。

## 1. 开工检查（2026-11-05）

| 项 | 期望 | 实测 | 判定 |
|---|---|---|---|
| branch | feat/artifact-market | feat/artifact-market | ✓ |
| HEAD | de848821c1aeeb001e0f96f74d6934c529e48dd7 | de848821c1aeeb001e0f96f74d6934c529e48dd7 | ✓ |
| `git status --porcelain=v1 -uall` | ~143 行 | 143 行 | ✓ |
| staged | 0 | 0 | ✓ |

## 2. 当前架构与问题

### 2.1 关键源码证据（本轮实读，现行行号）

| 主题 | 位置 | 现状 |
|---|---|---|
| 触发锁 acquire（B1 布尔协议） | `src/main/agent/tools/cronTools.ts:229-231` | `acquireCronFireLock(ws, cronId): boolean` → `acquirePidLockDir(cronLockFile(...))` |
| 触发锁 release（按路径+pid） | `cronTools.ts:234-236`、`:314-319` | `releasePidLockDir`：读 holder，`pid===process.pid` 才 rmSync 递归删目录（无 uuid 绑定） |
| B1 mkdir 协议本体 | `cronTools.ts:262-291`（acquire）、`:294-312`（takeover） | mkdir 仲裁 + 写 holder + 判活/holderless 接管；与 Phase 0 原语并存（注册表锁已切原语，`:240-247`） |
| 注册表锁（Phase 1A，已 token 化） | `cronTools.ts:159-166`（engine+log sink）、`:240-247`（包装）、`:193-207`（updateCrons，finally 收口 :205） | 本轮不改其行为 |
| cronRunnerCallback 类型 | `cronTools.ts:57` | 3 参 `(prompt, schedule, entry?)`，**无 token 载体** |
| 调度入口 | `cronTools.ts:69-73`（60s interval）、`:70` | `void checkAndFire(root)`——rejection 被吞（异常逃逸出口的放大器） |
| checkAndFire | `cronTools.ts:375-430` | :386 acquire；:389-390 fresh-dedup（**continue 无释放**）；:395-403 孤儿分支（:402 就地释放）；:410 await 回调；:426 受理失败释放 |
| 宿主收割 | `src/main/host/entry.ts:113-145`（cronRegister） | :115 `if (!entry) return`（死代码）；:117 await submitCronRun；:118-132 done.then（:120 释放+failStreak）；:129-131 done.catch（:131 释放）；:133-143 catch→:142 rethrow |
| 手动触发 | `entry.ts:493-510`（cron.runNow） | **不持触发锁**；:502-507 recordManualFireAccounting |
| recordFailureStreak（Phase 1A） | `src/main/agent/tools/cronRuns.ts:149-181` | :157 acquire token、:179 finally release；锁忙 WARN（:159-163，F-4 WARN 层已闭环） |
| Phase 0 原语公开面 | `pidLockDir.ts:754-785` | acquire(:780)/release(:781)（RL0-RL4，无 lockPath 版 release）/releaseLegacyForMigration(:782)/mintToken(:783)；release 全程无抛出路径（逐分支核实） |
| 契约注释 | `entry.ts:47`、`:111-112` | 「done 永不 reject」（:108 `done.catch(() => undefined)` 已兜）；「终态异步收割并释放触发锁」 |

### 2.2 文档行号漂移（REDESIGN §9.2 所引行号 → 现行源码）

历史报告以行号锚定，当前源码行号已漂移（内容语义未变，逐处核对）：

| §9.2 引用 | 现行位置 |
|---|---|
| cronTools.ts:355（acquire 触发锁） | :386 |
| :358-359（fresh-dedup continue） | :389-390 |
| :362（loadRuns） | :393 |
| :365（updateCrons 孤儿记账，唯一可自然逃逸异常出口） | :396-400（saveCrons :143/:147-148 无捕获，v2.1a 口径维持成立） |
| :370（孤儿就地释放） | :402 |
| :394（受理失败释放） | :426 |
| cronTools.ts:70（void 吞 rejection） | :70（未漂移） |
| entry.ts:117-120/131/142 | :117-120/131/142（未漂移） |
| cronRuns.ts:157/173 | :157/:179 |
| updateCrons :164-177 | :193-207 |

**结论：批次 3 应把 §9.2 表的行号锚点更新（或改函数名锚点），避免下一轮审计按旧行号误读。**

### 2.3 当前调用链与锁生命周期（Mermaid）

```mermaid
flowchart TD
    TIMER["checkerTimer 60s<br/>cronTools.ts:69-73"] -->|":70 void checkAndFire(root)<br/>rejection 被吞"| CF["checkAndFire :375-430"]
    CF -->|":386 acquireCronFireLock → boolean"| B1["acquirePidLockDir :262-291<br/>B1 mkdir+holder+判活接管"]
    B1 -->|true| FRESH{":389-390 fresh-dedup"}
    FRESH -->|命中 continue| LEAK["✗ 无释放（B1 基线泄漏<br/>出口#5：锁至进程重启）"]
    FRESH -->|未命中| ORPH{":395 孤儿判据"}
    ORPH -->|命中| OA[":396-400 updateCrons 补记账<br/>saveCrons 抛错→异常逃逸<br/>✗ 无人释放（出口#9）"]
    OA --> ORL[":402 就地释放"] --> LOOP[下一 cron]
    ORPH -->|未命中| CB[":410 await cronRunnerCallback<br/>（3 参，无 token 载体）"]
    CB -->|受理成功 :411| ACC[":415-423 记账<br/>所有权→宿主（口头约定）"] --> LOOP
    CB -->|抛错 :412-414| REL2[":426 释放"] --> LOOP
    ACC -.->|"移交无 token 载体<br/>宿主按 (root, cronId) 路径释放"| HOST
    subgraph ENTRY["entry.ts cronRegister :113-145"]
      HOST["callback<br/>:115 if(!entry) return（死代码）<br/>:117 await submitCronRun"]
      HOST --> TH["done.then :118-132<br/>:120 releaseCronFireLock(root, entry.id)"]
      HOST --> TC["done.catch :129-131<br/>:131 releaseCronFireLock(root, entry.id)"]
      HOST -->|"catch :133-142"| RET["rethrow → checkAndFire<br/>accepted=false → :426"]
    end
    TH & TC --> RELP["releasePidLockDir :314-319<br/>按 holder.pid===me 删目录<br/>（无 uuid 绑定）"]
    LEAK -.->|泄漏 holder pid=本进程| B1
```

**当前问题清单（全部为 B1 基线已知缺陷 + 结构性风险）**：
1. 触发锁仍为 B1 协议：释放按 `holder.pid===me` 判定，无 uuid 绑定（多进程接管竞态下「迟到释放误删新 owner」仅由 pid 判定兜底，弱于 RL2）；holder 写入非原子发布（mkdir 与 writeFileSync 之间存在 holderless 窗，靠 5s mtime 兜底）。
2. fresh-dedup 出口（:390）无释放（§9.2 #5，B1 基线泄漏）。
3. 孤儿记账 updateCrons（:396-400）抛错经 :70 `void` 逃逸，无人释放（§9.2 #9）。
4. 所有权移交宿主无 token 载体：checkAndFire 受理成功后「以为宿主会释放」，宿主按 `(root, cronId)` 路径释放——entry.ts:115 `if (!entry) return` 的理论出口会静默跳过登记（死代码，但 1B 契约化后必须处置，见 E12/M-3）。

## 3. 所有权出口审计表（对照 v2.1 §9.2 逐项重新核实）

> 审计方法：不采信任何历史报告结论，逐出口实读现行源码。触发锁范围 = checkAndFire :386 取得的锁；「现状测试」列给出锚定测试与断言强度。

| # | 出口 | 现行位置 | 是否持有锁 | 是否释放 | 释放责任方 | 现状测试 |
|---|---|---|---|---|---|---|
| E1 | acquire 失败 continue | cronTools.ts:386 | 否 | 不适用 | — | cronMultiInstance.test.ts:65-78（活持有者跳过、不写 lastFiredAt）；cronB1Reliability.test.ts:178-193（实例 A 持锁 B 不受理） |
| E2 | 55s 去重 continue（acquire 之前，:378 副本） | cronTools.ts:383 | 否 | 不适用 | — | 隐含于多个 checkAndFire 用例 |
| E3 | **fresh-dedup continue（acquire 之后）** | cronTools.ts:389-390 | **是** | **否——B1 基线泄漏（§9.2 #5）** | 应为 checkAndFire（finally） | **无**（T-fresh-dedup-exit 设计在位，未实施） |
| E4 | 孤儿分支正常路径 | cronTools.ts:395-403 | 是 | 是（:402 就地释放） | checkAndFire | 部分：cronB1Reliability.test.ts:135-149 断言跳过+补记账，**未断言锁目录已释放**（断言缺口，1B 补） |
| E5 | 孤儿分支 updateCrons 抛错（异常逃逸） | cronTools.ts:396-400（经 saveCrons） | 是 | **否——无人释放，:70 void 吞 rejection（§9.2 #9）** | 应为 finally 兜底 | 无 |
| E6 | 回调受理成功（所有权移交宿主） | cronTools.ts:410-411 → :415-423 | 是（移交后 checkAndFire 不再释放） | 由宿主闭包承担 | entry.ts cronRegister 闭包 | cronB1Reliability.test.ts:305-326（移交态断言「锁仍在」）；worker hold 模式 :178-199 |
| E7 | 回调受理失败（抛错） | cronTools.ts:412-414 → :426 | 是 | 是（:426） | checkAndFire | cronB1Reliability.test.ts:107-131（fired2=['A'] 隐式断言锁已释放、下窗口可重试） |
| E8 | 受理后记账 updateCrons 抛错 | cronTools.ts:418-423（经 saveCrons） | 否（所有权已移交，非锁泄漏） | 不适用 | 宿主仍持有；异常经 :70 被吞（B1 健壮性问题，§9.2 相邻观察） | 无 |
| E9 | entry.ts done.then 终态释放 | entry.ts:118-128（:120） | 是（宿主持有） | 是 | entry.ts 闭包 | cronB1InstanceWorker.ts 'release' 模式 :51-61（终态释放等价动作）+ cronB1Reliability.test.ts:201-222 |
| E10 | entry.ts done.catch 释放 | entry.ts:129-131 | 是 | 是 | entry.ts 闭包 | 无直接（done 契约永不 reject，entry.ts:47/:108；防御性出口） |
| E11 | entry.ts 同步受理失败 catch/rethrow | entry.ts:133-143（:142 rethrow） | 是（尚未移交） | 经 checkAndFire :426 释放 | checkAndFire（经 rethrow） | cronB1Reliability.test.ts:107-131 调度器层等价；**真实 entry.ts 链路无直接测试** |
| E12 | entry.ts `if (!entry) return` 提前返回 | entry.ts:115 | 是（checkAndFire 视为 accepted=true） | **否——宿主未登记消费闭包，锁至进程重启** | 应删除或改抛错（M-3） | 无（不可达：checkAndFire :410 恒传 entry，:375-430 无 null 路径；防御性死代码） |
| E13 | done.then 内 failStreak 记账抛错 | entry.ts:122-128 | 否（:120 已先释放） | 已释放 | — | 无（「释放先于可抛记账」的顺序锚定可在 1B 补断言） |
| E14 | 进程退出 / SIGKILL（含挂死 run） | —（token 无盘上形态） | 是 | 否（令牌与进程同灭） | 他实例恢复链按 holder pid 判死接管（RECOVER_DEAD） | cronB1Reliability.test.ts:178-199（A 退出 B 接管）；cronRegistryLock.test.ts R5（注册表锁同型） |
| E15 | stopCronRunner / shutdown / cron.setWorkspace 重挂 | cronTools.ts:76-83；entry.ts:651/:519 | 否（不新增义务；在飞 checkAndFire 闭包捕获 root，出口各自收敛） | — | — | 无（结构性无义务，不必专测） |

**审计结论**：§9.2 九项出口清单与现行源码**逐项吻合**（行号漂移见 2.2）；本轮补充确认两项超出 §9.2 枚举的事实：①E12（entry.ts:115 死代码出口——B1 现状同样泄漏，但 1B「受理成功=宿主承担释放」契约化后与 §9.2 #8 宿主义务矛盾，必须处置）；②E4 的现状测试未断言孤儿分支锁释放（断言缺口，非行为缺陷）。出口总数 9 项（§9.2 口径）+ E12/E13/E15 三个衍生态 = 表 15 行。

## 4. Phase 1B 接口设计

### 4.1 原有所有权协议七问（逐项回答，附源码依据）

| 问 | 回答 | 依据 |
|---|---|---|
| ① token 如何创建 | `acquireCronFireLock(ws, cronId)` 改为调 `engine.acquire(cronLockFile(ws, cronId))`，成功返回 `{ok:true, token}`；token = 进程内对象（lockPath+uuid+state），由模块私有 mintToken 创建（pidLockDir.ts:134-136、:587） | 原语公开面 :754-785；Phase 1A 同型包装（cronTools.ts:240-242）可直接复刻 |
| ② token 如何传递 | **cronRunnerCallback 契约第 4 参**（详见 4.2）：checkAndFire :410 把 `t.token` 作为第 4 参传入宿主回调；entry.ts cronRegister 回调捕获，经闭包存活至 run 终态 | §9.2 #8「跨模块（契约第 4 参）」；类型上必填（M-2） |
| ③ token 如何消费 | entry.ts :118 done.then / :129-131 done.catch 两个 handler 内 `releaseCronFireLock(token)`；**仅在 submitCronRun 受理成功后登记消费闭包**（现行 :117→:118 形状满足，:142 rethrow 路径不登记） | §9.2 #8 宿主义务（v2.1a 补）；T12 锚定 |
| ④ 重复释放如何防护 | 三层：①done settle 恰一次（then/catch 互斥）；②所有权标志 `ownership='handed-off'` 后 checkAndFire finally 不再消费（§9.2 出口结构要求②）；③RL1 同步状态机 consumed→noop（pidLockDir.ts:645-646）——三层并存，任意实现瑕疵兜底 | pidLockDir release :638-731 逐分支核实无抛出 |
| ⑤ 旧 token 会不会误删新 owner | 不会。RL2 盘面 uuid 复读比对（:649-671）：接管者 uuid ≠ 旧 token uuid → `noop-mismatch`，不触文件；RL1 先消费阻断同 token 二次释放 | I6（REDESIGN §5.1）；Phase 1A R4 dup 模式（cronRegistryLockWorker.ts:67-79）可 1:1 复刻为触发锁版 |
| ⑥ 长任务（run 数分钟）会不会提前释放 | 不会。token 在宿主闭包中存活整个 run 生命周期，无 TTL；JS 闭包使 token GC 可达直至 done settle；挂死 run ⇒ token 永不消费 ⇒ 锁持至进程重启（现状语义不变，B2 墙钟范围） | §9.2 #8「token 生命周期 = 受理成功到 run 终态闭包执行」；worker hold 模式已锚定锁存续 |
| ⑦ 进程异常退出如何恢复 | SIGKILL/崩溃 ⇒ token 与进程同灭，holder 留盘（pid 判死）；他实例 acquire 走 E1 dead → RV→R1→RV2→R2→R3 接管链；holderless/B1 遗留 schema 均有恢复与迁移通道（removeUnparseableHolder、releaseLegacyForMigration、E2 file-residue） | pidLockDir.ts:595-630；§4.4 混合版本共存（升级全量重启，窗口≈0） |

补充第八问（跨实例单 owner）：mkdir/link 双原子仲裁 + GATE uuid 复验（I1/I2/I8），Phase 0 套件 42/42 已证。

### 4.2 cronRunnerCallback 契约第 4 参：完整所有权转移过程

**类型变更**（cronTools.ts:57）：

```ts
// 前：((prompt: string, schedule: string, entry?: CronEntry) => Promise<void>) | null
// 后：
let cronRunnerCallback:
  ((prompt: string, schedule: string, entry: CronEntry, fireLockToken: LockToken) => Promise<void>) | null = null
```

`entry` 参数同步收窄为必填（checkAndFire :410 是回调唯一生产调用点，恒传非空 entry；测试中 0-3 参回调按 TS 规则天然兼容多参签名，零迁移）。

**转移过程（按现行行号，时序从左到右）**：

1. **T+0 取得**：checkAndFire :386 `const t = acquireCronFireLock(ws, cron.id)`；`!t.ok → continue`（E1）。成功得 token T（uuid U_T，state='live'）。
2. **T+1 本地所有权**：`ownership='local'` 进入 try（§9.2 出口结构要求；fresh-dedup/孤儿出口经 finally 释放，E3/E4/E5）。
3. **T+2 受理尝试**：:410 `await cronRunnerCallback(cron.prompt, cron.schedule, cron, t.token)`——T 经第 4 参进入宿主回调作用域。
4. **T+3 宿主受理成功**：entry.ts :117 `await submitCronRun(...)` 正常返回 → :118 **同步登记** done.then/done.catch 消费闭包（闭包捕获 T）→ 回调 return。宿主义务「仅受理成功后登记」由现行代码形状满足（await 在登记之前；catch :133-142 rethrow 不登记）。
5. **T+4 移交收口**：checkAndFire :411 `accepted=true` → :415 `if (accepted)` → **`ownership='handed-off'`**（此步必须在记账 :418 之前——受理成功即移交，记账失败不影响所有权）。:411-:415 之间为纯赋值无可抛代码，移交无窗口缝隙。
6. **T+5 终态消费**：run settle → done.then :120（或 done.catch :131）`releaseCronFireLock(T)`：RL1 消费 → RL2 uuid 复验 → RL3 卸载 holder → RL4 清理。重复通知/迟到释放经 RL1 幂等无害化（④）。
7. **失败分支**：宿主受理失败（:133-143 catch → :142 rethrow）→ checkAndFire catch（:412-414）→ `accepted=false` → ownership 保持 'local' → finally release(T)（E7）。宿主 catch 路径未登记闭包（⑤/义务一致）。
8. **挂死/死亡**：run 挂死 ⇒ 闭包与 T 同寿，锁持至进程重启（B2）；进程死亡 ⇒ T 灭，他实例 RECOVER_DEAD 接管（⑦）。

**出口结构要求（§9.2 已定义，按现行行号落位）**：

```ts
const t = acquireCronFireLock(workspaceRoot, cron.id)
if (!t.ok) continue                                   // E1
let ownership: 'local' | 'handed-off' = 'local'
try {
  // :389-390 fresh-dedup → continue（finally 释放，修复 E3/§9.2 #5）
  // :393-403 孤儿分支 → continue（:402 显式 release 收口进 finally，义务枚举保留该行）
  // :405 fired.push
  let accepted = false
  try { await cronRunnerCallback(cron.prompt, cron.schedule, cron, t.token); accepted = true }
  catch (err) { console.error('[cron] runner failed for', cron.id, err) }   // E7
  if (accepted) ownership = 'handed-off'              // E6：先于记账
  // :418-423 记账（抛错 → 异常上抛但非锁泄漏，E8；:70 吞没为相邻健壮性问题）
} finally {
  if (ownership === 'local') releaseCronFireLock(t.token)   // E3/E4/E5 兜底；RL1 幂等
}
```

实现者漏写 `ownership='handed-off'` → 移交后误消费 → 宿主终态释放变 no-op、锁楔至重启 → 由移交链测试与 T-fresh-dedup-exit 变体 a 锚定为红（§9.2 出口结构要求③）。

### 4.3 目标架构（Mermaid）

```mermaid
flowchart TD
    TIMER["checkerTimer 60s :69-73"] -->|":70 void checkAndFire<br/>（可选项：.catch 日志）"| CF["checkAndFire :375-430"]
    CF -->|":386 acquireCronFireLock(root, id)<br/>→ {ok, token}"| ENG["engine.acquire（Phase 0 v2.1 原语）<br/>mkdir 仲裁+link 发布+GATE+RV/RV2<br/>原语零改动"]
    ENG -->|"ok, T"| OWN["ownership='local' + try"]
    OWN --> FRESH{":389-390 fresh-dedup"}
    FRESH -->|命中 continue| FIN["finally: local → release(T)<br/>修复 §9.2 #5"]
    FRESH -->|未命中| ORPH{":395 孤儿判据"}
    ORPH -->|命中| OA[":396-400 updateCrons 补记账"] --> FIN
    ORPH -->|未命中| CB{":410 await callback<br/>(prompt, schedule, entry, T)"}
    CB -->|"受理成功"| HO["ownership='handed-off'<br/>finally 不再消费"] --> ACC[":418-423 记账"] --> LOOP[下一 cron]
    CB -->|"抛错"| FIN
    FIN --> LOOP
    HO -.->|"契约第 4 参移交 T"| HOST
    subgraph ENTRY["entry.ts cronRegister（宿主唯一消费方）"]
      HOST["捕获 T<br/>:117 await submitCronRun 成功<br/>→ 才登记消费闭包（宿主义务）"]
      HOST --> TH["done.then :118-128<br/>:120 release(T) + failStreak"]
      HOST --> TC["done.catch :129-131<br/>:131 release(T)"]
      HOST -->|"受理失败 :133-142 rethrow"| CB
    end
    TH & TC --> RL["release(T)：RL0 伪 token 拒收<br/>RL1 消费幂等 → RL2 uuid 复验<br/>→ RL3 卸载 → RL4 清理<br/>绝不误删新 owner"]
    subgraph RECOVER["跨进程恢复（原语内建）"]
      REC["SIGKILL/崩溃 → holder pid 判死<br/>→ RECOVER_DEAD 接管<br/>B1 遗留 schema 走迁移/恢复通道"]
    end
    RL -.->|进程死亡| RECOVER
```

### 4.4 实施前必须定案的接口决策（M-1~M-5，均附推荐值）

| # | 决策 | 选项 | 推荐 | 理由 |
|---|---|---|---|---|
| M-1 | 触发锁用哪个 engine 实例 | (a) 复用 `registryLockEngine`（改名为 `cronLockEngine`，纯标识符变更）；(b) 新建 `fireLockEngine`（同一 log sink） | **(a)** | createLockEngine 实例无 per-lockPath 状态（仅 opts + 按 pid 限频的 aliveLogAt + io 绑定），acquire 全程按 lockPath 参数操作——共享实例行为中性，且是最小 diff；改名 3 行，注册表锁行为零变化 |
| M-2 | 契约第 4 参类型与必选性 | token 可选 / 必填；entry 是否同步收窄必填 | **token 必填 + entry 收窄必填** | 可选参数会让宿主漏读也能编译，类型强制是移交链的第一道防线；entry 收窄依据见 4.2（唯一调用点恒传非空） |
| M-3 | entry.ts:115 `if (!entry) return` 出口处置 | (a) 删除防御分支；(b) 改为 `throw`；(c) 保留并标注泄漏 | **(a)** | E12：该出口在 token 化后构成「宿主受理却未登记消费闭包」的静默泄漏，与 §9.2 #8 宿主义务矛盾；entry 类型收窄为必填后分支不可达，删除即最小闭环（(b) 亦可，(c) 否决） |
| M-4 | 测试 worker 的 token 获取方式与既有测试迁移清单 | worker 按路径释放（现状）/ 经回调第 4 参捕获 token 再释放 | **后者** | token 是进程内对象，无跨进程形态；cronB1InstanceWorker.ts:57-58（release 模式）、cronB1Reliability.test.ts:320-324、cronMultiInstance.test.ts:49-62 三处按路径调用必须同批迁移（编译器强制，属自然防线，实施前锁定此清单） |
| M-5 | §8.1 业务侧屏障钩子的接口形态 | (a) `checkAndFire(root, hooks?)` 第二可选参数；(b) 环境变量门控 | **(a)** | §8.1 要求「测试专用屏障钩子（参数注入或环境变量门控，生产路径零行为差异）」；hooks 需要两个锚点：fresh-read 前「已持锁」屏障、记账后「已落盘」屏障；异常注入（变体 b）无需钩子——盘面预置 `crons.json.tmp` 为目录即可令 saveCrons :147 抛 EISDIR（确定性、零代码注入）。生产 :70 单参调用零变化 |

## 5. 顺延事项逐项评审（G-1/G-2/G-3/G-4/F-2/F-4/F-5/N-1/N-2）

### 5.1 逐项结论

| 项 | 现状核实 | 对 Phase 1B 接口设计的影响 | 处置建议 | 分类 |
|---|---|---|---|---|
| **G-1** `recorded` 口径 | cronTools.ts:170-182：`updateCrons` 返回非 undefined 即 'recorded'，含「条目已被并发删除（write 返回 false，saveCrons 跳过）」情形——口径不严格成立 | **零**：1B 不新增该 helper 消费者（见 F-2 行）；触发锁记账路径（:418-423）消费的口径是 `=== undefined` 判忙，与 G-1 无关且语义正确 | 不改契约（收窄=行为面扩大、收益为零）；在 1B 报告/注释中注明 'recorded' 真实语义=「write 已执行且未遇锁忙」 | 纯文档修正 |
| **G-2 / N-2** 报告数字 | GATE_FIX_REPORT:33 仍写「1336 tests」，留痕日志实为 1339（`bun-full-p1bgate.log:2229`）；delta review:37-40 已裁定 | 无 | 一行更正 1336→1339 | 纯文档修正 |
| **G-3** 阻塞时长口径 | cronTools.ts:169 注释「总时长 ≤ attempts×delayMs」=450ms；实际等待 = (attempts-1)×delayMs = 300ms + I/O ε | 无（1B 不复用该 helper，见 F-2 行） | 注释更正为 ≤300ms+I/O ε | 纯文档修正 |
| **G-4** write 抛错传播 | recordManualFireAccounting 的 write 回调（entry.ts:502-506 注入）体内现无抛点（find+赋值+Boolean）；契约上抛错会传播出 helper → runNow dispatch 外层捕获（entry.ts:669）→ 错误响应但 run 已受理 :499 | 无 | helper JSDoc 注明「write 契约：不得抛错」（包裹 try/catch 属行为变更，否决） | 纯文档修正 |
| **F-2** helper 是否复用为触发锁记账路径 | recordManualFireAccounting 用 Atomics.wait **同步阻塞**重试（最多 2×150ms+I/O） | **关键裁定**：checkAndFire 跑在 host 主线程 setInterval（:70）；调度路径引入阻塞重试会冻结整个 host 事件循环（IPC/在飞回合）每任务最多 300ms，多任务同 tick 累积——**不可接受** | **不复用**。触发锁记账维持单次 updateCrons + 失败告警 + 下一窗口补记账（现状语义）；55s 去重锚丢失窗口已有孤儿判据（:395，CRON_ORPHAN_ACCOUNT_GAP_MS=60s）兜底 | 设计裁定（本轮给出，非顺延） |
| **F-4** counted 根治 | cronRuns.ts:157-163：锁忙返回 `{failStreak:0, autoPaused:false}` 与「成功归零」同形（WARN 可观测已闭环） | entry.ts :123/:137 恰在 1B 改动文件内，顺带窗口存在；但改返回契约=跨模块行为变更+回归面 | 不并入批次 1（控制回归面）；列可选批：`{failStreak, autoPaused, counted}` + entry.ts 两处消费 + cronFailStreak.test.ts/R9 同步 | 可随 1B 实施（可选批，需单独授权） |
| **F-5** 文档漂移 | 实测复核：REDESIGN.md:309「穷举仅三条」、:339（I1「不存在第四条」）、:349（I5）仍为三通道口径；实现为六通道——pidLockDir.ts:17-19 头注列举（RL3 release 卸载 / R1 恢复移名 / E2 文件残留迁移 / gateVerifiedCleanup / releaseLegacyForMigration / removeUnparseableHolder），六个 unlink/rename 调用点逐一核实（:394/:459/:442-443/:552/:677/:699/:747） | 无接口影响；但审计者按旧文审读会漏 H1 通道 | 批次 3 修订 :309/:339/:349 为六通道表述（各通道门控条件已在 :17-19 与 §7 表） | 纯文档修正 |
| **N-1** E1 holder-unreadable 缺锚定 | Phase 0 套件无 `failIo readFileSync persistent` 打在 E1 相位的场景；行为静态核实为即时 fail-safe（:594 返回 holder-unreadable，零破坏面） | 无 | 可选批：tests/lockproto 纯增量场景（H-04，与 H-01~03 同模式），生产零改动 | 可随 1B 实施（可选批） |
| **N-2** | = G-2 | — | 同 G-2 | 纯文档修正 |

### 5.2 分类汇总

- **1B 实施前必须**：无（顺延项均为 P3 非阻塞；M-1~M-5 五项接口决策必须在实施开工前定案，本轮已给推荐值）。
- **可随 1B 实施**：F-4 counted（可选批）、N-1 场景（可选批）、:70 `void` → `.catch(err => console.error(...))`（相邻健壮性，可选项）、真实入口 E2E（可选项）。
- **纯文档修正**：G-1 口径注、G-2/N-2 数字、G-3 注释口径、G-4 write 契约注、F-5 三处正文、§9.2 行号锚点更新。

## 6. 文件修改计划表

| 文件 | 预计修改 | 必要性 | 风险 |
|---|---|---|---|
| `src/main/agent/tools/cronTools.ts` | ①触发锁包装 token 化（:229-236 签名改为 {ok,token} / (token)；内部走 engine.acquire，原 B1 acquirePidLockDir/takeoverPidLockDir/releasePidLockDir 退役删除）；②checkAndFire 所有权标志+try/finally 结构（:386-:427 重排）；③cronRunnerCallback 类型第 4 参 + entry 收窄必填（:57、:61-64）；④`checkAndFire(root, hooks?)` 屏障钩子（M-5，零行为）；⑤engine 实例改名（M-1，3 行） | 必须 | 中（调度主路径重排；行为面=修复 #5/#9 两处泄漏 + 释放协议升级，其余分支语义不变） |
| `src/main/host/entry.ts` | cronRegister 回调签名第 4 参（:114）；删除 :115 防御分支（M-3）；:120/:131 释放改 token 版；import 调整（:26） | 必须 | 低-中（契约形状已满足宿主义务，改动机械） |
| `src/main/automation/lock-primitive/pidLockDir.ts` | **零改动** | —（Phase 0 审查结论受保护） | 无 |
| `src/main/agent/tools/cronRuns.ts` | **零改动**（F-4 counted 若获授权在可选批单独实施） | — | 无 |
| `tests/cronB1InstanceWorker.ts` | 回调接第 4 参捕获 token；release 模式改 token 释放（:45、:57-58） | 必须（M-4） | 低 |
| `tests/cronB1Reliability.test.ts` | :320-324 触发锁断言迁移（含 :320 历史疑问注释「锁仍在？」随迁移修正语义）；新增出口单测（T-fresh-dedup-exit 等） | 必须 | 低 |
| `tests/cronMultiInstance.test.ts` | :49-62 acquire/release token 签名迁移 | 必须 | 低 |
| `tests/cronFireLockWorker.ts`（新增） | 多进程集成 worker（hold/killhold/race/dup 剧本，复刻 cronRegistryLockWorker + cronB1InstanceWorker 模式） | 必须（批次 2） | 低 |
| `tests/cronFireLock.test.ts`（新增，或并入 cronB1Reliability） | 12 项矩阵的进程内单测 | 必须（批次 1/2） | 低 |
| `docs/.../AUTOMATION_LOCK_PROTOCOL_REDESIGN.md` | §9.2 行号锚点更新；F-5 三处（:309/:339/:349）六通道正文 | 批次 3 | 无（文档） |
| `docs/.../AUTOMATION_LOCK_PROTOCOL_PHASE1A_GATE_FIX_REPORT.md` | :33 数字 1336→1339 | 批次 3 | 无（文档） |
| `src/main/agent/tools/cronTools.ts`（注释行） | :169 G-3 口径、:168-169 G-4 write 契约注 | 批次 3 | 无（注释） |

未列入：A7/B2 相关代码（禁触）；桌面/renderer 层（触发锁不外泄到 UI 面）。

## 7. 测试设计（只设计，不实施）

### 7.1 测试矩阵（任务书 12 项全覆盖 + 补充）

| # | 场景 | 层级 | 构造与确定性机制 | 终态断言（禁止弱断言） |
|---|---|---|---|---|
| T1 | 双进程同时触发同一任务（同分钟竞争）恰一受理 | 多进程集成 | 两 worker（真实 OS 进程）文件屏障同时进入 checkAndFire（M-5 钩子「已持锁」屏障对齐）；不依赖 sleep | 恰一 worker fired 含该 id；runs.jsonl 恰 1 条 running；失败方锁目录无残留；账本重叠 ≤1 |
| T2 | 实例 A 受理后 run 未终态：实例 B 尝试被拒 | 多进程集成 | worker hold 模式：回调捕获 token 后保活不释放；B 经 checkAndFire 真链路尝试 | B fired=[]；锁目录 holder 字节=A 期 uuid；A 被 kill 后 B 可接管受理 |
| T3 | callback 正常受理 → run 终态 done.then 释放 | 单元 + 多进程集成 | 单元：回调保存 token、模拟宿主在 done settle 后 release → 再 acquire 成功；集成：worker release 模式（终态释放后退出） | 释放后 lockPath 目录不存在（无 holder/session/staged）；C 进程可 acquire→干净 release |
| T4 | callback 同步异常 → 受理失败释放 | 单元 | 回调 throw；ownership 保持 local | 可立即再 acquire；不写 lastFiredAt；fired 含该 id（受理尝试已发生）但锁已归还 |
| T5 | done promise reject → done.catch 释放 | 单元（闭包等价构造） | entry.ts 真实 done 契约永不 reject（:47/:108），无法注入真实 reject——以「宿主闭包形状」等价构造：登记 then/catch 双 handler 均消费 token，断言仅 settle 路径生效；真实入口链的 catch 路径（:133-142 rethrow）由 T4 等价 + E2E 可选批覆盖 | 双 handler 场景下 RL1 仅一次生效（noop-consumed）；锁最终释放 |
| T6 | done.then/catch 重复通知 → 仅一次生效 | 单元 | 同一 token 连续 release 两次 | 第二次返回 noop-consumed（可经 log sink 断言 release-noop 不出现/RL1 短路）；holder uuid 不变 |
| T7 | **fresh-dedup 出口释放（T-fresh-dedup-exit，§8.2 既定）** | 单元/worker | 变体 a：worker 跑 checkAndFire，M-5 钩子在 fresh-read 前屏障（已持锁）→ harness 断言 holder 在（pid=A）→ B worker 经真实入口执行 cron.runNow 记账（不持触发锁）→ harness 断言 lastFiredAt=B 值 → 放行 A → 命中 continue。变体 b：盘面预置 `crons.json.tmp` 为目录 → saveCrons :147 抛 EISDIR → 异常逃逸（:70 void 语义保持，worker 捕获 rejection 汇报） | **三级分离**：①release 被调用（worker stdout `{released:true}`）；②锁实际释放（目录不存在）；③C worker 再 acquire 成功。终态：目录字节级空、A 的 fired 不含该 id、lastFiredAt 恰=B 值。**现状 B1 代码对照跑变体 a：②③必红**（可区分正确/错误实现的直接证据） |
| T8 | updateCrons 异常路径（孤儿记账抛错）→ finally 释放 | 单元/worker | 同 T7 变体 b 注入方式（tmp 目录 EISDIR）打在孤儿分支 :396-400 | 异常上抛（测试直接 await 捕获；生产 :70 吞没）；锁目录已释放；下一窗口可正常受理 |
| T9 | 旧 token 迟到释放不伤新 owner | 单元/worker | dup 剧本（复刻 cronRegistryLockWorker:67-79）：acquire→release→acquire 新→旧 token 再 release | 新 owner holder uuid 字节不变；旧 token 结果=noop-mismatch 或 noop-consumed |
| T10 | SIGKILL 持锁进程 → 他实例协议恢复接管 | 多进程集成 | killhold 模式：acquire→写 ready→保活；父进程 SIGKILL；恢复方 utimes 老化或直接判死接管 | 恢复方 acquire ok；holder=新 uuid；账本干净；原 holder 内容经 RV2 链处置无 ghost |
| T11 | 长任务不提前释放 | 多进程集成 | hold 模式保活 ≥5s（≫ 受理+记账窗口）；期间他实例多次尝试 | 每次尝试均被拒；holder 字节恒不变（防止「受理后即释放」的错误实现） |
| T12 | 锁忙/恢复失败可观测 | 单元（捕获 console/log sink） | ①活持有者 → holder-alive INFO 限频；②holder 缺失释放 → release-noop WARN；③坏字节目录 + 重试耗尽 → acquire-exhausted WARN | 各事件到达生产日志面（复刻 R7 捕获模式）；限频窗口生效 |

### 7.2 层级划分

- **单元测试**（bun test 进程内，`tests/cronFireLock.test.ts` 或并入 cronB1Reliability）：T3a/T4/T5/T6/T7/T8/T9/T12——全部走真实模块+真实文件系统（mkdtemp 工作区），零 Promise 并发模拟；确定性经 M-5 钩子与盘面预置（tmp 目录注入、utimes 老化）。
- **多进程集成测试**（spawn 真实 OS 进程，`tests/cronFireLockWorker.ts`）：T1/T2/T3b/T10/T11——文件屏障（ready/go/写入即达），不依赖固定 sleep（轮询带 deadline，沿 cronRegistryLock.test.ts:70 模式）；worker stdout JSON 汇报剧本结果。
- **真实入口 E2E**（可选批）：cron-gate.e2e.spec.ts 模式为单实例 UI 链路，触发锁需要双 host 实例同工作区——playwright `launchNexus` 单实例限制下需双 launch，成本高、收益低（多进程集成已覆盖真链路语义）；列为可选项，默认不做。若做：种子任务永不匹配 schedule + 手动 fire 双实例竞争 + runs.jsonl 终态断言。

### 7.3 测试纪律（沿承 Phase 0/1A 验收模式）

真实入口（worker 走 checkAndFire/registerCronRunner 真模块，宿主侧走 entry.ts 形状等价闭包）、进程隔离（多进程用例独立 OS 进程）、确定性屏障（文件存在性，禁 sleep 猜时序）、终态断言（holder 字节级 + 目录空 + runs/crons 落盘态）、失败注入（回调 throw / tmp 目录 EISDIR / SIGKILL）、现状对照必红（T7 变体 a 对 B1 代码 ②③必红）。

## 8. 分批实施计划

| 批次 | 范围 | 前置依赖 | 测试范围 | 验收标准 | 回滚边界 |
|---|---|---|---|---|---|
| **批次 1：触发锁 token 化核心切换**（必须） | cronTools.ts（包装+checkAndFire 结构+契约第 4 参+钩子+engine 改名）、entry.ts（cronRegister）；既有三测试文件签名迁移；单元出口测试（T3a/T4/T5/T6/T7/T8/T9/T12） | M-1~M-5 定案；Phase 0/1A 证据在位 | 既有 cron* 全量 + 新增出口单测 + cronRegistryLock.test.ts R1-R9 回归 + tests/lockproto Phase 0 套件（原语未动，抽验即可） | 新出口测试全绿（含 T7 现状对照转绿）；`bun test cron*` 0 fail；注册表锁行为零变化（R1-R9 + 孤儿/记账既有断言不红）；typecheck 通过 | 单 commit，revert 即回 B1 协议（盘面互兼容：B1 遗留目录经迁移/恢复通道处置，§4.4） |
| **批次 2：多进程集成验收**（必须） | 新增 cronFireLockWorker.ts + 集成用例（T1/T2/T3b/T10/T11）；**生产代码零改动** | 批次 1 合入 | 纯增量 | 批次 2 用例全绿；重复运行 ≥3 轮无 flaky（竞争类用例） | 删除测试文件即回滚 |
| **批次 3：文档同步修正**（必须随批） | REDESIGN §9.2 行号锚点 + F-5 三处六通道正文；GATE_FIX_REPORT:33 数字；cronTools.ts :169/:168 G-3/G-4 注释；G-1 口径注（本报告 §5.1 已载，可在 1B 实施报告引用） | 无（可与批次 1 同 PR 或紧随） | 不适用（文档+注释，零行为） | 三处「穷举仅三条」消除；1336→1339；锚点与实施后源码一致 | 逐行 revert |
| **批次 4：可选项**（默认不做，需单独授权） | ①F-4 counted 根治（cronRuns.ts 契约 + entry.ts :123/:137 + cronFailStreak.test.ts/R9）；②N-1 E1 unreadable Phase 0 场景（tests/lockproto 纯增量）；③cronTools.ts:70 `void` → `.catch` 日志；④真实入口 E2E | ①依赖批次 1（entry.ts 已动）；②④独立 | 各自独立验收（①cronFailStreak 全量；②Phase 0 套件 42→43） | 各项独立 revert | 各项独立 commit |

**批次数：4（其中批次 4 为可选项集，内含 4 个独立可回滚项）。**

## 9. 风险与停止条件

### 9.1 会阻塞实施的风险（停止条件）

| 风险 | 触发条件 | 处置 |
|---|---|---|
| 探针语义失效 | 执行环境卷非 NTFS / link 语义变化（fsSupportProbe ok=false） | 实施前重跑探针；fail-closed 则停止（§6.2 既定） |
| 原语发现新缺陷 | 批次 1 集成中触发锁场景暴露 Phase 0 原语未证行为 | 停止 1B，回 Phase 0 修复链（原语受保护，不得在 1B 内顺手改） |
| 移交链无法闭合 | entry.ts 现行形状与 §9.2 #8 宿主义务出现实测冲突（本轮静态核实为满足） | 停止并回设计轮 |

均未触发——本轮评审未发现任何不可安全解决的所有权交接问题。

### 9.2 顺延/沿承风险（如实披露，不阻塞）

1. **挂死持有者**：run 挂死 ⇒ 锁持至进程重启（现状语义不变，B2 墙钟正解）。
2. **混合版本共存窗口**：升级前 B1 fire-lock 目录在盘；新协议经迁移/恢复通道处置（E1 判活对 B1 holder 同样有效、RV/RV2 与 schema 无关）；单机应用升级全量重启使窗口≈0（§10-12/§4.4）。
3. **判活假死/假活、恢复失步 µs 窗、幻影 holder、RESTORE 残留**：沿承 §10-1~§10-7 披露，原语级，1B 不新增。
4. **Atomics.wait 阻塞面扩大**：Phase 0 engine 的 ioRetry sleep（10ms×3）在 checkAndFire 主线程同步执行；注册表锁（Phase 1A）已引入同型阻塞，触发锁接入后同批成立——量级 ms 级、有界重试，如实披露。
5. **cronId 清洗碰撞**：cronLockFile :215 将非法字符折叠为 `_`，不同 cronId 理论可映射同名锁——B1 继承现状，1B 不变（id 生成规则 `cron_<base36>_<rand>` 实际不产生非法字符）。
6. **手动触发（cron.runNow）不持触发锁**：手动与自动并发由 submitOnce 409 busy 语义兜底（继承现状）；1B 范围仅为调度触发锁。
7. **T5 的注入边界**：done 永不 reject 为 entry.ts 契约（:108 已兜），真实 reject 出口只能以闭包形状等价覆盖——锚定强度低于其他出口，如实声明。
8. **Vitest / Playwright / build 全量未在本设计轮执行**（只读纪律）；批次 1 验收时执行 `bun test cron*` 与 typecheck。

## 10. Git 状态对比（开工 vs 结束）

| 项 | 开工（§1 实测） | 结束（收工复测，见下） | 差异 |
|---|---|---|---|
| branch | feat/artifact-market | （收工复测：feat/artifact-market） | 无 |
| HEAD | de848821c1aeeb001e0f96f74d6934c529e48dd7 | （收工复测：同） | 无 |
| porcelain -uall | 143 行 / 0 staged | （收工复测：144 行 / 0 staged） | **唯一差异 = 本报告文件（新增 untracked）** |
| 生产代码/测试/既有文档 | — | 零改动 | ✓ 只读纪律 |

## 11. Phase 1B 实施前必须解决的接口问题清单（汇总）

均已在 §4.4 给出推荐值，实施开工前逐项确认即可（非阻塞本设计轮）：

1. **M-1** 触发锁 engine 实例归属（推荐：复用并改名 `cronLockEngine`）。
2. **M-2** 契约第 4 参必填性 + entry 参数收窄必填（推荐：均必填，类型强制移交链）。
3. **M-3** entry.ts:115 死代码出口处置（推荐：删除；E12）。
4. **M-4** 测试 worker token 获取方式与既有调用点迁移清单锁定（cronB1InstanceWorker:57-58、cronB1Reliability:320-324、cronMultiInstance:49-62 + entry.ts:26/:120/:131 + cronTools.ts:386/:402/:426）。
5. **M-5** §8.1 业务侧屏障钩子接口形态（推荐：`checkAndFire(root, hooks?)` 可选参数，两锚点；异常注入走盘面预置零代码）。

**最终状态：设计评审完成，等待实施授权。本轮未开始任何编码。**
