# 报告:cc-haha 长期记忆机制全景探索(v2)

- 基准:`D:\claude code`(github.com/NanmiCoder/cc-haha)@ `0676c194`,与 docs/agent-host 参考基准同一提交
- 探索日期:2026-10-02(v1 同日;v2 按《计划-cc-haha机制探索.md》v2 全景版执行)
- 方法:只读源码探索(4 路并行取证 + 主线复核),所有断言附 file:line(相对 `D:\claude code`);对照侧为 `D:\Agent` 未提交实现
- 行号为该提交工作树行号,可直接复核

## 0. 全生命周期全景图

```mermaid
flowchart TB
    subgraph write["写入(4 条路径)"]
        w1["A·主 Agent 手写<br/>会话中,普通 Write/Edit<br/>两步协议(主题文件+索引行)"]
        w2["B·后台提取 fork<br/>每回合结束 stop-hook<br/>maxTurns=5,游标增量"]
        w3["C·AutoDream 整理<br/>24h+≥5会话+锁<br/>四阶段:定向→收集→合并→修剪"]
        w4["D·设置页 UI<br/>HTTP API,版本对 409<br/>temp+rename 原子写"]
    end
    subgraph store["存储与数据模型"]
        s1["~/.claude/projects/<sanitize(git-root)>/memory/<br>MEMORY.md 索引(模型维护,≤200行/25KB)<br>主题文件(frontmatter: name/description/type)"]
    end
    subgraph evolve["更新与演化(全提示词层,无代码强制)"]
        e1["update-first 去重 / 矛盾消解<br/>日期绝对化 / 索引行修剪<br/>永不自动删除文件"]
    end
    subgraph read["读取(3 条路径)"]
        r1["启动注入<br/>MEMORY.md 截断进系统提示"]
        r2["按需读<br/>Read 工具 + 过期提醒"]
        r3["主动召回<br/>每回合预取,Sonnet 选≤5<br/>(tengu_moth_copse 开启时替代索引)"]
    end
    w1 & w2 & w3 & w4 --> s1 --> evolve --> read
```

**核心结论(先读这个)**:整个机制是"**模型维护、代码监护**"——四条写入路径全部由模型用普通文件工具执行,代码只做三件事:路径解析与边界(paths.ts)、容量截断(memdir.ts)、触发时机与互斥(stopHooks/锁/游标)。更新、去重、矛盾消解、索引维护**全部是提示词层约定,没有任何代码强制**。质量保障不在仓库测试里(上游仓库也没有记忆质量测试),而在内部评测 + 约 20 个遥测事件里。

---

## S0 数据模型与路径解析(v2 新增)

**Q1 路径解析链 — 已答**(paths.ts:223-235):优先级从高到低:
1. **env 覆盖 `CLAUDE_COWORK_MEMORY_PATH_OVERRIDE`**(paths.ts:161-166;程序化设置,不做 ~ 展开)——注意:不存在 `CLAUDE_CODE_AUTO_MEMORY_DIR` 这个名字
2. **settings `autoMemoryDirectory`**(paths.ts:179-186):只读可信来源 `policy > flag > local > user`,**故意排除 projectSettings**——防止恶意仓库把它指到 `~/.ssh` 借文件系统豁免获得静默写权限(paths.ts:168-178 注释);支持 `~/` 展开,但裸 `~`、`~/..` 被拒(否则 `isAutoMemPath` 会匹配整个 $HOME,paths.ts:117-133)
3. **默认** `join(getMemoryBaseDir(),'projects',sanitizePath(getAutoMemBase()),'memory')+sep`(paths.ts:229-232)

项目键 = `sanitizePath(findCanonicalGitRoot(projectRoot) ?? projectRoot)`:**纯路径 slug,不是哈希**;非字母数字全替换为 `-`,超 200 字符截断并追加 base36 哈希后缀(sessionStoragePortable.ts:293,311-319)。**worktree 共享**:读 worktree 的 `.git` 文件 → `gitdir:` → `commondir`,带安全校验(worktreeGitDir 必须是 `<commonDir>/worktrees/` 直接子级且指回),所有 worktree 归一到主仓库根(paths.ts:199-201,git.ts:123-195)。

