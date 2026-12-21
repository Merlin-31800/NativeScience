# Nexus 产品交付盘点（只读审计，2026-11-06）

- 基线实测：分支 `feat/artifact-market`，HEAD `de84882`，staged=0，tracked-modified=32，uall=216（含 7+ 个批次未提交改动：权限对齐/R10/子代理 E2E/AUTO-001/AUTO-005 防御批/防御文档等——归属详见各轮交付报告，无不明变化）。
- 证据分级：本会话当日实证（Automation/权限/调度，全部当日源码核验或真实窗口验收）；历史审计+今日抽查复核（回合超时/Artifacts/配置，标注复核结果）；纯历史记录（标注，不作为完成度依据）。

## 1. 模块完成度

### A. Agent 核心执行 VERIFIED（一项 P0 缺口）
- 链路/Turn 生命周期/工具调用/多轮/取消恢复：**VERIFIED**——真实引擎链当日多次实证（cron 真实触发→turn→succeeded；AgentEngine.ts:783 query 装配、entry.ts:121 受理先行、:380 recoverInterruptedTurns 崩溃恢复、raceTurnOutcome 墙钟竞速 cron 档已接）。
- **缺口（P0 候选）**：交互回合无墙钟、provider 流读取零超时——今日抽查 AgentEngine/providers 无任何 turn 级 timeout 实现（docs/NEXUS_CORE_MODULE_PRIORITY_AUDIT.md 2026-11-04 P0 判定**抽查仍成立**）。后果：交互会话可被挂死回合永久占用。
- 模型供应商切换：**VERIFIED**（6 provider 工厂+设置界面+会话内 ModelSelector；E2E mock 链与真实 provider 均有运行证据）。

### B. 工具与权限体系 VERIFIED（边界为纵深防御+登记残余）
- 审批/bypass/readonly/A7 无人值守闸/权限矩阵：**VERIFIED**（当日真实窗口 E2E cron-gate 9 场景+permission-alignment 5 场景+引擎级集成；de84882 已提交部分+工作区增强）。
- 命令写入边界（AUTO-005）：**纵深防御已冻结**——51 例矩阵+四轮对抗审查；开放残余 F1（P1 反引号长尾）/P1-A/P1-B（PS 转义与引号内替换真实执行绕过）/wrapper 族（P2）/P3-2 写头族/tmpdir 豁免。**已列攻击路径全拒，未列长尾不可穷尽（四轮实证）；容器化立项评估已产出（CONDITIONAL，前置=装 Docker）。**

### C. Sub-agent VERIFIED（验收证据未提交入库）
- 创建/调度/结果回传/超时取消/前端生命周期：**VERIFIED**（R10 提交 6835dc 系+e2e/ 子代理 4 场景真实窗口绿+SplitRenderer 缺陷已修未提交）。
- 注意：E2E 套件与修复均在工作区未 commit——证据存在但不在基线里。

### D. Automation VERIFIED（当日全链审计，开放残余登记）
- CRUD/一次性有限次（Batch B 冻结 CONDITIONAL PASS，真实窗口 8 流程+重启恢复）/NL 解析确认/调度执行历史/邮件（Batch A）/并发失败处理（failStreak+忙跳过回冲）/无人值守边界（A7）/前端管理：**VERIFIED**（本会话当日源码+51 例矩阵+169 回归+真实窗口验收）。
- 开放残余（保留登记，不重开）：AUTO-005 上述边界长尾；AUTO-003 同分钟队头已解但错过补偿（A6）未实现；cronRuns flake；无人值守账户建链权限档位待运维实测。

### E. 会话、上下文与记忆 大部分 VERIFIED
- 创建/切换/持久化（JSONL 权威+SQLite 投影）/多会话隔离/崩溃恢复：**VERIFIED**（本会话真实运行 20+ 会话无串扰；store.beginTurn/recover 断点续跑实现在位）。
- 上下文压缩：实现存在（query 装配 autoCompact+compactor）——**IMPLEMENTED_UNVERIFIED**（无真实验收记录）。
- 风险：B1 崩溃窗口孤儿（登记）；cron 会话与交互会话状态复位契约已测试锚定。

