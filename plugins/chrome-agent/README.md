# NEXUS Chrome Agent MVP

这个 Manifest V3 扩展装在你正在使用的 Chrome profile 里，通过现有的 NEXUS MCP 配置接入 Agent。每次配对只授权当前 HTTP(S) 主文档。关闭标签页、重新加载或导航到其他文档后，需要重新配对。

## 用当前 Chrome profile 验证

1. 在平时使用的 Chrome profile 打开 `chrome://extensions`，开启开发者模式，选择「加载已解压的扩展程序」，选中这里的 `extension` 目录。
2. 在 worktree 根目录运行下面的命令。它会启动临时 MCP 进程和本地测试页，并打印本轮配对 token。
3. 在刚才的 Chrome profile 打开输出里的本地 URL。点击工具栏里的 **NEXUS Chrome Agent**，粘贴 token，再点击 **Pair this tab**。
4. 终端会验证读取、定位、点击、复读和图片输出，并将截图写入 `test-results/chrome-agent-current-profile.jpg`。MCP 进程退出时连接也会关闭。

    bun plugins/chrome-agent/smoke.ts --current-profile

去掉 `--current-profile` 会用 Playwright 的隔离 Chromium 自动验证，截图写到 test-results/chrome-agent-chromium.jpg。该模式给临时扩展副本加入仅适用于 loopback 测试页的主机权限，用于在无工具栏的 headless Chromium 里配对。正式扩展仍通过 Chrome 工具栏的 `activeTab` 授权。

## 在 NEXUS 聊天里使用

项目 MCP 配置可放在 worktree 根目录的 `.nexus/mcp.json`。在配置中使用 `server.mjs` 的绝对路径，并把示例 token 换成下方命令生成的值。配置属于本地项目设置。

    node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"

    {
      "mcpServers": {
        "chrome": {
          "command": "node",
          "args": ["<absolute worktree path>/plugins/chrome-agent/server.mjs"],
          "env": { "NEXUS_CHROME_PAIR_TOKEN": "<64 lowercase hex characters>" },
          "alwaysLoad": true
        }
      }
    }

重新打开 worktree 的 NEXUS 聊天，打开目标网页并用同一个 token 配对。可以请 Agent「读取已配对的 Chrome 页面，找到按钮，点击后读取结果并截图」。`read_page` 返回可见文字和按钮、链接的 CSS 定位与标签，`click` 沿用 NEXUS 写入型 MCP 工具的审批流程，`screenshot` 返回 JPEG 图片块。

## 实现边界

- MCP 通过 stdio 接到 NEXUS。扩展通过本机 `127.0.0.1:17361` WebSocket 连接，握手同时检查扩展 Origin 和随机 token。同一 MCP 进程只接受一个配对。
- 读取和点击通过 `chrome.scripting` 在隔离世界执行，使用 Chrome 返回的 `documentId` 限定目标。点击检查元素唯一、标签匹配、可见、可用且中心点未被遮挡。MVP 使用 DOM `click()`，需要真实用户激活的控件、iframe 和 Shadow DOM 不在支持范围内。
- 截图只在采集时附加 `chrome.debugger`，对绑定标签页调用 `Page.captureScreenshot`，随后分离。Chrome 可能短暂显示调试提示。
- 扩展的 **Disconnect** 或停止 MCP 进程会结束配对。Chrome 里可以从扩展管理页移除扩展。

## 验证记录

- Windows 上的 Playwright 隔离 Chromium 已运行完整链路。测试用确定性模型适配器驱动真实 NEXUS query、MCP stdio、扩展配对、页面点击与 CDP 截图。它从首次读取结果选定按钮，验证点击触发一次审批，并检查重新读取结果和模型输入的 JPEG 图片块。
- 已验证未配对、非扩展 Origin、错误 token、标签不匹配和刷新后的旧文档均被拒绝。
- MCP 回归测试 20 项通过，Node 和 Web TypeScript 检查通过。
- 日常 Chrome profile 的验收需要在该 profile 加载解压扩展并在工具栏配对。隔离 Chromium 的自动运行使用仅限测试页的主机权限，日常 profile 使用 Chrome 自己的工具栏授权。
