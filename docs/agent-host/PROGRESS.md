# Agent Host implementation

Reference: cc-haha 0676c194. Date: 2026-10-01 (Asia/Shanghai).

## Contract

- One Electron UtilityProcess owns desktop Agent engines and transcript writes.
- Renderer/Main communicate through typed, epoch-bound RPC; no prompts or mutating tools are replayed after a crash.
- JSONL is transcript authority, Markdown is memory authority, SQLite is rebuildable session/search projection.
- Memory management follows cc-haha projects/files/read/write, version conflicts, directory boundaries and strict atomic replacement. No new memory tools or delete UI/API.
- Background extraction and AutoDream default off. Optional runners use constrained inherited-context forks.
- Existing user changes are preserved; no commit or publication is requested.

## Work and ownership

| Slice | Owner | Status |
|---|---|---|
| Runtime baseline, Host service/client, Electron main wiring | root | Complete |
| JSONL turns/checkpoints, SQLite indexes, shared reducer and ChatPane | session_memory_plan | Complete |
| Desktop document capabilities, Shell/MCP process cleanup | tools_doc_boundary_plan | Complete |
| cc-haha memory service, prompt/paths, optional hooks and settings UI | host_boundary_plan | Complete |
| Final Windows dir / portable verification | root + tools_doc_boundary_plan | Complete: runtime and GUI both passed |

## Evidence

- Initial inspection: repository contains pre-existing modified/untracked files; these will not be reset.
- TypeScript node/web and final build passed (`evidence/typecheck.log`, `build.log`).
- Full Bun suite: 859 pass, 1 skip, 0 fail; after subsequent fixes, final targeted suite 76 pass and core regression 70 pass. These counts overlap and are not added together.
- MemorySettings DOM component suite: 3 passed.
- Actual Electron SQLite UtilityProcess fixture: Electron 34.5.8 / Node 20.19.1 / ABI 132; FTS+CJK, UTF-8 byte offsets, fork composite IDs, persisted source watermarks, CRUD refresh, rebuild without changing JSONL, corruption quarantine and schema upgrade passed (`sqlite-native.log`).
- Production Host smoke passed in development, Windows dir and portable (`development.json`, `windows-dir.json`, `windows-portable.json`): native SQLite/jsdom, real headless DOCX, same-session busy/cancel/resend, two-session isolated approval denial with zero execution, stale memory revision 409, active-turn crash recovery without replay, actual shell and grandchild cleanup.
- Real Renderer GUI passed in development, Windows dir and the original portable wrapper: separate Main/Host PIDs; visible Word mutation, save/readback and physical DOCX XML single insertion; wrong path rejected; real memory UI save and 409 draft retention. The portable fixture uses the wrapper's forwarded Node Inspector/Chromium debug ports because Playwright's default stdout handshake is not forwarded by NSIS. All three GUI runs passed 8 checks, and their test Main/Host processes exited.
- Both Windows artifacts are generated and SHA-256 hashes recorded in `artifact-hashes.json`. Authenticode status is `NotSigned`; electron-builder's signing log alone is not evidence of a certificate signature.
- Independent reviews found and resolved preparation-time cancellation, shutdown/restart timers, empty session workspace, empty cancelled reply DAG, missing commit-marker recovery, MCP initialization lifecycle, Word save path return, contextBridge Error status loss, trusted memory directory divergence and orphaned grandchildren after Host crash.
- Restricted fork validation includes actual repository fsmonitor hook suppression, canonical memory-only writes and read-only shell constraints. Extraction and AutoDream default off.
- Scoped `git diff --check` passed. Original unrelated changes remain intact. No commit or publication performed.

## Required gates

Type checks; targeted runtime/storage/memory tests; real UtilityProcess SQLite/jsdom/headless smoke; concurrent synthetic-provider turns and recovery; visible/headless document regression; Windows dir and portable startup/exit checks.

## Reference adaptation

The original jsdom 30 runtime incompatibility is resolved with 26.1.0 and verified on the actual Host. Renderer persistence ownership is removed; compatibility claim/release APIs return false. A reopened pane receives a canonical live snapshot barrier and current approval/status before later deltas; final notification still follows durable commit.

The reference has multiple trusted settings files. This product keeps its existing user `agent-config.json`, with `memory.autoMemoryDirectory` as the user source; the shared resolver implements policy/flag/local/user priority and excludes project settings, without adding unrequested configuration file systems. A transient `.consolidate-owner` mutex strengthens cross-Host exclusion while retaining the reference `.consolidate-lock` mtime watermark and failure rollback. No new memory tool, delete API/UI, persistent extraction queue, history database or deletion tombstone was introduced.

## 2026-10-02 对齐批次(审查驱动)

独立审查(3 子代理 + 主线复核,否决 1 例 P0 误报)后,按上游 cc-haha 0676c194 取证修复:saveSession 改 append-only 契约(fork 改单次写新文件,删除整文件重写表面)、审批改追加式 FIFO 队列(PermissionContext 同构,消除并发审批挂死)、宿主启动 fail-loud(窗口先行 + ensureStarted 惰性重试 + 降级横幅)、killTree 永不 reject(win32 单对象 JSON 防护 + POSIX tree-kill)、快照写失败不再毁回合(commit 先行)。全程 TDD(RED→GREEN),新增 14 例。门禁:bun 889 pass / 1 skip / 0 fail;typecheck 双端 0 error。真机 smoke 未重跑(未触打包)。证据:`evidence/2026-10-02-alignment-batch.md`。

### 2026-10-02 二次复核:记忆限制/原子写逐条对源码核验

P1-4"上游一致"撤销判定被亲读上游原文推翻(writeFileSyncAndFlush_DEPRECATED 为原子写);TDD 修复 M1(Write/Edit 原子化)/M2(写队列键统一)/M3(listMemories 200+mtime+30 行头部),上限表其余项核验一致。bun 897/1/0;typecheck 0;vitest 68/68。详见 evidence 第七节。
