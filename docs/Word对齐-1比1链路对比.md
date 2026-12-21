# Word 1:1 链路对比计划

> 目的:以**真实 Microsoft Word 的行为**为唯一标准(有官方来源证据),逐条对照本编辑器的实现,标记一致/差距/缺失,并给出修复方案与优先级。覆盖**操作链路**(选择、页眉页脚、插入、键盘)与**显示链路**(批注、修订、视图、上下文选项卡)。
>
> 建立时间:2026-10-02 | 状态标记:`✅一致` `⚠️有差距` `❌缺失` `➕超出Word` `❓待实测`(无官方来源,或我方未核验)

---

## 0. 标准来源(全部为 Microsoft 官方域名,调研时验证可达)

| # | 来源 | 覆盖域 |
|---|---|---|
| 1 | https://support.microsoft.com/en-us/word/select-text | SEL |
| 2 | https://support.microsoft.com/en-us/accessibility/word/keyboard-shortcuts-in-word | KEY/SEL |
| 3 | https://support.microsoft.com/en-us/word/insert-delete-or-change-a-comment | CMT |
| 4 | https://support.microsoft.com/en-us/word/using-modern-comments-in-word | CMT |
| 5 | https://support.microsoft.com/en-au/word/give-and-receive-feedback-in-word | CMT |
| 6 | https://support.microsoft.com/en-us/accessibility/word/use-a-screen-reader-to-add-read-and-delete-comments-in-word | CMT/KEY |
| 7 | https://support.microsoft.com/en-us/word/training/track-changes-in-word | TRK |
| 8 | https://support.microsoft.com/en-us/word/accept-or-reject-tracked-changes-in-word | TRK |
| 9 | https://support.microsoft.com/en-us/word/training/accept-tracked-changes | TRK |
| 10 | https://support.microsoft.com/en-us/word/training/insert-a-header-or-footer | HF |
| 11 | https://support.microsoft.com/en-us/word/edit-your-existing-headers-and-footers-in-word | HF |
| 12 | https://support.microsoft.com/en-us/word/change-or-delete-a-header-or-footer-on-a-single-page | HF |
| 13 | https://support.microsoft.com/en-us/word/create-different-headers-or-footers-for-odd-and-even-pages | HF |
| 14 | https://support.microsoft.com/en-us/word/add-page-numbers-to-a-header-or-footer-in-word | HF |
| 15 | https://support.microsoft.com/en-us/word/training/insert-page-numbers | HF |
| 16 | https://support.microsoft.com/en-au/word/insert-today-s-date-in-a-word-document | HF/INS |
| 17 | https://support.microsoft.com/en-us/accessibility/word/use-a-screen-reader-to-create-headers-or-footers-in-word | HF |
| 18 | https://support.microsoft.com/en-us/word/add-a-cell-row-or-column-to-a-table-in-word | CTX |
| 19 | https://support.microsoft.com/en-us/word/training/insert-a-table | INS |
| 20 | https://support.microsoft.com/en-us/word/training/wrap-text-around-a-picture-in-word | CTX |
| 21 | https://support.microsoft.com/en-us/word/change-default-text-wrap-setting-for-images | INS |
| 22 | https://support.microsoft.com/en-us/word/add-copy-or-remove-a-text-box-in-word | INS/CTX |
| 23 | https://support.microsoft.com/en-us/word/insert-wordart | INS/CTX |
| 24 | https://support.microsoft.com/en-us/word/insert-a-drop-cap | INS |
| 25 | https://support.microsoft.com/en-us/word/insert-a-page-break-in-word | INS |
| 26 | https://support.microsoft.com/en-us/word/insert-a-blank-page-in-word | INS |
| 27 | https://support.microsoft.com/en-us/word/read-documents-in-word | VIEW |
| 28 | https://support.microsoft.com/en-us/word/differences-between-using-a-document-in-the-browser-and-in-word | VIEW |
| 29 | https://support.microsoft.com/en-us/office/printing-and-print-preview | VIEW |
| 30 | https://support.microsoft.com/en-us/word/word-for-android-touch-guide | SEL(触屏佐证) |
| 31 | https://learn.microsoft.com/en-us/office/dev/add-ins/design/contextual-tabs | CTX(官方定义) |

---

## 1. 域 HF:页眉页脚编辑交互

| 编号 | 操作 | Word 标准(证据) | 我们现状 | 状态 | 差距/修复方案 | 优先级 |
|---|---|---|---|---|---|---|
| HF-01 | 双击页眉/页脚进入编辑 | "Double-click the header or footer you want to edit" [11] | `HeaderFooterArea.tsx:267` dblclick(含 450ms 双击兜底);gap 条 `hf-dom.ts`(makeGapHfEl dblclick);页间隙连点转发 `pagination-gaps.ts:415-441` | ⚠️ | 进入正常;**退出链路有卡死 bug**(见 P0-B):组件卸载竞态、分页重建摘离不触发 blur,导致 `doc-mode-hf-active` 永久残留、正文永久禁选中 | **P0** |
| HF-02 | 功能区入口插入页眉 | Insert > Header 选内置样式,进入编辑 [10] | Insert > 页眉/页脚下拉改为"**编辑{页眉/页脚}**(进入就地编辑,复用双击链路)+ 删除{页眉/页脚}";空部件无可双击的条时 hfForceShow 强制渲染 HFArea 后自动派发双击进入编辑(去重派发);原文本快填输入框已移除(Word 无此交互) | ✅ | 2026-10-08 已实现(内置样式库未做,单入口就地编辑为简化对齐);空页眉强制渲染路径待 GUI 实测 | ✅(样式库简化) |
| HF-03 | Header & Footer 上下文选项卡 | 含 Header/Footer/Page Number/Date & Time/Different First Page/Odd & Even/Close [15][17][10] | 选项(首页/奇偶不同)、位置(距顶/距底)、页码格式 + **Date & Time 按钮**(插入 `{DATE}` 域令牌到编辑面光标处)、红色 Close | ✅ | 2026-10-08 已补齐(引擎 DATE/TIME 域支持落地,见下);日期格式选择对话框未做(默认 locale 格式,标注简化) | ✅ |
| HF-04 | 退出:Close 按钮 / Esc / (Mac)双击页眉外区域 | [10][11] | Esc ✅(编辑面 keydown)、Ribbon Close ✅(`App.tsx:6336`)、双击空白 ✅(`App.tsx:6441-6453`) | ⚠️ | **缺"单击正文任意处即退出并把光标落到点击处"**(Word 实测行为);本项随 P0-B3 一并落地 | **P0** |
| HF-05 | Different First Page | 勾选后首页页眉内容被清空、可另设 [12] | titlePg 开关,Ribbon 复选框 + 页眉悬停 chips 双入口(`App.tsx:6462` 一带) | ✅ | 勾选后旧内容迁移行为与 Word 的差异待实测核对 | ❓ |
| HF-06 | Different Odd & Even Pages | 奇偶页分别编辑 [13] | evenOddHf + 奇/偶 chips 切换 | ✅ | — | — |
| HF-07 | 插入页码(位置/格式/X of Y) | [14][15] | Insert 选项卡:6 位置 + 页码格式对话框 + 移除页码(`ribbon-insert-tab.tsx:1390-1397`) | ✅ | — | — |
| HF-08 | 插入日期(可自动更新域) | [16] | docx-engine 新增 **DATE_MARK/TIME_MARK** 私有位标记 + `dateInstrs` 指令保真(fldChar 与 fldSimple 双路径解析,SAVEDATE 等不误判;保存回写 `w:dirty="true"` 域,Word 打开即刷新);显示侧实时替换为当前日期/时间;编辑面 `{DATE}`/`{TIME}` 令牌往返;HF 选项卡 Date & Time 按钮插入 | ✅ | 2026-10-08 已实现(6 例回环测试:解析/保真/回写/多标记单 run 扩展/令牌往返/活值替换);日期格式选择对话框未做(保留原格式指令保真,新插入用 locale 默认) | ✅ |
| HF-09 | Remove Header / Remove Footer | [10] | Insert > Header/Footer 下拉底部红色"删除{页眉/页脚}"项(HfEditor onRemove,清空该部件,已有内容时可用) | ✅ | 2026-10-08 已实现 | ~~P2~~ 已修 |
| HF-10 | 退出后光标落点 | 无官方来源 | 退出后焦点未主动落回正文 | ❓ | Word 实测补充;单击正文退出路径下光标自然落点击处(P0-B3) | — |
| HF-11 | 编辑页眉时正文变暗锁定 | 无官方来源(实测:正文灰显、不可编辑,点击正文即退出) | `styles.css:2801-2807`:正文 opacity .35 + 灰度 + pointer-events/user-select none | ✅ | 行为与 Word 实测一致;卡死 bug 由 P0-B 消除 | **P0**(bug) |