**尾分隔符契约**:覆盖值与默认值都恰好一个尾 `sep` + NFC 规范化(paths.ts:136-149)——这让 `isAutoMemPath` 的前缀匹配对 `/foo/memory-evil` 这类兄弟目录免疫。

**Q2 isAutoMemPath 语义 — 已答**(paths.ts:274-278):词法 `normalize()` + `startsWith`,**不解析符号链接**;真包含校验只在团队目录写路径做(teamMemPaths.ts:109-256)。env 覆盖时,匹配为真**不代表**有写豁免(filesystem.ts:1595 以 `!hasAutoMemPathOverride()` 为门)。

**Q3 启用门 — 已答**(paths.ts:30-77):`CLAUDE_CODE_DISABLE_AUTO_MEMORY` 真值→关;显式假值(`0`/`false`)→开;`CLAUDE_CODE_SIMPLE`(--bare)→关;`CLAUDE_CODE_REMOTE` 无 `CLAUDE_CODE_REMOTE_MEMORY_DIR`→关;settings 定义则从之;**默认开**。`isExtractModeActive()`:需 GB `tengu_passport_quail`(**默认 false**)再叠加"交互式 或 tengu_slate_thimble"。

**Q4 上限清单 — 已答**:

| 上限 | 值 | 定义点 | 语义 |
|---|---|---|---|
| MEMORY.md 注入 | 200 行 / 25KB | memdir.ts:35-38 | 读时截断+具名警告 |
| 文件列举 | 200 个 | memoryScan.ts:21 | 仅清单/manifest,**不限写** |
| frontmatter 扫描 | 30 行 | memoryScan.ts:22 | 只读文件头 |
| REST API 单文件 | 512KiB | server/api/memory.ts:43 | 读+写双向 |
| REST API 文件数 | 500 | server/api/memory.ts:44 | 列举上限 |
| 单个浮现记忆 | 200 行 / 4KB | attachments.ts:267,275 | 召回注入截断 |
| 会话浮现总预算 | 60KiB | attachments.ts:277-287 | 超停预取,压缩后自然重置 |
| 每回合浮现 | 5 个 | attachments.ts:2364 | 硬切 |
| 提取回合 | 5 轮 | extractMemories.ts:426 | fork 上限 |
| dream 调度 | 24h/5 会话/10min | autoDream.ts:56,63-66 | 见 S3 |

**Q5 modified 盖章 — 已答(否定,修正 v1 报告与官方文档)**:全库 grep 确认**本提交不存在任何 ISO 8601 `modified` frontmatter 盖章代码**;时间戳全部 mtime 派生(manifest 行 memoryScan.ts:88、API `updatedAt` memory.ts:201)。官方文档的说法在 cc-haha 此提交未复刻(或为真实产品特性)。

**Q6 memoize 生效时机 — 已答**:`getAutoMemPath` 仅按 projectRoot 记忆化,**生产代码从不清缓存**(paths.ts:216-235 注释)——目录类配置变更需重启进程;开关类(`/config` 内部写后 `resetSettingsCache`,settings.ts:525)即时生效。

## S1 写入路径 A:主 Agent 手写(v1 部分,补齐)

- **怎么写**:系统提示的两步协议(主题文件带 frontmatter → MEMORY.md 一行指针 ≤150 字符,memdir.ts:218-234);"目录已存在,直接用 Write 写,别 mkdir/ls"(memdir.ts:116-119,harness 用 `ensureMemoryDirExists` 保证,memdir.ts:129-147)。
- **时机**:纯提示词判据——"用户明确让记住→立即存;让忘掉→找到并删"(memdir.ts:243);"not every session" 无代码闸,由四类型 when_to_save + 反面清单约束(见 v1 提示词章节)。
- **分工路由**:提示词层——"remember X"→auto memory;"加到 CLAUDE.md"→显式层;无代码路由。
- **"Saved N memories" 消息**:createMemorySavedMessage(messages.ts:4674-4685);调用方仅两处——提取完成后(extractMemories.ts:490-496,**writtenPaths 先剔除 MEMORY.md**,463-467:"索引更新是机械动作,用户可见的'记忆'是主题文件本身")与 dream 完成后(autoDream.ts:244-248,verb='Improved')。**召回层不调用它**——召回渲染为 attachment("Recalled N memories",AttachmentMessage.tsx:178)。

