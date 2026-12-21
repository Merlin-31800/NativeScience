# browser-use 能力声明 vs Nexus AI 浏览器能力对照

日期：2026-11-13（2026-11-13 更新：P0 上传/标签条/下载清单、P1 视觉模型选项与 Pre-PR 审查修复已实现）
调研对象：browser-use 1.0.2（本机 `sidecar/.venv` 实际版本）+ 官方 README / 官网 / 文档（2026-11-13 访问）
对比对象：Nexus AI 浏览器模块（`browser_task` → sidecar browser-use Agent → 本地 headless Chrome + CDP 镜像）

## 1. browser-use 声称能做什么

来源：官方 README（raw.githubusercontent.com/browser-use/browser-use/main/README.md）、browser-use.com、docs.browser-use.com，以及本机 1.0.2 的 `agent/prompt.py` / `skills/browser-use/SKILL.md`。

**核心浏览器操作**
- 打开任意网站、真实浏览器导航；`new_tab / goto_url / wait_for_load / page_info`
- 点击、输入、按键、滚动：`click_at_xy / type_text / press_key / scroll`
- 读取/提取：`js(...)` 执行页面 JS、CDP 原始命令、DOM/AX 树、截图
- 标签页：`list_tabs / current_tab / switch_tab / close_tab / activate_tab`
- 文件：`upload_file(selector, path)` 上传；下载落到 workspace/downloads，`downloads()` 列表
- 等待与稳定性：`wait_for_element / wait_for_network_idle`、跨域 iframe/CDP session
- 结构化输出：`output_model_schema` + `result.structured_output`
- 多步执行：持久 REPL，模型写 cell → 执行 → 回传 → `finish(...)`；可自我纠错
- 任意 LLM：内置 ChatAnthropic/ChatGoogle，也支持任意 Pydantic AI 模型
- 本地 Chrome 模式：`Browser('chromium')`、`Browser('chrome')`、`Browser('chrome', profile='Work')`，或 `cdp_url`
- 持久登录：`user_data_dir` / `keep_alive=True` / `cloud_profile_id`
- 敏感数据：`sensitive_data` + `type_secret()`，输出/日志中替换为 `<secret:...>`
- 自定义工具：`@tools.action(...)` 后传给 `Agent(tools=...)`
- 工作区文件：`workspace=`，上传/下载/ckpt
- 可观测成本：`result.cost_usd`、`feedback(...)`

**云端/反爬声明（browser-use.com / docs）**
- 云浏览器：`Browser()` 默认云浏览器，$0.02/浏览器小时；云 profile 保留登录
- 并发：文档提到免费 10 / 付费 50 个并发浏览器（README 主文未强调并行 Agent）
- 隐身与代理：stealth browser + residential proxy，宣称 100 站点/7 provider 约 90.5% 进入率
- CAPTCHA：云浏览器可自动求解，`solve_captcha()`；不保证成功
- 区域/合规：US/EU（法兰克福）托管、SOC 2 Type II、HIPAA（企业版）
- 本地 Chrome 的“远程调试允许”弹窗/权限路径（macOS 等）

**没有明确声明的**
- Human-in-the-loop / 用户接管（browser-use 只有 follow-up task；没有“暂停等用户登录/验证码”的产品态）
- 浏览器 UI 外壳（地址栏、标签条、下载列表）——它提供 Python/CDP 能力，不提供桌面产品 UI

## 2. 我们的架构与约束

- `browser_task`（聊天工具）→ `BrowserHost.startTask` → sidecar `BrowserUseRunner` → `browser-use Agent`（真实 1.0.2）→ 本地 headless Chrome（`--headless=new`）+ CDP 镜像到右侧面板。
- 因此 **browser-use 的 Agent 原语在 sidecar 内基本都在**：导航、点击、输入、按键、滚动、标签页、截图、JS、CDP、等待、下载、上传 primitive、结构化输出、多步规划。
- 产品外部再加了四层约束：
  1. 本地 headless Chrome（不是用户自己的 headed Chrome；没有云浏览器/stealth/proxy）
  2. 只读 CDP 策略：非 GET/HEAD 一律拦截；域名白名单只记录顶层导航
  3. 登录/验证码/支付 → `waiting_user` handoff，不代填凭据、不求解验证码
  4. 单浏览器槽位：`startTask` 在 `starting/running` 时直接拒绝并发