## 2. 域 SEL:文字选择

| 编号 | 操作 | Word 标准(证据) | 我们现状 | 状态 | 差距/修复方案 | 优先级 |
|---|---|---|---|---|---|---|
| SEL-01 | 按住拖拽选择 | [1] | ProseMirror 原生 | ⚠️ | **两个阻断 bug**(P0-A):① `workspace/ResizeHandle.tsx:50-61` 拖窗格分隔条给 body 挂 `userSelect='none'` 且快照恢复可被污染固化;② `RightAuxiliaryBar.tsx:140-195` 拖宽 `is-sidebar-resizing` 三件套(class+遮罩+pointer-events:none)在 mouseup 窗口外丢失时卡死 | **P0** |
| SEL-02 | 双击选词 | [1] | 原生 | ✅ | — | — |
| SEL-03 | 三击选段 | 官方仅触屏记载 [30],桌面待实测 | 原生 | ✅ | — | — |
| SEL-04 | Ctrl+A 全选 | [1][2] | TipTap 默认 + `extensions.ts:1243` 修复全选删除丢段落格式 | ✅ | — | — |
| SEL-05 | 行首 Shift+↓ 选一行 | [1] | 原生 | ✅ | — | — |
| SEL-06 | Ctrl+Shift+↓ 选至段尾 | [1][2] | 原生 | ✅ | — | — |
| SEL-07~10 | Shift+方向/词/行首尾/文档首尾 | [2] | 原生 | ✅ | 个别组合待实测 | ❓ |
| SEL-11 | Shift+PageUp/Down 选至屏幕顶/底 | [2] | 原生 | ❓ | 待实测 | — |
| SEL-12 | F8 扩展选择模式(词→句→段→篇) | [2] | `editor/extend-selection.ts` F8ExtendSelectionExtension:F8 激活并逐级扩展 词→句→段→整篇(Intl.Segmenter 句子分段,含句尾空格与 Word 一致;Word 的"节"级在单节文档等价整篇,已并入),Shift+F8 逐级缩小(词级再缩即停止),Esc 停止;键入或外部选区变化自动退出 | ✅ | 2026-10-08 已实现(7 例判别测试);点击/方向键的扩展式延伸未做,列为后续细化 | ✅(细化项遗留) |
| SEL-13 | Ctrl+Shift+F8 纵向块选择 | [2] | 无 | ❌ | 工作量大,列长期 | P2 |
| SEL-14 | 边距区单击选行/双击选段/Ctrl+点选句 | 无官方来源(社区佐证) | `editor/margin-select.ts` MarginSelectExtension:左内边距"选择条"mousedown——单击选可视行(coordsAtPos top 跃变二向扩展)、双击选整段、Ctrl/⌘+单击选所在句(复用句子分段);悬挂缩进探入边距的正文仍是普通点击 | ✅ | 2026-10-08 已实现(句子助手有测试;行/段依赖真实排版,待 GUI 实测);边距拖拽跨行多选未做,列为细化 | ✅(拖拽多选遗留) |
| SEL-15 | 跨页拖拽连续选择 | [1](可选择不同位置文本) | 页眉/页脚条 `user-select:text` 截胡跨页拖选(已修);`.page-gap` 自身 user-select:none 不打断 Chromium 跨区拖选 | ✅ | 2026-10-08 已修:正文模式页眉/页脚条改 `user-select:none`(Word 页眉为独立 story,正文模式下不可拖选),编辑面(`.page-hf-editing`)保留可选(styles.css `.page-gap .page-hf` 规则组) | ~~P1~~ 已修 |
| SEL-16 | 单击文档区任意空白收起当前选区 | [1](Word 中单击任意位置都会收起选区) | `editor/blank-click.ts` BlankClickExtension:document 捕获阶段 mousedown——页面边距(目标为 .doc-page 根,右边距/末行下方 posAtCoords 探测落光标,左边距让位选择条)、页缝(.page-gap)、正文模式页眉区(.page-hf,阻止原生焦点抢夺;双击进编辑不受影响)单击均收起选区;HF 编辑模式(chrome .doc-mode-hf-active)与 Ribbon/顶部 chrome 放行(Word 对齐:功能区命令需作用于选区) | ✅ | 2026-10-09 已实现;CDP 扫掠第 1~4 页右缘/左缘/页缝 8 点全部收起(左缘命中选择条=选行为 Word 正确行为);双击页眉进入 HF + 单击正文退出回归✓ | ~~P1~~ 已修 |

## 3. 域 CMT:批注显示与交互

| 编号 | 操作 | Word 标准(证据) | 我们现状 | 状态 | 差距/修复方案 | 优先级 |
|---|---|---|---|---|---|---|
| CMT-01 | 新建批注(选中→Review>New Comment / Ctrl+Alt+M / 右键) | [3][4] | Ribbon ✅、右键 ✅;快捷键平台拆分:Windows **Ctrl+Alt+M**(Word 标准,Ctrl+Alt+A 保留为别名)、Mac ⌥⌘A(Word for Mac 标准);段落对话框 ⌥⌘M 仅 Mac 生效 | ✅ | 2026-10-08 已对齐(`App.tsx` 快捷键区) | ~~P2~~ 已修 |
| CMT-02 | 批注显示为边距气球 | [3] | `margin-annotations.ts:65-84`:右侧 markup 列气泡+虚线引线 | ✅ | — | — |
| CMT-03 | Contextual 视图(就近显示,已解决隐藏) | [4][6] | 气球常显 + 已解决隐藏 ✅ | ✅ | — | — |
| CMT-04 | List 视图(点击定位/高亮/滚动) | [4] | `CommentsPanel.tsx:32-43` jumpTo + 350ms 闪烁 | ✅ | — | — |
| CMT-05 | Show Comments 切换 Contextual/List | [4] | Review > 显示批注下拉:**上下文视图**(边距气泡,关面板)/ **列表视图**(列表面板,隐气泡),✓ 标记当前模式;切换即定向重同步边距注解(marginFactorRef 复用最近缩放因子);修订红线/气泡不受批注视图影响 | ✅ | 2026-10-08 已实现(官方现行文档即 Contextual/List 两态);视图切换的气泡显隐待 GUI 实测确认 | ✅ |
| CMT-06 | 回复批注(线程) | [3][5] | `CommentsPanel.tsx:292-324` | ✅ | — | — |
| CMT-07 | 解决/重开(解决后仅 List 可见) | [5][4] | 整线程解决/重开,面板"已解决(n)"折叠分组 | ✅ | — | — |
| CMT-08 | 删除单条 / 全部删除 | [3][6] | 单条 ✅;Review 批注组"删除所有批注"按钮(commentCount=0 禁用,`review-actions.ts` deleteAllComments 级联清除含回复) | ✅ | 2026-10-08 已实现(i18n 20 语言) | ~~P2~~ 已修 |
| CMT-09 | 批注导航 Alt+R,N / Alt+R,V | [6] | `editor/comments.ts` gotoComment(文本 mark + 跨段块属性双锚点,环形回绕,落点闪烁)+ Review 批注组 上一条/下一条 按钮 + Alt+R→N/V 键尖序列 | ✅ | 2026-10-08 已实现(含 5 个判别测试) | ~~P2~~ 已修 |
| CMT-10 | 审阅窗格(修订+批注统计) | [7] | `components/ReviewingPane.tsx` + `editor/reviewing-pane.ts`:Review > 审阅窗格下拉(垂直/水平,再选同项关闭);按文档顺序列出全部修订(13 种 kind 归并为 插入/删除/格式/插删 四类标签,按作者着色,含作者/日期/摘录)与批注线程(回复折叠计数);**顶部统计摘要**(可见修订数 · 批注数含回复,官方:"displays the exact number");点击条目选中并滚动定位正文锚点(批注复用闪烁);editor 'update' 事件驱动刷新 | ✅ | 2026-10-08 已实现(3 例纯函数测试);面板观感与定位待 GUI 实测 | ✅ |
| CMT-11 | 编辑他人批注仅限审阅窗格 | [4] | 单机场景 N/A | — | — | — |

