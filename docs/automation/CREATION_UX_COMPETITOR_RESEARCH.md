# CREATION_UX_COMPETITOR_RESEARCH — 自动化任务创建入口与交互模式调研

> 日期：2026-11-02 · 分支 `feat/automation-upgrade` @ `31e8f80` + Batch 4/5 工作区改动（未提交）
> 方法：源码实读（Nexus 侧全部结论有文件:行号）+ 竞品真实操作路径调研（官方文档/仓库优先，每条带来源与日期）。
> 证据分级：已验证（源码/实测）/ 行为观察（产品实际操作）/ 技术推断（注明）/ 未知。

## 1. 产品场景与问题定义

三个概念必须区分（它们不是一回事）：

| 概念 | 判定者 |
|---|---|
| ①用户表达了一个自动化意图 | 模糊——「每天检查代码质量是个好主意」也算表达 |
| ②用户明确要求创建一个自动化任务 | 明确——「把这件事设置成每天自动执行」 |
| ③信息已足够创建完整任务 | 系统可校验——频率+时间+指令齐备且合法 |

**核心洞察：②→③ 的转化在 Nexus 已有两个现成载体（对话内 Agent 工具、UI 表单），真正缺失的是 ①/② 之间「低成本进入创建流程」的桥梁，以及 ③ 的安全缺省。** 不应建设全局意图识别系统来判定 ①——那是高成本低可靠的自然语言分类器，而现有证据（§2）表明成熟产品都用「明确入口 + 上下文预填」而非「猜测用户在想什么」。

六场景 × 现状：

| 场景 | 需要解决的问题 | Nexus 现状（已验证，§4） |
|---|---|---|
| 明确触发「每天 9 点检查代码质量」 | 直接打开创建界面并预填 | **对话内已可**：Agent 调 CronCreate（需审批）直接建任务；**弹窗 NL 输入也可**（B5） |
| 模糊触发「以后帮我定期检查」 | 打开界面等用户补频率 | 对话内：Agent 可创建但必须自行编 cron（模型猜）或追问（无结构化补全 UI）；弹窗 NL：解析器按缺失处理 |
| 上下文触发「刚才讨论的任务以后每天执行」 | 利用当前对话上下文 | **唯一能利用上下文的是对话内 Agent 路径**（模型带上下文）；弹窗 NL 输入框完全脱离对话 |
| 开发中触发「这个测试以后每天自动跑」 | 提取项目/命令/工作区 | 同上——Agent 知道命令与工作区，CronCreate 一调即成 |
| 普通聊天「我想把当前工作设置成自动化」 | 方便进入创建流程 | 无 UI 入口（聊天界面无任何按钮）；Agent 可代创建但用户失去表单复核 |
| 非创建意图「每天检查代码质量是个好主意」 | 避免误触发 | CronCreate 需审批 → 用户在审批卡可拒绝 ✓；但若模型过度热情仍会产生审批卡（轻微打扰，无实际创建） |

## 2. 竞品真实交互流程及来源

（Cursor/Trae/Zapier/n8n/Dify 见 2.4，待第二个调研代理返回后填充）

### 2.1 ChatGPT Tasks —— 模式 B+C，1–2 步【官方】help.openai.com/en/articles/10291617（2026-11-02 核验）

- 入口三个：①侧栏 Scheduled 页顶部**自然语言输入框**+示例 chips（非逐字段表单）；②**普通对话直接说**→创建后回**确认卡片**（任务名+计划），事后可编辑/暂停/删除；③事件触发任务（Gmail/Slack/GitHub）须**先审查 Trigger/Condition/Prompt 三要素**再启用+OAuth。
- 管理：Scheduled 页列表、对话内 ••• → See scheduled tasks；需审批的操作会**自动暂停任务等确认**。
- 限制：任务上限 Free 3/Plus 5/Business 10/Pro 15。

