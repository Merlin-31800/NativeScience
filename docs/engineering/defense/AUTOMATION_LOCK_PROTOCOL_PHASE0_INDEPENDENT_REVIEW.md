# Nexus Automation Lock Protocol — Phase 0 独立审查报告（Pre-PR Reviewer，2026-11-05）

> 审查者：独立 Pre-PR Reviewer（对抗性审查，只读纪律；本文件为本次审查唯一落盘文件）。
> 被审对象：Phase 0 隔离锁原语实现与验证（源码 + 测试 + 结果 + 四份文档）。
> 96/96 测试通过不被当作 PASS 的充分条件；全部结论以审查者独立读取的源码、亲自运行的命令输出与自行编写的临时目录复现探针为准。

## ① 审查结论

**CONDITIONAL PASS。**

一句话理由：核心协议机制（mkdir/link 原子仲裁、PUBLISH 私有路径、GATE、RV/RV2/RESTORE 证据链、准入门 C1-C4、RL0-RL4 令牌释放）实现忠实于设计 v2.1，未发现任何破坏互斥、双 owner、误删活 holder 或旧 token 错误释放新 owner 的路径，三运行时真实多进程证据经独立核实成立；但审查者以运行时复现坐实了 **GATE 段两处所有权生命周期出口缺陷**（P2-1：session 清理失败使 acquire 在 holder 已发布后抛异常、无 token、无日志；P2-2：GATE 读失败返回 gate-fail 而盘面已留下本进程活 pid 的幻影 holder），二者不破坏互斥但破坏所有权生命周期与设计文本声明，**必须在进入 Phase 1 接入前修复并补测试**，修复后需定向复审。

对四个必答问题的明确回答：
1. **是否有足够证据证明隔离锁原语符合设计？** 核心协议机制：符合（逐项对照见 ④，偏差均已核实为披露过的措辞级/等价级）；出口/生命周期边角：存在两处已证实的偏离（见 ⑨ P2-1/P2-2）。
2. **是否存在会破坏互斥或所有权的缺陷？** 未发现破坏互斥（无双 owner 交错）；发现两处所有权生命周期泄漏路径（P2-1/P2-2），后果均为「无 token 的幻影 holder 持有至进程退出」，不产生双 owner。
3. **是否存在永久死锁、误删活锁或错误释放新 owner 的路径？** 协议内无；楔死均为设计已披露的「reaping 内容 pid 进程退出」边界（fail-safe 非自愈）。协议外垃圾字节残留（reaping 已披露，**holder 未披露**，见 P3-1）永久阻断该 lockPath，需人工清理。
4. **Phase 0 是否达到进入 Phase 1 讨论的条件？** 达到（CONDITIONAL）。前置义务：P2-1 必须修复 + 补测试；P2-2 必须修复或经设计裁定接受并改写设计文本；P3-1 设计文档补披露。完成后定向复审（范围=修复 diff + 新增测试），无须全量重审。

## ② 审查基线和工作区完整性

| 项 | 开工实测 | 结束实测 |
|---|---|---|
| 分支 | feat/artifact-market | feat/artifact-market（未变） |
| HEAD | de848821c1aeeb001e0f96f74d6934c529e48dd7 | 同上（未变） |
| git status --short -uall 行数 | 109（19 M + 90 ??） | 110（唯一增量 = 本报告文件，审查者被授权写入的唯一文件） |
| staged | 0 | 0 |

审查过程：未修改任何源码/测试/配置/既有文档；未执行 git 写操作；未清理任何文件；全部临时探针位于系统临时目录（%TEMP%/lockreview-phase0/，探针运行结束即自清理），未向项目目录写入探针。除本报告外工作区零变化。

## ③ 审查范围与未覆盖范围