## 4. 域 TRK:修订(Track Changes)

| 编号 | 操作 | Word 标准(证据) | 我们现状 | 状态 | 差距/修复方案 | 优先级 |
|---|---|---|---|---|---|---|
| TRK-01 | 开启修订(按钮高亮) | [7] | ✅ | ✅ | — | — |
| TRK-02 | Simple Markup:左边距红线 | [7] | `margin-annotations.ts:270-297` change-bar 竖线,点击切换 simple/all(`App.tsx:973-979`) | ✅ | 超出 Word:红线可点击切换 | ➕ |
| TRK-03 | All Markup:内联+气球、按作者配色 | [7] | `editor/rev-colors.ts`:作者名 FNV-1a 稳定散列到 10 色循环(slot 0=既有红,单作者文档观感不变),每色 light/dark 双档;ins/del mark 内联注入 `--rev-ink/--dk-rev-ink`,CSS 双档取色(含 `.page-dark` 暗页);修订气泡(边框+标签)与左边距红线同色(RevItem/Seg 携带作者,合并 bar 取首个作者色) | ✅ | 2026-10-08 已实现(6 例测试);**确切 Word 官方作者色板无公开文档,自定 10 色待实测校准(❓)**;表格行/单元格修订底色(styles.css:1881-1926)维持结构性红/绿,未按作者 | ✅(色板待实测) |
| TRK-04 | No Markup:显示最终效果(临时隐藏) | [7][8] | `RevisionDisplayMode='none'`:隐藏删除、插入正常 | ✅ | — | — |
| TRK-05 | Original:显示原始文档 | [7] | `'original'`:隐藏插入、删除正常 + decoration 恢复旧格式(`App.tsx:966-967`) | ✅ | — | — |
| TRK-06 | 删除线/下划线呈现 | [7] | `styles.css:2977-2993` | ✅ | (配色并入 TRK-03) | — |
| TRK-07 | 接受/拒绝后自动跳下一条 | [8] | `revisions.ts` acceptCurrent/rejectCurrentRevision 默认 `advance=true` 调用 gotoRevision(+1) | ✅ | 2026-10-08 已修(参数可退出,供未来右键单条场景 TRK-08 使用) | ~~P1~~ 已修 |
| TRK-08 | 右键单个修订接受/拒绝(不跳转) | [8](Web/iOS) | ContextMenu 新增"接受修订/拒绝修订"项(`revisionAtSelection` 判定光标/选区所在修订,无前向回退;单条调用 `advance=false` 不自动跳下一条) | ✅ | 2026-10-08 已实现 | ~~P2~~ 已修 |
| TRK-09 | Accept/Reject All | [8][9] | 分裂按钮含全部 ✅,另有按作者筛选(超出) | ✅➕ | — | — |
| TRK-10 | Next/Previous 修订浏览 | [8] | `revisions.ts:562` gotoRevision ✅ | ✅ | — | — |

## 5. 域 CTX:上下文选项卡

| 编号 | 规则 | Word 标准(证据) | 我们现状 | 状态 | 差距/修复方案 | 优先级 |
|---|---|---|---|---|---|---|
| CTX-01 | 特定事件出现、位于功能区右端 | [31] | 5 个上下文选项卡:tableDesign/tableLayout(`Ribbon.tsx:822`)/pictureFormat(:842)/shapeFormat(:864)/headerFooter(:877) | ✅❓ | 是否严格右端待核验 | — |
| CTX-02 | 光标入表出现 Table Design/Layout | [18] | ✅ | ✅ | — | — |
| CTX-03 | 选中图片出现 Picture Format | [20] | ✅ | ✅ | — | — |
| CTX-04 | 选中文本框/形状出现 Shape Format | [22] | ✅ | ✅ | — | — |
| CTX-05 | 进入 HF 编辑出现 Header & Footer | [15] | ✅(activeHfEditing 驱动) | ✅ | — | — |
| CTX-06 | WordArt 用 Shape Format | [23] | WordArt 作为形状插入 | ✅ | — | — |
| CTX-07 | Draw 上下文选项卡 | 无官方来源 | Draw 为常驻选项卡(Word 亦常驻) | ✅ | — | — |
| CTX-08 | 消失时机 | 官方仅正面描述 [31] | 随状态消失 | ✅ | — | — |

## 6. 域 VIEW:视图模式

| 编号 | 操作 | Word 标准(证据) | 我们现状 | 状态 | 差距/修复方案 | 优先级 |
|---|---|---|---|---|---|---|
| VIEW-01 | 页面视图(Ctrl+Alt+P) | [28][2] | print 模式(分页+页缝+HF)✅ + **Ctrl+Alt+P/O/N 快捷键已补**(切换视图并退出阅读模式) | ✅ | 2026-10-08 已补(原 Ctrl+O 打开文件增加 !altKey 防劫持) | ~~P2~~ 已修 |
| VIEW-02 | Web 版式 | [28] | `styles.css:9881-9896` 去分页 | ✅ | — | — |
| VIEW-03 | 大纲视图(Ctrl+Alt+O) | [28][2] | 标题层级 + 折叠箭头(`heading-folding.ts`)+ Ctrl+Alt+O | ✅ | 快捷键 2026-10-08 随 VIEW-01 落地 | ~~P2~~ 已修 |
| VIEW-04 | 草稿视图(Ctrl+Alt+N) | [28][2] | **draft 视图**:View 选项卡"草稿视图"按钮 + Ctrl+Alt+N;连续文本、无分页/页眉页脚(非 print 模式自动停用分页)、保留阅读度量宽度(`.view-draft` CSS) | ✅ | 2026-10-08 已实现 | ~~P2~~ 已修 |
| VIEW-05 | 阅读视图(Esc 退出) | [27][2] | readMode:隐藏 Ribbon/面板 + Esc 退出 + 强制 100%(`App.tsx:1663-1670,2821-2837`) | ✅ | — | — |
| VIEW-06 | 打印预览(设置+预览同屏、逐页、缩放) | [29] | PrintDialog:页范围+预览同屏、逐页导航 ✅;**手动缩放已补**——−/+ 按钮(步进 10%)、滑杆(25%–300%,步进 5)、实时百分比、"适应窗口"复位(默认自动 fit,滑杆显示实时 fit 值);手动放大后窗格滚动(safe center) | ✅ | 2026-10-08 已实现;纸张方向维持交由系统打印对话框(与 Word Backstage 差异保留说明) | ~~P2~~ 已修 |

## 7. 域 INS:插入操作

| 编号 | 操作 | Word 标准(证据) | 我们现状 | 状态 | 差距/修复方案 | 优先级 |
|---|---|---|---|---|---|---|
| INS-01 | 分页符(Ctrl+Enter) | [25][2] | ✅ | ✅ | — | — |
| INS-02 | 空白页 vs 分页符语义 | [26] | 两者齐备,语义一致 | ✅ | — | — |
| INS-03 | 表格网格悬停预览 | [19] | 10×8 网格悬停高亮 | ✅ | — | — |
| INS-04 | 表格插入后光标/上下文 | [18] | 光标入表自动上下文选项卡 | ✅ | 插入后光标精确落点待实测 | ❓ |
| INS-05 | 图片默认嵌入型 | [21] | In line with text 默认 | ✅ | — | — |
| INS-06 | 文本框(拖画/选中边框复制) | [22] | Draw Text Box + docProtected | ✅ | — | — |
| INS-07 | WordArt 占位符高亮待输入 | [23] | ✅ | ✅ | — | — |
| INS-08 | 首字下沉(Dropped/In margin) | [24] | ✅ | ✅ | 默认参数与 Word 差异待实测 | ❓ |

## 8. 域 KEY:光标与键盘

