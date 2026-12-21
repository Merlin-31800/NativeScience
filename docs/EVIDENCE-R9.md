# EVIDENCE-R9:子代理系统(对标 Codex MAv1)

- 日期:2026-10-30(含同日对抗审查整改轮)
- 契约:docs/契约-子代理系统R9.md(边界表 B1–B28)
- 上游依据:docs/Codex子代理系统源码分析.md(openai/codex commit `2681f8c`)
- 环境:Windows 10 19045 / bun 1.4.2 / node_modules 经 `bun install` 安装(dev worktree)

## 1. 变更清单

| 文件 | 变更 |
|---|---|
| `src/agent/core/query.ts` | 新增可选 `drainPendingInput` 钩子(模型请求边界注入,默认不启用) |
| `src/main/agent/subagents/roles.ts` | 新增:内置角色、frontmatter 解析、项目/用户发现与优先级、spawn 描述生成、fork 初始消息构造 |
| `src/main/agent/subagents/types.ts` | 扩展:SubagentStatus/SpawnRequest/WaitResult/ListEntry(旧类型保留) |
| `src/main/agent/subagents/SubagentEngine.ts` | 改造:role 化构造(旧签名兼容)、fork 副本+身份提示、邮箱钩子、abort signal 透传、结构性工具剔除 |
| `src/main/agent/subagents/SubagentManager.ts` | 新增:注册表/异步生命周期/邮箱/并发额度/wait/interrupt/close/closeAll、模型解析(spawn 参数→role 锁定→继承父)、providerFactory 测试接缝 |
| `src/main/agent/subagents/subagentTools.ts` | 新增:spawn_agent/send_message/wait_agent/interrupt_agent/close_agent/list_agents + 执行上下文穿透构造器 |
| `src/main/agent/subagents/index.ts` | 门面导出扩展 |
| `src/main/agent/tools/agentTool.ts` | 双路径:可选 getManager 走新系统(旧直连路径逐字保留);manager 路径父中止联动 interrupt 子代理 |
| `src/main/agent/index.ts` | 装配:loadAgentRoles + SubagentManager + 工具族注册 + closeAll 销毁器 + 旧 Agent 工具接 manager |
| `src/server/index.ts` | user_message 处理 finally 增加 `engine.dispose()`(级联 closeAll,修复 server 孤儿子代理) |
| `tests/r9Subagents.test.ts` | 9 测试(B1/B1b/B1c/B1d/B1e/B1f/B2/B3/B4) |
| `tests/r9SubagentManager.test.ts` | 25 测试(B5–B22 + B24/B25/B26/B27/B27b/B28/B28b/B29/B12b/B19b) |
| `docs/契约-子代理系统R9.md`、`docs/发布门禁.md`(G28)、本文 | 文档三件套 |

## 1.-10 UI 轮(子代理可点击 + 侧栏 + 多 pane 详情,2026-10-30)

垂直切片:SubagentManager.inspect(B34 单测)→ AgentEngine.subagentManager 检查口 → host `subagents.list/detail` → IPC/preload(shared SubagentUiEntry/Detail)→ 渲染层 subagentsStore(轮询)→ TabTarget kind 'subagent'(tab-registry 注册,自动获得多 pane 布局/拖拽)→ SubagentPane(1.5s 轮询、终态停轮)+ SubagentsView 主视图(侧栏「子代理」入口、运行中徽标)+ 聊天工具行「子代理」直达按钮(spawn 结果/wait·send·interrupt·close 参数解析 agent_id)。i18n 八语言补键。门禁:定向 49/49(含 B34)、全量 1009 pass / 1 fail / 9 skip(1019 项;fail 仅 R8-D 真实 DuckDuckGo 外网偶发,与 120f95d 基线一致、与本次改动无关)、typecheck 0、vitest 101/101、electron-vite build 通过。

## 1.-9 后续批次轮(三项遗留落地,2026-10-30)

主会话复审与二轮独立复审判定的三个「后续批次」项本批全部落地(未留尾巴):

