# H1 最终准入补测报告：Node + Electron Phase 0 回归（2026-11-05）

> 任务：闭环 Phase 1B 唯一剩余硬前置——H1 修复（`removeUnparseableHolder`）后，Node 与 Electron 两运行时的 Phase 0 原语套件补测并留痕。**未实施 Phase 1B、未动生产锁协议代码、未 commit/push、不自行宣布 Phase 1B 放行。**

## 1. 开工 Git 状态

branch `feat/artifact-market`、HEAD `de848821c1aeeb001e0f96f74d6934c529e48dd7`、staged 0、porcelain `-uall` 135 行（= Phase 1A 审查后 133 + 本轮 patchH2 脚本 + 前置轮遗留，逐项可归属）。

## 2. H1 源码版本与文件

H1 修复位于 `src/main/automation/lock-primitive/pidLockDir.ts`（本轮未修改）：`removeUnparseableHolder`（:546-554，双门控=内容可读但 pid 不可解析 + 目录超龄）+ composed RECOVER_HOLDERLESS 接入（:628）+ C4 注释穷举（:19）。与 `AUTOMATION_LOCK_PROTOCOL_PHASE1A_GATE_FIX_DELTA_REVIEW.md` 记录版本一致（mtime 早于本轮全部操作）。

## 3. Phase 0 测试集合说明

入口 `bun tests/lockproto/runPhase0.mjs <bun|node|electron>`；本轮套件由 39 → **42 场景**（新增 H 组 3 场景，见 §4）。既有 results 保护：`tests/lockproto/results/`（H1 后 bun 39/39 证据）先备份至 `tests/lockproto/results-pre-h1-node-electron/`，本轮 node/electron 运行覆写 `results/node.json`、`results/electron.json` 为 **H1 后新证据**（bun.json 未触碰）。

## 4. 坏-holder fixture（H-01~H-03，全部真实 FS fixture + 终态断言）

| 场景 | fixture | 预期（设计契约） | 结果 |
|---|---|---|---|
| H-01 | 坏字节 holder（`not-json-{{{torn`）+ 目录老化 2000ms | 迁移清理 → 重建接管 → 终态 holder=新 owner 协议字节、目录零残留、ledger clean | **PASS**（三运行时） |
| H-02 | 同坏字节 + 目录新鲜（recoverMs=1500） | kept 不误删（字节原样）+ fail-safe false | **PASS**（三运行时） |
| H-03 | 合法 JSON 但 pid 为字符串（活进程号以字符串写入=非协议产物）+ 老化 | 迁移清理 → 接管成功 → 终态零残留 | **PASS**（三运行时） |

覆盖边界说明：①holder 不存在=既有 B5/D2/D3 锚定；②可解析协议 holder（活 pid）=A3/B9 锚定；③可解析死 pid=RECOVER_DEAD 链=B1/D4 锚定；④坏-holder 三态=本轮 H-01~H-03 新增。活 PID 与已退出 PID 的边界：可解析 holder 按内嵌 pid 判活（既有）；不可解析（含 pid 类型错误）属非协议产物，不以内嵌 pid 判活、仅按目录超龄门控清理——H-03 以活进程号字符串形态实证该边界。未覆盖排列：目录超龄 + holder 不可读（stat 失败类）——E1 unreadable → fail-safe false，无破坏面，未单独建场景（原因如实声明：fixture 无法以真实 FS 构造「稳定读失败」，注入式等价属 lockproto 注入面已有覆盖范畴）。

## 5. Node 运行时结果

- 版本：Node **v24.16.0**（D:\nodejs\node.exe）；OS：Windows 10.0.26200 x64 / NTFS。
- 命令：`bun tests/lockproto/runPhase0.mjs node`（worker/probe 子进程经同 runner 调度）。
- 结果：**42/42 PASS**（0 FAIL 0 SKIP），竞态探针 mkdir/link/rename 三组 singleWinner=true。
- 日志：`tests/lockproto/.build/run-h1-node.log`；结果：`tests/lockproto/results/node.json`（H1 后新证据，runtime 块亲验 node=v24.16.0）。

## 6. Electron 运行时结果

- 版本：**Electron 34.5.8 内置 Node v20.19.1**（`node_modules/electron/dist/electron.exe`，ELECTRON_RUN_AS_NODE=1；results JSON runtime 块 `electron:34.5.8` 亲验）。
- 命令：`bun tests/lockproto/runPhase0.mjs electron`。
- 结果：**42/42 PASS**（0 FAIL 0 SKIP），竞态探针三组 singleWinner=true。
- 日志：`tests/lockproto/.build/run-h1-electron.log`；结果：`tests/lockproto/results/electron.json`（H1 后新证据）。

## 7. Bun 既有证据引用（未重复执行）

`tests/lockproto/.build/run-h1-bun.log`：bun v26.3.0，**39/39 PASS**（H1 后；不含本轮新增 3 场景）。`results/bun.json` 未触碰。

## 8. 失败/跳过/未验证事项

- 本轮 node/electron 两轮 **零失败零跳过**。
- 未验证：bun 对 H-01~H-03 新场景未跑（任务书明确 bun 39/39 保留即可）；Vitest/Playwright/build 未执行（如实声明）。
- 残余（沿承）：非 NTFS/网络卷未实测；POSIX 未跑探针。

## 9. 证据完整性

原始日志唯一文件名（`run-h1-node.log` / `run-h1-electron.log`，无同名覆盖）；results 备份目录独立（`results-pre-h1-node-electron/`）；results JSON runtime 块含 execPath/版本（运行时身份自证）。

## 10. 结束 Git 状态

branch/HEAD 未变、0 staged、porcelain `-uall` 141 行（135 + 本报告 + patchH2 脚本 + patchmem 脚本 + results-pre-h1-node-electron/ 备份 3 份 JSON；results JSON 变更在 gitignored 的 tests/lockproto/ 内不计入）。**逐项差异：仅新增授权路径文件，无既有文件修改，无生产锁协议代码改动，未触碰触发锁/cronRunnerCallback/B2/A7。**

## 11. H1 补测条件是否满足

**满足**：H1 修复后，bun 39/39（既有）+ node 42/42 + electron 42/42（本轮，含坏-holder fixture 三场景）全部留痕。Phase 1B 准入的技术证据已齐备——**最终授权归用户，等待独立 Pre-PR Reviewer 审查。**
