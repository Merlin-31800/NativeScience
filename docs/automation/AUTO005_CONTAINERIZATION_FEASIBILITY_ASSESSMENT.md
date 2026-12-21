# AUTO-005 容器化只读立项评估（2026-11-06）

> 基线：HEAD `de84882`，staged=0，tracked-modified=32，uall=214（开工/收尾两次快照一致，无工作区变更）。
> 本轮零代码/测试改动；本报告为唯一新增文件。结论：**CONDITIONAL——推荐 Docker 容器方案，前置条件=基础设施安装（本机 Docker 与 WSL 均未安装，实测确认），授权后实施。**

## 1. 当前架构事实（全部经本会话源码核验）

| 问题 | 事实 | 证据 |
|---|---|---|
| Cron Run 入口 | entry.ts:48 submitCronRun → :63 submit → :327-344 提交处理器 ensureEngine → query 循环（src/agent/core/query.ts） | entry.ts |
| 命令子进程机制 | commandTool.ts:253 `spawn(shell, shellArgs, {cwd})` 纯 child_process，**无 OS 沙箱参数**；win32 默认 shell=powershell.exe（:53）；后台任务 taskTools.ts:51-110 `spawn(powershell.exe,['-Command',cmd])` 同构 | commandTool/taskTools |
| sandboxMode 生效路径 | 仅文件工具：query.ts:364-414 沙箱牢（bypass 下越界仍 DENY）；命令路径 codexPolicy.ts:546-559 `renderDecisionForUnmatchedCommand` 对 policy='never' 无条件 allow 且 **_fsPolicy 形参未消费**——sandboxMode 对命令零约束 | codexPolicy/query |
| PermissionEngine 生效路径 | 全工具 evaluate（query.ts:508）：deny 规则→1.1 只读硬门→1.2 A7 闸→1.3 写入边界闸（AUTO-005 本批）→1.5 敏感写→显式规则→plan→codex 矩阵 | PermissionEngine.ts:296-415 |
| 文件工具 vs 命令工具隔离差异 | 文件工具=决策层前置路径牢（lexical，拒绝发生在工具执行前，不可被命令内语法绕过）；命令工具=仅静态扫描（readonlyGate/边界闸），**不透明命令（解释器/包装类）放行**——三轮 BLOCK 的根因 | query.ts / readonlyGate.ts |
| 后台任务/超时/取消/回收 | TaskCreate spawn 后经 ProcessSupervisor.registerChildProcess 登记；进程跨回合存活（设计）；回合墙钟经 raceTurnOutcome→manager.abort；TaskStop→terminateProcessProcessTree 终止进程树 | taskTools.ts / entry.ts:67-74 |

## 2. AUTO-005 三轮修补成果与开放风险

**已收敛（9 项，45 例矩阵钉住，全部真实执行实证）**：重定向族越界/tee/ln -s/mklink/New-Item 全形态（含冒号、引值、前缀缩写）/cd·pushd·popd·Set-Location 全族/builtin·command 单双层剥壳/TaskCreate 通道接入/notebookPath 双链/转义引号失步（readonly fail-open 一并闭合）/sh 别名。
**开放残余（已登记，BLOCKED 第三轮）**：F1（P1）非配对反引号使段扫描提前 return、头部检查全跳过，PS 转义语义下变异命令真实执行；F2（P2）`command tee` 经剥壳 break 绕过 tee/new-item/ln 检查；F3（P3）`command -v cd` 误拒；P3-2 族（Set-Content/Out-File/cp/mv/dd/解释器内嵌写）；tmpdir 全量豁免。**三轮「修复→新绕过」循环实证：决策层静态扫描对不透明命令执行不存在可证明边界（架构复评 RECOMMEND B 判定的强证据）。**

## 3. 容器化方案对比

| 维度 | ① Docker Desktop（WSL2 后端） | ② WSL 发行版直连 | ③ 原生 AppContainer/受限令牌 |
|---|---|---|---|
| 文件系统写入边界 | **OS 强制**：仅 -v 挂载卷可写，卷外只读/不可见 | 同左（mnt 翻译层） | 理论可（须隔离 token+命名对象），需 native addon |
| 网络控制 | 容器网络命名空间（可断网/--network none） | 无原生限制（iptables 需 root） | 可（能力模型） |
| 进程/子进程隔离 | 容器内全隔离，宿主不可见 | 弱（同一发行版） | 强 |
| CPU/内存/超时 | --cpus/--memory/--stop 天然支持 | 无 | 需 Job Object 组合 |
| 逃逸风险 | 已知面（卷挂载配置错误/userns） | 低隔离价值 | 需专业知识维护 |
| win32 部署复杂度 | Docker Desktop 安装 + WSL2 + 虚拟化开启 | wsl --install + 发行版 | 高（C++/Node NAPI 开发） |
| 本机现状（实测） | **未安装** | **未安装** | 无任何现成代码 |
| 工具链影响 | 镜像内置 node+git+bash 即可跑现有任务；Windows 原生工具（powershell 专属）不可用 | 同左较轻 | 无 |
| 超时/取消/异常恢复 | 宿主 docker stop/rm 即强回收，优于现状 | 弱 | 中 |
| 静默降级风险控制 | 不可用即 fail-closed 拒执行（可机械保证） | 同 | 同 |

