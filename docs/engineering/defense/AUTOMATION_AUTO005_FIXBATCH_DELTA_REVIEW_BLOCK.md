# AUTO-005 修复批（P1×5+P2×2）Delta 复核报告（代存，结论 BLOCK）

> 代存说明：第三名独立 Pre-PR Reviewer（69 工具/300 万 tokens，2026-11-06 15:44 快照）对抗复核修复批 delta。主会话原样代存。
> **裁定：七项修复（P1-1..P1-5、P2-1、P2-2）全部真实实现并被确认**（独立复跑 cronWriteBoundary 29/29、automationReadonlyGate 24/24、cronWritePolicy 12/12、typecheck 干净；另做 20+ 决策层变体探针与 3 组真实执行对照实验）。
> **但发现 2 个新 P1 绕过 → BLOCK**：
> - **N1（P1）TaskCreate/run_in_background 一等工具整条绕过边界**：taskTools.ts:43-110 直接 spawn 无权限检查；不在 COMMAND_TOOL_NAMES → 1.3 文件分支无路径参数 → bypass 放行；探针实证 `TaskCreate{command:Set-Content 越界}` ALLOW、`New-Item Junction` ALLOW；进程跨回合存活。修复=一行（TaskCreate+别名入 COMMAND_TOOL_NAMES，args.command 已满足 1.3 契约）。readonly 档因 1.1 白名单恰好免疫，边界档裸奔。
> - **N2（P1）PowerShell 位置变更族绕过 P1-1 禁头**：Set-Location/sl/chdir/Push-Location 不在拒绝集——win32 默认 shell 上复现 P1-1 原型（真实执行实证相对重定向落盘越界）。修复=禁头集合扩容（set-location/sl/chdir/push-location/pop-location）。
> - **N3（P2）**`New-Item -ItemType:Junction` 冒号参数语法逃过前缀匹配（真实建链已证）。
> - **N4（P2）**bash 档 `builtin cd`/`command cd` 剥壳绕过禁头。
> - **N5（P3）**-ItemType 值展开检查漏反引号；前缀匹配无测试钉住。
> - **N6（P3）**toolSchemas.isCommandToolName 与 COMMAND_TOOL_NAMES 不同源（R2 第二实例，fork bomb/rm -rf 启发对三别名跳过；既有缺陷）。
> - 已排除项与推演记录见原报告（引号内括号、`\>` PS 语义、变量间接 cd、别名全集、MCP、其余写工具参数面等均核实无逃逸）。
> - 待验证：无人值守账户建链权限档位；N2 修复取舍（Set-Location 族全禁=合法工作区内变位也被拒，与 cd 同款代价）需用户确认。
> - **过程披露**：审查期间 readonlyGate.ts 被主会话并发修改一次（P1-5 参数缩写前缀匹配，实施方自查发现 -ItemTy 绕过后追加）——Reviewer 以 15:44 快照为准复核并复跑全绿；该缩写形态已入本轮修复面。
>
> 结论：**修复 N1（一行）+ N2（禁头扩容）并补钉住测试后可再行复核**；N3/N4 建议同批，N5/N6 可列为债务。
