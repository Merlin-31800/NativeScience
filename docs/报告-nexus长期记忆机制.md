# 报告：nexus 长期记忆机制调研（Claude 官方对齐蓝本）

- 调研日期：2026-11-07
- 对象：Anthropic / Claude 官方长期记忆体系（产品 + API + Claude Code）
- 方法：一手来源直抓核验（官方文档 / 发布公告 / release notes / changelog）+ 本仓记忆模块现状对照
- 用途：为 nexus-agent 记忆优化提供对齐蓝本，配套《契约-nexus长期记忆对齐Claude官方.md》
- 关联：《报告-cc-haha记忆机制.md》（B 面源码级取证）、《报告-Codex长期记忆机制.md》（整合层蓝本）

## 0. TL;DR

Claude 的「长期记忆」不是单一功能，而是 **5 个互相独立的产品面**，各有不同存储模型、开关与 API。本仓（nexus）当前实现主要对齐 **B 面（Claude Code auto memory）**，并叠加 Codex 的整合层（有界摘要 + dream git 基线）。A/C/D 三面在本仓无对应实现，仅作为对照缺口记录。

| # | 产品面 | 存储形态 | 面向谁 | 状态 |
|---|---|---|---|---|
| A | Claude 应用记忆（claude.ai / 桌面 / 移动） | 服务端 "Topics" 分类条目 | 终端用户 | 已 GA |
| B | Claude Code **auto memory** | 本地 `~/.claude/projects/<project>/memory/` + `MEMORY.md` | 开发者（CLI） | 已 GA，默认开 |
| C | API **memory tool** `memory_20250818` | 客户端自管存储 | API 开发者 | stable |
| D | **Managed Agents memory store** `agent-memory-2026-07-22` | 服务端 memory store，挂载 `/mnt/memory/` | 企业/托管代理 | public beta |
| E | **Agent SDK** memory | 继承 `.claude/` 与 `~/.claude/` | SDK 开发者 | 随 Claude Code |

## 1. A 面：Claude 应用记忆（个人记忆 + 项目记忆）

一手来源（已直接抓取核验）：

- 发布公告 `https://claude.com/blog/memory`（原 `anthropic.com/news/memory`，308 跳转）——标题 **"Bringing memory to Claude"**，标注 **September 11, 2025**；更新横幅 **"Expanding to Pro and Max plans (Oct 23, 2025)"**。
  - *"Memory is fully optional, with granular user controls that help you manage what Claude remembers."*
  - *"Claude uses a memory summary to capture all its memories in one place for you to view and edit."*
  - *"Claude creates a separate memory for each project"* / *"each project has its own separate memory"*
  - *"Incognito chats that don't appear in your conversation history or save to memory"*
- 帮助中心 `https://support.claude.com/en/articles/11817273-use-claude-s-chat-search-and-memory-to-build-on-previous-context`（仅显示 "Updated today"，无绝对日期）
  - *"Claude saves memory as a set of individual topics as you chat, rather than summarizing conversations after they end."*
  - *"Claude saves on its own, and you can also tell Claude to 'remember this' to save something directly."*
  - 查看/编辑：Settings → "Your Claude" → "Manage" → 选择 topic 阅读/编辑/删除。
  - 两个开关：*"Pause memory"*（保留既有记忆但不再使用/新建）与 *"Reset memory"*（永久删除全部，含项目记忆）。
  - 敏感话题默认不存：*"By default, Claude does not store topics related to personal or sensitive subject matter, like your health, race, ethnicity, religious beliefs, politics, gender identity, and other similar areas."*
  - 回忆是 RAG 工具调用：*"These searches use Retrieval-Augmented Generation (RAG) and will appear as tool calls"*

时间线（`https://support.claude.com/en/articles/12138966-release-notes`，逐条日期已直接抓取）：

| 日期 | 条目（原文） |
|---|---|
| 2025-09-11 | "Claude's memory on Team plans and incognito chats" |
| 2025-09-18 | "Claude's memory on Enterprise plans" |
| 2025-10-23 | "Claude's memory on Max and Pro plans" |
| 2026-03-02 | "Memory for free users" |
| 2026-07-10 | "Memory on Claude now works as a set of individual, categorized entries" |
| 2026-08-25 | "Memory now works across chat and Cowork in the cloud." |

