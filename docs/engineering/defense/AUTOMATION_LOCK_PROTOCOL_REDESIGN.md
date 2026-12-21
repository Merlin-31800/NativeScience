# 跨进程 Cron 锁协议重设计（B1-P1-1）——分析与方案设计（v2.1 修订版，2026-11-05）

> 性质：**纯设计文档，未改任何代码**。针对 AUTOMATION_B1_SECOND_REVIEW.md §5 判定的 P1-1（`takeoverPidLockDir` 无法证明单持）给出协议级重设计。基线：分支 `feat/artifact-market`，HEAD `de84882`。
> **v2**：按第三轮独立审查（`AUTOMATION_LOCK_PROTOCOL_REVIEW.md`，BLOCK）修订：R1 证据链（RV/RV2/RESTORE）、清理准入门、GATE 必选、三级承诺、测试扩充。
> **v2.1（本版）**：按 Delta 复审（`AUTOMATION_LOCK_PROTOCOL_DELTA_REVIEW.md`，BLOCK）修订。核心变化：① **P1-1**：废除单槽 `Map<lockPath, uuid>`，release 改为**调用者作用域释放令牌**（RL0-RL4 重写）；「7 调用点零改动」声明撤回，改为签名/契约线程化清单（§9.2）。② **P2-1**：RESTORE-OK 补自身 reaping 清理（RV3 同 inode 确认 + 按名 unlink），残留路径如实披露。③ P3 修正：RL4 目录清理原语更正、RL3 注释门引用更正、场景 5 补撕裂读分支、测试矩阵补终态断言与 4 个新用例。修订前后差异逐项见 `AUTOMATION_LOCK_PROTOCOL_V2_1_REVISION_REPORT.md`。本版经窄范围 Delta 复审为 **CONDITIONAL PASS**（附三项放行条件，报告 `AUTOMATION_LOCK_PROTOCOL_V2_1_DELTA_REVIEW.md`）。
> **v2.1 放行条件修订（本版终稿，2026-11-05）**：按三项放行条件完成设计级修订（只改设计文档，不实施）：① **P2**：§9.2 清单补入 cronTools.ts:358-359 fresh-dedup 退出（触发锁第四条退出路径，B1 基线泄漏 + 初版清单遗漏）与异常逃逸出口（:358/:362/:365 抛错经 :70 `void` 吞 rejection——本轮重读源码新增发现，超出复审清单），确立「所有权标志 + try/finally」出口结构要求（机械逐点补 release 被论证不充分）；测试矩阵新增 T-fresh-dedup-exit。② **P3-1**：§5.4-一.7 撤销「任何一条单独成立即阻断」——uuid 绑定为唯一独立普遍防线，(i)(ii) 对浅拷贝向量失效（纵深），令牌不得跨上下文克隆。③ **P3-2**：T-desync c 补变体 b（RS1-EEXIST 双恢复者自然交错，真实多进程构造）。数量声明「7 个调用点」更正为 **9 项所有权出口**。逐项映射见修订报告 §11。**本版不自行宣布 PASS，待极窄范围复核（放行条件落实核对）。**
> **v2.1b（Phase 0 GATE 修复修订，2026-11-05）**：按独立审查 `AUTOMATION_LOCK_PROTOCOL_PHASE0_INDEPENDENT_REVIEW.md`（CONDITIONAL PASS）修复 GATE 段两处所有权出口缺陷（P2-1/P2-2，均经三运行时实测坐实），协议核心机制不变：①GATE 的 session 清理（门 C1a）不再抛出——瞬态错误有界重试，仍败记 WARN `cron-lock.session-residue`，acquire 所有权完整交付，残留由 RL4 复清或恢复链 C3 老化回收；②GATE 读失败子分支不再等价于「未发布成功」——经 **stat 同体确认**（holder 与本 session staged 同 inode，RS2 先例）判定归属：同体成立→卸载己方 holder+清 session（fail-cleaned，盘面零残留）；卸载失败→ERROR `cron-lock.gate-residue`+fail-residue（幻影 holder，自愈边界=本进程退出，§10-4 同族，如实声明）；同体不成立/无法确认→禁删（C2「不可读即删禁止」同款取舍）→fail；组合入口另加 try/catch 兜底（意外异常经同体确认收口后返回 gate-error，绝不遗留无主 holder）。§4.6 新增两事件（见下）。
> **P3 实施披露（Phase 0 GATE 修复轮）**：①**自然 RS1-EEXIST 证据边界**：静态控制流穷举表明自然交错确定性不可达（双恢复者进入 RESTORE 均需 RV2 mismatch，而 mismatch 无非撕裂读来源：reaping 名私有、他人只能 C2 删→ENOENT；rename 双成功机理未探究不可依赖）——B7 为**注入式等价覆盖，不是自然竞态复现**，无自然交错运行时复现。②**垃圾残留对象族**：不可读垃圾字节会阻断协议内自动恢复（C2 禁不可读即删=安全取舍），残留族**不仅 reaping，也包括 holder**（GATE fail-residue/RL3 持续失败等路径），此类状态需人工干预，协议不自动清理所有异常残留。③**竞态探针轮数**：Phase 0 实测为每运行时每组 50 轮（附录 A 原定 100 轮），本轮未完成 100 轮验证，样本为原语级证据。④**时间裕量证据边界**：Electron 侧断言使用 recoverMs=1500ms+老化 2000ms 以规避进程启动延迟的时间脆弱（仅降低脆弱概率，不等于理论上消除调度时序风险）。⑤**RL3 确认读残余**：release 的卸载确认读在「并发 RESTORE 复原了他者/幻影 holder」窗口可把成功卸载误报为 release-failed——token 已消费（重试=no-op）、确认读失败路径**不删任何对象**，无安全影响；成立条件=µs 窗并发复原，现有测试未专项覆盖，标记为**已知非阻塞风险**（修复留待实施轮顺带）。⑥**mintToken 导出面**：模块级 export 已收缩（组合入口内部使用；测试经 engine.mintToken）。
> 顺序 FS 语义断言在真实环境（Windows 10.0.26200 / NTFS，node v24.16.0 与 bun 1.4.2）以行为探针验证（§6、附录 A），第三轮与 Delta 复审均已独立复核。**探针语义是经验结论而非定理，协议保证以「这些语义成立」为前提条件（§5.4）。**
> **v2.1a（Phase 0 开工更正，2026-11-05）**：进入 Phase 0 实施前，按最终极窄复核（`AUTOMATION_LOCK_PROTOCOL_FINAL_DELTA_REVIEW.md`，CONDITIONAL PASS）的剩余事项完成三处文档更正（**协议机制不变**）：① §9.2 #9 异常出口计数更正——:358 loadCrons / :362 loadRuns 的读取与解析均被各自 try/catch 全量捕获、语言上不可抛，真实可自然逃逸的同步异常出口仅 **:365 updateCrons（经 saveCrons，无捕获）**；出口清单维持 9 项（多报不漏报），finally 兜底方案不变。② T-desync c 变体 b 标记为「剧本内部矛盾、RS1-EEXIST 不可达」，**不得作为已实现或已证明的用例**（§8.2 行首横幅），保留问题待重设计「恢复者 vs 恢复者」自然交错或降级为注入式等价。③ §5.4-一.7 补 uuid 防线威胁模型边界（不防具备文件权限的恶意方）；§9.2 #8 补宿主义务「仅受理成功后登记 token 消费闭包」。

---

## 1. 当前协议失效原因

现状（`src/main/agent/tools/cronTools.ts:231-288`）：

```
acquire:  mkdir(lockPath) ──失败(EEXIST)──→ 读 holder 判 pid
          成功 → write(holder) → return true            ← 快路径 :234-236
接管:     rmSync(lockPath, recursive)                   ← :265 无条件摧毁
          mkdir(lockPath) → write(holder) → 重读校验     ← :270-277
释放:     读 holder pid===我 → rmSync(recursive)         ← :283-288 仅 pid 归属
```

四个结构性根因（第二轮审查 §5 已判定，本文确认并补充机理）：

| # | 根因 | 位置 | 机理 |
|---|---|---|---|
| ① | **写不绑定目录实例**：`writeFileSync(路径)` 按路径名解析，rm+mkdir 重建后同一路径指向**新的目录对象** | :235 / :271 | A 在自己 mkdir 的目录上写 holder，若期间 B rm+mkdir 重建，A 的写落进 B 的目录对象 |
| ② | **rm 无复验**：`rmSync(recursive, force)` 无条件摧毁路径上任何内容 | :265 | 慢一拍的接管者会删掉先胜者刚建立的**活锁**（holder 完整、pid 活） |
| ③ | **归属校验自指**：读回的正是自己刚写的文件，「校验通过」不构成任何排他证据 | :276-277 | 先胜者已进临界区后，迟写者覆盖 holder 仍能通过自身校验 |
| ④ | **临界区入口无所有权约束**：校验通过到进入临界区之间无任何机制阻止所有权已转移 | 协议层缺失 | 依赖②③成立才有意义，而②③不成立 |

更深的机理：**该协议用「事后读回验证」替代「原子授予」**。文件系统对 `write+read-back` 不提供任何排他语义；排他必须来自 FS 原子的 check-and-create 类操作（mkdir/link 的 EEXIST 语义）。现协议唯一原子的一步是首次 mkdir，但接管路径恰恰绕开了它。

## 2. 三条双持交错的根因映射

（引用 AUTOMATION_B1_SECOND_REVIEW.md §5 原文时序）

- **IH-1**（µs 级停顿，A 的 holder 写进 B 重建的目录，双方校验均通过）→ 根因①+③。
- **IH-1'**（慢接管者的 rmSync 落在先胜者的活锁上）→ 根因②。
- **IH-2**（创建者快路径 mkdir 后挂起 >5s，恢复者接管后，创建者恢复写入成功并 return true）→ 根因①（快路径写不绑定实例）+④（快路径无校验）。
- 附加缺陷：释放仅按 pid 归属（:286），同进程新锁可被旧 run 的迟到释放误删（跨进程由 pid 不同侥幸规避，但语义弱）——设计目标 6 要求显式修复。

## 3. 候选方案对比

判定标准：互斥可证明性 > 崩溃恢复 > 暂停安全 > Windows 兼容 > 实现复杂度。

### 方案 A：修补现有 rm 协议（rm 前复验 + 实例令牌 + 校验前后双查）

- 原子性依赖：无新原语，仍靠 rm+mkdir+write 三步非原子组合。
- 分析：rm 前复验（重读 holder 确认仍是观察到的死 pid）只能把 IH-1' 的窗口从「无界」缩到「复验→rm 之间 µs 级」，**结构上不可消除**——复验与 rm 之间状态仍可改变。写前后双查同样存在检查-行动窗口。
- 双持交错：IH-1 缩窗版仍成立（A 在两次校验之间被停顿）。
- 结论：**否决**。第二轮审查标准明确要求可证明互斥；「缩窗」是被审查标准拒绝的形态。列出仅为完备性。
- **v2 与方案 A 的界线（回应第三轮审查「标准自我不一致」判定）**：方案 A 的形态是「复验缩窗，窗口内命中 ⇒ **静默销毁**（不可检测、不可恢复、无任何事后证据）」。v2 的恢复路径是「复验（RV）+ 后验（RV2）+ 违配复原（RESTORE）+ 破坏步骤（R2/R3）仅在内容比对相等后执行」：µs 窗口同样不可消除，但窗口内命中的后果从「静默销毁」变为「**必被检测、发布名可复原、破坏步骤未执行、接管被中止**」。差别不在窗口存在性，而在窗口后果是否有界且可观测。§5.4 按此给出分级承诺，不声称绝对单持。

### 方案 B：唯一临时目录 + 原子 rename 占位

- 设想：acquire = mkdir(唯一临时目录) + 预写 holder + `rename(临时目录, lockPath)`；接管 = 同一操作对陈旧锁的替换。
- 原子性依赖：`rename(目录→已存在目录)` 的替换语义。**探针证伪**（§6 表）：
  - Windows（node/bun 实测）：目录 rename 到已存在目录（无论空/非空）→ **EPERM 失败**。即 rename 在 Windows 上**不是替换原语**，陈旧锁无法用 rename 接管；必须先删旧目录，回到两步竞争。
  - POSIX：rename(目录→**空**目录) 会**成功替换**——与 Windows 行为分裂；「空锁目录可被 rename 原子替换」仅在 POSIX 成立，证明无法跨平台统一。
  - 且 `rename(文件→已存在文件)` 在 Windows 实测**静默替换**（content 变为源内容）——任何基于文件 rename 的发布步骤都会无声覆盖他人 holder。
- 双持交错：接管必须「先删后 rename」，删即回到方案 A 的不可消除窗口。
- 结论：**否决**（证据：探针 rename_dir_onto_empty_dir=ERR:EPERM、rename_file_onto_existing_file=OK[替换]）。

### 方案 C：操作系统句柄/独占文件锁（Windows `CreateFileW` 独占共享模式 / `LockFileEx`；POSIX `flock`/`fcntl`）

