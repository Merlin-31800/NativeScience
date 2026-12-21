# AI Browser 开发进度与交接

- 更新时间：2026-11-12
- 仓库：`D:\nexus`，分支 `feat/artifact-market`，HEAD `002abf5`
- 状态：**Phase A/B 通过；Phase C/D/E 已实现；Phase F sidecar + dir 打包与 packaged app 启动通过（2026-11-12）；portable/干净机待做；未 commit**
- 本轮性质：研究 + 方案 + Phase A spike；**未 commit、未 push**

---

## 1. 本轮完成内容

| 产物 | 路径 | 状态 |
|---|---|---|
| 技术与产品研究主报告 | `docs/product/AI_BROWSER_TECHNOLOGY_AND_PRODUCT_RESEARCH.md` | 完成（CONDITIONAL PASS） |
| 任务书存档 | `docs/product/prompts/AI_BROWSER_RESEARCH_BRIEF_2026-11-11.md` | 完成 |
| 实施计划（browser-use 1.0.2 路线） | `docs/product/AI_BROWSER_BROWSER_USE_PLAN.md` | 定稿；Phase A 结果已回写 |
| 开发与测试方案 | `docs/product/AI_BROWSER_DEV_TEST_PLAN.md` | 定稿；NL-01..24、AB-01..43、G29-G36 |
| UI 设计方案 | `docs/product/AI_BROWSER_UI_DESIGN.md` | 定稿 |
| Phase A 证据 | `docs/product/AI_BROWSER_EVIDENCE.md` | 完成（8/8 + 2 加固） |
| sidecar 骨架 | `sidecar/` | 可运行；依赖锁定 `uv.lock` |
| W0 spike 脚本 | `sidecar/spike/w0_*.py` | 9 个，全部可复跑 |

---

## 2. Phase A 结论（已实测）

**A-GATE 8/8 通过。**

| 项 | 结果 |
|---|---|
| 依赖 | browser-use 1.0.2 + browser-harness 0.1.13；Python 3.12.13 |
| Chrome | 156.0.8078.48 headless；`cdp_url` 接入成功 |
| screencast | 4s 390 帧（97.5fps，需限流）；帧 1264×705 |
| 输入 | 点击 1 次、键盘 `nexus`、滚动 600px |
| L1 模型任务 | **DeepSeek V4 Pro 3/3**；Flash 2/3（`thinking + tool_choice` 400） |
| 取消/保活 | `task.cancel()` 后 Chrome 存活；`stop()` 不杀外部 Chrome |
| 方法策略 | **CDP Fetch** 拦 HTTPS POST 成功；HTTP 代理看不到 CONNECT 隧道内方法 |
| 打包 | PyInstaller onedir 77MB、启动 0.36s；需 `--copy-metadata` |

### 三条必须记住的结论

1. **默认模型用 `deepseek-v4-pro`**。Flash 在 thinking 模式下与 browser-use 的 `tool_choice` 不兼容。
2. **方法/域名策略主层是 CDP `Fetch`**；HTTP 代理只做 CONNECT 主机白名单与 SSRF 辅助。
3. **Clash/TUN fake-IP（198.18.0.0/15）** 会被 `ipaddress` 判为私网；生产代理需解析策略，不能只靠 DNS。

---

## 3. 当前代码状态

### 已有（未提交）

```text
sidecar/
  pyproject.toml            # browser-use==1.0.2
  uv.lock
  .gitignore                # .venv/.spike/build/dist/*.spec
  src/nexus_browser_service/
    __main__.py             # version / smoke / serve
    protocol.py             # JSON-RPC 常量、错误码、版本
    server.py               # stdio NDJSON 服务、run 生命周期
    contracts.py            # BrowserResult / ActionPlan
    runner.py               # BrowserUseRunner + to_result
    log_bridge.py           # browser_use 日志 → task.event + 脱敏
    redaction.py            # 密钥/敏感字段脱敏
    config.py               # 模型配置（key 不进 repr）
    runtime_env.py          # 遥测关闭、secret env 清洗、pid 单实例守卫
  tests/                    # 23 个 pytest
  spike/w0_*.py             # Phase A 9 个验证脚本
  spike/w1_service_smoke.py # Phase B 真实链路 smoke
```

### 主进程/前端（Phase C/D/E）

