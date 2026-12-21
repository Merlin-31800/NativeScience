# 锁协议重设计 v2 修订报告（2026-11-05）

> 性质：**纯设计修订，未实施任何业务代码，未进入 Phase 0/1**。被修订对象：`AUTOMATION_LOCK_PROTOCOL_REDESIGN.md`（v1 → v2）。修订依据：第三轮独立审查 `AUTOMATION_LOCK_PROTOCOL_REVIEW.md`（结论 **BLOCK**，F1/F2/F3/F4 + 9 项 P3）。本报告不宣布 PASS——是否满足放行条件由独立 Reviewer 的设计级 delta 复审判定，本报告仅做修订自评与逐条核对。
> 本轮写入仅两份文件：被修订的设计文档 + 本报告。未触碰源码/测试/配置/其他报告；未 commit/push。

## 1. 审查基线

- 分支 `feat/artifact-market`，HEAD `de848821c1aeeb001e0f96f74d6934c529e48dd7`（与第二、三轮审查基线一致，未前进）。
- 开工时 `git status --porcelain` 37 行（19 modified + 18 untracked，无 staged），与第三轮审查报告 §1 记录一致。
- 修订输入已全文通读：第三轮审查报告（201 行）+ 被修订设计文档（v1 全文）。
- 结束时工作区核对：见 §9。

## 2. BLOCK 问题 ↔ 修订位置对应表

| 问题（第三轮） | 严重度 | v2 修订位置（设计文档） | 修订手段 |
|---|---|---|---|
| F1 R1 无复验 → 迟到恢复者销毁活 holder → 可证明双持 | P1 | §4.3 RECOVER_DEAD（RV/RV2/RESTORE）、§3 方案 A「v2 界线」段、§5.1 I3/I4、§5.2 场景 2/5、§5.3、§5.4、§10-3、附录 A2 | 前置复验 + 后验比对 + 违配复原 + 破坏步骤仅证据闭合后可达 |
| F2 迟到 R2/H1 清理按名匹配删新 publisher 的 staged；场景 6 断言失实 | P2 | §4.5 门 C3、§4.3 R2/H1、§5.2 场景 6（更正）、§8.2 T6b | 清理按 mtime 年龄门控，撤销「ENOENT 无操作」论证 |
| F3 release 三缺口（清理未限自有 uuid / unlink 前无复读 / Map 清除语义未定义） | P2 | §4.3 release（RL0-RL4）、§4.5 门 C1/C4、§5.1 I6、§8.2 T-dup-release/T7 | Map 先消费后验证；清理仅自有 session；RL2 即刻复读 |
| F4 pid 假活方向未披露 | P2 | §7 表（假活行）、§10-2、§4.6 可观测性、§8.2 T-obs | 双向披露 + 恢复阻塞限频日志 + 否决心跳交叉验证（附理由） |
| P3 RETRY_BUDGET 退出语义未定义 | P3 | §4.3 预算耗尽分支、§8.2 T-retry-exhaust | return false + WARN 日志 + 无残留断言 |
| P3 PUBLISH 前置未强制 | P3 | §4.3 P0 | 控制流唯一入口 + 步骤级断言守卫 |
| P3 CS 入口复验应为必选 | P3 | §4.3 GATE、§5.1 I8、§5.2 场景 9、§8.2 T-gate | 可选 → 必选 |
| P3 账本崩溃感知未定义 | P3 | §8.1 重放口径 | 崩溃敞口关账规则 + 活重叠断言 |
| P3 T14 缺 Electron Node | P3 | §6.2 三运行时、§8.2 T14 | Electron 内置 Node 跑同一探针矩阵 |
| P3 混合版本共存 | P3 | §4.4 末段、§10-10 | 保证范围如实排除 + 桌面升级全量重启论证 |
| §11-3 证明文本更正 | — | §5.2 场景 2/5/6、§5.3、§7 表、§10 | 全部按第三轮 §8 复核结论重写 |

## 3. 每项问题的修订前后差异

