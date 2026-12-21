# 契约：nexus 长期记忆对齐 Claude 官方（批次 CM-2）

- 依据：《报告-nexus长期记忆机制.md》（证据蓝本）
- 原则：叠加式改造。保留现有存储结构（`paths.ts`）、MemoryFileService API、MemorySettings UI、cc-haha 语义测试基线、Codex 整合层（summary + dream git 基线）；ContextCompactor 压缩算法与会话持久化不动。
- 范围：**仅 B 面（Claude Code auto memory）深化**。A 面（应用级 Topics）、C 面（memory tool API 六命令）、D 面（服务端 store 版本化）本次不做，仅在报告中列为对照缺口。
- 分支命名建议：`feat/memory-claude-alignment`。

## 批次总览

| 批次 | 主题 | 主要文件 | 状态 |
|---|---|---|---|
| CM-2.1 | 压缩后 stale 防护 | `AgentEngine.ts` | ✅ |
| CM-2.2 | 文件大小上限对齐 | `instructionFiles.ts`（新）、`ProjectInstructions.ts` | ✅ |
| CM-2.3 | CLAUDE.md 体系深化 | `InstructionResolver.ts`（新）、`ProjectInstructions.ts` | ✅ |
| CM-2.4 | rules 机制 + settings 接线 | `InstructionResolver.ts`、`paths.ts`、`MemoryManager.ts`、`MemoryFileService.ts`、`AgentEngine.ts`、`host/entry.ts` | ✅ |

---

## CM-2.1 压缩后 stale 防护（对齐 Claude Code v2.1.311）

- 问题：`refreshSystemPrompt()` 在 turn 开始（压缩**之前**）构建 system prompt（含 MEMORY.md / 指令快照）；压缩重写历史后，模型可能看到陈旧快照。
- 改造：`AgentEngine.runTurn` 中，两段式压缩（microcompact + macro-compact）后，若本 turn 发生过压缩（`compactedThisTurn`），追加 `this.memoryManager.invalidateCache()` + `await this.refreshSystemPrompt()`。第二次调用幂等，受 `mtime:size` promptCache 保护，文件无变化时近乎零成本。
- 无压缩时不额外刷新（零回归）。

## CM-2.2 文件大小上限对齐

- 新模块 `src/main/agent/memory/instructionFiles.ts`：抽出候选文件名、注入上限与有界读取（消除 `ProjectInstructions` ↔ `InstructionResolver` 的循环依赖）。
- 常量：
  - `MAX_INSTRUCTION_BYTES = 32_768`（注入侧上限，nexus 自有、比官方更严，保持不变）。
  - `MAX_CLAUDE_MD_BYTES = 4 MiB`（原始文件上限，官方值；超出则只读前 4 MiB + 告警/标记）。
  - `MAX_ONDEMAND_FILE_CHARS = 40_000` / `MAX_ONDEMAND_FILE_CHARS_LARGE = 200_000`（按需文件上限，官方值；由 `AgentEngine` 依 `contextWindowTokens ≥ 1M` 选择后者）。
- `readInstructionFileBounded()`：先 `stat` 判大小，超 4 MiB 用 `openSync/readSync` 只读前 4 MiB，避免全量读入畸形大文件。
- `truncateToUtf8Bytes()` / `truncateToCodePoints()`：按字节/码点安全截断，不切碎多字节字符或代理对。
- 注入上限与文件上限**语义分离**：文件上限防畸形读入，注入上限按**真实字节**防 prompt 体积失控。

## CM-2.3 CLAUDE.md 体系深化