**② 单独作为边界不足**（无 OS 级 FS 强制），仅作 ① 的运行时底座；**③ 是唯一不依赖虚拟化的真隔离**，但开发成本与维护面远超本项目承受——列为备选不推荐。

## 4. 推荐架构及理由

**推荐 ① Docker 容器化命令执行**：唯一天然满足「两个明确可写根（workspace+outputDir）、其余 OS 级拒绝」的方案；Windows 部署路径成熟；`--network none` 默认可关断网络；`--memory/--cpus` + 宿主超时即资源与墙钟限制；`docker stop -t 0 + rm` 是比现有 terminateProcessTree 更强的回收。理由：静态扫描已被三轮证明只能做纵深防御；可证明边界必须由 OS 强制，而 Windows 上 AppContainer 路线成本失控，容器是唯一工程可行的 OS 强制点。

## 5. 最小实施范围（第一阶段只隔离 Automation 命令执行）

- **新增**：`ContainerCommandRunner`（docker exec 封装：workspace/outputDir 卷挂载、--network none、--memory/--cpus、超时 stop）；`ContainerAvailability` 探针（启动时检测 docker+镜像，缺失即置会话 capability=false）。
- **调整**：commandTool/TaskCreate 的执行入口按会话 capability 分流——**无人值守 allow 档强制走容器**；`spawn` 代码本体不动（容器内仍是同一 shell 语义）。
- **不变**：AgentEngine/query 循环/PermissionEngine 全部决策层（静态扫描保留为纵深防御）、文件工具沙箱牢、readonly/交互会话（不进容器）、A7、调度/记账/锁协议。
- **文件系统设计**：可写卷=workspace、outputDir（按任务挂载，用完即卸）；镜像内 /tmp 独立（宿主 tmp **不挂载**）；只读挂载=无（依赖随镜像分发，不得挂载宿主全局目录）。
- **兼容/回滚/降级**：会话级开关（默认关=现状）；容器不可用时无人值守 allow 命令 **fail-closed 拒绝执行**（错误回喂模型，禁止静默降级为无隔离执行）；回滚=关闭开关即恢复现状，零残留。

## 6. 工作量与风险估算

- 实施：ContainerCommandRunner+探针+分流+配置 ≈ 600-900 行 + 测试 ≈ 500 行；镜像维护（node+git 基础镜像、版本钉住）为持续成本。预估 1-2 个开发批次（不含基础设施）。
- 风险：①基础设施依赖（Docker Desktop 许可与资源、虚拟化开启）——**本机未装，需用户先决策安装**；②工具能力收缩（PowerShell 原生/Windows 专属命令在容器内不可用——allow 任务若依赖会失败，属能力边界而非安全回归）；③路径翻译（卷挂载点≠宿主路径，产出目录指令需映射表述）；④首次拉取/启动延迟；⑤容器逃逸类 CVE（镜像钉版本+定期重建缓解）。

## 7. 分阶段实施与验收计划

| 阶段 | 内容 | 验收 |
|---|---|---|
| P0 基础设施 | 用户安装 Docker Desktop（WSL2 后端）+ 拉取钉版镜像 | `docker run --rm node:20 git --version` 真实成功 |
| P1 执行器 | ContainerCommandRunner + allow 档强制分流 + fail-closed 探针 | **OS 级证据矩阵**：容器内两根写入成功；卷外写/`../`/符号链接/Junction/子进程继承/网络断言（容器内 curl 超时）/超时强停/异常退出回收/多任务并发互不可见——全部取 OS 级拒绝证据 |
| P2 收尾 | 邮件通知链路核对（容器内不触网，产出经宿主发送）；回滚开关演练 | 现有 45 例决策层矩阵降级为纵深回归全绿 + 新 OS 矩阵全绿 |

## 8. 需要用户决策的事项

1. 是否安装 Docker Desktop（WSL2 后端）并接受其资源占用/许可条款——**P0 硬前置**。
2. 基础镜像来源与维护策略（官方 node+git 自构建 vs 第三方）。
3. 容器默认网络策略（建议 --network none；需要联网的任务显式开白）。
4. 容器不可用时的产品行为确认（推荐=allow 档命令 fail-closed 拒绝并明示原因，不做静默降级）。
5. PowerShell 专属命令在容器内不可用的能力边界是否接受（允许任务建议改用跨平台命令）。

---
*结论：**CONDITIONAL——推荐 Docker（WSL2 后端）容器化命令执行方案**；前置条件=基础设施安装（本轮实测确认未装，评估未做任何安装）。现有静态扫描器保留为纵深防御（F1/F2/F3 与 P3-2 族为已登记开放残余）。本轮只读，除本报告外无任何文件新增或修改。*