```text
src/main/browser/
  BrowserProcess.ts     # Chrome/Edge 检测、headless 启动、DevToolsActivePort、进程树
  cdp.ts                # WebSocket CDP 连接、/json/list、page target
  cdpMirror.ts          # screencast、输入、evaluate、selector 解析
  cdpPolicy.ts          # CDP Fetch：GET/HEAD + 域名白名单
  SidecarClient.ts      # Python sidecar stdio JSON-RPC + 重启/错误
  BrowserHost.ts        # Chrome/sidecar/mirror/policy 编排、结果与状态
  planExecutor.ts       # ActionPlan 执行（需 approved；submit 必须显式）
  types.ts              # 共享类型转出
src/main/agent/tools/browserTools.ts   # browser_task / browser_plan / browser_execute_plan
src/shared/browserAgent.ts / browserCoords.ts
src/renderer/src/workspace/pane-content/BrowserAgentPane.tsx
e2e/browser-pane.e2e.spec.ts
```

### 尚未开始

- Phase F 剩余：electron-builder 安装包（网络阻断，见 Q-20）、干净机验收、签名。
- NL-01..24 全量未执行；3 条本地 fixture（repo/videos/flights）3/3 + 1 条真实窗口 E2E；真实站点未跑。
- 写模式的真实模型 plan smoke（sidecar 契约与执行器单测已过，真实模型未跑）。

---

## 4. Phase B 任务清单（下一次运行的入口）

先读：本文件、`AI_BROWSER_EVIDENCE.md`、`AI_BROWSER_DEV_TEST_PLAN.md`、`AI_BROWSER_BROWSER_USE_PLAN.md`、`AI_BROWSER_OPEN_QUESTIONS.md`。

按顺序实现：

| ID | 任务 | 验收 | 状态 |
|---|---|---|---|
| W1-01 | NDJSON JSON-RPC server + 版本握手 | 错误版本拒绝；正常握手返回版本 | ✅ 完成 |
| W1-02 | AgentRunner（browser-use 1.0.2 + ChatOpenAI + Browser(cdp_url, keep_alive=True)） | 单任务可跑；输出符合 schema | ✅ 完成 |
| W1-03 | 日志桥（logging → task.event，脱敏） | 事件流式到达；密钥不出现 | ✅ 完成 |
| W1-04 | 取消/超时（asyncio task.cancel） | 取消 <3s；partial；Chrome 保留 | ✅ 完成 |
| W1-05 | BrowserResult / ActionPlan Pydantic 契约 | 校验通过；缺证据拒绝 completed | ✅ 完成 |
| W1-06 | 健康/心跳/重启/孤儿清理 | 崩溃重启一次；无孤儿 | ✅ sidecar 侧完成（重启循环属 W3-02） |
| W1-07 | 遥测关闭、环境白名单 | `ANONYMIZED_TELEMETRY=false`；env 无密钥泄露 | ✅ 完成 |

测试：`sidecar/tests/` 的 pytest，覆盖 AB-07/08/10/11；不跑真实站点、不跑长任务。

### 4.1 Phase B 结果（2026-11-12）

- `uv run pytest -q` → **31 passed in 0.57s**。
- 真实链路 smoke（本地 fixture，非真实站点）：
  - `status=completed`，13.0s，`evidenceCount=1`，data 含商品名/价格。
  - `task.event` 10 条（phase/log），`secretLeaked=false`。
  - 第二个任务取消：`status=cancelled`，**0.03s**；Chrome 存活、CDP 仍应答。
- W1-06：`heartbeat` 通知（默认 5s，可 `NEXUS_BROWSER_HEARTBEAT_SECONDS` 调）、`shutdown` 取消 active run、`ProcessGuard` 拒绝双实例、`runs` 按 `NEXUS_BROWSER_MAX_RUNS`（默认 50）清理。
- W1-07：`prepare_runtime_environment` 强制 `ANONYMIZED_TELEMETRY=false`，并移除 `*_API_KEY/*_TOKEN/*_SECRET/AWS_*` 等 secret env；`BrowserUseRunner.run` 与 `serve_stdio` 都调用。
- 证据日志：`sidecar/spike/.spike/w1-smoke-w1b.log`（本地，gitignored）。
- 覆盖：AB-07 握手、AB-08 取消、AB-10 脱敏、AB-11 空证据拒绝 completed；新增心跳/关闭/剪枝/环境守卫测试。

### 4.2 Phase C/D/E 结果（2026-11-12）

- **Phase C**：`BrowserProcess` + `CdpMirror` + `SidecarClient` + `BrowserHost`；preload `browser` API；`BrowserAgentPane`；任务启动自动在右侧分屏打开面板。
  - `e2e/browser-pane.e2e.spec.ts`：真实 Electron 窗口 + 本地 sidecar + mock 模型，任务启动→面板可见→取消，**1 passed (6.8s)**。