| 编号 | 按键 | Word 标准(证据) | 我们现状 | 状态 | 差距/修复方案 | 优先级 |
|---|---|---|---|---|---|---|
| KEY-01~03 | Home/End、Ctrl+Home/End、PageUp/Down | [2] | 原生 | ✅❓ | PageUp/Down 滚动+光标行为待实测 | — |
| KEY-04 | Ctrl+PageUp/Down 翻页 | [2] | `page-gap-nav.ts` pageTopJump:向下取首个 > head 页缝、向上取上一页页缝,Selection.near+scrollIntoView | ✅ | 2026-10-08 已实现(PageGapNavExtension handleKeyDown 挂钩) | ~~P1~~ 已修 |
| KEY-05 | Ctrl+方向(词/段) | [2] | 原生 | ✅ | — | — |
| KEY-06 | Ctrl+Alt+PageUp/Down 屏幕顶/底 | [2] | ❓ | ❓ | 待实测 | — |
| KEY-07 | Shift+F5 / Ctrl+Alt+Z 最近编辑位置循环 | [2] | `editor/last-edit-jump.ts` LastEditTracker(环形栈最多 4 处,±2 去重,逆序循环回绕;appendTransaction 记录编辑落点,跳转不计入)+ Shift+F5/Ctrl+Alt+Z 键处理 | ✅ | 2026-10-08 已实现(含端到端键盘事件测试);Word 的"刚打开文档跳到上次会话最后编辑处"跨会话持久化未做,列为细化 | ✅(跨会话持久化遗留) |
| KEY-08 | Ctrl+Backspace/Delete 删词 | [2] | 原生 | ✅ | — | — |
| KEY-09 | 选区删除/键入替换 | 无官方来源 | PM 原生 | ✅ | — | — |
| KEY-10 | Esc(取消/停止扩展/退出阅读/HF/批注焦点) | [2][27][10] | HF 退出 ✅、阅读退出 ✅ | ✅ | — | — |
| KEY-11 | Ctrl+Z/Y | [2] | ✅ | ✅ | — | — |
| KEY-12 | Ctrl+F / Ctrl+G | [2] | FindPanel ✅ / Ctrl+G ❓ | ❓ | 定位对话框待核验 | P2 |
| KEY-13 | Ctrl+Enter 分页符 | [2] | ✅ | ✅ | — | — |
| KEY-14 | Alt+R,N / Alt+R,V 批注导航 | [6] | App keydown 键尖序列:Alt+R 布防(2s 窗)→ N/V 导航,任意其它键解除(随 CMT-09) | ✅ | 2026-10-08 已实现 | ~~P2~~ 已修 |
| KEY-15 | Ctrl+Alt+P/O/N、Alt+W,F 视图快捷键 | [2] | 无(随 VIEW-01) | ❌ | P2 | P2 |

---

## 9. P0 修复清单(本轮实施)

### P0-A 正常选中失效(SEL-01)

| # | 问题 | 位置 | 修复 | 验收(复现路径) |
|---|---|---|---|---|
| A1 | 拖窗格分隔条后 body `userSelect='none'` 永久残留(快照恢复竞态 + pointerup 丢失无兜底) | `src/renderer/src/workspace/ResizeHandle.tsx:50-61` | 结束时无条件恢复 `''`(弃快照);补 pointercancel/lostpointercapture/blur 兜底 | 拖动 Word 窗格分隔条后,正文可正常拖选;连拖两次(制造快照污染)后仍可选中 |
| A2 | 拖右栏把手把 mouseup 释放在窗口外 → `is-sidebar-resizing` class + 全屏遮罩 + `.editor-scroll` pointer-events:none 卡死 | `src/renderer/src/components/RightAuxiliaryBar.tsx:140-195` | 补 window blur / pointercancel / 组件卸载三重兜底复位 | 拖宽右栏、把鼠标拖出窗口外松手,回到窗口后编辑器立即可选中可点击 |

### P0-B 页眉页脚模式卡死 + Word 式退出(HF-01/04/11)

| # | 问题 | 位置 | 修复 | 验收 |
|---|---|---|---|---|
| B1 | 提交时组件卸载 → `active:false` 永不派发;初始挂载误派发 `active:false` 会打断 gap 版编辑 | `components/word/components/HeaderFooterArea.tsx:163-167` | effect cleanup 在 editing=true 卸载时补派发;挂载首次不派发 | 双击首页页眉 → 清空文字 → 点击正文:正文恢复可选可编;编辑页 3 页眉时首/末页 HFArea 重渲染不打断编辑 |
| B2 | 编辑中 wrap 被分页重建摘离 → 不触发 blur → 卡死;各处退出逻辑分散 | `components/word/editor/hf-dom.ts`(makeGapHfEl)、`pagination-gaps.ts` | 模块级 HF 会话注册表 + page-gap widget destroy 回调兜底派发 `active:false`;导出统一 `exitAllHfEditing()` | 编辑 gap 页眉时触发重新分页(如正文输入),编辑面正常提交/退出,正文恢复 |
| B3 | 缺"单击正文退出 HF 并落光标";250ms blur 保护窗会 refocus 抵抗退出 | `components/word/App.tsx:6336-6346,6441-6453` | Ribbon Close/page-wrap 双击统一走 `exitAllHfEditing()`(置 closing 标志越过保护窗);HF 编辑中在正文区捕获 mousedown 即退出,光标落点击处 | 进入页眉编辑后单击正文任意处:页眉提交、正文恢复亮度、光标落在点击处;Esc/Close/双击空白全部可靠生效 |

### 验证命令

- `npm run typecheck:node && npm run typecheck:web`(项目现有双端类型检查门禁)
- `npm run build`(生产构建)
- 现有测试套件(如可运行)全绿

### 修复记录(2026-10-02 实施)

| # | 落点 | 状态 |
|---|---|---|
| A1 | `workspace/ResizeHandle.tsx`:弃快照恢复,结束时无条件清空 cursor/userSelect;新增 `onLostPointerCapture` 收尾(pointerup 不送达场景) | ✅ 已实施 |
| A2 | `components/RightAuxiliaryBar.tsx`:重构为可重入 `finishDrag`,mouseup/blur(窗口失活)/组件卸载三路兜底复位 `is-sidebar-resizing` 三件套 | ✅ 已实施 |
| B1 | `word/components/HeaderFooterArea.tsx`:仅编辑态派发事件(挂载不再误发 active:false),cleanup 覆盖卸载路径 | ✅ 已实施 |
| B2 | `word/editor/hf-dom.ts`:新增 HF 会话注册表(`registerHfEditSession`/`unregisterHfEditSession`/`exitAllHfEditing`);gap 版编辑重构为幂等 `finishEdit` + closing 豁免;`word/editor/pagination-gaps.ts` page-gap widget 补 `destroy` 兜底(分页重建摘离编辑中条目时复位全局模式) | ✅ 已实施 |
| B3 | `word/App.tsx`:Ribbon Close 与 page-wrap 双击统一走 `exitAllHfEditing()`;新增 HF-04 效果——编辑中在 `.app-content` 内 mousedown(目标不在 `.page-hf`/`.hf-variant-chips`)即退出并同步摘除 `doc-mode-hf-active`,光标精确落到点击处 | ✅ 已实施 |
| 附 | React 版与 gap 版会话切换顺序修正:先注册(关闭旧会话)再派发 active:true,杜绝"编辑中却显示非编辑态"的错序 | ✅ 已实施 |
| 附 | `hf-dom.ts` 内原始 NUL 字节改写为等价 `\x00` 转义(无行为变化,修复工具链把该文件当二进制的问题) | ✅ 已实施 |

**验证证据(2026-10-02)**:`typecheck:node` 0 错、`typecheck:web` 0 错;`bun test` 897 pass / 0 fail / 1 skip(121 文件、23762 断言);`electron-vite build` ✓。
**GUI 复现路径验收**(拖分隔条后选中 / 拖右栏把手窗外松手后选中 / 页间隙连点进入 HF 后点正文恢复 / 清空页眉提交后正文恢复)待人工在运行的应用中确认。

---

## 10. P1/P2 路线图

