# 锁协议重设计 v2.1 修订报告（2026-11-05）

> **v2.1b（2026-11-05）**：GATE 段所有权出口修复（P2-1/P2-2）+ P3 实施披露的修订记录见 REDESIGN.md 横幅 v2.1b 块与 `AUTOMATION_LOCK_PROTOCOL_PHASE0_GATE_FIX_REPORT.md`；本报告 §1-§11 内容不受影响。

> 性质：**纯设计修订，未实施任何业务代码，未进入 Phase 0/1**。修订依据：Delta 复审 `AUTOMATION_LOCK_PROTOCOL_DELTA_REVIEW.md`（结论 **BLOCK**，P1-1/P2-1 + P3×4，无 P0）。被修订对象：`AUTOMATION_LOCK_PROTOCOL_REDESIGN.md`（v2 → v2.1）。**本报告不宣布 PASS**。初版（§1-§10）经窄范围 Delta 复审（`AUTOMATION_LOCK_PROTOCOL_V2_1_DELTA_REVIEW.md`）裁定 **CONDITIONAL PASS**（附三项放行条件）；**§11 为放行条件修订记录**（2026-11-05 同日），最终准入由下一轮极窄范围复核裁定；本报告不做超出实际的肯定结论。
> **v2.1a（Phase 0 开工更正，2026-11-05）**：极窄复核（`AUTOMATION_LOCK_PROTOCOL_FINAL_DELTA_REVIEW.md`，CONDITIONAL PASS）后、Phase 0 实施前，按其剩余事项更正三处（不改协议机制）：§2/§6-1/§11 P3-1 行补 uuid 防线威胁模型边界；§2/§6-4/§11 P2 行更正异常出口计数（可自然抛者仅 :365 updateCrons；:358/:362 被各自 try/catch 全量捕获不可抛）；§5 变体 b 行/§11 P3-2 行标记「剧本内部矛盾、EEXIST 不可达，不得作为已实现/已证明用例」。
> 基线：分支 `feat/artifact-market`，HEAD `de84882`，开工/结束 `git status --porcelain` 均 37 行（19 M + 18 untracked，0 staged）。本轮写入仅两份文件（均在未跟踪的 `docs/engineering/` 内）。

## 1. Delta Review 问题 ↔ 修订位置对应表

| Delta 问题 | 严重度 | v2.1 修订位置 | 修订手段 | 对应测试 |
|---|---|---|---|---|
| P1-1 release 单槽 Map 先消费后验证在 intervening reacquire 下删活锁 | P1 | §4.3 token 定义块 + RL0-RL4 重写、§4.4 迁移路径、§5.1 I6 重写、§5.4-一.7、§5.2 场景 7、§8.2 T-dup-release/T-release-reacquire/T-release-cleanup-fail、§9.2 调用点清单 | 调用者作用域释放令牌（对象身份+同步状态机+uuid 绑定）；废除 lockPath 版 release；「零改动」撤回 | T-dup-release（重写）、T-release-reacquire（新）、T-release-cleanup-fail（新） |
| P2-1 RESTORE-OK 遗留 ghost reaping 楔死锁目录 + 自愈边界描述不实 | P2 | §4.3 RESTORE 重写（RS1/RS2/RS3）、§4.5 门 C1(c)、§4.2 link/unlink/stat 行、§5.1 I3/I5、§5.4-一.8/二.4、§7 表 reaping 行修正、§10-6 新增 | RS2 同 inode 确认 + RS3 按名清理自身 reaping；失败/崩溃路径楔死边界如实披露 | T-desync b（强化终态断言）、T-desync c（新）、T-restore-cleanup-failure（新）、T-restore-crash（新） |
| P3-1 RL4 对目录用 unlink | P3 | §4.3 RL4、§4.5 门 C1(a)、§6.1 unlink-dir 行 | .session.<uuid> 是目录 → rmSync(recursive,force) 限自有路径（协议唯一递归删点）+ rmdir | T7/T11 终态断言覆盖 |
| P3-2 RL3 注释门引用失准 | P3 | §4.3 RL3 注释 | 「死 pid holder 由 RECOVER_DEAD 主链回收（E1→RV→R1→R2→rmdir）；C2 只覆盖 reaping.*」 | — |
| P3-3a 缺双深停顿恢复者用例 | P3 | §8.2 | T-desync c 新增 | T-desync c |
| P3-3b 缺 RESTORE 持续失败分支用例 | P3 | §8.2 | T-restore-cleanup-failure 变体 a（link 失败）/变体 b（清理 unlink 失败） | 同左 |
| P3-3c T-desync b 缺终态断言（放行前置） | P3 | §8.1 终态断言总则 + §8.2 T-desync b | RESTORE 后目录字节级终态断言 = {holder=U_B, 无 reaping/session}；B release 后=空 | T-desync b |
| P3-3d T14 Electron 定位确认 | P3 | §6.2/§8.2 T14 | 明确「Phase 0 前置门槛，未实测不默认通过」 | T14 |
| P3-4 场景 5 漏撕裂读枚举 | P3 | §4.3 RV2 注、§5.2 场景 5 | R1 双成功三分支：完整副本/撕裂读（误触发 RESTORE→复原→回 EVALUATE 重走）/ENOENT | T5（三分支断言） |