- **Phase D**：`CdpPolicy` 用 CDP Fetch 强制读模式 GET/HEAD + 域名白名单；面板展示结果 summary、evidence、未验证项。
  - 单测：GET 放行、POST 拒绝、越界域名拒绝、data: 放行。
- **Phase E**：write 模式 sidecar 只产出 `ActionPlan`（`to_write_result`，`status=partial`，`unverified=["plan not executed"]`）；`browser_plan` + `browser_execute_plan` 工具；执行器要求 `approved`，submit 必须是显式 `plan.submit`，只支持 selector 目标。
- **NL fixture 探索**：repo/videos/flights 3/3 `completed`（8.6/16.8/12.2s，各 1 evidence）。关键修复：DeepSeek thinking 模式下 forced tool_choice 会 400，主进程对 `deepseek*` 默认传 `reasoning_effort=none` 后稳定。
- **用户协助（登录/验证码）**：`BrowserHost` 每 2s 探测 password/login URL/captcha 文本 → `waiting_user` + 面板提示 + “继续”；sidecar 任务取消，等待者收到 `blocked`；`resume` 以原目标+“用户已完成登录”重开任务。单测覆盖 host/pane。
- **W2/W3 补项**：JS 弹窗自动 accept 并上报；下载目录 `dataDir/browser-agent/downloads`；终态结果写入 `dataDir/browser-runs/<runId>/result.json`（主进程 evidenceWriter，测试注入内存 writer）。
- **UI（2026-11-12 追加）**：面板改用与聊天区一致的白色背景；地址栏 + 前进/后退/刷新/主页；设置→浏览器控制配置首页；侧栏「AI 浏览器」与新建页 “Open AI browser” 入口；TabBar 右上角新增“新建网页”。E2E 3/3。
- **网页铺满修复（2026-11-12）**：面板 `ResizeObserver`（120ms 防抖）→ `browser:viewport` → `Emulation.setDeviceMetricsOverride`，Chrome 页面视口跟随 pane 实际尺寸；覆盖后立即 `Page.captureScreenshot` 补一帧，避免静态页在缩放后仍显示旧宽高比的画面。图像与 pane 同宽高比缩放，不再出现上下/左右留白。窗口 2360×1256 ↔ 900×764 实测视口与图像帧同步变化（`test-results/browser-viewport-max.png`、`browser-viewport-small.png`）。
- **浏览器 UI 二轮（2026-11-12）**：四个导航按钮各自 `title`（后退/前进/刷新/主页），删除地址栏前无作用的装饰地球；tab 标题跟随站点名（`baidu`/`bing`/`github`），通过 `layout target.title` 持久化；地址栏按 Chrome `AutocompleteInput::Parse` 的分类思路解析（显式 scheme → URL；带点 host/端口 → URL；localhost/IPv4 → URL；常见裸站点补 `.com`；其余 Bing 搜索）；视口上报 `devicePixelRatio`，screencast 上限提到 3840×2160、质量 75，修复 1920 帧放大到 2360 CSS 像素造成的模糊。
- **站点图标（2026-11-12）**：`CdpMirror.getPageInfo` 读取 `link[rel~="icon"]`/`apple-touch-icon`（按 `sizes` 取最大），`BrowserHost` 主进程拉取图标并转 data URL（`/favicon.ico` 兜底、4s 超时、256KB 上限、只允许公网 http(s)、重定向逐跳校验、PNG/ICO/JPEG/GIF/SVG 嗅探）；`target.favicon` 持久化，TabBar 用 `<img>` 渲染，取不到时回退 Globe。实测 Google 32×32、Baidu 64×64 图标随站点切换（`test-results/browser-favicon-final.png`、`browser-favicon-baidu.png`）。
- **页面输入链路修复（2026-11-12）**：点击图片时先 `focus()` 视口，键盘事件才进 React 处理器；Enter 补 `windowsVirtualKeyCode/nativeVirtualKeyCode=13` 和 `text='\r'`，表单才能提交；`Page.windowOpen` 把 target=_blank 链接收拢到当前 pane 并关闭多余 page target；`Page.frameNavigated`/`Page.loadEventFired` 触发 URL/标题/favicon 刷新；任务结束（completed/cancelled/failed）后仍允许手动点击与输入。实测真实鼠标点击 Bing 搜索框→输入→Enter：页面跳到搜索结果，地址栏/标题/favicon 同步；点击百度「新闻」（target=_blank）后 pane 跟随到 news.baidu.com，Chrome 只剩一个 page target。
- **真实网页核心链路（2026-11-12）**：聊天入口已触发 `browser_task`；开发 runtime 下预热 100.2s 后任务 2.0s 进入 running，百度真实任务 157.2s 完成、4 条 evidence（搜索遇滑块后转百科），短任务 14.1s 完成。同一 Browser/daemon 跨任务复用；取消回合会调用 `browser.cancel` 释放槽位；`about:blank` 启动阶段显示加载态而非黑屏。
- **打包形态切换（2026-11-12）**：`scripts/stage-sidecar-runtime.mjs` 随包携带真实 CPython + site-packages + sidecar 源码，`resolveSidecarCommand` 优先 `runtime/python/python.exe -m nexus_browser_service serve`；打包版 sidecar/daemon 均使用该 runtime，短任务 completed 并返回 1 条 evidence（`D:\nexus-audit\ai-browser-real-web\packaged-short-task.json`）。不再依赖 PyInstaller exe 自举 daemon。
- **5 秒首反馈与 Todo 进度（2026-11-12）**：新增 `browser_progress` 会话事件；`browser_task` 每 750ms 轮询 `browser.state`，映射“启动浏览器/打开目标页面/执行网页任务/提取结果/整理结论”5 个阶段，复用 `TodoCard` 渲染，且与 Agent 自己的 `TodoWrite` 清单隔离。发送浏览器类请求时立即显示本地“理解任务”卡（不持久化、不绕过 Agent），真实进度到达后替换；打包版实测首反馈 0.99s，开发版 0.57s；真实进度卡在工具启动/审批等待期间保持。BrowserHost 在应用启动时预热 Chrome/CDP/mirror。**5 秒只承诺首反馈，不承诺完整结果。**

