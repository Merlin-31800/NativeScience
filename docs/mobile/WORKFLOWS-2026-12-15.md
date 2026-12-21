# Native Science 手机工作流验收 · 2026-12-15

本轮覆盖手机应用以及同一产品电脑端的授权、文件、Git、调度和审批服务。旧版对照见 [Paseo 特性与界面对照](./PASEO-PARITY.md)。参考 [Paseo 固定版本](https://github.com/getpaseo/paseo/tree/5bf93c0ea61aa9004a198f55951aa82003888798/packages/app/src)。本轮没有更改 NNScholar，没有发布到公网。

## 使用入口

1. 更新 Native Science 电脑端和手机端。在电脑「设置 → 手机与远程访问」批准手机，允许访问指定工作区。
2. 要编辑文件或更改本地 Git，在同一工作区勾选「允许手机直接编辑文件和操作 Git」。此开关默认关闭，覆盖该工作区的所有已批准手机。旧目录授权不会自动开启。关闭开关即可退回只读。
3. 在手机工作区工具里选「文件」或「变更」。文件引用会把带引号的相对路径插入当前草稿。可多次添加，须手动发送或入队。
4. 在对话输入框选择模型和权限。任务执行时输入下一条，点浅色列表加号入队。点队列打开管理页。选择「立即发送」会要求确认是否中断现有任务，已完成的操作不会撤销。
5. 计划可查看全文和操作范围，提交修改意见、拒绝或批准。只读任务的「确认计划」不会转为写入或执行。
6. 在任务运行期间输入补充内容，点「补充到当前任务」（宽屏为「引导」）。文字和已上传的文件随下一次模型请求进入原任务，沿用原模型和权限。已发出的请求和已经执行的工具不会被撤回。需要另开一轮时仍可点入队。
7. 在输入框点「＋ → 上传附件」，选择本机文件，核对文件名后点「确认上传」。上传完成后可以普通发送、补充到当前任务或排队。请先按第 2 步授权。这个授权也允许该工作区内的手机编辑和 Git 操作。上传独立于发送，文件会留在电脑工作区的 `Mobile uploads/<上传编号>/` 中，移除草稿附件不会删掉电脑文件。

## 行为约定与测试矩阵

| 场景 | 层级 | 前置状态 | 期望结果或状态变化 | 失败处理 | 自动化证据 |
|---|---|---|---|---|---|
| 文本编辑 | 文件服务、手机 | 授权、现有 UTF-8 文件、最多 256 KiB | 停笔 800 ms 后按版本保存，保留原有 BOM 和一致的换行风格 | 文件不存在、撤权、文件类型不支持都不覆盖，非法粘贴允许改正 | remote_phone_write、remote_phone_editor、editor、denied |
| 两端并发 | 文件服务、手机 | 手机已有本地草稿，另一个编辑已写入 | 对比、复制、重载或核对新版本后明确替换 | 再次变化再次拦截。跨工作区重开先等在途写完成 | editor、revoke、编辑器撤销回归 |
| 语法高亮与引用 | 组件、实际应用 | 打开源码、Markdown、图片或二进制 | 源码预览和 Diff 分词着色，换肤重着色，多文件引用保留原草稿 | 受限或不支持预览的文件没有引用入口。编辑时为纯文本 | remote_mobile_syntax_ui、references |
| 连续 Diff | 手机、Git | 暂存区、工作区和未跟踪项同时存在 | 连续滚动，吸顶、跳转、文件与分块折叠、换行、选行及单文件切换 | 区分同路径不同区域。超出 500 项或过滤内容给出限制提示 | remote_mobile_continuous、continuous |
| 本地 Git 操作 | 主机、手机 | 已开启写权限，状态和分支版本匹配 | 逐文件暂存、取消暂存、用暂存版本还原整个文件，确认暂存清单后提交到电脑本地 | 重复请求去重。版本变化或撤权拦截。签名、钩子、转换等不支持场景交给电脑 | remote_phone_git_actions、git、stale、revoke、legacy |
| 评审评论 | 存储、手机 | 相同账号、服务、设备、电脑、工作区、会话和差异版本 | 保存行范围和内容，重开后可恢复，主动加入对话 | 撤权不读缓存，版本变化不自动复用，不自动发送 | remote_phone_review_persist、review、独立刷新回放 |
| 计划审批 | 引擎、主机、手机 | 任务与请求均有效 | Markdown、原始参数、修改反馈回到模型。原回合重连可找回未发意见 | 过期或重复决策不执行，批准不能越过只读权限 | remote_plan_review、remote_mobile_plan_ui、planReview、planLegacy |
| 排队、重试 | 主机、手机 | 上一回合仍在执行 | 同会话最多 20 条。编辑、移动、优先、移除、暂停、恢复，保留所选模型和权限 | 同步失败保留草稿。回执丢失重用操作编号，队列版本有冲突先刷新 | remote_phone_queue_host、remote_phone_queue_client、taskQueueConflict |
| 中断后发送 | 主机、手机 | 指定任务正在运行，无待处理审批 | 二次确认后仅中断指定回合，等待主机持久化后再发所选任务 | 回合已变或权限收紧时不打断。意外停止暂停排队 | taskQueueSendNow、taskQueueInterrupted |
| 运行中引导 | 引擎、主机、对话 | 本轮在运行，有文字或已上传附件 | 沿用运行及回复编号，保持流式更新，按工具结果与模型请求顺序插入，重连可见 | 拒绝已结束、已切换、审批中或定时任务。相同命令去重，未确认时保留草稿 | remote_steer_engine、remote_steer_host、remote_live_drafts、steer、steer-reconnect |
| 本机选择和上传 | 手机、文件服务 | 受信手机，已授权工作区写入 | 多选确认、分片传输、进度、取消及重试。每个文件保存至单独目录 | 越界、无权限、空文件、超限和重名冲突拦截。取消不影响原文件 | remote_mobile_attachments、remote_upload_host、uploads、upload-picker、upload-cancel、upload-cancel-wide |
| 带附件投递 | 队列、主机 | 有已上传文件 | 校验 SHA-256，传递相对路径和可内联的图片。查询匹配回执避免重复启动 | 文件变更、权限撤销时阻止发送。重连保留排队项。不同请求不能复用回执 | remote_phone_bridge、remote_steer_host、upload-revoked、previous、read-only |
| 流式与权限 | 手机、加密回放 | 流式输出、长历史、工具活动、审批 | 上滑脱离跟随，返回最新，重连后恢复，四种模式与跟随电脑 | 支持旧主机，撤权后不静默扩大权限 | test-mobile-stream、test-mobile-ui |
| 玻璃、排版 | 组件、网页 | 横竖屏、320 和 390 像素、深浅色 | 浮动顶部、输入区、抽屉及面板。入队与停止的触控区均至少 44×44，间隔 8 像素 | 无系统玻璃时降级模糊，降低透明度时用实色 | remote_phone_native_glass、test-mobile-ui、taskQueue |

## 验证方法

- `npm run typecheck`、`npm run mobile:check`、定向 ESLint 和 Prettier、`electron-vite build --outDir <临时输出>` 通过。Expo CLI 分别导出 web 和 ios、android。网页回放使用隔离域名和模拟账号。
- 在 Windows PowerShell 设置 `$env:NEXUS_REVIEW_BROWSER='msedge'`。新增用例先复现取消占用、断线丢队列、回执错配和内联图片总量超限。修复后 `npm run test:remote -- --fileParallelism --maxWorkers=2 --minWorkers=1` 退出 0，59 个文件、615 项通过。未采集代码覆盖率。
- `node scripts/test-mobile-ui.mjs` 使用 NEXUS_MOBILE_WEB 和 NEXUS_MOBILE_EVIDENCE 两个环境变量传入导出目录和证据目录。43 项检查通过。
- `node scripts/test-mobile-stream.mjs <网页导出目录> <证据目录>` 共 17 个场景通过。使用加密模拟主机和真实队列调度器。
- `node scripts/test-mobile-workflow.mjs <网页导出目录> <证据目录>` 使用实际 RemoteBridge、队列、文件和 Git 服务，临时仓库、模拟账号和模型。首轮 17 项通过。查看截图发现展开编辑时只显示首行，修复并新增可见高度断言，定向复验 references、steer、upload-cancel-wide 共 3 项通过。去重后 18 个场景，均退出 0。320 像素展开输入区高度与内部滚动高度均为 468 像素，320 和 390 像素引导草稿净宽分别为 252 和 316 像素。未推送任何提交。
- 本轮引导及附件验证还包括 `npm run mobile:check`、`npm run typecheck`、定向 ESLint、Electron 构建、Expo Web 和 iOS/Android 导出，均退出 0。主要入口为 `apps/mobile/src/Conversation.tsx`、`PhoneAttachments.tsx`、`phoneGuidance.ts`、`src/main/remote/PhoneUploads.ts`、`src/main/host/entry.ts` 和 `src/agent/core/query.ts`。
- 关键实现可从 apps/mobile/src/PhoneFileEditor.ts、WorkspaceGit.tsx、ContinuousDiff.tsx、PhoneQueue.ts、ApprovalDock.tsx、nativeGlass.ts 和 src/main/remote/RemoteBridge.ts、RemoteTaskQueue.ts、phoneWrites.ts 追踪。

## 使用边界与回退

- 手机断连期间由电脑继续调度。队列暂存于运行中的电脑端。退出电脑端、退出账号、控制服务失效或撤权会清空相应待执行项。文件未保存草稿保留于当前连接内存，评审草稿另行持久化。
- 每轮最多接收 16 条引导。收到回执代表本轮已接收，取消、模型失败或超出步数可能使内容未被处理。旧主机不显示未支持的入口。
- 每条消息最多 5 个文件，每个最多 20 MiB。通过格式校验且不超过 5 MiB 的 PNG、JPEG、GIF、WebP 可作为图片传给支持视觉的模型，内联图片合计最多 20 MiB。文档及其他受支持的文件按工作区路径引用，能否读取取决于当前工具和权限。上传每片 192 KiB，未完成上传共用 40 MiB 缓冲上限，取消请求未送达时依赖 5 分钟超时回收。
- 手机选择器使用 [Expo DocumentPicker](https://docs.expo.dev/versions/v55.0.0/sdk/document-picker/) 和 Expo 文件系统模块。旧原生应用需重新构建才能使用。仍需在真机检查系统选择器、系统缓存清理、弱网切换和实际模型接收图片。
- 已确认的 Git 还原会丢弃该文件的未暂存修改。关闭授权只能阻止后续操作，不能撤销已落盘的变更。
- 系统玻璃使用 [Expo GlassEffect](https://docs.expo.dev/versions/v55.0.0/sdk/glass-effect/)。需使用含该模块的 iOS 新构建和受支持的系统。旧系统和 Android 使用模糊，Web 使用 CSS。真机仍需检查折射、键盘安全区、屏幕阅读器、剪贴板、断网锁屏恢复、系统凭据库和评论恢复。未发布签名安装包，未连接生产账号或真实模型。
- 回退时先暂停并核对队列，复制未保存内容，关闭写入授权。需要时撤销设备访问并恢复此前的应用包，旧主机自动回到可用的只读能力。
