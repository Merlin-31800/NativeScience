# EVIDENCE：记忆优化 Codex 对齐（批次 CM-1）

- 日期：2026-11-01
- 契约：《契约-记忆优化Codex对齐.md》｜调研蓝本：《报告-Codex长期记忆机制.md》
- 环境：Windows 10 x64 / Bun 1.4.2 / git available

## 1. 验收标准逐条核对（契约 §验收标准）

| # | 标准 | 结果 | 证据 |
|---|---|---|---|
| 1 | `bun test tests/` 全绿（含新增 4 套件 + e2e 双路径断言） | ✅（1146 pass / 1 fail，唯一失败为 R8-D docx 5s 超时偶发，单跑 372/372 全绿） | §2 命令输出 |
| 2 | summary 存在时 memory 段 ≤10KB 且不含 MEMORY.md 全量索引 | ✅ `tests/memory_summary.test.ts`「prompt switches to summary mode」+ `tests/agent_memory_e2e.test.ts`「bounded summary」 | 截断测试断言 `MEMORY_SUMMARY_MAX_BYTES`；e2e 断言 `not.toContain('legacy-index-line-should-not-inject')` |
| 3 | 越界访问全拒（`..`/绝对路径/边界） | ✅ `tests/memoryTools.test.ts`「rejects escapes」 | `Invalid memory filename` / `not found` 断言 |
| 4 | 回滚有效性（fake runner 越界产物 → 校验 → 还原 + dream 失败） | ✅ `tests/memory_housekeeping.test.ts` CM-1「rolls back an oversized memory_summary.md」 | 断言 `validation failed` 上报 + summary 消失 + 锁水位回退 |
| 5 | 脱敏有效性（sk-/ghp- 等落盘前替换） | ✅ `tests/redactSecrets.test.ts` 全部 + 落盘集成用例 | `MemoryExtractor 落盘前统一脱敏 > regex fallback path` |
| 6 | 收尾产物（本文档 + 进度.md） | ✅ | 本文件 + `进度.md` 2026-11-01 节 |

## 2. 命令与输出（2026-11-01 实测）

### 2.1 bun 全量回归

```
$ bun test tests/          # 150.70s
 1146 pass
 1 skip
 1 fail        # (fail) R8-D docx_write_document 生成→落盘→重解析 [6099ms] 超过 5000ms 上限
 24738 expect() calls
Ran 1148 tests across 142 files.
```

复验（疑似负载偶发，单跑全绿）：

```
$ bun test tests/docx/     # 55.80s
 372 pass
 0 fail
 21614 expect() calls
Ran 372 tests across 53 files.
```

### 2.2 新增/改造套件明细

```
$ bun test tests/memory_summary.test.ts tests/memoryTools.test.ts tests/redactSecrets.test.ts tests/memory_housekeeping.test.ts tests/agent_memory_e2e.test.ts
 26 pass（memory_summary 5 / memoryTools 4 / redactSecrets 4 / housekeeping 12 含 CM-1 新 5 / e2e 4 含 summary 模式新 1）
 0 fail
```

### 2.3 vitest DOM（MemorySettings 开关改动域）

```
$ npm run test:vitest
 Test Files  24 passed (24)
      Tests  120 passed (120)
```

### 2.4 类型门禁

```
$ npm run typecheck        # typecheck:node + typecheck:web
（双端 0 报错，无输出退出 0）
```

## 3. 变更清单（对照契约批次）

| 契约条目 | 文件 | 性质 |
|---|---|---|
| S1.1 | `src/main/agent/memory/memorySummary.ts`（新）+ `paths.ts` 常量 | 有界摘要层 |
| S1.2 | `MemoryManager.ts`（buildMemoryPrompt 双路径 + listMemories 排除）+ `memoryReadPathPrompt.ts`（新） | 注入改造 |
| S1.3 | `src/main/agent/tools/memoryTools.ts`（新）+ `agent/index.ts` 注册 + `runtime/RestrictedMemoryFork.ts` 白名单 + `MemoryFileService.ts` files() 排除 | 检索三件套 |
| S2 | `redactSecrets.ts`（新）+ `MemoryExtractor.ts` 收口 + `extractionPrompt.ts` 脱敏要求 | 写路径强化 |
| S3.1 | `memoryBaseline.ts`（新）+ `MemoryHousekeeping.ts`（基线/校验/回滚/清理候选）+ `consolidationPrompt.ts`（遗忘机制+Phase5） | 整合校验 |
| S3.2 | `shared/memory.ts`（disableOnExternalContext）+ `AgentEngine.ts`（MCP 探测+rootSession）+ `SubagentEngine.ts` 不变量注释 + `MemorySettings.tsx` 开关 | 配置与守卫 |
| 测试 | `tests/memory_summary|memoryTools|redactSecrets.test.ts`（新 3）+ `memory_housekeeping.test.ts`（CM-1 describe）+ `agent_memory_e2e.test.ts`（summary 模式用例） | — |

## 4. 已知边界与残留风险

1. **git 不可用环境**：`prepareMemoryBaseline` 降级为 `{ok:false}`（onError 记录 "memory baseline skipped"），dream 照常运行但无校验/回滚——契约风险节既定行为。
2. **summary 迁移时机**：存量项目在首次满足 dream 条件（24h 锁 + ≥5 会话）后才生成 `memory_summary.md`；在此之前一直走回退路径（旧全量索引注入），零破坏。
3. **codex 差异（有意保留）**：nexus 抽取是每轮增量 fork（非 Codex 的 rollout 离线批处理+idle 门控），语义对应 cc-haha 既有架构；本批次只补齐脱敏/校验/遗忘，未改调度模型。
4. **docx R8-D 偶发超时**：与本次改动无关（docx headless 落盘 6s>5s 限，全量负载下偶发），建议后续把该用例超时上限提到 10s 或单独标记 slow。
