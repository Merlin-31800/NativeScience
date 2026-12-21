# AUTO-005 N1–N4 收敛批 Delta 复核报告（代存，结论 CONDITIONAL PASS）

> 代存说明：第四名独立 Pre-PR Reviewer（46 工具/161 万 tokens，2026-11-06）。独立复跑 cronWriteBoundary 41/41、readonlyGate+cronWritePolicy 36/36、typecheck 干净；22 决策层探针 + 4 组真实执行对照实验（PS 建链 5 形态/bash 剥壳 5 形态/PS 重定向 tokenization 4 形态），夹具已清理零仓库写入。

## 裁定
- **N1（TaskCreate 入闸）：成立**——10 名集合覆盖注册别名全集；调用链 query.ts:508 evaluate → deny 即 return → 执行器不可达（spawn 前判定实证）；args 契约无注入面；生命周期披露核实；三档探针全绿。
- **N2（位置变更族禁头）：成立**——8 项禁头覆盖 PS 标准别名全集（含模块限定名 basename 切分、`& Set-Location` 调用操作符）；真实执行对照（真落盘→DENY→未产生）在测试内完成。
- **N3/N4（冒号语法/builtin 剥壳）：所述修复真实**，但各有**真实执行已证**的同族 P2 残余变体：
  1. **P2**：冒号内联值带引号/反引号（`-ItemType:"Junction"`、`:'Junction'`、冒号后反引号）绕过建链 fail-closed（真实建链 Test-Path=True ×3）。修复=冒号值剥引号/反引号后判定（一行）。
  2. **P2**：`command builtin cd`/`builtin builtin cd`/`builtin command cd` 双层前缀堆叠绕过剥壳（真实执行落盘 ×3）。修复=while 循环剥壳（一行）。
- **P3 口径修正（非缺陷）**：TaskCreate 入集合后 readonly 档窄幅放行 provably-readonly 命令（cat=ALLOW、npm run dev=DENY）——与 Bash readonly 语义对齐，白名单完好无越权；前轮「readonly 零行为变化/白名单恰好免疫」表述应修正为「因不在 READ_ONLY_TOOLS 被拒」。
- **P3 加固（不阻塞）**：`cmd /c mklink /J` 越过 mklink 禁头（可静态检出，建议随上两条一并加固）；无人值守账户建链权限档位仍为跨批次待验证。

## 排除项（核实不报）
反斜杠吞重定向（PS/bash 双语义实测字面化）、`& Set-Location`、模块限定名、`-ItemType::`、`-Type:` 别名、env/exec cd、TaskCreate description 注入、未注册名变体、Bash.run_in_background 参数、引号内括号误切分——均 DENY 或真实无效。

## 结论
**CONDITIONAL PASS**：N1/N2 验收通过；N3/N4 补两个一行级修复（冒号值剥引号 + while 循环剥壳）并各加一例钉住测试后即可 PASS 进 PR；补修前 PR 须如实登记这两项为已知开放残余。