## 2. P1-1 修订详述：调用者作用域释放令牌

**令牌模型**：`token = {lockPath, uuid, createdAt, state: 'live'|'consumed'}`，进程内 JS 对象。身份防线（§5.4-一.7；放行条件修订后为分层表述）：
1. **引用身份不可伪造**：token 在 acquire 内部创建，仅经返回值逃逸；协议不提供任何「按 lockPath 查询当前持有者」的释放通道（模块不导出 lockPath 版 release，§4.3 release 签名 = `release(token)`）。
2. **同步状态机**：RL1 `live→consumed` 为纯同步转移（JS 单线程，检查+置位间无 await）——消费后该 token 的一切后续调用停在 RL1，到不了任何文件操作。重复/迟到/双重释放唯一出口 = no-op。
3. **uuid 不可变绑定**：token.uuid 在创建时绑定本次获取发布的 uuid；即使假设存在未消费的旧 token，其 RL2 比对 U_新≠U_旧 必拒。
4. **无双 live token**：同进程重复 acquire 被 E1（holder.pid===我）自拒，不发新 token ⇒ 同 lockPath 同一时刻至多一个 live token。

**分层更正（放行条件修订，P3-1；撤销初版「四层独立防线、任何一条单独成立即阻断」表述）**：上四条**不**是「任一独立成立即阻断全部伪造/复制向量」——对令牌浅拷贝向量（structuredClone/对象展开/跨上下文传递），防线 1（引用身份）与 2（同步状态机）**同时失效**（克隆体是不同引用且自带 `state:'live'` 可通过 RL1）；**唯一对一切向量独立成立的防线是 3（uuid 不可变绑定：128 位随机不可猜，RL2 比对必拒）**；4 只约束 token 产生端，不针对复制向量。安全结论不变（RL2 兜底），但证明强度如实降级为「纵深防线 + uuid 最终校验」。**实施约束：令牌不得经结构化克隆通道（IPC/序列化）传递；一经克隆，防线 1/2 即视为不存在。****威胁模型边界（v2.1a 补）**：uuid 防线以「攻击方不持有工作区文件读权限」为前提——holder 为明文 JSON，持读权限的进程可直接读得 uuid 构造出通过 RL0-RL2 的有效令牌（与直接删改锁目录同等权力）；协议防并发缺陷与意外复制/伪造，**不防具备文件权限的恶意方**（与一切 FS 锁一致）。

**已知反例闭环推演**（任务 §二-P1-1 步骤 1-5）：X acquire(token_X, U_X) → X release(token_X)（RL1 消费，holder 卸载）→ Y acquire(token_Y, U_Y) → X 迟到第二次 release(token_X)：RL1 见 state='consumed' → **no-op** → U_Y holder 字节原样 → Y release(token_Y) 正常。旧令牌零作用。

