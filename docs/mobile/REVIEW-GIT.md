# Paseo 对齐：手机 Git 变更与 diff

2026-10-21，D:/Agent，基线 `97f41d3059821c7626320ea9ac3cf70cb5966e7e` 上的未提交工作树；单 agent 实施与本地核验，保留既有变更。参考 D:/paseo `6830c46e9a277af463515250db30f83edd9d16cd` 的 `git/changed-files-tree.tsx`、`diff-pane.tsx` 与 `diff-document/`。契约：[CONTRACT-GIT.md](./CONTRACT-GIT.md)。状态为本地实现/验证通过；生产验收未完成。

## 用户行为与源码

- 新增“会话 / 文件 / 变更”标签，保留聊天草稿和已选文件。变更列表显示分支，按暂存区、工作区、未跟踪分组，支持按文件路径筛选、清除和刷新。同一文件的暂存与未暂存内容分别查询，不把两个版本混在一起。
- 单文件统一 diff 显示旧/新行号、增删颜色与数量、hunk；默认自动换行，可切横向阅读。冗长 Git 文件头默认折叠，可打开“文件信息”。仅模式变化或重命名时保留信息，不显示伪空白。
- 删除、重命名、新文件与空文件可查看；二进制、超限、冲突、链接和保护路径有准确解释。旧 Host、非仓库、缺 Git、读取失败、版本过期和干净状态分别处理。离线保留已加载内容，重连重新检查；迟到响应不会覆盖新文件。

核心源码：`src/shared/remoteGit.ts`、`src/shared/remoteProtocol.ts`、`src/main/remote/WorkspaceGitService.ts`、`WorkspaceFileService.inspectOptional`、`RemoteBridge.ts`、`src/main/host/entry.ts`、`apps/mobile/src/WorkspaceGit.tsx`、`App.tsx`。无新增依赖。

## 只读边界

`git.status {workspace}` 返回分组条目与版本；`git.diff {workspace,path,area,version}` 只查询列表中相同版本的文件。没有任意命令/ref、暂存、丢弃、提交、推送入口。Main 在查询前后重新检查工作区授权，撤销后不返回在途结果。Git 在 Host 运行并登记现有进程监督器。

状态使用 porcelain v1 NUL 分隔而非按空格/换行猜文件名；参数独立传入、无 shell，literal pathspec 防止 `a[1].txt` 匹配其他文件。只取工作区内路径；授权仓库子目录不会展开同仓库外部 diff。可选索引锁关闭，检查确认查询前后 index 字节不变。HEAD、索引与文件 stat 签名绑定版本，预览前后验证，过期要求刷新。