- 写操作走 `browser_plan` → 用户审批 → `browser_execute_plan`；执行时停策略，支持 click/type/select/scroll/submit/upload（upload 仅在用户显式给出本地路径时进入计划）。
- 只读策略只在任务处于 `starting/running` 时挂在 Agent 标签上；任务结束或进入 handoff 后即释放，手动浏览/登录不会被静默拦截。

## 3. 能力对照矩阵

图例：✅ 具备 / 🟡 部分或受限 / ❌ 不具备 / 🔒 有意禁止（安全/产品策略）

| browser-use 声明 | 我们（Agent 内） | 我们（产品/UI） | 说明与证据 |
|---|---|---|---|
| 导航任意网站、真实浏览器 | ✅ | ✅ 地址栏/前进后退/刷新 | 本地 headless Chrome；`BrowserProcess.buildChromeArgs` |
| 点击/输入/按键/滚动 | ✅ | ✅ 面板鼠标键盘；计划 click/type/scroll | `cdpMirror.dispatchInput`、`planExecutor` |
| 表单填写 | ✅ | ✅ 只读填写；提交需审批 | 只读策略拦 POST；`browser_execute_plan` 停策略执行 |
| 表单提交/预订/购买 | ✅ | ✅ 审批后执行 | `browser_plan` + 审批；submit 必须显式 plan.submit |
| 文件上传 `upload_file` | ✅ primitive 可用 | ✅ | 面板回形针入口（系统文件选择器）+ `browser.uploadFile(path)`；`browser_plan` 的 upload 步骤已实现（用户显式给出本地路径时，审批后执行） |
| 文件下载 | ✅ | ✅ | 下载目录已设置；面板「下载」清单（名称/大小/时间）+ 打开下载文件夹 |
| 标签页 new/switch/close/list | ✅ | ✅ | 面板标签条：列出/切换/关闭/新建；Agent 运行期间禁用，避免抢标签；handoff 中切标签不会重新开启只读策略 |
| 截图 / 视觉 | ✅ 截图 primitive | ✅（可选模型） | 设置 → 浏览器控制新增「浏览器任务模型（视觉）」；留空跟随聊天模型，填支持图像的模型 ID 后截图才会被模型读取；设置会持久化，重启后首个任务即生效 |
| JS 执行 / 原始 CDP | ✅ | ✅ 镜像 evaluate（快路径） | `js()`/`cdp()`；`CdpMirror.evaluate` |
| 等待元素 / 网络空闲 | ✅ | — | browser-use 原语 |
| 跨域 iframe | ✅ | ✅ 策略放行子资源 | CDP session/iframe 读取；实测 AP-13 |
| 结构化输出 | ✅ | ✅ | `BrowserResult` / `ActionPlan` schema |
| 多步规划/自我纠错 | ✅ | ✅ | 真实 browser-use Agent；实测筛选/排序任务 2/2 |
| 任意 LLM | ✅ | ✅ | OpenAI-compatible；DeepSeek 配置 |
| 本地 Chrome 三种模式 | 🟡 仅本地 headless profile | 🟡 | 未 attach 用户自己的 headed Chrome；无 `profile='Work'` 选择 |
| 持久登录 / profile | ✅ | ✅ | 应用 profile 持久化；用户手动登录后 cookies 保留 |
| 云浏览器 / 云 profile | ❌ | ❌ | 仅本地 Chrome |
| 并发/并行浏览器 | ❌ | ❌ | BrowserHost 单槽位；子代理也不能并发浏览器任务 |
| Stealth / 住宅代理 | ❌ | ❌ | `proxyPort` 选项存在但主进程未接线；本地 headless |
| CAPTCHA 自动求解 | 🔒 | 🔒 | 设计为 handoff，不绕过验证 |
| 敏感数据 `sensitive_data` | ❌ | 🔒 | 不接收/不代填凭据；登录交给用户 |
| 自定义工具 `@tools.action` | ❌ | ❌ | sidecar 未向 Agent 注入自定义 tools |
| Human-in-the-loop / 接管 | —（未声明） | ✅ | 我们的 handoff（登录/验证码/支付/授权）是产品优势 |
| 工作区文件 | 🟡 | 🟡 | 面板/计划可按显式本地路径上传；仍无 workspace 附件管线（聊天附件不会自动传给浏览器） |
| AX/ultrafast 模式 | ✅ | ✅ | browser-use 1.0.2 默认 AX/DOM；实测可用 |
| MCP / CLI / Claude Code | ❌ | ❌ | 桌面产品未暴露 MCP/CLI |
| 定时/无人值守 | 🟡 | 🟡 | 自动化模块可跑 Agent，但浏览器单槽 + handoff 未验证 |
| 成本/遥测 | ❌ | ❌ | 未上报 `cost_usd` |

