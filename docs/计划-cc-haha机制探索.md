# 计划:cc-haha 长期记忆机制全景探索(v2)

- 基准:`D:\claude code`(github.com/NanmiCoder/cc-haha)@ `0676c194` —— 与 docs/agent-host 参考基准同一提交
- 动机:本仓 Agent Host 重构以 cc-haha 为 1:1 参考。v1 计划聚焦 AutoDream/提取/提示词/API 四块;按"探索整个长期记忆机制(写、更新、时机及其他全部细节)"的要求扩充为 v2 全景版
- 性质:**只读探索**,不修改 cc-haha 与本仓任何代码;仅新增/更新计划与报告文档
- 日期:2026-10-02(v2)

## 版本说明

- v1(2026-10-02)已执行:旧 S1-S5(Dream/提取/提示词召回/API/保真对照),产物 `docs/报告-cc-haha记忆机制.md`(18 项对照表)
- v2 扩充:新增 S0(数据模型与路径)、S5(更新与演化)、S7(时机总表)、S8(显式层)、S9(团队/代理记忆)、S10(配置全景)、S11(测试与质量);已完成项标注"✅ v1 已覆盖,此处补充"
- 执行 v2 时在原报告上续写或另出报告 v2,验收标准不变

## 记忆全生命周期框架(报告须按此组织)

```
写入(4 条路径) → 存储与数据模型 → 更新与演化 → 读取(3 条路径) → 时机(事件总表) → 测试与质量
```

## S0 数据模型与路径解析(v2 新增)

上游文件:`src/memdir/paths.ts`(278 行,v1 未读)、`memoryTypes.ts` 格式部分、官方文档

