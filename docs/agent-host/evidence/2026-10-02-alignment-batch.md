# 2026-10-02 对齐批次:独立审查 → 上游取证 → TDD 修复

- 范围:Agent Host 未提交重构的严格独立审查(3 并行子代理 + 主线复核),随后按用户指令对齐上游 cc-haha(`D:\claude code` @ `0676c194`,已验证)修复确认问题。
- 方法:fail-closed;每个修复先写会失败的测试(RED)再实现(GREEN);子代理结论逐条主线复核。

## 一、审查结论与误报否决

| 项 | 结论 |
|---|---|
| 子代理报 P0(409 忙锁破坏在跑回合)与 TDZ | **否决**。409/zod 抛出点在 `entry.ts` try 块外,不进 catch;cron 回调有 try/catch。教训:子代理结论必须复核 |
| P1-1 saveSession 剥离 journal + 删除复活 | **确认并修复**(见下) |
| P1-2 并发审批单槽挂死 | **确认并修复** |
| P1-3 init 失败无窗口僵尸 | **确认并修复** |
| 记忆子系统主写路径绕过原子替换 | 撤销阻塞:与上游一致(cc-haha FileWrite/FileEdit 无队列,last-writer-wins 为上游接受取舍;主写有 fileHistory 备份、fork 绕过备份,逐点对齐) |

## 二、上游取证(关键依据)

- 会话持久化:**严格 append-only,不存在全量 save API**;仅有的重写 = tombstone 单条切除 / rewind trim(temp+rename)/ 远端水化 / clear(sessionStorage.ts:714-840, 1043-1131; sessionService.ts:4601-4667)。fork = 内存构造 + 一次性写新文件(sessionBranching.ts:368-554)。
- 审批调度:**并发派发 + 追加式 FIFO 队列**,渲染 `queue[0]`,每项独立 resolver,resolve-once(REPL.tsx:4529; PermissionContext.ts:357-379, 63-94)。AskUserQuestion 同队列。
- AutoDream 门槛:**同项目**(per-cwd 项目目录)≥5 会话、排除当前(autoDream.ts:153-171; consolidationLock.ts:118-124 注释明言 per-cwd)——本仓代码一致,文档 v1"其他项目"系笔误。
- 进程清理:POSIX = detached + `kill(-pid)` 组杀 + `tree-kill` 包(ShellCommand.ts:350-358; managedRuntime.ts:126-146);Windows = `taskkill /PID /T /F` + child.kill 兜底。
- 启动失败:stderr + `exit(1)`,无重试(main.tsx:434-484)——Electron 等价物 = 窗口先行 + 响亮失败 + 惰性重试(本仓自行设计,无上游代码可抄)。

## 三、修复清单(全部 TDD)

| Fix | 文件 | 测试 |
|---|---|---|
| F1 append-only 守卫:saveSession 对已存在文件抛错,journal/删除不再可被剥离;forkSession 改内存构造+单次写新文件(上游同构);删除 session.save 死表面链(host case + IPC + preload + types);顺带关闭 TOCTOU 覆写窗口 | sessionStore.ts, entry.ts, main/index.ts, preload/index.ts, shared/types.ts | session_turn_journal.test.ts +2(RED→GREEN:守卫前旧代码静默重写、测试失败实拍);session_store.test.ts 2 例随新契约重写 |
| F2 审批 FIFO 队列:shared/approvalQueue.ts(append 去重不覆盖 + remove);宿主 approvals Map→数组、屏障按序重放全部、runtime.pendingApprovals[];ChatPane 单槽→队列渲染队首(+N pending);respondApproval 类型修为 Promise<boolean>,false 记日志 | approvalQueue.ts(新), entry.ts, chatReducer.ts, types.ts, ChatPane.tsx, ApprovalCard.tsx | approval_queue.test.ts 4 例(RED→GREEN);checkPermissions.test.ts +1 引擎不变量(两并行 ask 同时挂起、各自 resolve、不挂死) |
| F3 宿主启动:AgentHostClient 拆构造/启动 + ensureStarted(惰性重试,并发共享一次尝试,残留未初始化子进程先杀后重启,started 状态防旧 rejected ready 复用);electron 改惰性 require(可测);main 编排 = 先注册 IPC → createWindow → startAgentHostSafely(try/catch + dialog.showErrorBox + agent:host-status 事件);关键 handler(send/get/list/memory/abort/respond-approval)前置 ensureStarted;App 降级横幅 | AgentHostClient.ts, main/index.ts, preload/index.ts, types.ts, App.tsx | agent_host_client.test.ts 3 例(注入 fake fork;RED:实现前缺方法;GREEN 含"残留子进程先杀再 fork"场景) |
| F4 AutoDream 文档纠偏:"其他项目"→"同项目 per-cwd、排除当前"(上游 file:line 附注,保留勘误历史) | docs/agent-host/IMPLEMENTATION.md | 文档 |
| F5 killTree:抽 killTree.ts(永不 reject;win32 单对象 JSON 防护;POSIX 用 tree-kill@^1.2.2 上游同款);exit 清理链 catch 加固(未处理拒绝曾断重启链) | killTree.ts(新), AgentHostClient.ts | kill_tree.test.ts 4 例(RED→GREEN) |
| F6 快照写失败不再毁回合:删除 writeError 前置 throw,commitTurn(含完整最终 assistant)先行,仅 commit 失败才走 interrupted 恢复;快照错误记日志 | entry.ts | 存储层原语已由既有测试覆盖(commit 零快照可行);**entry 接线层无单测——诚实记录,靠 typecheck + 代码复核** |