**补充场景**（任务 §二-P1-1 覆盖清单）：X 未 release 时 Y acquire → false（E1 自拒）；X release 与 Y acquire 交错 → Y mkdir 与 X RL4 rmdir 竞争，恰一收敛，无双删；release 中途失败 → token 已 consumed，同 token 重试 = no-op，残留由 RECOVER_DEAD 在 pid 判死后回收（§10-7，T-release-cleanup-fail 验证）；令牌已消费但清理失败 → 同上；旧/新 token 同 lockPath → 防线 2/3 拦截。

**上层接口影响（任务 §二-P1-1 要求，零改动声明撤回）**：4 个包装函数签名变更；所有权出口清单见设计文档 §9.2（含 grep 实证行号；初版「7 个调用点」已按放行条件修订更正为 **9 项所有权出口**——补 :359 fresh-dedup 退出与 :365 异常逃逸兜底【v2.1a 更正：:358/:362 被各自 try/catch 全量捕获不可抛，从可自然逃逸集合移除，出口计数维持 9 项不重排】）。要点：注册表锁 2 处与触发锁孤儿/失败分支 3 处均为作用域局部线程化；**触发锁受理成功路径为跨模块移交**——checkAndFire（cronTools.ts:355）经 `cronRunnerCallback` 契约将 token 以**第 4 参数**传入 entry.ts cronRegister 闭包，done.then/catch 中消费（entry.ts:120/131）。挂死 run ⇒ token 永不消费 ⇒ 锁持至进程重启（现状语义，B2 范围）；进程异常退出 ⇒ token 与进程同灭，holder 由跨进程恢复链接管。

## 3. P2-1 修订详述：RESTORE-OK 完整协议

**新序列**：RS1 link(reaping→holder) → RS2 同体确认（stat 两名的 ino+dev 相等）→ RS3 unlink(reaping.<我的uuid>)。

**关键问答（任务 §二-P2-1）**：
- **holder 与 reaping 是否同一文件对象**：是。R1 rename 后 reaping 名持有原 inode；RS1 link 成功即创建第二个名字指向同一 inode（硬链接定义，§6.1 实测 link→不存在=OK）；RS2 用 stat ino/dev 相等做廉价 belt 确认（不独立承担安全——非 NTFS 上 link 本就 EPERM fail-closed）。RS3 unlink 只移除 reaping 名，holder 名下数据完整。
- **清理绑定对象身份**：RS3 目标 = 本次恢复自建的唯一名字 `holder.reaping.<我的uuid>`（uuid 每次获取唯一，128 位随机），**非模式匹配、非 glob**。他人 holder/staged 名字模式不同，按名不可命中——「删除其他进程正在使用的 holder/staged」在该操作集合中不可表达。
- **受害 owner 同时 release**：C 在 RS1-RS3 之间（µs 级），B release 正常读 holder（已复原）→ 正常卸载 → RL4 rmdir 遇 reaping ENOTEMPTY → 留 GC；C 随后 RS3 清理 → 目录空。无双持；终态正确。若 B 的 release 恰落「R1 移走→RS1 复原」缺席窗：RL2 有界重试等待复原（µs-ms）；重试仍败 → WARN 放弃 → 幻影 holder，自愈边界=内容 pid 进程退出（§10-4，维持 v2 披露）。
- **第三方接管交错**：holder 缺失窗口内目录={reaping} 非空 + mtime 新鲜 → E2 false / H2 ENOTEMPTY 双重阻断（维持 v2 论证）；复原后 holder pid 活 → E1 false。
- **失败分支终态**（任务 §二-P2-1 要求逐项）：RS1 EEXIST/持续失败、RS2 同体不符、RS3 失败、恢复者 R1 后崩溃 → reaping 残留（CRITICAL[restore-residue] 日志）→ 目录楔死至**内容 pid 所在进程退出**（退出后门 C2 可删 → 恢复链正常接管，T-restore-cleanup-failure/T-restore-crash 验证）；互斥全程不破（无人可在此目录接管）。**「互斥未破」不表述为「自愈」**——§7 表/§10-6 均按「楔死边界」措辞。
- **RS3 ENOENT 分支**：他人按门 C2 清走（内容 pid 判死）→ 原 owner 已死 → 放弃无害。