### 2.2 OpenAI Codex Automations —— 模式 B+C/D，约 2 步【官方】learn.chatgpt.com/docs/automations（2026-11-02 核验）

- 入口：App 侧栏 **Scheduled 视图**（官方称"your inbox for scheduled tasks and their runs"）+ **ChatGPT/Codex 对话内自然语言创建**（"ChatGPT can draft the prompt, choose the right destination, and update the task"）；CLI/IDE 无此界面。
- 必填：prompt + cadence（预设或 RRULE 高级编辑器——唯一控件化字段）+ 目的地（独立任务/复用现有 chat 上下文）+ 环境（本地项目/worktree）。
- 确认：无创建前弹窗；官方建议「先在普通对话手动测 prompt，review 前几次输出再调 cadence」——事后复核流。
- 权限：执行沿用沙箱默认；org 允许时 approval_policy="never"；事件触发不可与时间计划混用。

### 2.3 Claude —— CLI 纯模式 D；Desktop 同入口三模式并存【官方】code.claude.com/docs（2026-11-02 核验）

- **Claude Code CLI（与 Nexus 现状最接近）**：对话说 `/loop 5m check the deploy` 或自然语言 → Agent 转 cron 并调 CronCreate → **对话内文本回显确认（无弹窗无表单）**；执行继承会话权限；每会话上限 50、循环任务 7 天过期。
- **Claude Code Desktop**：侧栏 Scheduled → New task，**表单先给两条路："Create with Claude"（D）vs "Set up manually"（A）**；手动表单含 Name/Description/instructions/**permission mode**+model/文件夹/Trigger（Hourly/Daily/Weekdays/Weekly/Manual/Custom cron，表单拒绝高于每小时一次）；对话自然语言同样可建；确认=点 Create；详情页含 Run now/Active-Paused/Edit/Review history/**Review allowed permissions**/Delete。
- **模式映射与防护对比**：

| 产品 | 模式 | 步骤 | 误触发防护 | 权限/确认 |
|---|---|---|---|---|
| ChatGPT Tasks | B+C | 1–2 | 时间类说了即建（事后卡片）；事件类事前三要素审查+OAuth | 需审批操作自动暂停任务 |
| Codex | B+C/D | ~2 | 无事前弹窗，靠「先测 prompt、review 前几次输出」 | 沙箱默认+approval_policy 回退+管理员开关 |
| Claude Code CLI | 纯 D | 1 | 文档未提创建审批（未知） | 无确认 UI，仅对话回显；执行继承会话权限 |
| Claude Code Desktop | A+B+D 同入口 | 2–3 | 表单路径显式点 Create | trust 提示+permission mode+权限审查面板 |

**行业结论**：三家的共同形态是「**模式 B/C 为主入口 + 专用管理页 + 对话内创建并存**」；纯手填表单 A 退化为高级选项（仅 Claude Desktop 保留，且与 "Create with Claude" 并列在同一入口）；时间类任务普遍**无创建前确认弹窗**，防护押在事后暂停/删除与执行侧权限；唯一强事前确认是事件触发类任务。


### 2.4 Coding Agent 与自动化平台

（调研代理返回后填充——ChatGPT Tasks / Codex / Claude / Cursor / Trae / Zapier / n8n / Dify，每条带来源+日期）

## 3. 四种创建模式对比

**证据定稿**：8 产品中 7 个支持对话创建（模式 D）；6 个以模式 B/C 为主入口；纯模式 A 无一存在（手填表单均与模板/AI 路径并存）；无一产品做全局意图识别。维度的经验规律：指令类信息由模型从上下文收集（D/B 强项），计划类由控件收集（A/B 强项），权限由用户显式决策（所有产品的闸门都在激活/审批环节）。