- 原子性依赖：内核强制。独占打开是内核原子操作；**持有者进程死亡由内核自动释放**——唯一「零接管协议」方案：无陈旧锁、无 holder、无判活。
- Windows 实际语义：`CreateFileW(dwShareMode=0)` 打开的文件，第二个打开者立即失败（ERROR_SHARING_VIOLATION）；进程死句柄关、锁自动消失。语义完美。
- **关键限制**：Node/Electron 的 `fs` 模块**无法触达**——Node 打开文件固定携带 FILE_SHARE_READ|WRITE|DELETE，无 share-mode 参数，无 LockFileEx/flock 绑定。纯 JS 不可达，需原生插件（node-gyp/prebuild）。
- 工程成本：本项目原生模块构建已有痛点（better-sqlite3 需手工对齐 Electron ABI）。为一把锁引入常驻原生依赖，维护成本不成比例。
- 结论：**本轮否决、保留为未来选项**。若未来引入原生层（或迁移到支持 FFI 的宿主），锁协议可整体替换为句柄锁并删除全部恢复逻辑。正确性上限最高、当下成本最高。**它也是唯一能提供「无恢复逻辑、零判活依赖」互斥的替代方向——本设计不以弱化验收标准的方式回避这一事实（§5.4）。v2.1 不改变该评估：替代方案的触发条件 = pid 两向误判残余在实际运行中真实发生，或原生层落地（§5.4-四）。**

### 方案 D：无破坏收敛（append-only claims + generation/fencing token）

- 设想：锁目录只增不删；竞争者各自 mkdir(claims/<uuid>)（原子）；owner = 全目录扫描后的确定性收敛规则（最高 generation，tie 按 uuid 序）；资源侧按 fencing token 拒绝旧代写。
- 原子性依赖：mkdir 原子成立；但「谁是 owner」需**多次读盘收敛**，且把收敛视图转化为资源级互斥要求**资源本身支持 CAS**（crons.json 的写入必须拒绝代数低于当前文件代数的写）——文件系统**无原子 compare-and-swap**，「读检查→写」仍是两步窗口，fencing 在纯 FS 上退化为「延迟覆盖」而非「拒绝」。
- 双持交错：两个进程在同一瞬时各自扫描可能看到不同子集（读写并发），收敛规则的判定本身有窗口；真正互斥仍需资源侧配合，而资源侧做不到原子 CAS。
- 结论：**作为主协议否决**；其「uuid 身份令牌 + 所有权移交必须原子单胜者」思想被推荐方案吸收。

### 方案 E：NTFS ADS / xattr 元数据锁、TODO 队列等其他

- NTFS 备用数据流：Node fs 无 ADS API（需原生或 PowerShell 子进程）；POSIX xattr 平台分裂。否决。
- 纯轮询 TODO 文件队列：无排他原语，退化为方案 A。否决。

### 推荐：方案 F —— 受约束破坏目录锁（Constrained-Destruction Directory Lock），v2.1 修订

核心思想一句话：**保留 mkdir 的原子互斥作为唯一「授予」点；holder 发布用 `link()` 的 create-if-absent 原子性（存在即 EEXIST，绝不覆盖）；接管的一切破坏操作必须携带证据（快照复验 + 内容比对），违配即检测、复原、中止，复原后按同 inode 语义清理自身移名产物；全部清理删除受准入门（§4.5）约束；所有权身份 = 每次获取唯一的 uuid（盘上 holder）+ 调用者作用域释放令牌（进程内能力对象）双轨；旧持有者的一切路径经由其私有 session 子目录路由，实例一旦被替换即 ENOENT。**

该方案属于任务 §三 要求比较的「原子目录创建 + 不可竞争的接管机制」与「唯一 owner token」两个方向的合成，避开「原子 rename」（§6 证伪）与「OS 句柄」（当下不可达）。

## 4. 推荐协议规格（v2.1）

### 4.1 目录布局与合法条目

```
<lockPath>/                        # 锁本体（目录），如 .nexus/crons.json.lock 或 .nexus/cron-<id>.fire.lock
  holder                           # 发布的持有者：JSON {pid, uuid, acquiredAt}
  .session.<uuid>/holder.staged    # 某次获取尝试的私有暂存子目录（发布即清）
  holder.reaping.<uuid>            # R1 移名产物（内容=被移走的 holder 原字节；待比对/复原/清理）
```

规则：**目录内出现以上模式之外的条目 = 非法残留**，由恢复路径按准入门清理。holder 文件不保持打开句柄（写完即关，避免 Windows 句柄占用问题）。

### 4.2 原语清单及其原子性覆盖（探针实测，node/bun 双一致；第三轮与 Delta 复审独立复核一致）

| 原语 | 实测语义 | 原子性覆盖 | 不覆盖 → 协议对策 |
|---|---|---|---|
| `mkdir(P)` 目录 | 已存在 → EEXIST | 「检查+创建」单步 | — ；作为唯一授予点 |
| `rmdir(P)` 目录 | 非空 → ENOTEMPTY；空 → 删除 | 「空检测+删除」单步 | — ；作为唯一删目录手段 |
| `link(src→dst)` 文件 | dst 已存在 → EEXIST 且 **dst 原样**；不存在 → 创建；**成功后 src 与 dst 为同一 inode 的两个名字**（硬链接定义；unlink 其中一名不影响另一名数据——RV3 清理的前提语义） | 「检查+创建」单步 | — ；作为 holder 发布手段与 RESTORE 复原手段 |
| `unlink(P)` 文件 | 删除一名；目录 → EPERM/EISDIR（**文件专用**，目录用 rmdir/递归删——v2.1 P3-1 更正） | 删「名字」 | — |
| `rename(src→dst)`，dst 不存在 | 原子移动，**dst 内容 = 源内容**（RV2 比对前提）；**但并发同源 rename 可能双双成功**（探针：双进程 100 轮竞争 198/199 次 OK——Windows 下不构成可靠单胜者闸门） | 移动本身 | 并发竞争 → 协议仅将其用作「把 holder 移出发布名」的证据保全操作（内容不丢失，可比对、可复原），**互斥不依赖其单胜性**；互斥最终由 RV/RV2 证据链 + rmdir→mkdir→link 仲裁链承担 |
| `rename(src→dst)`，dst 是已存在文件 | **静默替换（实测 content 变为源）** | 无保护 | **协议全局禁止此用法** |
| `rename(目录→已存在目录)` | **EPERM 失败（空/非空皆然，Windows 实测）** | 无替换语义 | **协议不使用目录 rename** |
| `writeFileSync(私有 session 路径)` | 父目录被替换后 → ENOENT | 路径解析即校验 | — ；所有权关键写全部路由经私有路径 |
| `readFile`（对刚 rename 的 dst / 在写中的 holder / reaping） | 可能读到撕裂内容（并发写/移动中途） | 无 | RV/RV2/RL2 的比对失败一律按「状态已变」安全处理（放弃或复原），撕裂不会导致破坏性动作 |
| `stat(P).ino/.dev`（NTFS） | 同 inode 两名 → ino/dev 相等（RV3 同体确认依据；**依赖硬链接语义，非 NTFS 上 link 本就 EPERM fail-closed，该确认不独立承担安全**） | 事后校验 | — |

### 4.3 协议流程（伪代码，实施轮据此实现）

