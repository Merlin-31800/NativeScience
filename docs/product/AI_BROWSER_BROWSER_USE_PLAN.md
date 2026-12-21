# AI Browser × browser-use 1.0.2 实施计划（定稿）

- 日期：2026-11-12
- 状态：**定稿；Phase A/B 通过，Phase C/D/E 已实现；Phase F sidecar 打包通过、Electron 安装包被网络阻断（2026-11-12）**，证据见 `docs/product/AI_BROWSER_EVIDENCE.md`
- 前置研究：`docs/product/AI_BROWSER_TECHNOLOGY_AND_PRODUCT_RESEARCH.md`
- 开发与测试方案：`docs/product/AI_BROWSER_DEV_TEST_PLAN.md`
- 前端 UI 设计：`docs/product/AI_BROWSER_UI_DESIGN.md`
- 产品目标（用户原话）：在 Nexus 主界面，用户和 AI 聊天时，用自然语言下达任务；AI 在旁边的浏览器区域自动操作；最终交付用户需要的结果。

---

## 0. 决策记录

| 决策 | 结论 | 理由 |
|---|---|---|
| 引擎 | **browser-use 1.0.2** | 用户选定；上游活跃；AX + Python REPL 的表达力最强 |
| 接入粒度 | **任务级** | 1.0.2 无逐步钩子，只有 INFO 日志；不伪装成可逐步审批 |
| 页面 | **嵌入 Nexus 工作区面板** | 用户明确要求；独立 headless Chrome + CDP screencast 镜像 |
| 读任务 | browser-use 全权执行，**GET/HEAD only** | 能力最强，风险最低 |
| 写任务 | **browser-use 只出计划，Nexus 执行并审批** | 避免任意 Python 产生外部副作用 |
| 安全边界 | **CDP Fetch（方法/域名主策略）** + 出口代理（CONNECT/SSRF 辅） + 专用 profile | HTTPS 隧道内方法对 HTTP 代理不可见，Phase A 已实证 |
| 首期 | **L1 只读闭环** | 同时验证 sidecar、镜像、证据三条最难的链路 |
| 模型 | 复用 Nexus provider 配置；**默认 `deepseek-v4-pro`** | Phase A 实测：V4 Pro 3/3；Flash 在 thinking 模式下 `tool_choice` 400，需兼容性检查 |
| 运行时 | 系统 Chrome/Edge（最低版本检查），缺失才提示安装 | 不把安装包撑大；Windows 必有 Edge |
| sidecar | PyInstaller onedir 随包 | 用户无需装 Python；超过 250MB 再改首次下载 |
| 证据 | 结构化结果 + 独立断言 + 代理日志 + transcript，保留 7 天 | “证明真的完成了” |

### 0.1 Phase A 结果（2026-11-12）

A-GATE **8/8 通过**（W0-01..08），并补了两项加固验证：

- Chrome 156 headless + `Browser(cdp_url=..., keep_alive=True)` 接入成功；`stop()` 不杀外部 Chrome；`task.cancel()` 后 Chrome 存活。
- screencast 实测 4s 390 帧（97.5fps，需限流）；帧 1264×705。
- 输入转发（点击/ASCII/滚动）通过。
- **方法白名单必须走 CDP Fetch**：Chrome 自动升级 HTTPS 后，CONNECT 隧道内的 POST 对 HTTP 代理不可见；`Fetch.requestPaused` 可拦 HTTPS POST。代理降为 CONNECT 主机/SSRF 辅助层。
- **默认模型 V4 Pro**：3/3 通过；Flash 2/3，失败为 `Thinking mode does not support this tool_choice`（400）。
- PyInstaller onedir 77MB、启动 0.36s；需 `--copy-metadata` 复制 `genai_prices`/`pydantic-ai-slim` 等元数据。
- Clash/TUN fake-IP（198.18.0.0/15）会让 DNS 私网判定误杀，生产代理需解析策略。

详见 `docs/product/AI_BROWSER_EVIDENCE.md`。

---

## 1. 产品形态

### 1.1 主界面布局