**F1（核心）**
- v1（§4.3 RECOVER_DEAD）：`R1 rename(holder → reaping)` 「OK/ENOENT → 继续（ENOENT = 他人已移走，同样达成『发布名无 holder』）」——无任何内容校验；附录 A2 明确删除 double-check。
- v2：RV（重读 holder，要求字节===快照且 pid 仍判死，否则放弃）→ R1 → RV2（读 reaping 与快照逐字节比对）→ 相等才进 R2/R3；不等 → RESTORE（`link(reaping→holder)` 复原发布名 + CRITICAL 日志 + 中止接管）；ENOENT → 放弃（他人按门 C2 合法清走，证明原 owner 已死）。**残余 µs 窗如实写入 §5.4-二.1 与 §10-3，与方案 A 被否决时的披露标准一致。**
- 措辞：v1 §5.3「失权者……结构性不可能」、I4「结构性不可能（路径路由），不是校验出来的」→ v2 降级为「证据门约束 + 违配可复原」，「结构性」限定于发布侧（I4 发布侧保留）。

**F2**
- v1（§4.3 R2/H1）：「清理目录内全部协议命名残留（.session.* 递归删、reaping/*.staged unlink）」——按执行时刻重枚举即删；场景 6 断言「A 的新目录中不存在这些名字 → ENOENT 无操作；误删=否」。
- v2：门 C2（他人 reaping：内容可读且 pid 判死才删；不可读跳过）、门 C3（他人 session：mtime 年龄 > RECOVER_MS 才删）；场景 6 原论证**显式撤销**，更正为「经准入门过滤后无破坏」+ µs 空窗（L2-P1 之间空实例可被 rmdir，属可用性小损）如实披露。

**F3**
- v1（release）：「best-effort 清理协议命名残留」为 glob 语义；unlink 前无复读；`Map<lockPath, uuid>` 只在 Phase 1 文本提及，无清除语义。
- v2：RL0（Map 无条目 → no-op，幂等锚点）→ RL1（**先消费 Map**，同进程双重/迟到 release 永不触达后续获取者的 uuid）→ RL2（读 holder 即刻复读 uuid 匹配；ENOENT 有界重试等待在位复原）→ RL3（unlink，失败有界重试 + ERROR 日志）→ RL4（仅自有 session，门 C1；rmdir ENOTEMPTY 留给 GC）。

**F4**
- v1：§7 表与 §10.1 只写「判活误判（pid 复用等）→ 误判死后接管照常 → 暂时双开」——单向。
- v2：§10 拆为 1a（假死双开，共同前提残余）与 1b（**假活阻塞**：pid 复用 → 恢复无限期阻断 → 触发锁 cronId 停发 / 注册表写被拒），配 INFO 限频日志（含 pid/ageMs）与 T-obs 测试；并记录「注册表心跳交叉验证」被否决及理由（破坏暂停安全）。

**证明文本（§11-3）**：§5.2 场景 2（补失步推演）/场景 5（补失步归并）/场景 6（撤销原论证）；§5.3 重写为「不存在静默双持路径」的条件化结论；§7 表补假活/在途 reaping/新鲜 session 三行；§10 重写。

**方案 A 自我一致性问题（第三轮判定「标准自我不一致」）**：§3 方案 A 节新增「v2 与方案 A 的界线」段——差别不在窗口存在性（两者都不可消除 µs 窗），而在窗口后果（方案 A=静默销毁；v2=检测+复原+中止+破坏步骤不可达）。

## 4. F1 交错重新推演（按第三轮报告 §4 七步主表，在 v2 协议下逐步走）

原交错（v1 下产生双持）：B、C 同发现旧 holder 死亡 → B 完整接管进 CS → C 停顿恢复后 R1 命中 B 的活 holder → R2 销毁 → R3 删目录 → C 重建发布 → B、C 双持 → B release 静默无操作。

v2 逐步：

| 步 | 原交错动作 | v2 下结果 |
|---|---|---|
| 1 | B、C 各自 E1 读得死 pid（各持同一快照 S） | 同左，双方进入 RECOVER_DEAD 并各持快照 |
| 2 | B: R1→R2→R3→mkdir→P1-P3→进 CS | B 的 R1 前有 RV：重读字节===S 且 pid 仍判死 ✓；R1 后 RV2：reaping<B>===S ✓ → 证据链闭合 → B 合法接管（不变，本就合法） |
| 3 | A mkdir 胜出支线 | 不变，与 F1 无关 |
| 4 | C 停顿后执行 R1 命中 U_B | **分两支**。主支：C 恢复先执行 RV → 重读 holder=U_B ≠ 快照 S → C 放弃回 EVALUATE → 看到 U_B pid 活 → false。R1 不再执行，主交错在 RV 关闭。深停顿支：C 的 RV 读到 S 后再度停顿，恢复后直接 R1 → 命中 U_B（移名成功）→ 进 RV2 |
| 5 | 原：R2 清理销毁 U_B 内容 | 深停顿支：RV2 读 reaping.<C> = U_B ≠ S → **进 RESTORE，R2 不可达**。且任何他人对 reaping.<C> 的清理受门 C2 拦截（内容 pid=B 活 → 跳过），U_B 内容不可被销毁 |
| 6 | 原：R3 rmdir + mkdir + P3 → C 进 CS，双持 | 深停顿支：RESTORE `link(reaping.<C>→holder)` OK（发布名缺席）→ U_B 字节原样复原 → CRITICAL 日志 → C 放弃。窗口内目录={reaping.<C>} 非空 + mtime 新鲜 → 第三方 E 被 E2（fresh→false）/H2（ENOTEMPTY）双重阻断，无法接管。B 仍在 CS、锁字节无损 |
| 7 | 原：B release 读到 C uuid 静默不删 | v2：B release 读到己方 U_B（已复原）→ 正常释放。若 B 的释放恰落「移走→复原」µs 窗 → RL2 ENOENT → 有界重试等待复原 → 复原后正常释放；极窄情形（重试仍败）→ WARN 放弃 → 幻影 holder 残留，自愈边界=B 进程退出（§10-4，可用性，非互斥） |

**结论**：主交错在 RV 关闭；深停顿变体在 RV2+RESTORE 关闭且破坏不可达；双持路径在「探针语义成立」前提下无存留（该前提的诚实性声明见 §5.4）。对应回归测试 = T-desync 变体 a/b（放行前置）。

## 5. R2/H1/release 的作用域证明（逐门推演）

**门 C1（己方条目）**：自己的 session（PUBLISH 成功后自清、release RL4 清）与「内容经 RV2 比对等于自己快照的 reaping」。删除己方条目不影响他人——作用域=自我，无需外部证据。
**门 C2（他人 reaping）**：删除前必须读到内容且 pid 判死。推演三类被删对象：(a) 并发恢复者的 reaping（内容=同一死 holder，判死 ✓ 删）——恰好是场景 5 收敛所需；(b) 竞态在途 reaping（内容=活 holder，pid 活 → 跳过）——保护 RESTORE 的复原素材，同时保护活 owner；(c) 不可读 reaping → 跳过（禁止「不可读即删」，堵死第三轮 §6 指出的「unreadable+age 删」变体路径——该变体若存在，可在 C 停顿 >RECOVER_MS 时销毁在途活 holder）。**残余代价**：永久不可读的 reaping 会阻断该目录恢复（可用性），交由人工/启动清理，不入协议。
**门 C3（他人 session）**：mtime 年龄 > RECOVER_MS 才删。in-flight 获取者的 session 必然新鲜（P1 刚创建）→ 永不被迟到清理击落（关闭 F2/T6b 主变体）；暂停超阈获取者的 session 超龄被清 → 其 P2/P3 ENOENT 干净放弃（fail-safe，场景 4c 既有语义）。目录 mtime 推演确认无绕过：A 处于 P1-P3 期间目录 mtime=A 的 P1 时刻（新鲜），H1 根本不可达（E2 fresh→false）；可达 H1 时 A 的 session 必已超龄或 A 已放弃。
**门 C4（holder 通道穷举）**：holder 的 unlink/rename 调用点仅 release(a)/R1(b)/E2 文件迁移(c) 三处。R1 带 RV+RV2 证据链（§4 推演）；release 带 RL1 Map 消费 + RL2 uuid 复读（其 µs 窗仅 pid 假死下可达，§10-1a 放大器）；E2 仅作用于「lockPath 是文件」的非协议残留。**不存在第四条通道**——实现层面以 helper 集中 + 测试断言调用点枚举。
**release 的 rmdir（RL4）**：仅可能删掉「他人 L2-P1 之间的空实例」（µs 空窗，可用性小损，场景 6 已披露）——他人 P1 一旦建立，目录非空，ENOTEMPTY。

## 6. PID 两向误判分析

**假死（误判活→死）**：机理（kill(pid,0) 语义异常/权限误判）→ 后果=误接管 → 暂时双开；uuid/准入门不能阻止接管本身（接管者视角内合法）。残余定性：一切 holder-file 方案的共同前提；放大器=release 盲 unlink 窗（需嵌套误判）。缓解：无协议内解；方案 C 是唯一根治。
**假活（误判死→活）**：机理（owner 死后 pid 被复用给无关进程 Q）→ isPidAlive=true → 恢复无限期阻断。分锁后果：触发锁=该 cronId 每 tick 静默 skip；注册表锁=updateCrons 失败（上层「try again shortly」）、recordFailureStreak 丢计数（cronRuns.ts:157 无日志——现状缺陷，由 §4.6 日志弥补协议侧观测）。可观测：INFO[cron-lock.holder-alive] 限频日志（含 pid/ageMs）。自愈边界=复用进程退出。缓解方向记录不实施：B2 租约/墙钟、方案 C。**否决注册表心跳交叉验证**：暂停进程心跳过期 → 破坏暂停安全（目标 4），得不偿失。
**进程启动时间/OS 句柄**：纯 Node 读不到跨平台进程启动时间（原生 API 才可），与方案 C 同一可达性边界——如实写入 §5.4-三。

## 7. 更新后的测试矩阵

| 编号 | 用例 | 验证目标 | v2 变化 |
|---|---|---|---|
| T1 | 双创建 | mkdir 仲裁 | +组合入口双层执行 |
| T2 | 崩溃接管 | 死亡接管全链 | +组合入口双层执行 |
| T3 | IH-1/IH-2 复现 | 发布侧关闭 | 不变 |
| T4 | IH-1' 复现 | 活锁不可破坏 | 断言更新为 RV 不可达 |
| T5 | 抢占竞争 | R1 双成功收敛 | 断言更新（副本语义 + GATE 仲裁） |
| **T-desync a/b** | **失步恢复者**（E1 后停顿 / RV 后停顿） | **F1 回归，放行前置** | **新增** |
| T6 | 迟到清理（已发布态） | 门过滤后无破坏 | 断言更新 |
| **T6b** | 迟到清理落在 P1-P3 之间（新鲜/老化两变体） | F2 回归 | **新增** |
| **T-dup-release** | 同进程 reacquire 后旧 release 迟到 | F3-Map 回归 | **新增** |
| T7 | 迟到释放（跨进程） | I6 | +WARN 日志断言 |
| T8 | 发布中崩溃 | 残留收敛 | 不变 |
| T9 | 获锁后暂停 | 暂停保护 | 更新为 GATE 后暂停 |
| T10 | CS 内崩溃 | 账本敞口语义 | 按新重放口径断言 |
| **T-retry-exhaust** | RETRY_BUDGET 耗尽 | 退出语义+无残留 | **新增** |
| **T-gate** | GATE uuid 不符 | I8 必选复验 | **新增** |
| **T-obs** | 活 pid 阻断恢复 | F4 可观测 | **新增** |
| T11 | 注册表锁 RMW | 真实多进程语义 | 不变 |
| T12 | 触发锁跨实例 | 行为等价 | 不变 |
| T13 | 旧协议残留迁移 | schema 兼容 | 补 RV/RV2 对旧 schema 断言 |
| T14 | 探针回归 | 语义不漂移 | **三运行时（+Electron 内置 Node）** |

账本重放口径（§8.1）：单行 <200B 单次 append；坏尾行丢弃、重复行去重；崩溃敞口（enter 无 exit）按结束时 pid 存活关账——pid 死 ⇒ 关账于同 lockPath 下一个他者 enter；pid 活 ⇒ 保持敞口并判失败；断言=任意时刻同 lockPath 持有重叠 ≤1。

## 8. 仍然存在的风险和无法证明的性质

（完整清单见设计文档 §10 与 §5.4，此处摘要）
- 互斥残余三项：判活假死（共同前提，双开方向）、判活假活（pid 复用，恢复停摆方向）、恢复失步 µs 窗（后果有界：检测+复原+中止，前提=探针语义成立）。
- 可用性残余：幻影 holder（自愈=进程退出）、holder 短暂缺席、空实例 µs 空窗、非 NTFS/网络卷 fail-closed、mtime 墙钟回拨、挂死持有者（B2 范围）、混合版本窗口、FS 语义为经验结论（跨平台需重跑探针）。
- 无法证明：无条件（不依赖 FS 语义前提）的互斥——纯 JS+FS 上不存在；pid 判活正确性；暂停/死亡的原理性区分。更强替代=方案 C（OS 句柄锁），保留为原生层落地后的整体替换路径。

## 9. §11 放行条件逐条自评（**不构成 PASS 宣告，最终由 delta 复审判定**）

| §11 条件 | v2 落点 | 自评 |
|---|---|---|
| 1. R1 前置复验+后验验证+违配恢复；残余窗口如实披露；§5.3 改写 | §4.3 RV/RV2/RESTORE；§5.4-二.1；§10-3；§5.3 重写；§3 方案 A 界线段 | 已落实 |
| 2. 清理与 release 作用域收敛（年龄/判死对象限定；release 限自有 uuid；unlink 前复读；Map 清除语义入伪代码） | §4.5 C1-C4；§4.3 R2/H1/RL0-RL4 | 已落实 |
| 3. 更正证明文本（场景 2/5/6、§5.3、§7 表、§10.1；互斥残余拆三项） | §5.2、§5.3、§7、§10-1a/1b/1c | 已落实 |
| 4. 补测试（T-desync 放行前置；账本口径先定义） | §8.2 T-desync a/b 为放行前置；§8.1 重放口径 | 已落实 |
| 5. CS 入口复验必选；恢复阻塞日志 | §4.3 GATE/I8；§4.6 holder-alive 日志；T-gate/T-obs | 已落实 |
| 6. T14 加 Electron Node；非 NTFS 启动探测落地为启动断言 | §6.2 启动断言+三运行时；T14 | 已落实（Electron 探针为实施轮执行项，证据等级已如实标注「未实测」） |

**结论性陈述**：本报告仅声称「§11 六项条件已在设计文本层逐条落实、F1 交错在 v2 协议下重新推演无静默双持路径（前提=探针语义成立）」。**是否达到放行标准，由独立 Pre-PR Reviewer 的设计级 delta 复审（范围：恢复路径 RV/RV2/RESTORE + release + 准入门 + 测试矩阵 delta）裁定；本修订轮不自行宣布 PASS。**

## 10. 工作区核对（修订结束复核）

- 本轮全部写操作仅限：`AUTOMATION_LOCK_PROTOCOL_REDESIGN.md`（任务指定更新）+ `AUTOMATION_LOCK_PROTOCOL_REVISION_REPORT.md`（任务指定新增），两文件均位于本就未跟踪的 `docs/engineering/` 目录内。
- 未修改任何源码/测试/配置/其他报告；未 reset/checkout/clean/stash；未 commit/push。
- 结束时 `git status --porcelain` 应仍为 37 行基线（19 M + 18 untracked，无 staged），HEAD 未变——实际核对结果见主 Agent 汇报（§收尾核对）。