| 维度 | A 直接打开 UI | B UI+上下文预填 | C NL 解析+确认 | D 对话式工具创建 |
|---|---|---|---|---|
| 用户操作步骤 | 最多（全手填） | 中（补缺+确认） | 少（一句话+确认） | 最少（说一句话） |
| 信息完整度 | 用户全控，最准 | 已知项准、缺项明确 | 依赖模型抽取质量 | 依赖模型+上下文质量 |
| 创建速度 | 慢 | 中 | 快 | 最快 |
| 意图误判风险 | 无（用户主动） | 低（用户触发入口） | 中（入口在表单内=已过滤） | **最高**（模型判意图，可能过度热情/漏判） |
| 实现复杂度 | 已有 | 中（上下文→字段映射） | 中高（LLM+校验，B5 已建） | **已有**（CronCreate 工具） |
| 维护成本 | 零 | 低（复用校验器） | 中（prompt/解析维护） | 低（模型能力随供应商提升自然变强） |
| 用户可控性 | 最高 | 高（逐字段改） | 高（B5 已做逐字段守卫） | 中（审批卡可见参数但无表单级复核） |
| 上下文利用 | 无 | **强**（对话/选中内容→字段） | 弱（B5 现状：孤立输入框） | **最强**（模型原生在对话中） |

第一性原理拆解：创建任务 = 收集「指令+计划+权限+输出」四类信息。**指令与上下文强相关**（用户在对话里说的正是要做的事）→ 模型收集最优；**计划（频率/时间）与上下文弱相关**（用户常说不清 cron）→ 表单/预设最优；**权限是安全决策** → 必须用户显式做出（B1 原则）→ 表单最优。所以天然分工是：**上下文喂给模型、模型产出草稿、表单承担确认**——这正是模式 B/D 的混合，而非任何单一模式。

## 4. Nexus 当前实现与缺口（源码证据）

### 4.1 现有创建入口（已验证）

| 入口 | 位置 | 交互模式 | 说明 |
|---|---|---|---|
| UI 表单（TaskModal） | ScheduledTasksView 弹窗（模板卡/新建按钮） | A | B5 后内嵌「一句话解析并预填」（C 的孤岛形态） |
| 弹窗 NL 输入（B5） | 同弹窗顶部 | C | cronParseNatural → nlTaskParse 白名单校验 → 预填 → 保存确认 |
| **对话内 Agent 工具** | `cronCreateTool`（agent/index.ts:86 注册；cronTools.ts:291 `requiresApproval: true`） | **D** | **任意聊天可用**：Agent 理解上下文 → 调 CronCreate → 审批卡确认 → 写入同一 crons.json → 自动化视图可见 |
| 通知点击导航 | App.tsx:355 | — | 仅查看已建任务 |

### 4.2 对话路径（模式 D）的真实缺口（已验证，行号为当前工作树）

1. **执行姿态缺省最宽**：`CronCreate` 创建的 entry 无 `permissionMode`/`writeAccess` 字段（cronTools.ts CronCreate execute），执行时 `permissionMode ?? 'auto'` → **bypass**、writeAccess 缺失 → **允许修改**（entry.ts:56）——对话里随口建的无人值守任务默认拿到最宽权限，违背 Batch 1「无人值守保守缺省」原则。
2. **确认粒度粗**：审批卡展示工具参数（prompt/schedule 原文），但没有频率语义预览（如「每天 09:00」）、没有权限告知、没有待确认标记——用户批准的是一串 cron 字符串。
3. **无创建后复核入口**：创建成功仅返回文本结果；用户若想调整须自己去自动化视图找任务再编辑（无跳转）。
4. cronUpdateTool 已注册（index.ts:89）——对话内修改任务可用 ✓。

### 4.3 弹窗 NL 输入（B5）的定位问题

- 它解决了「在自动化页面内降低表单填写成本」，**没有**解决「任意对话触发」——用户必须先离开对话、打开自动化、新建任务、再想一句话。上下文触发/开发中触发两类场景它完全覆盖不到。
- 因此 **B5 ≠ 本调研问题的答案**，但其资产（§7）可完整迁移到对话路径。