```text
常量: RECOVER_MS = 5000（参数注入，测试可调小）；RETRY_BUDGET = 3（acquire 循环上限）；
      IO_RETRY = 3 次 × 10ms（单个 FS 原语遇瞬态 EBUSY/EPERM 的有界重试）

# ── 释放令牌（v2.1，P1-1 修复）─────────────────────────────────
# token = 进程内 JS 对象 {lockPath, uuid, createdAt, state: 'live' | 'consumed'}
#   · 身份 = 对象引用相等（进程内不可伪造：调用者无法构造出与 acquire 内部所建对象
#     引用相同的对象；协议不提供任何「按 lockPath 查询当前持有者」的释放通道）
#   · uuid 与本次获取发布到 holder 文件的 uuid 为同一值（创建时绑定，不可变）
#   · state 仅在 release RL1 同步状态机中转移；JS 单线程 ⇒ 检查+置位之间无 await、无交错窗口
#   · 令牌不持久化：进程退出即消失；对应 holder 由跨进程恢复链处理
#   · 每次成功 acquire 产生一个新 token；同 lockPath 重复 acquire 被 E1 自拒 ⇒ 不产生并发双 token
#   · 克隆边界（放行条件修订 P3-1）：浅拷贝/结构化克隆（structuredClone、对象展开、跨上下文
#     传递）不产生有效新身份——克隆体自带 state:'live' 可通过 RL0/RL1，引用身份与同步状态机
#     两道防线对其失效；最终校验只剩 RL2 uuid 比对（128 位随机不可猜，必拒）。令牌不得经
#     克隆通道传递；防线分层表述见 §5.4-一.7

acquire(lockPath) -> {ok: false} | {ok: true, token}
  uuid = randomUUID()                       # 每次获取尝试唯一（fencing 身份）
  loop < RETRY_BUDGET:
    L1  mkdir(dirname(lockPath), recursive)          # .nexus 保底
    L2  mkdir(lockPath)
        OK       → goto PUBLISH                     # PUBLISH 仅允许从本入口进入（见 P0）
        EEXIST   → goto EVALUATE
        其他错   → 有界重试 → 仍败 → return {ok:false}
  预算耗尽 → return {ok:false} + WARN[cron-lock.acquire-exhausted]{lockPath, tries}
        # 语义：放弃本次获取；未发布、未清理任何他人条目，不留中间状态

  P0（前置约束）: PUBLISH 段的合法性前提是「lockPath 目录是我在本轮 L2 刚 mkdir 胜出的
     实例」。实现为控制流保证（唯一入口 L2 OK），步骤级导出时以断言守卫；任何其他路径
     进入 PUBLISH = 实现错误。

  PUBLISH:
    P1  mkdir(lockPath/.session.<uuid>)
        ENOENT/EEXIST → continue loop            # µs 窗口内目录已被合法恢复者移走
    P2  write(.session.<uuid>/holder.staged, {pid, uuid, acquiredAt})
        ENOENT → continue loop                   # 实例已被替换（IH-1/IH-2 的结构性关闭点）
    P3  link(.session.<uuid>/holder.staged, lockPath/holder)
        OK    → goto GATE
        EEXIST→ continue loop（防御：目标目录已非我所建）
        其他错 → 有界重试 → 仍败 → return {ok:false}

  GATE:（CS 入口 uuid 复验 —— 必选，非可选）
    重读 lockPath/holder → 内容 uuid === 我的 uuid？
    是 → 清理自己 session（门 C1）→ 建 token{lockPath, uuid, state:'live'}
         → return {ok:true, token}
    否 → WARN[cron-lock.gate-fail] → 终止持有意图（未发布成功，无可释放物）→ return {ok:false}
    # 正常路径永不触发；关闭「acquire 成功 → 进 CS 之间所有权已易主」的窗口

  EVALUATE:
    E1  read holder → 快照 S（原始字节 + 解析出的 pid）
        I/O 失败 → 有界重试 → 仍败 → return {ok:false}
        pid === 我      → return {ok:false}       # 同进程重复 acquire 自拒；不发新 token
        isPidAlive(pid) → INFO[cron-lock.holder-alive]（限频：同 holder 60s 一条，含 pid/ageMs）
                          → return {ok:false}     # 活持有者（含暂停中、含 pid 被复用——假活方向见 §10-2）
        pid 判死        → goto RECOVER_DEAD，携带 S
        缺失/不可解析   → E2
    E2  stat(lockPath):
        是文件 → unlink（B1 之前文件锁残留迁移）→ continue loop
        目录且 now - mtime < RECOVER_MS → return {ok:false}    # fail-safe：创建中
        否则 → goto RECOVER_HOLDERLESS

  RECOVER_DEAD:（携带快照 S）
    RV  前置复验: 重新 read holder
        字节 ≠ S.content        → continue loop   # 发布名已变（可能已易主），回 EVALUATE 重评
        ENOENT                  → continue loop   # 他人已移名，回 EVALUATE
        pid 仍判死？否           → continue loop   # 复用/误判修正
        # ⚠ RV 通过 → R1 执行之间仍存在 µs 级残余窗口（本设计不可消除项，见 §5.4/§10），
        #   由 RV2 兜底：窗口内命中的后果是「检测 + 复原 + 中止」，不是静默破坏。
    R1  rename(holder → holder.reaping.<uuid>)
        OK     → RV2
        ENOENT → continue loop
        其他错 → 有界重试 → 仍败 → return {ok:false}
    RV2 后验: read holder.reaping.<uuid>，与 S.content 逐字节比对
        相等   → goto R2                        # 我移走的正是判死的 holder，证据链闭合
        不等   → goto RESTORE                   # 移走的是他人刚发布的 holder（F1 类竞态命中）
        ENOENT → WARN[cron-lock.reaping-gone] → continue loop
                 # 我的 reaping 被他人按门 C2 清走 ⇒ 清理者已验证其内容 pid 判死 ⇒
                 # 原 owner 已死，接管已由他人合法完成 ⇒ 我放弃（不重试、不接管）
        # 撕裂读（≠S 且实为死 holder 副本）→ 误触发 RESTORE → 复原后回 EVALUATE 重走，
        # 多一轮循环，无害（fail-safe；场景 5 第三分支，v2.1 P3-4 补全）。

  RESTORE:（把误移走的 holder 复原回发布名，随后中止接管；v2.1 P2-1 修订）
    RS1 link(holder.reaping.<uuid> → holder)
        OK     → RS2
        EEXIST → CRITICAL[cron-lock.race-restored]{uuid, lockPath}
                 → 保留 reaping 不删（他人已在发布名发布；reaping 交恢复链按门 C2 处置，
                   自愈边界 = reaping 内容 pid 所在进程退出，§10-6b）→ continue loop
        其他错 → 有界重试 → 仍败 → CRITICAL → 保留 reaping → continue loop
                 # 楔死风险如实披露（§10-6c）；此时 holder 缺失 + reaping 在，
                 # 目录非空 + mtime 新鲜 ⇒ 他人接管被阻 ⇒ 无双持
    RS2 RV3 同体确认: stat(holder) 与 stat(holder.reaping.<uuid>)
        ino 与 dev 均相等 → RS3
        不等/不可 stat    → CRITICAL[cron-lock.restore-residue]
                            → 保留 reaping 不删（同体关系未证实，盲删可能破坏数据载体）
                            → continue loop（后果同 RS1 失败路径，§10-6c）
        # 依据：link 成功即同名 inode（硬链接定义 + §6.1 实测）；此步为廉价 belt，
        # 防 FS 语义异常（如异常介质上 link 行为偏离）。不以此步承担主要安全职责。
    RS3 unlink(holder.reaping.<uuid>)（仅此一名；门 C1-v2.1 扩展条款）
        OK     → CRITICAL[cron-lock.race-restored]{uuid, lockPath} → continue loop
                 # 目录终态 = {holder=他人活 holder 原字节}：复原完整、无残留、无双持
        ENOENT → CRITICAL → continue loop
                 # reaping 被他人按门 C2 清走 ⇒ 内容 pid 已判死 ⇒ 原 owner 已死 ⇒ 无害
        其他错 → 有界重试 → 仍败 → CRITICAL[cron-lock.restore-residue] → continue loop
                 # 残留后果与自愈边界如实披露（§10-6a）：楔死至 reaping 内容 pid 所在
                 # 进程退出，非自愈；互斥未破（无人可在此目录接管）
    # RS3 的删除为何不可能伤及他人：目标是本次恢复自建的唯一名字 holder.reaping.<我的uuid>
    # （uuid 每次获取唯一，随机 128 位）；该名此刻与 holder 同 inode（RS2 已确认），unlink
    # 只移除 reaping 名，holder 名下数据完整（§4.2 link/unlink 语义行）。协议中不存在任何
    # glob 式 reaping 清理；他人 holder/staged 名字模式与本名不同，按名不可命中。

  R2  清理（全部按 §4.5 准入门执行；全部 ENOENT 容忍——并发恢复者重复清理无害）:
      - 自己的 reaping.<uuid>（内容经 RV2 比对 === S，已判死）→ 删（门 C1）
      - 他人的 reaping.*：读内容 → pid 判死 → 删；pid 活 → 跳过；不可读 → 跳过（门 C2）
      - 他人的 .session.*：mtime 年龄 > RECOVER_MS → 删；否则跳过（门 C3）
      依据：本目录此刻无有效 holder（RV/RV2 已证实发布名空、被移者判死），
      可删对象已被门谓词逐项限定，不再「按名重枚举即删」。

  R3  rmdir(lockPath)
      ENOTEMPTY → continue loop（防御：期间出现了 holder → 回评估）
      OK/ENOENT → continue loop                 # 回 L2，mkdir 竞争（互斥仲裁点）

  RECOVER_HOLDERLESS:（holder 缺失/不可解析且已超时）
    H1  清理（同 R2 的门 C2/C3；无「自己」条目）
        最坏后果 = 某个暂停 >RECOVER_MS 的获取者下一步 ENOENT 而放弃 —— 永不双持（fail-safe）
        新鲜 session（in-flight 获取者）永不被清（门 C3）—— 关闭 F2/T6b
    H2  rmdir(lockPath)
        ENOTEMPTY → continue loop（期间有人发布了 holder）
        OK/ENOENT → continue loop                 # 回 L2 竞争（互斥仲裁点）

release(token):                       # v2.1：唯一释放通道；必须传令牌，无 lockPath 版本
  RL0 token 校验: 非对象 / 缺字段 / lockPath-uuid 类型不符
      → ERROR[cron-lock.release-badtoken] → no-op     # 防御：伪 token 不可触达文件
  RL1 状态机转移（同步，无 await）: token.state
      'consumed' → no-op（静默）                        # 重复/迟到/双重释放的唯一出口
      'live'     → token.state = 'consumed'
      # 证明锚点：本 token 的消费资格在创建时绑定其不可变 uuid（=它那次获取发布的 uuid）；
      # 消费后任何携带本 token 的调用永远停在 RL1，到不了 RL2/RL3——旧令牌不可能消费
      # 新令牌对应的 uuid（完整论证见 §5.4-一.7 与 V2_1 报告 §3）。
  RL2 read holder:
      uuid === token.uuid → RL3
      ENOENT    → 10ms × IO_RETRY 复读（等待竞态 RESTORE 的在位复原完成）
                  仍缺 → WARN[cron-lock.release-noop] → 终止
                  # 我的 holder 被竞态恢复者暂时移走且未及复原；我的所有权意图已表达。
                  # 残余 = 复原后成「幻影 holder」，自愈边界 = 我的进程退出（§10-5）
      uuid ≠ token.uuid / 不可解析 → WARN[cron-lock.release-noop] → 终止（锁已非我：绝不删）
      # 第二道防线：即使某实现缺陷放行了错误 token，uuid 比对仍拒绝删除他人 holder
  RL3 unlink(holder):
      OK     → RL4
      ENOENT → 同 RL2 的有界重试；仍缺 → WARN → 终止
      其他错 → 有界重试 → 仍败 → ERROR[cron-lock.release-failed] → 终止
               # holder 残留（内容=我的 uuid/pid）——由 RECOVER_DEAD 主链在我的 pid 判死后
               # 正常接管回收（E1→RV→R1→R2→rmdir；v2.1 P3-2 门引用更正：C2 只覆盖
               # reaping.*，holder 本体不归 C2）。
               # token 已 consumed：同 token 重试释放 = no-op（任务 §二-P1-1 语义）；磁盘
               # 持续故障属 ERROR 级环境问题，交人工。
  RL4 目录清理（v2.1 P3-1 原语更正：.session.<uuid> 是目录，禁用 unlink）:
      rmSync(lockPath/.session.<uuid>, {recursive, force})   # 仅自有 session 路径 + 自有 uuid
                                                             #（协议中唯一允许递归删的位置）
      rmdir(lockPath)
      ENOTEMPTY → 留给恢复 GC（holder 已卸载，所有权已终止）
```

**上层调用点（v2.1 撤回「零改动」，改为令牌线程化——详见 §9.2）**：`acquireCronFireLock / acquireCronRegistryLock` 返回值从 `boolean` 改为 `{ok, token}`；`releaseCronFireLock / releaseCronRegistryLock` 第一参从 `(workspaceRoot, cronId)` 改为 `(token)`。**9 项所有权出口**清单（含 :359 fresh-dedup 退出与异常逃逸兜底——放行条件修订补全）与移交链分析见 §9.2。`updateCrons`（:164-177）、`recordFailureStreak`（cronRuns.ts:157-173）的内部逻辑不变，仅持有/传递 token。

### 4.4 holder schema 兼容与混合版本共存

新 holder：`{pid, uuid, acquiredAt}`。B1 遗留 holder 无 `uuid` → evaluate 按 pid 判活照常；release 遇无 uuid 的 holder 且 pid===我 → 视为同进程遗留：v2.1 下此类锁没有 token（协议切换前获取），仅允许走「pid 归属 + token 缺失」的一次性迁移路径（实现为迁移专用内部方法，不对上层暴露 lockPath 版 release）；接管路径 RV/RV2 对旧 schema 同样适用（快照=整文件字节，比对与 schema 无关）。lockPath 为文件（B1 之前文件锁残留）→ E2 分支 unlink 迁移（现有代码已有同类意图，:250 注释）。

**混合版本共存（第三轮 P3）**：若同工作区同时存在运行旧协议（rmSync 接管）的进程与新协议进程，本设计的全部保证**不成立**（旧进程的破坏不经过任何门）。事实约束：Nexus 是单机桌面应用，所有并发进程（Electron main + host 子进程 + cron 实例 worker）来自同一次安装，应用升级即全量重启 ⇒ 共存窗口≈0。实施轮在 holder 解析时对旧 schema 打 INFO 日志以观测异常共存。该窗口如实列入 §10-11。

### 4.5 清理准入门（所有「删除」操作的统一前置，实现为单一 helper，测试逐门断言）

```
门 C1（己方条目）→ 可删：
    (a) 自己的 .session.<uuid>（含其内部 staged；目录用递归删，见 RL4——v2.1 P3-1）；
    (b) 内容经 RV2 逐字节比对等于自己快照的 holder.reaping.<uuid>（已证实判死）；
    (c) 【v2.1 新增，P2-1】经 RS2 RV3 同体确认（ino+dev 相等）的本次恢复自建
        holder.reaping.<uuid>——绑定「本次 RESTORE 操作 + 该确切名字」，非模式匹配。
门 C2（他人 reaping）→ 仅当「内容可读 且 其中 pid 判死」→ 可删：
    pid 活 → 跳过（可能是竞态 RESTORE 流程的在途工件，属活 owner）；
    不可读 → 跳过（禁止「不可读即删」：不可读可能恰是被竞态移走、待复原的活 holder，
             删之即永久不可复原；等下一轮恢复重读——瞬态读失败 ms 级自愈）。
门 C3（他人 session）→ 仅当「条目 mtime 年龄 > RECOVER_MS」→ 可删：
    in-flight 获取者的 session 是新鲜的，永不被迟到清理击落（关闭 F2/T6b）。
门 C4（holder 本体）→ 移除/销毁 holder 的合法通道穷举仅三条：
    (a) release：RL1 令牌消费 + RL2 uuid 复读匹配（v2.1：无 token 无释放通道）；
    (b) R1：RV 快照复验 + RV2 后验比对 + 违配即 RESTORE；
    (c) E2：lockPath 为文件（B1 前残留，非本协议 holder）时的迁移 unlink。
    实现层面：holder 的 unlink/rename 调用点仅存在于上述三处，helper 之外不许出现。
```

### 4.6 可观测性（对应 F4 缓解与竞态证据链落地）

| 事件 | 级别 | 字段 | 触发 |
|---|---|---|---|
| cron-lock.acquire-exhausted | WARN | lockPath, tries | RETRY_BUDGET 耗尽 |
| cron-lock.holder-alive | INFO（同 holder 限频 60s） | lockPath, pid, ageMs | 恢复被活 pid 阻断（含假活方向，§10-2） |
| cron-lock.gate-fail | WARN | lockPath, uuid | GATE 复验不符 |
| cron-lock.race-restored | CRITICAL | lockPath, uuid | RV2 违配 + RESTORE 完成（F1 类竞态命中的唯一痕迹） |
| cron-lock.restore-residue | CRITICAL | lockPath, uuid, phase: link\|rv3\|cleanup | RESTORE 链任一步失败导致 reaping 残留（§10-6，楔死边界声明） |
| cron-lock.reaping-gone | WARN | lockPath, uuid | RV2/RS3 ENOENT（他人按门合法清走） |
| cron-lock.release-badtoken | ERROR | — | release 收到非法 token |
| cron-lock.release-noop | WARN | lockPath, uuid | release 未命中己方 holder |
| cron-lock.release-failed | ERROR | lockPath | release 原语重试后仍败 |
| cron-lock.fs-probe-failed | ERROR | 卷/语义项 | 启动探测断言失败（§6.2） |
| cron-lock.session-residue | WARN | lockPath, uuid, phase | GATE/RL4 己方 session 清理失败（残留由 RL4 复清或 C3 老化回收） |
| cron-lock.gate-residue | ERROR | lockPath, uuid, kind, phase | GATE 同体确认成立但卸载失败（幻影 holder，自愈边界=本进程退出） |

日志先行，UI 面板不在本设计范围。

## 5. 核心不变量与正确性论证（v2.1）

### 5.1 不变量