- **2026-11-13 冷启动预热收口**：sidecar 新增 `browser.ready`；启动预热遇到卡住的 daemon 会重试（2 次 × 120s），首个 browser_task 在引擎预热期间最多等待 45s 再开始，不再被 30s 启动看门狗误杀；`browser_task`/Agent 规则补充：列表页字段缺失时进详情页或用公开 API，B站影视用 hash 筛选 URL 或 PGC API，多分类拆成单独任务。
- **2026-11-13 移除浏览器独立 Todo 卡**：该卡是 5 段硬编码阶段（启动/打开/执行/提取/整理），多数任务走不到最后两段，且与 Agent 自己的 Todo 卡上下堆叠；已删除 `browser_progress` 事件/状态、乐观“理解任务”卡与 `browserIntent` 启发式。浏览器任务仍由 `browser_task` 工具行和 Agent 的 TodoWrite 卡呈现。
- **启动耗时日志与 30s 硬超时（2026-11-12）**：`browser-startup.log` 记录 `prewarm.start/prewarm.done/chrome.ready/cdp.ready/mirror.ready/task.startup.watch/task.startup.complete/task.startup.timeout`；sidecar `startup.log` 记录 `prewarm.run.* / run.browser.* / run.agent.*`。默认 30s（`NEXUS_BROWSER_STARTUP_TIMEOUT_MS`）内未收到 `agent_run` 即取消本轮、记录 `task.startup.timeout`、写失败结果并释放槽位，下一轮可直接开始。干净实测：Chrome 415ms、CDP 505ms、镜像 522ms、预热 14.6s；预热完成后任务 startup 1.07s、agent 14.5s 后 blocked（百度滑块），handoff 正常。
- **浏览器启动竞态修复（2026-11-12）**：上次 Chrome 退出遗留 `DevToolsActivePort`，新进程未写新文件前主进程会读到旧端口并永久 `fetch failed`（表现为地址栏回车无反应、页面空白）。`BrowserProcess.start()` 现在先删除旧端口文件，并在 `/json/version` 可访问后才返回；新增 2 条单测（旧文件清理、CDP 不可达超时报错）。
- **测试**：浏览器 bun **55 passed**；`tests/browser + chat_reducer` **84 passed**；布局 store **10 passed**；DOM（`BrowserAgentPane` 5 + `browserAddress` 6 + `browserIntent` 2）**13 passed**；sidecar pytest **36 passed**；`npx vitest run` **267 passed**；browser-pane E2E **3/3**；typecheck/build 通过。
- **真实窗口 E2E**：任务启动后切到 `code` 多 pane 模式，chat 与 browser **各约 509.5px 并排**；布局含 chat+browser_agent；截图 `test-results/browser-pane.png`。
- **全量 bun 基线**：`bun test tests/` **1702 pass / 15 fail / 1 error**。失败均为既有 Skill/docx 真实附件/WS E2E 超时；本轮未改相关文件。
- **Phase F**：sidecar PyInstaller 重建，`version`/`smoke`/`serve` 握手通过；`package.json` 增加 `build:sidecar` 与 `extraResources`；使用本地 Electron dist 离线打包 `--win dir` 成功，`release/win-unpacked/resources/sidecar` 含 sidecar；packaged app E2E 启动 bundled sidecar 通过（state idle，4.8s）；`--win portable` 产出 `release/NEXUS-AGENT 0.1.0.exe`（175MB）。签名/干净机安装/运行/卸载未做。

