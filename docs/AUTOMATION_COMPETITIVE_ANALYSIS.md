# AUTOMATION_COMPETITIVE_ANALYSIS — Codex / ZCode / Trae 自动化能力竞品研究

- 调研日期：2026-11-02。方法：官方文档/官方仓库优先，第三方评测补充并标注；每条结论带证据类型与来源；查不到的明确标「未知」，不从宣传语推断内部实现。
- 证据类型：【官方文档】【官方仓库】【第三方评测】【行为观察】（本机可复现观察）。
- Nexus 侧对照见 `AUTOMATION_GAP_ANALYSIS.md`；本报告只描述竞品。

## 1. 产品定位分析

| 产品 | 一句话定位 | 证据 |
|---|---|---|
| OpenAI Codex | 完整 Agent 后台自动执行系统：自然语言创建定时/事件触发任务，Agent 在独立会话/本地 worktree/云沙箱多步执行工程工作，产物为 PR/变更/运行报告。注意三面区分：**桌面 App=本地调度执行；ChatGPT Web=云端任务；Codex CLI 本身无调度**（仅 `codex exec` 非交互执行） | 【官方文档】learn.chatgpt.com/docs/automations（2026-11-02 抓取）；【官方公告】openai.com/index/introducing-the-codex-app（2026-02-02）；ChatGPT「Tasks」（2025-01 提醒类）是另一产品面，已统一进 Scheduled tasks 体系但内部实现未知 |
| ZCode | 双通道自动化：**CronCreate 定时任务**（工作区持久化、重启存活、本地时区 5 字段 cron 或相对延迟一次性）+ **OffPeakCreate 闲时任务**（免费闲时算力队列，无保证开始时间）。UI 层完全不暴露 cron 表达式 | 【行为观察】本机 zcode.cjs 工具 schema + 8 张官方 UI 截图；【官方文档】zcode.z.ai/en/docs/automations、/en/docs/idle-time-tasks（2026-11-02 抓取） |
| Trae | AI 原生开发工作台（2026-10 已融合 Work+Code 为「全新 TRAE」，三端）。**有正式「自动化任务/定时任务」功能**（非 beta）：定时自动执行预设任务，分本地（需保持唤醒）/云端（锁屏可跑）双环境 | 【官方文档】docs.trae.ai/ide/automated-tasks、/solo/automation；【第三方】news.qq.com/rain/a/20260507A046FC00（2026-05-07 移动端全量）；开源 trae-agent CLI **无调度能力**【官方仓库】github.com/bytedance/trae-agent |

**共同点**：三家都把「定时任务」做成完整 Agent 执行（到点真跑工程任务），不是提醒推送——与 Nexus 定位一致。

## 2. 核心功能对比表

| 能力 | Codex | ZCode | Trae |
|---|---|---|---|
| 周期任务 | ✅ 分钟级间隔/日/周；独立任务支持 RFC 5545 RRULE | ✅ cron 或 every-N（单位×1-200） | ✅ 每天/每周/每月 + 间隔 + 自定义 NL |
| 一次性任务 | ✅（桌面 App） | ✅ delayMinutes 相对延迟或 recurring=false | 未知 |
| 事件触发 | ✅ Gmail/Slack/GitHub PR（webhook 类，与时间调度互斥，多触发器可合并运行） | ❌ 未发现 | ❌ 未发现（仅作定时用例提及 CI 检查） |
| 对话创建任务 | ✅ Chat/Codex 对话内创建与代拟 | ✅ Agent 工具创建（CronCreate，需审批） | ✅ 对话 NL 创建（AI 确认细节）；自定义 NL 调度仅限对话路径 |
| 任务模板 | 任务分享链接=审阅后调度独立副本（分享即模板；纯本地任务不可分享） | ✅ 列表页内置 4 张只读模板卡（晨会动态/风险扫描/发布简报/文档同步检查） | ✅ 内置任务模板（预设完整配置） |
| 暂停/恢复/删除 | paused 状态存在；resume/duplicate 是否正式 UI 操作未知 | ✅ 暂停/继续/删除（行菜单变化） | ✅（创建后运行模式/环境/存储锁定不可改） |
| 手动立即执行 | ✅ Run now | ✅ 立即运行（暂停态也可用） | 未知 |
| 事件/通知 | Scheduled 收件箱 + 未读标记 | 运行中浮动通知条 | 执行历史页签 |
| 上限 | 未知 | 20 个任务（含暂停/完成/失败）；仅本地项目 | 未知 |

## 3. UI/UX 对比