| 项 | 实现 | 守护 |
|---|---|---|
| 子代理继承项目指令(Codex AGENTS.md 继承,§4 行) | AgentEngine.refreshSystemPrompt 存指令段快照(项目指令+skills 清单+memory,不含父基础身份提示);SubagentManagerOptions.getInheritedInstructions 在 spawn 时快照注入;SubagentEngine system = role 指令在前 + 继承段在后;index.ts 生产接线,e2e makeEngine 同款 | B32(role 在前/继承段在后)+ B32b(无接缝 system 逐字不变) |
| 终态通知注入父上下文(Codex V1 SubagentNotification) | SubagentManager.notifyTerminal 每次 run 落定(含 follow-up)发状态通知;AgentEngine 通知队列——turn 开始冲刷(先于新 user 消息)+ turn 内 query.drainPendingInput 边界注入;server 网关同样接 drain | B33 单测(状态载荷/follow-up 二发)+ E2E 终态通知链路(turn1 fire-and-forget → turn2 模型请求含 [subagent_notification] 且先于新 user;变异验证:摘除冲刷即红) |
| roles.ts 解析器收敛 | tools 黑名单单一规范格式:仅嵌套 tools:+deny: 的 - name 列表;解析器 chainedDeny 标志区分真实嵌套与字面点号键;平铺简写/字面点号键(含列表值)一律告警不应用;删除混用并集语义(取代第二轮/第六轮对应条目) | B1/B1b/B1d/B1f 断言更新(拒绝路径全部带显式告警断言) |

已知边界(契约 §8.3/§8.9 同步更新):通知不 dedup(已 wait 收割仍通知,Codex V1 同);继承为 spawn 时点快照;server 网关因父无指令段而继承为空(镜像父上下文)。

门禁:定向 5 文件 **48 pass / 0 fail**(含新增 B32/B32b/B33 + E2E 终态通知链路);e2e 文件含变异验证;全量 **1009 pass / 0 fail / 9 skip(1018 项)**;typecheck 双端 0;vitest 101/101。

## 1.-8 二轮独立复审(对照代理 + 对抗代理,2026-10-30)

主会话整改后又派两个全新独立上下文代理:①对照代理——对照《Codex 分析》复核修复与全部契约声称(含反向探针:pre-fix/post-fix 模拟接线实证 P1 机制);②对抗代理——对整改 diff 做 9 面攻击审查(别名突变/快照时点/生命周期/E2E 卫生等)。判定:「有条件对齐」+「可合入」,无 P0/P1。发现并整改:

| 级别 | 发现(代理证据要点) | 整改 |
|---|---|---|
| P2 | `MAX_SPAWN_AGENT_MODEL_OVERRIDES=5` 的「Codex 对齐」声称在《Codex 分析》全文无依据(grep 无此常量、无建议截断语义) | SubagentManager 常量注释与契约 §4 映射行降级为「nexus 自定上限,非上游常量」 |
| P2 | Codex 子代理继承 AGENTS.md 指令(§5.4-2),本仓子代理不继承项目指令/skills/memory,未声明 | 契约 §4 映射表补行 + §8.9 补记(后续批次) |
| P2 | 网关 fork E2E 半回归盲区:`liveParentMessages` 初值即 `turnMessages`(含暗语),首边界快照 ≡ 初值——**只删 onMessagesUpdated、保留 subagentParentMessages 时测试仍绿**,机制层无网关级覆盖 | 重构为两段式:先 spawn 非 fork 子代理取回暗语 BETA(只存在于其任务结果),再 fork——子代理须同时看到 OMEGA(父 user 消息)与 BETA(父工具结果)才确认;双变异验证:单独移除 onMessagesUpdated 或 subagentParentMessages 任一均转红 |
| P3 | 快照在 maxTurns 终止轮也投(2 次模型调用 3 份快照),与「模型请求边界」注释不符;投递活引用靠约定保证不回改 | 移至 maxTurns 检查之后(仅真正构造请求的迭代投递)+ 改投 `[...state.messages]` 防御性浅拷贝;B31 仍 2 份快照不变 |
| P3 | E2E 原型补丁 afterAll 用 `delete prototype.chatStream` 会永久删方法(赋值已覆盖原实现);注释「未识别调用回纯文本」与实际路由不符 | 保存原引用还原;注释改写(网关不经 engine.run,记忆抽取旁路不可达) |
| P3 | 契约 §5.1.1「含当前回合 user 消息,比引擎路径更接近」措辞易误读(引擎路径同样含 user 消息);EVIDENCE「契约 §4 已映射 V1/V2 混合」不成立;§8 未记 send_input interrupt/items、消息渲染格式差异;全量计数口径漂移 | §5.1.1 重写(差异实质=turn 内先前边界累积,两路径均不含 in-flight assistant 消息);§4 增补工具族版本口径段+resume_agent 点名;§8.5/8.6 扩充;§1.-7 计数勘误(见下) |

