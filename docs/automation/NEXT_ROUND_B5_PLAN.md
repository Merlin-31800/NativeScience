# NEXT_ROUND_B5_PLAN — 自然语言创建与确认摘要（阶段 1：审计与实施方案）

> 2026-11-02 · 基于 `feat/automation-upgrade` @ `31e8f80` + Batch 4 工作区改动（未提交）。
> 状态：**待用户审核，未开始实施**。

## 1. 当前创建流程与源码位置（已验证）

```mermaid
flowchart LR
  U[用户: 新建任务弹窗 TaskModal] --> F[字段 state\ntitle/prompt/recurrence\npermissionMode/writeAccess\nmaxTurns/timeoutMs/outputDir/mail…]
  F -- computedCron=buildCronFromConfig --> S[handleSubmit:838\n仅此一个创建入口]
  S --> ST[store.saveTask\nscheduledTasksStore.ts:248\n兜底标题/createdAt]
  ST --> IPC[cron:save] --> CJ[(crons.json)]
```

- 字段与默认：recurrence（cronHelper `parseCronToConfig`/`buildCronFromConfig`，默认每天 09:00）、permissionMode auto|ask、writeAccess readonly|allow（缺省 allow）、maxTurns/timeoutMs（`shared/cronLimits` 钳制，留空=25/不限时）、outputDir、mailNotify/mailAttachOutputs/allowRepoWrites。
- 校验：`validateCronSchedule`（croner 语义）+ 钳制 + 保存兜底标题；调度器/权限在执行侧再校验。
- **现状无任何 NL 输入**（对话内 Agent 走 CronCreate 工具是另一路径，本批不碰）。
- Batch 2/4 状态核实：B2=`31e8f80` 已提交；**B4（筛选 chips）验收通过但尚未获授权提交，仍在工作区**；B3 关闭记录已在 CHANGELOG:85。

## 2. 可复用 LLM 能力及限制（已验证）

- `src/main/host/sessionTitle.ts` `generateSessionTitle(prompt, providerConfig, factory?)`：`createProvider(providerConfig).chatStream([{role:'user',content}], [], onChunk) → {fullContent}` 一次轻量补全；**factory 可注入测试**；任何异常返回 null；providerConfig 来自 host 可信桌面配置（entry.ts:233），**API Key 不进渲染层**。
- 限制：①无内建超时（标题是后台异步故无碍；NL 解析用户在等，必须自加 ~20s race）；②返回纯文本，无 JSON mode → 需提取+白名单校验；③一次调用约数百 token，无新增依赖、无新增付费项。

## 3. 最小改动方案与预计文件

数据流：弹窗「用一句话描述」→ `electronAPI.cronParseNatural(text)` → ipcMain `cron:parse-natural` → `agentHost.call('cron.parseNatural')` → host 用 NL 指令调 chatStream → JSON 提取+校验 → 返回结构化结果 → **预填现有表单 + 确认摘要** → 用户点既有「保存任务」才创建。

| 文件 | 改动 |
|---|---|
| `src/shared/nlTaskParse.ts`（新） | 纯函数 `validateNaturalParse(raw)`：LLM 输出（不可信）→ 白名单校验 → `{ok, fields, unconfirmed[], reason?}` |
| `src/main/host/naturalLanguage.ts`（新） | `parseNaturalLanguageTask(text, providerConfig, factory?)`：指令构建 + chatStream（20s race）+ JSON 提取 + validateNaturalParse；失败/超时 → `{ok:false, reason}` |
| `src/main/host/entry.ts` | dispatch 增 `case 'cron.parseNatural'`（providerConfig 取可信 `config.providerConfig`；NEXUS_HOST_SMOKE 跳过同标题先例） |
| `src/main/index.ts` | `ipcMain.handle('cron:parse-natural')` → `agentHost.call('cron.parseNatural')` |
| `src/preload/index.ts` | `cronParseNatural(text)` |
| `src/renderer/src/components/ScheduledTasksView.tsx` | 弹窗顶部「用一句话描述」输入 + 「解析并预填」按钮（loading 态）+ 确认摘要块 + 预填应用（走现有 setters）+ 降级提示 |
| `src/renderer/src/i18n/index.ts` | ~8 键 ×8 |
| `tests/nlTaskParse.test.ts`（新） | 纯函数全场景 |
| `tests/dom/scheduledTasks.domtest.tsx` | mock `cronParseNatural` 的交互用例 |
| `src/shared/agentHostProtocol.ts` | 仅当 method 存在联合类型约束时补一行 |

## 4. 解析结构与字段校验策略

LLM 被要求只输出 JSON（视为**不可信输入**）：

```json
{ "title": "…", "instruction": "…", "frequency": "daily|weekly|monthly|hourly|custom",
  "time": "HH:mm", "weekdays": [1,2], "dayOfMonth": 15, "customCron": "…",
  "readonly": true, "outputDir": "…" }
```

`validateNaturalParse` 白名单校验：
- `instruction` 空/缺 → 整体失败降级（无指令无法建任务）。
- `frequency` 枚举外 → 按缺失处理（表单保持默认每天 09:00）并记 `unconfirmed`。
- `time` 须匹配 `HH:mm` 且时/分合法；weekdays ∈ 0-6；dayOfMonth 1-31；`custom` 须过 `validateCronSchedule`——任何非法按缺失处理，**不猜测**。
- `readonly: true` 仅当用户文本明确只读语义（由 LLM 判定、白名单只认 true）；缺省 = 表单默认 allow——解析**最多降权为只读，永不提权**；提权与否始终由用户在表单修改。
- `outputDir` 仅透传字符串；实际落盘仍受 SandboxGuard/权限层约束（解析不改变执行期防线）。
- 预填后一切仍走现有表单校验链（buildCronFromConfig → validateCronSchedule → clamp*）。