## 4. P3 修正汇总

- **P3-1**：RL4 改 `rmSync(lockPath/.session.<uuid>, {recursive, force})`（自有路径+自有 uuid，协议唯一递归删点）+ `rmdir(lockPath)`；§4.2/§6.1 补 unlink-on-dir 语义行。
- **P3-2**：RL3 注释更正为「holder 残留由 RECOVER_DEAD 主链在 pid 判死后回收；C2 只覆盖 reaping.*」。
- **P3-4**：场景 5 补 R1 双成功第三分支（撕裂读 → 误触发 RESTORE → 复原死 holder → 回 EVALUATE 重走，多一轮循环，fail-safe）。
- **P3-3(a) T-desync c**、**(b) T-restore-cleanup-failure**、**(c) T-desync b 终态断言**、**(d) T14 Electron 门槛定位**——逐项落 §8.1/§8.2（详表见设计文档）。

## 5. 测试矩阵变更总表

| 用例 | 类型 | 初始态/操作/注入点/终态/所有权/捕获错误 | 
|---|---|---|
| T-dup-release（重写） | P1-1 回归 | 见设计文档 §8.2 行：跨 acquire 迟到重复 release；终态=目录空、U_Y 字节原样；捕获「单槽 Map/lockPath 查询式 release」「consume-after」 |
| T-release-reacquire（新） | P1-1 回归 | 变体 1 未释放时 Y=false；变体 2 release/acquire 交错恰一收敛；捕获「双 live token 并存」「交接双删」 |
| T-release-cleanup-fail（新） | P1-1 残余 | RL3 注入持续失败 → ERROR + token 消费后不可重试 + SIGKILL 后 Z 回收；捕获「消费后残留不可回收」错误假设 |
| T-desync b（强化） | P2-1 回归（放行前置） | +RESTORE 后目录字节级终态断言（无 reaping/session）+ B release 后=空；捕获 ghost reaping |
| T-desync c 变体 a（新） | P3-3a | 双深停顿恢复者**顺序**连续两次违配复原（RESTORE-OK 全链 RS1→RS2→RS3）；捕获重复 RESTORE 清理缺陷 |
| T-desync c 变体 b（放行条件修订新增）【v2.1a 更正：**剧本内部矛盾，EEXIST 不可达，不得作为已实现/已证明用例**——F 经门 C2 接管必删 reaping.<D>，与 D 的 RS1-EEXIST 互斥（穷举交错不可达，尾部回收段同理矛盾）；自然 EEXIST 可达窗口在「恢复者 vs 恢复者」，待重设计或降级注入式等价】 | P3-2（V2.1 复审） | RS1-EEXIST **自然交错**（4 进程：P1 死 → C 接管后 CS 内 SIGKILL → D 双重失步 R1 移走 U_C 后停 pre-RS1 → F 经 H1/门 C2 接管发布 U_F → D 的 RS1 自然 EEXIST）；断言唯一合法 owner（账本≤1、D 无 enter）、holder 字节恒=U_F、终态自愈收敛（F release + 恢复周期 C2 回收 → 目录空）；捕获「EEXIST 盲覆盖发布名 / 不校验内容 / 误删 reaping / 失步者入 CS / 楔死窗误判可接管」；诚实标注：自然 EEXIST 的保留 reaping 内容 pid 必死 → 该变体终态自愈；活 pid 楔死仅由 RS1 失败/崩溃路径产生（T-restore-cleanup-failure 覆盖） |
| T-restore-cleanup-failure（新） | P2-1 残余/P3-3b | 变体 a link 失败 / 变体 b RS3 失败；注入后断言楔死态 + SIGKILL 内容 pid 后自愈；捕获「残留静默消失」错误假设 |
| T-restore-crash（新） | P2-1 残余 | R1 后 RS1 前 SIGKILL → B 活期间无人可接管 → B release 落空 WARN → B 进程退出后恢复；捕获「楔死窗被误判可接管」 |
| T-fresh-dedup-exit（放行条件修订新增） | P2（V2.1 复审） | 变体 a fresh-dedup continue（B worker 经真实 host 入口 runNow 记账，经 §8.1 业务侧屏障钩子确定性落 ：347-:358 同步窗）/ 变体 b 异常兜底（注入 ：362/:365 抛错，异常逃逸 checkAndFire）；**三级分离断言**=①release 被调用（worker 剧本汇报）②锁实际释放（lockPath 目录不存在）③后续 acquire 成功（C worker 取回）——不合并为单一断言；终态=目录字节级空 + 账本≤1 + 无重复触发/错误记账（fired 不含、runs 恰 1 条、lastFiredAt 恰=B 值）；**现状 B1 代码作对照跑变体 a ②③必红**；捕获「:359 无释放」「无 finally 兜底」「移交后误消费（漏所有权标志，T12 联动红）」 |
| T5（修订） | P3-4 | R1 双成功三分支断言（完整/撕裂/ENOENT） |
| T4/T7/T11/T12/T13/T1/T2 | 受影响 | token 线程化后组合入口与移交链断言更新（T12 含 entry.ts done 闭包 token 穿线锚定） |