- 新模块 `src/main/agent/memory/InstructionResolver.ts`：
  - **层级**（高→低）：managed（`NEXUS_MANAGED_INSTRUCTIONS`，缺省跳过）→ user（`~/.nexus`）→ project（workspaceRoot **向上递归到仓库根** `canonicalGitRoot`）→ local（`<base>.local.md`）。每层按 `NEXUS.md > AGENTS.md > CLAUDE.md` 取首个命中。
  - **`@path/to/import`**：`expandImports()` 递归展开，深度上限 `MAX_IMPORT_DEPTH = 4`（官方文档值；cc-haha 源码实为 5，见《报告-cc-haha记忆机制.md》），环检测（realpath 路径链）+ **全局去重**（跨分支/跨顶层文件，菱形依赖只展开一次），相对/绝对/`~/` 路径解析，**代码围栏内的 `@path` 原样保留**，单次展开的字节预算 `MAX_CLAUDE_MD_BYTES`。
  - **安全边界**：层级文件与 `@import` 目标经 realpath 校验，必须落在允许根（workspaceRoot / configDir / managedDir）内；越界导入记为注释标记而非注入内容（符号链接逃逸同样被拦）。
  - **`claudeMdExcludes`**：`globToRegExp()` 实现 `*`/`**`/`?` 最小子集（连续 `**` 折叠、`**/` 为「任意层级(可空)」、其余元字符转义、编译缓存），仅匹配**绝对路径**，managed 层不可排除。来源：`NEXUS_CLAUDE_MD_EXCLUDES`（逗号/换行分隔）或 options。
- `ProjectInstructions` 改为委托 `InstructionResolver`；单一 project 文件时输出形态与旧版一致（保持既有断言与 `subagentContextSections` 语义）。`AgentEngine` 注入点不变。
- 常量与有界读取从 `ProjectInstructions` 再导出，维持既有导入路径。

## CM-2.4 rules 机制 + settings 接线

- **rules 等价物**（`.claude/rules/` 的 nexus 版）：`.nexus/instructions/*.md`（项目级）+ `~/.nexus/instructions/*.md`（用户级），自动并入指令段，按文件名字典序加载。可选 YAML frontmatter：`description` 被提取（供展示/排序）；`globs` 目前仅被**剥离**、尚未用于作用域过滤（后续可扩展）。避开已被权限 JSONL 占用的 `.nexus/rules/`。
- **settings 接线**：新增 `buildMemoryDirectorySources(autoMemoryDirectory)`（`paths.ts`），把 nexus 配置映射到分层 `MemoryDirectorySources`；`MemoryManagerOptions` / `MemoryFileServiceOptions` 新增 `sources` 并转发到 `resolveMemoryDirectoryOverride`；`AgentEngine` 与 `host/entry.ts` 传入。nexus 目前只有单一 `agent-config.json`，故仅 **policy 层**有值；flag/local/user 为未来分层设置预留（脚手架已可达、有测试覆盖，不再是死代码）。
- **system prompt 健壮性**：`refreshSystemPrompt()` 收敛为唯一一条 system（过滤历史中的重复/非首位 system）；刷新时机移到 `setConversationHistory` 之后，避免带 system 的 `initialMessages` 覆盖刚构建的 prompt。

---

## 验收标准

1. `bun test tests/` 全绿（含新增/扩展套件）；`npm run typecheck` 双端 0 错；`npm run test:vitest` DOM 全绿。
2. 压缩后 stale：e2e 断言「压缩后 system prompt 反映磁盘最新记忆，而非压缩前快照」；并断言无压缩时不额外刷新。
3. `@import` 递归 ≤4 跳、环安全；`claudeMdExcludes` 生效；层级顺序（managed→user→project→local→rules）可测。
4. 大小上限：4 MiB 原始上限与 40k 按需上限有测试。
5. settings 接线：`buildMemoryDirectorySources` → `MemoryManager.getMemoryDir()` 生效，policy 层优先。
6. 收尾产物：本契约 + 报告 + `进度.md` 追记。

## 测试矩阵