> 关键：2026-07-10 之前应用记忆是「对话结束后的每日摘要」，之后改为**分类条目（Topics）**——与 Claude Code 的 frontmatter 条目模型同思路收敛。

## 2. B 面：Claude Code auto memory（与本仓最相关）

一手来源 `https://code.claude.com/docs/en/memory`（原 `docs.claude.com/en/docs/claude-code/memory`，301 跳转；页面无发布日期）。以下均已直接抓取核验：

- **存储**：按项目存于 `~/.claude/projects/<project>/memory/`；*"all worktrees and subdirectories within the same repo share one auto memory directory."*
- **索引**：`MEMORY.md` *"acts as an index of the memory directory."*
- **注入上限**：*"the first 200 lines of `MEMORY.md`, or the first 25KB, whichever comes first, are loaded at the start of every conversation."*
- **四种类型**（与本仓 `types.ts` 完全一致）：`user` / `feedback` / `project` / `reference`。
- **开关**：`/memory` 命令；`autoMemoryEnabled` 写入 `~/.claude/settings.json`；环境变量 `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`；`autoMemoryDirectory` 可改存储位置（*"must be an absolute path or start with `~/`"*）；*"Auto memory is on by default in local sessions."*
- **CLAUDE.md 体系**：层级 managed → user → project → local；`@path/to/import` 递归上限 **4 跳**；`.claude/rules/`；`claudeMdExcludes`；CLAUDE.md **4 MiB** 全量上限；按需文件 **40,000 字符**（1M 窗口模型 200,000）。
- **版本门**：直接读 `AGENTS.md` 需 v2.1.277+；`/doctor prompt-audit` 需 v2.1.283+；v2.1.281 之前部分会话只读 CLAUDE.md；v2.1.309 之前按需文件单文件上限未生效。

**Claude Code changelog 证据**（`https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md`，顶部条目已直接抓取）：

- v2.1.311 — *"Fixed Claude seeing stale MEMORY.md and CLAUDE.md content right after automatic compaction..."*
- v2.1.313 — *"Fixed Claude overwriting a very large CLAUDE.md, rules file or @-included file in a subdirectory after seeing only its..."*
- v2.1.314 — *"Improved memory use in long headless and SDK turns that run many subagents..."*
- v2.1.309 — *"Fixed sessions compacting repeatedly after reading files under a very large nested CLAUDE.md..."*

> v2.1.311 正是本批次 CM-2.1 对齐的语义：压缩后必须刷新记忆/指令快照。

## 3. C 面：API memory tool（`memory_20250818`）

一手来源 `https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool`（302 跳转，已直接抓取核验）：

- 配置即 `{"type": "memory_20250818", "name": "memory"}`；`name` 必须是 `memory`。
- *"the memory tool itself doesn't require a beta header"*；SDK 辅助类在 beta 命名空间（`BetaAbstractMemoryTool` / `betaMemoryTool` / `BetaMemoryToolHandler`）。
- **六个命令**：`view` / `create` / `str_replace` / `insert` / `delete` / `rename`；根目录 `/memories`。
- 客户端实现：Claude *"only requests memory operations"*，程序 *"runs each request against storage you control and returns the result in a `tool_result` block."*
- 安全：*"A malicious path such as `/memories/../../secrets.env` can reach files outside the `/memories` directory."* 要求校验路径、canonical 化、拒绝 `../`、警惕 `%2e%2e%2f`。
- 状态 **stable**，全模型可用，ZDR/HIPAA eligible。

## 4. D/E 面：Managed Agents memory store 与 Agent SDK

- **Managed Agents memory store**（子代理报告，未逐条亲自复核）：beta 头 `agent-memory-2026-07-22`，store 挂载 `/mnt/memory/`；单条上限 100 kB、单 store 10,000 条、每会话 8 个 store、`instructions` 4,096 字符；每次改动生成不可变版本（保留 30 天）。公告 `https://claude.com/resources/articles/claude-managed-agents-memory`（2026-04-23）。
- **Agent SDK**（`https://code.claude.com/docs/en/agent-sdk`）：*"Skills, commands, and memory | Load automatically from your project's `.claude/` and from `~/.claude/`, same as Claude Code."* 即直接复用 B 面机制。