所有用例含终态断言（§8.1 总则：只查「无双持」不查目录终态 = 测试无效）。

## 6. 五问回答（任务 §四）

1. **旧 release token 为什么不可能消费新 acquire 的令牌**：§5.4-一.7 防线（放行条件修订后分层表述）——**uuid 不可变绑定是唯一对一切伪造/复制向量独立成立的防线**（live 旧 token 至多触达 RL2，被 U_新≠U_旧 必拒；128 位随机不可猜）；引用身份、同步状态机、单 live token 为纵深，各自标注失效向量：浅拷贝克隆体绕过引用身份与同步状态机（自带 state:'live' 通过 RL1），单 live token 约束只及产生端。**属控制流+身份模型证明级，不依赖 FS 语义；实施约束=令牌不得经结构化克隆通道传递。**威胁模型边界（v2.1a）：uuid 防线不针对持有工作区文件权限的恶意进程（明文 holder 可读即能构造有效令牌，与直接删改锁目录同等权力）；协议防并发缺陷与意外复制/伪造。
2. **RESTORE-OK 为什么不会留下长期 ghost reaping**：link 成功 ⇒ 两名同 inode（硬链接定义+实测）；RS3 unlink 只删名不删数据，holder 名下内容完整；删除绑定本次自建唯一名字 ⇒ 无误伤。残余仅在失败/崩溃路径（第二层，楔死边界=内容 pid 进程退出，已披露+测试锚定）。
3. **清理失败或崩溃后是否仍可恢复**：可恢复，但**非自愈**——恢复点 = 残留内容中记录的 pid 所在进程退出（门 C2 转为可删 → RECOVER_DEAD/恢复链接管）。对触发锁，该 pid 常为调度进程 ⇒ 实际等价应用重启。T-restore-cleanup-failure/T-restore-crash/T-release-cleanup-fail 三测锚定该边界。
4. **是否调整「7 调用点零改动」约束**：**已调整（撤回）**。身份正确性与签名零改动不可兼得（Delta P1-1 的根因即是为零改动牺牲身份）。v2.1 改为线程化清单（§9.2）：4 包装签名变更 + 局部线程化 + 1 处跨模块契约扩展（cronRunnerCallback 第 4 参）。**放行条件修订（P2）更正**：初版「逻辑分支零变化（7 点均为单次释放纪律，Delta 复审已核实）」**不完备**——V2.1 复审发现 cronTools.ts:359 fresh-dedup `continue` 为第四条退出路径且现状无释放（B1 基线泄漏），本轮重读源码另发现异常逃逸出口（调用方 cronTools.ts:70 `void` 吞 rejection；v2.1a 更正：可自然抛者仅 :365 updateCrons——:358/:362 被各自 try/catch 全量捕获不可抛）。清单更正为 **9 项所有权出口**，且 :359 出口**必须改变逻辑分支**（补释放责任，经「所有权标志 + try/finally」结构统一收口——机械逐点补 release 不充分，理由见设计文档 §9.2「出口结构要求」）。
5. **是否重评 OS 句柄锁替代**：维持方案 F，重评触发条件已明确（§5.4 末）：①假活/假死残余在运行日志中真实发生（holder-alive/race-restored 事件为观测点）；②原生层落地使方案 C 成本可接受。v2.1 补齐身份/复原缺口后，剩余不可证项（pid 判活、FS 语义前提、暂停/死亡区分）为一切文件锁方案共性，不构成切换理由。

