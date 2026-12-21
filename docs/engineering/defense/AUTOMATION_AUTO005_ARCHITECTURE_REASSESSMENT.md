# AUTO-005 命令写入边界架构复评（只读评估，2026-11-06）

> 评估基线：HEAD `de84882`，staged=0，porcelain -uall=208（与 BLOCK 交付报告一致，未发现漂移）。
> 输入：`AUTOMATION_AUTO005_BOUNDARY_REVIEW_BLOCK.md`（P1×5/P2×2/P3×2）、`ORIGINAL_PR_DEFECT_CLOSURE_AUDIT.md`、现行实现（readonlyGate/PermissionEngine/AgentEngine/entry.ts）、`tests/cronWriteBoundary.test.ts`。
> 本轮零源码改动；本报告为唯一新增文件。

## 1. 当前真实架构与调用链（全部经源码核验，行号为现状）

```
cron allow 提交
  entry.ts:48-63 submitCronRun（算 absOutputDir / cronWriteRoots）
  → entry.ts:63 submit(zod :251) → :327-344 提交处理器
     → manager.ensureEngine → engine.setPermissionMode('bypass')（entry.ts:333）
     → AgentEngine.applyCodexPolicyForMode（AgentEngine.ts:207-208）：
        bypass ⇒ codex = { approvalPolicy:'never', sandboxMode:'danger-full-access' }
     → query 循环（src/agent/core/query.ts，老树=真实运行时）
        ├ 步1 沙箱牢 query.ts:364-414：validateFileTarget（SandboxGuard.ts:77-146）逐文件工具判定；
        │   jailEscalation(:400-405) 对 danger-full-access 不适用 ⇒ bypass 下文件工具越界写直接 DENY
        │   ⚠ 唯一例外：NotebookEdit(notebookPath) 不在参数提取链（BLOCK P2-1）
        ├ 步2 query.ts:508 evaluate → PermissionEngine 1.3 边界闸（PermissionEngine.ts:381-415，本轮新增）
        │   ├ 文件工具：6 参数名提取 → isOutsideCronWriteRoots(:228-238)
        │   └ 命令工具：findCommandOutsideWrite（readonlyGate.ts:195-353 新增）
        ├ …codex 矩阵（:451 buildFileSystemSandboxPolicy → evaluateCommand codexPolicy.ts:762）
        ┤ **renderDecisionForUnmatchedCommand（codexPolicy.ts:546-559）：policy='never' ⇒ 无条件
        │   'allow'，且形参 _fsPolicy 被忽略——sandboxMode 对命令路径零约束**
        └ 执行：commandTool.ts:253 spawn(shell, shellArgs, {cwd}) —— 纯 child_process，
            无任何 OS 沙箱设施；win32 默认 shell=powershell.exe（:53，flavor 分流 :42-54）
```

- **Bash/PowerShell 如何执行**：同一 commandTool，shell 由 resolveShellConfig 决定（win32=powershell.exe，可用 NEXUS_BASH_SHELL 覆盖为 bash）；命令串整条交给 shell 解释。**这意味着静态扫描器面对的语法族由运行环境决定，而扫描器只实现了 bash 风格**（PowerShell 写头 Out-File/Set-Content/New-Item/%VAR% 全部不可见——BLOCK P1-5/P3-2 的根因）。
- **cwd**：commandTool A-1 钳制（:20-28，持久 cwd 逃出 workspaceRoot 时回退）只约束「跨命令的持久 cwd」；单命令内 `cd` 不受钳制（P1-1 根因）。
- **sessionCronWriteBoundary 的检查点**：仅 PermissionEngine.evaluate 1.3。文件工具 jail 在 query 步1（先于 evaluate）；NotebookEdit、`sh` 别名是两个已证实的不覆盖点；子代理共享父引擎实例 → 边界继承生效（Reviewer 核验 agentTool.ts:127/SubagentEngine.ts:90,186）。
- **sandboxMode 的真实执行点**：不存在。配置层（'workspace-write'）只影响文件工具决策与拒绝文案；命令执行从 OS 到策略层都没有 fsPolicy 的消费点（evaluateCommand 的 `_fsPolicy` 形参未使用）。