## S2 写入路径 B:提取 fork(v1 已答,补 fork 机制本体)

**"完美 fork"的实现**(forkedAgent.ts):
- 初始消息 = 父对话**原样前缀** + 新提示(forkedAgent.ts:539);不 filterIncompleteToolCalls,悬空 tool_use 由 claude.ts 的 `ensureToolResultPairing` 修复以保前缀一致(535-538 注释)
- **缓存键 = 系统提示 + 工具表 + 模型 + 消息前缀 + thinking 配置**(forkedAgent.ts:47-49);因此**fork 不裁剪工具表**,限制全部走 `canUseTool` 逐次拦截(extractMemories.ts:174-182 注释)——这就是 v1 说的"白名单重建 vs canUseTool"分叉的上游理由
- `skipTranscript:true` = 不建 agentId、不写任何 sidechain 转录(forkedAgent.ts:543-556),防与主线程转录竞态(extractMemories.ts:421-423)
- 返回 `{messages, totalUsage}`;fire-and-forget fork 另传 `skipCacheWrite` 不污染缓存(110-112)

**初始化与排空**:交互式在**首次用户提交**后启动(REPL.tsx:3912-3916 `submitCount===1` → startBackgroundHousekeeping);headless 在非 bare 启动(main.tsx:2889-2892)。`-p`/SDK:响应刷到 stdout 后、`gracefulShutdownSync` 前 `drainPendingExtraction()`(60s 上限竞速,print.ts:984-995)——只延迟进程退出,不增加用户可见延迟。

## S3 写入路径 C:AutoDream(v1 已答,补 DreamTask 与手动 /dream)

- **DreamTask 生命周期**(DreamTask.ts):register(stash priorMtime 供 kill 回滚,:40-41)→ addTurn(去重路径、纯空转跳过、首触文件翻 phase、只留最近 30 轮)→ complete/fail;**kill**:仅 running 时,abort fork + 置 killed + `rollbackConsolidationLock(priorMtime)`(:151-183);autoDream 侧看到 signal.aborted 直接 return 不二次回滚(autoDream.ts:258-265)。UI(DreamDetailDialog):标题"Memory consolidation"、状态行、最近 6 轮文本(更早折叠、纯工具轮丢弃)、**运行中按 x 即 kill**。
- **手动 /dream**:**技能文件是生成 stub**(skills/bundled/dream.ts:1-35,ant-internal feature 门);差异在调用点有据:autoDream.ts:213-218——"工具约束写在 extra 而不是共享提示词体,**手动 /dream 在主循环以正常权限运行**,写死会误导";consolidationLock.ts:126-140——`recordConsolidation()` 在**提示构建时乐观盖章**,无完成回调。
- **三写者并发(重要发现)**:stopHooks **同一遍里并发发射**提取与 dream(两个都是 void,stopHooks.ts:178-184),二者之间**无互斥**——dream 锁只排除其他 dream;FileWrite/FileEdit 工具无任何队列。跨写者冲突事实上是 last-writer-wins,上游接受此缺口(UI 的 409 与原子 rename 是仅有缓解)。

## S4 写入路径 D:设置页 UI(v1 已答,补草稿状态机)