## 7. 仍然无法解决的问题（如实清单，不为放行而淡化）

1. **pid 判活两向误判**（假死双开/假活停摆）：纯文件 holder 协议共同前提，v2.1 不消除；观测+边界披露（§10-1/2）。唯一根治=方案 C。
2. **RV→R1 µs 失步窗**：不可消除；后果已被限制为「检测+复原+中止」（第一层 5 条件成立时无双持），但其存在依赖 FS 原语语义成立这一**经验前提**（第三层）。
3. **FS 语义经验性**：全部保证以 Windows/NTFS+三运行时实测为前提；SMB/exFAT/POSIX 不承诺；Electron Node 探针为 Phase 0 门槛（当前未实测）。
4. **RESTORE 链失败残留的楔死**：可恢复但非自愈，恢复点=内容 pid 进程退出（§10-6）；无协议内自动解除通道（协议内任何「自动清理活 pid reaping」的尝试都会重新打开 C2 豁免想防的破坏面）。
5. **挂死持有者持锁至进程重启**：B2 墙钟范围。
6. **混合版本共存窗口**：保证不成立（§4.4）。

## 8. 第三轮 §11 六条件 × Delta 复审结论 × v2.1 状态对照

| §11 条件 | Delta 复审结论（v2） | v2.1 状态 |
|---|---|---|
| 1 R1 前验+后验+违配恢复+残余披露 | 机制成立；RESTORE aftermath 引入 P2-1，自愈边界描述不实——部分达成 | **补齐**：RS1/RS2/RS3 + §10-6/§7 表边界如实化 |
| 2 清理/release 作用域收敛 | C2 盲区（P2-1）；Map 语义错误（P1-1）——未达成 | **重做**：令牌双轨模型（I6）+ 门 C1(c)；剩余=§7 清单第 4 项的楔死边界（非互斥缺口） |
| 3 证明文本更正 | 达成 | 维持 + I6/§5.4 增补令牌与复原产物证明 |
| 4 补测试（T-desync 前置；账本口径） | 主体达成；缺 P3-3(a)(b)(c) | **补齐**：T-desync b/c、T-restore-cleanup-failure、T-restore-crash、T-release-reacquire、T-release-cleanup-fail、T-dup-release 重写；终态断言总则 |
| 5 CS 入口复验必选 + 阻塞日志 | 达成 | 维持 |
| 6 T14 Electron + 启动探测 | 设计层达成 | 维持（Electron 为 Phase 0 门槛） |

## 9. 证据等级声明

- **静态控制流/身份模型推演**（不依赖 FS 语义）：P1-1 修复的四层防线、release 全部场景推演、门 C4 穷举性。
- **静态时序推演 + 原语实测支撑**：P2-1 修复（link 同 inode/unlink 删名 为双运行时实测；交错推演为静态）；F1 证据链（RV/RV2/RESTORE）。
- **多进程复现**：本轮无（设计轮约束）；已有多轮探针互证（lockprobe/lockreview-probe/deltareview-probe）。实施轮由 §8.2 确定性用例构造性复现——其中 T-dup-release/T-desync b 为放行前置。
- 本轮未运行的实验：无（设计轮未声称任何新实验）。

