# AUTO-005 N3/N4 补修最终 Delta 复核报告（代存，结论 BLOCK）

> 代存说明：第五名独立 Pre-PR Reviewer（32 工具/140 万 tokens，2026-11-06）。独立复跑 cronWriteBoundary 45/45、automationReadonlyGate 24/24、typecheck 干净；对当前源码做六探针独立决策推演 + PS Parser API/WhatIf 与 bash 端到端真实执行实证。

## 裁定
六种原始探针中五种修复真实（#1/#2 双引号/单引号冒号值、#4/#5/#6 双层前缀堆叠——真实执行对照复跑通过）；**探针 #3（配对反引号）经运行时验证为不可执行形态**（尾反引号吞并后续 token，PS 报类型非法——本批 DENY 是对不可执行形态的过度拦截，其「三种真实建链已证」表述对此探针不成立）。

## 新发现
- **F1（P1）非配对/头部反引号转义结构性绕过全部头部级检查**：扫描器遇未闭合反引号在段内提前 return（readonlyGate.ts:244-249 既有结构）→ cd 禁头（P1-1/N2）、new-item 建链（P1-5/N3）、tee/ln/mklink 检查全部跳过；而 PS 把反引号当转义符——`` `New-Item -ItemType:Junction … `` 与 `New-Item -ItemType:\`Junction` 经 PS Parser+WhatIf 实证真实绑定建链；`c\`d` 实证 cd 真实执行。生产前台/后台 shell 均为 powershell.exe，无罕见前置。反引号后的重定向仍被递归扫描（残余面=头部检查）。
- **F2（P2）builtin/command 剥壳 break 后 tee/new-item/ln 检查以包装头为键永不触发**：`command tee <越界>` bash 端到端真实写穿（只重定向了 cd 族判定）。
- **F3（P3）`command -v cd` 只读内省被误拒**（over-block，无安全影响）。

## 核销与确认
双层嵌套引值/大小写混合/未闭合引号/冒号后空格/双冒号/`-Type:` 别名/`& Set-Location`/8-9 层深度边界/引号内括号——全部 DENY 或运行时无效（逐项记录）；合法 File/Directory 冒号引值形态放行正确（WhatIf 实证真实绑定）；前七项修复与 N1/N2 在 45 例中复跑无回归；readonly/交互档无变化。

## 结论
**BLOCK**——F1 为未解决 P1；N4 的 cd 族修复有效可保留，但 F2 的放行声明不实。两处补丁代码本身无误、测试真实，然闭合声明须修正后重审。**此为第三轮 BLOCK——静态扫描器的失配长尾不可穷尽已三轮实证，与架构复评 RECOMMEND B（静态=纵深防御、可证明边界唯有运行时隔离）的判定一致。**