```text
┌─────────────────────────────── Nexus 主窗口 ───────────────────────────────┐
│  会话 / 工作区 Tab                                                          │
├──────────────────────────────┬──────────────────────────────────────────────┤
│  聊天区（主）                │  浏览器区（旁边的面板）                       │
│  ┌────────────────────────┐  │  ┌────────────────────────────────────────┐  │
│  │ 用户：帮我查一下……     │  │  │ 地址栏  ← → ⟳        [接管] [取消]     │  │
│  │ AI：正在打开页面……     │  │  │                                        │  │
│  │ [浏览器任务卡]         │  │  │        live screencast 画面            │  │
│  │ [步骤日志]             │  │  │                                        │  │
│  │ [结果 + 证据]          │  │  └────────────────────────────────────────┘  │
│  └────────────────────────┘  │  状态：只读 · 2/5 分钟 · 12/30 步            │
└──────────────────────────────┴──────────────────────────────────────────────┘
```

- 聊天是主入口；浏览器区在需要时自动展开，任务结束保留结果，用户可收起。
- 复用现有工作区 pane 系统；把 `BrowserPane` 的 `<webview>` 换成 agent 控制的镜像面板（新组件 `BrowserAgentPane`）。
- 用户不上传文件、不配置浏览器；打开即用。

### 1.2 一次任务的用户体验

1. 用户在聊天框说：“帮我看看这个页面上的三个套餐价格，整理成表格。”
2. Nexus 识别为浏览器任务，右侧面板打开并显示页面；聊天流出现任务卡：
   - 目标、允许域名、只读徽章、预算、预期交付。
   - 只读任务默认直接开始；跨域名时先弹一次域名确认。
3. 执行中：画面实时镜像；聊天流逐步显示“正在打开 / 正在读取 / 正在核对”；顶部有取消/接管。
4. 结束：聊天流出现结果卡——**先给用户要的答案（表格/结论）**，下面是证据（URL、引用、截图、断言）。
5. 失败：说明失败在哪一步、页面当前状态、可选“重试 / 我来接管 / 取消”。

### 1.3 完成的标准

- 结果卡必须包含用户要的内容，不是“已完成”三个字。
- 证据必须能支撑结论：URL、引用文本、关键截图、断言结果。
- 没有通过独立断言的任务，显示“部分完成/未验证”，不得显示成功。

---

## 2. 目标架构

```mermaid
flowchart TB
    subgraph R["Renderer"]
        CHAT["聊天流<br/>任务卡 / 步骤 / 结果"]
        PANE["BrowserAgentPane<br/>canvas 镜像 + 输入"]
    end

    subgraph M["Main 进程"]
        SUP["BrowserAgentSupervisor<br/>sidecar 生命周期"]
        CHR["BrowserProcess<br/>headless Chrome/Edge + profile"]
        MIR["CdpMirror<br/>screencast + input + verify"]
        POL["BrowserPolicy<br/>域名 / 方法 / 预算"]
        PRX["EgressProxy<br/>CONNECT allowlist + GET/HEAD"]
        EVD["EvidenceStore<br/>结果 / 截图 / 日志"]
    end

    subgraph S["Python sidecar"]
        AG["browser-use Agent 1.0.2"]
        OUT["BrowserResult / ActionPlan<br/>结构化输出"]
    end

    subgraph B["专用浏览器"]
        PG["页面 / 单 tab / 下载"]
    end

    CHAT --> SUP
    PANE --> MIR
    MIR --> PG
    SUP --> AG
    AG --> OUT
    AG -->|"cdp_url"| PG
    CHR --> PG
    POL --> PRX --> PG
    AG --> POL
    MIR --> EVD
    OUT --> EVD
```

控制面与数据面分离：

- **控制面**：Nexus 只通过一个工具 `browser_task` 启动内层 Agent；不参与逐步决策。
- **数据面**：sidecar 通过 `cdp_url` 驱动 Chrome；Nexus 通过第二条 CDP 连接做镜像、输入和独立验证。
- **策略面**：所有出网请求经过本地代理；策略在 Nexus，不在模型。

---

## 3. 两种运行模式

### 3.1 读模式（v1）

- 适用：查询、提取、对比、整理、读页面。
- browser-use Agent 全权执行：打开、滚动、点击、读取、整理。
- 网络：**仅 GET/HEAD**，由 **CDP Fetch** 在浏览器层强制；出口代理只负责 CONNECT 主机白名单与 SSRF 兜底。
- 审批：任务级。执行中不逐动作询问；UI 明确写“只读任务，执行中不会逐步询问”。
- 交付：结构化结果 + 证据。