## 5. 推荐的统一创建流程（定稿）

**推荐：模式组合 D（对话内工具创建，已有）为主入口 + B（弹窗「从当前对话预填」）+ A（既有表单/模板）——即 Claude Desktop 的「同入口多路径」形态，不引入全局意图识别。**

```mermaid
flowchart TD
  subgraph 对话内[任意聊天会话]
    U[用户表达自动化意图<br/>明确/模糊/上下文/开发中] --> AG[Agent 理解意图与上下文<br/>模型原生在对话中]
    AG -->|明确要求创建| CC[CronCreate 工具调用<br/>指令/cron 由对话上下文提取]
    CC --> AP[审批卡确认<br/>+ 人类可读计划预览<br/>writeAccess 缺省 readonly]
    AP -->|批准| W[写入 crons.json<br/>自动化视图可见]
    AP -->|拒绝| N[不创建]
    AG -->|模糊/想自己掌控| SUG[建议：打开创建表单<br/>携带对话摘录]
  end
  SUG --> M
  subgraph 自动化视图[TaskModal 弹窗]
    NL[NL 一句话解析<br/>Batch 5 已有] --> M[现有表单<br/>预填+待确认标记]
    TPL[模板卡/新建按钮 模式 A] --> M
    CTX[新入口：从当前对话预填<br/>复用 cronParseNatural] --> M
    M --> SAVE{用户点保存任务}
    SAVE -->|是| C[创建任务]
    SAVE -->|否| X[不创建]
  end
```

对六个场景的回答：
- **明确触发**：对话内说一句 → Agent 调 CronCreate → 审批卡（含可读计划）→ 批准即建（1–2 步，已有能力）。
- **模糊触发**：Agent 建议打开创建表单（携带对话摘录），频率留默认并标记待确认——不代猜。
- **上下文触发**：只有模型能理解「刚才讨论的」→ 由 Agent 提取（D 路径）或「从当前对话预填」（B 路径），二选一由用户偏好决定。
- **开发中触发**：Agent 知道命令与工作区 → D 路径直建；或 B 路径预填后人工复核。
- **普通聊天触发**：说一句让 Agent 建（D），或用户自行到自动化视图新建（A）——两个入口都已存在。
- **非创建意图**：CronCreate 需审批 → 最多产生一张可拒绝的审批卡，不产生任务（现有防线足够，无需新增意图分类器）。

## 6. 权限与安全边界（独立于交互优化，不可削弱）

- LLM 只产出草稿字段，不授予任何权限；最终权限由 PermissionEngine 在执行回合强制（B1 已验证）。
- 缺少明确授权 → 只读缺省。
- 模型不得通过工具调用自动保存/启用/运行——CronCreate 仅写配置，启用与执行分离 ✓（现状已满足）。
- **新增缺口（本调研发现）**：对话创建任务的缺省执行姿态应为保守值（建议 permissionMode='ask' 或 writeAccess='readonly' 缺省），用户在审批卡或表单中显式放宽——属最小改动（CronCreate execute 补两个字段）。

## 7. Batch 5 代码的保留/删除/调整建议

| 资产 | 建议 | 理由 |
|---|---|---|
| `shared/nlTaskParse.ts` 白名单校验器 | **保留并前移** | 与入口无关的通用资产；若做对话路径确认摘要，可直接复用同一校验 |
| `main/host/naturalLanguage.ts` | **保留，扩展入参** | 把「单段文本」扩展为「文本+对话上下文摘录」，服务模式 B 预填 |
| 弹窗 NL 输入框 | **保留**（已验收） | 定位=模式 C 独立入口（与 Zapier Copilot 输入框同位），服务「人在自动化页面、不想填表单」的场景；**它不是「任意对话触发」的答案**——该需求由模式 D（已有）+ 新入口（§8-3）承接 |
| 对话缺省姿态安全化 | **新增（§8-1）** | B1 原则在对话路径的补齐 |
| 令牌/基线守卫、i18n | 保留 | 与入口正交 |
| 全局意图识别 | **不做** | 高成本低可靠，竞品亦无先例（§2） |

