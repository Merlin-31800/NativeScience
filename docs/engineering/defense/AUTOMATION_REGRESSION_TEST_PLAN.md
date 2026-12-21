# Automation 回归测试计划

> 目的：把 [案例档案](./AUTOMATION_FAILURE_CASES.md) 中已证实的问题固化为可重复执行的测试。
> ~~本轮（复盘）不新增仓库测试文件~~ **2026-11-04 更新：T1–T9 已落地为 `tests/automationDefenseRegression.test.ts`**（T9 = 工作区未提交的 tests/mailer.test.ts 重写版）；下文骨架保留为设计依据，落地状态以下表为准，执行细节见 [AUTOMATION_REGRESSION_TEST_IMPLEMENTATION_REPORT.md](./AUTOMATION_REGRESSION_TEST_IMPLEMENTATION_REPORT.md)。
> 运行方式与现有单测一致：`bun test tests/automationDefenseRegression.test.ts`（vitest 仅跑 dom 套件，勿混淆）。

## 0. 落地状态总表（2026-11-04 实测）

| 编号 | 状态 | 测试入口 | 断言构成（pass/skip） | 阻塞项 |
| --- | --- | --- | --- | --- |
| T1 | ✅ 已落地 | automationDefenseRegression · T1 | 3 过 + 2 门控 skip | 目标测试待 A1（once 承接 / maxRuns 字段），激活条件 CAP_ONCE / CAP_MAXRUNS 自动探测 |
| T2 | ✅ 已落地 | 同上 · T2 | 2 过 + 1 门控 skip | 目标测试（B 在 A 完成前受理）待 A4 改造，激活后同 commit 翻转串行 pin |
| T3 | ✅ 已落地 | 同上 · T3 | 2 过 + 2 门控 skip | 挂死时限待 A5/U6；错过留痕待 A6（CAP_HANG_GUARD / CAP_MISSED_TRACE） |
| T4 | ✅ 已落地（**A7/A8 已修复 + 真实入口 E2E 验收**） | 同上 · T4 + e2e/cron-gate.e2e.spec.ts + tests/cronGateAgentEngine.integration.test.ts | 5 过（pin×2 翻转、目标激活）；E2E 9 场景全过 | 无——2026-11-04 落地并完成入口级验收（报告 §9.6） |
| T5 | ✅ 已落地 | 同上 · T5 | 5 过 | 现状锚定型，无需业务修复；A9 决策升级时翻转对应锚定 |
| T6 | ✅ 引擎半边已落地 + cron 侧入口 e2e 已补 | 同上 · T6 + e2e/cron-gate.e2e.spec.ts | 2 过；cron 侧真实入口装配已由 E2E 验收（submitCronRun→evaluate 全链） | T6 原生的 bypass 审批语义核对（AUTO-006）仍 TEST_BLOCKED（属 AUTO-006，未修） |
| T7 | ✅ 已落地 | 同上 · T7 | 3 过 + 1 门控 skip | 目标测试待产品拍板（CAP_TITLE_SYNC）；落地后翻转两个 title pin |
| T8 | ✅ 已落地（完整） | 同上 · T8 | 1 过（7 断言） | 无——croner 升级时此组必须复核 |
| T9 | ✅ 已存在（**未提交**） | tests/mailer.test.ts（重写版） | 6 过 | 随下一批 commit 入库 |

**当前实测（2026-11-04 A7 修复轮 + E2E 验收轮后）**：新文件 22 pass / 6 skip / 0 fail；13 套件合跑（含 cronGateAgentEngine.integration）**140 pass / 6 skip / 0 fail**（484 断言）；`npm run typecheck` 0 错误；真实入口 E2E（e2e/cron-gate.e2e.spec.ts）**1 passed**。

## 1. 已有测试覆盖图（2026-11-04 实测：11 套件 108 例全绿）

| 套件 | 覆盖 | 对应案例缺口 |
| --- | --- | --- |
| tests/mailer.test.ts（工作区重写版，**未提交**） | 瘦身正文契约：任务名+执行结果；失败/成功/跳过三分支 | AUTO-002 的现行防线——**必须随下一批提交入库** |
| tests/mailMarkdown.test.ts | 结果 Markdown → HTML 渲染 | — |
| tests/readFirstAndCron.test.ts | validateCronSchedule 合法/非法/超范围；cronMatchesNow；checkAndFire 触发+lastFiredAt+55s 去重 | 步长边界仅 `*/abc`，无 `*/70`/`*/60`（T8） |
| tests/cronMultiInstance.test.ts | 触发锁跨进程互斥、死进程接管、合并保存防复活 | **无同分钟顺序用例**（T2/T3） |
| tests/cronRuns.test.ts | runs.jsonl 读写/裁剪/失败计数 | — |
| tests/cronFailStreak.test.ts | 连续失败自动暂停；busy-skip 不计失败 | — |
| tests/cronWritePolicy.test.ts | 写策略指令与 restrictFileWrites；deny 压过 bypass；CronCreate 缺省只读；CronUpdate 不能翻转 writeAccess | allow 档「实际可写范围」无断言（T5） |
| tests/cronCreateParams.test.ts | Batch 6 参数面；allowBasis 提权闸；allowCronRoot 沙箱白名单 | — |
| tests/automationReadonlyGate.test.ts | readonlyGate 命令分析；引擎只读硬门矩阵（Write/Bash/MCP/未知）；cron 会话闸门矩阵（A7/A8，2026-11-04 补 8 例） | ~~矩阵无 cron 生命周期工具~~ 已补齐 |
| tests/nlTaskParse.test.ts | 白名单校验、allowBasisGate、outputDir 交叉验证、parse 超时 | **无一次性语义用例**（T1） |
| tests/automationRunLimits.test.ts | maxTurns/timeoutMs 钳制与竞速 | — |