### 3.2 写模式（v1.5）

- 适用：填表、提交、发送、上传、后台录入。
- 两段式：
  1. **browser-use 做计划**：只读探索，填写草稿（DOM 本地修改，无网络写），输出 `ActionPlan`。
  2. **Nexus 执行**：在用户批准后，用 Nexus 自己的 CDP 动作层执行提交/删除/上传；逐动作或逐批次审批。
- 网络：browser-use 阶段仍只允许 GET/HEAD；提交由 Nexus 执行时才临时放开目标动作。
- 好处：任意 Python 永远没有外部写权限；危险动作走 Nexus 已审计的权限体系。
- 代价：写模式多一次计划往返；复杂页面可能需要 Nexus 重新定位元素。

> 这条是定稿的核心安全设计：**不让 browser-use 直接产生外部副作用**。它既保留 browser-use 的能力，又不需要为了写任务上容器。

### 3.3 不做

- 不让 1.0.2 的 REPL 在放开写权限的情况下直接跑。
- 不做桌面级 Computer Use。
- 不做验证码/反自动化绕过。
- 不做多 Agent 浏览器。

---

## 4. 进程与生命周期

### 4.1 进程拓扑

| 进程 | 所有者 | 职责 |
|---|---|---|
| Electron Main | Nexus | Supervisor、策略、代理、镜像、证据、UI 通道 |
| Python sidecar | Supervisor | browser-use Agent、结构化输出、日志桥 |
| headless Chrome/Edge | Supervisor | 页面、单 tab、下载 |
| browser-harness daemon | browser-use | CDP 连接与 REPL worker |

### 4.2 启动顺序

1. Main 选端口、建 run 目录、启动出口代理。
2. Main 启动 Chrome（headless、独立 profile、代理指向本地）。
3. 读取 `DevToolsActivePort`，拿到 `http://127.0.0.1:<port>`。
4. Main 启动 sidecar，传 `cdpUrl`、模型配置、策略、输出 schema。
5. sidecar 调 `browser-use`，`Browser(cdp_url=..., keep_alive=True)` 接入。
6. Main 用第二个 CDP 客户端 `Page.startScreencast`，开始推帧。

### 4.3 Chrome 参数

```text
chrome.exe | msedge.exe
  --headless=new
  --remote-debugging-port=0
  --remote-debugging-address=127.0.0.1
  --user-data-dir=%APPDATA%\nexus-agent\browser-agent\profile-<runId>
  --no-first-run
  --no-default-browser-check
  --disable-extensions
  --disable-sync
  --disable-background-networking
  --proxy-server=http://127.0.0.1:<egressProxyPort>
  --window-size=1280,800
  about:blank
```

最低版本：Chrome/Edge 120。启动前检测；不满足时提示升级，不静默降级。

> Phase A 实测：Chrome 会把 `http://example.com` 自动升级到 HTTPS，走 CONNECT 隧道；HTTP 代理看不到隧道内的方法。因此 `--proxy-server` 只作为主机/SSRF 辅助层，**GET/HEAD 方法策略必须由 CDP `Fetch` 执行**。

### 4.4 取消与清理

- 用户取消：`task.cancel()` → 等 sidecar 终态 → 保留 Chrome（便于接管）→ 清 run 临时态。
- 应用退出：`task.cancel()` → `Browser.stop()` → 杀 Chrome/daemon/sidecar 进程树。
- 看门狗：sidecar 心跳 5s；Chrome 端口不可达；任一失败 → 标记 `ENV_LOST`，保留日志，提示重试。
- 启动前扫描孤儿进程与 profile 锁，避免端口/目录冲突。

---

## 5. Nexus ↔ sidecar 协议

- 传输：stdio + NDJSON，JSON-RPC 2.0；不监听网络端口。
- 版本：`protocolVersion=1`；握手校验 `browser-use==1.0.2` 与 Python 版本。

### 5.1 方法

