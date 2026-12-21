# Automation 调度可靠性设计：A4 触发阻塞 / A5 挂死传染 / A6 错过留痕

- 日期：2026-11-04（设计轮）／2026-11-05（对抗性审查轮，§十三~§二十）
- 性质：**分析与设计轮交付物**（两轮均零业务代码改动；方案经审核后才实施）
- 基线：分支 `feat/artifact-market`，HEAD `de84882`（实测），工作区含 A7 修复轮 16 个改动文件（原样保护，全程未执行 reset/checkout/clean/stash）
- 证据约定：**[源码]** = 附文件:行号的源码事实；**[复现]** = 本轮实测（脚本 `node_modules/.tmp-defense-repro/repro-a456.ts`，bun 运行，不入库）；**[既有测试]** = 已入库回归测试实测；**[审计]** = `docs/AGENT_TURN_TIMEOUT_CANCELLATION_AUDIT.md`（2026-11-04，行号与结论已抽查复核）
- 缺陷编号对应：A4/A5/A6 即缺陷档案 [AUTO-003](./AUTOMATION_FAILURE_CASES.md)（队头阻塞/挂死传染/错过无痕三形态），回归锚点 = T2/T3

---

## 一、当前架构与真实调用链

### 1.1 调度侧（cronTools.ts）

```
registerCronRunner (cronTools.ts:60-73)
  setInterval 60s → void checkAndFire(root)   ← fire-and-forget，并发可重入；timer.unref

checkAndFire (cronTools.ts:247-285)
  ① loadCrons(root)                    ← 磁盘快照，本次调用的全部判断基于它（:250）
  ② now = new Date()                   ← 循环外一次性捕获（:251）
  ③ for...of 逐任务：
       paused / schedule 非法 → skip
       lastFiredAt 55s 去重（:256）
       cronMatchesNow(schedule, now)（:257，5 字段分钟粒度精确匹配）
       acquireCronFireLock（:259，失败=另一实例/重叠 tick 持有 → skip）
       命中：cron.lastFiredAt = now（:261，仅内存）
       ★ await cronRunnerCallback(prompt, schedule, entry)（:264）＝ 等待完整 run 终态
  ④ 循环尾：fresh 重读磁盘按 id 合并 lastFiredAt → saveCrons（:269-280）
     finally 释放全部本次触发的锁（:281）
```

### 1.2 执行侧（entry.ts，host 进程）

```
cronRegister 回调 (entry.ts:112-127)
  await submitCronRun(...)     ← 受理 + 等终态
  await done                   ← ★ 等完整 run（A4 阻塞的直接来源）
  recordFailureStreak(...)     ← done 之后写 crons.json（failStreak/自动暂停）

submitCronRun (entry.ts:48-110)
  startRun(...)                ← 受理即落盘 runs.jsonl status:'running'（cronRuns.ts:37-50）
  submit(...)                  ← submitOnce 受理即返回 AcceptedTurn（不等回合）
  done = raceTurnOutcome(waitTurnOutcome(runId), timeoutMs, onTimeout)  ← 唯一任务级墙钟
       onTimeout → turn.cancelled + manager.abort(sessionId)（entry.ts:67-74，真实取消链）
  done → finishRun(succeeded/failed/skipped/cancelled/timed_out)（:95）→ failStreak 语义见 cronRuns.ts:101-115

submitOnce (entry.ts:243-368)
  turns.has(sessionId) → 409 busy（:254）
  manager.run 异步执行 → 收尾 IIFE finally 释放回合槽（:354-364）

cron.runNow 手动路径 (entry.ts:475-486)
  await accepted 受理即返回 IPC；★ lastFiredAt 手动盖写并立即 saveCrons（:482-483）
  —— 手动路径已经演示了「受理即落盘」的正确时机
```

### 1.3 关键结构事实 [源码]

| # | 事实 | 位置 |
|---|---|---|
| F1 | 调度循环 await 完整 run：阻塞链 = cronTools.ts:264 → entry.ts:117 `await done` | cronTools.ts:264、entry.ts:116-117 |
| F2 | **引擎层不消费 timeoutMs**（AgentEngine/SessionManager/query 全文 grep 0 命中）——任务级墙钟只存在于宿主 raceTurnOutcome 一层 | grep 实测；cronRuns.ts:121-146 |
| F3 | timeoutMs 缺省 → `clampTimeoutMs` 返回 undefined → 不限时 | cronLimits.ts:20-25 |
| F4 | CronEntry 无 nextRunAt / maxRuns / onceAt；lastFiredAt 是唯一调度状态 | cronTools.ts:17-52 |
| F5 | lastFiredAt 落盘时机 = 整轮循环结束（自动路径）；触发到落盘之间磁盘上是旧值 | cronTools.ts:261 vs 269-280 |
| F6 | 锁文件 `{pid, acquiredAt}` 在 await 回调**之前**抢占；holder 活则跳过、死则接管 | cronTools.ts:166-186 |
| F7 | finishRun 按 runId 改写、无状态校验（可覆盖已终态 run）；当前唯一调用点单次收割 → latent | cronRuns.ts:53-99；审计 Q9 |
| F8 | runs.jsonl 无任何恢复/标记逻辑；`recoverInterruptedTurns` 只恢复会话转录，不触碰 cron run | entry.ts:420；grep finishRun 调用点仅 entry.ts:95,101 |
| F9 | 审批挂起有 10 分钟看门自动拒绝（防一种挂死形态） | entry.ts:170,189-197 |
| F10 | 优雅停机：stopping → stopCronRunner + turn.cancelled + abortAll（无 cron run interrupted 留痕） | entry.ts:626-629 |

---

## 二、A4/A5/A6 复现证据

### 2.1 A4 队头阻塞（两种形态 + 一个新发现）

**形态 1：单次调用内串行排队** [既有测试 T2 pin，本轮复跑确认绿]
- `tests/automationDefenseRegression.test.ts:141-159`：A 跑 600ms，B 在 A 后面 → `bStart >= aEnd`（B 等 A 完整 run）。触发 = `await cronRunnerCallback`（F1）。