| 优先级 | 项 | 编号 | 状态 |
|---|---|---|---|
| P1 | 跨页拖选不被 page-gap 截断 | SEL-15 | ✅ 2026-10-08 |
| P1 | 接受/拒绝修订后自动跳下一条 | TRK-07 | ✅ 2026-10-08 |
| P1 | Ctrl+PageUp/PageDown 翻页 | KEY-04 | ✅ 2026-10-08 |
| P2 | 新建批注快捷键平台拆分(Ctrl+Alt+M / ⌥⌘A) | CMT-01 | ✅ 2026-10-08 |
| P2 | 删除全部批注 | CMT-08 | ✅ 2026-10-08 |
| P2 | Remove Header / Remove Footer | HF-09 | ✅ 2026-10-08 |
| P2 | 批注导航 Alt+R,N/V + Review 上一条/下一条按钮 | CMT-09/KEY-14 | ✅ 2026-10-08 |
| P2 | 视图快捷键 Ctrl+Alt+P/O/N + 草稿视图 | VIEW-01/03/04 | ✅ 2026-10-08 |
| P2 | F8 扩展选择(词→句→段→篇, Shift+F8 缩小, Esc 停止) | SEL-12 | ✅ 2026-10-08 |
| P2 | 右键修订接受/拒绝菜单(单条不跳转) | TRK-08 | ✅ 2026-10-08 |
| P2 | 修订按作者着色(内联/气泡/红线,暗页双档) | TRK-03 | ✅ 2026-10-08 |
| P2 | 打印预览手动缩放(±/滑杆/百分比/适应窗口) | VIEW-06 | ✅ 2026-10-08 |
| P2 | Shift+F5 最近编辑位置 4 处循环(+Ctrl+Alt+Z) | KEY-07 | ✅ 2026-10-08 |
| P2 | 边距选择条:单击选行/双击选段/Ctrl 选句 | SEL-14 | ✅ 2026-10-08 |
| P2 | 批注显示模式切换(Contextual/List) | CMT-05 | ✅ 2026-10-08 |
| P2 | Insert>页眉/页脚 就地编辑入口 | HF-02 | ✅ 2026-10-08 |
| P2 | 审阅窗格(垂直/水平,统计+列表+定位) | CMT-10 | ✅ 2026-10-08 |
| P2 | 页眉页脚富文本编辑(Ribbon 格式命令路由到 HF 编辑面) | HF 关联 | ✅ 2026-10-08 |
| P2 | HF 上下文选项卡 Date & Time(docx-engine DATE/TIME 域) | HF-03/08 | ✅ 2026-10-08 |

> 至此第 10 节路线图全部条目闭环(2026-10-08)。后续细化项(非路线图欠账):F8 点击/方向键延伸、HF 样式库、日期格式选择对话框、修订表格底色按作者、审阅窗格内接受/拒绝操作、跨会话 Shift+F5 持久化、边距拖拽多选。

### 修复记录(2026-10-08 第三批:CMT-09 批注导航 + VIEW-01/03/04 视图快捷键与草稿视图)

| # | 落点 | 说明 | 状态 |
|---|---|---|---|
| CMT-09/KEY-14 | `word/editor/comments.ts` | `commentAnchors`(文本 mark `comment` + 跨段块属性 `commentStarts/Ends` 双锚点收集)+ `gotoComment`(环形回绕,复用 gotoRevision 模式;落点闪烁复用面板动画)。**测试驱出的边界修正**:光标在锚点内部/尾部时,回退导航以当前锚点 `from` 为参照,否则会重复命中当前锚点 | ✅ |
| CMT-09 | `word/App.tsx` | Alt+R 键尖序列:Alt+R 布防(2 秒窗)→ N/V 导航,任意其它键解除(纯修饰键保持布防);无 canEdit 限制(只读文档可导航批注,与 Word 一致) | ✅ |
| CMT-09 | `ribbon-tabs.tsx` + `Ribbon.tsx` + `App.tsx` | Review 批注组新增 上一条/下一条 按钮(0 条禁用,IconUndo/IconRedo 与修订导航同款) | ✅ |
| VIEW-01/03 | `word/App.tsx` | Ctrl/⌘+Alt+P/O/N 视图快捷键(切换并退出阅读模式);**顺带修复**:原 Ctrl+O"打开文件"未查 altKey,会劫持 Ctrl+Alt+O,已加 `!e.altKey` | ✅ |
| VIEW-04 | `ribbon-tabs.tsx` + `styles.css` | 新增 draft 视图(ViewMode 类型 + View 选项卡按钮 + `.view-draft` CSS:连续文本、无页眉页脚、保留阅读度量宽度;分页随非 print 模式自动停用)+ Ctrl+Alt+N | ✅ |
| 测试 | `tests/docx/comment-navigation.test.ts` | 5 个判别测试:锚点收集顺序、正向 1→2→3→回绕 1、反向 3→2→1→回绕 3、无批注返回 false、动态添加后可导航 | ✅ |
| i18n | `i18n/ribbon/*`(20 文件) | ribbonPrevComment(+Tip)、ribbonNextComment(+Tip)、ribbonDraftView(+Tip) 六键 | ✅ |

### 修复记录(2026-10-09 第十批:用户实测「单击取消不掉」闭环——空白区收选区 + 保护块选中态可取消)

| 项 | 改动 | 说明 | 状态 |
| --- | --- | --- | --- |
| SEL-16 | `word/editor/blank-click.ts`(新)+ `extensions.ts` 注册 | 空白单击收选区扩展(详见 SEL-16 行) | ✅ |
| SEL 补 | `word/editor/extensions.ts` wireProtectedInteractionMode | 已选中(NodeSelection)的保护块块内再次单击 = 取消选中(stopPropagation + preventDefault,光标经 posAtCoords 落到点击处);不再每次兜底 selectObject() 重选——旧交互下选中的块在块内怎么点都取消不掉。move-handle(显式选中)与编辑模式(继续编辑)语义保留 | ✅ |
| GPU 注记 | `main/index.ts` | 移除与 disable-gpu 矛盾的 disable-software-rasterizer / disable-gpu-compositing(选区高亮绘制层预防) | ✅ |

**定位与验证过程(2026-10-09,CDP 可信鼠标事件直连真实 Electron 实例)**:用户报告选中后单击取消不掉 → 裸表格取消路径全正常(单击/切换/拖选/再单击)→ 逐域扫掠发现死区:页面右边距/页缝/正文模式页眉区的单击根本不改变选区(事件到不了文字位置或被页眉容器抢焦点)→ 新增 BlankClickExtension 后 4 页 × 右缘/左缘/页缝扫掠全部收起;期间排除了三个假阳性(Ribbon/顶部 chrome 点击保留选区是 Word 对齐行为;左缘单击=选择条选行;克隆测量编辑器假锚点)。双击页眉进入 HF 编辑、单击正文退出均回归通过。

**验证证据(2026-10-09)**:`typecheck` 双端 0 错;`bun test` 932 用例:930 pass / 1 skip / 1 fail——唯一失败为 e2e_real 真实 LLM 网络调用在全量负载下 30s 超时,单跑复验通过(环境抖动,非本批改动域)。CDP 诊断端口与 scripts/cdp-*.mjs、截图均已清理,Electron 以干净配置重启。

**验证证据(2026-10-08)**:`typecheck` 双端 0 错;`bun test` **902 pass / 0 fail / 1 skip**(903 用例,含新增 5 例;R8-D headless 落盘超时抖动复跑干净,维持第二批判定);`electron-vite build` ✓。

### 修复记录(2026-10-08 第四批:SEL-12 F8 扩展选择 + TRK-08 右键修订菜单)

| # | 落点 | 说明 | 状态 |
|---|---|---|---|
| SEL-12 | `word/editor/extend-selection.ts`(新文件)+ `extensions.ts` 注册 | F8 扩展选择:激活选词(Intl.Segmenter 词/句分段;词间空格回落单字符),连按逐级 词→句→段→整篇(Word 的"节"级单节文档等价整篇,已并入并在代码注明);Shift+F8 逐级缩小、词级再缩即停止并回落锚点;Esc 停止;键入或任何非本插件选区变化自动退出(Word 同义)。空级自动跳过(如空段的词/句级) | ✅ |
| TRK-08 | `word/editor/revisions.ts` + `components/ContextMenu.tsx` | 新导出 `revisionAtSelection`(光标包含/选区重叠判定,**无前向回退**——仅真正落在修订上才显示菜单项);右键菜单新增"接受修订/拒绝修订",调用 accept/rejectCurrentRevision(editor, **false**)——单条处理不自动跳下一条(第二批预留的 advance 参数在此启用) | ✅ |
| 测试 | `tests/docx/f8-extend-and-revision-context.test.ts` | 7 例判别测试:四级区间嵌套含文本断言、F8 升降级全链路、词级以下停止+锚点回落+模式复位、键入后模式重置、修订包含/排除/重叠判定 | ✅ |
| i18n | `i18n/app/*`(20 文件) | appAcceptRevision / appRejectRevision 两键 | ✅ |