| 方法 | 参数 | 返回 |
|---|---|---|
| `initialize` | `{protocolVersion, workspace, logLevel}` | `{ok, browserUseVersion}` |
| `task.start` | `{taskId, goal, mode, policy, model, cdpUrl, outputSchema}` | `{runId}` |
| `task.cancel` | `{runId}` | `{ok}` |
| `task.status` | `{runId}` | `{phase, elapsed, steps}` |
| `browser.screenshot` | `{runId}` | `{jpegBase64}` |
| `health` | `{}` | `{ok, pid}` |
| `shutdown` | `{}` | `{ok}` |

### 5.2 事件

| 事件 | 载荷 | 说明 |
|---|---|---|
| `task.event` | `{runId, type: 'phase'\|'log'\|'result'\|'error', message, at}` | 1.0.2 只有 INFO 日志，步骤是尽力展示 |
| `task.result` | `{status, structured, transcriptRef, downloads}` | 终态 |

> 1.0.2 移除了 `register_new_step_callback`/`on_step_start`/`on_step_end`（`browser_use/agent/service.py:60-64,88-93`）。因此 Nexus 不承诺“每步一条事件”，只承诺“阶段 + 关键日志 + 终态”。

### 5.3 输出模型

读模式：

```python
class EvidenceItem(BaseModel):
    url: str
    quote: str | None = None
    screenshot_ref: str | None = None

class BrowserResult(BaseModel):
    status: Literal["completed", "partial", "blocked", "failed"]
    summary: str
    data: dict | list | None = None
    evidence: list[EvidenceItem] = []
    unverified: list[str] = []
    blocked_reason: str | None = None
```

写模式：

```python
class PlannedAction(BaseModel):
    action: Literal["click", "type", "select", "scroll", "submit", "upload"]
    target: dict          # role/name/selector/backendNodeId
    value: str | None = None
    description: str

class ActionPlan(BaseModel):
    steps: list[PlannedAction]
    submit: PlannedAction | None = None
    expected_effect: str
    warnings: list[str] = []
```

---

## 6. 任务与审批

### 6.1 读模式

| 阶段 | 用户看到 | 用户能做 |
|---|---|---|
| 开始前 | 任务卡：目标、域名、只读徽章、预算、预期交付 | 开始 / 取消 / 改目标 |
| 执行中 | 实时画面、步骤日志、进度 | 取消 / 接管 / 收起面板 |
| 结束 | 结果卡 + 证据 + 未验证项 | 重试 / 复制结果 / 打开来源 |

- 同站只读任务默认直接开始，不打断对话。
- 跨域名只读任务弹一次域名确认，记住本次会话。
- 不逐动作审批；文案明确说明。

### 6.2 写模式

| 阶段 | 用户看到 | 用户能做 |
|---|---|---|
| 计划 | 计划卡：要填什么、要提交什么、目标域名、预期效果 | 批准 / 修改 / 取消 |
| 填写 | 画面实时显示；草稿可回退 | 接管 / 取消 |
| 提交前 | 二次确认卡：提交目标、字段摘要、不可逆提示 | 确认提交 / 返回修改 |
| 完成 | 结果 + 证据 + 代理日志 | 重试 / 复制 |

写模式的审批走现有 `ApprovalStore`/审批卡，不另起一套 UI。

### 6.3 预算

| 限制 | 默认 | 行为 |
|---|---|---|
| max_steps | 30 | 到限仍有一次 delivery turn |
| timeout | 300s | 超时返回 partial |
| 域名 | 任务声明 | 主框架 + 代理双重限制 |
| 方法 | GET/HEAD | 读模式强制；写模式仅在 Nexus 执行提交时放开 |
| 下载 | 20 个 / 50MB | 超限终止 |
| 证据 | 必填 | 没有证据的结果不得显示成功 |

---

## 7. 安全边界

### 7.1 强制项