**形态 2：长任务跨 tick 后，一次性任务静默丢失本次执行** [既有测试 T3 pin#2]
- `tests/automationDefenseRegression.test.ts:198-206`：schedule=上一分钟 → 新 tick `fired=[]`、runs.jsonl 无痕迹。机制：每个 tick 的 `cronMatchesNow` 用该 tick 的新 now（cronTools.ts:251+257），上一分钟的匹配窗口已过；无补偿逻辑。
- 真实进程内形态：A 跑 >60s 占住 tick#1，B（每日 9:30 型）的窗口在 tick#2 已过 → B 今天这次执行静默丢失（无任何记录）。

**★ 形态 3（新发现，缺陷档案未记录）：重叠 tick 同窗口双跑** [复现，repro-a456.ts TICK 段]

```
A、B 同分钟（每分钟 cron），A 回调 2.5s，tick#2 在 +300ms 重入：
tick#2 fired: [B]              ← B 由 tick#2 触发（tick#1 卡在 A）
trace:
  start A @+6ms
  start B @+310ms   ← tick#2 触发 B（第一次）
  end   B @+310ms   ← B 立即完成，tick#2 循环尾 saveCrons + 释放 B 锁
  end   A @+2507ms
  start B @+2508ms  ← ★ tick#1 循环到达 B：再次触发（第二次！）
  end   B @+2508ms
```

根因链 [源码]：tick#1 的判断全部基于 `loadCrons` 的**过期内存副本**（F1③①）——B.lastFiredAt 仍是 undefined → 55s 去重失效（cronTools.ts:256 检查的是副本）；而 B 的锁已被 tick#2 释放（cronTools.ts:281）→ 抢锁成功 → 双跑。真实触发条件：**A 的执行时长 > 一次 tick 间隔，且 B 在另一 tick 中先完成**——「长任务 + 快任务同分钟」即命中（如 A=90s 简报、B=5s 提醒，则 B 每天双跑）。后果：副作用×2（双邮件/双写文件/双推送）。

> 该缺陷随 A4 改造自然消灭（见 §六-1：受理即落盘 lastFiredAt 后，重叠 tick 的 55s 去重生效），但必须单独立回归测试防退化（§十-3）。

### 2.2 A5 挂死传染

**挂死回调阻塞调度** [既有测试 T3 pin#1]：H1 永不 resolve → `checkAndFire` 1.5s 不返回、H2 未受理（`tests/automationDefenseRegression.test.ts:181-196`）。真实挂死形态 = timeoutMs 缺省（F3）+ turn 挂死（provider 流停滞，[审计] Q2：流读取零超时、keepalive 假活永不超时）→ `done` 永不 resolve → F1 链卡死。

**挂死任务的自身停摆边界 = 进程重启** [复现，repro-a456.ts LOCK 段]

```
H1 挂死 + H2 每分钟；tick#2 在 +300ms 重入：
tick#2 fired: [H2]            ← H2 不受传染（每分钟 cron 仍命中新 now）
H1 锁文件: 存在 holderPid=31136 (本进程=31136)   ← 锁永不释放（释放代码在循环尾，:281，永远到不了）
磁盘 H1.lastFiredAt: MISSING  ← 触发标记未落盘（F5）
```

即：挂死 H1 后，H1 自身被锁钉死（后续 tick 全部 skip，直到进程重启锁被接管）；同分钟的**每日型**任务则走 §2.1 形态 2 静默丢失；每分钟型任务由重叠 tick 接管不受影响。传染的真实边界比档案描述更细：**不是「后续所有任务永不执行」，而是「同一调度窗口的后续任务按其 cron 粒度分别表现为排队延迟（形态 1）/静默丢失（形态 2）」**。

**超时机制现状（A5 逐问的机制面）**：

| 环节 | 超时 | 证据 |
|---|---|---|
| 任务级墙钟 | ● `raceTurnOutcome`，钳 [10s, 2h]，**缺省=不限时** | cronRuns.ts:121-146、cronLimits.ts:20-25 |
| 引擎回合 | ⛔ 无墙钟；maxTurns=25 仅轮数 | grep 0 命中（F2）；query.ts:186 |
| 模型调用 | ⛔ 流读取零超时（4 处 `reader.read()` 裸循环）；请求建立期仅重试链 | [审计] Q2/§三表 |
| 工具调用 | ● Bash 120s/600s、MCP 30s、WebFetch/Search 15s、wait_agent 30s、Agent 等待 1h | [审计] §三表 #3-8 |
| 审批挂起 | ● 无人值守 10min 自动拒绝 | entry.ts:170,189-197 |

**「真正取消」三档评估**（回应「不能仅 Promise.race 就宣称真正取消」）：

1. **不再等待结果**：✅ `raceTurnOutcome` 到点即 resolve `{reason:'timeout'}`，不等底层（cronRuns.ts:128-133）。
2. **停止后续执行**：✅ 真实传导——onTimeout → `manager.abort` → `engine.abort`（AgentEngine.ts:622-635 实读）→ AbortController → query 竞态泵即时唤醒（query.ts:805）→ fetch 中断（AbortError 不重试）→ 工具 siblingAbort 级联 + Bash 杀进程树（taskkill /T /F）→ pending 审批全拒。[审计] §三取消链，本轮抽查 AgentEngine.ts:622-635 一致。
3. **真正终止底层任务**：⚠ **部分**——AbortSignal 感知的环节真停（fetch/Bash/子代理同步委派）；三个披露边界：无信号工具（Write/Edit/Read）副作用照常完成、结果被合成「已取消」（[审计] Q7）；spawn_agent 后台子代理不级联，继续消耗资源（Q5，有意设计）；极端情况下 abort 若无效（fs 挂死类），done 已按 timeout 收敛、turn 槽泄漏至该会话后续全 409→skipped（[审计] Q8 变体）。

**超时后的状态与记录**：✅ `finishRun('timed_out', '执行超时（Xms），已中止')` + cron-run 推送 + `shouldCountFailure`（timed_out 计连续失败，skipped/cancelled 不计）→ 达 5 次自动暂停（cronRuns.ts:101-115,148-168）。**竞态面**：完成先到即 clearTimeout 不双写（cronRuns.ts:135-144）；反向风险 = Q3 迟到 abort 翻转显示态 + Q9 finishRun 无幂等锁（F7，latent）。

### 2.3 A6 错过无痕

**上一分钟错过无补偿无记录** [既有测试 T3 pin#2，见 §2.1 形态 2]。

**受理后进程退出 → 孤儿 running** [复现，repro-a456.ts ORPHAN 段 + 源码]

```
startRun 落盘 {"status":"running","startedAt":"..."} 后不再有 finishRun：
「重启后」读到的记录: running   ← 无 interrupted/missed 标记逻辑（F8）
UI: ScheduledTasksView.tsx:70-91 running 状态点 = 橙色 animate-pulse 动画
    → 孤儿 running 会让任务卡永久「运行中」假象
新实例 tick fired: []  ← 本进程内锁按 pid 判活跳过；
                        真重启（pid 死）→ 接管放行 [既有测试 cronMultiInstance.test.ts 实测]
```

**重复执行窗口** [复现 LOCK 段 + 源码推演]：触发标记 lastFiredAt 在 run 全程内不落盘（F5）→ 若进程在 run 进行中退出，磁盘 lastFiredAt 仍是旧值 → 重启后 55s 去重失效（cronTools.ts:256）+ 锁接管（F6）→ **下一个 cron 命中的 tick 将重复执行该任务**（副作用×2）。即现状防重语义：run 存活期间由锁保证 at-most-once；**run 与进程同寿命**——进程死亡则防重状态一并丢失。

**逐问小结**：触发时间靠每 tick 现算（无 nextRunAt 持久化，F4）；lastFiredAt 落盘时机见 F5；发现未受理退出=无痕（锁文件 acquiredAt 是唯一线索但非留痕）；受理未完成退出=孤儿 running；重启无恢复（F8）；无 missed/interrupted 状态语义（CronRunStatus 仅 6 态，shared/types.ts:250）；防重复见上。

---

## 三、当前状态模型

```mermaid
stateDiagram-v2
    [*] --> Matched: tick 命中(去重+锁)
    Matched --> Running: startRun 落盘 running + submit 受理
    Running --> succeeded: finishRun
    Running --> failed: finishRun
    Running --> skipped: 409 busy
    Running --> cancelled: aborted(用户/停机)
    Running --> timed_out: 墙钟到点 abort
    Matched --> [*]: 未命中任务无任何状态
    note right of Matched
        缺口：Matched→Running 之间无持久化；
        lastFiredAt 要等整轮循环结束才落盘；
        进程死亡 → Matched/Running 全部蒸发
    end note
```

- 状态写者：`running`/终态=宿主 submitCronRun（runs.jsonl）；`failStreak/paused/disabledReason`=宿主收割（crons.json）；`lastFiredAt`=调度器（crons.json，延迟落盘）。
- 无「错过」「中断」「待恢复」概念；`skipped` 已被 busy-409 语义占用。

## 四、目标状态模型

```mermaid
stateDiagram-v2
    classDef good fill:#e8f5e9,stroke:#2e7d32
    classDef warn fill:#fff8e1,stroke:#f9a825
    classDef bad fill:#ffebee,stroke:#c62828
    [*] --> Matched: tick 命中
    Matched --> Fired: ★lastFiredAt 即时落盘(A4) [good]
    Fired --> Accepted: startRun(running)+submit
    Fired --> Missed: 受理失败/进程退出窗口(A6) [bad]
    Accepted --> Running
    Running --> succeeded
    Running --> failed
    Running --> skipped
    Running --> cancelled
    Running --> timed_out: ★缺省墙钟(A5) [warn]
    Running --> interrupted: 优雅停机标记/崩溃超龄语义(A6) [bad]
    Fired --> Running: 跨重启补偿执行(决策项,默认不做) [warn]
```

图例：🟩 绿=Fired（新增的持久化点，A4 核心）；🟨 黄=timed_out 语义从「可配」升为「缺省即有」；🟥 红=Missed/Interrupted（新增枚举，A6）。虚线补偿执行为决策项，默认仅留痕。

| 状态 | 写者 | 持久化 | 触发条件 |
|---|---|---|---|
| Fired | 调度器 → crons.json lastFiredAt | **必须**（即时） | 去重+cron+锁三关通过 |
| Accepted(running) | 宿主 → runs.jsonl | 必须 | submitCronRun 受理 |
| 终态 6+2 种 | 宿主 → runs.jsonl | 必须 | run 收敛 / 停机 / 启动检测 |
| Missed | 启动钩子 → runs.jsonl | 必须 | 重启检测：错过的匹配窗口 |
| Interrupted | shutdown 处理器落盘 / 崩溃走查询层超龄语义 | 落盘（优雅停机）/只读推导（崩溃） | 见 §六-3 |

---

## 五、生命周期状态图（跨问题总图）

```mermaid
flowchart TB
    subgraph SCHED["调度器（cronTools.ts）— A4 管：发现→触发→受理，不碰 run 生命周期"]
        TICK["setInterval 60s tick"] --> MATCH{"cronMatchesNow<br/>+55s去重 +锁"}
        MATCH -->|过| FIRE["lastFiredAt 即时落盘（A4 新）<br/>+ 受理窗口锁"]
        MATCH -->|不过| SKIP["无痕跳过"]
        FIRE --> ACCEPT["submitCronRun 受理<br/>（startRun running + submit）"]
        ACCEPT -->|受理完成即返回| NEXT["下一任务/下一 tick"]
    end
    subgraph HOST["宿主执行器（entry.ts submitCronRun）— A5 管：run 生命周期"]
        ACCEPT --> RUN["manager.run 异步执行"]
        RUN --> WT["raceTurnOutcome 墙钟<br/>★缺省默认值（A5 新）"]
        WT -->|完成先到| FIN["finishRun 终态"]
        WT -->|超时先到| AB["manager.abort 真实取消"] --> FIN2["finishRun timed_out"]
        FIN2 -.failStreak.-> PAUSE["连续失败≥5 自动暂停"]
    end
    subgraph RECOVER["启动/停机钩子（entry.ts）— A6 管：留痕与恢复"]
        BOOT["init / cronRegister"] --> SCAN["错过检测：croner prevRun<br/>扫 lastFiredAt 后的匹配窗口"]
        SCAN --> MISS["runs.jsonl + missed（含 missedAt）"]
        BOOT --> ORPH["孤儿 running：<br/>优雅停机=写 interrupted；<br/>崩溃=查询层超龄语义（不改写）"]
        SHUT["shutdown (entry.ts:626)"] --> MARK["活跃 cron run 写 interrupted"]
    end
    FIRE -.防重依赖.-> DE["lastFiredAt 已落盘 →<br/>重叠 tick/另一实例 55s 去重生效<br/>（双跑与重复触发共同防线）"]
```

**职责边界**（避免重复实现）：

| 关注点 | 唯一属主 | 其余方不得做 |
|---|---|---|
| 触发标记/去重/受理互斥 | 调度器（cronTools.ts） | 宿主不写 lastFiredAt（cron.runNow 手动路径除外，语义=手动受理） |
| run 超时/取消/终态/failStreak | 宿主 submitCronRun | 调度器不等终态、不写 runs.jsonl |
| 错过检测/中断标记/补偿决策 | 启动/停机钩子（entry.ts） | 调度循环不做恢复判断（保持毫秒级快） |
| crons.json 并发写 | 统一互斥（§九-2 新增） | 双方各自 read-modify-write 是 A4 改造引入的新风险，必须同批收口 |

---

## 六、最小实现方案

### 6.1 A4：触发与执行解耦（含双跑消灭）

**回调契约拆半**：`cronRunnerCallback` 语义从「等完整 run 终态」改为「受理完成」（毫秒级）。entry.ts cronRegister（112-127）改为：

```ts
registerCronRunner(root, async (_p, _s, entry) => {
  if (!entry) return
  try {
    const { done } = await submitCronRun(entry, root, 'cron')   // startRun+submit 完成即返回
    void done.then((result) => {                                // 终态收割脱离调度调用栈
      if (shouldCountFailure(result)) {
        const streak = recordFailureStreak(root, entry.id, result.ok, loadCrons, saveCrons)
        if (streak.autoPaused) logger.warn('HostCron', `cron "${entry.id}" auto-paused after ${streak.failStreak} consecutive failures`)
      }
    })
  } catch (error) { logger.error('HostCron', 'cron fire failed', error) }
})
```

cronTools.ts:264 的 `await` 保留（现在只等受理）。调度器侧接口签名不变——最小 diff。

**lastFiredAt 持久化与写序（已按 2026-11-05 对抗性审查修订为「受理先行」序列，见 §十四竞态 5）**：每任务命中的持久化序列为——抢锁 → `startRun`（runs.jsonl running 落盘）→ `submit` 受理 → lastFiredAt 同步落盘（「fresh 重读合并 + saveCrons」逻辑从循环尾移入循环体，逐任务执行）→ 释放锁。原设计的「标记后立即落盘 → 再受理」顺序存在**「标记已持久化但执行未受理」的静默丢失窗口**：该窗口内崩溃后，missed 检测按 lastFiredAt 判定「已处理」→ 该次执行永久无痕。受理先行序列下每一步崩溃都可恢复且有痕（锁后崩溃=missed 留痕；受理后崩溃=interrupted 留痕），且与手动路径 `cron.runNow` 的现有时序一致（entry.ts:482-483 就是受理后盖写 lastFiredAt）。效果：
- F5 的 stale 副本窗口消失 → §2.1 形态 3 双跑消灭（重叠 tick 读到新 lastFiredAt，55s 去重生效）；
- A6 重复触发窗口从「run 全时长」收窄到「标记→落盘的毫秒级」；
- 手动路径（entry.ts:482-483）与自动路径时机一致。
- 「不复活已删任务」性质保留：合并逻辑原样搬运（fresh 重读按 id 匹配）。

**锁释放时序（审查修订）**：锁必须在「受理完成 + lastFiredAt 落盘完成」**之后**释放（写序 Y 的最后一步）——若锁先于落盘释放，跨进程另一实例会在「释放后、落盘前」的窗口命中并重复触发。锁职责=覆盖「受理窗口 + 触发标记落盘窗口」；之后的防重交接给已落盘的 lastFiredAt + 55s 去重。

**效果对账**：形态 1（排队）→ B 在 A 受理后立即受理（T2 目标测试 `bStart < aEnd` 激活）；形态 2（跨 tick 丢失）→ tick#1 毫秒级受理 B，不再给 tick#2 抢跑机会（每日型同分钟任务不再丢失）；形态 3（双跑）→ lastFiredAt 在受理完成后即时落盘，重叠 tick 的 55s 去重基于已落盘标记生效；挂死传染 → run 挂死只占自己的会话槽（409→skipped），到 A5 默认墙钟到点收敛，调度循环不受影响（T3 目标测试激活）。

> **审查修订注记（2026-11-05）**：本节持久化时序已由「标记→落盘→受理」修订为「受理→落盘→释放锁」（依据见 §十四竞态 5 与 §十三发现 3）；跨进程互斥方案由进程内 mutex 修订为注册表写锁（§十五）。

### 6.2 A5：无人值守默认墙钟 + 幂等守卫

1. **默认墙钟**：`cronLimits.ts` 新增 `CRON_DEFAULT_TIMEOUT_MS = 30 * 60_000`（30 分钟，在现有 [10s,2h] 界内）；entry.ts:57 改为 `const timeoutMs = clampTimeoutMs(entry.timeoutMs) ?? CRON_DEFAULT_TIMEOUT_MS`。同时 submit 链传给引擎的值保持现状（引擎不消费，F2，无需动）。
   - 存量兼容：旧任务无 timeoutMs 字段 → 从「不限时」变为「30min 上限」——这是**有意的行为修正**（AUTO-003 挂死传染的根源就是缺省不限时），在 CronCreate/CronUpdate 工具描述与渲染层表单默认值同步注明「默认 30 分钟」。
   - 决策项 D-A5：是否保留显式「不限时」逃生舱（现状 undefined=不限时的语义消失）。**建议不保留**：无人值守执行必须有界；确需长任务显式传大值（上限 2h；确有 >2h 需求属 A1 一次性任务范畴，不在本轮）。
2. **Q9 幂等守卫**（一行，随本批）：finishRun 读到的状态非 `running` → 直接返回现状不覆盖（cronRuns.ts:72 处加判断）。防未来多收割点/补偿逻辑双写。
3. **边界披露（不在本轮实施，划界引用）**：无信号工具副作用照常完成（[审计] Q7，补偿文案升级属超时审计 Batch 2）；后台子代理不级联（Q5/D2 决策项）；provider 流读取零超时的自愈（Q2/L1 watchdog）属超时审计 Batch 1——**A5 本轮只保证「超时一定会发生且 run 一定收敛」，不重复解决「底层尽快真停」**，两者分层不重叠。

### 6.3 A6：错过留痕与中断语义（复用现有存储，不引新设施）

1. **状态枚举扩展**：`CronRunStatus` 增加 `'missed' | 'interrupted'`（shared/types.ts:250）。消费方适配：UI `RUN_DOT_COLOR`/`statusLabel`/historyFilter（ScheduledTasksView.tsx:70-91,209-228）、邮件 `buildCronRunMail`（missed/interrupted 默认不发邮件——决策项 D-A6b，默认不发）。
2. **重启错过检测**（entry.ts init 钩子，紧邻 :420 的 recoverInterruptedTurns）：对每个未 paused 任务，用 croner `new Cron(schedule).prevRun(now)` 取上一个匹配时刻 M：
   - `M > lastFiredAt` 且 `now - M ≤ 错过窗口`（默认 10min，常量 `CRON_MISSED_WINDOW_MS`）→ 写一条 `status:'missed', error:'进程未运行，错过 <M 的 ISO 时刻> 的计划执行'` 的 run 记录（**默认仅留痕不补跑**——决策项 D-A6a，见下）。
   - 检测幂等：检测前把 lastFiredAt 推进到 M（或写记录后立即推进）→ 重启两次不会重复记同一窗口。
3. **优雅停机留痕**：entry.ts:626-629 shutdown 分支在 `stopCronRunner()` 后、abortAll 前，对活跃 cron run（turns 里 `cron-` 前缀会话对应的 run——submitCronRun 已持有 run 引用，可维护一个活跃 run 表 `activeCronRuns: Map<runId, {workspace, cronId}>`）调用 `finishRun('interrupted', '应用关停，执行中断')`。次序：先标 interrupted 再 abortAll，避免 abort 收割把状态写成 cancelled（两者语义都合理，interrupted 更如实——实现时以「先标后 abort，收割按幂等守卫跳过已终态」为准，这要求 6.2-2 的幂等守卫先行）。
4. **崩溃孤儿语义**（不落盘改写，查询层推导）：`loadRuns` 返回前对 `status==='running' && startedAt < 进程启动时刻 && 超龄（> 2×CRON_TIMEOUT_MS_BOUNDS 上限 = 4h）` 的条目附加派生字段 `effectiveStatus:'interrupted'`（不改写文件）。不改写的理由：多实例同工作区下，另一实例可能正真实执行该 run（本实例无法区分「我的孤儿」和「邻居的在跑」）——查询层语义是单实例崩溃场景的可靠展示，且无数据污染风险。决策项 D-A6c：若未来引入实例标识可升级为落盘改写。
5. **防重复执行**：错过补偿若采纳「补跑」（D-A6a 选 b），补跑走标准受理路径（标 lastFiredAt=M → 受理），与 6.1 的即时落盘天然衔接，不产生第二套防重机制。

**决策项汇总**：

| # | 决策 | 选项与建议 |
|---|---|---|
| D-A5 | 是否保留显式「不限时」 | 建议不保留（无人值守必须有界，>2h 需求归 A1） |
| D-A6a | 错过补偿：仅留痕 or 补跑 | **建议先仅留痕**（最小可靠）；补跑升级需评估任务幂等性（重复副作用风险与 §2.1 形态 3 同类） |
| D-A6b | missed/interrupted 是否发邮件 | 建议不发（避免重启风暴时刷屏）；可后续加「恢复通知」类摘要 |
| D-A6c | 孤儿 running 落盘改写 or 查询层语义 | 建议查询层（多实例安全性）；引入实例标识后再升级 |

---

## 七、需要修改的文件和模块

| 文件 | 改动 | 批次 |
|---|---|---|
| `src/main/host/entry.ts` | cronRegister 回调拆半（收割异步化）；init 错过检测钩子；shutdown interrupted 留痕；活跃 run 表 | B1/B3 |
| `src/main/agent/tools/cronTools.ts` | 写序重排（受理→落盘→释放锁）；saveCrons 原子替换（tmp+rename）；新增注册表写锁 acquire/release；头注释更新 | B1 |
| `src/main/index.ts` | UI 侧 cron:save/cron:delete 读写序列接入注册表写锁（:668-682） | B1 |
| `src/shared/cronLimits.ts` | `CRON_DEFAULT_TIMEOUT_MS`、`CRON_MISSED_WINDOW_MS` 常量 | B2/B3 |
| `src/main/agent/tools/cronRuns.ts` | finishRun 幂等守卫；（可选）loadRuns 派生 effectiveStatus | B2/B3 |
| `src/shared/types.ts` | CronRunStatus + `missed`/`interrupted` | B3 |
| `src/renderer/src/components/ScheduledTasksView.tsx` | 新状态的颜色点/文案/筛选 | B3 |
| `src/main/notifications/mailer.ts` | 新状态的邮件策略（默认不发） | B3 |
| CronCreate/CronUpdate 工具描述 + 渲染层表单 | timeoutMs 缺省语义「30 分钟」注明 | B2 |
| `tests/automationDefenseRegression.test.ts` | **翻转 T2/T3 过渡期 pin**（同 commit，defense 规则 U14）+ 激活 4 个门控目标测试 + 新增 §十 测试 | 随各批 |

不触碰：PermissionEngine/A7 闸门、query.ts/引擎层、SandboxGuard、nlTaskParse、`src/server` 老树。

## 八、数据结构与持久化迁移

- **crons.json**：无 schema 变更（lastFiredAt/paused/failStreak 已有）。B3 可选：missed 检测推进 lastFiredAt 复用现有字段，无迁移。
- **runs.jsonl**：append-only JSONL，历史行含旧 6 态 → 新增 2 态为**纯扩展**，旧数据零迁移（loadRuns 按行解析，未知状态天然兼容——需确认 UI 端对未知 status 的 fallback：`RUN_DOT_COLOR[status ?? 'none']` 已有 none 兜底，ScheduledTasksView.tsx:87-88）。
- **锁文件**：无变更。
- **活跃 run 表**：进程内存（Map），不持久化——崩溃即失，正因如此崩溃侧走查询层语义（§6.3-4）。

## 九、并发、取消、恢复与幂等风险

1. **[审查修订 2026-11-05] crons.json 多进程写者并发——真实情况比原方案严重**：写者清单（grep 实证）共 7 处、分布在**两个进程**——main 进程 `index.ts:674`（UI cron:save）/`:681`（UI cron:delete）与 host 进程（cronTools.ts:279/335/383/416、entry.ts:483 经 recordFailureStreak:120）。**单实例下 UI 编辑任务与后台调度落盘就是双进程并发写**，不是原方案假设的「双实例边缘场景」。实测（§十三-2）：两进程无锁并发 RMW 各 400 次 → **丢 400 次（50%）+ 每进程 300 次撕裂读取**（读到写一半的 JSON；后果=loadCrons catch 返回空数组→整个注册表被当作空、任务全部「消失」）；加 wx 写锁文件后 0 丢 0 撕裂。同进程对照：loadCrons/saveCrons 全同步 fs（cronTools.ts:133/143），双 async 写者交错 0 丢失——**JS 单线程 + 同步 RMW 天然原子，原方案的进程内 Promise 队列 mutex 是过度设计，删除**。最终对策：**跨进程注册表写锁 `crons.json.lock`**（复用 acquireCronFireLock 的 wx+pid 判活+接管模式，~20 行），**全部 7 个写者的读-改-写序列都必须持锁**；进程内不需要任何互斥。见 §十五。
2. **[审查修订 2026-11-05] 跨进程写并发——原「已处理」判断错误**：「保存前重读合并」+ 触发锁只防「同任务双触发」，**不防多进程交错的全量覆盖写**（实测：50% 丢更新+撕裂，见 §十三-2）。对策见 §十五（跨进程注册表写锁）；合并逻辑在锁内继续生效（「不复活已删任务」语义载体）。多实例双触发防线（触发锁 + 55s 去重）不变，且因即时落盘而更强。
3. **[保留] 取消/超时竞争**：单 Promise settle + 幂等 commitTurn + intercept 单点终态（[审计] §四-F 已证健全）；timed_out→abort→aborted 落盘链实测自洽。Q3 迟到 abort（显示层）与 Q9（B2 修）不在本设计重复。
4. **[新] 优雅停机与收割竞争**：shutdown 先标 interrupted、abort 收割后到 → 幂等守卫跳过（6.3-3 依赖 6.2-2 先行）；反向次序（收割先写 cancelled）则 interrupted 不落盘——语义仍可接受（cancelled 亦为非成功终态），验收测试锁定先标后 abort 的次序。
5. **[新] 错过检测误报面**：croner prevRun 与 cronMatchesNow 的匹配语义必须同源校验（cronMatchesNow 先归零秒再 match，cronTools.ts:238-241；prevRun 同 pattern 粒度）→ B3 加一致性测试（同一 schedule 的 prevRun 结果必须 cronMatchesNow 命中）。DST/本地时间语义沿用 croner（cronTools.ts:14 头注释）。
6. **[保留] 挂死 run 的会话槽占用**：A4 后挂死只占自己会话（409→skipped 每 tick 一条 runs 记录，30min 挂死=30 条噪声）。可选优化（不在最小集）：受理前探测 busy 则不 startRun——entry.ts 侧 `turns.has(sessionId)` 可直接判，留待实施时定（记录为 B4 候选）。

## 十、测试方案与验收标准

**既有锚点（不重复创建，只翻转/激活）** [既有测试现状：22 pass / 6 skip / 0 fail，本轮复跑确认]：

| 编号 | 现状 | 实施后 |
|---|---|---|
| T2 pin（bStart≥aEnd） | 过 | **B1 同 commit 翻转删除**（注释即验收清单） |
| T2 目标（B 在 A 完成前受理） | CAP 门控 skip | B1 激活 `bStart < aEnd` |
| T3 pin#1（挂死阻塞 1.5s） | 过 | B1+B2 后翻转：调度不再被挂死回调阻塞 |
| T3 pin#2（错过无痕） | 过 | B3 翻转：missed 记录出现（CAP_MISSED_TRACE 激活） |
| T3 目标 CAP_HANG_GUARD ×2 | skip | B1/B2 激活 |
| cronMultiInstance / cronRuns / readFirstAndCron 等 11 套件 | 全绿 | 回归保持绿 |

**新增测试**（全部新增文件/用例，不删不改既有断言）：

1. **T-A4-tick**（B1，bun）：复现 §2.1 形态 3 固化——A 长 B 快 + 重叠 tick，断言改造后 B 恰触发一次（双跑消灭回归）。
2. **T-A4-persist**（B1）：命中后立即 `loadCrons` 可见 lastFiredAt（即时落盘）；触发期间删除另一任务不被复活（合并性质保留）。
3. **T-A5-default**（B2，单元+集成）：缺省 timeoutMs 的任务 run 在 30min 内收敛为 timed_out（单元：clamp 缺省回落；集成：注入小值路径验证 raceTurnOutcome→abort→finishRun 链——既有 automationRunLimits.test.ts 的竞速模式扩展）。
4. **T-A5-idem**（B2）：对已终态 run 二次 finishRun 不覆盖（= [审计] U6，此处落地）。
5. **T-A6-missed**（B3）：种 lastFiredAt=旧值 + schedule=上一分钟 → init 检测后 runs.jsonl 出现 `missed`（CAP_MISSED_TRACE 绑定此实现激活）；二次检测同窗口不重复记录（幂等）。
6. **T-A6-shutdown**（B3，集成）：活跃 cron run + shutdown → interrupted 落盘、且不被随后 abort 收割覆盖。
7. **T-A6-orphan-view**（B3）：超龄 running 经 loadRuns 得 effectiveStatus='interrupted'，文件未被改写。
8. **T-A6-noDoubleFire**（B3，若采纳补跑则必做；仅留痕则退化为 missed 幂等）：检测/补偿不产生双重触发。
9. **T-reglock**（B1）：跨进程注册表写锁测试——两个子进程并发 RMW crons.json（无锁=复现丢更新/撕裂；有锁=零丢失零撕裂），模式同本轮实测②脚本（`node_modules/.tmp-defense-repro/review-cron-race.ts`）；另锁接管（持锁进程退出后另一进程可接管）。
10. **T-e2e-regression**（B1 后一次性）：既有 `e2e/cron-gate.e2e.spec.ts` 全量复跑（它依赖真实调度入口，A4 改动触碰 submitCronRun 契约）——全绿为门禁。

**验收标准**：上述全部绿 + 13 套件合跑保持 0 fail + typecheck 0 错误 + T2/T3 全部 pin 翻转无残留 + 双跑回归（T-A4-tick）绿。行为验收口径：同分钟多任务全部受理且互不推迟；任一 run 挂死不超过默认墙钟且不传染；进程重启后错过窗口留痕、活跃 run 有终态、同任务不双重执行。

## 十一、分批实施顺序

| 批次 | 内容 | 前置 | 主要风险 |
|---|---|---|---|
| **B1（A4 核心）** | 回调契约拆半 + 写序重排（受理→落盘→释放锁，§十四-5）+ lastFiredAt 循环内落盘 + saveCrons 原子替换 + **跨进程注册表写锁（全部 7 写者接线，含 main 进程 index.ts:674/681）** + T-A4-tick/T-A4-persist/T-reglock + T2 翻转激活 + e2e 回归 | 无 | main 进程接线需跨进程改动（IPC 无需新增，锁是文件级）；e2e 契约面触碰 → 全量复跑 |
| **B2（A5）** | CRON_DEFAULT_TIMEOUT_MS + finishRun 幂等守卫 + 描述/表单默认值注明 + T-A5-default/T-A5-idem + T3 pin#1 翻转、CAP_HANG_GUARD 激活 | B1（挂死不阻塞后，墙钟才只影响自身） | 存量任务从「不限时」变 30min 上限（有意修正，需在提交信息与工具描述明示）；误杀长任务面 = 上限 2h + 可配 |
| **B3（A6）** | 状态枚举 +2 + UI/邮件适配 + 重启错过检测 + shutdown 留痕 + 孤儿查询语义 + T-A6-* + T3 pin#2 翻转、CAP_MISSED_TRACE 激活 | B2（幂等守卫先行，§九-4） | prevRun 匹配语义一致性（§九-5 测试锁）；多实例孤儿误判（已用查询层语义规避） |
| B4（可选） | busy-skip 噪声控制、补跑策略（D-A6a=b）、恢复通知邮件 | B3 | 每项独立决策 |

每批独立可交付、独立可回滚；批内「行为改动与断言翻转同 commit」（defense 规则 U14）。

## 十二、明确不做的事情

1. 不引入消息队列/分布式任务系统/新调度库——setInterval + cronMatchesNow + crons.json + runs.jsonl 全部保留，只改时机与契约。
2. 不做跨进程「精确一次」语义——多实例维持「锁 + 55s 去重 + 即时落盘」的尽力去重；单机桌面场景下重复概率已被压到毫秒窗口。
3. 不动 A7 权限闸门（PermissionEngine/setSessionCronContext 链路）与既有 e2e 权限场景断言。
4. 不实施 A1（一次性/有限次任务）；>2h 执行需求明确归属 A1 范畴。
5. 不改交互回合超时/provider 流 watchdog/子代理级联（超时审计 Batch 1/2 范围，本设计只划界引用 Q2/Q5/Q7）。
6. 不重构引擎/turn 生命周期，不新增 UI 大状态（missed/interrupted 仅扩展 run 枚举与展示点）。
7. 不修改既有回归测试的现存断言（pin 翻转 = 删除锚定旧行为的断言并以目标测试接替，属 U14 允许且要求的「同 commit 翻转」）。
8. 本轮（分析设计轮）不实施以上任何代码改动。

---

# 对抗性审查（2026-11-05 第二轮：审查与完善）

> 审查对象：上文 §一~§十二 的原始设计。审查方式：八竞态逐个推演 + 全部写者 grep 枚举 + 三个机制实测（脚本 `node_modules/.tmp-defense-repro/review-cron-race.ts` 与 rename 压测，bun 运行，不入库）。审查产出了**三个推翻原方案的结论**（§十三），相关正文（§6.1/§9-1/§七/§十/§十一）已同步修订并标注「审查修订注记」。

## 十三、对抗性审查发现

**发现 1（BLOCKER）：crons.json 的真实写者是 7 处、分布在两个进程，单实例下就是双进程并发**。原设计只把跨进程竞争当作「双实例同工作区」的边缘场景。grep saveCrons 实证：main 进程 `index.ts:674`（UI cron:save）/`:681`（UI cron:delete）+ host 进程 5 处（cronTools.ts:279/335/383/416、entry.ts:483；entry.ts:120 经 recordFailureStreak 间接）。用户在 UI 编辑任务的同时后台任务完成写 failStreak——这是常规操作时序，不是边缘场景。

**发现 2（实测证据）：跨进程无锁并发写 = 丢更新 + 文件撕裂**。两个进程对同一 crons.json 各做 400 次「读→+1→写」（无锁）：最终 800 次更新丢 **400 次（50%）**，且每进程 **300 次撕裂读取**（读到写一半的 JSON）。撕裂的现实后果比丢字段更重：`loadCrons`（cronTools.ts:132-138）对坏 JSON catch 返回 `[]` → 调度器当轮无任务可调度、UI 任务列表清空——整个注册表被静默当作不存在。加 wx 写锁文件后：**0 丢 0 撕裂**（同脚本对照）。

**发现 3（推翻原方案）：进程内 mutex 是过度设计，删除**。`loadCrons`/`saveCrons` 全部是同步 fs 调用（cronTools.ts:133/143），单进程内 RMW 序列无 await 穿插——JS 单线程下天然原子。实测：同进程两个 async 写者交错写（模拟 B1 后调度落盘与 failStreak 收割并发）800 次 **0 丢失**。原 §9-1 的 `cronRegistryMutex`（Promise 队列）无保护对象，删除；互斥需求只在进程间成立。

**发现 4（REQUIRED 细节）：finishRun 幂等守卫的返回值语义**。entry.ts:95 `finishRun(...) ?? run`——守卫拒绝时返回 null 会使 `finished` 回退为**原始 running 记录**并 push 给 UI（:96），把已落盘的 interrupted/cancelled 终态在界面上盖回「运行中」。守卫拒绝时必须**返回盘上现存终态记录**而非 null。

**发现 5（BLOCKER 修订）：B1 持久化时序必须为「受理先行」**。原「标记→落盘→受理」顺序存在「lastFiredAt 已持久化但 run 未受理」的崩溃窗口：重启后 missed 检测按 lastFiredAt 判「已处理」→ 该次执行永久静默丢失。受理先行（§6.1 修订版）下窗口逐段可恢复且有痕，并与手动路径现有时序一致（entry.ts:482-483）。

## 十四、B1 并发一致性结论（八竞态逐个裁决）

| # | 竞态场景 | 机制与结论 | 重复执行 | 丢任务 | 覆盖他人更新 | 永久锁 | 可恢复 |
|---|---|---|---|---|---|---|---|
| 1 | tick#1/#2 同时读到旧数据 | 读旧数据本身无害——裁决权在触发锁（wx 原子创建，cronTools.ts:170 [源码]）；两 tick 只有一个抢到 [既有测试 cronMultiInstance + repro-a456 LOCK 段] | 否 | 否 | 否 | 否 | ✓ |
| 2 | tick#1 获执行权，tick#2 随后 | 两层防线：锁（受理窗口全程持有，含受理后落盘段）+ 已落盘 lastFiredAt 的 55s 去重 [复现 LOCK 段 tick#2 skip 实测] | 否 | 否 | 否 | 否 | ✓ |
| 3 | 持锁期间进程崩溃 | 锁残留 + holder pid 死 → 下一触发方接管 [既有测试实测]；lastFiredAt 已落盘（写序 Y）→ 55s 去重防重 | 否（毫秒窗口除外，见 §十八） | 否（run 已受理→interrupted 留痕） | 否 | 否（接管） | ✓ |
| 4 | 写入中途崩溃（写撕裂） | **现状即存在**：saveCrons 直接 writeFileSync 目标文件 [源码 cronTools.ts:143]；撕裂文件 → loadCrons 返回 [] → 注册表全灭。对策=**tmp+rename 原子替换**（实测①：Windows renameSync 覆盖成功，3 秒高频替换+并发读 0 撕裂）；B1 写频升高使该窗口面积增大，从「存量 P0」升级为 B1 REQUIRED | 否 | **是（注册表全灭，现状级）** | — | 否 | ✓（替换后） |
| 5 | 持久化完成、受理前崩溃 | 仅存在于旧时序；**写序 Y（受理先行）消除该窗口**：锁后崩溃=无痕→missed 留痕；受理后崩溃=interrupted 留痕 [推演，判据见 §十六] | 否 | 否（改造前=是，永久无痕） | 否 | 否 | ✓ |
| 6 | 受理后、执行记录落盘前崩溃 | 顺序为 startRun（appendFileSync）→ submit [源码 entry.ts:50-61]——受理记录先于 submit，不存在「受理后无记录」；startRun 本身失败（磁盘满）→ 回调 catch 日志，该窗口留痕缺失→missed 检测兜底（文案注记不精确，可接受） | 否 | 否 | 否 | 否 | ✓ |
| 7 | 两个不同任务并发更新 crons.json | **同进程：不可能**（同步 RMW 天然原子，实测组3 0 丢失）。**跨进程（main↔host、多实例）：真实且严重**（实测组1 50% 丢失+撕裂）。对策=**跨进程注册表写锁**，全部 7 写者 RMW 序列持锁；锁内串行 → 无覆盖 | — | — | 无锁=**是（实测）**；有锁=否 | 否（pid 接管） | ✓ |
| 8 | 锁过期/异常释放，旧持有者仍写 | wx+pid 判活（EPERM 视为活，保守正确 cronTools.ts:161）；接管只发生在 holder 确认死亡后。残余：pid 复用误判活→任务被跳过（丢触发，无痕）至 pid 变化；误判死→双持锁（理论）。**fencing token 在纯文件存储上不可实现**（无原子 CAS）→ 不加，注明残余风险（§十八） | 理论 | 理论（极低概率） | 理论 | 否 | ✓ |

**B1 并发总结论**：八竞态中 1/2/3/6 由既有锁原子性+写序 Y 覆盖；4 靠原子替换（REQUIRED）；5 靠写序重排（BLOCKER 修订）；7 靠跨进程写锁（BLOCKER，实测驱动）；8 不可完全消除（文件存储上限），残余风险披露即可。

## 十五、B1 双写者互斥最终方案（替代原 §9-1）

**不做的**：进程内 Promise 队列 mutex（发现 3，无保护对象）；fencing token（文件存储无原子 CAS）；跨进程文件锁之外的新基础设施。

**做的（两项，均 B1 同批）**：

1. **saveCrons 原子替换**：`writeFileSync(tmp)` + `renameSync(tmp, target)`（同目录同卷）。实测①已验证 Windows 覆盖语义与并发读零撕裂。失败回滚：rename 失败时 tmp 文件残留无害（下次覆盖），目标文件保持旧完整内容——无需额外回滚机制。
2. **跨进程注册表写锁 `crons.json.lock`**：复用 acquireCronFireLock 的成熟模式（`wx` 抢占 + `{pid}` 判活 + 死者接管 + EPERM 保守判活），~20 行新代码（`acquireCronRegistryLock/releaseCronRegistryLock`，实施后升级为 mkdir 目录锁协议，见实施报告与 B1 修复批）。**锁内完成整个「loadCrons→修改→saveCrons」序列，锁外零共享状态**。7 个写者全部接线：调度器落盘（B1 新址）、recordFailureStreak（cronRuns.ts:148-168）、CronCreate/Update/Delete 工具（cronTools.ts:335/416/383）、runNow 盖写（entry.ts:483）、**main 进程 UI cron:save/cron:delete（index.ts:668-682）**、B3 的 missed 推进与 shutdown 写入。锁序：触发锁（如有）→ 注册表锁，单向不嵌套等待，无死锁面。锁持有窗口=同步 RMW（微秒~毫秒），无等待风暴。

**既有防线保留**：「保存前重读磁盘按 id 合并」（cronTools.ts:273-279）在锁内继续生效——它是「不复活已删任务」语义的载体，与写锁正交。

## 十六、B2 超时与取消边界（补充审查结论）

传播链核对 [源码]：`entry.timeoutMs` → submitCronRun（entry.ts:57 clamp）→ raceTurnOutcome 宿主墙钟；→ submit 参数中的 timeoutMs 传入引擎 ctx 后**无任何消费者**（grep AgentEngine/SessionManager/query 0 命中）——引擎/工具/子代理层对任务级 timeoutMs 完全不感知，它们各有独立超时（审计 §三表）。B2 不改变这一结构（符合「任务墙钟只在宿主一层」的职责边界）。

六档语义现状：①停止等待=✅ raceTurnOutcome；②停止后续执行=✅ abort 传导（竞态泵唤醒/流中断）；③取消模型请求=✅ fetch signal（AbortError 不重试）；④取消运行中工具=分级（Bash 真杀树 ✓ / 无信号工具副作用照常完成、结果被合成=审计 Q7 划界）；⑤取消后台子代理=❌ 不级联（审计 Q5/D2，超时审计范围）；⑥迟到结果覆盖终态=双保险：单 Promise settle（timeout 先 resolve 则迟到的 waitTurnOutcome resolve 无效）+ B2 新增 finishRun 幂等守卫。

**finishRun 幂等守卫细则（REQUIRED）**：读到非 `running` → 返回**盘上现存终态记录**（非 null）→ entry.ts:95-96 的 push 推送现存终态，不会把 UI 盖回 running（发现 4）。裁决规则=先到先得：B3 shutdown 先标 interrupted、随后 abort 收割的 finishRun(cancelled) 被守卫拒绝——interrupted 保留（中断是事实，语义正确）。超时 vs 成功 vs 失败同时发生：宿主收割是唯一写者且单次，竞速结构已证自洽（审计 §四-F）。「超时后资源是否一定释放」：abort 生效→收尾 finally 释放 ✓；abort 无效（fs 挂死级）→turn 槽泄漏至进程退出、该会话后续 409→skipped（审计 Q8 变体，DEFERRED：仅补可观测日志）。「无法取消的工具副作用记录」：现状=转录补偿文案「Execution cancelled by user.」不含副作用提示——升级文案属超时审计 Batch 2（Q7），本设计只划界不重复。

## 十七、B3 恢复与幂等结论（补充审查结论）

1. **missed 与 interrupted 判据互斥**（写序 Y 下天然成立）：missed=匹配窗口内 runs.jsonl **无该 cronId 任何记录**（执行尝试从未发生）；interrupted=**有记录**（startRun 已落盘）但无终态（进程死亡）或被 shutdown 显式标记。两者对同一窗口不可能同时成立。
2. **任务状态与运行记录状态不混用**：missed/interrupted 只进 `CronRunStatus`（次级）；`CronEntry`（任务级）不新增字段——「待恢复」不成为任务状态，interrupted 只是历史记录语义，恢复动作（如需）走手动 runNow。保持最小状态面。
3. **孤儿识别**：优雅停机→shutdown 留痕 interrupted（无孤儿）；硬崩溃→runs.jsonl 残留 running→查询层派生 `effectiveStatus='interrupted'`（超龄阈值 >2×timeout 上限=4h，依赖 B2 默认墙钟使 running 超过 4h 必然异常）。多实例安全：不改写文件（另一实例可能正真实执行），只读派生。
4. **防重复生成记录**：missed 检测幂等=写记录后**将 lastFiredAt 推进到窗口终点 M**（经注册表写锁落盘）→ 重启两次不重记；窗口内每任务最多 1 条汇总记录（error 文案含匹配点计数，用 cronMatchesNow 逐分钟统计）。
5. **恢复扫描与执行竞争**：扫描只在 init/工作区挂载时跑一次，且针对**过去的窗口**（prevRun ≤ now-ε）；另一实例正在写的 run 属于当前时刻→记录行不同、无写竞争；扫描写 missed 经注册表写锁与一切写者串行。
6. **lastFiredAt 与 runs 不一致时以谁为准**：原则=**lastFiredAt 是「调度已触发」的权威（防重），runs.jsonl 是「执行事实」的权威（留痕）**。写序 Y 使「lastFiredAt 有/runs 无」的窗口只剩 startRun 自身失败（磁盘故障，微秒级）；「runs 有/lastFiredAt 无」（受理后、落盘前崩溃）→ **B1 实施时补齐的去重判据**：触发前检查 runs.jsonl 最新记录，若 `running` 且 `startedAt - lastFiredAt > CRON_ORPHAN_ACCOUNT_GAP_MS(60s)`（正常受理记账间隔为毫秒级）→ 判定为「未记账孤儿受理」→ 跳过本次触发并将 lastFiredAt 补记账为孤儿 startedAt（同窗口不再重复受理，重启间隔多久都有效）；判据结合真实运行记录+任务 ID，不依赖锁、不假设原子性。残余窗口=startRun 自身失败前的微秒段（该情形无 run 记录 → 正常触发=补偿而非重复）。
7. **查询层展示**：loadRuns 派生 effectiveStatus；UI RUN_DOT_COLOR/statusLabel/historyFilter 增补两态；旧数据零迁移（新枚举纯扩展，UI 已有 `?? 'none'` 兜底，ScheduledTasksView.tsx:87-88）。

## 十八、四项决策最终建议

| # | 建议 | 理由 | 成本/风险 | 用户行为影响 | 数据迁移 |
|---|---|---|---|---|---|
| **D-A5** 不保留显式「不限时」 | ✅ **不保留** | 无人值守必须有界（AUTO-003 传染根源=缺省不限时）；上限 2h；确有超长需求归 A1 一次性任务范畴 | 成本≈0；风险=30min 不够的合法任务被 timed_out（可见、可调至 2h、邮件说明）；存量任务从「不限时」变「30min 上限」=**有意的行为修正**，需在工具描述/表单/提交信息明示 | 是（有意修正） | 无（字段缺省即新语义） |
| **D-A6a** 错过自动补跑 | ✅ **仅留痕** | **手动「立即运行」就是人工补跑通道**（entry.ts:475-486 现成）；自动补跑=任务幂等性不可知下的重复副作用风险（与双跑同类），且需处理多窗口叠加/补跑风暴 | 成本低（留痕）vs 高（补跑需幂等评估+策略引擎）；风险=用户需自行发现 missed 记录（缓解：历史列表可见 missed 状态点） | 新增可见记录（改善） | 无 |
| **D-A6b** missed/interrupted 发邮件 | ✅ **均不发** | 崩溃/重启场景下邮件服务多半同样不可用；重启风暴刷屏；run 结果邮件只对应真实执行 | 成本≈0；风险=用户不知错过（历史可见兜底） | 无（现无此类邮件） | 无 |
| **D-A6c** 孤儿 running 语义 | ✅ **查询层派生 effectiveStatus，不落盘改写** | 多实例下「我的孤儿」与「邻居在跑」不可区分，落盘改写有误标风险；查询层零污染、未来可升级（引入实例标识后再落盘） | 成本=loadRuns 派生+UI 读派生字段（~30 行）；风险=原始 running 数据保留（忠实于事实） | 修复「永久运行中」假象（改善） | 无 |

## 十九、问题分级总表（BLOCKER / REQUIRED / DEFERRED）

| 级别 | 项 | 出处 |
|---|---|---|
| **BLOCKER**（不解决不能实施） | 跨进程注册表写锁 + 全部 7 写者接线（含 main 进程） | 发现 1/2、§十五 |
| **BLOCKER** | saveCrons 原子替换（tmp+rename） | 发现 2/竞态 4 |
| **BLOCKER** | B1 写序重排=受理先行（startRun→submit→lastFiredAt→释放锁） | 发现 5、§十四-5 |
| **REQUIRED**（实施时必须完成） | finishRun 幂等守卫返回现存终态（非 null） | 发现 4、§十六 |
| **REQUIRED** | missed 检测判据=「窗口内 runs 无记录」+ 写后推进 lastFiredAt 幂等 | §十七-1/4 |
| **REQUIRED** | shutdown 留痕次序=先标 interrupted 再 abortAll（依赖守卫先行，B2→B3 顺序） | §九-4、§十六 |
| **REQUIRED** | prevRun 与 cronMatchesNow 匹配语义一致性测试 | §九-5 |
| **REQUIRED** | T-reglock 跨进程写锁测试（复现数字=本轮实测②模式） | §十-9 |
| **DEFERRED**（允许后续迭代） | busy-skip 每 tick 一条 runs 记录的噪声控制（B4 候选） | §九-6 |
| **DEFERRED** | abort 无效致 turn 槽泄漏的可观测日志（审计 Q8 变体） | §十六 |
| **DEFERRED** | Q7 补偿文案升级（属超时审计 Batch 2，本设计只划界） | §十六 |
| **DEFERRED** | pid 复用误判/双持锁残余（文件存储上限，披露不解决） | §十四-8、§十八注 |
| **DEFERRED** | effectiveStatus 落盘改写升级（引入实例标识后） | §十七-3 |

## 二十、分批实施方案（审查修订版）与每批验收标准

批次划分与前置不变（B1→B2→B3→B4 可选），范围按下表修订。**每批独立可交付、可回滚；行为改动与断言翻转同 commit（U14）**。

### B1（A4 核心 + 并发基座）

范围：回调契约拆半；写序重排（受理→落盘→释放锁）；lastFiredAt 循环内落盘；saveCrons 原子替换；跨进程注册表写锁 + 7 写者接线；测试 T-A4-tick / T-A4-persist / T-reglock；T2 pin 翻转+目标激活；cron-gate e2e 全量复跑。

**验收标准（全部自动化断言）**：
1. 同分钟 A(长)/B(快)：`fired=[A,B]` 且 B 的受理时间 < A 的 run 结束时间（T2 目标测试，pin 翻转后 `bStart < aEnd`）。
2. 重叠 tick（A 跑 >1 tick 模拟）：B 恰触发一次（双跑回归 T-A4-tick，对照本轮 repro TICK 段的两次 start）。
3. 命中后 `loadCrons` 立即可见 lastFiredAt；触发期间删除另一任务不被复活（T-A4-persist）。
4. 跨进程并发 RMW（2×400 次）：0 丢失 0 撕裂；持锁进程退出后接管成功（T-reglock）。
5. saveCrons 中途失败注入（tmp 写入抛错）：盘上文件保持旧完整 JSON（原子性）。
6. 既有 13 套件合跑 0 fail；e2e/cron-gate.e2e.spec.ts 全绿；typecheck 0 错误。

### B2（A5 默认墙钟 + 幂等守卫）

范围：CRON_DEFAULT_TIMEOUT_MS=30min；finishRun 幂等守卫（返回现存终态）；工具描述/表单默认值注明；测试 T-A5-default / T-A5-idem；T3 pin#1 翻转、CAP_HANG_GUARD×2 激活。

**验收标准**：
1. 缺省 timeoutMs 的挂死 run：在默认墙钟内收敛为 timed_out 且不阻塞后续任务受理（T3 pin#1 翻转 + 目标测试）。
2. 缺省=30min、钳制 [10s,2h]（automationRunLimits 模式扩展断言）。
3. 对已终态 run 二次 finishRun：现存终态不被覆盖且**返回值为现存记录**（T-A5-idem 含返回值断言）。
4. timed_out 计连续失败、skipped/cancelled 不计（既有 cronFailStreak 保持绿）。
5. 13 套件 + typecheck 绿。

### B3（A6 留痕与恢复）

范围：CronRunStatus +missed/interrupted；UI 三处适配 + 邮件不发；init 错过检测（prevRun+窗口+幂等推进）；shutdown interrupted 留痕（先标后 abort）；孤儿查询层派生；测试 T-A6-missed / T-A6-shutdown / T-A6-orphan-view / 匹配一致性；T3 pin#2 翻转、CAP_MISSED_TRACE 激活。

**验收标准**：
1. 种 lastFiredAt=旧值 + schedule=上一分钟 → init 后 runs.jsonl 出现 1 条 missed（含 missedAt 与匹配点计数）；再次扫描同窗口不重复（幂等）。
2. 窗口内已有 running/interrupted 记录时不产生 missed（判据互斥）。
3. 活跃 cron run + shutdown → interrupted 落盘；随后 abort 收割不覆盖（先标后 abort 次序）。
4. 超龄 running 经 loadRuns 得 effectiveStatus='interrupted'，文件未被改写。
5. 同一 schedule：croner prevRun 结果必须 cronMatchesNow 命中（一致性断言，含 DST 边界日期）。
6. UI 历史筛选含新两态；旧记录（6 态）渲染不受影响；13 套件 + typecheck + e2e 复跑绿。

### B4（可选迭代，不在本方案承诺内）

busy-skip 噪声控制、abort 无效日志、（若产品升级）effectiveStatus 落盘。每项独立决策，验收标准届时随项定义。

---

## 附：工作区对账

- 设计轮（2026-11-04）新增：本文档；复现脚本 `node_modules/.tmp-defense-repro/repro-a456.ts`（不入库）。
- 审查轮（2026-11-05）新增：本文档 §十三~§二十 + §6.1/§9-1/§七/§十/§十一 审查修订；复现脚本 `node_modules/.tmp-defense-repro/review-cron-race.ts` + `review-race-worker.ts`（不入库，结论已固化进 §十三~§十五）。
- 两轮零业务代码改动；16 个既有改动文件逐项原样（开工/收尾 git status 对比一致）；未执行 reset/checkout/clean/stash；未 commit/push。
- 实测基线：T1-T8 回归 22 pass / 6 skip / 0 fail（设计轮复跑确认）；HEAD de84882；无 staged。

- 唯一新增文件：本设计文档 `docs/engineering/defense/AUTOMATION_RELIABILITY_DESIGN.md`；复现脚本在 `node_modules/.tmp-defense-repro/repro-a456.ts`（不入库，随 node_modules 存亡，结论已固化进本文）。
- 16 个既有改动文件逐项原样（开工/收尾 git status 对比一致）；未执行 reset/checkout/clean/stash；未 commit/push。
- 开工实测：T1-T8 回归 22 pass / 6 skip / 0 fail（与上轮一致，未假设沿用）；HEAD de84882；无 staged。
