# AI Browser Phase A 证据记录

- 日期：2026-11-12
- 基线：`D:\nexus`，分支 `feat/artifact-market`，HEAD `002abf5`
- 性质：Phase A 可行性 spike；产物在 `sidecar/`，未提交
- 结论：**A-GATE 通过（8/8 + 2 项加固验证）**

---

## 1. 环境

| 项 | 值 |
|---|---|
| OS | Windows 11 10.0.26200 |
| Python | 3.12.13（uv 管理，sidecar 独立 venv） |
| uv | 0.11.21 |
| browser-use | 1.0.2 |
| browser-harness | 0.1.13 |
| Chrome | 156.0.8078.48（headless=new） |
| Playwright（仅测试） | 1.64.1 |

---

## 2. 结果总表

| ID | 验证 | 命令 | 结果 | 判定 |
|---|---|---|---|---|
| W0-01 | 依赖锁定与导入 | `uv sync --project sidecar`；`uv run python -m nexus_browser_service version` | browserUse 1.0.2；Python 3.12.13 | ✅ PASS |
| W0-02 | 3 条 L1 真实模型任务 | `NEXUS_BROWSER_MODEL=deepseek-v4-pro uv run python spike/w0_agent_l1.py` | 3/3 done；T1 4.4s/3 步、T2 10.1s/5 步、T3 5.5s/3 步 | ✅ PASS |
| W0-02b | Flash 兼容性 | 同上，默认 `deepseek-flash` | 2/3；T2 400 `Thinking mode does not support this tool_choice` | ⚠️ 不兼容 |
| W0-03 | Chrome + `cdp_url` 接入 | `uv run python spike/w0_cdp_attach.py` | Chrome 156；`Browser(cdp_url=...)` attach 成功；envKeys `BU_NAME/BU_OWN_BROWSER` | ✅ PASS |
| W0-04 | screencast | `uv run python spike/w0_screencast.py` | 动画页 4s 390 帧（97.5fps）；帧 1264×705 JPEG，9.9KB | ✅ PASS |
| W0-05 | 输入转发 | `uv run python spike/w0_input.py` | 点击 1 次；键盘输入 `nexus`；滚动 600px | ✅ PASS |
| W0-06 | HTTP 代理（urllib） | `uv run python spike/w0_proxy.py` | GET 200；POST 405；CONNECT localhost 403；CONNECT 允许域 200 | ✅ PASS（plain HTTP） |
| W0-06b | Chrome 走代理 | `uv run python spike/w0_proxy_chrome.py` | 页面加载成功，但 Chrome 升级 HTTPS 走 CONNECT，代理看不到 POST | ❌ 方法策略失效 |
| W0-06c | CDP Fetch 方法策略 | `uv run python spike/w0_fetch_policy.py` | GET 放行（Example Domain）；HTTPS POST 被拦（`Failed to fetch`）；3 allowed / 1 blocked | ✅ PASS |
| W0-07 | keep_alive + cancel | `uv run python spike/w0_keep_alive.py`；`w0_cancel.py` | `stop()` 不杀外部 Chrome；`task.cancel()` 后 Chrome 存活、CDP 可用 | ✅ PASS |
| W0-08 | PyInstaller | `pyinstaller --onedir --copy-metadata ...`；`dist/.../version`、`smoke` | 77MB；启动 0.36s；`smoke` 正常 | ✅ PASS |

---

## 3. 关键发现

### 3.1 模型兼容性：默认必须用 V4 Pro

- `deepseek-v4-pro`：3/3 通过，答案正确（商品名/价格、按钮数 2、标题）。
- `deepseek-flash`：2/3；计数任务在 thinking 模式下返回 400 `Thinking mode does not support this tool_choice`，不是浏览器链路问题。
- 结论：浏览器 Agent 默认 `deepseek-v4-pro`；Flash 如需使用，先过兼容性检查，或关闭 thinking/调整 tool_choice。该结论写入计划与测试方案。

### 3.2 方法白名单必须放在 CDP Fetch，而不是 HTTP 代理

- `--proxy-server` 只对 plain HTTP 可见方法；Chrome 对 `example.com` 自动升级到 HTTPS，走 `CONNECT` 隧道，代理无法区分隧道内的 GET/POST。
- `Fetch.enable` + `Fetch.requestPaused` 在浏览器解密后拦截：GET/HEAD 放行，POST 用 `Fetch.failRequest(BlockedByClient)` 拒绝，页面得到 `TypeError: Failed to fetch`。
- 结论：**CDP Fetch 是主策略层**；HTTP 代理保留为 CONNECT 主机白名单/SSRF 的第二层，不承担方法策略。