- **draft 状态机**(memoryStore.ts):打开文件→draft=内容(:141-146);刷新列表→所选文件仍在则保留草稿(:115-122);**保存失败(含 409)→草稿保留**只置 error(:198-202);成功→更新版本字段、保留草稿、重拉列表(:186-196);换项目/打开别的文件→草稿丢弃(:93-107)。单调请求计数器防旧响应回写(:9-18)。
- **Ctrl/Cmd+S** 在页面层(MemorySettings.tsx:169-178);脏确认(confirm 对话框)挡住刷新/切项目/开文件/预览链接四处导航(:126-155);Cancel/Revert 恢复原文。
- **MEMORY.md 在 UI 中是普通可编辑文件**:列举含它(isIndex 标记+置顶,memory.ts:204-214),PUT 无特殊校验;`.consolidate-lock` 被点文件跳过自然排除(:170)。

## S5 更新与演化机制(v2 新增,重点)

**Q1 update-first 去重 — 已答:纯提示词,无代码强制**。系统提示与提取提示都有"先查清单,能更新别新建"(memdir.ts:216,233;prompts.ts:30-32,65,81);唯一机械辅助是 manifest 预注入(可见性,非强制)。`createAutoMemCanUseTool` 只管路径与只读,从不查重。

**Q2 frontmatter 同步 — 已答:仅系统提示层**("Keep name/description/type up-to-date",memdir.ts:213/230);**提取提示词反而没有这条**(prompts.ts:63-65 只有组织/更新/去重)——依赖 fork 继承父系统提示。无任何代码改写 frontmatter。

**Q3 索引维护 — 已答:模型维护,代码不可重建**。截断是**读时**的(memdir.ts:57-103),超限把具名警告注入系统提示**让主 Agent 重写索引**;dream 阶段 4 有并行长期指令(删过期指针/降级超长行/补新指针,consolidationPrompt.ts:53-61)。**没有代码能从主题文件重建 MEMORY.md**(memoryScan 甚至把它排除在扫描外,memoryScan.ts:42)。两种例外态:KAIROS 模式下索引显式是"夜间蒸馏产物、勿直接编辑"(memdir.ts:348,363);`tengu_moth_copse` 开启时**索引彻底不再注入,由召回预取取代**(claudemd.ts:1142-1151)——索引与召回是同一职能的两代实现。

**Q4 矛盾消解 — 已答:三层全提示词**。dream 阶段 3"删除被推翻的事实——今天的调查推翻旧记忆就改源头"(:51)、阶段 4"两文件打架修错的那个"(:60);"忘掉 X→找到并删"(memdir.ts:243);读取端 DRIFT_CAVEAT 原文确认(memoryTypes.ts:201-202):"记忆是点时观察……与现状冲突时信现场,并**更新或移除过期记忆而非据其行动**"。代码支撑仅有新鲜度标注(memoryAge + FileRead/attachment 注入)。

**Q5 日期绝对化 — 已答:纯提示词**(memoryTypes.ts:79,152;consolidationPrompt.ts:50),无代码。

**Q6 老化与修剪 — 已答:上游永不自动删除文件**。
- memoryAge 只产提醒文本(memoryAge.ts:6-53)
- `cleanupPeriodDays` 保留清扫**结构性排除**记忆目录:只删顶层 `.jsonl`/`.cast` 与会话目录内指定子目录,注释明说其余不动(cleanup.ts:285-288,303-311);memory/ 下是 .md,永不着染
- dream 的"删除"只有两种:Edit 删**事实**、Edit 删**索引行**——Bash 只读(禁 rm)、Write 只能覆盖不能 unlink(autoDream 全程唯一 unlink 是锁回滚,consolidationLock.ts:89-97)
- **无 Codex 式"30 天未召回淘汰"**:没有任何代码追踪单条记忆的最后召回时间(mtime 只用于排序与新鲜度)
- 推论:上游记忆只增不删(文件级),过期治理完全交给"读取端怀疑 + dream 编辑 + 用户手动"