- **I1 唯一发布（证明级）**：任意时刻 lockPath 下至多一个 `holder` 文件。由 `link` 的 create-if-absent（EEXIST，探针 100/100 单胜者）保证——发布永不覆盖；移除 holder 的通道被门 C4 **穷举**为三条（release/R1/E2），不存在第四条。
- **I2 授予唯一（证明级）**：「创建 lockPath 目录」由 `mkdir` 原子仲裁，任一时刻恰一胜者；败者进入评估，绝不并发发布。
- **I3 活持有者保护（v2 修订——由「绝对不可剥夺」降为「剥夺必被检测且可复原；剥夺窗口内不可接管」）**：
  - `rmdir` 对含 holder 的目录必败（ENOTEMPTY）；门 C2/C3 使清理永不触碰活 owner 的工件；
  - R1 是唯一可达活 holder 的移名通道，但受 RV+RV2 约束：竞态命中 ⇒ RV2 内容比对必不等 ⇒ RESTORE 复原 + CRITICAL 日志 + 中止接管，破坏步骤（R2/R3）在违配下**不可达**；RESTORE 自身的移名产物按 RS2/RS3 同体确认后清理，不留 ghost reaping（v2.1，§10-6 残留路径单列）；
  - 「移走 → 复原」窗口内，目录非空（含 reaping）且 mtime 新鲜 ⇒ 一切第三方接管被阻（E2 fail-safe / H2 ENOTEMPTY）；
  - 暂停 ≠ 死亡 ⇒ 暂停的持有者不暴露于剥夺，仅暴露于「pid 复用假活导致他人无法接管」的反向风险（可用性，§10-2）。
- **I4 失权/失步者无害化（v2 修订——「结构性」仅限发布侧；恢复侧为证据门约束）**：
  - 发布侧保持结构性：P1/P2 的 ENOENT 路由（实例被换 ⇒ 一切关键写 ENOENT ⇒ 放弃自身获取，fail-safe）；
  - 恢复侧：RV（快照+判死复验）→ R1 → RV2（内容比对）→ 违配即 RESTORE+中止；不匹配的破坏步骤永不执行。失步恢复者对活锁的最坏影响 = 一次被检测、被复原、有日志的移名抖动。
- **I5 破坏面有界（v2 修订）**：`rmdir` 只作用于空目录；一切删除经 §4.5 准入门；门 C4 穷举 holder 通道。「误删活锁」在操作集合层面不可表达——删除动作只能经门，而门的谓词在「对象属于活 owner」时全部为假。
- **I6 身份强校验（v2.1 重写——释放能力双轨模型）**：
  - **盘上身份**：holder uuid。release RL2 复读比对；接管/恢复 RV2 比对；pid 仅用于判活。
  - **进程内能力**：释放令牌（§4.3 token）。每次成功 acquire 产生唯一新 token（JS 对象引用身份 + 不可变 uuid 绑定 + state 状态机）；release 必须**先消费令牌（RL1，同步原子）后验证盘面（RL2）**；重复/迟到消费在 RL1 无害化；「按 lockPath 查询当前持有者」的释放通道在协议中**不存在**（实现层面：模块不导出 lockPath 版 release；迁移专用内部方法除外，§4.4）。
  - **旧令牌不可能消费新令牌的 uuid**（v2.1 核心证明，完整版 §5.4-一.7）：(i) Y 的新 token 只能由 Y 的 acquire 创建，X 无法获得其引用；(ii) X 的旧 token 消费后 state='consumed'，一切后续调用停在 RL1；(iii) 即使假设 X 持有未消费的旧 token（X 从未释放），token.uuid=U_X 不可变，RL2 比对 U_Y≠U_X 拒绝；(iv) 状态转移同步无交错，同一 token 的并发释放被串行化，仅第一个生效。四条**并存**构成证明，非「任一独立充分」——(i)(ii) 在令牌被浅拷贝时失效，兜底为 (iii)（分层表述与边界见 §5.4-一.7）。
- **I7 清理准入门**：§4.5 C1-C4 是一切删除操作的必要条件，实现为单一 helper，测试逐门断言。
- **I8 CS 入口复验（必选）**：GATE 关闭「acquire 成功 → 进 CS」之间的所有权易主窗口；正常路径零额外状态（一次读）。

### 5.2 十个场景逐项论证（v2.1 修订：场景 2/5/6/7 更新）

每项给出：执行顺序 → 锁状态 → 当前 owner → 双持?/误删?/死锁?。

**场景 1：A、B 同时首次创建。**
A: L2 mkdir OK → P1-P3 发布 → GATE 发 token。B: L2 mkdir EEXIST → E1 读 holder：缺失 + mtime 新（<5s）→ false；或 holder 已在且 pid 活 → false。
状态：一个 holder（A）。owner=A（持 token_A）。双持=否。误删=否。死锁=否（B 下轮 tick 重试）。

**场景 2：A 持锁期间崩溃，B 接管。**
- 基本路径：A 死（token_A 随进程消失，holder 残留 pid=死）。B: E1 取快照 S → RV 重读字节相等且仍判死 → R1 移名 → RV2 相等 → R2（门内清理）→ R3 rmdir OK → L2 mkdir OK → P3 link 发布 → GATE 发 token_B → B 持有。
- **失步恢复者 C（第三轮 F1 主交错）**：C 在 E1 读得同一死 holder（快照 S′=S）后停顿；期间 B 完整接管并发布活 holder(U_B) 进入 CS。C 恢复后：
  - 停顿跨 RV 之前：RV 重读 holder = U_B ≠ S → 放弃回 EVALUATE → 看到 U_B pid 活 → false。R1 未执行，主交错在 RV 关闭。
  - 停顿跨 RV 落在 R1 前：C 的 R1 命中 U_B（移名成功）→ RV2 读 reaping.<C> = U_B ≠ S → RESTORE：RS1 link 复原 → RS2 同体确认 → RS3 unlink 自身 reaping → **目录终态 = {holder=U_B 原字节}，无任何残留** → CRITICAL 日志 → C 放弃。B 仍在 CS、锁字节无损、全程无感。窗口内目录={reaping.<C>} 非空且 mtime 新 ⇒ 任何第三方 E 被阻。
- 并发接管者 C（同步情形）：可能同样通过 RV/R1/RV2（对同一死 holder，各得内容相等的 reaping 副本或 ENOENT）→ R3 rmdir 竞争恰一人 → L2 mkdir 竞争恰一胜者 → GATE → 恰一个 holder。
- owner 唯一。双持=否。误删=否。死锁=否。失步命中必留 CRITICAL 日志。

**场景 3：A 持锁期间暂停，B 尝试接管。**
B: E1 读 holder pid 活（暂停≠死）→ INFO 日志 → false。B 可达的破坏操作集合为空（I3）。owner=A（暂停中）。双持=否。误删=否。死锁=否。反向风险（假活阻断恢复）见 §10-2。

**场景 4：A 暂停超过恢复阈值后恢复。**（分相位，阈值只作用于「无有效 holder」的目录）
- 相位 a：暂停于发布后（holder 完整）——holder pid 活，E1 false，阈值不适用；A 恢复继续持有。安全。
- 相位 b：暂停于 P3 link 之后、清理 session 前——同相位 a（holder 已发布即安全；session 残留由 release 门 C1/恢复 GC 门 C3 清理）。
- 相位 c：暂停于 P1-P3 中（无 holder，目录含 .session.<A>）：session 新鲜期（<RECOVER_MS）不可清（门 C3）；超阈后恢复者走 H1 清理 → A 恢复后下一步 P2/P3 必 ENOENT → A 放弃本次获取。无双持（A 从未发布）；最坏后果 = A 的一次获取失败（可用性损失，fail-safe，目标 10）。
- 相位 d：暂停于 L2 mkdir 后、P1 前（目录空）：恢复者 H2 rmdir 空 OK → 重建持有 → A 恢复后 P1 ENOENT → 放弃。安全。

**场景 5：A、B 同时发现旧锁失效。（v2.1 补撕裂读第三分支）**
- 同步死 holder 路径：双方 E1 取同一快照 → 各自 RV（均过）→ R1 对同源双成功（探针实证常态）：各自 RV2 有三种实测可能结果：
  1. 得副本且完整读 → 内容===快照 → 继续进 R2；
  2. 得副本但 RV2 瞬时撕裂读（≠快照）→ 误触发 RESTORE → RS1 link 复原死 holder 到发布名 → RS2/RS3 清理 → 回 EVALUATE 重走（多一轮循环，无害，fail-safe；§4.2 撕裂读总则）；
  3. 未得（dst ENOENT）→ 放弃。
  → 继续者的 R2 互相 ENOENT 容忍（门内）→ R3 rmdir 竞争恰一人 → L2 mkdir 竞争恰一胜者 → PUBLISH → GATE → 恰一个 holder。无双持。
- holderless 路径：双方 H1 清理（门 C2/C3，ENOENT 容忍）+ H2 rmdir 竞争 → 收敛到恰一个 mkdir 胜者。无双持。
- 失步情形（一方停顿跨对方完整接管）：归入场景 2 失步路径（RV 关闭或 RV2+RESTORE 关闭，终态无残留）。无双持。

**场景 6：A 接管成功后，B 执行迟到的清理操作。（v2 更正——原「ENOENT 无操作」断言撤销）**
原论证「A 的新目录中不存在这些名字 → ENOENT」不成立：R2/H1 是执行时刻重枚举，不是快照重放。v2 的正确论证：
- holder/目录本体：B 的 rmdir 对 A 的实例（含 holder 或 in-flight session，非空）→ ENOTEMPTY 必败；新鲜 session 不可清（门 C3）；reaping 含活 pid 不可清（门 C2）⇒ A 的锁字节级无损。「无操作」更正为「经准入门过滤后无破坏」。
- **µs 空窗（如实披露）**：A 的 L2 mkdir 成功与 P1 建立 session 之间目录为空——B 的 rmdir/H2 或 release 的 RL4 rmdir 若恰落此窗，会删掉 A 的空实例 → A 的 P1 ENOENT → continue → L2 重竞争。可用性小损，fail-safe，无双持。
双持=否。误删 holder/目录=否。误删 in-flight staged=否（门 C3）。可用性抖动=可能。

**场景 7：A 释放锁时，锁已经属于 B。（v2.1 令牌化重写）**
- 跨进程：A（被接管后恢复）调 release(token_A)：RL1 消费 token_A（首次调用）→ RL2 读 holder uuid=U_B ≠ U_A → WARN + 无操作。B 的 holder 原样。双持=否。误删=否。
- 同进程（v2.1 核心修复，对应 Delta P1-1 反例）：X acquire(token_X, U_X) → X release(token_X)（RL1 消费 + holder 卸载）→ Y acquire(token_Y, U_Y)（新 token，holder=U_Y）→ **X 的迟到第二次 release(token_X)**：RL1 见 state='consumed' → **no-op，到不了 RL2/RL3** → Y 的 holder 字节原样 → Y release(token_Y) 正常。旧令牌对新锁**零作用**（I6 证明链）。
- 同进程 X 未释放时 Y 尝试 acquire：E1 holder.pid===我 → false（自拒，不发新 token）。
- release 中途失败（RL3 unlink 持续错）：token 已 consumed → 同 token 重试 = no-op；holder 残留由 RECOVER_DEAD 主链在 X 的 pid 判死后回收（§10-5）；ERROR 日志。
- 两个 release 并发（同 token）：JS 单线程串行化，RL1 状态机仅第一个生效，第二个 no-op。不同 token 指向同一 lockPath：协议不允许存在（同进程重复 acquire 自拒 ⇒ 同一时刻同 lockPath 至多一个 live token）。
- RL2→RL3 之间的 µs 窗（盲 unlink 误删后继者 holder）仅在 pid 假死残余下可达，且需嵌套误判——§10-1a 放大器说明。

**场景 8：holder 创建或写入中途崩溃。**
- 崩溃于 mkdir 后/P1 前：空目录 → 场景 4 相位 d 的恢复路径。
- 崩溃于 P2 写 staged 中：session 目录 + 半个 staged → 门 C3 超龄清理 → 恢复。
- 崩溃于 P3 link 前（staged 完整）：同上。
- 崩溃于 P3 link 后：holder 已发布 = 正常持有态，走场景 2 死亡接管（token 随进程消失，无释放通道残留）。
任何相位都不会留下「带活 pid 的假 holder」。无双持、无永久死锁（全部残留态收敛到可恢复态）。

**场景 9：进程获得锁后（GATE 通过）、进入临界区前暂停。**
holder 完整 pid 活 → 任意时长暂停下所有竞争者 E1 false（场景 3）→ 安全。GATE 为必选：关闭 acquire-ok→CS 之间被盗窗口；不救 CS 内被盗（仅 pid 假死残余可达，§10-1a）。

**场景 10：临界区执行期间崩溃。**
锁层面=场景 2（pid 死 → 接管）。CS 内半完成的业务效果属于上层语义（run 收割/孤儿判据，B1 已有），非锁协议职责，边界如实注明。

### 5.3 单持论证综述（v2.1 维持，措辞对齐）