计数勘误:PR 正文/EVIDENCE 早期「全量 1012 pass」口径与实测不符——实测 **1003 pass / 0 fail / 9 skip(共 1012 项)**,1012 为总项数非 pass 数;二轮整改后为 **1005 pass / 0 fail / 9 skip(共 1014 项,含 B31 与 E2E×4)**。

定向门禁(二轮整改后):`bun test tests/r9Subagents.test.ts tests/r9SubagentManager.test.ts tests/subagent_execution.test.ts tests/agent_tool.test.ts tests/e2e/subagent.e2e.test.ts` → **44 pass / 0 fail**;e2e 文件 5 连绿(含双变异验证两轮)。

## 1.-7 主会话复审轮(独立审查 + 整改,2026-10-30)

主会话(独立于 A–J 八轮子代理审查)对全 PR 复审:对照《Codex 分析》逐条核对契约映射表(工具族为 V1/V2 务实混合,版本口径于二轮补入 §4);定向 42 测试、全量 1003 pass / 0 fail / 9 skip(共 1012 项,勘误见 §1.-8)、typecheck 双端 0 错误复验通过。发现并修复:

| 级别 | 发现 | 修复 |
|---|---|---|
| P1 | **server 网关路径 fork_context 静默空转**:网关每条 user_message 重建引擎、直接以本轮消息驱动 query,引擎 `conversationHistory` 恒为 `[system]` → fork 拿到 `[system]` → 被 B15 剥离 → 子代理继承空历史且无告警(E2E fork 场景只测引擎路径、网关场景只测 spawn/wait,组合缺口) | query 新增 `onMessagesUpdated` 模型请求边界快照钩子(与 drainPendingInput 同点、默认零影响);AgentEngineOptions 新增 `subagentParentMessages`;server 以 live 父消息快照注入引擎。新增网关 fork E2E(OMEGA 握手:子代理只有经 fork 副本才可能看到父消息暗语,行为级验证)+ B31 单测(快照形状×2、引用稳定) |
| P2 | 网关 E2E waitFor 谓词 `includes('777')` 可被 spawn 结果随机 UUID 中的 "777" 提前命中 → 偶发假失败(复审首跑即翻车一次,重跑 3 次全绿) | 谓词锁定 wait 结果专属 `timed_out` 字段;断言补 `completed` + `777` 双条件 |
| P3 | spawn `task_name` 描述承诺字符集但无校验(纯展示标签);若干 Codex 能力缺口未入已知限制;完成通知仅 onProgress 的模型侧影响未说明 | 删描述 charset 承诺;契约 §8 补记:items/reasoning_effort 未实现、并发与模型配置旋钮缺失、explore/plan 同名角色强制只读、SubagentNotification 模型侧影响(下回合需主动 list_agents) |

定向门禁(整改后):`bun test tests/r9Subagents.test.ts tests/r9SubagentManager.test.ts tests/subagent_execution.test.ts tests/agent_tool.test.ts tests/e2e/subagent.e2e.test.ts` → **44 pass / 0 fail**(39 单测 + B31 新增 1 + E2E×4);全量与 typecheck 复跑记录见 §2。

## 1.-6 E2E 轮:端到端测试 + E2E 发现的真实缺陷修复(2026-10-30)

新增 `tests/e2e/subagent.e2e.test.ts` 三场景(模型侧用按消息内容路由的调度器,父子共用 provider 下保持确定性):①引擎级——真实 AgentEngine+真实 query/StreamingToolExecutor,模型真实调用 spawn_agent → explore 子代理真实执行 view_file → wait_agent 取回 FINAL 结果 → 父回合完成,并断言完成后占额度语义;②fork——spawn_agent{fork_context} 经真实 getParentMessages 接线,子代理首轮含父历史副本+身份提示、system 槽唯一;③网关级——真实 startServer+真实 WebSocket+createDefaultAgentEngine 装配(customProvider 接线)驱动全链路,turn 结束 dispose 级联 closeAll。