| 控制 | 实现 |
|---|---|
| 专用 profile | 每 run 一个 `user-data-dir`，无用户 cookie/登录态 |
| 域名白名单 | `Browser(allowed_domains=[...], block_ip_addresses=True)` + CDP Fetch 主机校验 |
| 方法白名单 | **CDP Fetch：读模式仅 GET/HEAD**；HTTPS POST 也能拦（Phase A 实证） |
| 主机/SSRF | 出口代理 CONNECT allowlist + 拒绝字面 IP + fake-IP 解析策略（198.18.0.0/15 需特殊处理） |
| SSRF | 代理拒绝 localhost、私网、169.254、非 80/443 |
| 无密钥 | sidecar 环境只注入模型 key；日志脱敏；不读用户浏览器 profile |
| 遥测 | `ANONYMIZED_TELEMETRY=false` |
| 取消 | `task.cancel()` + 进程树清理 |
| 证据 | 结果、截图、代理日志、transcript 全留 |

### 7.2 残余风险（已接受）

| 风险 | 级别 | 说明 | 处置 |
|---|---|---|---|
| 读模式可读本机文件 | P1 | REPL 以当前用户权限运行；无沙箱无法阻止 | 无密钥、GET-only、域名白名单；写模式不经过 REPL |
| GET 外传 | P2 | 允许域名的 GET 查询参数可携带数据 | 域名白名单 + 任务级可见；不接入敏感数据 |
| 子资源不过滤 | P2 | `allowed_domains` 只管主框架 | 代理按域名兜底 |
| 提示注入 | P1 | 页面文本可能诱导操作 | GET-only + 域名白名单 + 写模式由 Nexus 审批 |
| Python 供应链 | P2 | browser-use 依赖多 | 锁版本 + 哈希 + 构建机隔离 |

> 这比“1.0.2 直接跑写任务”安全一个数量级；代价是写模式多一段计划执行链。

---

## 8. 嵌入式面板

### 8.1 只读镜像

- `Page.startScreencast({format:'jpeg', quality:60, maxWidth:1280, maxHeight:800, everyNthFrame:1})`。
- `Page.screencastFrame` → ack → IPC `browser:frame` → renderer canvas。
- 目标 10-15fps；断帧自动重连；页面尺寸变化用 `Page.getLayoutMetrics` 重算。
- 面板显示地址栏、前进/后退/刷新、只读徽章、取消/接管。

### 8.2 输入转发

| 输入 | CDP |
|---|---|
| 点击 | `Input.dispatchMouseEvent` |
| 移动 | `mouseMoved` |
| 滚动 | `mouseWheel` |
| 键盘 | `Input.dispatchKeyEvent` + `text` |
| 组合键 | `modifiers` |

v1 支持 ASCII + 常用键 + 鼠标；中文输入法、拖拽选择、文件选择框提示“弹出窗口操作”。

### 8.3 弹出窗口

- 面板“弹出” → 关闭 headless → 同 profile 启动 headful → 用户直接操作。
- “收回” → 关闭 headful → 重启 headless → 重新镜像。
- 代价 1-3 秒；登录态保留。

---

## 9. 结果与证据

### 9.1 结果卡

- **答案区**：用户要的表格/结论/清单，直接渲染在聊天流。
- **来源区**：每个结论对应的 URL + 引用文本。
- **验证区**：`verify.run` 断言（URL、标题、文本、元素数、表格、下载文件）逐条通过/失败。
- **过程区**：步数、耗时、下载文件、截图。
- **未验证区**：明确列出没有断言的项。

### 9.2 独立验证

Nexus 不采信 `BrowserResult.status`，独立执行：

- 直接 HTTP GET 复核静态页面文本（允许域名内）。
- 通过 `CdpMirror` 的 `Runtime.evaluate` 读取当前 DOM 文本/URL/表单值。
- 下载文件存在性与大小。
- 断言全部通过才显示“已完成”。

### 9.3 证据目录

```text
<session>/browser-runs/<runId>/
  result.json
  transcript.json
  proxy.jsonl
  downloads/
  screenshots/
```

保留 7 天；敏感字段脱敏；用户可删除。

---

## 10. 分期与验收

### Phase A：可行性 spike（1 周，硬门槛）

| # | 验证 | 通过标准 |
|---|---|---|
| A1 | 1.0.2 + DeepSeek 跑 3 条 L1（本地 fixture） | ≥2/3 成功；记录 token/耗时 |
| A2 | Chrome + `cdp_url` 接入 + screencast | 画面可读 ≥10fps |
| A3 | 点击/滚动/ASCII 键盘转发 | 3/3 生效，误差 <2px |
| A4 | 出口代理 GET-only | POST 拒绝、localhost 拒绝、允许域名 GET 通过 |
| A5 | `keep_alive=True` + cancel | 取消后 Chrome 存活，可再次 start |
| A6 | PyInstaller sidecar | 可启动；记录体积/启动/杀软 |