## 8. 最小可行开发方案（定稿）

| # | 改动 | 文件 | 量级 |
|---|---|---|---|
| 1 | CronCreate 缺省安全化：创建的 entry 缺省 `writeAccess:'readonly'`（工具参数可显式放宽，审批卡可见），对齐「缺明确授权→只读」原则 | `cronTools.ts` execute 补 1 字段 + 测试 | ~5 行 |
| 2 | 审批卡/创建结果附人类可读计划：复用 `cronHelper.describeCronRule` | 审批卡文案生成处（ToolHooks/审批卡组件） | ~10 行 |
| 3 | TaskModal「从当前对话预填」：`cronParseNatural` 入参扩展接受对话摘录（近期消息截断），`nlTaskParse` 校验器原样复用 | `naturalLanguage.ts` 入参、`ScheduledTasksView.tsx` 入口按钮、`preload/main/types` 透传 | ~40 行 |
| 4 | 不做：全局意图识别、聊天按钮矩阵、自动保存/启用/运行、事件触发 | — | — |

依赖：无新增包；全部复用现有 IPC/preload/host 管线与 cronHelper。

## 9. 验收场景和标准（定稿）

| 场景 | 验收标准 |
|---|---|
| 对话明确触发 | 用户一句话 → CronCreate 审批卡出现**人类可读计划**（如「每天 09:00」而非 cron 串）→ 批准后任务入自动化视图 |
| 对话创建缺省安全 | 未提权限的任务落库 `writeAccess:'readonly'`；执行回合只读硬门生效（复用 B1 验证） |
| 模糊触发 | Agent 建议开表单；表单打开后计划字段为默认值+待确认标记；不自动创建 |
| 上下文预填（模式 B） | 「从当前对话预填」→ 指令来自对话内容；nlTaskParse 白名单与待确认标记全链生效 |
| 非创建意图 | 说「每天检查是个好主意」→ 不产生 CronCreate 调用（模型判定）→ 即使误调用也被审批卡拦截 |
| 回归 | 既有三条创建路径（表单直建/NL 解析/模板）行为不变；B1 只读门、B2 状态语义不回归 |

## 10. 参考来源

**官方**：help.openai.com/en/articles/10291617（ChatGPT Scheduled tasks）· learn.chatgpt.com/docs/automations（Codex）· code.claude.com/docs/en/scheduled-tasks 与 /desktop-scheduled-tasks（Claude Code）· cursor.com/docs/cloud-agent/automations（Cursor）· docs.trae.ai/ide/changelog（Trae）· help.zapier.com/hc/en-us/articles/15703650952077 与 45327353705997（Zapier Copilot）· docs.n8n.io/build/ways-of-building-workflows/ 及 /ai-workflow-builder 与 Schedule Trigger（n8n）· docs.dify.ai/zh/cloud/use-dify/nodes/trigger/schedule-trigger（Dify）
**官方仓库/博客**：openai.com/index/introducing-the-codex-app · cursor.com/blog/automations · dify.ai/blog/introducing-trigger · github.com/anthropics/claude-code/issues/59864
**第三方**：zdnet.com（Codex Desktop，2026-04-16）· caifuhao.eastmoney.com（TraeWork，2026-08-12）· forum.trae.cn/t/topic/181992、182700 · zhuanlan.zhihu.com/p/2070547833275553598 · reddit.com/r/shortcuts/comments/1i29rxq
**未核验项**：openai.com 两页 403（经官方文档与第三方转述交叉）；Claude.ai Cowork 网页端细节；Trae 产品内实机 UI；Cursor /automate 草稿预览有无。