**Q7 并发与备份 — 已答**:
- UI 进程内每文件队列 + 版本对 409(memory.ts:625-639,289-303)——**看不见 CLI 进程的写者**
- 主 Agent↔提取互斥(hasMemoryWritesSince);提取↔提取 inProgress+pending;dream↔dream 跨进程锁;**提取↔dream 无互斥**(S3)
- **fileHistory 备份覆盖**:主 Agent 写记忆目录**有备份**(FileWriteTool.ts:255-264 任意路径都 track;fileHistory.ts 无 ~/.claude 排除);**fork 写(提取+dream)绕过备份**(fork 上下文 `updateFileHistoryState:()=>{}` 空实现,forkedAgent.ts:447→fileHistory.ts:112-117 提前返回);UI 写同样绕过(服务端只做 temp+rename)

## S6 读取路径(v1 已答召回层,补注入细节)

- **注入位置**:AutoMem/TeamMem 索引作为 getMemoryFiles 的尾部条目进**系统提示构建管线**(claudemd.ts:980-1007),与 CLAUDE.md 同管线但永远不可被 claudeMdExcludes 排除(:540-550)
- **召回触发(修正 v1 推断)**:`findRelevantMemories` 全库唯一调用链 = 每个用户回合一次的**非阻塞预取**(query.ts:308-311),门控是 `isAutoMemoryEnabled() && tengu_moth_copse`(attachments.ts:2495-2500)——**不是** tengu_coral_fern(那只是"Searching past context"提示词章节的开关,memdir.ts:375-378);另跳过单词提示、@-代理提及时改搜代理记忆目录(attachments.ts:2502-2516,2334-2343)
- **tengu_moth_copse 是双刃开关**:同时关索引注入(memdir/claudemd)+ 开召回预取——上游正在试验"索引注入→按需召回"的范式切换
- **token 经济**:索引 ≤25KB + 单文件浮现 4KB×5 + 会话总预算 60KiB

## S7 时机总表(v2 新增)

| # | 事件 | 时机 | 代码触发点 |
|---|---|---|---|
| 1 | CLAUDE.md 层级加载 | 进程启动/会话开始 | claudemd.ts:790-1007 |
| 2 | 子目录 CLAUDE.md/rules 按需加载 | **任何一次成功的文件读取之后** | FileReadTool→attachments.ts:1915-1985 |
| 3 | 记忆索引注入系统提示 | 提示构建(每会话;随 getMemoryFiles) | claudemd.ts:980-1007 |
| 4 | 主动召回预取 | **每个用户回合一次**(回合顶部,非阻塞) | query.ts:308-311;门 attachments.ts:2495 |
| 5 | 提取 fork | **每个完整回合结束**(无工具调用的最终响应) | stopHooks.ts:178;门 paths.ts:69-77 + turn 节流(默认每回合) |
| 6 | dream 门槛检查 | 每回合结束(与 5 同遍,fire-and-forget) | stopHooks.ts:184 |
| 7 | dream 实际执行 | 24h+10min 节流+≥5 会话+锁全过 | autoDream.ts:128-190 |
| 8 | 手动 /dream | 用户发起(KAIROS/KAIROS_DREAM 门);**提示构建时乐观盖章** | skills/bundled/index.ts:27-30;consolidationLock.ts:130-140 |
| 9 | KAIROS 夜间蒸馏 | cron 任务(实现在 ant-internal,本仓库为 stub) | cronTasks.ts:54-56;install.ts 缺失 |
| 10 | 团队记忆同步 | 会话启动拉取 + fs.watch 递归监听增量推 | teamMemorySync/index.ts:151-167;watcher.ts:150-161 |
| 11 | UI 保存 | 用户操作 / Ctrl+S;409 后草稿保留 | MemorySettings.tsx:169-178;memoryStore.ts:198-202 |
| 12 | 后台系统初始化 | 交互式:首次用户提交;headless:非 bare 启动 | REPL.tsx:3912-3916;main.tsx:2889-2892 |
| 13 | -p/SDK 提取排空 | stdout 刷完后、优雅关闭前(60s 上限) | print.ts:984-995 |
| 14 | 配置生效 | 开关类即时;**目录类需重启**(memoize 永不清) | settings.ts:525;paths.ts:216-235 |

## S8 显式记忆层:CLAUDE.md 与 rules(v2 新增)