## 2. 原始安全前提修正

1. 「allow 档无引擎级写入边界」**过时**：文件工具沙箱牢在 bypass 下生效（03cb511），缺口集中于命令执行路径与牢根集过宽（tmp/~/.nexus/文档目录）。
2. 「workspace-write 可作为等价边界」**不成立**：codexPolicy 对命令的未匹配决策只看 approvalPolicy（never→无条件 allow；_fsPolicy 未消费）——它是配置层声称，不是执行层限制，更不是 OS 限制。
3. 「静态扫描器可成为边界」**原理性受限**：readonly 门可证明是因为白名单 fail-closed（默认拒绝）；allow 档必须放行 npm/build 等不透明命令，因此边界门**结构上无法默认拒绝**，静态解析与 shell 真实语义之间的失配长尾不可消除（一轮审查 6 洞即实证）。

## 3. P1/P2 根因分类（不是逐条补丁清单）

| 根因类 | 症状 | 性质 |
|---|---|---|
| R1 解析基准与真实 cwd 脱节 | P1-1（cd 后相对重定向） | 结构性：静态判定无法获知 shell 运行时 cwd，除非消灭 cd 机制本身 |
| R2 闸按「工具名集合」而非「注册表能力」 | P1-2（sh 别名） | 结构性：别名/新工具再注册即复发，须改为按注册表能力归一 |
| R3 解析器完备性长尾（与 shell 语义失配） | P1-3（tee 展开）、P1-4（`>(` 体）、P2-2（转义引号） | 原理性：只要默认放行不透明命令，就无法穷尽语法；每轮审查都能找到新洞 |
| R4 单扫描器 vs 多 shell 语法族 | P1-5（New-Item 建链）、P3-2（PS 写头） | 结构性：win32 默认 shell=PowerShell，bash 风格解析器对其不可见；需按 flavor 分解析器 |
| R5 参数名提取链不全 | P2-1（NotebookEdit） | 工程性：可修（参数名入链），但同类新工具仍会复发，需按工具元数据驱动 |

**核心结论：R1/R4 是架构级（补丁无法根治），R3 是原理级（不可穷尽），R2/R5 是工程级（可修）。**「补齐五个 P1」之后，边界仍是「已列路径被拒 + 长尾放行」，与 readonly 门的 fail-closed 不同，**不可证明**。

## 4. 三方案对比

| 维度 | A 扩展静态扫描器 | B 真实运行时隔离（扫描器降级纵深） | C 回退重设计 |
|---|---|---|---|
| 安全边界可证明 | ❌ 原理性不可（R3 长尾） | ✅ OS/容器强制（卷挂载即唯一可写面） | 取决于重设计（若仍是决策层=❌） |
| 已知绕过 | 修 5 P1 后仍有长尾（R1/R3 残留） | 命令层绕过失去意义（OS 拒绝） | — |
| Windows 实际可行性 | 高（纯 TS） | **需基础设施**：本机实测 Docker/WSL 均不可用——容器路线须先装 Docker Desktop+WSL2；原生 AppContainer/受限令牌需 native addon 开发 | 高（回退即可） |
| 交互/readonly/子代理影响 | 无 | 容器内工具能力变化（node_modules 原生二进制、路径翻译、网络模型），需产品级适配；readonly/交互不进容器不受影响 | 恢复现状 |
| 实施复杂度 | 低（已做过一轮，P1 均小改） | 高（产品级立项） | 低 |
| 可自动化验收 | 决策层矩阵（非 OS 证据） | 容器内 exec 探针=OS 真实拒绝证据，可全自动 | — |
| 维护成本 | 持续（新语法/新 shell/新工具） | 中（镜像与卷管理） | 零 |

## 5. 推荐方案：**RECOMMEND B（保留现有实现，转向真实运行时隔离）**

不推荐 A 单独成立：R1/R4 是架构级、R3 是原理级，A 的上限=「提高绕过成本的下界」，永远给不出「操作系统拒绝写入」级别的证据——一轮审查 6 个洞已经演示了长尾密度。不推荐 C：回退后 allow 档回到「零边界」（只剩文件工具牢），比「有已知缺陷的纵深防御」更差；且现有实现的装配面/归一化/邻接不回归被 Reviewer 确认属实，丢弃是无净收益的破坏。