### 3.3 Clash/TUN fake-IP 会让 DNS 私网判定误杀

- 本机 `example.com` 解析为 `198.18.0.73`（Clash fake-IP）；Python `ipaddress.is_private` 为 True，代理误判为私网并拒绝。
- 处理：spike 把 `198.18.0.0/15` 视为 fake-IP 放行（仍受域名白名单约束）。
- 结论：生产代理不能只靠 DNS 私网判定；需要解析策略（DoH/系统解析器/显式排除 fake-IP）+ 主机白名单 + 拒绝字面 IP。

### 3.4 PyInstaller 需要显式复制包元数据

- 首次 `smoke` 失败：`PackageNotFoundError: genai_prices`；补 `pydantic_ai_slim` 后再次失败。
- 解决：`--copy-metadata` 复制 `genai_prices`、`pydantic-ai-slim`、`pydantic-graph`、`browser-use`、`browser-harness`、`openai`、`anthropic`、`mcp`、`google-genai` 等。
- 结果：77MB onedir，启动 0.36s，`smoke` 正常。

### 3.5 取消语义符合预期

- `Browser(cdp_url=..., keep_alive=True)`：`Browser.stop()` 不杀外部 Chrome。
- `asyncio.Task.cancel()` 取消 Agent.run 后，Chrome 存活、CDP 仍应答。
- 这为“取消/接管/继续”提供了基础。

---

## 4. 产物与复现