## 5. 歧义、降级与权限安全

- **待确认标记**：解析结果附 `unconfirmed[]`（如「执行时间」「频率」），确认摘要显著列出；缺省时间保留表单默认值并要求用户补充/修改。
- **降级**：LLM 失败/超时/非法 JSON/字段不完整/歧义 → 保留 NL 输入、显示具体原因、原结构化表单完全可用——解析失败不阻断既有创建流程。
- **安全**：唯一创建入口仍是既有「保存任务」按钮；不自动保存/启用/运行；解析结果只预填数据，不触达调度器、权限系统与执行引擎；LLM 输出不执行。

## 6. 测试计划与验收标准

| 用户场景 | 测试 |
|---|---|
| 完整描述 | bun：合法 JSON → fields 全解析；DOM：mock 解析 → 预填+摘要 |
| 缺时间/缺频率 | bun：unconfirmed 标记、不预填时间；DOM：摘要列出待确认 |
| 权限缺失 | 不变 allow；文本含「只读」→ readonly |
| 歧义/非法字段 | bun：枚举外/越界/非法 cron → 按缺失 |
| LLM 失败/超时/非法结构 | host factory 注入抛错/超时/噪声 → `{ok:false, reason}`；DOM：降级提示+表单可用 |
| 修改预填后保存 / 取消 / 未保存 / 只建一次 / 原表单不变 | DOM 既有模式 + 既有用例回归 |

验收 = 上述全绿 + typecheck/build + 真实窗口（真实 API）：完整解析预填、缺字段补充、改预填后保存、取消不创建、解析失败回退。

## 7. 风险与无法验证事项

1. 真窗「解析失败」无法用真实 API 稳定复现（模型大概率返回合法 JSON）——失败路径以注入 mock 覆盖，真窗覆盖成功/缺字段/修改/取消，报告如实标注。
2. chatStream 无 abort 句柄 → 20s race 后底层请求可能仍在飞（仅浪费一次后台请求，UI 已降级）。
3. 模型遵循 JSON 指令的程度有波动 → 提取器容忍 ```json 围栏/前后噪声，白名单校验兜底，最坏降级。
4. i18n ×8 为本会话撰写（同既有批次口径）。

---

## 修订（2026-11-02 用户审核意见，方案主体不变）

### R1 权限默认值：NL 路径缺省预填 readonly
- **语义**：NL 解析路径不继承表单默认 allow。用户文本未明确表达执行权限 → 预填 `readonly`（unconfirmed 列「执行权限」）；仅当用户文本明确要求修改/提交类语义（LLM 判定）→ 预填 `allow`，确认摘要显著展示「允许修改」。用户随时可在表单手动调整。
- **实现位置**：`src/shared/nlTaskParse.ts validateNaturalParse(raw, userText)`——LLM 输出字段改为 `permission: 'readonly' | 'allow-modify' | null`；映射规则：`'readonly'`→readonly；`'allow-modify'`→allow（**仅此一条路径可预填 allow**）；null/非法/缺失→readonly + unconfirmed。原 `readonly: true` 字段废弃。
- **提权不可能性**：allow 预填的唯一来源是 LLM 对「用户明确要求」的判定，且结果仍需用户在确认摘要看到并点保存；解析永远无法越过表单直达调度/执行。

### R2 outputDir：不信任模型路径，仅采信用户原文
- **语义**：仅当 LLM 判定用户在文本中**明确给出**输出位置时才返回该路径；`validateNaturalParse` 再做两道校验：①格式规则——相对路径、不含 `..` 段、无盘符/开头斜杠、无引号与控制字符、长度 ≤200；②**原文交叉验证**——路径（归一化后）必须作为子串出现在用户原文中，模型自行生成的路径一律按缺失处理（unconfirmed「输出位置」）。
- **实现位置**：`validateNaturalParse(raw, userText)` 第二参数即用户原文；`normalizeForCompare` 式归一（复用 codexPolicy 思路，小实现）。执行期约束不变：SandboxGuard 继续强制落盘边界（本批不碰）。

### R3 异步竞态：迟到响应不覆盖用户输入
- **语义**：解析请求带自增令牌；超时/失败即令牌失效；迟到返回仅在「令牌仍有效」时应用预填。验收场景=超时后用户手填表单，迟到响应不得覆盖任何字段。
- **实现位置**：`ScheduledTasksView.tsx` TaskModal 内 `nlReqIdRef`（useRef 自增）；「解析并预填」点击 → `const myId = ++nlReqIdRef.current`；超时/失败分支先 `nlReqIdRef.current++`（失效化）再显示降级提示；异步返回处 `if (nlReqIdRef.current !== myId) return`（含成功与失败返回）。host 侧 `naturalLanguage.ts` 的 20s race 不变（UI 层令牌与 host 层超时独立，双保险）。
- **测试用例**：
  - bun（nlTaskParse）：permission 三态映射表；outputDir 原文交叉验证 6 例（相对合法/绝对路径/含 `..`/模型杜撰/原文含路径片段/超长）。
  - DOM（mock cronParseNatural 返回可控 Promise）：①click 解析 → mock 永不 resolve → 用户改 title → mock resolve(完整结果) → 断言 title 未被覆盖、摘要未出现；②click 解析 → mock 延迟 resolve → 期间用户改 title → resolve 后 title 保持用户值；③正常时序回归（resolve → 预填生效）。
  - 真窗：超时/迟到场景无法用真实 API 稳定复现，以 DOM 可控 Promise 覆盖并如实标注（同 B1 口径）。