- **ZCode（8 张截图，【行为观察】）**：①任务卡调度 chip 三元组「规则 · 下次运行（相对时间）· 已运行 N 次」，一张 chip 回答何时跑/还剩多久/跑过没有；②UI 自然语言（“每工作日 09:00”）/协议层 cron 双层表达，表达式复杂度挡在界面外；③历史是真表格（触发时间/来源/状态/时长）+ 行级「跳转到会话」深链与删除记录；④运行中浮动通知条让执行态跨页面可感知；⑤空态 4 模板卡 + 分裂创建按钮消灭“空白页问题”；⑥列表双层过滤（定时任务分段 + 全部/进行中/已完成/失败 Tab）。
- **Codex**：Scheduled 侧边栏作为统一「收件箱」（active/paused/completed + 最近运行 + 未读标记），解决“后台跑了 N 个任务不知道看哪个”的注意力管理【官方文档 automations】。桌面 App 曾被反馈缺 run history/pause/edit（issue #34946，2026 年，可能已改进）。
- **Trae**：执行历史点击跳转该任务的对话流页面（产物落到可追溯会话）；创建入口三路径分工明确——模板/表单/对话 NL，把易错的自然语言调度收敛到有 AI 确认的路径【官方文档】。
- **对 Nexus 的直接含义**：ZCode 截图已是 Nexus 本轮 UI 迭代的布局基准（任务卡徽章/历史表格已落地，见 IMPLEMENTATION_REPORT）；「收件箱未读标记」「状态过滤 Tab」「运行中通知条」是下一批候选。

## 4. 任务创建与执行流程对比

- **Codex**：对话创建 → 调度注册 → 到点在本地项目目录或隔离 worktree 恢复工作环境 → 读文件/改代码/跑测试 → 结果进 Scheduled 收件箱；云端任务可 commit/开 PR。双模式：独立任务每次新建会话（干净上下文）vs 对话内任务复用上下文（跟进型）——按工作性质选隔离度【官方文档 + 第三方 jxnl.co 2026-06-28】。
- **ZCode**：任务落在工作区持久化（survives restarts）；执行结果回写会话（可绑定既有会话 targetTaskId）；闲时任务在同一会话续跑（超时重排队）【行为观察 schema + 官方文档】。
- **Trae**：云端 Agent 可拉代码→建分支→写码→跑测试→推送→发 PR；设备离线自动降级/切换云端执行；创建后锁定运行模式/环境/存储位置避免任务漂移【官方文档 + 第三方实测 cnblogs 2026-06-12】。
- **差异要点**：Nexus 与三者一样存在「任务配置→实际执行」链路，断层最小的是 Trae/ZCode 的「历史→执行会话深链」（Nexus 已有同构能力）；Codex 的「双模式隔离度选择」是 Nexus 没有的概念（Nexus 全部独立会话）。

## 5. 调度机制与执行效率对比

| 维度 | Codex | ZCode | Trae | Nexus（对照） |
|---|---|---|---|---|
| 调度精度/延迟 | 未知（社区报告不守时 bug #11326/#32067） | 未知（官方无数据） | 未知 | 分钟级 tick（0-60s 延迟，技术推断自源码） |
| 离线/关机行为 | 桌面任务需开机运行（Willison 证实；OpenAI 承诺云端版；Team 可云服务账号跑） | 保持电脑唤醒开关；漏跑的一次性任务记 skipped 不补跑 | 云端执行电脑可关机；本地需唤醒；离线降级云端 | 不补跑；host 每 tick 现读磁盘 |
| 并发 | 云端任务可共享环境保持各自状态；数字未知 | 未知 | 云端算力支持多任务并行（无数字） | 单任务串行（busy-skip） |
| 超时/重试 | 未知 | 闲时任务超时重排队同会话续跑；定时任务未知 | 未知 | 无重试；maxSteps=25 兜底 |

> 三家官方都不公布调度精度/吞吐数据——本表不做虚构，Nexus 对照列来自本地源码（技术推断已标注）。

## 6. Agent Runtime 与上下文管理对比

- Codex：独立任务=每次新会话；对话内任务=复用上下文；本地任务在隔离 worktree（git 仓库）执行【官方文档】。
- ZCode：定时任务独立持久化，结果回写指定会话；闲时任务带完整对话历史在同一会话续跑【行为观察】。
- Trae：三模式（Work/Code/Design）+ 自定义 Agent（提示词+MCP+工具）；云端每次完整环境【官方文档】。
- **Nexus 对照**：每任务固定独立会话 `cron-<cronId>`（上下文隔离最强），无「绑定既有会话跟进」模式——ZCode 的 targetTaskId 是可借鉴的低成本扩展（见 GAP_ANALYSIS）。

## 7. 可靠性与异常处理对比

- Codex：状态机 active/paused/completed + 运行记录；安全监控「检测到潜在不安全行为时暂停任务」；桌面自动化状态存 SQLite（Willison 用 Datasette 挖出）【官方文档 + 第三方 simonwillison.net 2026-02-02】。
- ZCode：漏跑一次性任务记 skipped；闲时任务 Esc 中断即永久终止；历史含“因电脑睡眠被跳过”的触发记录【官方文档】。
- Trae：失败重试/超时策略未知；已知信任问题：自动运行模式下 rm 等命令仍强制弹确认打断长任务（issue #2542 open）【官方仓库】。
- **Nexus 对照**：三态+running 状态机、连续失败 5 次自动暂停、审批 10 分钟超时兜底、busy-skip 不计失败（本轮修复）——异常语义比两家公开文档描述的更完整。

