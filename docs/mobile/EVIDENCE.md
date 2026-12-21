# 实施与验证记录

日期：2026-10-20（Asia/Shanghai）。状态：代码已实现、本地及服务器隔离集成验证通过；生产验收未完成。

后续临时入口 <https://117.72.101.76/> 已通过实际公网 HTTPS/WSS 与真实 Electron Host 集成，并提供手机浏览器测试页，见 [IP-TEMPORARY-TEST.md](IP-TEMPORARY-TEST.md)。原域名与实际 iPhone 验收仍未通过，该结果不是原生 iOS 分发交付。

用户随后报告桌面设置卡在“正在读取配置 / 无法读取远程访问状态”。检查发现交互进程 PID 52744 启动于 2026-10-18，而当前构建为 10-20，新界面与旧主进程可能混用。新版已通过真实隐藏 Electron 窗口、实际 preload/contextIsolation 和 IPC 的状态读取、登录参数校验、工作区变更验证：[IPC 结果](../agent-host/evidence/remote-settings-ipc.json)。新增设置页 DOM 回归 3 项通过；失败显示退出重启指引和重试按钮，不再永久加载。类型检查与 IP 桌面构建通过。桌面启动文件明确指定临时 IP 并清除遗留 renderer URL；用户当前旧进程仍需完整退出后重新启动，尚未将其当前窗口标记为已恢复。

## 实现结果

- Expo iOS/Android 客户端：邮箱账号、电脑列表、首次确认码授权、会话、流式回复、工具进度、审批、停止、设备设置、前后台恢复。
- 账号/设备服务：Better Auth、PostgreSQL 迁移、SMTP 接口、设备签名、账号归属验证、首次授权、撤销、短期中继票据、私网 relay 代理。
- 电脑接入：新增 RemoteBridge/RemoteService，直接调用现有 AgentHostClient；操作白名单与工作区白名单，安全存储凭据，远程开关和托盘生命周期。
- 会话一致性：请求标识写入权威 JSONL；重复请求复用原 run；审批一次生效并广播；快照水位衔接增量，Host epoch 变更重新同步。
- 部署：Node 24 控制服务、PostgreSQL、自有 Paseo Relay、Caddy 的 Compose 配置，以及 EAS 构建/提交配置。

## 已运行的验证

| 验证 | 实际结果与边界 |
| --- | --- |
| 实施中期 `bun test tests/` | 941 pass、1 skip、0 fail，137.05 秒。该结果发生在后续原生模块门禁和额外账号测试加入前，不作为最终全部源码的全套复测声明。 |
| 最后会话/Host/原生门禁定向回归 | 36 pass、0 fail；覆盖会话权威日志、Host 惰性恢复、事件 epoch、审批队列及原生门禁。 |
| `npm run test:remote` | Node 下执行远程边界、实际 HTTP/WS、PGlite PostgreSQL 引擎、真实 Better Auth 迁移/登录/验证/密码重置与会话撤销。身份边界 API 测试注入 principal；单独的 auth 测试使用真实认证逻辑，邮件在内存捕获。 |
| 类型检查 | 根目录 `npm run typecheck`、`apps/mobile` 与 `apps/control` 的 typecheck 均通过。 |
| 桌面构建 | `npm run build` 通过，保留现有大包/动态导入提示。 |
| 移动 JS 构建 | `apps/mobile` 的 `npm run export` 成功生成 iOS/Android Hermes 包，各约 2.4 MB；这不等于原生安装包或真机验收。Expo 依赖兼容检查通过。 |
| 真实 Electron Host | 开发版和打包版通过真实 UtilityProcess、SQLite、文档能力、重复发送、重复审批、重启恢复与子进程清理验证；最终开发版还经实际 RemoteBridge 订阅并停止同一任务。 |
| 真实 Electron + 已部署 HTTPS/WSS 中继 | 生产 RemoteService/RemoteClient 对接真实 UtilityProcess Host，6 组检查通过（14.37 秒），覆盖双向任务、幂等、审批竞争、挂起重连、Host 重启与撤销。通过 SSH 转发且保持 TLS 校验；不是公网或手机验收。随后现有 Host 冒烟通过。 |
| ABI 故障注入 | 实际构建 Node ABI 137 的 SQLite，Electron ABI 132 拒绝加载；普通 `npm run build` 自动修复并通过 FTS5 探针。 |
| Windows 打包产物原生门禁 | `.tmp/mobile-native-package/win-unpacked/NEXUS-AGENT.exe` 实际加载包内 SQLite/FTS5 成功；额外执行该产物的真实 Host 冒烟成功。此产物用于原生依赖验收，最终生产分发另行构建。 |