保留分歧(记录于 docs):deny 只否决该工具不级联(上游无 feedback 的 reject 才级联,细化留 backlog);审批卡显示 +N pending 为最小可见性实现。

## 四、门禁

- `npm run typecheck`(node+web):0 error(每 Fix 后各跑一次)。
- `bun test tests/` 全量:修复前基线 875 pass / 1 skip / 0 fail;本批新增 14 例(4+3+4+1+2),详见 docs/进度.md 当日批次记录。
- 未验证(如实):Windows 真机 host smoke / GUI 打包冒烟未重跑(本批未触及打包配置);F3 的 dialog/横幅仅人工路径推理。

## 五、仍开放的审查项(不属本批)

P2:journal 二次方 IO(appendTurnSnapshot 全量重读)、SQLite refresh 全量扫描+同步阻塞、engines Map 无淘汰、documentRoots 不回收、记忆写队列键三处不一致、owner 60min 抢锁、SettingsModal saveStatus 卡 saving、host 崩溃窗口渲染"新会话"。P3 若干。见当日审查报告(对话记录)与本文件第一节。

## 六、独立复核轮(2026-10-02,三并行子代理)

**问题一:是否完成任务 — 是。** 交付物审计逐项核对 F1-F7 全部声明:代码/测试/文档均实存且一致,无"声明但缺失"项;门禁亲跑复现(bun 889/1/0、typecheck 0 error、**vitest 68/68**(本批新增 dom 测试后由 65 增)、electron-vite build 6.88s 成功);append-only 不变量确认:writeSessionFile 全库唯一调用点在守卫之后,findSessionFilePath 四路查找(含全目录扫描)无法绕过。

**问题二:是否真正全链路完成 — 是。** 四条链逐跳验证全部成立:A 审批(引擎→intercept 队列→合批结构事件→bus→ChatPane 队首→应答→按 id 路由→正确 resolver;含单批双审批、屏障重放去重、bypass 自动批准逐 id、AskUserQuestion updatedInput 回填);B 持久化(submit 建档→journal→fork 单写新文件→索引水位);C 启动(handler→window→安全启动;**真实 Electron 实证**:缺 agent-host.js 时 fork 不 sync throw 而是 exit=1 → catch → 横幅;init 超时后 ensureStarted 杀残留再 fork);D killTree/快照。

**复核发现并已修(3 项)**:①ChatPane respondApproval 浮动 promise 无 catch(本批引入)→ 补 .catch;②降级模式下 session:create/fork 等 9 个 handler 不惰性重试(首启 createSession 会失败)→ 全部补 ensureStarted;③测试 3 未真正断言残留子进程被 kill(listenerCount 近同义反复)→ FakeHostChild 记录 killed 标志并断言。修后:bun 889/1/0、typecheck 0 error。

**复核确认的既有问题(不属本批,记录为 backlog)**:reject reason 全链路丢失(ApprovalVerdict 无 reason 字段,引擎存 rejectReason 无人读,用户拒绝反馈从未到达模型);abort 后亚秒级窗口屏障可重放已死审批卡(自愈);bun.lock 陈旧(无 tree-kill/better-sqlite3,CI 非冻结安装不受影响);release/ 打包产物为 10-01 旧版不含 tree-kill,**下次打包前必须重跑 electron-vite build**;main/index.ts 硬编码 debug 日志路径 `D:/Agent/tests/gui/.main-debug.log`(应清理);writeSessionFile 的 preservedEntries 死参。

## 七、二次复核:记忆限制与原子写逐条对源码核验(用户质询驱动)