临界区入场券 = 「在 L2 mkdir 胜出的目录实例上完成 P3 link 并通过 GATE」。**发布侧**互斥由两个 FS 原子 check-and-create（mkdir/link）直接给出。**恢复侧**：对已发布 holder 的一切移除/销毁通道被门 C4 穷举，其中唯一能触达活 holder 的 R1 携带完整证据链（RV 快照复验 → RV2 内容比对 → 违配即 RESTORE + 中止），破坏步骤仅在证据闭合后可达；RESTORE 自身产物按同 inode 语义清理（v2.1）。结论保持条件化表述：**在探针实证的 FS 语义成立的前提下，任一交错要么以 mkdir/link 仲裁收敛到恰一个 owner，要么把失步者的误动作转化为一次被检测、可复原、有日志的抖动——不存在「静默双持」路径。**边界（证明/降险/不可证）在 §5.4 分级陈述。

### 5.4 互斥保证分级承诺（v2.1 增补令牌与复原产物条目）

**第一层：已严格证明的性质**（基于探针实证的原语语义 + 协议不变量 + 控制流/身份模型，对任意交错成立）：
1. 任意时刻至多一个已发布 holder（link EEXIST 不覆盖，I1）。
2. 每次目录实例重建恰一个 mkdir 胜者（I2）。
3. 发布只发生在自己 mkdir 胜出的实例上（P0 前置 + P1/P2 ENOENT 守卫）。
4. holder 文件的创建不可被覆盖、内容不可被协议操作静默替换。
5. **活 owner 在 CS 期间，其 holder 的销毁不可达**（I3/I5/I7）。
6. 一切竞争败者/失步者的行动后果 = 「放弃自身获取」或「被检测并复原的抖动」，不存在无日志的破坏。
7. **【v2.1；放行条件修订重述防线分层】旧释放令牌不可能消费新令牌对应的 uuid**（控制流 + 身份模型证明，不依赖 FS 语义）：token 是进程内一次性能力对象，防线分两层陈述——
   - **唯一独立普遍防线（对一切伪造/复制向量成立）**：(iii) token.uuid 创建时绑定且不可变（128 位随机不可猜），release 的 RL2 盘面比对对**任何**携带非己 uuid 的调用必拒——包括从头伪造的对象、浅拷贝克隆体、跨上下文传递的副本。这是「错误令牌永不删除他人 holder」的最终校验。**威胁模型边界（v2.1a 补）**：「对一切伪造向量成立」以**攻击方不持有工作区文件读权限**为前提——holder 为明文 JSON，持有工作区读权限的进程可直接读得 uuid 并构造出通过 RL0-RL2 全链的有效令牌（该向量与直接删改锁目录同等权力）。本协议防「并发缺陷与意外复制/伪造」，**不防具备文件权限的恶意方**（与一切 FS 锁一致，全协议同此前提）；该声明不改变防线结论，仅钉死适用边界。
   - **纵深防线（缩小攻击面，各自**不**独立充分）**：(i) 引用身份（acquire 内部创建，仅经返回值逃逸；协议无 lockPath 查询式释放通道）——可被浅拷贝绕过（克隆体是不同引用）；(ii) state 同步状态机（JS 单线程，检查+置位间无 await，消费后一切调用停在 RL1）——可被浅拷贝绕过（克隆体自带 `state:'live'` 可通过 RL1）；(iv) 同 lockPath 并发双 live token 不可能存在（同进程重复 acquire 自拒）——只约束 token 产生端，不针对复制向量。
   - **边界声明（V2.1 复审 P3-1 修正，撤销初版「任何一条单独成立即阻断反例」）**：对令牌浅拷贝向量（structuredClone/对象展开/未来跨上下文传递），(i)(ii) 同时失效，仅 (iii) 兜底——此时令牌机制仍然安全（RL2 必拒），但防线声明降级为「纵深 + uuid 最终校验」。**实施约束：令牌不得经结构化克隆通道（IPC/序列化）传递；一经克隆，(i)(ii) 即视为不存在，不得据其声称防线。**
8. **【v2.1】RESTORE-OK 不留长期 ghost reaping**（控制流 + 硬链接语义证明）：RS1 link 成功 ⇒ reaping 名与 holder 名为同一 inode（硬链接定义 + §6.1 实测）；RS3 unlink 只移除 reaping 名，holder 名下数据完整；删除目标绑定本次恢复自建的唯一名字（uuid），非模式匹配 ⇒ 不可能命中他人 holder/staged。残余仅在 RS1/RS2/RS3 失败或中途崩溃路径（第二层）。

**第二层：经复验与恢复机制降险的性质**（窗口存在、后果有界，但非零概率）：
1. RV→R1 的 µs 失步窗：不可消除；命中后果 = RV2 检测 → RESTORE 复原 → 中止 → CRITICAL 日志；窗口内次生后果是可用性（holder 短暂缺席、幻影 holder，§10-5），**不是静默双持**。
2. release RL2→RL3 的 µs 窗：仅 pid 假死残余下可达（放大器，§10-1）。
3. 判活两向残余（§10-1/2）。
4. **【v2.1】RESTORE 链失败/崩溃残留**（RS1 失败、RS2 同体不符、RS3 清理失败、恢复者 R1 后崩溃）：残留 reaping 以「内容 pid 活」被 C2 豁免、阻断 rmdir ⇒ 楔死至**该内容 pid 所在进程退出**（届时 C2/RECOVER_DEAD 正常回收）——fail-safe（互斥不破）但**非自愈**，如实披露（§10-6）。

**第三层：无法从当前文件系统原语证明的性质**（如实声明，不以措辞换放行）：
1. **原语语义本身是经验结论**：Windows/NTFS + 三运行时（T14 固化）内实测成立；exFAT/FAT32/网络卷（SMB）不承诺；POSIX 需重跑探针矩阵。
2. **pid 判活的正确性**：复用、EPERM 语义、僵尸进程——两向误判均不可根除（§10-1/2）。
3. **进程「暂停 vs 死亡」的原理性区分**：无 OS 句柄参与不可实现。
4. rename 双成功的 NTFS 内部机理（未探究；协议只依赖「rename 不可作闸门」与「移动保全内容」两个实测结论）。

**对实际要求的回答**：Nexus 需要的互斥 = crons.json RMW 串行化 + 同 cronId 跨实例触发互斥 + 崩溃可恢复 + 暂停安全。本协议 v2.1 在「第一层前提」下提供该级别保证；**替代方案重评（任务 §四-5）**：v2.1 在控制流层补齐了 v2 的身份/复原缺口后，剩余不可证项（pid 判活、FS 语义前提、暂停/死亡区分）为一切文件锁方案共性，不构成切换理由；方案 C（OS 句柄锁）仍是唯一无条件互斥路径，**重评触发条件 = ①假活/假死残余在实际运行日志中真实发生（cron-lock.holder-alive / race-restored 事件为观测点），或 ②原生层落地使方案 C 成本可接受。在此之前维持方案 F。**

## 6. Windows / Bun 环境兼容性

### 6.1 顺序语义探针（已执行，node v24.16.0 与 bun 1.4.2 结果完全一致，Windows/NTFS；第三轮与 Delta 复审独立复核一致）

| 探针 | node | bun | 协议含义 |
|---|---|---|---|
| mkdir 已存在目录 | ERR:EEXIST | ERR:EEXIST | 授予点成立 |
| rmdir 非空目录 | ERR:ENOTEMPTY | ERR:ENOTEMPTY | 受约束破坏成立 |
| rmdir 空目录 | OK | OK | — |
| unlink 文件 | OK | OK | 发布名/移名产物清理 |
| unlink 目录 | ERR（EPERM/EISDIR，静态推断+标准语义） | 同 | **P3-1：目录必须 rmdir/递归删**（v2.1 更正） |
| rename 文件→不存在 | OK（移动，dst 内容=源） | OK | 抢占原语成立；RV2 比对前提成立 |
| rename 文件→已存在文件 | **OK（静默替换）** | 同 | 方案 B 否决依据；协议禁用 |
| link→不存在 | OK（**dst 与 src 同 inode**，硬链接定义） | OK | 发布/复原原语成立；RS2/RS3 前提 |
| link→已存在 | **ERR:EEXIST 且目标原样** | 同 | 发布不覆盖成立（第三轮以独立攻击源 inode 复核） |
| rename 目录→非空目录 | ERR:EPERM | ERR:EPERM | 方案 B 否决依据 |
| rename 目录→**空**目录 | **ERR:EPERM** | ERR:EPERM | Windows 无目录替换语义（方案 B 否决） |
| rename 同源第二次（顺序） | ERR:ENOENT | ERR:ENOENT | 并发下例外见附录 A（双成功） |
| 写入被替换的 session 私有子目录 | ERR:ENOENT | ERR:ENOENT | 私有路径路由成立（I4） |
| 读在写中的 holder/reaping | 可能撕裂 | 同 | 比对失败一律按「状态已变」安全处理（§4.2 末行） |
| stat 同 inode 两名的 ino/dev | 相等（硬链接语义） | 同 | RS2 同体确认依据（非 NTFS 上 link 本就 EPERM，不独立承担安全） |

并发竞争探针（双进程 × 100 轮 × mkdir/link/rename 三组）：见 §8.3 附录。

### 6.2 平台约束与启动断言

- **卷类型**：`link`（硬链接）要求 NTFS（exFAT/FAT32 → EPERM）。workspace 的 `.nexus` 锁目录必须位于本地 NTFS 卷；非 NTFS 上发布失败 = acquire 返回 false（fail-closed）。**启动断言（实施轮落地要求）**：进程启动时对 `.nexus` 执行探针自检（试建/试删临时硬链接 + mkdir/rmdir + mkdir-EEXIST 复核 + link 同 inode 验证），任一失败 → ERROR[cron-lock.fs-probe-failed] + 禁用自动化写路径。
- **瞬态错误**：Windows AV/索引器可致瞬时 EBUSY/EPERM → 有界重试（IO_RETRY 3 次 × 10ms）。
- **mtime**：NTFS 100ns 粒度，RECOVER_MS=5s 判定可靠；FAT 系 2s 粒度仅使阈值语义略松（fail-safe）。时钟回拨 → 恢复延迟（可用性）。
- **三运行时**：系统 node / bun / **Electron 内置 Node**。前两者已实测一致；Electron 侧为 Phase 0 执行项（T14），当前证据等级 = 同 libuv 家族推断，**未实测，为实施前置门槛而非默认通过**。

## 7. 崩溃恢复与暂停恢复语义（v2.1 修正 reaping 行的自愈边界）

| 态 | 判定 | 恢复动作 | 最坏后果 |
|---|---|---|---|
| holder 完整 + pid 活（含挂死） | E1 | 不恢复 + INFO 限频日志 | 挂死持锁至进程重启（B2 墙钟解决；非本协议范围） |
| holder 完整 + pid 死 | E1→R | RV → R1 → RV2（违配即 RESTORE+CRITICAL+中止，RS2/RS3 清理自身产物）→ R2 门内清理 → rmdir → mkdir/link 仲裁 | 失步竞态命中 = 一次被检测可复原的抖动；终态无残留；无双持 |
| holder 缺失 + 目录新 | E2 | fail-safe 等待 | 竞争者最多等 RECOVER_MS |
| holder 缺失/坏 + 目录老 | E2→H | H1 门内清理 → rmdir → 重建 | 暂停超阈的原获取者放弃一次获取 |
| reaping 含活 pid 内容（RESTORE 在途/残留） | 门 C2 | 不清、不接管 | **楔死至内容 pid 所在进程退出**（退出后 C2 可删、恢复链正常接管）——fail-safe 非自愈，详见 §10-6；v2.1 修正：v2 此行「待 RESTORE 复原或 owner 死亡」表述不实（RESTORE 完成后残留不会自行消失） |
| RESTORE 链失败/恢复者 R1 后崩溃（残留 reaping） | 门 C2 + CRITICAL 日志 | 同上行 | 同上行；观测点 = cron-lock.restore-residue |
| session 新鲜（in-flight） | 门 C3 | 不清 | 迟到清理不再击落正常获取者 |
| lockPath 是文件（B1 前残留） | E2 | unlink → 重建 | 无 |
| release 后 holder 残留（RL3 持续失败） | — | token 已消费；RECOVER_DEAD 主链在我的 pid 判死后回收 | 持锁者进程存活期间他人被阻（ERROR 日志；磁盘持续故障交人工） |
| 判活假死（误判死） | — | 接管照常 → 暂时双开 | 共同前提残余（§10-1） |
| 判活假活（pid 复用） | E1 | 恢复被阻断 + INFO 日志（限频） | 触发锁该 cronId 停发 / 注册表写被拒，直至复用进程退出（§10-2） |

设计目标逐条映射（v2.1）：1=§5.3/§5.4；2=场景 1/5；3=场景 2；4=场景 3（假活反向风险 §10-2）；5=I4（证据门约束 + 违配可复原 + 复原产物清理）；6=场景 7/I6（令牌双轨模型）；7=锁路径按 cronId 隔离；8=两类锁同协议同 token/uuid 语义；9=§6 + T14 三运行时 + 启动断言；10=竞争败者路径=「放弃自身获取」或「RESTORE 后放弃」，无「破坏胜者」路径。

## 8. 确定性测试设计（v2.1 扩充）