Git 只读查询可能涉及自定义程序。本轮关闭 fsmonitor、external diff/textconv，并枚举与禁用 clean/process/required 过滤器；清理继承的 GIT_* 注入，禁用交互提示与延迟拉取对象。相关语义见 [Git status 文档](https://git-scm.com/docs/git-status)、[Git diff 文档](https://git-scm.com/docs/git-diff)。测试的 Git 为 2.55.0.windows.3；未承诺所有旧版本或自定义 Git 分发行为相同。

最多 500 条变更；状态命令输出上限 1 MiB，diff 上限 256 KiB / 5000 行；源码长行只展示前 4096 字符并提示。单 Git 子进程最多 7 秒，每请求命令预算 20 秒，最多 4 个并行查询，繁忙明确拒绝。路径/链接检查复用文件服务，包括缺失文件的父目录校验。此为可信本机文件系统上的防护，不声称对拥有本机文件系统控制权的攻击者提供原子沙箱。

## 验证

- `npm run test:remote`：**52 pass / 10 文件 / 45.67 秒**，包括 9 项新增 Git 高价值测试，以及原有本地加密 WebSocket、账号/PGlite、模型/幂等、会话和文件回归。
- 真实临时 Git 仓库测试 index/worktree 分离、未跟踪/空文件、删除/重命名、unborn/detached HEAD、linked worktree、子目录范围、literal 文件名、非 UTF-8、500 条上限/5000 行上限、合并冲突、授权撤销与 index 不变。
- 配置恶意 clean/process/fsmonitor/external diff/textconv，每个程序若执行会产生 sentinel；真实 Git 状态和 diff 正常返回，sentinel 不存在。
- 实际 App 浏览器 **28 项检查通过，无 pageerror**。使用本地账号 HTTP 拦截与本地加密 peer，Git 请求执行真实 WorkspaceGitService 与隔离仓库；不是公网或真实 Electron 连接。覆盖分组、筛选、index/worktree 内容分离、行号、320/390 点与横屏、文件信息折叠、换行/横向阅读、删除/新文件/二进制、阻塞旧 diff 后切换、过期版本、离线/重连、旧 Host、非仓库、干净、草稿保留与无任务重放。
- 实际 Electron 34.5.8 UtilityProcess smoke：经 RemoteBridge 执行 Git 状态与 staged/working diff，拒绝未授权目录和 commit 请求，index 不变；原文件、SQLite/jsdom/headless Word、崩溃恢复/进程清理与模型选择 smoke 同时通过。使用本地 SSE 模型夹具，不代表真实外部模型服务验收。
- 桌面 node/web、手机 typecheck，Electron build，Expo Web/iOS/Android JS/字节码导出通过。JS 导出不能替代签名包或真机运行。

证据：[完整回归](./evidence-2026-10-21-git/remote-all.log)、[浏览器结果](./evidence-2026-10-21-git/browser.json)、[真实 Host](../agent-host/evidence/mobile-git-2026-10-21.json)、[桌面构建](./evidence-2026-10-21-git/desktop-build.log)、[移动导出](./evidence-2026-10-21-git/mobile-build.log)。截图：[变更列表](./evidence-2026-10-21-git/git-changes-390.png)、[统一 diff](./evidence-2026-10-21-git/git-diff-wrap-390.png)。截图、仓库和账号均为测试数据。

## 发现与失败历史

1. 禁止 custom clean/process 等副作用，避免“查询 Git”执行仓库配置中的程序；支持 literal 文件名，防止 pathspec 扩大查询范围。
2. 修复过滤掉所有路径后仍显示“工作区干净”；现在明确提示有无法预览的变更。修复正文包含 `GIT binary patch` 被误判成二进制；仅匹配真实元数据行。修复非 UTF-8 diff 直接抛解码异常，改为准确的不可预览说明。
3. diff 行号解析按 hunk 剩余行数区分内容与文件头，源代码本身以 `+++`/`---` 开头仍正确计数。差异绑定路径、区域、版本与请求代次，不显示旧选择的正文。
4. 初次新增 Git 测试错误预期“范围外移入必须被阻止”。实际 scoped status 将它显示为新增；修正测试为验证仅返回目录内新文件内容、不包含原路径。保留 `git-first-failure.log`。
5. 首次浏览器过期版本场景在列表刷新仍在途时修改文件，拿到的是刷新后的新版本，测试期待冲突错误。现在先确认列表刷新结束，再修改并打开旧条目；完整链路重新验证。保留 `browser-first-failure.json/png`。
6. 最后查看截图后进一步折叠 Git 原始文件头，减少窄屏无关信息；仍保留明确展开入口，并重新构建与验证该交互。没有放宽产品权限或测试断言来放行。

## 未覆盖与后续

未发布公网、未生成新的 Windows 安装包、APK 或 TestFlight，真机键盘/锁屏/蜂窝/大字号仍待验收。无 stage/revert/commit、分支操作、PR、提交历史、实时监听、三方冲突解决、语法高亮、二进制 diff 或子模块内部展开。自定义 Git 内容转换器不运行，LFS 可能显示指针/原始文本差异或受大小限制。全部状态按显式刷新/重新进入获取；没有宣称完整复制 Paseo 的 Git 能力。