| 套件 | 覆盖 |
|---|---|
| `tests/agent_memory_e2e.test.ts`（扩） | 压缩后 stale 双用例（刷新 / 不刷新）、caller system 被替换为最新 prompt |
| `tests/project_instructions.test.ts`（扩） | 4 MiB 上限、32KB 注入截断（含 CJK 字节安全）、NEXUS_CONFIG_DIR 隔离 |
| `tests/instruction_resolver.test.ts`（新） | glob 子集（含 `**/` 语义与 `**` 折叠）、层级顺序、向上递归、import 4 跳、环检测、越界拒绝、菱形去重、excludes、按需上限、rules 加载（项目/用户）+ 畸形 frontmatter |
| `tests/memory_paths.test.ts`（扩） | `buildMemoryDirectorySources` + MemoryManager 接线 |

## 独立审查与整改（2026-11-07）

3 个对抗式审查子代理（解析逻辑 / 引擎接线 / 上限与文档保真）独立取证，确认 2 项 P1 + 一批 P2，已全部整改：

| 严重度 | 发现 | 整改 |
|---|---|---|
| P1 | `projectDirChain` 用未 realpath 的 workspace 与已 realpath 的 root 做字符串比较 → 大小写/符号链接不一致时静默丢层 | 两侧统一 realpath + `normalizeCanonicalPath` 比较；root 非祖先时只取 workspace，不向无关祖先扩张 |
| P1 | `@import` 无边界：`@/etc/passwd`、`@~/.ssh/id_rsa`、`@../../x`、符号链接文件均可读入 system prompt | 层级文件与 import 目标经 realpath 校验，必须落在允许根内；越界记为标记不注入 |
| P2 | 32KB 注入上限按字节判、按字符切（CJK 可超 3–4 倍且切碎字符） | 新增 `truncateToUtf8Bytes` 按真实字节安全截断 |
| P2 | glob `**`→`.*` 重复导致 ReDoS；`a/**/b` 误匹配 `a/xb` | 连续 `**` 折叠；`**/` 改为 `(?:.*/)?`；编译结果缓存 |
| P2 | excludes 误匹配相对路径；managed 层被错误排除 | 仅匹配绝对路径；managed 不参与排除 |
| P2 | rules frontmatter：未闭合 `---` 泄漏、空 description 吞下一行、纯 frontmatter 产生空条目 | 三处解析健壮化 |
| P2 | 菱形 `@import` 重复展开（内容重复 + 预算重复扣减） | 全局 `expanded` 集合去重 |
| P2 | `MAX_ONDEMAND_FILE_CHARS_LARGE`/`largeContext` 定义但未接线 | `AgentEngine` 依 `contextWindowTokens ≥ 1M` 传入 |
| P2 | `@import` 源超 4 MiB 无告警 | `expandImports` 追加 oversize 标记 |
| P2 | `refreshSystemPrompt` 用 index-0 单点判断，system 非首位时产生重复 system；刷新早于 `setConversationHistory` 导致带 system 的 initialMessages 覆盖新 prompt | 收敛为唯一 system；刷新移到 `setConversationHistory` 之后 |

**已知保留项（未改，记录在案）**：mid-turn / 溢出重试 / 手动 `/compact` 三条压缩路径不触发重刷（CM-2.1 只覆盖预查询两段压缩）——这三条不会让模型看到"早于本回合"的陈旧 prompt，且下一回合的刷新会自愈；`config.validate` 对记忆目录实为空校验（既有，非本次回归）；`parseRuleFrontmatter` 的 `globs` 仅剥离未用于作用域过滤。

## 对比审查（vs cc-haha 源码 / 官方文档，2026-11-07）

第二轮：3 个对比审查子代理，分别对 cc-haha 源码（`D:\claude code`）的指令体系与记忆子系统、以及官方文档语义逐点比对。**主链路判定一致**（截断算法 200/25,000、`canonicalGitRoot` worktree 归一、`getAutoMemPath` 优先级与 projectSettings 排除、桌面写 API 512KB/500、抽取/dream 门控参数与提示词逐字、`memoryPromptSections` 字节级相同）。确认偏差与处置：