---

## 5. 复现命令

```bash
cd D:\nexus\sidecar
uv sync --python 3.12
uv run python -m nexus_browser_service version
uv run python -m nexus_browser_service smoke
uv run python -m nexus_browser_service serve   # stdio JSON-RPC

# Phase B 验证
uv run pytest -q
ANONYMIZED_TELEMETRY=false uv run python spike/w1_service_smoke.py   # 本地 fixture + 真实模型，约 10s

# Phase C/D/E 验证
bun test tests/browser/
npx vitest run tests/dom/BrowserAgentPane.domtest.tsx
npx playwright test --config e2e/playwright.config.ts -g browser-pane
npx playwright test --config e2e/playwright.config.ts -g packaged-browser
npm run typecheck
npm run build

# Phase F 离线 dir 打包（本机网络阻断在线下载时）
ELECTRON_OVERRIDE_DIST_PATH="D:\nexus\node_modules\electron\dist" npx electron-builder --win dir \
  --config.electronDist="D:\nexus\node_modules\electron\dist" --config.win.signAndEditExecutable=false

# Phase A spike（按需）
uv run python spike/w0_cdp_attach.py
uv run python spike/w0_screencast.py
uv run python spike/w0_input.py
uv run python spike/w0_fetch_policy.py
uv run python spike/w0_keep_alive.py
ANONYMIZED_TELEMETRY=false NEXUS_BROWSER_MODEL=deepseek-v4-pro uv run python spike/w0_agent_l1.py
uv run python spike/w0_proxy.py
uv run python spike/w0_proxy_chrome.py
```

模型配置从 `%APPDATA%\nexus-agent\agent-config.json` 读取；**不要把 key 写进仓库或日志**。

---

## 6. 无人值守约束

后续自动开发必须遵守：

- 不 commit、不 push、不创建 PR（用户未授权）。
- 改动限于 `sidecar/`、`src/main/browser/`、`src/main/agent/tools/browserTools.ts`、必要的 `src/main/index.ts`/`src/main/host`/`src/preload`/`src/shared`/`src/renderer` 接线与 `e2e/browser-pane.e2e.spec.ts`；不改无关模块。
- 不安装系统级依赖；Python 依赖只进 sidecar 的 uv 环境。
- 不跑真实站点长任务、不跑支付/登录流程。
- 遇阻或设计疑问写入 `docs/product/AI_BROWSER_OPEN_QUESTIONS.md` 并停止该子任务，不猜。
- 每完成一个阶段，更新本文件与 `AI_BROWSER_EVIDENCE.md`。

---

## 7. 本轮未验证 / 风险

- 真实站点（GitHub/B站/携程）、中文输入法、多 tab、下载、登录/验证码、30 分钟稳定性。
- **Phase F 未全完成**：`--win dir` 与 `--win portable` 均已产出（portable 175MB）；签名、干净机安装/运行/卸载未做（在线 electron-builder 下载仍会被网络阻断）。
- 全量基线非全绿：bun 15 fail/1 error（既有 Skill/docx/WS E2E）；vitest 已补齐 i18n 缺失键并更新过期断言，257 pass / 0 fail。
- 写模式真实模型 plan smoke 未跑；`planExecutor` 只支持 selector 目标，`Input.insertText` 对 React 受控输入可能不触发状态更新；upload 未实现。
- CDP Fetch 与 browser-use daemon 同时挂同一 target 的并发行为未验证。
- 生产代理的 fake-IP/DoH 解析策略未定。
- NL-01..24 全量未执行；已完成 3 条本地 fixture 探索（3/3）与 1 条真实窗口 E2E，真实站点未跑。
- `task.status.steps` 固定为 0（1.0.2 无逐步回调）；UI 不得把它当真实进度。
- 结构化 `BrowserResult` 已跑通 Phase B smoke + NL fixture 3/3（V4 Pro + reasoning_effort=none）；仍需更多样本与其他 provider 验证。
- 目标成功率/延迟/成本仍是待验证假设。

---

*本文件是会话压缩后的恢复入口；新会话先读它，再读证据与测试方案。*
