# Electron Agent Host 与文件记忆

基准：本地 cc-haha `0676c194`。桌面固定 Electron 34.5.8、jsdom 26.1.0、better-sqlite3 12.10.0。SQLite 通过 Electron ABI 重建，生产模块外置且 asar 解包。

```mermaid
flowchart TB
  UI[React Renderer：聊天／记忆设置／Word] <-->|preload IPC| Main[Electron Main：窗口／文档桥接／Host supervisor]
  Main <-->|protocolVersion／epoch／requestId| Host[UtilityProcess Agent Host]
  Host --> Sessions[SessionManager：会话运行 Promise 与审批]
  Sessions --> Engine[AgentEngine／Query／Provider／工具权限]
  Engine --> Docs[headless Word]
  Engine <-->|原生文档 RPC| Main
  Engine --> Processes[Shell／Task／MCP 子进程监督]
  Sessions --> Journal[JSONL：分支／完整 blocks／checkpoint／commit]
  Journal --> Index[SQLite：列表／全文搜索／字节定位／源水位]
  Engine --> Memory[MEMORY.md 索引＋主题 Markdown]
  UI <-->|projects／files／read／write| Memory
  Engine --> Hooks[持久化后的 Stop Hooks：可选 extract／AutoDream]
  Hooks --> Memory
```

## 入口与执行顺序

- `src/main/host/AgentHostClient.ts` 管理常驻 UtilityProcess、双向 RPC、epoch、有限重启与子进程树清理。Main 不创建 Agent 或 Provider，也不写会话原文。
- `src/main/host/entry.ts` 接收请求，先同步占用会话运行门闩，再恢复活跃分支 checkpoint、fsync 用户消息和初始回复占位，返回 Host 分配的 run/message ID。模型上下文里的引用内容与界面显示的用户原文分开保存。
- `src/shared/chatReducer.ts` 同时供 Host 与 Renderer 使用，block ID 从同一回复 ID 和 block 位置生成。原始事件在 Host 形成正文，合帧后的 UI 最终由同 ID 的 `turn_snapshot` 校准。
- 流式完整 blocks 批量写入 journal；结束时写 assistant、模型 checkpoint 和最后的 commit marker。持久化成功后才发最终快照和结束状态，再调用 `engine.afterTurn()`。
- 同会话在准备阶段、审批阶段、取消和最终落盘期间保持忙碌。取消等待旧 Promise 收敛。Host 崩溃不重放 prompt／工具，重启把未提交回合封为 interrupted；旧 epoch 和旧 run 事件被拒绝。

## 会话与索引

JSONL 是唯一会话正文来源。旧会话目录由 Main 显式传入，保留原生格式与全部消息分支；fork 复用消息 ID。新 journal 记录 `turn-start`、`turn-snapshot`、`model-checkpoint`、`turn-commit`／`turn-interrupted`，只恢复与完整提交对应的模型 checkpoint。空回复也保留其 DAG 节点。

`SQLiteIndexService` 的 sessions/messages/FTS 表保存源路径、size/mtime 水位、UTF-8 字节位置及派生搜索正文，使用 `(session_id,message_id)` 复合主键。可完全从 JSONL 重建；损坏数据库仅在索引目录隔离备份后重建，不改正文。中文片段查询兼容 substring。CLI/Bun Server 不加载桌面 SQLite 文件。

## 记忆接口与触发

Markdown 为长期记忆正文，`MEMORY.md` 为主题链接索引。canonical Git root 让不同 worktree 共享 `.nexus/projects/<sanitized-root>/memory`。有效 `NEXUS_MEMORY_DIR` 优先于可信 settings；`ProviderConfig.memory.autoMemoryDirectory` 是本产品的用户级来源，支持 `~/`。共享 resolver 支持 policy／flag／local／user 优先级并排除 projectSettings，本产品实际读取现有 `agent-config.json`，没有新增参考项目的多份配置文件体系。配置保存同步文件管理服务，Agent 下轮重建使用同一目录。旧哈希目录复制迁移，保留源备份，冲突副本和链接不静默覆盖。

