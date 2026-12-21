# Phase 1B Batch A 实施报告：邮件内容字段恢复（P1-2，2026-11-05）

> 范围：仅邮件内容字段恢复。零生产代码变更之外的改动、未 commit/push、不自行宣布通过。

## 1. 现状核对结论（与原始缺陷描述的差异）

原始 PR 缺陷（tests/mailer.test.ts:82/:92 失败、text 正文只剩「任务：」「执行结果：」）**在当前源码中的状态已发生变化**：2026-11-02 曾按当时用户反馈做过**极简瘦身**（正文只保留任务名称+执行结果，其余元数据「都是多余的」），且 tests/mailer.test.ts:79-95 已被改写为断言**不含**触发/耗时/会话行——即原始缺陷描述的信息丢失已在当日变为**有意的产品决策**。

本轮任务书（2026-11-05）明确要求恢复三个有价值字段（触发方式/执行耗时/会话），**推翻 2026-11-02 瘦身决策中对这三项的处理**——本批按最新任务书实施，并在本报告如实记录该决策反转，交由用户最终裁定。

## 2. 实际修改

### src/main/notifications/mailer.ts

`buildCronRunMail`：
- 新增 `formatDuration`（ms → 秒/分 秒/小时 分，中文格式）。
- 新增 meta 三行（text 与 html 一致）：
  - `触发方式：定时执行|手动执行`
  - `执行耗时：<中文时长>`（durationMs 存在时）
  - `会话：<sessionId>`（sessionId 存在时）
- text：`任务：X\n<meta>\n执行结果：\n...`；html：h1 后 meta 段（escapeHtml 转义）。
- 2026-11-02 瘦身对其余装饰性元数据（开始时间等）仍然有效。

## 3. 测试更新与结果

### tests/mailer.test.ts（16 tests，全绿）

| 变更 | 内容 |
|---|---|
| :79 失败 run | 断言恢复：触发方式/执行耗时/会话（text+html 一致） |
| 新增 手动 run | 触发方式=手动执行 |
| 新增 无 sessionId | 不生成会话行（可选字段缺失不生成错误内容） |
| :91 成功 run | 精确断言更新为新格式（含元数据） |

### 实际执行命令与结果

```
bun test tests/mailer.test.ts → 16 pass / 0 fail（55→... 含无 sessionId 用例）
bun test tests/ → 1353 tests，17 unique fail——全部为既有环境性失败集，零 mailer 相关失败
npx tsc --noEmit -p tsconfig.node.json → 0 错误
```

## 4. P1-1/P2/P3 状态（本批未处理，进入下一批次）

- **P1-1 一次性/有限次任务**：CronEntry 无 once/delayMinutes/maxRuns 字段；nlTaskParse 未读；待 Batch B 实施。
- **P2 同分钟饿死**：**现状核对——checkAndFire 的 callback 只等 submitCronRun 受理（entry.ts cronRegister），不等 Agent Run done**——原始描述的「等待整个 Run」在当前代码中已不存在；真正的缺口=跨进程双 cron 并发验证（Batch 2 A1 已锚定双 worker 独立持锁）。待 Batch C 补跨进程双 cron 并发验收。
- **P2 bypass**：A7 修复+真实入口验收已成立，登记为已解决（不重复开发）。
- **P3-1~6**：待 Batch D 逐项核实。

## 5. 决策反转声明

本批**恢复了 2026-11-02 用户反馈中被有意删除的三个字段**——两个用户指令冲突，按最新任务书实施；如需回到极简版，一次 revert 即可。

## 6. 工作区状态

branch/HEAD 未变、0 staged、porcelain `-uall` +1（tests/mailer.test.ts 为既有 tracked 修改文件）+ mailer.ts 同。零生产代码之外的新增。