远程负面测试覆盖：跨账号、待确认/撤销设备、手机伪造电脑审批、签名重放、请求体篡改、票据角色篡改、密钥覆盖、未开放工作区、任意 RPC、全局 abort、连接撤销时排队命令、旧快照增量、非 UUID 历史会话和路径式 ID。

WebSocket 代理测试使用本地 echo upstream 验证入口隔离与撤销；加密测试使用真实 Paseo 加密组件和本地 WebSocket。两者均不冒充已部署的完整 Paseo Relay 跨网验证。

## 失败、修正与证据

1. 初次 Electron Host 因 SQLite ABI 137/132 不匹配而失败。已修正直接依赖、固定 Electron、同步锁文件，增加安装/启动/构建/打包门禁，并实际验证自动修复。见 [NATIVE-SQLITE.md](NATIVE-SQLITE.md)、[首次失败](host-first-attempt.json)及[故障注入记录](native-repair-evidence.json)。
2. Expo 初次 Metro 构建将 React 别名指向类型包；已移除错误路径映射，统一移动侧 NaCl 实例并锁定 Expo 推荐的兼容依赖，随后两端导出通过。
3. 本地测试初次未同步动态端口，账号服务的同源中继检查正确拒绝；修正测试 origin 后通过，未放松生产检查。
4. Bun 1.4.2/Windows 在畸形 WebSocket 升级负面测试中崩溃。控制服务及其集成测试改用 Node 24，保留 [崩溃记录](remote-bun-crash.txt)。该问题未被标记为 Bun 已修复。
5. 复核修正了 DELETE 空请求体签名一致性、授权写入与旧轮询的竞态、设备撤销后的排队命令、历史定时会话 ID 兼容性。
6. 部署后真实 Electron 联测发现桌面登录和共享账号请求缺少 `Origin`，真实 Better Auth 拒绝。旧接口脚本自行加头，未覆盖产品请求层。已补齐 `RemoteService.login`、`RemoteCloud.request` 的来源头；实际产品适配器经已部署中继的 Host 集成通过，远程回归 12 pass（23.66 秒）。失败日志和修复后证据均保留，未放宽服务器校验。

Host 原始结构化结果：[最终开发版](../agent-host/evidence/mobile-remote-final.json)、[打包版](../agent-host/evidence/mobile-remote-packaged.json)。测试和构建原始输出保留在本机 `.tmp/mobile-*.log`。
新增结果：[真实 Host 与已部署中继](../agent-host/evidence/deployed-remote-host.json)。

## 未验收与交接

- 本地没有 Docker；后续已在现有服务器运行独立 Compose、PostgreSQL 17 迁移及固定 revision 的 Elixir relay，完整服务器冒烟 7 项通过。此结果取代此前“容器尚未运行”的状态，见 [部署证据](deployment-server-evidence.json)和[运行记录](DEPLOYMENT-TEST.md)。
- `https://remote.soulboy.cn` 的 DNS 已生效、生产证书及 Nginx HTTPS/WSS 已安装，经 SSH 转发且保留证书校验的完整 7 项测试通过。公网带域名请求仍超时，续期演练无法获取校验文件，正在核实域名接入与网络限制；见 [TLS-DEPLOYMENT.md](TLS-DEPLOYMENT.md)。SMTP 仅为私网 Mailpit 捕获，应用签名和生产验收仍未完成。
- 尚无 Android APK、签名 iOS 包或 TestFlight 提交；没有 iOS/Android 真机、Wi-Fi/蜂窝切换、锁屏和跨网验收结果。
- 用户侧 GUI、托盘图标外观和操作系统安全存储仍需真机/桌面产品验收。初版没有推送、团队共享或云端执行。

域名解析和生产证书已完成；现有备案已核实在华为云，需补齐京东云新增接入并继续排查公网超时。下一步完成公网 HTTPS/WSS 与续期验收、正式 SMTP 和两台手机的真实验收，再决定扩大分发。关闭远程访问或停止独立服务即可回退；本地权威会话仍留在原 Host。


## 2026-10-20 手机排版、实时预览与模型选择

18 项远程回归通过，真实 Electron Host 与公网加密模型流程通过。新增流式模拟和实时设计预览。详见 [本轮结果与限制](PROGRESS.md) 和 [预览使用方式](DESIGN-PREVIEW.md)。新增公网记录为 `../agent-host/evidence/deployed-remote-models-public-ip.json`。这不代表完整原生真机验收或桌面全部功能对齐。