E2E 首跑即暴露真实产品缺陷:**ask 权限模式下 spawn_agent 被 HITL 逐调用审批闸住**(无 UI 上下文直接挂起;与 Claude Code Task/Codex spawn 语义相悖——委托本身无副作用,子代理内部工具照常过闸)。修复:七工具纳入 PermissionEngine 只读放行集(ask/plan 放行;递归由 SUBAGENT_EXCLUDED_TOOLS 结构性阻断),B30 单测 + 三条 E2E 守护。定向 42/42(39 单测+3 E2E)。

## 1.-5 第七轮终验(通过,附备注)+ P3 措辞收敛(2026-10-30)

第七轮独立验证代理 J(35 组攻击实跑)判定:**通过(附备注)**——四项第六轮整改全部实证、回归全绿(定向 38/38、tsc 0)、无 P0/P1/P2;chained 分支不误告非 tools 父键、单侧 flow 守护经仓内 50 个真实模型 id 验证无误伤。三条 P3(记录性)已收敛:①混用告警的顺序限定措辞(嵌套在前的形态在消费层与纯嵌套不可区分,不告警但并集完整——契约两处措辞已改为精确表述);②契约 57/78/172 行"点号键告警"的陈旧表述随第六轮勘误对齐(列表值等价接受);③引号内转义引号(`- 'It''s'`)按首个闭引号截断,deny 收紧方向(fail-safe),契约已记录为已知边缘。

## 1.-4 第六轮审查(P2×2+P3×3 列整改,2026-10-30)

第六轮独立代理(约 50 组实跑)判「有条件通过」:三项第五轮收口变更本体零 P0/P1、无误伤(仓内 50 个真实模型 id 与单侧 flow 守护无冲突实证),但发现:①tools 首子键未知裸键(先于 deny)绕过 chained 分支告警(契约"任意深度未知键告警"对首子键失实);②引号项+尾注释被误拒(第三轮存量,组合面暴露);③混用告警顺序依赖/点号键列表值零告警/孤儿缩进键静默(三个 P3)。全部整改:chained 分支补 tools 根未知键告警、cleanListItem 引号内为内容引号外注释丢弃、混用告警移至消费层、孤儿缩进键 fail-loud 告警。B1f 增补三组断言。整改后:定向 38/38、全量 **1008 pass / 0 fail** / 9 skip(外网测试本轮亦通过)、tsc 0、vitest 101/101。

## 1.-3 第五轮终验(对齐判定)+ P2 收口(2026-10-30)

第五轮独立验证代理 H(30 组攻击实跑)最终判定:**对齐(附建议)**——零 P0/P1,四轮契约声称逐条有代码与实跑证据,无静默扩权/泄漏生效/崩溃。其两条 P2 建议(fail-loud 边缘)同批收口:①括号不平衡 flow 值(`model: [a`)纳入 non-scalar 告警;②tools 空间域规则——裸键凡缩进深于 `tools:` 根即属 tools 域,任意深度未知键告警且不可经块标量走私到顶层(堵二层未知键内 `model: >` 泄漏),平铺简写+嵌套 deny 混用改为**并集生效+混用告警**(不丢项)。B1f 增补四组断言。终态门禁:定向 38/38、全量 1008 pass/1 fail(外部 DuckDuckGo)/9 skip、tsc 0、vitest 101/101。

## 1.-2 对抗审查整改轮(2026-10-30 第五轮:第四轮独立复核)

第四轮验证代理 G(31 组对抗输入实跑)判定「未对齐」:块标量兄弟键(`tools:` 下 `model: >`/`allow: |`)绕过 insideTools 守护——键告警但块内容吞掉后续 deny 列表(零告警丢 deny)+嵌套 model 泄漏为模型锁;另 model/name 的 flow 集合值(`model: [a,b]`)被存成垃圾字符串模型锁。修复:块标量分支纳入同一 insideTools 判定(丢弃态吞内容)、块终止改为「缩进≤块键缩进」(被拒键后的真实 deny 照常生效)、标量字段 flow 守护。B1f 增补四组断言。修复后定向 38/38、全量 1008/1(外部)、tsc 0、vitest 101。