- **合并顺序**(claudemd.ts:790-1007):Managed(/etc/claude-code/CLAUDE.md + managed rules)→ User(~/.claude/CLAUDE.md + ~/rules)→ Project+Local(cwd 向上收集再**从根到 cwd** 逐层拼接,近 cwd 者后加载=高优先;每层顺序 CLAUDE.md → .claude/CLAUDE.md → .claude/rules/*.md → CLAUDE.local.md)→ AutoMem 索引 → TeamMem 索引
- **HTML 注释剥离**:marked 词法器只剥块级 `<!--`,代码块/行内码保留,未闭合不动(claudemd.ts:292-334)
- **claudeMdExcludes**:picomatch{dot:true};**只有 User/Project/Local 可排除,Managed/AutoMem/TeamMem 永不**(:540-573)
- **@imports**:**深度上限 5(官方文档说 4,代码是 5)**(:537,630);相对基准=包含文件所在目录;循环用 processedPaths 防;**外部导入需一次性审批,User 记忆例外永远允许**(:666-670,798-801,833)
- **rules 条件加载**:`paths:` frontmatter 由 ignore 库匹配;**Project glob 相对 .claude 父目录,Managed/User glob 相对 cwd**(:1354-1397);符号链接支持+环检测(:697-788)
- **AGENTS.md 回退:本树未实现**(仅 /init 提示词提及;getMemoryPath 只返回 CLAUDE.md 族,config.ts:1801-1821)
- **命令**:/init 双版本(旧单发 vs 新 8 阶段交互,init.ts:28-254,新版有"每一行都要过'删掉它会让我犯错吗'的测试");/memory = 重载清单+选择器+$VISUAL 编辑(memory.tsx:86-87);/doctor prompt-audit = doctorContextWarnings(单文件 >40k 字符告警,doctorContextWarnings.ts:43-68);/context = countMemoryFileTokens(analyzeContext.ts:337-378)
- **容量**:40000 字符/文件是**告警阈值非硬限**(:92);官方"4MiB 全量上限"在本树未找到(仅 glob 展开预算 4MiB)

## S9 团队记忆、代理记忆与 KAIROS(v2 新增)

- **团队记忆**:目录 = `<autoMemPath>/team/`(teamMemPaths.ts:84-86);启用 = auto memory + `tengu_herring_clock`;两份索引分别注入(各 200 行/25KB)。**同步不是纯文件系统**:一等 OAuth HTTP API——拉取服务端胜,推送按内容哈希增量 + ETag If-Match 乐观锁 + 412 重试 + 200KB 分批;**删除不传播**(index.ts:14-19);上传前 gitleaks 扫密,命中整个文件跳过只报规则 id(index.ts:567-673,935-944)
- **代理记忆**(agentMemory.ts):每代理类型独立目录(user 级 `<base>/agent-memory/<type>/`,project 级 `.claude/agent-memory/`,local 级 `agent-memory-local/`);与 auto memory 同格式同截断,经 buildMemoryPrompt **内联注入代理系统提示**(loadAgentsDir.ts:518);@-提及时召回只搜该代理目录(隔离)
- **KAIROS**:main.tsx 助手模式门+信任对话框激活;日志式提示**取代**索引式(memdir.ts:432-438):追加写 `logs/YYYY/MM/YYYY-MM-DD.md`、绝不重写、MEMORY.md 是夜间蒸馏的只读索引;路径写成日期模式以保跨午夜提示缓存(:329-334);**autoDream 在 KAIROS 下关闭**(autoDream.ts:96,由 disk-skill dream 接管——该技能在本仓库是 stub);**与 TEAMMEM 互斥**:追加式日志与"双方读写共享索引"的团队同步在范式上不兼容(memdir.ts:427-431)

## S10 配置与开关全景(v2 新增)

**开关矩阵**(默认值):
- `autoMemoryEnabled`:**默认开**(paths.ts:54);env/bare/remote 覆盖在其上;无"本地开/自托管关"的分化(官方文档说法在本树无对应)
- `autoDreamEnabled`:默认关(GB `tengu_onyx_plover` payload `{enabled:true}` 才开)
- 提取:默认关(`tengu_passport_quail` 默认 false + 非交互需 `tengu_slate_thimble`)
- env 全集:`CLAUDE_CODE_DISABLE_AUTO_MEMORY`(总闸)/`CLAUDE_CODE_SIMPLE`/`CLAUDE_CODE_REMOTE`+`CLAUDE_CODE_REMOTE_MEMORY_DIR`/`CLAUDE_COWORK_MEMORY_PATH_OVERRIDE`/`CLAUDE_COWORK_MEMORY_EXTRA_GUIDELINES`(注入额外策略文本,memdir.ts:440-446)/`CLAUDE_CONFIG_DIR`(移整个 base)

**GB flag 清单**(记忆系统):

| flag | 控制 | 默认 |
|---|---|---|
| tengu_passport_quail | 提取总门 | false |
| tengu_slate_thimble | 非交互(-p/SDK)提取 | false |
| tengu_onyx_plover | dream 开关+minHours/minSessions | null(关) |
| tengu_bramble_lintel | 提取每 N 回合节流 | null→1 |
| tengu_moth_copse | **索引↔召回范式切换**(关索引注入/开预取) | false |
| tengu_coral_fern | "Searching past context"提示章节 | false |
| tengu_herring_clock | 团队记忆 | false |
| tengu_paper_halyard | 跳过 Project/Local CLAUDE.md 注入 | false |
| tengu_amber_prism | 拒绝消息附加记忆纠错提示 | false |

编译期 feature() 门:EXTRACT_MEMORIES / TEAMMEM / KAIROS(+KAIROS_BRIEF) / MEMORY_SHAPE_TELEMETRY / NEW_INIT。

## S11 测试与质量观测(v2 新增)

**Q1 仓库单测 — 已答(重要否定性发现)**:extractMemories、autoDream、memdir **全部没有单元测试**(目录里只有实现文件);仅有的记忆相关测试:DreamTask.test.ts(4 例,SDK 任务事件管道,无 FS 无内容断言)、server/__tests__/memory.test.ts(12 例,真实 FS,projects 端点机制)、memorySettings dom 测试。**全部是机制正确性测试,零记忆质量测试**。

**Q2 评测 harness — 已答:仓库内不存在**(*.eval.ts 全库为空)。质量保障双轨:(a) 内部评测(不在仓库)——提示词注释里的成绩单是唯一痕迹(memory-prompt-iteration.eval.ts 2026-03-17;H1 0/2→3/3;标题 A/B 同正文 3/3 vs 0/3;branch-pollution #22856);(b) 生产遥测。

**Q3 遥测事件全集**(生产端质量观测,~20 个):规模(tengu_memdir_loaded:文件数/子目录数/截断态)、关闭原因(tengu_memdir_disabled)、写入量(tengu_extract_memories_extraction:tokens/files_written/**memories_saved**/duration)、主写跳过(skipped_direct_write+message_count)、fork 越权(auto_mem_tool_denied+tool_name)、合账(coalesced)、dream(fired:hours_since/sessions_since;completed:**cache_read/cache_created**/sessions_reviewed;failed)、召回形状(MEMORY_SHAPE_TELEMETRY 门,**空选择也上报——"选择率需要分母,-1 龄区分'跑了没选中'与'没跑'"**,findRelevantMemories.ts:64-71;模块本树为 stub)、CLAUDE.md 写(tengu_write_claudemd)、团队同步全套(pull/push/conflict/secret_skipped/entries_capped)。