Renderer→preload→Main→Host 的 `memory.projects/files/read/write` 保留状态码与错误消息；不增加桌面 HTTP 服务。Electron contextBridge 会丢失 Error 的自定义字段，因此 preload 在受支持的 message 字段编码状态，Renderer 使用共享 codec 还原 409 与原文。接口限制 512 KiB、500 个 Markdown，根 MEMORY.md 截断前优先，相对路径与 realpath 校验，每文件写队列、同目录 temp＋fsync＋rename，不使用原地覆盖降级。mtime/bytes 版本必须成对，过期保存返回 409。设置页保存原文不重写索引。

会话初始化与索引版本变化时加载入口，最多 200 行／25,000 字符，仅注入索引，主题按需 Read/Grep。主 Agent 用已有 Read/Edit/Write 保存长期事实。设置页支持项目／文件、名称描述筛选、预览链接、原文编辑、草稿保护、Ctrl/Cmd+S、恢复已加载正文与单独刷新列表；没有新增创建／删除按钮、DELETE API 或历史恢复。

默认不启动独立提取、AutoDream。关闭自动记忆不删除文件。开启提取时仅在完整最终响应后的 Stop Hook 运行，继承上下文／模型／工具，最多 5 轮；仅允许 Read/Grep/Glob、保守只读 Bash、记忆目录内 Edit/Write。主 Agent 已写时推进游标并跳过，重叠只保留最新 pending，失败不推进。无独立 transcript／持久队列。

开启 AutoDream 后检查 24h／至少 5 个同项目其他会话（per-cwd 项目目录，排除当前会话——cc-haha autoDream.ts:153-171、consolidationLock.ts:118-124 的同构语义；勘误：v1 写作"其他项目会话"与上游及本仓代码均不符，2026-10-02 以上游取证取代）／10min 扫描节流，extract 后运行整理。项目级 owner 互斥补足跨 Host 竞争，`.consolidate-lock` 保留参考 mtime 水位与失败回退语义。KAIROS、团队记忆等分支保持关闭。

## 文档与退出

`DesktopCapabilities` 替代工具直接依赖 Electron。Main 同步文档 readiness 与允许目录，Host 内可见编辑／headless／创建共用物理路径串行队列，Main 队列跨 Host epoch 保留；仅明确没有编辑器或路径不匹配时转 headless。修改结果超时／断链不重发，不重复离线执行。

MCP 配置来自每会话 workspace，注册 schema 透传，连接有关闭句柄，握手前登记 PID。Shell/Task/MCP 统一登记所有者并清理进程树。退出停止请求、取消准备／运行、等待落盘和已有记忆任务、释放连接／文档资源；60 秒软期限后强制清理。

## 复现验证

```powershell
npm run typecheck
npm run test:host
bun test tests/ --timeout 30000
npx vitest run tests/dom/memorySettings.domtest.tsx
npm run package
npm run package:portable
node scripts/test-agent-host.mjs 'release/win-unpacked/NEXUS-AGENT.exe' windows-dir
node scripts/test-agent-host.mjs 'release/NEXUS-AGENT 0.1.0.exe' windows-portable
node scripts/test-agent-host-gui.mjs 'release/win-unpacked/NEXUS-AGENT.exe' gui-packaged-dir
node scripts/test-agent-host-gui.mjs 'release/NEXUS-AGENT 0.1.0.exe' gui-packaged-portable
bun build scripts/session-index-electron-smoke.ts --target=node --format=esm --outfile=node_modules/.cache/session-index-smoke.mjs --external=better-sqlite3
node scripts/test-session-index.mjs
```

实际运行结果和日志保存在本目录 `evidence/`；最终验收状态见 `PROGRESS.md`。Host smoke 的临时能力仅在显式隔离测试环境启用，普通启动不暴露测试 RPC。