## 1.-1 对抗审查整改轮(2026-10-30 第四轮:第三轮独立复核)

第三轮终审代理 E(三方对齐终判)+ 缺陷代理 F(30 组对抗输入实跑)发现并已修复:

| 级别 | 发现(证据要点) | 修复 |
|---|---|---|
| P1×2 | fail-closed 只覆盖容器形状,列表项**内容层**失守:`- "Bash"` 引号项带引号入列永不匹配=静默扩权、`- Bash # 注释`/`- name: X` 映射项损坏、字面 `tools.deny:` 点号键整字段丢失;注释行重置列表归属截断剩余项(两代理均实跑复现) | 列表项统一清洗(去引号/剥尾注释)+严格工具名校验+逐项告警;注释行与空行同等跳过;点号键纳入 kv 键字符集落入既有告警;BOM 容忍;B1f 七组断言 |
| P2 | terminal.error 丢弃(401 被包装成 "no textual summary" 不可诊断);interrupt abort 窗口 send 搁浅邮件且谎报 delivered;keyless server 配置可铸造空 key 真 provider 外发任务内容;`>` 块标量段落分隔丢失;tools 下未知兄弟键静默(嵌套 model 泄漏为顶层模型锁);getRecord 死代码;B28b 恒真断言;§9 回滚声明失实;B1d 注记错位 | 全部修复:engine 透传 error;send 异步化等待落定;resolveProvider 凭据守护;块标量段落语义;未知键/深嵌套告警;删死代码;收紧断言;契约勘误 |

## 1.0 对抗审查整改轮(2026-10-30 第三轮:独立复核)

另两个全新独立上下文审查代理(契约/上游对照 C + 代码缺陷 D,全部结论附源码证据)复核上轮整改并攻击新代码,发现并已修复:

| 级别 | 发现(证据要点) | 修复 |
|---|---|---|
| P1 | 上轮 fail-closed 整改只堵了 `tools: {…}` 一种形状:flow 序列 `[A,B]`、裸标量、嵌套 `deny: [A]` 内联值、同缩进错位 `deny:`、简写+嵌套混用五类形状仍**静默丢 deny=扩权**(两代理均实测复现) | 六类形状逐一告警(B1d);块标量空行缓冲+块内伪键不逃逸(B1e);键值区空行不重置列表归属 |
| P1 | `interrupt()`/`wait()` 无 close 式重查:并发 close 删除记录后返回 undefined,被下游掩盖成 "Success"(代理 D 同 tick 实测复现) | wait/interrupt/close 一律从本地 record 句柄构造快照(B28b),并发 close 下永不 undefined |
| P1 | server 网关子代理误挂 `MockLLMProvider`(engine 未收到 provider,manager 取 engine 内部 Mock;父用真 provider)——存量断链被 R9 放大 | `createDefaultAgentEngine({ customProvider: provider, providerConfig: cfg })`,父子同源且模型覆盖可用 |
| P2 | 旧 Agent 工具父 signal 已中止仍冷启动 spawn;abort 监听器 race 后不摘除(每轮委托累积);`getRoleName()` 死代码;发布门禁 G28 行"行为零变化/B1–B24"与契约矛盾;fork+model 未记录取舍 | 提前中止短路(B29)、finally 摘除监听器、删除死方法、门禁行勘误、契约 §5.1.1 记录(V1 代码语义:fork 允许 model 覆盖) |

确认无害(附证据,记录在案):块标量空行截断已修;空行断链已修;dispose 与新引擎无全局态互踩;B12b 历史断言真实(sanitize 深拷贝快照);20ms sleep 时序非正确性关键。

## 1.1 对抗审查整改轮(2026-10-30 第二轮)

两个独立审查子代理(对照审查 + 代码缺陷审查)发现并已全部修复:

| 级别 | 发现 | 修复 |
|---|---|---|
| P0 | frontmatter 嵌套 `tools.deny`(契约文档格式)被扁平解析器静默丢弃,deny 失效=角色权限反而扩大;原 B1 测试用未文档化简写造成假绿 | 解析器支持缩进一层嵌套(`tools:`+`deny:`)、块标量(`>`/`|`)、列表项不覆盖标量;内联 `tools: {…}` 与非法 maxTurns 显式告警;B1 改用契约格式并新增 B1b/B1c 反例测试 |
| P1 | wait() 超时 setTimeout 提前返回不清理(legacy Agent 路径每次遗留最长 1h 定时器) | 保存 timer 句柄,提前返回与 finally 双路径 clearTimeout |
| P1 | server 路径每消息建引擎从不 dispose,R9 异步子代理成孤儿(额度/registry/审批上下文全部泄漏) | finally 增加 `engine.dispose()` 级联 closeAll |
| P1 | close 与 send follow-up 微任务交错可产生孤儿运行;并发双 close 返回 undefined | close 置 closing 标志(send 拒绝)+ await 后重查注册表(not found) |
| P1 | 模型校验忽略 `enabled:false`,禁用模型被 createProvider 静默替换 | listAvailableModels 过滤禁用模型 → 走 `Unknown model` 报错(Codex 语义),B25 |
| P2 | fork+显式 agent_type 未按 Codex 拒绝;interrupt 返回陈旧 running;进度回调抛出可悬挂状态机;`takePendingInput` 命名与契约不符;`terminal: any`/orchestrator 死代码;审批包装重复实现 | 全部修复:spawn 拒绝规则(B26)、interrupt 等待落定(B28)、safeProgress try/catch、统一 getPendingInput、QueryTerminal 类型+删 orchestrator、抽取 wrapSubagentApproval 共用 |
| 确认 | abortToReject 悬挂经推演无 unhandledRejection/无泄漏(Promise.race 对每个成员附 handler);spawn 额度检查原子;wait waiter 清理正确 | 无需修改(记录在案) |

## 2. 命令与结果(全部实跑)

| # | 命令 | 结果 |
|---|---|---|
| 1 | `bun test tests/r9Subagents.test.ts tests/r9SubagentManager.test.ts tests/subagent_execution.test.ts tests/agent_tool.test.ts tests/e2e/subagent.e2e.test.ts` | **42 pass / 0 fail**(E2E 轮后,含 3 条 E2E) |
| 2 | `bun test tests/`(全量回归) | **1008 pass / 1 fail / 9 skip**(31.0s);fail 仅 `R8-D docx_image_search 真实 DuckDuckGo`(外部网络,与 120f95d 基线一致) |
| 3 | `npm run typecheck`(node+web) | **0 errors** |
| 4 | `npx vitest run`(DOM 套件) | **22 files / 101 tests 全绿** |
| 5 | `npm run build`(electron-vite 生产构建) | **✓ built in 6.57s** |

## 3. 边界覆盖对照(契约 §6 → 测试)

B1–B4(含 B1b/B1c/B1d/B1e)→ r9Subagents.test.ts;B5–B22 及 B24/B25/B26/B27/B27b/B28/B28b/B29/B12b/B19b → r9SubagentManager.test.ts(B23 由存量 subagent_execution/agent_tool 测试守护)。B22 在首跑中抓出旧大写类型未映射的真缺陷(`unknown agent_type 'Explore'`);B1 在审查轮抓出 P0 解析器缺陷——两次证明测试对变异敏感,非假绿。

## 4. 与 Codex 对照的落地差异(诚实记录)

1. role 文件用 markdown+YAML frontmatter 而非 TOML(nexus 生态惯例,契约 §4 有意偏差);
2. 深度 1 用结构性工具剔除实现(而非运行时 depth 检查);
3. 持久化/rollout、AgentPath 寻址、消息板、nickname、驻留 LRU 未实现(契约 §3 非目标);
4. 完成通知走 onProgress,未新增 AgentEvent 联合类型(契约 §4 有意偏差)。

## 5. 局限

- 未做真机 Electron 冒烟与真实 LLM 的 spawn E2E(无生产 key 环境;Mock/GatedCapturing/NeverResolving 三类替身覆盖行为面)。
- 子代理并发运行的真实 I/O 交错(多子代理同时跑 Bash 等)依赖 StreamingToolExecutor 既有并发语义,未单独压测。