**Q4 对本仓的启示**:上游验证分层 = 机制单测(少而准)+ 内部场景评测(提示词改动门禁)+ 遥测(线上质量)。本仓现状:机制单测✅(memory_file_service 等)、场景评测❌、遥测❌——后两者是可立项的缺口。

## S12 移植保真对照 v2(v1 18 项基础上扩充)

新增/修正项:

| # | 机制 | 上游 | 本仓 | 判定 |
|---|---|---|---|---|
| 19 | 项目键 | sanitizePath 纯 slug(≤200+base36 后缀) | ~~SHA-256 前 16 hex~~ **勘误(2026-10-02):agent-host 重构后本仓已改为上游同款 slug**(`paths.ts:130` `sanitizeProjectPath(canonicalGitRoot(...))`,≤200 + base36 溢出后缀;`getProjectHash` 仅存于 legacyMigration 迁移源)。原判定的"哈希防碰撞优势"已不存在,现状 = ✅ 一致,slug 碰撞弱点(`my_project` vs `my\project` 同键)随之继承 | 🔶→✅ 勘误后一致 |
| 20 | settings 目录排除 projectSettings | 是(安全理由:防恶意仓库指向 ~/.ssh) | 本仓 resolver 同样排除 project(IMPLEMENTATION 声明) | ✅ 一致 |
| 21 | modified frontmatter 盖章 | **不存在**(官方文档有说,代码无) | 无 | ✅ 一致(两边都与官方文档不符) |
| 22 | 记忆文件自动删除 | **永不**(cleanup 结构性排除;dream 只 Edit) | 无删除 API/UI | ✅ 一致(与 Codex 的 30 天淘汰形成三方分歧) |
| 23 | 提取↔dream 互斥 | **无**(同遍并发发射,last-writer-wins) | **有**(afterTurn 内 await extract 再 dream,串行) | 🔶 有意分叉,本仓更稳(消除了上游已知缺口) |
| 24 | fork 写的 fileHistory 备份 | 绕过(updateFileHistoryState 空实现) | 绕过(RestrictedMemoryFork 传 undefined) | ✅ 一致 |
| 25 | UI 可编辑 MEMORY.md | 是(isIndex 标记+置顶) | 是 | ✅ 一致 |
| 26 | 409 后草稿保留 | 是(含版本对+请求计数器) | 是 | ✅ 一致 |
| 27 | 显式层 imports/rules/managed/子目录按需 | 全套(claudemd.ts 1479 行) | ProjectInstructions 仅候选文件+.local+32KB,**无 imports/rules/managed/条件加载** | ❌ 未移植(范围外但差距大) |
| 28 | AGENTS.md 回退 | 本树未实现 | 本仓候选第一名(NEXUS.md/AGENTS.md/CLAUDE.md) | 🔶 分叉(本仓反而更贴合官方新行为) |
| 29 | 索引↔召回范式开关 | tengu_moth_copse(试验中) | 无索引注入开关,召回层未移植 | ❌ 未移植 |
| 30 | 记忆质量测试 | 仓库零质量测试;内部 eval+遥测 | 机制单测✅;eval/遥测❌ | 🔶 部分对齐 |

v1 的 1-18 项维持不变(见 v1 章节);#3 的文档措辞问题与 #4 的 60min 抢锁定性修正仍有效。

## 边界外发现

- `getProjectsDir()` 在上游有三处重复定义(paths.ts 内联、sessionStoragePortable.ts:325、server/api/memory.ts:427)——上游自身的代码卫生问题
- 团队记忆推送的服务端条目上限是运行时发现的(entries_capped 遥测+dropped_count),非静态契约
- fork 的 `contentReplacementState` 特意**克隆而非新建**——新状态会做出分歧的替换决策导致缓存 miss(forkedAgent.ts:403-418),本仓 fork 若未来上提示缓存需注意同类细节

## 未答项

- 手动 /dream 技能与 KAIROS 夜间蒸馏的**实现体**:本仓库均为生成 stub(ant-internal feature 门),只能从调用点注释与 docs 还原契约
- memoryShapeTelemetry 的字段结构:模块为 stub(调用点语义已知:选择率需要分母)
- 官方文档"4MiB CLAUDE.md 上限":本树未找到对应实现
- 真实 Claude Code 产品是否真有 modified 盖章:cc-haha 未复刻,无法从本仓库判定