| 判定 | 项 | 处置 |
|---|---|---|
| 确认偏差（已修） | `@import` 会展开 fenced code block 内独占行的 `@path`（cc-haha 跳过 code token） | 新增围栏状态机，围栏内 `@path` 原样保留 |
| 确认偏差（已修） | 跨顶层文件的 `@import` 去重缺失（cc-haha 全局 `processedPaths`） | `expanded` 提升为 `resolve()` 级共享集合 |
| 确认偏差（已修） | excludes 不作用于被 import 的文件与 rules 文件（cc-haha 在 `processMemoryFile` 内检查） | 传入 `excludePatterns`，import 与 rules 均过滤 |
| 确认偏差（已修） | CM-2.1 只覆盖预查询压缩；cc-haha 用集中式 `postCompactCleanup` 覆盖 `/compact`/auto/`/clear` 全部入口 | slash 处理分支补 `invalidateCache()+refreshSystemPrompt()` |
| 有意分歧（保留） | 候选文件**单选**取代 cc-haha 的同目录 union（`AGENTS.md` 存在即不再读 `CLAUDE.md`）；project 递归以 git 根为界（cc-haha 至 fs 根）；local 仅最内层 | 更保守/更窄，文档标注 |
| 有意分歧（保留） | `@import` 仅整行匹配（cc-haha 支持行内）；外部导入 fail-closed 无审批（cc-haha 有持久审批弹窗与 `--add-dir`） | 保守取舍（无审批通道），文档标注 |
| 有意分歧（保留） | `NEXUS_MEMORY_DIR` 不展开 `~`（`autoMemoryDirectory` 展开） | 既有行为（有测试固化），文档标注 |
| 未实现（记录） | rules 的 frontmatter `paths`/`globs` 未用于作用域过滤（cc-haha 按目标文件路径延迟注入） | 属功能扩展而非缺陷，后续可做 |
| 未实现（记录） | 非桌面默认抽取路径无 `hasMemoryWritesSince` 互斥守卫（cc-haha 有） | 既有设计差异（regex/LLM 单次抽取），非 CM-2 范围 |
| 未实现（记录） | `/memory` 只读（cc-haha 可外部编辑器编辑）；无 >40k 大记忆文件告警 | 编辑能力已由桌面 `MemorySettings` 提供 |

据此，`报告-nexus长期记忆机制.md` §5 对照表的判定已从「本次补齐」改为如实的**「部分补齐」**（标注每项的覆盖边界）。

## 风险与回退

- **行为变化（单层→多层注入）**：靠「层级缺失回退」保证零破坏；单一 project 文件输出形态不变。异常可置空 `NEXUS_MANAGED_INSTRUCTIONS` 或移除 `.nexus/instructions/` 立即回退。
- **prompt 体积增长**：所有新注入受注入侧 32KB（真实字节）上限约束，超限截断 + warning。
- **4 MiB / 40k 与 32KB 冲突**：注入上限与文件上限分离（契约明确两者语义）。
- **import 边界**：越界导入被拒绝（记标记），与官方"外部导入需审批"的差异在于 nexus 无审批通道，采用 fail-closed。
- **glob 自建**：限定 `*`/`**`/`?` 子集，单测固化边界，不引入复杂正则。
- **settings 优先级**：`policySettings` 优先于 `customDir`；生产环境两者不同时设置，无实际影响。
- **user 层读取**：默认读 `~/.nexus`（`NEXUS_CONFIG_DIR` 可覆盖）；测试需隔离该目录以保证确定性。

## 不做（本次范围外）

- A 面：应用级记忆 / Topics 分类条目。
- C 面：memory tool API 六命令（view/create/str_replace/insert/delete/rename）。
- D 面：服务端 memory store 版本化 / 审计。
- Codex 整合层（summary + dream git 基线）已由 CM-1 落地，本批次不改其调度模型。