- **风险评级：高**。依据：跨进程互斥/所有权语义、崩溃恢复、无人值守调度路径（触发锁未来接入点）。
- **检查域**：通用与需求域（需求逐字对照 + 改动范围）；并发可靠域（对抗性交错推演 + 运行时复现）；回归兼容域（实现 vs 设计协议逐项对照、设计文档声明 vs 实际行为）；测试质量域（真实多进程/屏障/故障注入/断言强度/时间脆弱性）；安全域以令牌能力面与威胁模型边界形式覆盖（无权限面变更，未独立展开安全检查单）。
- **未覆盖范围（如实声明）**：① 未重跑 96 项套件（重跑会覆写 tests/lockproto/results/*.json，违反工作区保护；改为 results JSON + run-all.log + 源码 + 产物四向交叉核实 + 自写复现探针）；② POSIX / exFAT / FAT32 / 网络卷未测（实现与报告已声明不承诺，fsSupportProbe fail-closed 为唯一防线——该防线尚未接入任何生产启动路径，Phase 1 义务）；③ B2 墙钟租约、挂死持锁（设计声明范围外）；④ 上层接入面（Phase 1/2 内容）；⑤ 本审查未验证 Bun process.version 报告 v26.3.0 的版本映射细节（execPath 已证实为 bun.exe；bun 1.4.2 以 Node 兼容版本号报告，属运行时自身行为）。

## ④ Phase 0 实现与设计协议逐项对照

实现文件：src/main/automation/lock-primitive/pidLockDir.ts（816 行）。对照基线：AUTOMATION_LOCK_PROTOCOL_REDESIGN.md v2.1a。

| 协议项 | 实现位置 | 判定 |
|---|---|---|
| L1/L2 mkdir 原子仲裁，唯一授予点 | pidLockDir.ts:284-291（tryCreate） | 一致 |
| P0 前置约束（PUBLISH 仅从 created 进入） | :487-501（控制流保证，入口唯一） | 一致（结构保证） |
| P1 私有 session（ENOENT/EEXIST→continue） | :294-299 | 一致 |
| P2 staged 私有写入（ENOENT→continue） | :302-308 | 一致 |
| P3 link 发布（EEXIST 不覆盖） | :311-316 | 一致 |
| GATE 必选 uuid 复验 + C1a 清理 | :319-336 | 机制一致；清理失败无保护=缺陷 P2-1；fail 子分支残留幻影=P2-2 |
| E1 分类（self/alive/dead+快照/to-e2/unreadable）+ INFO 限频 | :339-356 | 一致 |
| E2 目录分类（file-residue/fresh/holderless） | :368-377 | 一致 |
| 文件残留迁移（门 C4(c)） | :380-382 | 一致（注：对 lockPath 任意文件无内容校验即 unlink 属设计决策，Phase 1 接入时须确认锁路径命名空间） |
| RV 前置复验（字节相等+pid 判死） | :385-393 | 一致 |
| R1 移名保全（门 C4(b)） | :396-400 | 一致 |
| RV2 后验逐字节比对（撕裂读→mismatch） | :403-412 | 一致（含 D-2：unreadable 归入 mismatch→RESTORE，安全方向，接受） |
| RESTORE RS1/RS2/RS3（EEXIST 保留 reaping/同体确认/按名清理） | :415-453 | 一致（D-1：RS3-ENOENT 按 §4.6 表发 WARN reaping-gone——设计文本自相矛盾，实现取连贯读法，接受） |
| R2 门内清理（C1b+他人 C2/C3，ENOENT 容忍） | :456-464, :253-275 | 一致 |
| R3 rmdir（ENOTEMPTY→continue） | :467-473 | 一致 |
| H1/H2 holderless（ownUuid=null 全按门） | :476-478, :540-542 | 一致 |
| retry budget 循环 + WARN exhausted | :484-545 | 一致（A4 实证盘面 untouched） |
| RL0 伪 token 校验 / RL1 同步状态机 / RL2 uuid 复读（ENOENT 有界重试）/ RL3 卸载+确认读 / RL4 限自有 session + rmdir | :550-643 | 一致（RL3 确认读为 D-4 增补，接受；其误报面见 P3-2） |
| 无 lockPath 版 release；迁移专用方法（pid 归属+无 uuid 双条件） | :647-664 | 一致 |
| 准入门 C1a/C1b/C2/C3，holder 通道穷举 C4 | :203-250；C4=结构穷举（holderPath 的 unlink/rename 调用点仅 :397/:442/:589 + :312/:416 的 link，grep 核实） | 一致 |
| §4.6 事件在细步骤发射 | 各细步骤内 log 调用 | 一致 |
| §6.2 启动断言探针（七项判据） | :709-815（fsSupportProbe） | 一致 |
| FS 原语可注入（只改成败不改分支） | :34-46, :153 | 一致（rotate 模式注入会改读内容，仅测试使用，生产不传 io） |

审查者新增发现的设计↔实现偏差（实施报告未列）：**GATE 段两处出口缺陷（P2-1/P2-2）与垃圾 holder 永久楔死（P3-1，设计 §7 表「holder 坏可恢复」声明与实现能力不符）**。除上述外无未披露偏差。

## ⑤ 三运行时测试证据核实

独立复核（非转抄实施报告）：
- 版本亲测：node -v→v24.16.0；bun --version→1.4.2；ELECTRON_RUN_AS_NODE=1 electron.exe -e→{node:"v20.19.1", electron:"34.5.8", execPath=.../electron.exe}。Electron 证据为真实内置 Node：runner 显式设置 ELECTRON_RUN_AS_NODE=1（runPhase0.mjs:18），且 probe 结果 JSON 的 runtime.electron="34.5.8" 只有真 Electron 进程才会携带——非仅打印版本号。
- 同一字节码：worker/probe 均 import ./.build/pidLockDir.mjs（esbuild 产物）；审查者以关键语义标记对源码与产物逐项比对（RL1 状态机、gateC1OwnSession 调用点、RV2 mismatch 分支、restoreConfirm、aliveLogAt 等）全部一致；时序核实：patch7（改 TS，15:18）→ 产物 15:18 → patch9 仅改 runner（15:21）→ run-all 15:22。测试产物与当前源码一致。
- results JSON（bun/node/electron）：每运行时 32 项（31 行为场景 + T14 矩阵）、failures 全空；T14 十项三运行时全 ok（含 linkSameInode、linkOntoExisting=目标原样、renameOntoExisting=ok:replaced 仅记录）；竞态探针三组 singleWinner=true（mkdir/link：恰 50 ok + 50 EEXIST；rename：恰 50 ok + 50 ENOENT，未现双成功——与附录 A 100 轮 198/199 形态不同，实施报告已如实声明样本构造差异，审查者核实其声明属实）。
- 结论：T14「Electron 门槛」已真实关闭；测试确运行于对应运行时。

## ⑥ 真实多进程与故障注入测试有效性分析

- **真实独立 OS 进程**：成立。runner 以 spawn(可执行文件,[worker.mjs, ws, scenarioJSON, role]) 启动（runPhase0.mjs:29），stdout JSON 行协议；每场景再套一层独立子进程隔离（:702-718；其动机——thenable 自解析死循环——已在报告 §8-① 诚实记录）。
- **屏障真实控制前后序**：成立。文件存在性屏障（worker.mjs:61-72，30s 超时）+ go 文件门控；hold 型 worker（waitFile/releaseWhenFile/sleep）配合「先持锁后放行」结构，修复了首版「恰一 ok 可被胜者完整释放穿透」的弱断言（报告 §8-④，核实现行 B1/A1/A2 剧本一致）。
- **故障注入落在真实 FS 原语边界**：成立。opts.io 包装（worker.mjs:35-52）按 fn+matchPath 命中单个原语，persistent/once/rotate 三模式；注入只改成败/内容、不改协议分支（D5-D8、A4、B7 断言的正是协议分支本身的行为）。
- **终态断言强度**：达标。接管/竞态/迟到类场景均断言 dirState（entries 排序集 + holder 字节）、owner uuid 精确相等、reaping/session 残留存在性、CRITICAL/WARN 事件恰一次（B3/B7/D8）、账本 JSONL 重放（重叠 ≤1 + 敞口按 pid 存活关账，runPhase0.mjs:92-118）。未发现「只查函数返回值不查目录终态」的弱断言。
- **证据类型分类（不混淆）**：真实多进程测试=A1/A1b/A2/A3/B1/B2/B3/B4/B5/B6/B8/B9/C1-C7/D1-D4/D8；故障注入等价覆盖=A4(rotate)/B7(RV2 读失败→RS1-EEXIST 分支)/C5/C6/D5-D7；文件系统原语探针=T14+probe race；普通单元/静态=无。SIGKILL 为 worker 剧本内真实自施杀（worker.mjs:157-161），D1-D4 的「死」是真实进程死亡。
- **时间脆弱性残余**：见 P3-3（B5/D1 的 fresh 分支依赖子进程启动 <1500ms；B5 另有 A 未完成 steps 即 b1 先评估的顺序假设——两处均朝假失败方向，无假通过方向）。
- **测试与实现共享错误假设检查**：B7 的「注入式等价」声明与场景注释、报告 §4/§7-D3 一致，未把注入冒充自然交错；B6 把垃圾 reaping 永久阻断如实标注为「诚实楔死」。未发现测试迁就实现错误的形态。

## ⑦ F1-F6 对抗性审查结果

**F1 锁互斥与恢复安全 —— 未发现互斥破坏路径。**
- 唯一 ok:true 出口 = created→P1-P3→GATE-pass；mkdir/link 双原子仲裁使双发布不可表达（T14 实证 + B1/A2 多进程）。
- 构造的最不利交错（静态逐一时序推演，全部落进设计承诺的分级后果）：
  1) 失步恢复者 C 停于 RV 通过后、R1 前，期间 B 完整接管并发布活 holder(U_B)：C 的 R1 移走 U_B → RV2 读 reaping.C=U_B≠S → mismatch → RS1 link → EEXIST（holder 在）→ 保留 reaping + CRITICAL + 中止 → C 回 E1 见 U_B pid 活 → false。U_B 字节无损、B 无感。窗口内目录含 reaping 非空+mtime 新 → 第三方被 E2/H2 双重阻断。与 B3 实测一致。
  2) C 的 R1 与 RS1 之间第三方 E 进入：E1 读 holder=enoent → E2 fresh → false；无接管。
  3) 双恢复者 C/D 同快照：后至者 R1=ENOENT→gone→continue；或 RS1 复原后 D 的 R1 移回原字节→RV2 match→R2——无 mismatch 链。
  4) RV→R1 窗在进程暂停下实际无界（不止 µs），但缓解链（RV2+RESTORE）与时间无关，后果仍=「检测+复原+中止+日志」。
- 恢复失败不造成永久协议内死锁：RS1 失败/EEXIST、RS2 differ、RS3 失败、R1 后崩溃 → reaping 残留楔死边界=内容 pid 退出（D4/D8 实测），退出后 C2 回收。未发现设计未披露的永久阻断（协议外残留除外，见 P3-1）。
- 迟到恢复者破坏新 owner 活锁：被 C3（新鲜 session）、C2（活 pid reaping）、rmdir ENOTEMPTY、RV 字节比较四层阻挡——逐门核对源码无绕过。

**F2 release token 所有权 —— 令牌模型成立，未发现错误释放路径。**
- 每次 acquire 一个新 uuid（beginAcquire :279-281），token 创建于 GATE-pass 后（:500）；RL1 同步消费（:556-558，无 await）；RL2 盘面 uuid 比对（:560-587）；RL3 ENOENT 重试窗内 ours/theirs/none 三态处置（:590-615）——ours 才二次 unlink，theirs/none 放弃。
- 浅拷贝克隆：活克隆=同 uuid 同所有权（设计声明为预期，C1-(a) 锚定）；消费后克隆→RL1 拦（C1-(b)）；旧 uuid 撞新 owner→RL2 拒（C1-(c)/C2/C3）。伪造对象（含 lockPath/uuid 类型攻击）→RL0/RL2 拒。跨 lockPath→RL2 拒。
- 重复 release→RL1 no-op（C7）；release 中途失败→token 已 consumed、holder 残留由 RECOVER_DEAD 在 pid 判死后回收（C6 实测，§10-7）。
- 残余（如实，非缺陷）：RL2→RL3 盲 unlink 窗与 RL3 ours-复验→二次 unlink 窗，均在 pid 假死残余下才可达（§5.4-二.2 已声明）。

**F3 reaping/session/staged 清理 —— 所有权约束成立。**
- 全部删除按名/按门：C1a/C1b 绑定己方 uuid 精确名；C2 他人 reaping 须「可读+pid 判死」；C3 他人 session 须超龄；无任何 glob/前缀批量删（cleanOthersByGates :253-275 逐条目过门）。holder 本体 unlink/rename 调用点穷举核实仅 RL3/R1/E2 三处 + RS1/RS3（绑定本次自建 reaping 名）。
- TOCTOU 逐项推演：C2 判死后 unlink 前被 RS1 link 复原→unlink 只删 reaping 名、holder 名数据完整（硬链接语义+T14）；C2 删走他人正待 RV2 的 reaping→对方 ENOENT 分支放弃（内容 pid 已判死=原 owner 已死，安全）；C3 删走暂停超龄获取者的 session→其 P2/P3 ENOENT 放弃（场景 4c，B5 实测）。无一产生双 owner 或误删活工件。
- RESTORE-OK 清理：B3 实证零残留；失败路径 ghost reaping 的楔死与自愈边界 D8 实证，与 §10-6 披露一致。
- 不可读垃圾字节：C2 kept-unreadable → 永久阻断（B6 实测，协议不可删=诚实楔死）；**垃圾 holder 同族楔死实施报告未披露、设计 §7 声明与实现不符**（P3-1，探针实测）。

**F4 异常出口和生命周期 —— 发现两处缺陷（本轮核心产出）。**
- 逐出口穷举：created 分支的 p1/p2/p3 continue/error、E1 self/alive/unreadable、RV 系 changed/gone/revived、E2 fresh/error、budget 耗尽——均只留 C3 可回收的 session/staged 残留或零残留，无泄漏。
- **P2-1（实测坐实）**：GATE-pass 内 gateC1OwnSession（:327）无 try/catch、无 tryIo（:203-211 原生 rmSync，非 ENOENT 即抛）→ rmSync 单次 EPERM/EBUSY（设计 §6.2 自认 Windows AV/索引器可致瞬态 EPERM）→ **acquire 在 holder 已发布后向调用方抛异常**：无返回值、无 token、无日志（探针实测 logs=[]），holder(pid=本进程活) 阻断所有进程直至进程退出；同进程再 acquire=self（探针实测）。与 release 对同一调用的处理（:632-636 try/catch「session 清理失败不阻断持有权终止」）自相矛盾。
- **P2-2（实测坐实）**：GATE 读失败子分支（:333-335）返回 gate-fail，但此刻 holder 已由本进程 link 发布（探针实测：fresh 目录+预武装读失败→gate-fail，盘面 holder=本 pid/本 uuid）。设计 §4.3 GATE 注释「未发布成功，无可释放物」在该子分支为假；后果=§10-4 同族幻影 holder，但该入口未列入 §10。
- release 全出口核对无泄漏；retry budget 耗尽零盘面变更（A4）。

**F5 账本与实际状态一致性 —— 生产模块无账本（账本为测试口径），Phase 0 范围内成立。**
- 账本仅存在于测试 harness（runPhase0.mjs:92-118），重放含重叠检测与 pid 存活关账；B4/C6 的 SIGKILL 场景覆盖了崩溃敞口关账路径。生产模块无持久化状态，不存在「账本记录成功但未持锁」形态。Phase 2 接入后的记账一致性属上层义务（设计 §9.2 已列）。

**F6 隔离性与生产接入风险 —— 隔离成立。**
- grep 全仓：lock-primitive/pidLockDir 仅被 tests/lockproto 与其 .build 调试脚本引用，src/ 生产代码零 import；模块 import 无副作用（仅常量/函数定义）。
- 测试代码不进生产 bundle：tests/lockproto 非 src 树；worker 非 .test. 命名，不进 bun test/vitest 门禁。
- 接口充分性：acquire/release + 细步骤 + 门 helper 已满足 §8.1 剧本需求，Phase 1 上层（§9.2 出口结构/移交链）可在不改协议语义的前提下构建。**保留项（P3-5）**：mintToken（:693）与全部细步骤暴露在 engine 返回面上，生产面应收缩为 acquire/release/releaseLegacyForMigration；mintToken 在已知 uuid 前提下可造 state:'live' 令牌——与「持文件读权限者可伪造令牌」同权力（§5.4-一.7 威胁边界内），不新增攻击面，但属应收缩的测试专用面。

## ⑧ 本轮已知差异的独立判断（任务 §五 逐项）

1. **自然 RS1-EEXIST 确定性不可达 + B7 注入式等价**：审查者独立穷举「恢复者 vs 接管者」「恢复者 vs 恢复者」全部交错后**同意该结论**：RV2 mismatch 要求 reaping.<C> 字节≠C 快照，而该名私有、协议内只有 C2 删除（→ENOENT 分支）与 R1 原子 rename 两条触达路径，双恢复者情形后至者要么 ENOENT 要么 RV2 match；撕裂读仅概率盲打；旧协议覆写只作用于 holder 名不影响 reaping。B7 以注入 RV2 读失败覆盖分支五项捕获目标、全程如实标注「注入式、非自然交错」，且终态收敛断言（holder=ub2 原字节、own reaping 保留、CRITICAL 恰一次、内容 pid 死后回收）完整。**接受**。遗留义务（实施报告 §7-D3 已建议）：设计文档须补记「自然 EEXIST 确定性不可达」结论，目前仅实施报告单方记载。
2. **B6 垃圾字节 reaping 永久阻断**：代码行为核实一致（gateC2OthersReaping :229/:231/:234 kept-unreadable，无其他删除通道）；实施报告披露诚实（§4-B6/§6/§9-3）。**但设计 §4.5 门 C2 的理由行「等下一轮恢复重读——瞬态读失败 ms 级自愈」对永久性垃圾字节不成立，设计文档至今未补披露**；且审查者发现同族的「垃圾 holder」楔死完全未披露、设计 §7 反而声称可恢复（见 P3-1）。判定：行为与披露一致（reaping 部分），披露面不全（holder 部分）。
3. **竞态探针 50 轮 vs 设计 100 轮**：runner :21 ROUNDS=50，实施报告 §5/§9-4 如实写 50 并声明与附录 A 的构造差异。审查者核实 results JSON 每 role 25 ok，合计恰 50/组。**判定：不影响协议正确性结论**（设计 §8.3 明示探针仅为原语证据，协议论证建立在 §5 不变量+§8 确定性用例上），但属对设计附录 A 的未修订偏离——应二选一：重跑 100 轮或修订设计文本。
4. **Electron B5/B6/D1/D4/D8 时间裕量 1500ms/2000ms**：核实 patch9 确为 50ms→1500ms、200ms→2000ms。**判定：老化分支（utimes 回拨+阈值比较）已确定性化；但「必须仍新鲜」分支（B5-b1、D1-首段、B6 首段）依赖子进程启动+调度 < 1500ms——是概率降低，不是消除**；B5 另存在「A 的 steps 未完成即 b1 评估」的顺序假设。两个方向的残余脆弱都朝假失败（测试红）方向，无假通过方向，不构成安全风险，构成测试可靠性风险（P3-3）。
5. **零生产引用**：grep 实证成立；模块完成不构成 Phase 1 授权——本报告即按此执行（结论为 CONDITIONAL PASS 而非 PASS）。

## ⑨ 问题清单（按严重度排序）

### P2-1 GATE 段 session 清理失败使 acquire 在 holder 已发布后抛异常——所有权泄漏且无日志（已证实缺陷，运行时复现）
1. **编号/级别**：P2-1 / P2。
2. **位置**：src/main/automation/lock-primitive/pidLockDir.ts gate() :327（未保护的 gateC1OwnSession 调用）；gateC1OwnSession() :203-211（原生 io.rmSync，非 ENOENT 直接 throw，无 tryIo 有界重试）；组合入口调用点 :499-501（无 try/catch）。对照组：release 内同一调用 :632-636 有 try/catch。
3. **触发前提**：GATE 复验通过后的 session 清理中 rmSync 抛非 ENOENT 错误一次即可（无需持续失败）——Windows AV/索引器瞬时 EPERM/EBUSY（设计 §6.2 自认的现实场景）。
4. **交错时间线**：L2 mkdir 胜→P1 建 session→P2 写 staged→P3 link 发布 holder→GATE 读 holder uuid 相等→gateC1OwnSession rmSync 抛 EPERM→异常沿 gate→acquire 冲出函数→调用方既无 {ok:true,token} 也无 {ok:false}。
5. **实际影响（实测）**：holder 已发布（pid=本进程活）+ session 残留；无 token=无释放通道；无任何 §4.6 事件；同进程再 acquire=self，他进程=holder-alive——该 lockPath 停摆至本进程退出。上层（Phase 2 的 checkAndFire 出口结构）按「acquire 返回 AcquireResult」设计，抛错路径不在其 finally 兜底预期内。
6. **证据等级**：实测（审查者临时目录探针 repro1：注入 rmSync EPERM→acquire THREW EPERM、holderOnDisk 含本 pid holder、secondAcquire=self、logs=[]）。
7. **是否阻止 Phase 1**：是——修复 + 补测试前不得进入上层接入；互斥结论不受影响，不构成对 Phase 0 结论的 BLOCK。
8. **最小修复建议**：gate 内该调用改为 try/catch 吞非致命错误（与 release 同语义：清理失败不阻断持有成立），宜同时经 tryIo 获得瞬态重试；残留 session 交 C3 GC。
9. **修复后须增测试**：注入 rmSync 持续失败 → acquire 仍返回 ok:true+token（session 残留后续 C3 可回收）；多进程变体：持锁者正常 release 后他人可获取。

### P2-2 GATE 读失败子分支返回 gate-fail 但盘面已留下本进程幻影 holder——「未发布成功，无可释放物」声明不成立（已证实缺陷，运行时复现）
1. **编号/级别**：P2-2 / P2。
2. **位置**：pidLockDir.ts gate() :333-335（enoent/unreadable → fail）；组合入口 :501 返回 {ok:false, reason:'gate-fail'}；设计文本 REDESIGN §4.3 GATE 行「（未发布成功，无可释放物）」。
3. **触发前提**：P3 link 成功后、GATE 读 holder 时读失败持续超过 readOrState 的有界重试（3×10ms）——比 P2-1 更窄，但同属现实介质故障族。
4. **时间线**：同 P2-1 前四步→GATE readOrState 持续 unreadable→fail→acquire 返回 gate-fail→调用方按「未获得锁且盘面无痕」理解。
5. **实际影响（实测）**：holder=本 pid/本 uuid 留在盘面（探针 repro2b），无 token；幻影 holder 阻断他进程至本进程退出；仅 WARN gate-fail，无「已发布」提示。
6. **证据等级**：实测（探针 repro2b：fresh 目录+预武装读失败→gate-fail，phantomPublished=true）。
7. **是否阻止 Phase 1**：是——必须二选一：(a) 修复（GATE fail 后对 holder 做一次复读：uuid=己方→补发 CRITICAL 幻影事件或按设计裁定补 mint token；不可读→至少 CRITICAL 留痕）；(b) 设计裁定接受现状并把该入口补入 §10 幻影家族 + 改写 §4.3 括注。默认按 (a)。
8. **最小修复建议**：fail 子分支复读一次 holder；uuid=己方→CRITICAL[cron-lock.gate-fail-published]（或设计批准的补 token 方案）；否则维持 WARN。
9. **修复后须增测试**：注入 GATE 读持续失败 → 断言返回值与盘面状态的一致性口径（修复后行为）+ 事件级别。

### P3-1 垃圾字节 holder 永久楔死且设计 §7 表「holder 坏可恢复」声明与实现不符（已证实行为 + 文档偏差）
1. **编号/级别**：P3-1 / P3。
2. **位置**：pidLockDir.ts E1 :345（pid undefined→to-e2）→ E2 :368-377 → holderlessCleanup/rmdirLockPath :540-542；垃圾 holder 文件无任何删除门（C4 穷举不含「不可解析 holder 清理」）。设计 §7 表第 4 行「holder 缺失/坏 + 目录老 → H1 → rmdir → 重建」。
3. **触发前提**：holder 为不可解析字节（协议外残留/介质损坏；协议自身经 link 原子发布不会产生）。
4. **时间线**：E1 to-e2 → E2 超龄→holderless → H1（holder 条目被跳过）→ H2 rmdir ENOTEMPTY（holder 在）→ 循环至 budget 耗尽。
5. **实际影响（实测）**：budget-exhausted **永久**，所有进程不可接管（探针 repro3：budget-exhausted×2、holder 原字节留存、仅 WARN acquire-exhausted）。设计声称可恢复，实际不可恢复。
6. **证据等级**：实测 + 设计文本对照。
7. **是否阻止 Phase 1**：否（与 B6 reaping 垃圾同族：协议不可删不可读 holder 是保护活 holder 可复原性的正确取舍；属披露缺口）。
8. **最小修复建议**：设计文档补披露（连同 §4.5-C2「瞬态自愈」理由行对永久垃圾不成立的更正）；可选：E1 对超龄且 pid undefined 的 holder 增加有界复读后仍不可解析时的 CRITICAL 观测事件（不删）。
9. **修复后须增测试**：可选——把探针 3 固化为回归用例，断言 budget-exhausted + 盘面不变（防未来误改门）。

### P3-2 release RL3 卸载确认读可误报 failed（静态推演）
1. 编号/级别：P3-2 / P3。2. 位置：pidLockDir.ts :622-629。3. 触发：RL3 unlink 成功后、确认读之前，并发恢复者的 RS1 恰把他人 holder 复原到发布名（需恢复者对本进程 pid 假死的前置误判族）。4-5. 确认读见 content（非本 uuid）→ ERROR release-failed{unlink-ack-still-present}，而实际所有权转移已正确完成；token 已 consumed；无安全后果。6. 证据：静态推演（确定性构造需注入，未运行时复现）。7. 不阻止 Phase 1。8. 建议：确认读判 content 且 uuid≠本 token 时降级 WARN+released（或文档注明误报形态）。9. 测试：注入式构造确认读命中他者 holder 的分支断言。

### P3-3 B5/D1（及 B6 首段）的「新鲜」断言依赖子进程启动 < 1500ms——裕量化降低概率而非消除脆弱（静态+patch9 证据）
1. 编号/级别：P3-3 / P3。2. 位置：runPhase0.mjs B5 :341-343、D1 :571-572、B6 :369。3. 触发：慢环境 spawn >1.5s 或 A 停顿 >b1 启动 → 断言红。4-5. 方向=假失败，无假通过，不构成安全风险，构成测试可靠性风险。6. 证据：静态 + patch9 裕量化 diff。7. 不阻止 Phase 1。8. 建议：显式屏障替代时间裕量，或注明容忍偶发假红。9. 测试：无新增。

### P3-4 竞态探针 50 轮/组与设计附录 A 100 轮偏离（实测数据核对）
1. 编号/级别：P3-4 / P3。2. 位置：runPhase0.mjs:21。3-5. 判定：不影响协议正确性（原语证据定位），属文档-实现漂移。6. 证据：results JSON 每 role 25 ok。7. 不阻止 Phase 1。8. 建议：重跑 100 轮或修订设计文本。9. 测试：无新增。

### P3-5 engine 面暴露 mintToken 与全部细步骤（静态）
1. 编号/级别：P3-5 / P3。2. 位置：pidLockDir.ts :666-694。3-5. mintToken 可在已知 uuid 前提下造 live 令牌（与文件读权限攻击者同权力，威胁边界内）；细步骤为 §8.1 测试必需。6. 证据：静态。7. 不阻止 Phase 1。8. 建议：Phase 1 收缩生产导出面（acquire/release/releaseLegacyForMigration + 常量），测试面经工厂选项开启。9. 测试：Phase 1 接口评审时核对。

### P3-6（文档）设计文档待补三项披露
①「自然 RS1-EEXIST 确定性不可达」结论（实施报告 §7-D3 建议，设计文档未记）；②垃圾残留族完整披露（reaping 已在实施报告 §9-3 建议级，holder 未提，§7「坏可恢复」表述需更正）；③B7 注入式等价与 50 轮探针等偏离回写设计文本。均不阻止 Phase 1，Phase 1 开工前完成。

**无 P0/P1 级问题。** 未发现互斥破坏、双 owner、误删活 holder、旧 token 错误释放、协议内永久死锁路径。

## ⑩ 是否允许进入 Phase 1 及理由

**允许以 CONDITIONAL PASS 进入 Phase 1 的设计/授权讨论；但 Phase 1 的实施放行附三道前置（完成前不得接入生产调用点）：**
1. P2-1 修复 + 新增测试（必须，改 pidLockDir.ts）。
2. P2-2 修复或设计裁定接受并同步改写设计文本（必须二选一，裁定记录在案）。
3. P3-6 三项设计文档披露补记（Phase 1 开工前）。

完成后由审查者做**定向复审**（范围=两处修复 diff + 新增测试 + 文档 diff），无须全量重审。理由：互斥/恢复/令牌核心机制经源码逐行对照、对抗性交错推演与三运行时真实多进程证据核实成立；两处 P2 均为出口生命周期缺陷（不产生双 owner、不破坏既有互斥证明），修复面小、可测、可定位；修复后须回归 B8 gate-fail 与 A 组既有场景。

## ⑪ 修复优先级与复审要求（汇总）

| 优先级 | 项 | 动作 | 复审要求 |
|---|---|---|---|
| 1（Phase 1 实施前必须） | P2-1 | gate:327 包 try/catch（+tryIo 瞬态重试） | 定向复审：修复 diff + 新注入测试（rmSync fail→仍 ok+token） |
| 1（Phase 1 实施前必须） | P2-2 | gate fail 子分支复读/CRITICAL 或设计裁定改文本 | 定向复审：同上 |
| 2（Phase 1 开工前） | P3-6/P3-1 | 设计文档三项披露补记 | 文档 diff 核对 |
| 3（不阻塞） | P3-2 | 确认读误报降级或注明 | 随下次改动顺带 |
| 3（不阻塞） | P3-3 | B5/D1 屏障化或注明容忍假红 | 随下次改动顺带 |
| 3（不阻塞） | P3-4 | 100 轮重跑或修订附录 A | 数值核对 |
| 3（不阻塞） | P3-5 | 生产导出面收缩 | Phase 1 接口评审时核对 |

## 附：审查者证据清单

- 独立通读：pidLockDir.ts（全文 816 行）、worker.mjs、probe.mjs、runPhase0.mjs、REDESIGN.md（全文）、PHASE0_REPORT.md、V2_1_REVISION_REPORT.md、FINAL_DELTA_REVIEW.md、results/{bun,node,electron}.json、.build/run-all.log、patch9.mjs。
- 独立运行命令：git 基线三查、三运行时版本探针、源码↔产物标记比对、grep 零生产引用、三个自写复现探针（系统临时目录，均已自清理）。
- 历史报告存在性：REVIEW / REVISION_REPORT / DELTA_REVIEW / V2_1_DELTA_REVIEW / FINAL_DELTA_REVIEW 均在 docs/engineering/defense/ 存在并已按需引用；未发现缺失。
- 本审查造成的全部工作区变化 = 新增本报告文件（porcelain 109→110 行）。

**停止声明**：本审查未修改任何源码/测试/配置/其他文档，未修复所列问题，未进入 Phase 1，未 commit/push，不宣布整个 Automation Lock Protocol PASS。最终准入权交由用户裁定。