B 的可执行形态（两阶段，均需后续授权）：
1. **短期（纵深防御修补，小改）**：修机械性 P1/P2——①边界会话禁 `cd`/`pushd`/`popd` 头（结构性消灭 R1，相对重定向从此恒按 pinned cwd=workspace 解析，可靠）；②`sh` 入 COMMAND_TOOL_NAMES 或改按注册表能力归一（R2 根治）；③tee 目标补展开字符检查；④边界扫描器补 `>(` 递归；⑤`new-item` 建链入拒绝集。R3/R4 长尾如实披露。
2. **中期（可证明边界，独立立项）**：Windows 推荐容器路线——Docker/WSL2 在本部署**当前不可用**（探针实测），需基础设施投入；容器内以卷挂载 workspace+outputDir 为仅有的两个可写根（**不做 tmpdir 全量豁免**，镜像内 /tmp 独立），验收=容器内 exec 探针取得 OS 真实拒绝证据。原生 AppContainer/受限令牌路线需 native addon，列为备选。

## 6. 最小修复范围（短期纵深防御，预计改动文件）

`readonlyGate.ts`（cd/pushd/popd 头拒绝、tee 展开检查、`>(` 递归、new-item）、`PermissionEngine.ts`（COMMAND_TOOL_NAMES 补 sh 或注册表能力归一）、`tests/cronWriteBoundary.test.ts`（P1 矩阵补 6-8 例）——**均需用户授权后实施**（BLOCK 轮任务书禁止本轮修补）。

## 7. 真实验收矩阵（B 方案落地后）

| 场景 | 验证层 | 容器前（现状） | 容器后（OS 证据） |
|---|---|---|---|
| workspace/outputDir 写允许 | 决策层+容器内 exec | 决策层可验 | 容器内 exec 真实成功 ✅ |
| 两根之外直接写拒绝 | 决策层 | 决策层 DENY（有长尾） | **OS 拒绝（EBUSY/EROFS 级证据）** ✅ |
| cd 后相对写 / 别名 / 子 shell / 变量展开 / tee / 进程替换 | 决策层 | 决策层 DENY（cd 禁头后结构性闭合；解析长尾仍披露） | OS 拒绝（无论语法） ✅ |
| PowerShell 写/建链 | 决策层（按 flavor 分解析） | 覆盖有限，残余披露 | OS 拒绝 ✅ |
| 符号链接/Junction/穿越 | 决策层+容器 | 建链拒绝可验；词法盲区披露 | 链接落点在卷外即 OS 拒绝 ✅ |
| 文件工具与命令工具一致性 | 决策层 | 一致（同根集语义） | 一致 ✅ |
| readonly/交互不回归 | 决策层+真窗 E2E | 已有矩阵 ✅ | 不进容器，无变化 ✅ |
| 子代理不扩权 | 决策层（同实例继承） | 已核验 ✅ | 容器边界继承 ✅ |
| **OS 实际拒绝证据** | — | **不可得（残余披露）** | **可得** ✅ |

## 8. 尚无法证明/覆盖的残余风险（容器落地前恒存）

不透明命令（npm/node/python/PowerShell cmdlet）的内部写、解析器与 shell 语义的失配长尾（转义引号类）、NotebookEdit 类参数名遗漏（工程性可修但新工具复发）、预存在符号链接的词法盲区、Junction 建链权限档位未实测。**容器前任何「测试全绿」都只证明已列路径，不证明边界完备。**

## 9. 保留/回退建议

**保留现有实现**（前提=授权短期修补批次，否则 BLOCK 状态持续），同时**授权启动可证明边界的独立立项**（容器路线，需基础设施投入决策）。不回退：回退使 allow 档归零边界，净损失。

---
*最终结论：RECOMMEND B——保留现有实现（修机械性 P1 后作为纵深防御），转向真实运行时隔离（容器路线独立立项）。评估人：本轮会话，只读，除本报告外无任何文件新增或修改。*