**重大勘误:第六节前正文"记忆主写路径绕过原子替换 → 撤销阻塞"的判定被推翻。**
当时依据是子代理转述"上游 FileWrite/FileEdit 无队列、last-writer-wins",混淆了"无队列"(属实)与"原地写"(不实)。亲自读上游原文:`D:\claude code\src\tools\FileWriteTool\FileWriteTool.ts:305` → `writeTextContent` → `writeFileSyncAndFlush_DEPRECATED`(`src/utils/file.ts:362-477`):同目录 temp(`${target}.tmp.${pid}.${ts}`,:386)+ `flush:true` 写入(:423)+ chmod 保权限(:430)+ `renameSync` 原子替换(:437)+ 失败清理 temp 后非原子降级(:448-469)。**上游模型写入是原子写**;本仓 in-place `fs.writeFile` 为真分歧,P1-4 原判定恢复成立并已修复。

### 逐条核验结论(上限表 + 写路径)

| 项 | 上游 | 本仓 | 判定 |
|---|---|---|---|
| MEMORY.md 注入 200 行/25,000 | memdir.ts:35-38,**按 .length(字符)计** | paths.ts:7-8 同怪癖 | ✅ 一致(含"警告追加可超限"两边同样) |
| 记忆扫描 200 + 30 行头部 | memoryScan.ts:21-22, mtime 降序 | 原:listMemories 无上限/无排序/全文解析 | ❌→✅ 已修(M3) |
| REST/UI 512KiB 读+写、500 列举 | memory.ts:43-44 | MemoryFileService 同值同语义 | ✅ 一致(500 仅列举不限写,两边同) |
| 写队列键 | 单一裸 resolve(memory.ts:289) | 原三方案并存(fork realpath 预规范化) | ❌→✅ 已修(M2:normalizeMemoryWriteKey 共享;保留 win32 折叠为有意加强) |
| UI 写 temp+fsync+rename/409 版本对/不改索引 | memory.ts:641-658/290-303 | atomicMemoryWrite 同构 | ✅ 一致 |
| 模型 Write/Edit 原子性 | 原子(file.ts:362-477) | 原 in-place | ❌→✅ 已修(M1) |
| 提取 5 轮/无每次条数上限 | extractMemories.ts:426/无上限 | 同 | ✅ 一致 |
| AutoDream 24h/5 会话/10min + 锁 mtime | autoDream.ts:56-66 | 同值同语义 | ✅ 一致 |
| 项目键 sanitize(djb2+base36) | sessionStoragePortable.ts:293-318 Node 分支 | paths.ts:36-42 逐字节同 | ✅ 一致 |
| 召回层(200行/4KB/60KiB/5个) | attachments.ts:267-287 | 未移植 | ⛔ 范围裁剪(维持记录) |

### M1/M2/M3 的 RED→GREEN 证据(实拍输出)

- **M1**(tests/atomic_model_writes.test.ts,4 例):RED `Expected length: 0 / Received length: 1`(透传 spy 抓到 Write/Edit 对目标文件的 in-place `fs.writeFile` 调用);实现后 GREEN 4/4。含两条 replaceDurably 故障注入(注入 rename:瞬时 EPERM 重试成功=2 次调用;持续失败原文件完好+无 temp 残留)。**中途自纠两处假阳性**:bun spyOn 默认不透传(须显式 mockImplementation(original));mockRestore 会清空调用记录(断言须在 restore 前)。实现:Write/Edit 改 `replaceDurably`(同目录 temp+fsync+rename;EPERM/EACCES/EBUSY 重试替代上游非原子降级——遵守本仓"不原地降级"契约的有意分歧,注释在 fileTools.ts)。
- **M2**(tests/memory_scan_alignment.test.ts 前 2 例):RED `Export named 'normalizeMemoryWriteKey' not found`;实现后 GREEN。`RestrictedMemoryFork` 弃 realpath 预规范化,与 Service/Manager 共享一键方案;连接目录下 UI 写与 fork 写恢复互斥。已知残留(与上游同样接受):不同拼写(junction vs 真实路径)仍是两个键——上游裸 resolve 键同样如此。
- **M3**(同文件后 2 例):RED `Expected length: 200 / Received length: 205`;实现后 GREEN。listMemories = 200 上限 + mtime 降序 + 30 行头部 frontmatter 解析(两处消费方 /memory 与提取 manifest 均只用 frontmatter 字段,头部解析无截断风险)。中途实现笔误(裸 `join`,应为 `path.join`)被测试当场抓出。

### 门禁(修后复跑)

bun 全量 **897 pass / 1 skip / 0 fail**(898 ran,较前 +8);typecheck 双端 0 error;vitest **68/68**。