## 10. 工作区核对（修订结束复核）

- 本轮写操作仅限：`AUTOMATION_LOCK_PROTOCOL_REDESIGN.md`（v2→v2.1）+ 本报告 + 会话交接文件 `D:\nexus\.zcode\handoffs\session-handoff-2026-11-05-0307.md`（上下文容量预警所致，位于 `.zcode/handoffs/`，不属业务工作区内容）。
- 未修改任何源码/测试/配置/其他报告；未 reset/checkout/clean/stash；未 commit/push。
- 结束时逐项对比见主 Agent 汇报（37 行基线 + HEAD 不变）。

## 11. 放行条件修订映射（2026-11-05，V2.1 Delta 复审 CONDITIONAL PASS → 本轮）

复审依据：`AUTOMATION_LOCK_PROTOCOL_V2_1_DELTA_REVIEW.md`（三项放行条件：①§9.2 补 ：359 出口 + 测试矩阵对应用例；②（建议）P3-1 措辞修正；③（建议）P3-2 RS1-EEXIST 交错变体——本报告按用户任务书将三项全部落实，建议项亦不降格处理）。

| 复审问题 | 严重度 | 修订位置 | 设计变化 | 测试编号 | 未解决风险 |
|---|---|---|---|---|---|
| **P2** fresh-dedup 第四退出路径泄漏锁 + §9.2 清单遗漏 | P2 | REDESIGN §9.2（标题/引言重写、新增 #5/#9 两行、「出口结构要求」节）、§4.3 尾段、§9.1 Phase 2、§8.1（业务侧出口注入点）、§8.2（T-fresh-dedup-exit）、附录 A2；本报告 §2（移交链段）、§6-4 | ①:359 纳入清单为**显式释放义务**（触发链实读源码如实记录：他实例 `cron.runNow` 记账 entry.ts:501-505 不持触发锁，恰落 :347-:358 同步窗）；②**异常逃逸出口**（本轮重读源码新增发现，超出复审清单；v2.1a 更正：可自然抛者仅 **:365** updateCrons——:358/:362 被各自 try/catch 全量捕获**不可抛**，出口计数维持 9 项不重排）以「所有权标志 + try/finally」统一兜底——机械在 continue 前补 release 不充分的三条理由：异常不经 continue 行 / 移交路径不可本地释放（否则 RL1 先消费 → 宿主终态释放变 no-op → holder 楔至重启）/ 枚举式对新增出口脆弱；③数量声明「7 个调用点」→ **9 项所有权出口**；④初版「单次释放纪律」声明限定为 :370/:394/entry.ts:120/:131 四处显式释放点；⑤:386 记账抛错标注为相邻 B1 健壮性问题（非锁协议范围，实施轮可顺带） | **T-fresh-dedup-exit**（变体 a fresh-dedup continue / 变体 b 异常兜底；三级分离断言=release 被调用→锁实际释放→后续 acquire 成功；终态字节级 + 账本 + 无重复触发/错误记账；**现状代码对照必红**） | 泄漏本体是 B1 基线缺陷，设计修复到 Phase 2 实施才生效；:70 `void` 吞 rejection 为相邻问题不强制本轮修；异常触发概率低（注册表读/写抛错），未做双进程运行时复现（静态控制流 + 入口可达性分析，置信度高） |
| **P3-1** 四防线「任一独立成立」表述过强 | P3 | REDESIGN §5.4-一.7（分层重述）、§5.1-I6（补注）、§4.3（令牌规格补克隆边界行）；本报告横幅、§2（分层更正）、§6-1 | 撤销「任何一条单独成立即阻断反例」；**uuid 绑定 = 唯一对一切伪造/复制向量独立成立的防线**；(i)(ii)(iv) = 纵深并各自标注失效向量（浅拷贝绕过 (i)(ii)，(iv) 只约束产生端）；新增实施约束 = 令牌不得经结构化克隆通道传递 | —（无新用例；T-dup-release 已锚定 RL2 兜底路径） | 若实施轮经 IPC/structuredClone 传递令牌，(i)(ii) 失效、安全性仅剩 RL2——已写入实施约束；无专项克隆用例（如实声明），违规由 T-dup-release/T12 间接暴露 |
| **P3-2** T-desync c 缺 RS1-EEXIST 自然交错变体 | P3 | REDESIGN §8.2（T-desync c 拆变体 a 原有 / 变体 b 新增）；附录 A2；本报告 §5 | 【v2.1a 更正：变体 b 剧本经最终复核存在内部矛盾——F 经 H1/门 C2 接管必删 reaping.<D>，与 D 的 RS1-EEXIST 互斥，穷举全部交错 EEXIST 不可达，剧本尾部回收段同理矛盾；**不得作为已实现/已证明用例**；自然 EEXIST 的可达窗口在「恢复者 vs 恢复者」，待重设计或如实降级为注入式等价。下述原剧本保留作重设计参考】变体 b：**4 进程真实构造 + 文件屏障，非故障注入**（P1 acquire→SIGKILL → C 完整接管后 CS 内 SIGKILL → D 双重失步 R1 移走 U_C 后停 pre-RS1 → F 经 H1/门 C2 接管发布 U_F → D 的 RS1 **自然** EEXIST → 保留 reaping → F release → 恢复周期回收）；断言唯一合法 owner（账本≤1、D 无 enter）、CS 期间 holder 字节恒=U_F、终态自愈收敛（目录空）；如实区分「自然 EEXIST 的保留 reaping 内容 pid 必死 → 终态自愈」与「RS1 失败/崩溃路径的活 pid 楔死」两族边界（后者 T-restore-cleanup-failure 覆盖） | **T-desync c 变体 b** | 4 进程 + 双深停顿屏障为矩阵中实施复杂度最高用例；若屏障精度不足退化为注入式等价，须在测试报告如实标注降级；F 接管需 RECOVER_MS 老化（注入 50ms 量级）；**v2.1a 新增未解决风险：剧本内部矛盾（EEXIST 不可达）——阻塞 Phase 3 该用例，不阻塞 Phase 0/1** |