要回答的问题:
1. `getAutoMemPath()` 完整解析链:canonical git root 如何求、worktree 如何共享、`CLAUDE_CODE/autoMemoryDirectory`(支持 ~/)与 env 覆盖的优先级、memoize 缓存时机
2. `isAutoMemPath()` 的匹配语义(尾部分隔符约定,paths.ts:120-137 注释);canonical 与非 canonical 混用时的边界行为
3. 记忆文件数据格式全集:frontmatter 字段(name/description/type/**modified ISO 盖章——官方文档提及,盖章代码在哪**)、MEMORY.md 行格式(≤150 字符、无 frontmatter)、目录布局(logs/、sessions/ 子目录何时存在)
4. 512KiB / 200 文件 / 200 行 / 25KB 各上限分别约束什么、超限行为

## S1 写入路径 A:会话内主 Agent 手写(v1 部分覆盖,补执行细节)

上游文件:`memdir.ts` 提示词、`FileWriteTool`、`utils/messages.ts`(createMemorySavedMessage)、官方文档

要回答的问题:
1. 时机:什么时候主 Agent 决定存(用户点名 "remember X" / 自然发现偏好/纠错)、官方"not every session"的实现依托(纯提示词还是有代码闸)
2. 怎么写:两步协议的完整流程;用哪些工具;"Saved 2 memories" 消息由谁触发;modified 时间戳盖章的实现位置
3. 分工:用户说"记住 X"进 auto memory、说"加到 CLAUDE.md"进显式层——路由在哪实现(提示词 or 代码)
4. 手写与后台提取的互斥(hasMemoryWritesSince)在写入侧的配合(v1 已答,复核)

## S2 写入路径 B:后台提取 fork(✅ v1 已覆盖,指针见报告 S2)

补充项:
1. `utils/forkedAgent.ts` 本体:"完美 fork"如何共享父提示缓存(createCacheSafeParams)、skipTranscript 的写盘豁免
2. `utils/backgroundHousekeeping.ts`:initExtractMemories/initAutoDream 的启动时机
3. `-p`/SDK 模式的 drainPendingExtraction(print.ts 排空路径)

## S3 写入路径 C:AutoDream 整理(✅ v1 已覆盖,指针见报告 S1)

补充项:
1. `skills/bundled/dream.ts` 手动 /dream 全文:与自动版的提示词差异、recordConsolidation 乐观盖章
2. `tasks/DreamTask/DreamTask.ts`:后台任务卡生命周期、kill→abort→回滚链
3. dream 写入与提取写入、UI 写入三者的并发关系(共享 enqueueMemoryWrite?还是各自为政)

## S4 写入路径 D:设置页 UI(✅ v1 已覆盖,指针见报告 S4)

补充项:
1. `memoryStore.ts` 409 后草稿保留的完整状态机(draftContent 何时保留/丢弃/重载)
2. UI 保存不重写索引的确认;编辑 MEMORY.md 本身时的行为

## S5 更新与演化机制(v2 新增,重点)

上游文件:`memoryTypes.ts`、`extractMemories/prompts.ts`、`autoDream/consolidationPrompt.ts`、官方文档、memory API

要回答的问题:
1. **主题文件更新**:update-first 去重("check this list before writing — update rather than duplicate")的完整语义;frontmatter 的 name/description/type 随内容同步的要求;何时新建文件 vs 改旧文件
2. **索引更新**:MEMORY.md 行的增/删/改规则;超限(200 行/25KB)后的"重写索引"提示由谁触发;索引与主题文件不一致时以谁为准
3. **矛盾消解**:dream 阶段 3 "Deleting contradicted facts" 的判据;用户说"忘掉 X"时的 find-and-remove;新旧记忆冲突时读取端的处理(信现场/更新记忆)
4. **日期绝对化**:"yesterday/Thursday" → 绝对日期的提示词要求与丢失风险
5. **老化与修剪**:上游有没有**主动删除**机制?memoryAge 只提醒不删的确认;官方 cleanupPeriodDays 明确**排除**记忆文件(=永不自动清理?)的证据;与 Codex 30 天未召回淘汰的对照
6. **版本与冲突**:mtime+bytes 409 的适用范围(仅 UI 路径);多写者(主 Agent/提取/dream/UI)同一文件的最后写者胜;有无恢复手段(fileHistory 备份是否覆盖记忆目录)
7. 记忆的**不可变性边界**:哪些东西写后基本不动(reference)vs 持续演化(project)——类型系统如何表达

## S6 读取路径(v1 覆盖召回层,补注入细节与边界)

上游文件:`attachments.ts`、`memdir.ts`、官方文档

要回答的问题:
1. 启动注入:MEMORY.md 进系统提示区还是 user-context(两种模式差异、systemPromptSection 缓存对提示缓存的影响);截断警告文本
2. 按需读:Read 工具读记忆文件的特殊处理(过期提醒、readFileState 记录)
3. 主动召回层完整链路(✅ v1 已答,复核触发时机:每条用户消息?有无 GB 门控)
4. 注入边界:子代理不注入(官方);fork 例外;agent memory 目录的独立注入
5. token 经济:索引注入 + 召回上限(5 个)+ 字节节流的合计预算

## S7 时机总表(v2 新增)

产出:一张"事件 → 时机 → 代码触发点"总表,覆盖:

| 事件 | 时机 |
|---|---|
| 记忆索引注入 | 会话启动(系统提示构建) |
| 主动召回 | 用户消息处理时(触发点待 S6 确认) |
| 后台提取 | 每回合结束(stop-hook,主线程,bare 除外) |
| 提取 turn 节流 | tengu_bramble_lintel(默认 1) |
| dream 检查 | 每回合结束(fire-and-forget,先过 5 道门) |
| dream 实际执行 | 24h + ≥5 会话 + 10min 节流 + 锁全部通过 |
| KAIROS 夜间蒸馏 | KAIROS 模式专属(disk-skill) |
| 手动 /dream | 用户发起,乐观盖章 |
| UI 保存 | 用户操作,版本对校验 |
| 配置生效 | 下一次会话/提示构建 |

每行须附 file:line;表须进报告。

## S8 显式记忆层:CLAUDE.md 与 rules(v2 新增)

上游文件:`src/utils/claudemd.ts`、官方文档

要回答的问题:
1. 层级加载实现:managed/user/project/local 的合并顺序、cwd 与父目录拼接、HTML 注释剥离、claudeMdExcludes
2. `@path` imports:递归深度 4 的实现、相对路径基准、外部导入审批
3. `.claude/rules/` 的 paths frontmatter 条件加载实现;`~/.claude/rules/` 全局规则
4. AGENTS.md 回退条件与 /config 开关
5. `/init`、`/memory`、`/doctor prompt-audit` 命令的实现位置与行为
6. 显式层与自动层的**写入分工路由**(与 S1.3 呼应)

## S9 团队记忆与代理记忆(v2 新增)

上游文件:`src/memdir/teamMemPaths.ts`(292 行)、`teamMemPrompts.ts`、memdir KAIROS 分支

要回答的问题:
1. TEAMMEM:团队目录位置与共享方式、private/team scope 判定(每类型内嵌 scope 指引)、两份 MEMORY.md 的注入方式、敏感数据禁入团队(提示词)、同步机制(是否只靠文件系统)
2. agent memory:per-agent 记忆目录(attachments.ts:2336-2343 引用)的定义、注入、与 auto memory 的关系
3. KAIROS:日志式追加 + 夜间蒸馏模式的完整机制、与索引模式的时机差异、为何与 TEAMMEM 互斥

## S10 配置与开关全景(v2 新增)

上游文件:`memdir/paths.ts`、`autoDream/config.ts`、settings、官方文档

要回答的问题:
1. 开关矩阵:autoMemoryEnabled(本地默认开/自托管默认关的证据)、CLAUDE_CODE_DISABLE_AUTO_MEMORY、autoMemoryDirectory、remote 模式差异、isExtractModeActive
2. GrowthBook flag 清单:tengu_onyx_plover(dream 参数/enabled)、tengu_bramble_lintel(提取节流)、tengu_moth_copse(skipIndex)、tengu_coral_fern(检索章节)、TEAMMEM/KAIROS feature 门——各自控制什么、默认值
3. 配置变更的生效时机

## S11 测试与质量保障(v2 新增,衔接"如何测试记忆效果"之问)

上游文件:相关 `*.test.ts`(extractMemories/autoDream/DreamTask/memoryScan 等)、遥测调用点、官方文档

要回答的问题:
1. 仓库内单测清单:每个记忆相关测试文件测的是什么层(机制正确性 vs 记忆质量),断言方式,真实 FS 还是 mock
2. 内部评测证据:memory-prompt-iteration.eval.ts 注释成绩单(H1/H5/H6 各案例)、branch-pollution #22856;评测→提示词改动→再评测的迭代闭环如何从注释还原
3. 遥测事件全集与各自度量:tengu_memdir_loaded / tengu_auto_dream_fired/completed/failed / tengu_extract_memories_skipped_direct_write / tengu_auto_mem_tool_denied / memoryShapeTelemetry(召回形状:selected/available)——这些就是"生产端记忆质量观测"
4. 官方口径:公开文档不发布记忆评测;质量 = 场景评测(内部)+ 遥测(线上)双轨
5. 对本仓的启示:可落地的三层测试方案(机制单测已有 / 提示词场景评测缺失 / 遥测缺失)各对应上游什么实践

## S12 移植保真对照 v2(原 S5 扩充)

方法不变(三栏表:上游/本仓/一致|有意分叉|意外分歧|未移植),在 v1 的 18 项之上扩充:
- S0 路径解析对照(canonical git root、autoMemoryDirectory 设置——本仓已有对应?)
- S5 更新机制对照(本仓有无 modified 盖章、矛盾消解、索引重写提示)
- S8 显式层对照(本仓 ProjectInstructions = NEXUS.md/AGENTS.md/CLAUDE.md 的层级/imports 差距)
- S11 测试对照(本仓记忆测试 vs 上游测试层)
- 缺口 backlog 排序:召回层、老化提醒、DreamTask UI、/memory 命令、modified 盖章、场景评测、遥测

## 非目标

- 不评审或修改两侧代码;不做修复(分歧表仅供后续修复批次立项)
- 不覆盖记忆之外子系统,除非探索中直接发现影响记忆链路的证据(记入报告"边界外发现")

## 产物与验收

- 产物:`docs/报告-cc-haha记忆机制.md` 续写为 v2(或另出 v2 文件)——含全生命周期 mermaid 图、S7 时机总表、扩充版对照表
- 验收:每个切片问题逐项标记"已答(证据)/未答(原因)";所有断言带 file:line;与上游不一致处成对呈现;报告头部记录基准 commit 与日期
- 复现:任何结论可由 `D:\claude code` 工作树直接复核

## 状态

- v1(2026-10-02):旧 S1-S5 已完成,18 项对照表见报告
- v2(2026-10-02 计划更新):新增 S0/S5(更新演化)/S7(时机总表)/S8(显式层)/S9(团队与代理记忆)/S10(配置)/S11(测试)/S12 扩充
- **v2 已执行完毕(2026-10-02)**:S0-S12 全部落档,报告已更新为 v2 全景版(全生命周期图 + S7 时机总表 14 项 + 对照表扩充至 30 项 + 4 项未答均为上游 stub/文档分歧类)。关键新发现:上游 modified 盖章不存在、imports 深度为 5 非官方文档的 4、上游仓库本身零记忆质量测试、提取与 dream 在上游无互斥而本仓串行更稳