| 产物 | 路径 |
|---|---|
| sidecar 骨架 | `D:\nexus\sidecar\` |
| 依赖锁 | `D:\nexus\sidecar\uv.lock` |
| W0 脚本 | `D:\nexus\sidecar\spike\w0_*.py` |
| 模型任务日志 | `D:\nexus\sidecar\spike\.spike\w0-02.log`、`w0-02-pro.log` |
| 代理日志 | `D:\nexus\sidecar\spike\.spike\w0-06-proxy.jsonl` |
| screencast 帧 | `D:\nexus\sidecar\spike\.spike\frame-w0-04.jpg` |
| PyInstaller 产物 | `D:\nexus\sidecar\dist\nexus-browser-service\` |

> `.spike/` 与 `dist/` 在 `sidecar/.gitignore` 中；本文保留命令与结论，原始日志留在本地。

---

## 5. 未验证 / 限制

- 未做真实站点（GitHub/B站/携程）测试；只用本地 fixture 与 example.com。
- 未做中文输入法、拖拽、右键菜单、文件选择框。
- 未把 CDP Fetch 策略与 browser-use 的 daemon 同时挂同一 target 做长时间并发验证。
- 未在打包后的 exe 里跑完整 Agent（只跑 `version`/`smoke`）。
- 未做多 tab、下载、弹窗、登录页、验证码。
- 未做 30 分钟稳定性与内存增长测试。
- 未提交任何代码。

---

## 6. Phase B（W1-01..07，2026-11-12）

### 6.1 命令与结果

| 命令 | 结果 |
|---|---|
| `cd D:\nexus\sidecar && uv run pytest -q` | **31 passed in 0.57s** |
| `ANONYMIZED_TELEMETRY=false uv run python spike/w1_service_smoke.py` | run1 `completed`；run2 `cancelled`；Chrome 存活 |
| `python -m nexus_browser_service serve` | 由 `tests/test_stdio.py` 覆盖 NDJSON 握手 + 单实例锁 |

### 6.2 真实链路 smoke（本地 fixture，非真实站点）

```json
{
  "phase": "completed",
  "status": "completed",
  "summary": "已打开页面并读取商品名称和价格。",
  "evidenceCount": 1,
  "elapsedSeconds": 13.0,
  "eventCount": 10,
  "eventTypes": ["log", "phase"],
  "secretLeaked": false,
  "chromeAlive": true
}
```

取消第二个任务：

```json
{
  "cancel": {"ok": true, "status": "cancelled"},
  "cancelSeconds": 0.03,
  "chromeAlive": true,
  "cdpAnswers": true
}
```

原始日志：`D:\nexus\sidecar\spike\.spike\w1-smoke-w1b.log`（gitignored）。

### 6.3 覆盖

- **AB-07 版本握手**：错误 protocolVersion → 1001；错误 browser-use 版本 → 1002；未 initialize 调 task.start → 1003。
- **AB-08 取消**：`task.cancel` <3s；结果 `cancelled`；Chrome 保留；FakeRunner 取消标记为真。
- **AB-10 脱敏**：已知 key、`sk-...`、`Bearer ...`、`password:` 全被替换；smoke 中 `secretLeaked=false`。
- **AB-11 空证据**：`BrowserResult(status="completed")` 被 Pydantic 拒绝；服务收到该形状时降级为 `failed`。
- **W1-06**：`heartbeat` 通知（默认 5s）、`shutdown` 取消 active run、`ProcessGuard` 拒绝双实例、`runs` 按 `NEXUS_BROWSER_MAX_RUNS`（默认 50）清理。
- **W1-07**：`prepare_runtime_environment` 强制 `ANONYMIZED_TELEMETRY=false`，移除 `*_API_KEY/*_TOKEN/*_SECRET/AWS_*` 等 secret env；`BrowserUseRunner.run` 与 `serve_stdio` 都调用。

### 6.4 新增模块

```text
sidecar/src/nexus_browser_service/
  protocol.py   server.py   contracts.py
  runner.py     log_bridge.py   redaction.py   config.py
  runtime_env.py
sidecar/tests/  （31 个测试）
sidecar/spike/w1_service_smoke.py
```

### 6.5 限制

- `task.status.steps` 固定为 0：1.0.2 没有逐步回调，UI 不得把它当真实进度。
- 结构化 `BrowserResult` 目前只有 2 个 V4 Pro 样本；需要更多样本与其他 provider。
- supervisor 侧重启循环（W3-02/Nexus main）未做；W1-06 只做 sidecar 侧。
- `ProcessGuard` 不清理外部 Chrome/daemon 孤儿；后者由 Nexus main 进程树管理。
- 未做 stdio 长连接并发/背压；当前一次只允许一个 active run。
- 未提交任何代码。

---

## 7. Phase C/D/E（2026-11-12）

### 7.1 实现

- Phase C：`BrowserProcess`、`cdp.ts`、`CdpMirror`、`SidecarClient`、`BrowserHost`；preload `browser` API；`BrowserAgentPane`；App 在任务启动时右侧分屏打开面板。
- Phase D：`CdpPolicy`（CDP Fetch，读模式 GET/HEAD + 域名白名单）；面板展示 summary/evidence/未验证项。
- Phase E：sidecar write 模式只产出 `ActionPlan`；`browser_plan` / `browser_execute_plan` 工具；`planExecutor` 要求显式 approval，submit 必须是 `plan.submit`。

### 7.2 门禁结果

| 命令 | 结果 |
|---|---|
| `bun test tests/browser/` | **38 passed** |
| `npx vitest run tests/dom/BrowserAgentPane.domtest.tsx` | **4 passed** |
| `npx playwright test --config e2e/playwright.config.ts -g browser-pane` | **3 passed (16.1s)** |
| `npx playwright test --config e2e/playwright.config.ts -g packaged-browser` | **1 passed (4.8s)** |
| `npm run typecheck` | **0 errors**（node + web） |
| `npm run build` | **✓ built**（先 `npm run native:repair`） |
| `cd sidecar && uv run pytest -q` | **34 passed** |
| `bun test tests/`（全量） | **1702 pass / 15 fail / 1 error / 11 skip** |
| `npx vitest run`（全量） | **258 pass / 0 fail**（43 files） |
| `npm run package` / `npx electron-builder --win dir` | **失败：网络下载超时**（见 7.6） |

### 7.3 Phase C 证据

- 真实 Electron E2E：任务启动 → 右侧 `browser-agent-pane` 可见 → 状态 running → 取消；`1 passed (6.8s)`。
- E2E 断言聊天与浏览器并排：chat pane 与 browser pane 各约 **509.5px**；布局同时包含 `chat` 与 `browser_agent`；截图 `test-results/browser-pane.png`。
- packaged app E2E：`release/win-unpacked/NEXUS-AGENT.exe` 启动后 `browser.state()` 为 idle，说明 `resources/sidecar` 被正确解析并启动。
- 实现细节：应用默认 `workMode='cowork'` 是单 pane 视图，浏览器任务启动时切到 `code` 多 pane 模式，再右侧 split；否则 split 布局不会渲染。
- 浏览器单测覆盖：Chrome 启动参数/端口、CDP screencast/输入/selector、JS 弹窗自动处理、下载目录、sidecar NDJSON/重启/错误、BrowserHost 编排/取消/plan 执行/登录 handoff/证据写入、坐标映射。
- 登录/验证码 handoff：`BrowserHost` 探测到 password input / login URL / captcha 文本后取消 sidecar 任务、切 `waiting_user`、等待者收到 `blocked`；面板显示提示与“继续”；`resume` 以原目标重开。DOM 测试覆盖提示与继续按钮。
- UI E2E（3/3）：任务启动后 chat 与 browser 并排；手动浏览地址栏可见并加载 `about:blank`；设置→浏览器控制可保存首页；TabBar“新建网页”按钮可见。

### 7.4 Phase D 证据

- `CdpPolicy` 单测：GET 放行、POST 拒绝（`BlockedByClient`）、越界域名拒绝、`data:` 放行、`Fetch.enable/disable` 发令正确。
- BrowserHost 测试断言 executePlan 期间 `Fetch.disable` 后重新 `Fetch.enable`。

### 7.5 Phase E 证据

- sidecar `to_write_result`：`status=partial`、`data` 含 plan、`unverified=["plan not executed"]`；无 plan → failed。
- 工具测试：`browser_task` 拒绝 write；`browser_plan` 发 `mode=write`/`readOnly=true`；`browser_execute_plan` 校验 JSON 并发送 `executePlan`。
- 执行器测试：click/type/select/submit；无 approval 拒绝；submit 混入普通步骤拒绝；selector 不存在拒绝。
- 限制：只支持 selector 目标；`Input.insertText` 对 React 受控输入可能不触发状态；upload 未实现；真实模型 write-plan smoke 未跑。

### 7.6 Phase F 证据与剩余项

- sidecar PyInstaller 重建后：
  - `version` → browserUse 1.0.2、Python 3.12.13。
  - `smoke` → `{ok:true, agent:'Agent', browser:'Browser'}`。
  - `serve` 握手 → `initialize` 返回 protocolVersion 1/browserUseVersion 1.0.2；`shutdown` 返回 ok。
- `package.json` 已加 `build:sidecar`、`prepackage` 调用、`extraResources: sidecar/dist/nexus-browser-service → resources/sidecar`；`npmRebuild:false`（本机 native 由 `ensure-electron-native` 修复）。
- **离线 dir 打包成功**：
  - 命令：`ELECTRON_OVERRIDE_DIST_PATH=node_modules/electron/dist npx electron-builder --win dir --config.electronDist=node_modules/electron/dist --config.win.signAndEditExecutable=false`
  - 产物：`release/win-unpacked/NEXUS-AGENT.exe`；`release/win-unpacked/resources/sidecar/nexus-browser-service.exe` 可运行（version/smoke）。
  - `afterPack` 报 `{"event":"packaged_native_verified","ok":true}`。
- **packaged app E2E 通过**：`e2e/packaged-browser.e2e.spec.ts` 启动 `release/win-unpacked/NEXUS-AGENT.exe`，`browser.state()` 返回 `{"status":"idle"}`，无 error；`1 passed (4.8s)`。
- 本轮修掉一个真实打包缺陷：packaged exe 的 `resolveSidecarCommand` 漏了 `serve` 子命令，导致 sidecar 以 code 2 退出；已补 `args:['serve']` 并加 runtime dir 隔离。
- **portable 打包**：`--win portable` 产出 `release/NEXUS-AGENT 0.1.0.exe`（175MB）；未做干净机安装/运行/卸载与签名验证。
- **剩余**：代码签名、干净机安装/运行/卸载验收；在线 `npm run package` 仍会因 electron-builder 下载源被网络阻断（离线命令已记录）。

### 7.7 全量 bun 基线失败（非本轮改动）

- bun：Skill 校验/渐进披露、真实 docx 附件 20、Word 页眉页脚 TDD、服务器网关/子代理 WS E2E 超时。
- vitest 基线（zh-TW/ja/ko/es/fr/de 缺 `taskAwaitingBadge`；ApprovalCard 旧文案断言）已在本轮补齐/更新，**258 pass / 0 fail**。
- 本轮未修改上述 bun 失败相关文件（docx/skill/server）；浏览器模块测试全绿。

### 7.8 限制

- 真实站点、中文输入法、多 tab、下载、登录/验证码、30 分钟稳定性未验证。
- NL-01..24 全量未执行；仅 3 条本地 fixture 探索（7.9）3/3。
- CDP Fetch 与 browser-use daemon 同 target 并发未验证。
- 生产 fake-IP/DoH 解析策略未定。
- portable/NSIS 安装器、签名、干净机验收未做。
- 未提交任何代码。

### 7.9 NL 本地 fixture 探索（3 条）

命令：`ANONYMIZED_TELEMETRY=false NEXUS_BROWSER_REASONING_EFFORT=none uv run python spike/nl_fixture_smoke.py`

| 任务 | 结果 | 耗时 | 证据 |
|---|---|---|---|
| NL-repo：仓库名 + star | completed | 8.6s | 1 |
| NL-videos：按播放量前 3 标题 | completed | 16.8s | 1 |
| NL-flights：最低价航班号+价格 | completed | 12.2s | 1 |

**关键发现**：未设置 `reasoning_effort=none` 时，DeepSeek V4 Pro/Flash 会间歇性返回
`ModelRequestRejectedError: Thinking mode does not support this tool_choice`（同一 fixture 曾 2/3、1/3）。
设置 `reasoning_effort=none` 后 3/3 completed，且耗时下降。主进程已对 `deepseek*` 默认传
`reasoningEffort: 'none'`（可用 `NEXUS_BROWSER_REASONING_EFFORT` 覆盖）。

日志：`sidecar/spike/.spike/nl-fixture-smoke*.log`（本地，gitignored）。

**限制**：fixture 是静态页，不等于真实 GitHub/B站/携程；未覆盖登录/验证码/反爬/多标签。

### 7.10 网页铺满与启动竞态（2026-11-12）

- **铺满链路**：`BrowserAgentPane` 用 `ResizeObserver` 观察视口容器（120ms 防抖）→ `api.setViewport` → preload `browser:viewport` → `BrowserHost.setViewport` → `CdpMirror.setViewport`（`Emulation.setDeviceMetricsOverride`，宽高限制 320..3840 / 240..2160）。覆盖后同一方法立即 `Page.captureScreenshot` 并回调一帧，因为静态页在仅改设备指标时不会重绘，旧宽高比帧会继续被 `object-contain` 播放。screencast 上限 3840×2160，帧比例始终等于 pane 比例。
- **实测**：窗口最大化时 pane 2360×1256，帧 2360×1256（1:1）；Win32 恢复到 1100×900 后 pane 900×764，帧 900×764；两种尺寸下 `img` 元素与 pane 完全同尺寸，无留白。截图 `test-results/browser-viewport-max.png`、`test-results/browser-viewport-small.png`（gitignored）。
- **启动竞态**：旧 `%APPDATA%\nexus-agent\browser-agent\profile\DevToolsActivePort` 指向已退出 Chrome；`BrowserProcess.start()` 直接读取旧文件导致 `browser:navigate` 永久 `TypeError: fetch failed`。修复为先删端口文件、再等新文件、再探活 `/json/version`；实测修复后地址栏导航成功（`cn.bing.com`）。
- **测试**：`bun test tests/browser/` 41 pass（含 mirror 补帧断言）；`BrowserAgentPane.domtest.tsx` 4 pass；`npm run typecheck`、`npm run build`、离线 `--win dir` 打包通过。

### 7.11 地址栏解析、标签标题与清晰度（2026-11-12）

- **Chrome 调研**：Chromium `components/omnibox/browser/autocomplete_input.cc` 的 `AutocompleteInput::Parse()` 先把输入交给 `url_formatter::FixupURL`；显式 scheme、带已知 TLD 或端口的 host、localhost/IPv4/IPv6 归为 URL；无 scheme 的裸单词（如 `google`）归为 UNKNOWN，由自动补全建议决定，用户没有选择时通常落到搜索。空格/多词按 QUERY 处理。
- **本实现**（`browserAddress.ts`）：显式 `http/https/about/chrome` → 原样；`localhost:3000`、`127.0.0.1:8080` → `http://`；带点 host（`github.com/openai`）→ `https://`；常见裸站点（google/baidu/github/bilibili/youtube/zhihu/weibo/taobao/jd/douyin/bing/x/twitter）补全 `.com`；其余单词或短语 → `https://www.bing.com/search?q=...`。测试 6 条覆盖上述分支。
- **标签标题**：`browser_agent` 的 tab target 增加持久化 `title`；面板在 `state.url/title` 变化时写入站点名（`cn.bing.com`→`bing`，`www.github.com`→`github`），`TabBar` 的 `getTabTitle` 优先显示它，未加载时显示“新网页”。实测地址栏输入 `baidu` 后两个浏览器 tab 均显示 `baidu`，地址栏为 `https://www.baidu.com/`。
- **工具栏**：后退/前进/刷新/主页各自 `title`，删掉地址栏前的装饰地球（`form svg` 数量实测 0）；不再依赖 pane 根节点的 `title`，避免所有图标显示同一提示。
- **清晰度**：原链路 pane 2360×1256 但 screencast 上限 1920，帧被放大 1.23× 后模糊；现在上报 `window.devicePixelRatio` 作为 `deviceScaleFactor`，screencast 上限 3840×2160、JPEG 质量 75，DPR=1 下帧与 pane 均为 2360×1256（1:1）。截图 `test-results/browser-ui-2.png`。
- **测试**：`bun test tests/browser/ tests/layoutStore.test.ts` 51 pass；`npx vitest run` 264 pass；browser-pane E2E 3/3；typecheck/build/离线打包通过。

### 7.12 站点 favicon（2026-11-12）

- **Chrome 机制**：标签图标不是从域名猜的。渲染进程把页面声明的图标 URL（`<link rel="icon">`、`shortcut icon`、`apple-touch-icon`，按 `sizes` 选最佳）交给浏览器 FaviconService；没有声明时回退同源 `/favicon.ico`；下载后按页面 URL 缓存，标签栏读取该页面已解析的图标。Chrome 的 favicon 缓存同时供历史记录/书签使用。
- **本实现**：`CdpMirror.getPageInfo()` 在页面上下文按 `rel~="icon"` / `rel~="apple-touch-icon"` 收集并按 `sizes` 降序取最大，返回 `iconUrl`；`BrowserHost.refreshPageInfo()` 先更新 URL/标题并清空旧图标，再异步解析图标，用页面 URL 和当前 URL 比对防止迟到图标写错 tab。
- **取图安全/边界**（`src/main/browser/favicon.ts`）：只允许公网 `http(s)` 和 `data:image/*`；拒绝 localhost、`.local/.internal`、127/10/192.168/169.254/172.16-31；重定向手动跟随最多 3 跳且每跳重新校验；4s 超时、`content-length` 预检 + 流式 256KB 上限；MIME 优先信 `image/*`，否则按 PNG/ICO/JPEG/GIF 魔数嗅探，HTML 错误页丢弃；结果转 data URL，按图标 URL 缓存 64 条。
- **UI**：`browser_agent` target 增加 `favicon` 并持久化；`TabBar` 有图标时渲染 14px `<img>`，没有时回退原来的 Globe；`setBrowserMeta` 同时更新 title/favicon，同值不重建布局。
- **实测**：Google 页面 tab 显示 32×32 `image/x-icon`，切到 Baidu 后变为 64×64 百度图标，标题同步 `google`/`baidu`；截图 `test-results/browser-favicon-final.png`、`test-results/browser-favicon-baidu.png`。
- **测试**：`tests/browser/favicon.test.ts` 10 条（候选顺序、MIME 嗅探、data URL、超限、HTML、私网拒绝、重定向逃逸、content-length）；`bun test tests/browser/` 51 pass；`bun test tests/browser/ tests/layoutStore.test.ts` 61 pass。
- **限制**：多个浏览器 tab 仍共享同一个 Chrome 页面，因此同时打开的多个站点 tab 会显示同一个图标；真正独立多标签需要按 tab 隔离 BrowserHost/Chrome target。

### 7.13 页面点击/回车与导航跟随（2026-11-12）

- **根因 1（键盘）**：视口 div 有 `tabIndex`，但点击 `<img>` 不会自动把焦点给它，React `onKeyDown` 收不到按键；Enter 事件只带 `key/code`，Chrome 不执行表单默认动作。修复：图片 `onMouseDown` 时 `viewportRef.focus()`；Enter/退格/Tab/方向键补 `windowsVirtualKeyCode`+`nativeVirtualKeyCode`，Enter 额外带 `text='\r'`。CDP 实测带 VK13+`\r` 后 Google 搜索会提交，不带时只触发 keydown/keyup。
- **根因 2（新标签）**：点击 `target=_blank` 链接时 Chrome 新建 page target，Nexus 镜像仍停在原 target，看起来像点击没反应。修复：`CdpMirror` 上报 `Page.windowOpen`，`BrowserHost.followWindowOpen` 在主 pane 重新导航到该 URL，500ms 后通过 `/json/close/<id>` 关闭多余 page target。
- **根因 3（状态回写）**：页面自身的跳转（表单提交、站内链接）不经过 `browser.navigate`，地址栏/标题/favicon 不更新。修复：`Page.frameNavigated`（仅主 frame）与 `Page.loadEventFired` 触发 150ms 防抖 `refreshPageInfo`。
- **根因 4（任务后锁死）**：`interactive` 只允许 idle/running/waiting_user，AI 任务结束后 completed/cancelled/failed 状态下点击被前端静默丢弃。修复为仅 starting/running 锁定，等待登录和任务结束后都可手动操作。
- **真实窗口证据**：真实鼠标点击 Bing 搜索框（页面坐标 652,277）→ 输入 `nexus input test` → 回车，页面进入 `cn.bing.com/search?q=nexus+input+test`，`browser.state()` 的 url/title/favicon 同步更新；点击百度「新闻」（target=_blank）后 `browser.state().url=https://news.baidu.com/`，Chrome page target 只剩 1 个。
- **测试**：`bun test tests/browser/` 53 pass（新增 Enter VK/text、windowOpen、frameNavigated 用例）；DOM 4 pass（点击图片聚焦视口、completed 后仍可点击）；`bun test tests/browser/ tests/layoutStore.test.ts` 63 pass；`npx vitest run` 264 pass；browser-pane E2E 3/3。

### 7.14 真实网页核心链路与打包运行时（2026-11-12）

- **真实任务成功样本（开发 runtime）**：聊天输入“在百度里找下散兵的信息”后 AI 调用 `browser_task`；百度主站搜索被滑块验证码拦截，自动转到百度百科词条，任务 `completed`，耗时 157.2s，返回 4 条 evidence（百科 URL + 引文），并明确列出未验证项。短任务 `example.com` 在已预热 daemon 上 14.1s 完成、1 条 evidence。
- **启动耗时定位**：daemon 日志空、进程单线程 `Wait: Executive`、py-spy 无 Python 帧、CPU 0.016s；同一 Chrome CDP 地址手工启动 daemon 仅 0.03s。慢在子进程进入 Python 之前的原生等待，不是 Chrome/WebSocket/模型；符合安全软件扫描隐藏子进程的模式（机器有 Windows Defender 与 hash 命名的 ApexHelper 常驻进程）。60s 只是 browser-use 默认等待上限，不是根因。
- **启动预热 + 常驻复用**：Chrome 启动后 `BrowserHost` 调用 sidecar `browser.prewarm`；`BrowserUseRunner` 缓存同一个 `Browser`，首次 `ensure_daemon(wait=180)` 冷启动，后续任务复用。实测预热 100.2s（用户浏览期间），任务发出后 2.0s 进入 running；短任务 14.1s 完成；不再每任务重建 daemon。
- **取消释放**：聊天回合被取消时，`browser_task` 的 wait 与 `AbortSignal` 竞速并调用 `browser.cancel`，避免取消后浏览器槽位被占用；新增单测覆盖。面板在 `about:blank`/starting 阶段显示“正在启动浏览器，等待页面加载…”加载态，不再显示黑屏。
- **打包形态切换**：不再用 PyInstaller exe 自举 daemon；`scripts/stage-sidecar-runtime.mjs` 随包携带真实 CPython + venv site-packages + sidecar 源码，`resolveSidecarCommand` 优先使用 `resources/sidecar/runtime/python/python.exe -m nexus_browser_service serve`，并设置 `PYTHONPATH`。打包后实测 sidecar 与 daemon 命令行均为该 runtime Python；打包版短任务 `completed`、1 条 evidence（记录 `D:\nexus-audit\ai-browser-real-web\packaged-short-task.json`）。
- **测试**：`bun test tests/browser/` 55 pass；sidecar pytest 36 pass；DOM 5 pass；`npx vitest run` 265 pass；typecheck/build/离线打包通过。
- **限制**：首次预热仍受本机安全扫描影响约 100s（发生在用户浏览阶段，可用加载态覆盖）；真实登录/CAPTCHA 接管、多标签独立页面、NL-01..24 全量仍未验证。

### 7.15 5 秒首反馈与浏览器 Todo 进度（2026-11-12）

- **事件**：新增 `browser_progress` AgentEvent（runId/phase/label/todos/status/startedAt/elapsedMs），由 `browser_task` 等待期间每 750ms 轮询 `browser.state` 生成；状态映射为启动浏览器、打开目标页面、执行网页任务、提取结果、整理结论 5 个阶段。完成/取消/错误发终态。
- **隔离**：`chatReducer` 增加独立 `browserProgress`，不覆盖 Agent 的 `todos`；下一回合/清空/加载历史重置，`status_change`/`turn_snapshot` 保留完成卡。
- **首反馈**：发送浏览器类提示时，`ChatPane` 立即插入本地“理解任务”Todo 卡（不持久化、不执行、不绕过 Agent）；真实进度到达后替换；浏览器工具启动后取消 8 秒自动清除并保持到真实进度。打包版实测 **0.99s** 出现首反馈卡，开发版 **0.57s**；工具启动/审批等待期间卡片保持，真实进度显示 5 个阶段。
- **预热**：`BrowserHost.prewarm()` 在应用启动时启动 Chrome/CDP/mirror，sidecar daemon 预热仍异步进行；浏览器任务不再承担 Chrome 冷启动。
- **测试**：`bun test tests/browser/ tests/chat_reducer.test.ts` **81 pass**（含进度阶段、取消、reducer 隔离）；DOM `BrowserAgentPane` 5 + `browserAddress` 6 + `browserIntent` 2；`npx vitest run` **267 pass**；typecheck/build/离线打包通过。
- **口径**：5 秒只保证首反馈，不保证搜索+总结完成；browser-use 1.0.2 无逐步回调，进度是粗粒度阶段，不伪造步数。

### 7.16 启动耗时日志与 30s 硬超时（2026-11-12）

- **逐段耗时（干净开发实例）**：`prewarm.start` → Chrome 就绪 **415ms** → CDP **505ms** → 镜像 **522ms** → sidecar 接受预热请求 **524ms**；sidecar 日志 `prewarm.run.start` → `prewarm.run.ready` **14.6s**；预热完成后任务 `task.startup.complete` **1.07s**，`run.browser.ready` **16ms**，`run.agent.done` 14.5s（百度滑块 blocked）。说明 Chrome/CDP/镜像是亚秒级，唯一慢段是 browser-harness daemon 子进程的原生启动。
- **日志位置**：主进程写 `%APPDATA%\nexus-agent\browser-startup.log`（测试 userData 同理），事件包括 `prewarm.*`、`chrome.ready`、`cdp.ready`、`mirror.ready`、`task.startup.watch`、`task.startup.complete`、`task.startup.timeout`、`task.startup.result|failed|cancelled`。sidecar 写 `<userData>/browser-service/startup.log`，事件包括 `prewarm.run.*`、`run.browser.*`、`run.agent.*`。
- **30s 硬超时**：`BrowserHost.startupTimeoutMs`（默认 30000，`NEXUS_BROWSER_STARTUP_TIMEOUT_MS` 可覆盖）从任务开始计时；30s 内未收到 sidecar `agent_run` 就记录 `task.startup.timeout`、取消 sidecar 任务、停止策略、写入 failed 结果并 resolve waiter，状态变为 failed，下一轮可直接开始。单测覆盖“引擎未启动 → 30ms 内失败并 cancel”。
- **真实结果**：预热完成后任务 2.0s 进 running；百度滑块触发 `blocked`，状态 `waiting_user`，handoff 提示和验证码 URL 正常；Todo 卡显示 3 项完成、2 项待完成、“等待你完成验证/操作”，不再假完成。
- **测试**：BrowserHost 8 pass（含 30s 超时、blocked handoff、验证码 URL 导航）；`tests/browser + chat_reducer` 84 pass；vitest 267 pass；typecheck/build 通过。
- **限制**：daemon 原生启动仍受本机安全软件/进程环境阻塞；预热把它移到用户浏览阶段，若用户立即发任务仍可能等待，超过 30s 会快速失败而不是挂住。彻底解决需白名单/签名或常驻服务。

---

*结论：Phase A/B 通过；Phase C/D/E 已实现并通过浏览器/面板/sidecar 定向测试、真实窗口 E2E、packaged app sidecar 启动 E2E 与 3 条 NL fixture 探索（3/3）；Phase F 的 dir 打包完成，portable/干净机待做；NL-01..24 全量未执行。*