**放行条件修订轮工作区核对**：本轮写操作仅限 `AUTOMATION_LOCK_PROTOCOL_REDESIGN.md` + 本报告；开工基线 = `git status --porcelain -uall` 86 行（上轮新增 Delta 复审报告后）、HEAD `de84882` 不变、0 staged；结束对比见主 Agent 汇报。

**结论性陈述（放行条件修订后）**：本报告声称「V2.1 Delta 复审的三项放行条件（P2 fresh-dedup 出口与异常兜底 + 对应用例、P3-1 防线分层表述、P3-2 RS1-EEXIST 自然交错变体）已在设计文本层落实（§11 映射表，含各自的未解决风险）」。§7 所列不可证项维持不变（pid 判活两向误判、RV→R1 µs 窗的经验前提、FS 语义经验性、楔死非自愈、挂死=B2、混合版本窗口）。**是否放行 Phase 0/1 由下一轮极窄范围复核（放行条件落实核对）裁定；本修订轮不自行宣布 PASS。**

**v2.1a（Phase 0 开工更正，2026-11-05）**：极窄复核（`AUTOMATION_LOCK_PROTOCOL_FINAL_DELTA_REVIEW.md`）裁定 CONDITIONAL PASS 后，用户已授权进入 Phase 0（锁原语隔离实施，不含上层接入）。开工前按复核剩余事项对两份设计文档完成三处更正（异常出口计数=仅 ：365 可自然抛、变体 b 剧本矛盾标记待重设计、uuid 威胁模型边界 + #8 宿主义务），协议机制未变、放行状态不变。