## 5. nexus 现状与差距（对照表）

| 能力 | nexus 现状（file:line） | 官方 | 判定 |
|---|---|---|---|
| 指令文件加载 | 单层 `NEXUS.md>AGENTS.md>CLAUDE.md`（每目录取首个命中） | managed/user/project/local 四层 + 向上递归；同目录多文件 union | 部分补齐（CM-2.3；单选取代 union，递归以 git 根为界，local 仅最内层） |
| `@path/to/import` | 无 | 递归，上限 4 跳（cc-haha 源码实为 5） | 部分补齐（CM-2.3；仅整行 `@path`，不支持行内导入，代码围栏已跳过） |
| `claudeMdExcludes` | 无 | 支持 | 部分补齐（CM-2.3；最小 glob、仅绝对路径、managed 不可排除） |
| 指令文件大小上限 | 32KB 注入上限（真实字节） | CLAUDE.md 4 MiB；按需文件 40,000 字符 | 部分补齐（CM-2.2；40k 仅作用于 @import 目标；cc-haha 该值为告警阈值而非截断） |
| `.claude/rules/` 等价 | 无（`.nexus/rules` 是权限 JSONL） | 有；frontmatter `paths` 做按目标路径的作用域过滤 | 部分补齐（CM-2.4，`.nexus/instructions/`；globs 仅剥离、未做作用域过滤） |
| settings 分层 | 单层 `providerConfig.memory`，`sources` 脚手架未接线 | policy/flag/local/user | 部分接线（CM-2.4；仅 policy 层有值，其余预留） |
| 压缩后 stale 防护 | 无：`refreshSystemPrompt()` 在压缩前 | v2.1.311 已修；cc-haha 用集中式 `postCompactCleanup` 覆盖全部压缩入口 | 部分补齐（CM-2.1；覆盖预查询与 `/compact`，mid-turn/溢出重试/post-turn 未覆盖） |
| MEMORY.md 注入上限 200 行/25KB | 已有（`paths.ts`） | 同 | 已对齐（按 `String.length` 计，与 cc-haha 一致） |
| 4 类型 taxonomy | 已有（`types.ts`） | 同 | 已对齐 |
| `/memory` 命令 | 已有（只读展示，`SlashCommandDispatcher.ts`） | 有 | 部分对齐 |
| 有界摘要层 + dream 整合 | 已有（Codex 对齐，`memorySummary.ts` / `MemoryHousekeeping.ts`） | Codex 独有机制 | nexus 超额（Codex 叠加） |

## 6. 证据链与可靠性分级

**已直接抓取核验（可信度高）**：
`code.claude.com/docs/en/memory`、`platform.claude.com/.../memory-tool`、`claude.com/blog/memory`、`support.claude.com/.../release-notes`、`support.claude.com/.../chat-search-and-memory`、`raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md`（顶部若干条）、`code.claude.com/docs/en/agent-sdk`。

**经子代理一跳转述（引用前请复核）**：
context editing 的 beta 头与 39%/29%/84% 数字、Managed Agents memory 全套参数、更早的 changelog 条目（如 v2.1.59）、部分 support 文章 ID。

## 7. 存疑与不可达项

1. **域名迁移**：`docs.claude.com → code.claude.com / platform.claude.com`；`anthropic.com/news/* → claude.com/blog/*`；`support.anthropic.com` 在本环境**不可达**（连接超时），现行帮助中心是 `support.claude.com`。引用旧链接会踩跳转。
2. **无日期页**：Claude Code 文档页与多数 support 文章只显示相对时间（"Updated today"），只有发布公告与 release notes 有绝对日期——本报告时间线主要依赖 release notes。
3. **区域可用性**：以上任何页面均未说明国家/区域可用性，本报告不下结论。
4. **A/C/D 三面未落地本仓**：本报告仅记录为对照缺口，本次不实现。