**验证证据(2026-10-08 第四批)**:`typecheck` 双端 0 错;`bun test` **909 pass / 0 fail / 1 skip**(910 用例,+7);`electron-vite build` ✓。

### 修复记录(2026-10-08 第五批:TRK-03 修订按作者着色 + VIEW-06 打印预览手动缩放)

| # | 落点 | 说明 | 状态 |
|---|---|---|---|
| TRK-03 | `word/editor/rev-colors.ts`(新) | `revisionAuthorColor/revisionAuthorVars`:作者名 FNV-1a 稳定散列 → 10 色循环,light/dark 双档;slot 0 与既有 `--docs-paper-rev-ink` 完全一致(单作者文档零观感变化) | ✅ |
| TRK-03 | `word/editor/marks.ts` | ins/del mark renderHTML 内联注入 `--rev-ink/--dk-rev-ink`(纯 attrs 派生,渲染稳定) | ✅ |
| TRK-03 | `word/styles.css` | `.doc-ins/.doc-del` 取 `var(--rev-ink, --docs-paper-rev-ink)`;`.page-dark` 块内新增暗页双档规则;`.change-bar`/`.rev-bubble`/`.rev-bubble-label` 同步走作者变量 | ✅ |
| TRK-03 | `word/editor/margin-annotations.ts` | `RevItem`/`Seg` 携带 author(del mark / rprChange / pPrChange·paraMarkDel JSON 解析 / REV_SELECTOR 元素 data 属性);修订气泡注入作者色变量+title 显示作者;合并 bar 取首个作者色;隐藏删除的锚点 bar 同样带作者 | ✅ |
| VIEW-06 | `word/components/PrintDialog.tsx` + `styles.css` | 手动缩放:−/+ 按钮(±10%)、滑杆(25%–300%/5)、实时百分比、**适应窗口**复位;默认自动 fit(滑杆镜像实时 fit 值);手动模式下窗格 `overflow:auto + safe center` 可滚动;测量前先复位 zoom=1 保证读数稳定 | ✅ |
| 测试 | `tests/docx/rev-author-colors.test.ts` | 6 例:空作者保持红档、确定性散列、作者间区分、mark 渲染注入变量(getHTML 断言)、revGroupsOf 作者提取(del mark + paraMarkDel JSON) | ✅ |
| i18n | `i18n/app/*`(20 文件) | appPrintZoom(+In/Out/Fit/FitTip) 五键;**过程修正**:法语/意语译文撇号打破单引号串,已转义 | ✅ |

**验证证据(2026-10-08 第五批)**:`typecheck` 双端 0 错;`bun test` **915 pass / 0 fail / 1 skip**(916 用例,+6);`electron-vite build` ✓。

### 修复记录(2026-10-08 第六批:KEY-07 Shift+F5 编辑位置循环 + SEL-14 边距选择条)

| # | 落点 | 说明 | 状态 |
|---|---|---|---|
| KEY-07 | `word/editor/last-edit-jump.ts`(新)+ `extensions.ts` 注册 | `LastEditTracker` 纯状态机(独立导出可单测):环形栈最多 4 处、±2 去重、逆序循环回绕([A,B,C]→B,A,C,B)、新编辑重置游标;插件经 appendTransaction 记录编辑落点(跳转本身 selection-only 不计入),Shift+F5 / Ctrl+Alt+Z 跳转 + scrollIntoView | ✅ |
| SEL-14 | `word/editor/margin-select.ts`(新)+ `extend-selection.ts` 导出 `sentenceRangeAround` + `extensions.ts` 注册 | 左内边距"选择条":mousedown 命中 .doc-page 根的 padding 区(目标须为根本身,悬挂缩进正文不受影响)→ 单击选可视行(coordsAtPos top 跃变双向扩展)、双击(detail≥2)选整段、Ctrl/⌘+单击选所在句;preventDefault + 置选 + focus | ✅ |
| 测试 | `tests/docx/last-edit-and-margin-select.test.ts` | 7 例:去重/容量/逆序回绕/不足两处/新编辑重置游标(Tracker 纯测),**端到端 KeyboardEvent 经 PM 处理链验证 Shift+F5 跳转与回绕**,sentenceRangeAround 两句边界 | ✅ |

**验证证据(2026-10-08 第六批)**:`typecheck` 双端 0 错;`bun test` **923 用例 0 fail / 1 skip**(+7;两次运行各出现过 1 例 R8-D headless 满负载超时抖动,复跑全绿,维持既有判定);`electron-vite build` ✓。

### 修复记录(2026-10-08 第七批:CMT-05 批注视图切换 + HF-02 页眉页脚就地编辑入口)

| # | 落点 | 说明 | 状态 |
|---|---|---|---|
| CMT-05 | `word/editor/margin-annotations.ts` | `syncMarginAnnotations` 新增 `commentBubbles=true` 参数:List 视图跳过全部批注气泡放置(DOM 锚点与块级 XML 回退两条路径),修订红线/修订气泡不受影响 | ✅ |
| CMT-05 | `word/App.tsx` + `Ribbon.tsx` + `ribbon-tabs.tsx` | `commentsView` 状态(contextual/list,默认 contextual)+ Review > 显示批注改为下拉(上下文视图/列表视图,✓ 标记);上下文=边距气泡+关面板,列表=面板+隐气泡;切换经 marginFactorRef 定向重同步边距注解(复用最近缩放因子,不等下次排版);面板显隐随模式联动 | ✅ |
| HF-02 | `word/App.tsx` + `ribbon-insert-tab.tsx` + `Ribbon.tsx`/`ribbon-tabs.tsx` | Insert > 页眉/页脚下拉重构为"编辑{label}(就地)+ 删除{label}";`enterHfEdit(kind)`:已有条直接派发 dblclick(React 版经合成事件、gap 版经原生监听,均复用 HF-01 链路);空部件 `hfForceShow` 强制渲染 HFArea(render 条件新增)后由 effect 去重派发双击;原 HfEditor 文本快填组件删除 | ✅ |
| i18n | `i18n/ribbon/*`(20 文件) | ribbonCommentsContextual / ribbonCommentsList / ribbonEditHf 三键 | ✅ |

**验证证据(2026-10-08 第七批)**:`typecheck` 双端 0 错;`bun test` **922 pass / 0 fail / 1 skip**(923 用例,无新增测试——本批为 UI 接线与一个参数门控,行为依赖真实排版,标注待 GUI 实测);`electron-vite build` ✓。

### 修复记录(2026-10-08 第八批:CMT-10 审阅窗格)

| # | 落点 | 说明 | 状态 |
|---|---|---|---|
| CMT-10 | `word/editor/reviewing-pane.ts`(新,纯函数) | `reviewingPaneItems`:collectRevisions(13 种 kind 归并 ins/del/fmt/both 四组标签)+ commentAnchors(批注线程,回复折叠为计数,无锚点排尾部);按文档位置排序。`reviewingPaneSummary`:修订数 + 批注数(含回复,官方 "exact number" 语义) | ✅ |
| CMT-10 | `word/components/ReviewingPane.tsx`(新) | 垂直(280px 文档侧)/ 水平(220px 文档下)双布局;头部标题+统计摘要+关闭;条目=标签(修订按作者色,复用 rev-colors)+摘录+作者/日期/回复数/已解决;点击经 tr.setSelection+scrollIntoView 定位(批注复用 doc-comment-flash 闪烁);editor 'update' 事件驱动刷新 | ✅ |
| CMT-10 | `Ribbon.tsx` + `ribbon-tabs.tsx` + `App.tsx` + styles.css | Review > 审阅窗格下拉(垂直/水平,✓ 标记,再选同项关闭);`reviewingPane` 状态;窗格与批注/比较面板并列挂载 | ✅ |
| 测试 | `tests/docx/reviewing-pane.test.ts` | 3 例:文档顺序混排(ins/del/comment 位置递增+作者/分组/摘录)、回复折叠与统计计数(线程 1+回复 2=3)、空文档零摘要 | ✅ |
| i18n | ribbon ×4(审阅窗格/Tip/垂直/水平)+ app ×8(四类标签/摘要/空态/回复数/已解决)| 20 语言 | ✅ |

**验证证据(2026-10-08 第八批)**:`typecheck` 双端 0 错;`bun test` **925 pass / 0 fail / 1 skip**(926 用例,+3);`electron-vite build` ✓。