### 8.1 测试基建要求

- **真实 OS 子进程**：worker 脚本（bun spawn，同现 cronB1InstanceWorker 模式）执行剧本化操作，stdout JSON 汇报。
- **确定性同步**：文件存在性屏障（等待状态而非时间）；不依赖随机 sleep。
- **可控暂停点**：锁模块导出细粒度步骤（`tryCreate / evaluate(含快照) / recoverVerify(RV) / recoverRename(R1) / recoverPostVerify(RV2) / restoreLink(RS1) / restoreConfirm(RS2) / restoreCleanup(RS3) / cleanAdmission(门 helper) / recoverSwap / publishStep(P1/P2/P3) / gate / acquire组合 / release组合(token)`）供 worker 按剧本逐步调用；生产入口组合这些步骤，测试在步骤间插屏障。
- **业务侧出口注入点（放行条件修订新增）**：checkAndFire 的 fresh-dedup 读取（cronTools.ts:358）与其后的记账原语（:362 loadRuns / :365 updateCrons）处于同步段，跨进程写无法被文件屏障确定性命中——实施轮须提供**测试专用屏障钩子**（参数注入或环境变量门控，生产路径零行为差异）：fresh-read 前「已持锁」屏障、注册表写入后「记账已落盘」屏障、:362/:365 等价原语的抛错注入点。无此钩子时该窗口只能概率性盲打，不构成确定性回归用例。
- **故障注入**：对单个 FS 原语（link/unlink/rmdir/read）注入持续失败或一次性失败（worker 端包装），用于 T-restore-cleanup-failure / T-release-cleanup-fail。
- **组合入口双层执行**：行为类用例必须同时覆盖 (a) 真实 acquire(token)/release(token) 组合入口、(b) 步骤剧本——防组合层接线错误；v2.1 起组合入口含 token 线程化路径。
- **老化构造**：RECOVER_MS 参数注入（测试设 50ms）为主，utimes 回拨为辅。
- **临界区账本重放口径**：append-only JSONL `{pid, uuid, ev: enter|exit, lockPath, t}`，单行 <200B 单次 append（坏尾行丢弃、重复行去重）；按 (lockPath, uuid) 配对；崩溃敞口（enter 无 exit）按结束时 pid 存活关账——pid 死 ⇒ 关账于同 lockPath 下一个他者 enter；pid 活 ⇒ 保持敞口（判失败）；断言：任意时刻同 lockPath 持有区间重叠数 ≤ 1。账本自身不加锁。
- **终态断言（v2.1 强化，禁止弱断言）**：凡接管/竞态/迟到操作用例，除账本断言外必须断言目录字节级终态（holder 内容、reaping/session 存在性）——只检查「没有双持」不检查目录终态 = 测试无效。
- **字节级断言**：接管/竞态/迟到操作完成后读 holder 内容须精确等于预期 JSON。

### 8.2 用例清单（v2.1：T1-T14 更新 + 新增 5 例）

| 用例 | 初始状态 → 精确操作（含屏障/注入点） | 预期终态/所有权 | 能捕获的错误实现 |
|---|---|---|---|
| T1 双创建 | 空目录 → A、B 屏障后同时 acquire（组合入口 + 步骤剧本双跑） | 恰一 ok+token；账本 ≤1；目录={holder=胜者} | mkdir 仲裁错误；token 未随 GATE 发放 |
| T2 崩溃接管 | A acquire→SIGKILL→B acquire（组合入口） | B ok；holder 字节=B；账本无重叠；目录={holder=B} | 死亡接管链断裂 |
| T3 IH-1/IH-2 复现 | A: L2+P1 后屏障；B: 完整接管+进 CS；A 恢复执行 P2/P3 | A ENOENT/EEXIST 放弃；B holder 字节未变；账本=1；目录={holder=B} | 发布侧写穿 |
| T4 IH-1' 复现 | A 正常持有（token_A live）；B 执行完整恢复剧本 | B 的 RV 不可达/必败；A 目录与 holder 字节原样；B ok=false | 无复验破坏 |
| T5 抢占竞争 | 死 holder；B、C 屏障后同进恢复剧本（R1 双成功三分支：完整副本/撕裂读/ENOENT） | 恰一最终 owner；账本 ≤1；目录终态={holder=胜者, 无 reaping}——撕裂读分支须额外断言复原后回 EVALUATE 收敛 | R1 无证据链；撕裂读处理分支缺失 |
| **T-desync a（放行前置）** | C 停在 E1 返回后（已持快照）屏障 → B 完整接管+进 CS → 恢复 C 执行 RV | C 的 RV 必失败（holder≠快照）→ C 放弃；B holder 字节原样；账本 ≤1；目录={holder=B} | F1 主交错复活 |
| **T-desync b（放行前置，v2.1 强化终态断言）** | C 停在 RV 后、R1 前屏障 → B 完整接管+进 CS → 恢复 C 执行 R1→RV2→RS1→RS2→RS3 | RESTORE-OK 日志；**目录终态 = {holder=U_B 原字节}，无任何 reaping/session**；B 仍在 CS 且锁字节无损；C 放弃；账本 ≤1；随后 B release → 目录=空 | ghost reaping 残留（Delta P2-1）；RESTORE 漏清理 |
| **T-desync c 变体 a（v2.1 新增，双深停顿恢复者·顺序双复原）** | C、D 双双停在 RV 后屏障 → B 完整接管+进 CS → 恢复 C 执行 R1→RV2→RESTORE（复原 U_B）→ 恢复 D 执行 R1→RV2→RESTORE（再次复原 U_B）——覆盖 RESTORE-OK 全链（RS1→RS2→RS3）在重复违配下的交错 | 两次 RESTORE 均检测违配并复原；**目录终态 = {holder=U_B}，无 reaping**；B 锁字节原样；账本 ≤1 | 连续两次失步破坏 + 复原；RS3 清理在重复违配下的正确性 |
| **T-desync c 变体 b（放行条件修订新增：RS1-EEXIST 自然交错；真实多进程+文件屏障，非故障注入）**【v2.1a 更正（Phase 0 开工，依据 FINAL_DELTA_REVIEW 问题 1）：**本剧本存在内部矛盾，RS1-EEXIST 在其中不可达，不得作为已实现或已证明的测试**——F 经 H1/门 C2 接管必然删除 reaping.<D>（C 已被 SIGKILL，死 pid reaping 必删、§4.5 无豁免分支），而 D 的 RS1-EEXIST 必然要求 reaping.<D> 存在：穷举全部交错时序（F 接管前 RS1 只会成功复原=变体 a 路径；F 的 C2 删除后 RS1 link 源 ENOENT 落「其他错」分支→放弃），EEXIST 无一可达；剧本尾部「F release 后 reaping.<D> 仍在→恢复周期回收」与 F 自己的 H1 删除同理矛盾、不可达。「自然 EEXIST 保留 reaping 内容 pid 必死」**推论本身成立**（活 pid reaping 同时阻断 H1-C2 与 H2 rmdir，任何接管不可达），但其可达窗口在**「恢复者 vs 恢复者」**（如双恢复者先后 RS1，前者复原后者 EEXIST）而非本剧本的「恢复者 vs 接管者」——待按此重设计屏障剧本，或如实降级为注入式等价并标注。下述原剧本保留作重设计参考 | P1 acquire→SIGKILL（holder=U_1，pid 死）。P_D：E1 快照 S=U_1→RV 通过→**停顿 pre-R1**（屏障 1）。P_C：完整接管 U_1（RV→R1→RV2→R2→R3→mkdir→发布 U_C→GATE）→进 CS→**CS 内 SIGKILL**（holder=U_C，pid 死）。P_D 恢复：R1.D 移走 U_C（dir={reaping.<D>}，holder 缺席）→RV2.D ≠S→进 RESTORE→**停顿 pre-RS1**（屏障 2）。P_F：acquire→E1 holder ENOENT→E2 新鲜期 false（断言此步）→老化（RECOVER_MS 注入 50ms）→H1：门 C2 读 reaping.<D> 内容 pid=C 判死→删→H2 rmdir OK→mkdir 胜→发布 U_F→CS（屏障 3，字节断言 holder=U_F）。P_D 恢复：RS1.D link→**EEXIST 自然发生**→CRITICAL[race-restored]→保留 reaping 不删→EVALUATE：U_F pid 活→false 退出（屏障 4）。P_F 正常 release→RL4 rmdir ENOTEMPTY（reaping.<D> 仍在）→再老化→下一恢复周期门 C2 删→终态收敛 | 全程账本 ≤1 且失步者 D 从未进 CS（账本无 D 的 enter）；P_F 的 CS 期间 holder 字节恒=U_F；EEXIST CRITICAL 恰一次；终态（全 release + 恢复周期后）=目录空、无 ghost reaping、无无主 staged | ①RS1-EEXIST 盲覆盖/强删发布名（U_F 活锁被毁→字节断言红）；②把 EEXIST 当复原成功、不校验 holder 内容；③误删自身 reaping（违反保留规则，破坏 C2 回收链证据）；④失步者误入 CS（账本红）；⑤楔死窗被误判可接管（P_F 接管前置断言红）。**诚实标注**：自然 EEXIST 的保留 reaping 内容 pid 必已死（P_F 能经 H1 接管的前提即门 C2 判死），故本变体终态自愈；活 pid 楔死仅由 RS1 失败/崩溃路径产生（T-restore-cleanup-failure 覆盖）——两族边界不混淆。RV/R1/RV2 交错由变体 b 的 P_C 接管链与 P_D 失步链交叠覆盖，RESTORE 段全步骤（RS1-OK/RS2/RS3 由变体 a，RS1-EEXIST 由变体 b）合占 |
| T6 迟到清理（已发布态） | T5 后另一恢复者 C 对胜者目录执行清理剧本 | 门 C2/C3 过滤后无破坏；字节原样；目录终态不变 | 门谓词遗漏 |
| T6b 迟到清理落在 P1-P3 之间 | 旧 holderless 目录 → A mkdir 胜出+P1 后屏障 → B 进 H1。变体 1（A session 新鲜）：B 必跳过 → rmdir ENOTEMPTY → B false → A 的 P2/P3 正常完成。变体 2（A session 老化 >RECOVER_MS）：B 清掉 → A P2 ENOENT 干净放弃（false） | 变体 1：目录终态={holder=A}，账本 ≤1；变体 2：A false，无半发布态，账本 ≤1 | 门 C3 缺失 |
| **T-dup-release（v2.1 重写，P1-1 回归）** | 空目录 → X acquire(token_X) → X release(token_X)（断言 holder 卸载、目录=空）→ Y acquire(token_Y)（holder=U_Y）→屏障→ **X 迟到第二次 release(token_X)** → 断言：no-op（不产生 WARN 之外副作用；holder 字节=U_Y）→ Y release(token_Y) → **目录终态=空**；账本全程 ≤1 | 旧令牌对新锁零作用；Y 正常进出 | **单槽 Map/lockPath 查询式 release（U_Y 被删）**；consume-after（重复执行 RL2-RL4） |
| **T-release-reacquire（v2.1 新增）** | 变体 1：X acquire → **未 release** → Y 同 lockPath acquire → 必 false（E1 pid===me 自拒），目录不变。变体 2：X release 与 Y acquire 交错（X RL3 完成后屏障，Y L2 与 X RL4 rmdir 竞争）→ 恰一收敛：Y 获取或 X rmdir ENOTEMPTY 留 GC，最终 Y ok，目录={holder=Y}，账本 ≤1 | 自拒与交接两向正确 | 双 live token 并存；交接窗口双删 |
| **T-release-cleanup-fail（v2.1 新增，故障注入）** | X acquire → release 注入 RL3 unlink 持续失败 → ERROR 日志；随后同 token 第二次 release → no-op；Y acquire → false（holder 残留 pid X 活）→ SIGKILL X 的进程 → Z acquire → 成功接管回收 | 残留自愈边界=持锁 pid 进程退出；Z ok；目录终态={holder=Z}；账本 ≤1 | token 消费后残留不可回收的错误假设；GC 链断裂 |
| T7 迟到释放（跨进程） | A 持有→被接管（holder 换 B）→A 恢复调 release(token_A) | RL2 WARN[release-noop]；B 锁字节原样；目录={holder=B} | uuid 校验缺失 |
| T8 发布中崩溃 | A 于 P2 后 SIGKILL | 目录={session+staged}，无 holder；B 恢复成功且终态={holder=B} | 残留收敛 |
| T9 获锁后暂停 | A GATE 通过（token live）后屏障暂停 >RECOVER_MS；B 尝试 | B false；A 恢复后正常 release；目录终态=空 | 暂停保护 |
| T10 CS 内崩溃 | A 进 CS 后 SIGKILL；B 接管 | B ok；账本按重放口径：A 敞口 enter 关账于 B 的 enter；目录终态={holder=B} | 账本口径 |
| **T-restore-cleanup-failure（v2.1 新增，故障注入）** | 变体 a（link 持续失败）：T-desync b 场景 + RS1 注入持续失败 → CRITICAL[restore-residue]；目录={reaping.<C>}，holder 缺失；第三方 E acquire=false（B 活 + 目录非空 + 新鲜）→ SIGKILL B → 下一恢复者 W：C2 判 reaping 内容 pid 死 → 删 → rmdir → 接管成功 → 目录终态={holder=W}。变体 b（RS3 unlink 持续失败）：RS1/RS2 成功（holder=U_B 复原）→ RS3 注入失败 → CRITICAL；B 正常 release → 目录={reaping.<C>}（ghost）→ 第三方 acquire=false → SIGKILL B（reaping 内容 pid）→ 恢复者回收 → 目录终态={holder=新 owner} | 两条失败路径的楔死边界（=内容 pid 进程退出）与最终自愈均成立；全程账本 ≤1 | 「残留可静默消失」的错误假设；C2 对死 pid reaping 的回收链断裂 |
| **T-restore-crash（v2.1 新增）** | C 停在 R1 完成后、RS1 前屏障 → SIGKILL C（holder 缺失，目录={reaping.<C>（pid B 活）}）→ 第三方 E：新鲜期 false；人工推进 mtime 超阈后 H1→C2 跳过（pid 活）→ 仍 false → B release：RL2 ENOENT 有界重试 → WARN 放弃 → SIGKILL B → 恢复者 C2 删 reaping → rmdir → 接管成功 | 全程无接管（B 活期间）；B 释放落空如实 WARN；自愈边界=B 进程退出；终态={holder=恢复者}；账本 ≤1 | RESTORE 前崩溃的楔死窗口被误判为可接管 |
| T-gate | holder 内容篡改为他者 uuid 后从 GATE 步骤进入 | GATE 必拒（false），不发 token；WARN[gate-fail] | GATE 缺失 |
| T-obs | 活 pid 持锁 + age 增大；恢复者多轮尝试 | 每次阻断出 INFO[holder-alive]（含 pid）；限频生效 | F4 观测缺失 |
| T11 注册表锁场景 | 双进程 updateCrons RMW 计数循环（token 线程化后组合入口） | 计数无丢失；账本 ≤1；目录终态=空 | 注册表互斥 |
| T12 触发锁场景 | 映射现 cronB1Reliability 跨实例用例（含受理→移交→终态释放全链 token 穿线） | 行为等价；终态目录=空 | 跨模块令牌穿线断裂（entry.ts done 闭包拿不到 token） |
| **T-fresh-dedup-exit（放行条件修订新增：:359 出口与异常兜底回归）** | 变体 a（fresh-dedup continue）：A worker 执行 checkAndFire，经 §8.1 业务侧注入点在 :358 fresh-read 前屏障（已持锁）；harness 字节断言 holder 在（pid=A）→ B worker 经**真实 host 入口**执行 cron.runNow（受理 + 记账写 lastFiredAt，不持触发锁，B1 写序）→ harness 字节断言注册表 lastFiredAt=B 值 → 放行 A → A 命中 :359 `continue`。变体 b（异常兜底）：同结构，注入 :362 loadRuns（或 :365 updateCrons）持续抛错 → 异常逃逸 checkAndFire（调用方 :70 `void` 语义保持，worker 捕获 rejection 后汇报）。两变体共同断言（**三级分离，不合并为单一断言**）：① **release 被调用**——worker stdout 剧本汇报 `{exit, released: true}`（所有权标志路径）；② **锁实际释放**——文件断言 lockPath 目录已不存在（无 holder）；③ **后续 acquire 成功**——C worker 对同一 cronId acquire→{ok:true, token}→干净 release。终态断言：目录字节级=空（无 holder/reaping/session/staged）；账本 ≤1；无重复触发/错误记账——A 的 fired 列表不含该 cronId、runs 账本恰 1 条（B 的 run）、lastFiredAt 恰=B 值（A 未覆盖） | **现状 B1 代码作对照跑变体 a：②③必红**（:359 无释放）——测试可区分正确/错误实现的直接证据；无 finally 兜底实现：变体 b ②红；漏所有权标志（移交后误消费令牌）：T12 联动红；靠 sleep 猜时序：屏障钩子缺失即不可构造，用例本身不可运行 |
| T13 旧协议残留迁移 | 手工造 B1 holder（无 uuid）/文件锁 | 接管迁移按 §4.4 工作；同进程遗留释放走迁移内部方法；目录终态正确 | schema 兼容 |
| T14 探针回归 | §6.1 语义矩阵（含 v2.1 新增 unlink-dir/link 同 inode 行），**系统 node + bun + Electron 内置 Node** 三运行时 | 全一致；Electron 侧为 Phase 0 前置门槛（未实测不默认通过） | 运行时漂移 |

