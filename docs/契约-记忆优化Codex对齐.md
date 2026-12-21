# 契约：记忆优化 Codex 对齐（批次 CM-1）

- 依据：《报告-Codex长期记忆机制.md》（证据蓝本）
- 原则：叠加式改造。保留现有存储结构（`paths.ts`）、MemoryFileService API、MemorySettings UI、cc-haha 语义测试基线；ContextCompactor 与会话持久化不动。
- 分支命名建议：`feat/memory-codex-alignment`。

## S1 读路径改造

### S1.1 有界摘要层 `memory_summary.md`
- 新文件 `src/main/agent/memory/memorySummary.ts`：
  - 常量 `MEMORY_SUMMARY_FILENAME = 'memory_summary.md'`；字节上限 10_000，token 上限 ~2500（复用 `ContextCompactor` 的 `estimateTokens`，如未导出则从其抽取到共享工具并双向引用）。
  - `readMemorySummary(memoryDir)`：读文件→越限截断（字节优先，按行边界截断不撕裂 UTF-8）→返回 `{ content, truncated }`；缺失/空返回 null。
  - `writeMemorySummary(memoryDir, content)`：走 `assertMemoryBoundary` + `atomicMemoryWrite`；超限时拒绝写入并抛错（调用方负责）。
- `MemoryManager.listMemories()` 排除 `memory_summary.md`（同 `ENTRYPOINT_NAME` 处理），MemorySettings UI 列表不受污染。

### S1.2 注入改造 `buildMemoryPrompt()`
- 新文件 `src/main/agent/memory/memoryReadPathPrompt.ts`：对齐 Codex `read_path.md` 语义——决策边界（自包含才跳过/默认使用）、文件指引（summary 已注入勿重开、MEMORY.md 为检索注册表）、检索预算（≤4-6 步）、勿主动改记忆（仅用户明确要求）。
- `buildMemoryPrompt()`：
  - summary 存在 → 注入 `[read_path 提示 + MEMORY_SUMMARY BEGINS/ENDS 包裹的有界 summary]`；`MEMORY.md` 索引**不再**全量注入。
  - summary 缺失 → 完全回退现状（旧目录零破坏），下次 dream 生成后自动切换。
  - promptCache revision 覆盖 summary 文件（mtime+size 联合 entrypoint 与 summary 取最粗变化）。
- 子代理继承（`getSubagentContextSections`）自动跟随，不改 SubagentEngine。

### S1.3 检索工具 `memories_list / memories_read / memories_search`
- 新文件 `src/main/agent/tools/memoryTools.ts`，注册进 `createDefaultAgentEngine`：
  - `memories_list`：分页（offset/limit，单页≤200），复用 `MemoryManager.listMemories()`。
  - `memories_read`：`filename` + 行偏移 + token 上限（默认 20k）；路径校验（拒绝 `..`/绝对路径）+ `assertMemoryBoundary`。
  - `memories_search`：query 词组 + 模式 `any` | `all_same_line` | `all_within_lines(N)`，结果≤200，返回 `{file, line, snippet}`。
- `RestrictedMemoryFork.ts` 工具白名单放行 `memories_list`/`memories_search`（只读两个）。

## S2 写路径强化

- 新文件 `src/main/agent/memory/redactSecrets.ts`：`redactSecrets(text)` 覆盖 OpenAI `sk-`、GitHub `ghp_/gho_/ghu_/ghr_`、AWS `AKIA/ASIA`、`Bearer xxx`、`password/token/secret/api[_-]?key` 赋值形态、hex≥32 熵近似 → `[REDACTED_SECRET]`。
- `MemoryExtractor.ts` LLM 模式：解析成功后对 name/description/body 过 `redactSecrets`；schema 校验失败整条丢弃（现状静默容错的补强）。
- dream 门控补 `max_unused_days`（默认 30 天，按记忆文件 mtime 判定"未引用"，超期条目列入整合 prompt 的清理候选清单）。

## S3 整合校验 + 配置/边界

### S3.1 dream 基线与回滚
- `MemoryHousekeeping.dream()` 整合前：memoryDir 无 `.git` → `git init` + 首次 commit 基线（`-c user.name/email` 内联配置，不碰全局 git config）；有则记录 HEAD。
- 整合完成后校验：`git status --porcelain` 变更仅限 memoryDir 内；`memory_summary.md`（若已生成）仍在 10KB 内；校验失败 → `git checkout -- .` 回滚 + `onError` 上报，视为本次 dream 失败（锁回退）。
- `consolidationPrompt.ts` 增"遗忘机制"段（对齐 consolidation_v2.md：claim 须有证据支撑、删除无支撑条目、不恢复已纠正/已删除条目、秘密脱敏）。
- dream 成功后由主进程生成/刷新 `memory_summary.md`（结构：`## User Profile` / `## User preferences` / `## General Tips` / `## What's in Memory` / 近期工作分组），写入走 S1.1。

### S3.2 配置与守卫
- `src/shared/memory.ts` MemoryPolicy 增 `disableOnExternalContext?: boolean`（默认 false）：会话启用了任一 MCP server 时跳过抽取与 dream（防污染），注入不受影响。
- 显式守卫：housekeeping 仅主会话引擎接线（SubagentEngine 不得触发 afterTurn 记忆抽取）；以测试固化。
- `MemorySettings.tsx` 增对应开关，持久化走现有 config 通道。

## 验收标准（全部满足才算完成）

1. `bun test tests/` 全绿（含新增套件）：`memory_summary` / `memoryTools` / `redactSecrets` / dream 校验回滚用例；`agent_memory_e2e` 断言更新为「summary 存在→新形态；缺失→回退旧形态」双路径。
2. 注入体积可证：summary 存在时 system prompt 的 memory 段 ≤ 10KB 且不含 MEMORY.md 全量索引。
3. 越界访问：`memories_read('../x')`、绝对路径、符号链接路径全部被拒（`assertMemoryBoundary`/`validateMemoryPath` 复用）。
4. 回滚有效性：fake runner 在 dream 中写越界文件 → 校验发现 → 工作区还原且 dream 报失败。
5. 脱敏有效性：包含 `sk-...`/`ghp_...` 的抽取内容落盘前被替换为 `[REDACTED_SECRET]`。
6. 收尾产物：`docs/EVIDENCE-记忆优化.md`（命令+输出）、`进度.md` 追记。

## 测试矩阵

| 套件 | 覆盖 |
|---|---|
| `tests/memory_summary.test.ts`（新） | 读写/截断/缺失回退/边界校验/listMemories 排除 |
| `tests/memoryTools.test.ts`（新） | 分页、行偏移、token 上限、三种 search 模式、越界拒绝、结果上限 |
| `tests/redactSecrets.test.ts`（新） | 各 secret 形态、中文正文误伤检查 |
| `tests/memory_housekeeping.test.ts`（扩） | git 基线/回滚、max_unused_days、MCP 跳过、子代理不触发 |
| `tests/agent_memory_e2e.test.ts`（改） | 双路径注入断言 |

## 风险与回退

- 行为变化（全量索引→摘要）：靠「缺失回退」保证零破坏；发现异常可删除 `memory_summary.md` 立即回到旧行为。
- Windows 下 `git init` 于 memoryDir：使用 `--quiet` 与内联 `-c` 配置；git 不可用时降级为"跳过基线校验"并记日志（不阻塞 dream 本身）。
- git 若将 memoryDir 纳入用户仓库（如 customDir 指到工作区内）：基线仓库独立于外层（memoryDir 内 `.git` 优先）。