### 修复记录(2026-10-08 第九批:HF-03 引擎 DATE/TIME 域 + HF 富文本编辑——路线图收尾)

| # | 落点 | 说明 | 状态 |
|---|---|---|---|
| HF-03 引擎 | `docx-engine/types.ts` | `DATE_MARK('\uE003')/TIME_MARK('\uE004')` 私有位标记 + `HeaderFooter.dateInstrs?: string[]`(完整域指令按标记序保存,\@ 格式开关保真,耗尽/缺失回落裸 DATE/TIME) | ✅ |
| HF-03 引擎 | `docx-engine/parse.ts` | hfContentFromXml 两条域路径(fldChar span / fldSimple)新增 `\bDATE\b`/`\bTIME\b` 分支(SAVEDATE/PRINTDATE 等因词边界不误判),丢弃过期缓存值;hfParts 组装透传 dateInstrs | ✅ |
| HF-03 引擎 | `docx-engine/patch.ts` | 保存侧重构为**通用标记扫描器**(scanMarks:一个 run 内混排 PAGE/NUMPAGES/STYLEREF/DATE/TIME 逐标记扩展、rPr 包裹每个文本片);DATE/TIME 回写 `w:dirty="true"` 域(Word 打开即刷新);legacy 单行路径同步切换到扫描器('#' 回退语义保留);回环测试证明标记永不泄漏进 OOXML | ✅ |
| HF-03 渲染 | `word/editor/hf-text.ts` + `HeaderFooterArea`/`hf-dom` | `{DATE}`/`{TIME}` 编辑令牌往返(hfEditText/applyHfText);显示侧实时替换当前日期/时间(React 条与 gap 条双路径);HF 选项卡 **Date & Time 按钮**(IconClock,插入 `{DATE}` 令牌到编辑面光标) | ✅ |
| HF 富文本 | `word/editor/hf-rich.ts`(新) | HF 富文本命令层:activeHfSurface 定位聚焦编辑面;applyHfToggle/applyHfTextStyle(bold/italic/underline/strike、颜色、高亮、字体、字号[选区 insertHTML span 包裹,绕开 execCommand 1-7 档限制])/applyHfAlign/insertHfToken,均走 execCommand+styleWithCSS;**hfRunsFromSurface** 提交解析(walker 采集文本与基准样式的差异→Run[],br→'\n' 分段);**applyHfRich** 富提交(保留段属性/对齐覆盖/多段模板,零样式差异时等价回落 applyHfText);**makeHfFormatEditor** Editor duck-type(chain() 代理:toggleMark/setMark('docTextStyle') 录制→run() 时落到编辑面,未知命令链式 no-op 绝不触碰正文) | ✅ |
| HF 富文本 | `Ribbon.tsx` + `App.tsx` + 两处 startEdit/commit | Ribbon 新 prop `hfEd`:`ed = sub ?? hfEd ?? editor`——沿用文本框子编辑器路由机制,Home 选项卡 加粗/斜体/下划线/删除线/字体/字号/颜色/高亮 经 chain() 自动路由;对齐按钮改走 `alignSelection`(HF 时 applyHfAlign,因 setSelectionAlign 依赖真实 PM state);App 在 activeHfEditing 时注入 shim;React/gap 两版编辑面 startEdit 启用 styleWithCSS、commit 改富提交(gap 版 detached 时回落纯文本) | ✅ |
| 测试 | `tests/docx/hf-date-time-fields.test.ts` | 6 例:fldChar DATE 解析(标记+指令保真+弃旧缓存)、fldSimple TIME、回写(dirty+保真指令+标记零泄漏)、单 run 多标记扩展+回落、令牌往返、活值替换 | ✅ |
| i18n | `i18n/ribbon/*`(20 文件) | ribbonHfDateTime(+Tip) | ✅ |

**验证证据(2026-10-08 第九批)**:`typecheck` 双端 0 错;`bun test` **931 pass / 0 fail / 1 skip**(932 用例,+6;首跑 1 例 R8-D headless 满负载超时抖动,复跑全绿,维持既有判定);`electron-vite build` ✓。
**已知边界**:Ribbon 格式**状态回显**(按钮高亮)仍反映正文 formatState(HF 选区状态需 execCommand queryCommandState 接入,列为细化);字号对选区用 insertHTML 包裹(折叠光标落到 surface 级);日期格式选择对话框未做(保留文件原格式指令,新插入用 locale 默认);富提交的样式解析依赖真实浏览器排版,单测仅覆盖纯文本回落路径,GUI 实测待人工。
**已知边界**:窗格条目为导航定位(不含接受/拒绝/解决操作按钮,Word 窗格内有——列为后续细化);观感待 GUI 实测。
**已知边界**:Word 内置页眉样式库未做(单入口就地编辑为简化对齐);视图切换/空页眉进入编辑待 GUI 实测确认。
**已知边界**:跨会话"上次保存前最后编辑处"持久化未做;边距拖拽跨行多选未做;行/段选择依赖真实排版,待 GUI 实测确认。
**已知边界**:Word 官方作者色板无公开文档,10 色为自定(待实测校准);表格行/单元格修订底色未按作者;打印预览纸张方向仍交由系统对话框。
**已知边界**:F8 扩展模式的"点击某处/方向键延伸选区"未实现(Word 完整行为),列为后续细化;多节文档的"节"级扩展未区分(并入整篇)。

### 修复记录(2026-10-08 第二批:P1 全部 + P2 快赢三项)

| # | 落点 | 说明 | 状态 |
|---|---|---|---|
| SEL-15 | `word/styles.css`(.page-gap .page-hf 规则组) | 正文模式页眉/页脚条 `user-select:none`(Word 独立 story 语义),跨页拖选不再被截胡;`.page-hf-editing`/`.page-hf-edit-surface` 保留可选 | ✅ |
| TRK-07 | `word/editor/revisions.ts` | accept/rejectCurrentRevision 增加 `advance=true` 参数,处理后 gotoRevision(+1);未来右键单条场景可传 false(TRK-08) | ✅ |
| KEY-04 | `word/editor/page-gap-nav.ts` | pageTopJump + PageGapNavExtension 挂钩 Ctrl/⌘+PageUp/PageDown,页缝文档位置即页首 | ✅ |
| CMT-01 | `word/App.tsx` 快捷键区 | 平台拆分:Windows Ctrl+Alt+M=新建批注(A 为别名);Mac ⌥⌘A=批注、⌥⌘M=段落对话框(双平台均与 Word 一致) | ✅ |
| CMT-08 | `word/review-actions.ts` + `ribbon-tabs.tsx` + `Ribbon.tsx` + `App.tsx` + i18n×20 | deleteAllComments 级联删除(含回复)+ Review 批注组按钮(0 条禁用) | ✅ |
| HF-09 | `ribbon-insert-tab.tsx` + `styles.css` | HfEditor 增加 onRemove 红色"删除{label}"行,清空部件;footer remove 同时清 pageNumber | ✅ |

**验证证据(2026-10-08)**:`typecheck` 双端 0 错;`bun test` 897 pass / 1 skip / 0 fail(121 文件;注:R8-D docx_write_document headless 落盘测试在满负载下偶发 5s 超时,单跑 690ms 通过、复跑全量绿,判定为负载抖动非本批回归);`electron-vite build` ✓。

### 修复记录(2026-10-09 第十一批:用户实测「这里就选取不了」——框式页眉溢出盖正文 + 保护块文字不可选)

| 项 | 改动 | 说明 | 状态 |
| --- | --- | --- | --- |
| HF-04 补 | `word/styles.css`(.page-gap .page-hf 规则组) | 正文模式下 gap 页眉/页脚整体 `pointer-events:none`:框式页眉(textbox)的矩形常溢出页眉条带(实测华中科技大学模板:条带 24px,textbox 延伸 168px+),透明盖住正文前几行,pe:auto 吃掉该区域全部点击/拖选。穿透后正文恢复可选(Word:正文模式点页眉区作用于正文);双击进入不受影响(事件落到 .page-gap,bindGapHfDoubleClickHandler 坐标级转发);编辑态 .page-hf-editing 恢复 pe:auto;gap 页眉浮动图片同步穿透;首/末页 React 页眉(真实页边距内)保持可点 | ✅ |
| SEL 补 | `word/styles.css`(.doc-protected 基础规则) | 保护块文字恢复可选:基类 `user-select:none` 移到 `[data-doc-protected=image]`(纯展示对象),passthrough(封面/目录/缩写表,实测 124 处)与显示型表格的文字恢复 `user-select:text`(Word 中这些是普通可选文本);image 同时保留 cursor:grab | ✅ |

