# AUTO-005 写入边界实现——对抗性独立审查报告（代存，结论 BLOCK）

> 代存说明：第二名独立 Pre-PR Reviewer 生成（49+12 工具/合计约 312 万 tokens，2026-11-06），审查对象=AUTO-005 实施轮工作区（HEAD de84882 未提交）。Reviewers 无写入权限，主会话原样代存。实施方验收矩阵 16/16 过但矩阵未覆盖下述 P1——**测试全过不等于边界完备**。

## 结论：BLOCK

架构、装配面、归一化、邻接不回归（readonly/交互档零影响、子代理继承、清理完备）均属实且质量尚可；但声称覆盖面内存在多个一行语法即可触达的 P1 绕过，必须先修复 P1-1/P1-2 方可进 PR，P1-3/4/5 与 P2 建议同批处理。

## P1（5 项）

1. **P1-1 `cd`/`pushd` 后相对重定向绕过**：1.3 的相对目标固定按 workspaceRoot 解析，无视命令内 `cd` 改变的真实 shell cwd——`cd <越界目录> && cmd > f.txt` 误判根集内 ALLOW（Reviewers 真实执行控制实验已证落盘越界）。位置：PermissionEngine isOutsideCronWriteRoots 的解析基准 + readonlyGate 边界扫描器目标判定。
2. **P1-2 别名 `sh` 整支逃逸**：commandTool 注册别名含 `sh`（commandTool.ts:176），COMMAND_TOOL_NAMES（PermissionEngine.ts:132）缺 `sh` → 1.3 按文件工具分支处理（无路径参数）→ 命令原样放行。readonly 1.1 因 fail-closed 白名单恰好免疫，边界闸无此保护。
3. **P1-3 tee 目标含 shell 展开字符未 fail-closed**：`| tee $HOME/x`/`tee ~/x` 按字面解析为工作区内 → ALLOW（重定向分支有 `/[~$%`]/` 检查、tee 分支没有——实现内部双标）。
4. **P1-4 进程替换 `>(...)` 体不递归**：`cmd > >(tee <越界>/p.txt)` 被 `>` 分支吞掉，目标 `(tee` 判为根集内，替换体内真写目标永不被检查（只读扫描器有 `<(` 递归、边界扫描器缺 `>(`）。
5. **P1-5 PowerShell `New-Item -ItemType SymbolicLink/Junction` 建链不在拒绝集**：Windows 默认 shell=powershell.exe（commandTool resolveShellConfig），Junction 免管理员——工作区内建链指向越界目录后经文件工具词法内写穿（实际可达性档位待在无人值守账户实测）。

## P2（2 项）

6. **P2-1 NotebookEdit `notebookPath` 参数同时逃逸沙箱牢与 1.3**（两处提取链的参数名清单均缺；限 .ipynb 扩展名）。
7. **P2-2 反斜杠转义引号（引号外 `\"`）致引号状态失步** → 真实重定向被吞（同构缺陷继承自既有只读扫描器，触发语法较刻意）。

## P3（2 项）

8. **P3-1** IPC submission schema 对任意调用方开放 cronWriteRoots（当前只能收紧无提权面；建议根集由宿主派生而非 IPC 透传）。
9. **P3-2** 静态可判定直接写头（touch/truncate/sed -i/dd of=/PS Out-File/Set-Content/Add-Content）不在最小集——残余清单口径未如实覆盖（PowerShell 为生产默认 shell，Out-File 是规范写法）。

## 待验证

- Windows 无人值守账户建链权限（Symlink 需开发者模式/Junction 免管理员）——需实测裁定 P1-5 现实档位。
- `%VAR%`/反引号在 git-bash 重定向目标的实际展开行为（拒绝方向保守，无实害）。

## 复核确认属实面

架构与装配（entry.ts:62-63/:251/:341-343/:388-389）、AgentEngine 透传、归一化语义、步骤序（deny→1.1→1.2→1.3→1.5→…）、readonly/交互零影响、子代理继承边界（agentTool/SubagentEngine 同实例）、独立复跑 16+24+12 全过+typecheck 干净。