### F. Artifacts / 文件产物 IMPLEMENTED_UNVERIFIED（P0 候选）
- 画布编辑/版本下拉/市场/斜杠命令：实现存在（PR #10 冻结+版本下拉组件在位）。
- **今日抽查确认：编辑草稿与持久化依赖 localStorage**（ArtifactCanvas.tsx:125-150）——换设备/清浏览器数据即丢；正式版本存储链路与 iframe 预览安全未做真实验收。优先级审计将其列为 P0，**抽查仍成立**。

### G. 前端产品体验 大部分 VERIFIED
- 核心流程/会话管理/多 Pane/执行过程/审批交互：**VERIFIED**（今日 cron 真实窗口 8 流程+子代理 UI E2E+permission-alignment E2E）。
- 空/加载/错误状态：PARTIAL（无系统化覆盖）；页面与后端状态一致性：cron-run 推送链当日实证一致。

## 2. 尚未完成的核心用户流程
1. 交互回合挂死时的可靠恢复（无墙钟）。
2. Artifacts 跨设备/清缓存的持久化保障。
3. 自动化命令写入的强边界（纵深防御已到位，强边界待容器化立项）。

## 3. 已实现但缺验收
上下文压缩（E）、Artifacts 版本化完整链路（F）、会话恢复的极端场景（多实例并发写同一会话）。

## 4. 已知缺陷与风险（风险登记，不删除）
| 风险 | 级别 | 当前限制 | 处理条件 |
|---|---|---|---|
| 交互回合无墙钟+provider 流零超时 | P0 | 交互会话可被挂死占用 | 有现成模板（raceTurnOutcome/仓内 watchdog），修复成本低 |
| Artifacts localStorage 持久化 | P0 | 换设备/清数据丢产物 | 需主进程文件持久化+版本化设计 |
| AUTO-005 边界长尾（F1/P1-A/P1-B/wrapper） | P1 安全登记 | 纵深防御：已列路径全拒，长尾放行 | 容器化立项（评估已出，前置=装 Docker） |
| 216 行未提交工作区（7+ 批次混合） | P1 工程 | 无 CI 门禁、基线漂移风险 | 需 commit 粒度决策 |
| 配置写入原子性 | P2 | 崩溃窗口配置损坏（优先级审计判定，今日未复核） | 待复核后处理 |
| cronRuns flake / F3 / P3 族 | P3 | 已登记 | 暂缓 |

## 5. 优先级排序与一周三任务

**第 1 任务（P0）：交互回合墙钟超时 + provider 流读取超时。**
收益：消除产品最核心的「会话挂死」可用性风险；实施范围=AgentEngine 回合装配（复用 cron 档已验证的 raceTurnOutcome 模板）+ provider 请求层 watchdog；验收=真实挂死 provider 回合在时限内被中止、run/turn 状态正确、交互/cron 双档回归全绿；依赖=无。**为什么第一：它是唯一阻塞核心交互流程的 P0，且修复模板现成、验收可自动化，一周内可完成并真实验收。**

**第 2 任务（P0）：Artifacts 持久化升级。** 主进程文件持久化+版本化，摆脱 localStorage；验收=跨重启/模拟清缓存后产物完整恢复、版本回滚可用、iframe 预览安全策略落档。

**第 3 任务（P1 工程）：工作区收敛与门禁。** 按 7 个批次拆分 commit（权限对齐/R10/AUTO-001/AUTO-005/文档），固化基线后接入 CI 门禁；验收=每批独立可回退、门禁绿。不先做会导致后续任何开发都建立在 216 行漂移基线上。

## 6. 暂缓事项
AUTO-005 静态补洞（冻结，残余登记）；容器化实施（评估已出，前置=基础设施决策）；AUTO-003 A6 错过补偿、cronRuns flake、F3、AUTO-007 标题族（产品拍板）、配置原子写（先复核）——均已登记，理由=不阻塞核心流程或需先决策。

---
*审计人：本轮会话。除本报告外无任何文件改动（终态 216 行与开工一致）。*