**定位与验证(browser-use 驱动用户同款 IAB 实例,假桥喂真实论文)**:复现「缩写对照表」区域(第 III 页)正文行拖选无任何反应 → 事件流探针(mousedown/mousemove/mouseup 全到达、无 preventDefault)排除事件拦截 → 逐点 elementFromPoint 发现该区域命中 {bt}.page-hf-textbox{bt}(透明溢出的框式页眉)→ 双修复后:正文行拖选(DOM+PM 选区 1594..1615)、单击取消、双击页眉进入编辑、单击正文退出全部通过;目录条目(保护块内)拖选亦恢复(DOM 选区非折叠)。

**验证证据(2026-10-09)**:`typecheck` 双端 0 错;`npm test`(tests/)932 用例 931 pass / 0 fail / 1 skip。复现用 thesis.docx 与 public 目录已清理。

### 修复记录(2026-10-10 第十二批:攻击性测试轮——3 子代理对抗审查 + 主代理 CDP 实测,17 项发现 13 修)

方法:三个子代理分别对「选区与鼠标交互」「页眉页脚生命周期」「分页/保护块/表格」做代码级对抗审查(各自写临时 jsdom 攻击用例取证后删除,生产代码零改动);主代理用 CDP 可信鼠标事件在真实论文模板上做行为攻击(双击选词/全选取消/页眉进出/图片链路/Shift+F5)。

| 级 | 项 | 改动 | 说明 | 状态 |
| --- | --- | --- | --- | --- |
| P0 | 图片选中后块内死路 | `extensions.ts` wireProtectedInteractionMode onMouseDown 重排 | 旧"取消"分支用 `TextSelection.near` 落光标:对可选原子会返回 NodeSelection 自身 → 取消=原样重设,且 preventDefault+stopPropagation 吞掉事件 → 8 向缩放柄/图片拖拽/再点取消全部死路。现:①缩放柄与图片本体在捕获层放行(resize/drag 插件在 bubble 层接管)②取消时用 `Selection.findFrom(textOnly)` 落到原子外侧最近文本③文字容器分支提前(已选中态点选中对象的文字=继续编辑,Word 语义) | ✅ CDP 实测:单击选中→点柄事件到达 resize 插件→点 body 保持选中→点块外取消,全链通 |
| P1 | gap 版 HF close() 空转卡死 | `hf-dom.ts` | `editSurface.isConnected` 判定改为 `document.activeElement === editSurface`(与 React 版一致):未聚焦时 close 空转导致 finishEdit 不执行、active:false 不派发、全局 HF 模式与条带编辑态双卡死、已输入文本静默丢失 | ✅ jsdom 攻击用例复现→修复;CDP 快速进入退出通过 |
| P1 | React HF 会话被顶掉时 cleanup 迟到关掉新会话 | `hf-dom.ts` isSupersededHfSession + `HeaderFooterArea.tsx` | React cleanup 的 active:false 晚于新会话的 active:true(确定性必现)→ 新会话全局模式被错误关闭;被顶替的会话不再派发 false | ✅ |
| P1 | 首/末页 React 框式页眉溢出盖正文 | `styles.css` | `.page-hf:not(.page-hf-editing) .page-hf-textbox` pe:none——第十一批只穿透了 gap 条,React 首/末页的框式 textbox(信头纸/公文常见)仍吃掉正文点击;textbox 溢出面统一穿透,条带本体保留双击进入 | ✅ |
| P1 | blank-click 塌缩产出非法光标 | `blank-click.ts` collapseTo | `TextSelection.near` 对 NodeSelection 场景返回原子自身 → depth=0 非法 TextSelection(键入新开杂散空段);改用 findFrom textOnly;空白/页缝收起时 `leaveIsolating` 跳出表格落表外正文(Word:点表格外的空白即离开表格) | ✅ |
| P1 | Shift+F5 越界抛错 + 放行硬刷新 | `last-edit-jump.ts` | 文档收缩后环形栈旧位置 resolve 抛 RangeError → 跳转静默失败;不足两处编辑时放行 → Chromium Shift+F5 硬刷新。修复:位置钳制 + Shift+F5 无条件 preventDefault | ✅ CDP 实测不刷新 |
| P2 | HF 编辑中 Ribbon 粘贴崩溃 | `Ribbon.tsx` clipboard | shim 无 view/commands → TypeError;HF 分支改走 activeHfSurface + execCommand(与面上 Ctrl+V 一致) | ✅ |
| P2 | 折叠光标字号提交丢失 | `hf-rich.ts` hfRunsFromSurface | 提交基准吸收 surface 自身 inline 字号 → 弹回默认;基准先剥离再作为提升值补回 runs | ✅ |
| P2 | 无页眉文档双击页眉带误进页脚 | `pagination-gaps.ts` | 转发回退 `?? hfEls[0]` 删除,无对应条即无操作 | ✅ |
| P2 | 左边距对象行死区 | `margin-select.ts` | 非文本块行(图片/保护块)点左缘:两扩展都不管→选区挂着;现选中该行顶层对象(NodeSelection,Word:边距点对象行=选中对象) | ✅ |
| P2 | 保护块 Esc 后键盘哑火 | `extensions.ts` onKeyDown | `dom.focus()` 对无 tabindex div 是 no-op → view.focus() | ✅ |
| P2 | image 块原生 drag 抢占 | `extensions.ts` | handle 块的 dragstart 统一 preventDefault(自研 move-handle 拖拽是唯一路径,原生抢占会吞 mouse 事件并序列化 NodeSelection 进 dataTransfer) | ✅ |
| P2 | inline 断页页缝双击进页眉失效 | `styles.css` | `.page-gap-inline` 整条 pe:none 使转发 handler 永不触发;条带本体恢复可点(textbox 溢出面仍穿透) | ✅ |
| P2 | F8 Esc 只覆盖编辑器焦点路径 | `extend-selection.ts` | 补 document 捕获 keydown 兜底(焦点在 Ribbon/面板时 Esc 也能停止扩展) | ✅ |
| P3 | 250ms blur 保护窗抢焦点 / 卡死条带成 shim 写入目标(依附 P1 close 空转) | — | P1 修复后攻击面大幅收窄,记录待观察 | 📌 记录 |
| P1(未修) | 跨「保护块→正文」拖选被 PM selection reader 改写(选中内容丢失) | — | passthrough 为 atom 无 contentDOM,DOM 锚在 contenteditable=false 子树内 localPosFromDOM 只能给块边界,TextSelection.between 滑到最近 textblock → 选区被改写为仅正文部分。需要字符级映射面(contentDOM 或自定义 selectionBetween),工程量大,列为专项 | 📌 专项 |
| P2(未修) | 重复表头行(page-repeat-header)不可点 / 从灰缝起始的拖选被吞 | — | 前者 Word 续页重复行本就非真实可编辑行(维持装饰语义);后者 Word 灰区拖选亦不形成正文选区——预期存疑,记录待实测 | 📌 记录 |

**主代理 CDP 实测补充**(真实论文模板):双击选词✓(Dissertation+PM 412..425);三击选段受合成事件 detail 限制无法自动化验证(原生 contenteditable 对照组同样无反应,非缺陷);右键菜单✓(.ctx-menu fixed 定位渲染正常,初测 offsetParent 判定方法误报);目录条目双击无跳转(cursor:pointer 却无动作,列为 INS 差距:目录跳转缺失)。

**验证证据(2026-10-10)**:`typecheck` 双端 0 错;`npm test`(tests/)932 用例 931 pass / 0 fail / 1 skip;CDP 关键链路(图片选中/取消/缩放柄、全选→保护块塌缩、HF 进入/退出、表内选区收起、Shift+F5 不刷新)全部实测通过。诊断端口与脚本已清理。

## 11. 需实测 Word 桌面版补充的标准(无官方来源)

HF-10(退出后光标落点)、HF-11(正文变暗视觉参数)、SEL-03(桌面三击)、SEL-14(边距选行)、CMT-05(旧三态显示)、CTX-07/08、INS-04/08、KEY-09。