## 4. 关键结论

1. **核心交互能力我们基本“同样能执行”**：因为 sidecar 跑的是真实 browser-use 1.0.2 Agent，导航/点击/输入/滚动/标签页/截图/JS/CDP/等待/结构化输出/多步规划都在；B站“科幻+最高评分前3”两条纯浏览器任务 2/2 完成、数据可复核（43-51s）。
2. **产品级外围缺口已收口**：上传入口（面板文件选择器 + plan upload）、标签条（切换/关闭/新建）、下载清单、视觉模型设置已实现；剩余缺口是云/并发/stealth/住宅代理/验证码求解/敏感数据/自定义工具/MCP，以及“聊天附件→浏览器上传”的 workspace 管线。
3. **“任意网站”是有条件的**：本地 headless Chrome + 只读策略 + handoff，遇到 Booking/Baidu/Bing 这类强反爬会进 handoff；browser-use 云浏览器的 stealth/代理/验证码能力我们**没有采用**。这是产品选择（安全、合规、无人值守风险），不是 Agent 原语缺失。
4. **B站之前的问题不是“不会点筛选”**：独立 Chrome 实测点击「科幻」会刷新列表；直接打开 hash URL 反而只加载默认片单（站点特性）。之前失败是首个 30s 冷启动 + 任务过宽（评分/地区/年份不在列表页）+ 46 次请求上限，不是 browser-use 基础操作缺失。

## 5. 建议（按优先级）

- **P0 产品补口（2026-11-13 已完成）**：上传文件（面板文件选择器 + `uploadFile(path)` + plan upload）、下载清单（面板 + 打开文件夹）、浏览器标签条（列出/切换/关闭/新建）。
- **P1 视觉（2026-11-13 已完成）**：设置项「浏览器任务模型（视觉）」；云/代理/stealth 明确保持“本地 + handoff”路线，本轮不做。
- **Pre-PR 审查收口（2026-11-13）**：只读策略生命周期（任务结束/handoff 释放、切标签不再重开）、快路径假完成（URL 命中但目标含筛选/排序/点击/issue/README/license 等额外语义时回退 Agent）、计划执行运行态互斥与独占锁、sidecar 崩溃结算、handoff 误报收紧、支付/MFA 运行中探测、模型设置持久化、RPC 超时对齐等已修复；回归见 `tests/browser` 97 passed、`BrowserAgentPane` 9 passed、sidecar 42 passed、typecheck/build 通过。
- **仍然保留的边界**：`allowedDomains` 只记录主框架导航、不阻断跳转（保证登录/验证码接管）；支付/MFA 的运行中探测只认明确 URL + 页面文案，未覆盖的任务终态仍需 Agent 自报；凭据/验证码代填只在计划执行层有确定性拒绝，Agent 路径仍靠提示词约束。
- **P1 并发（未做）**：仍单槽位；子代理/定时任务并行浏览器需要多 Browser 实例，列为后续。
- **P2（未做）**：敏感数据/自定义工具/MCP/CLI 仍未接；继续保持 handoff 与只读/审批策略。
- **不建议默认开启**：验证码自动求解、代填凭据、隐身绕过；保持 handoff 与只读/审批策略，符合当前产品边界。

## 6. 一句话回答

browser-use 声称的“浏览器操作 + 多步 Agent + 结构化输出 + 文件/标签/截图/JS/CDP + 云/stealth/并发/验证码/敏感数据/自定义工具”，我们**通过真实 browser-use Agent 继承了核心操作层**，并补齐了上传、标签条、下载清单、视觉模型等产品外壳；**没有继承的是云/并发/stealth/代理/验证码求解/敏感数据/自定义工具/MCP**。这些是外围与策略差异，不是“browser-use 不能用”。