### 8.3 并发竞争探针

双真实进程、文件屏障逐轮同步、各 100 轮：`mkdir` / `link` / `rename` 三组。**只作原语并发语义的证据；协议正确性不依赖统计命中——确定性交错由 §8.2 用例构造性覆盖。**

## 9. 迁移步骤与影响范围

### 9.1 阶段

1. **Phase 0（前置事实）**：§6.1 探针固化为 T14（三运行时，Electron 为门槛）；启动断言实现（§6.2）。
2. **Phase 1（实现）**：新协议独立模块（建议 `src/main/agent/tools/pidLockDir.ts`），导出细粒度步骤（§8.1）+ token 化 acquire/release 组合入口；步骤带 `{recoverMs, retries}` 注入；准入门单一 helper；token 状态机同步实现；**模块不导出任何 lockPath 版 release**（§4.4 迁移专用内部方法除外）。
3. **Phase 2（切换）**：四个包装函数改签名（§9.2）；**9 项所有权出口**按清单线程化（含 :359 释放义务、异常出口 finally 兜底与 checkAndFire 所有权结构——放行条件修订补全）。
4. **Phase 3（测试）**：§8.2 全套（T-desync a/b 放行前置；账本按 §8.1 口径）。
5. **Phase 4（清除）**：删除 `takeoverPidLockDir` 与 rmSync 路径（cronTools.ts:262-288）；锁注释（:219-229）重写。
6. **影响面**：cronTools.ts 锁段约 150 行重写 + 新模块 + 包装签名 + 测试；entry.ts cronRegister 回调契约小幅扩展（token 参数）；cronRuns.ts 仅线程化。盘上兼容：B1 锁目录按 §4.4 平滑迁移。
7. **建议同批处理**：P3-B 注释断言随 Phase 4 消除；P3-A §十三-2 批注随本轮文档补齐。

### 9.2 锁所有权出口的令牌线程化清单（v2.1 撤回「零改动」声明；放行条件修订补全 ：359 与异常出口）

> Delta 复审确认：v2 的「零改动」与身份正确性不可兼得——单槽 Map 无法区分调用者。v2.1 选择身份正确性，接口改动如实列出。
> **放行条件修订（V2.1 Delta 复审 CONDITIONAL PASS）**：初版「所有调用点经验证为单次释放纪律……线程化不改变任何逻辑分支」的核查**不完备**——V2.1 复审发现 cronTools.ts:358-359 fresh-dedup `continue` 是 :355 取得的触发锁的**第四条退出路径**，现状不经任何释放即跳出（B1 基线泄漏，下行 #5）；本轮设计修订重读源码进一步发现 **:355 之后的异常逃逸出口**（:358 loadCrons / :362 loadRuns / :365 updateCrons 同步抛错直接冲出 checkAndFire，调用方 cronTools.ts:70 以 `void` 调用、rejection 被吞、无人释放——下行 #9，超出复审清单的新增发现）。数量声明「7 个调用点」一并更正为 **9 项所有权出口**。初版「单次释放纪律」表述修正为：**:370/:394/entry.ts:120/:131 四处显式释放点为单次释放（Delta 复审核实）；:359 为隐性退出义务（现状无释放，B1 基线缺陷）；异常出口现状无任何处置（B1 基线缺陷，本轮新增发现）**。

| # | 调用点 / 出口 | 现状 | v2.1 改动 | 作用域 |
|---|---|---|---|---|
| 1 | cronTools.ts:165（updateCrons acquire 注册表锁） | `if (!acquireCronRegistryLock(root))` | `const t = acquireCronRegistryLock(root); if (!t.ok) …` | 局部 |
| 2 | cronTools.ts:175（updateCrons release） | `releaseCronRegistryLock(root)` | `releaseCronRegistryLock(t.token)`（try/finally 线程化） | 局部 |
| 3 | cronRuns.ts:157/173（recordFailureStreak） | 同上模式 | 同上 | 局部 |
| 4 | cronTools.ts:355（checkAndFire acquire 触发锁） | `if (!acquireCronFireLock(root, cron.id)) continue` | `const t = acquireCronFireLock(root, cron.id); if (!t.ok) continue` | 局部获取 |
| 5 | **cronTools.ts:359（fresh-dedup `continue`——V2.1 复审发现，放行条件 #1）** | **`continue` 无释放**：:355 取得的锁/令牌被静默丢弃 | **显式释放义务**：该出口释放令牌（经下方「出口结构要求」的 finally 统一承担）。触发链（实读源码核实）：可达窗口 = :347 loadCrons 与 :358 重读之间的同步段（无 await，同进程不可插）；跨进程写入方 = **他实例 host 的 `cron.runNow` 记账（entry.ts:501-505，不持触发锁）**恰落该窗 → fresh-dedup 命中 → 泄漏。后果：holder pid=泄漏进程（长期存活）→ 同进程自拒 + 他进程判活拒绝 → 该 cronId 全部实例停发至泄漏进程退出。**归属定性：B1 既有基线缺陷（非本轮设计引入）；v2.1 初版清单遗漏此出口，本轮补入** | 局部退出义务 |
| 6 | cronTools.ts:370（孤儿分支就地释放） | `releaseCronFireLock(root, cron.id)` | 释放义务由「出口结构要求」的 finally 统一承担（就地显式 release 可删）；义务枚举保留此行 | 局部 |
| 7 | cronTools.ts:394（受理失败释放） | 同上 | 同上 | 局部 |
| 8 | entry.ts:120/131（run 终态释放——**跨模块移交**） | `done.then(… releaseCronFireLock(root, entry.id) …)` | **回调契约扩展**：`cronRunnerCallback(prompt, schedule, entry, token)` 第 4 参；entry.ts 闭包捕获 token，done.then/catch 中 `releaseCronFireLock(token)`。token 生命周期 = 从 checkAndFire 受理成功到 run 终态闭包执行；run 挂死 ⇒ token 永不消费 ⇒ 锁持至进程重启（现状同，B2 范围）。**移交后 checkAndFire 侧绝不可再消费令牌**（见下方②）。**宿主实现义务（v2.1a 补，最终复核建议落实）：仅受理成功（submitCronRun 成功返回）后方可登记 token 消费闭包**——受理失败路径若也登记消费闭包，accepted=false 的局部 finally 会先消费令牌（RL1→RL2→RL3 卸载 holder）→ 宿主终态释放变 no-op → 活 run 期间锁被提前释放、跨实例重复触发窗打开；现行 entry.ts:117-118（await submitCronRun 成功后才在 :118 登记 done.then；catch 路径 :142 rethrow 不登记）事实上满足该形状，Phase 2 重写 entry.ts 时必须保持（T12 锚定） | 跨模块（契约第 4 参） |
| 9 | **cronTools.ts:365（updateCrons 孤儿记账）——可自然逃逸的同步异常出口**【v2.1a 更正：初版并列的 :358 loadCrons（cronTools.ts:132-139）与 :362 loadRuns（cronRuns.ts:19-36）的读取与解析均被各自 try/catch 全量捕获（读失败/坏行 → `[]`），**语言上不可抛**（loadRuns 对「JSON 合法但字段类型异常」的病态行存在 sort 理论出口，属病态输入非 FS 同步原语，注记备查），从可自然逃逸集合移除；出口编号维持 #9 不重排，异常出口集合 = {:365} | :365 经 saveCrons（cronTools.ts:143/:147/:148 mkdirSync/writeFileSync/renameSync，无捕获）抛错 → 异常冲出 async 函数 checkAndFire → promise rejection → 调用方 cronTools.ts:70 `void checkAndFire(...)` 吞 rejection → **无人释放，锁泄漏**（holder pid=长期存活的本进程，后果同 #5） | **必须以「出口结构要求」的 try/finally 兜底，不得逐点补 release**（理由见下方①） | 异常兜底 |

**出口结构要求（放行条件修订；为什么不能只机械地在 `continue` 前补 release）**：checkAndFire 在 :355 取得令牌后的释放责任必须实现为**所有权标志 + try/finally**，而非逐出口散布 release：