注：`bun test tests/` 全量中 14 例失败为 HEAD 基线已确认的存量环境性失败（R10 批次记录），与本模块无关。

## 2. 缺失测试清单（按优先级）

### T1 ✅ 一次性/有限次语义（AUTO-001，P1）— 已落地（2026-11-06 Batch B，工作区未提交）
```ts
// tests/nlTaskParse.test.ts「一次性 once（AUTO-001/A1）」组：once 承接不落 unconfirmed、
// 无 time 待确认、date 校验（合法采信/坏值剔除）、循环频率不受 date 污染
// tests/nlTaskParse.test.ts「A2 同源性」组：提示词枚举 ≡ FREQS 白名单（含 once）
// tests/automationDefenseRegression.test.ts T1：过渡期 pin 已翻转为永久守卫；
//   CAP_ONCE / CAP_MAXRUNS 门控目标测试自动激活转绿
// tests/cronOnceFinite.test.ts（16 例）：accountScheduledFire 计数与自动停用、
//   CronCreate delayMinutes/maxRuns 参数面与互斥闸、CronUpdate 配额重置、
//   checkAndFire 真实入口（一次停用/两次停用/存量不停用）、cronHelper once 换算反解
```

### T2 ⛔ 同分钟双任务不被队头阻塞（AUTO-003，P2）— 随 A4 改造落地
```ts
// tests/cronMultiInstance.test.ts 追加（用真实 checkAndFire）
it('同分钟两任务：触发循环只等受理，B 不等 A 的完整 run', async () => {
  // 夹具：A、B 同分钟 cron；回调 A sleep 3s
  // 断言：checkAndFire 返回时 fired 含 [A,B]；B 的回调在 A sleep 结束前已受理（改造后）
  // 改造前基线断言（现行行为，防再退化）：B 仍被触发（延迟而非丢失）
})
```

### T3 ⛔ 挂死 run 有默认时限（AUTO-003/U6）
```ts
it('挂死回调不阻塞后续 tick（默认墙钟上限内恢复）', async () => {
  // 夹具：回调永不 resolve；断言 checkAndFire（或其触发半部）在默认时限内返回，H2 被受理
})
it('进程重启后错过的触发留痕（A6）', async () => {
  // 夹具：schedule=上一分钟；断言 runs.jsonl（或日志）出现 missed/skipped 记录
})
```

### T4 ⛔ 权限矩阵补 cron 生命周期工具（AUTO-004，P2）
```ts
// tests/automationReadonlyGate.test.ts 追加（真实 PermissionEngine，同复现脚本段 C）
describe('cron 工具 × 会话档位矩阵', () => {
  it('交互 ask：CronCreate 产生真实审批卡（requiresApproval=true）', ...)
  it('无人值守 allow+auto：CronCreate/CronUpdate/CronDelete 默认 deny（压过 bypass，A7 落地后）', () => {
    // 过渡期断言（当前行为，防无人知晓）：bypass + CronDelete === allowed —— 升级后翻转为 deny
  })
  it('无人值守 readonly：CronDelete deny；CronList 按矩阵决策（当前 deny=过度拒绝，暴露在断言里）', ...)
})
```

### T5 allow 档实际可写范围（AUTO-005/U9）
```ts
it('allow+auto 任务：写工具可及范围 = 全工作区（提示词级边界的显式断言）', () => {
  // 真实 SandboxGuard + PermissionEngine：outputDir 外的工作区路径写入当前放行
  // 升级为 deny 规则后翻转为「仅 outputDir」；两态都先有断言再改行为
})
```

### T6 审批链路 wiring（AUTO-006/U12）
```ts
it('bypass 下 CronCreate 的 ask 被自动批准（文档声明对齐的现行事实）', () => {
  // AgentEngine 级：permissionMode=bypass 时 handleApprovalRequired 直接 approved:true
  // 配合文档修正或 A7/A10 落地后改断言
})
```

### T7 CronUpdate 标题同步（AUTO-007，产品拍板后）
```ts
it('改 schedule 时 title 同步/提示（ZCode 契约）', ...)
it('缺省标题保留用户节奏原话，不用 prompt.slice(0,30) 兜底', ...)
```

### T8 步长边界行为锚定（AUTO-008）
```ts
// tests/readFirstAndCron.test.ts 追加：把已实测行为钉死，防 croner 升级无声变化
it('croner 11 步长边界：*/70、5/70、0-30/70 拒绝；*/60 容忍且等效整点', () => {
  expect(validateCronSchedule('*/70 * * * *')).toMatch(/steps cannot be greater/)
  expect(validateCronSchedule('5/70 * * * *')).not.toBeNull()
  expect(validateCronSchedule('*/60 * * * *')).toBeNull()
})
```

### T9 邮件正文契约（AUTO-002）— 已存在于工作区，待提交
工作区重写版 tests/mailer.test.ts（瘦身契约 3 例 + Batch 6 摘要 3 例）即本项；随下一批 commit 入库后本行删除。

## 3. 可执行复现材料（本轮已交付）

- `node_modules/.tmp-defense-repro/repro.ts`：真实模块四段复现（A 步长边界 / B 同分钟阻塞+挂死+重启缺口 / C 权限矩阵 / D 一次性语义）。临时目录夹具，运行即清理。**该目录随 node_modules 存亡，持久化以本文档 T1–T8 为准。**