## 8. 安全与权限对比

- Codex：OS 级沙箱（macOS Seatbelt/Linux bubblewrap/Windows 原生）；无人值守任务在组织策略允许时 approval_policy='never'，叠加独立 auto_review 审查 agent（数据外泄/凭证探测/破坏性操作检测，fail-closed）；管理员 requirements.toml 约束；官方明示 full access 后台任务风险更高【官方文档 agent-approvals-security.md】。
- ZCode：工具审批分层（CronCreate 需审批、CronList 只读免审批、CronDelete destructive）；权限模式 default/yolo/guarded 等【行为观察 schema】。
- Trae：Auto-run 三模式——沙箱+白名单/沙箱/手动审批；沙箱用 OS 级安全模块【官方博客 engineering_thought_0108 + 第三方 oschina】。
- **Nexus 对照**：cron 会话 auto=bypass 或 ask+10 分钟超时；禁写 deny 压过 bypass；allowRepoWrites 显式口子；Bash 不在工具级 deny 是已知边界。**差距**：无 Codex 式独立审查 agent、无 Trae 式白名单沙箱——列为后续规划而非本次实施（引入成本高）。

## 9. 成本与可观测性对比

- Codex：走通用用量/积分（分模型 credit 计价）；用量面板 chatgpt.com/codex/settings/usage、CLI `/status`；按次运行 token/耗时明细未见文档（未知）【官方文档 pricing】。
- ZCode：闲时任务免费（不消耗订阅配额）；定时任务按会话计费；历史有来源/状态/时长，token 明细未见【官方文档 idle-time-tasks + 截图】。
- Trae：定时任务侧 token 展示未发现；国内版 2026-07-31 起积分制【第三方 csdn】。
- **Nexus 对照**：有 durationMs/状态/错误/邮件摘要；**token 统计未实现**（turn 终态无 usage，审计 §5）——与 Codex/ZCode 的「任务级 token 明细未知」相比并不落后，但用户已有明确诉求，列为 P2。

## 10. 值得 Nexus 借鉴的设计

1. **ZCode 任务卡调度 chip 三元组**（规则·下次·次数）——已落地（4fc51df）。
2. **ZCode 历史表格 + 来源列 + 会话深链**——已落地（4fc51df）。
3. **Codex Scheduled 收件箱/未读标记**：跨任务的“哪些结果没看过”注意力管理（P3 候选）。
4. **Codex 事件触发与时间调度互斥 + 触发合并**：防触发风暴的模型，未来加 Trigger 时的设计约束。
5. **ZCode targetTaskId 结果回写既有会话**：Nexus 全独立会话之外的「跟进型」低成本扩展。
6. **Trae 三创建路径分工**（NL 调度只走有 AI 确认的对话路径）：降低自然语言 cron 配错率——Nexus 的 CronCreate 工具已需审批，方向一致。
7. **Codex 任务分享即模板**：团队最佳实践分发（远期）。

## 11. 不适合 Nexus 直接采用的设计

1. **Trae 云端执行/离线降级**：需要云算力基建与代码上云，改变桌面本地优先定位与数据边界。
2. **Codex auto_review 独立审查 agent**：多一次 LLM 全量审查的成本；Nexus 当前以 deny 规则+审批超时兜底已覆盖主要风险，收益/成本比不足（后续视无人值守事故率再评估）。
3. **Codex RRULE**：5 字段 cron + every-N 已覆盖真实需求，RRULE 表达力溢出。
4. **ZCode 20 任务上限**：人为配额不适合当前阶段（无资源压力），不引入。

## 12. 综合评价与改进建议

- **行业格局**：三家头部产品都把自动化做成「完整 Agent 后台执行 + 任务面 UI」，无一家公开调度精度指标；差异化在执行位置（Codex 本地 worktree+云、Trae 本地+云、ZCode 本地+闲时队列）与注意力管理（Codex 收件箱、ZCode 通知条）。
- **Nexus 位置**：架构上与三家同构（调度→独立会话→Agent Runtime→历史/通知），单机本地执行、无云依赖是定位而非缺陷；本轮已补齐与 ZCode 基准对齐的任务卡徽章与历史表格，可靠性语义（busy-skip/失败暂停/审批超时）完整。
- **建议优先级**：①任务级 token 统计（P2，可观测性短板）；②状态过滤 Tab + 运行中通知条（P3，借 ZCode）；③事件触发（P3，等真实需求）；④云端执行（暂不，定位冲突）。