```text
const t = acquireCronFireLock(root, cron.id); if (!t.ok) continue
let ownership = 'local'        // 'local' = 释放责任在本函数；'handed-off' = 已移交宿主闭包
try {
  …fresh-dedup → continue      // finally 释放（修复 #5）
  …孤儿分支 → continue         // finally 释放（#6；原 :370 显式 release 收口到 finally）
  fired.push(cron.id)
  try { await cronRunnerCallback(cron.prompt, cron.schedule, cron, t.token); accepted = true }
  catch { accepted = false }   // #7：受理失败，所有权仍 local → finally 释放
  if (accepted) ownership = 'handed-off'   // #8：移交完成后 finally 不得再消费
  …记账…
} finally {
  if (ownership === 'local') releaseCronFireLock(t.token)   // 异常逃逸兜底（修复 #9）；RL1 幂等
}
```

理由：①**异常出口不经任何 `continue`/`return` 行**——可抛的 :365 抛错直接冲出函数（:358/:362 现状不可抛，v2.1a 更正），逐点补 release 对异常出口天然失效，只有 finally 覆盖——该结构不依赖「出口枚举完备」，对未来新增可抛出口同样兜底；②**移交路径绝不可本地释放**——accepted=true 后所有权在 entry.ts 闭包，若无所有权标志的盲目 finally 再消费令牌，RL1 先行消费 → 宿主终态释放变 no-op → holder 楔至进程重启，比现状更劣；③**枚举式释放对未来新增出口脆弱**，`'local'` 为缺省的安全兜底使新出口默认被覆盖。RL1 状态机的幂等性（consumed → no-op）保证 finally 与任何残留显式释放并存时不产生双重文件操作。实现者若漏写 `ownership = 'handed-off'` → 移交后误消费 → 由 T12（移交链）与 T-fresh-dedup-exit 变体 a（出口义务）锚定为红。
相邻观察（非本协议范围，如实记录）：:386 updateCrons（受理后记账）抛错**不构成**触发锁泄漏（所有权已移交宿主），但异常同样经 :70 `void` 逃逸被吞——B1 基线健壮性问题，实施轮可顺带处理（如 `void` 改为带 catch 的日志），不属锁协议出口清单。

风险如实声明：#8 的 token 经闭包跨异步边界存活——若 run 既不终态也不拒绝（挂死），token 不泄漏（GC 回收闭包对象），锁由跨进程恢复链按 pid 判死回收（现状语义不变）。异常退出（进程死）⇒ token 与进程同灭，holder 由他者接管（场景 8/2）。#5/#9 的修复为设计级义务——实施轮未按「出口结构要求」实现（逐点散布 release 或漏 finally/所有权标志）即视为未完成本放行条件。

## 10. 尚未解决的风险（v2.1 更新）

**互斥/所有权残余（三项，维持）**：

1. **判活假死（1a）**：误判活进程为死 → 误接管 → 暂时双开。uuid/准入门不能阻止接管本身。release RL2→RL3 盲 unlink 窗是其放大器（需嵌套误判，§5.4-二.2）。
2. **判活假活（1b）**：holder pid 被复用 → 恢复无限期阻断。触发锁=cronId 停发；注册表锁=写被拒、失败计数丢。可观测（INFO 限频日志，T-obs）。自愈=复用进程退出。缓解方向记录不实施：B2 租约、方案 C。否决心跳交叉验证（破坏暂停安全）。
3. **恢复失步 µs 窗（1c）**：RV→R1 不可消除；命中后果=检测+复原+中止+日志，窗口内接管被双重阻断。前提=探针语义成立。

**可用性/泄漏残余（v2.1 更新）**：

4. **幻影 holder**：竞态 RESTORE 复原晚于 owner release（RL2 重试仍 ENOENT → WARN 放弃）→ 复原后的 holder 阻断后续获取，**自愈边界 = 内容 pid 所在进程退出**（退出后 RECOVER_DEAD 正常接管——可恢复，非永久）。
5. **holder 短暂缺席**：R1→RESTORE 之间（µs-ms）发布名空缺，第三方评估 fail-safe false。
6. **RESTORE 链残留（v2.1 新增披露，对应 P2-1 残余）**：RS1 link 失败 / RS2 同体不符 / RS3 清理失败 / 恢复者 R1 后崩溃 → reaping 残留（内容=他人 holder 字节）。后果链：C2 豁免活 pid → rmdir ENOTEMPTY → 该目录不可获取/删除/重建，**楔死至「reaping 内容 pid 所在进程」退出**；退出后 C2 可删 → 恢复链正常接管（T-restore-cleanup-failure / T-restore-crash 验证该边界）。观测点=cron-lock.restore-residue（CRITICAL）。**互斥不破（无人可在此目录接管），但「互斥未破」不等于「能自愈」——如如实述。**调度进程通常即内容 pid 所在进程 ⇒ 实际自愈常等价于应用重启。
7. **release 清理失败残留**：RL3 持续失败 → holder 残留（自己 uuid/pid），token 已消费不可重试；RECOVER_DEAD 主链在 pid 判死后回收（T-release-cleanup-fail 验证）。ERROR 日志；磁盘持续故障交人工。
8. **空目录实例被误删**：他人 rmdir/release-rmdir 落在 L2-P1 µs 空窗 → P1 ENOENT → 循环重试或放弃（场景 6）。
9. **非 NTFS / 网络卷**：link 失败 → fail-closed。启动断言（§6.2）。
10. **mtime 依赖墙钟**：回拨 → 恢复延迟。
11. **挂死持有者**：活 pid 持锁永不释放（B2 墙钟正解；本协议不伪造超时保证）。
12. **混合版本共存窗口**：新旧协议进程并存期间保证不成立（§4.4）；桌面升级全量重启使窗口≈0。
13. **FS 语义为经验结论**：Windows/NTFS + 三运行时内承诺；跨平台需重跑探针。
14. **并发探针样本量有限**：仅原语证据；协议论证建立在 §5 不变量 + §8 确定性交错之上。

---

## 附录 A：并发竞争探针实测（race2，node v24.16.0 / bun 1.4.2，Windows/NTFS，双真实进程 × 100 轮 × 3 组）

方法：双进程文件屏障逐轮同步；mkdir/link 组由轮次奇偶方预置竞争源。判定 `singleWinnerEveryRound = (两进程 OK 总数 == 100) 且无超时`。

| 组 | node v24.16.0 | bun 1.4.2 | 结论 |
|---|---|---|---|
| mkdir 竞争（EEXIST 仲裁） | A 48 OK / 52 EEXIST，B 52 OK / 48 EEXIST，合计恰 100，**true** | 48/52 与 52/48，合计恰 100，**true** | mkdir 单胜者成立 ✓ |
| link 竞争（EEXIST 仲裁） | A 49 OK / 51 EEXIST，B 51 OK / 49 EEXIST，合计恰 100，**true** | 50/50 与 50/50，合计恰 100，**true** | link 单胜者成立 ✓（发布仲裁点） |
| rename 同源并发（抢占步骤） | A 100 OK，B 98 OK + 2 ENOENT，合计 **198**（>100），**false** | A 100 OK，B 99 OK + 1 ENOENT，合计 **199**，**false** | **并发同源 rename 双成功是常态** → rename 不可用作单胜者闸门 |

注 1：首轮探针（probe.cjs v1）数字无效（方法缺陷），以 race2 为准。
注 2：双成功的 NTFS 内部机理未深究——协议只依赖「rename 不可作闸门」与「移动保全内容」。
注 3：探针脚本与产物位于 `%TEMP%\lockprobe\`；第三轮 `%TEMP%\lockreview-probe\`、Delta 复审 `%TEMP%\deltareview-probe\` 独立复核，均未触碰仓库。

## 附录 A2：设计迭代记录（诚实性声明）

**v1**：R1 rename 设为「单胜者闸门 + R2 double-check」。探针证伪 rename 单胜性后改为「标记操作」并删除验证——第三轮审查判定这与旧协议根因②同构（F1：迟到恢复者可移走并销毁新 owner 活 holder，可证明双持）。

**v2**：R1 加 RV（快照复验）/RV2（内容比对）/RESTORE（违配复原+中止）；清理准入门；GATE 必选；证明降级三级承诺。**Delta 复审判定两处新缺口**：P1-1——release 的单槽 `Map<lockPath,uuid>`「先消费后验证」在 intervening reacquire 下不成立（X 迟到第二次 release 经 RL0 读到 U_Y → 消费 → 匹配 → 删 Y 活 holder；RL1 注释「Map 已空」与 I6/T-dup-release 断言自相矛盾）；P2-1——RESTORE-OK 不清理自身 reaping，受害 owner 正常释放后目录含 ghost reaping（C2 豁免活 pid + rmdir ENOTEMPTY）→ 楔死至内容 pid 进程退出，且 §7 表对该状态的自愈边界描述不实。

**v2.1（本版）**：P1-1 修复 = 调用者作用域释放令牌（RL0-RL4 重写，token 对象身份 + 同步状态机 + uuid 绑定；模块废除 lockPath 版 release；「7 调用点零改动」撤回为线程化清单 §9.2，含 checkAndFire→entry.ts 跨模块契约第 4 参）；P2-1 修复 = RESTORE-OK 补 RS2 同 inode 确认 + RS3 按名清理自身 reaping，失败/崩溃路径的楔死边界如实入 §10-6 与 §7 表；P3 修正 = RL4 目录原语（rmSync 限自有 session）、RL3 门引用更正、场景 5 撕裂读第三分支、测试矩阵终态断言强化 + T-desync c / T-release-reacquire / T-release-cleanup-fail / T-restore-cleanup-failure / T-restore-crash 新增。§11 六条件对照与剩余未证项见 V2_1 报告——本版不自行宣布 PASS。

**v2.1 放行条件修订（本版终稿）**：V2.1 Delta 复审（`AUTOMATION_LOCK_PROTOCOL_V2_1_DELTA_REVIEW.md`，CONDITIONAL PASS）三项条件落实——① **P2**：§9.2 补 cronTools.ts:359 fresh-dedup 出口（触发锁第四条退出路径，B1 基线泄漏 + 初版清单遗漏；初版「单次释放纪律」声明限定为四处显式释放点）；本轮重读源码另发现 **异常逃逸出口**（:358/:362/:365 抛错经 :70 `void` 吞 rejection，超出复审清单），确立「所有权标志 + try/finally」出口结构要求（机械逐点补 release 被论证不充分：异常不经 continue 行、移交路径不可本地释放、枚举式对新增出口脆弱）；测试矩阵新增 T-fresh-dedup-exit（三级分离断言 + 现状代码对照必红）；数量声明「7 调用点」更正为 9 项出口。② **P3-1**：§5.4-一.7 撤销「任何一条单独成立即阻断」——uuid 绑定为唯一独立普遍防线（浅拷贝向量绕过 (i)(ii)），纵深防线各自标注失效向量，令牌不得跨上下文克隆（§4.3 令牌规格 + I6 同步补注）。③ **P3-2**：T-desync c 拆变体 a（顺序双复原，原有）/ 变体 b（RS1-EEXIST 自然交错，4 进程构造），并如实区分「自然 EEXIST 的保留 reaping 内容 pid 必死 → 终态自愈」与「RS1 失败/崩溃路径的活 pid 楔死」两族边界。仍不自行宣布 PASS，待极窄范围复核。

**v2.1a（Phase 0 开工更正，2026-11-05）**：极窄复核（`AUTOMATION_LOCK_PROTOCOL_FINAL_DELTA_REVIEW.md`，CONDITIONAL PASS）后、Phase 0 实施前，按其剩余事项完成三处文档更正（协议机制不变）：① **#9 异常出口计数更正**——实读源码确认 :358/:362 读取与解析被各自 try/catch 全量捕获、语言上不可抛，可自然逃逸的同步异常出口仅 {:365}（出口集合=多报不漏报，finally 方案不变，§9.2 #9/引言/出口结构要求① 已同步更正）；② **T-desync c 变体 b 标记为剧本内部矛盾**（RS1-EEXIST 不可达：恢复者 vs 接管者构造中 F 的门 C2 必删 reaping.<D>；自然 EEXIST 可达窗口在「恢复者 vs 恢复者」，§8.2 行首横幅标注，待重设计或降级注入式等价）；③ **uuid 防线威胁模型边界**（§5.4-一.7，不防具备文件权限的恶意方）+ **§9.2 #8 宿主实现义务**（仅受理成功后登记 token 消费闭包）。

## 附录 B：与任务要求的对应（v2.1 更新）

- §一事实核对：§1/§2（源码行号）+ 附录 A + §9.2（调用点实证）。
- §二十项设计目标：§7 末段逐条映射。
- §三五方向比较：§3（含方案 C 重评触发条件）；v2 与方案 A 界线见 §3。
- §四十场景证明：§5.2（v2.1 更新场景 2/5/6/7）。
- §五测试设计：§8（v2.1 终态断言强化 + 5 个新用例；放行条件修订轮新增 T-fresh-dedup-exit 与 T-desync c 变体 b）。
- §三问「能承诺什么」：§5.4（含 v2.1 新增第一层 7/8 两条控制流级证明；放行条件修订轮将 7 重述为分层表述）。
- §七禁止事项：初版轮仅更新本设计文档 + 新增修订报告；**放行条件修订轮仅更新本设计文档 + 修订报告**；两轮均未修改任何业务源码/测试/配置/其他既有报告；未实施；未 commit/push。