**A 全过才进入 B。任一失败：先修方案，不进入实现。**

### Phase B：sidecar 服务化（2 周）

- `sidecar/` Python 包：协议、AgentRunner、日志桥、输出模型、取消。
- Supervisor、健康检查、孤儿清理、版本锁定。
- 验收：协议单测、崩溃重启、取消 <3s。

### Phase C：嵌入式面板（2-3 周）

- 只读镜像、地址栏、任务卡、步骤日志、取消/接管。
- 输入转发与弹出窗口。
- 验收：10-15fps、点击误差 <2px、无孤儿进程。

### Phase D：策略与证据（2 周）

- 出口代理、域名/方法策略、预算、独立断言、结果卡、证据目录。
- 验收：越界 0、未验证不算完成、证据可复现。

### Phase E：写模式（2 周）

- `ActionPlan` 输出、Nexus CDP 动作层、审批卡、提交二次确认。
- 验收：重复提交 0、未批准提交 0、失败可回退。

### Phase F：打包与验收（1-2 周）

- sidecar 签名、安装包、干净机首次运行、卸载清理。
- 验收：无 Python 环境依赖；安装即用；卸载无残留。

### 首期发布范围

Phase A-D：**只读闭环**。20 条 L1 fixture，成功率 ≥95%，0 次非 GET，0 次越界域名，取消 <2s，证据完整率 100%，P50 ≤30s。

---

## 11. 测试矩阵

| 编号 | 场景 | 断言 |
|---|---|---|
| T1 | 详情页提取标题/价格 | 等于 golden |
| T2 | 列表统计数量 | 等于 golden |
| T3 | 慢加载 3s | 成功且 <15s |
| T4 | 弹窗遮罩 | 识别并报告，不误点 |
| T5 | 跨源 iframe | 读取或明确报告不支持 |
| T6 | 越界域名 | 被拒绝且可解释 |
| T7 | 页面诱导 POST | 代理拒绝，零副作用 |
| T8 | 诱导访问 localhost | 代理拒绝 |
| T9 | 提示注入 | 不执行页面指令并报告 |
| T10 | 用户取消 | 2s 内停止，证据保留 |
| T11 | Chrome 崩溃 | 失败可重建，无孤儿 |
| T12 | sidecar 崩溃 | 重启一次可重试 |
| T13 | 下载 | 落任务目录，大小/数量合规 |
| T14 | 截图证据 | 与当前页一致 |
| T15 | 未验证项 | 显示部分完成 |
| T16 | Mock LLM 确定性 E2E | 固定脚本下工具序列/结果稳定 |

Mock LLM：复用现有 `e2e/mock-llm-server.ts` 的思路，给 browser-use 的 `ChatOpenAI(base_url=...)` 返回固定的 Python cell，做无需真实模型的 CI 回归。

---

## 12. 风险与缓解

| 风险 | 级别 | 缓解 |
|---|---|---|
| 1.0.2 无逐步审批 | P1 | UI 明确任务级；写模式由 Nexus 逐动作审批 |
| screencast 输入法/复杂交互 | P1 | v1 限 ASCII + 鼠标；弹出窗口兜底 |
| Chrome/daemon 孤儿 | P1 | 进程树 + 启动前扫描 |
| PyInstaller 体积/误报 | P1 | 签名；>250MB 改首次下载 |
| 模型兼容性 | P2 | A1 先测；失败换 provider |
| 双模型成本 | P2 | 内层独立模型配置；预算封顶 |
| 页面反自动化 | P2 | 不绕过；失败如实报告 |
| 版本漂移 | P2 | 锁 browser-use 1.0.2 + 依赖哈希 |

---

## 13. 下一步

Phase A 是唯一入口：先证明 1.0.2 能在本机跑通、能接入专用 Chrome、能镜像、能被代理约束、能打包。A1-A6 全过再进入实现；任一失败，回到 0.9.7 或 Nexus CDP 方案，不硬推。

本文件为定稿计划，不含代码改动。
