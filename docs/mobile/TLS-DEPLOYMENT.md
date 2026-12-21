# HTTPS 部署与公网验证

2026-10-20，Asia/Shanghai。状态：DNS 生效、证书安装及服务器 HTTPS/WSS 集成通过；公网连接和生产验收未通过。

## 实际结果

- `remote.soulboy.cn` 的权威 DNS、1.1.1.1、8.8.8.8 和腾讯公共 DNS 均返回 `117.72.101.76`；后续阿里公共 DNS 也已更新。
- Let's Encrypt 生产证书签发成功，域名匹配；有效期截至北京时间 2027-01-18 18:24:43。证书位于服务器私有目录，未复制私钥到工作区。
- 仅替换独立 `nexus-mobile-test.conf`，保留改动前备份；`nginx -t` 成功后 reload。HTTP 跳转 HTTPS，ACME 校验目录仍可访问，公网路由不开放 `/metrics`。
- 带有效证书校验及正确 SNI 的 HTTPS/WSS，经 SSH 转发到实际 Nginx：完整 7 项冒烟通过，22.48 秒。包括邮箱验证、签名设备注册、跨账号拒绝、首次授权、实际 Paseo 加密往返及撤销已有连接。没有关闭证书校验。
- `nexus-mobile-test-certbot.timer` 已启用，使用固定镜像 digest 每天检查两次，成功续期后先检查配置再 reload Nginx。
- 续期 dry-run **失败**：ACME staging 无法从公网域名获取临时 HTTP 校验文件。不能把 timer active 宣称为续期验收通过。
- 桌面重新构建成功并编入 `https://remote.soulboy.cn`；Expo 的 iOS/Android JS 导出成功，移动端本地 `.env` 已配置该地址。这不等于 APK、TestFlight 或真机验收。
- 旧服务健康检查保持 `ok`，冒烟连接均已清理。

## 公网异常及推断边界

首次预期是 DNS 生效后可直接完成公网 TLS 验收。实际发现：TCP 22/80 可连；不带 SNI 的 TLS 诊断可完成 TLS 1.3 握手，但携带 `remote.soulboy.cn` 的 TLS 握手和 HTTP Host 请求超时；IP Host 的旧 HTTP 服务返回 200。

主机在 `0.0.0.0:443` 监听，UFW 已放行 80/443，服务器自身带正确域名及证书校验的 HTTPS 正常，实际 Nginx 加密业务链路通过。因此不能把故障归结为“证书未安装”或直接改成不校验证书。

本机运行 Clash/Mihomo。已通过本地管理接口仅刷新 DNS 缓存，没有修改代理规则；随后其 DNS 查询正确返回服务器地址，域名握手仍超时。ACME staging 的独立公网校验也失败，尚不能仅凭本机代理现象认定根因。

服务器 DMI 确认为 `JD / JCloud Iaas Jvirt`。后续已核实已有华为云备案，但当前京东云账号没有接入记录，见下文。尚无服务商侧证据确认公网超时的具体拦截原因。

### 控制台与链路复核

用户确认已备案，并补充域名由雨云管理。用户截图及雨云页面显示 `remote` 的 A 记录配置正确，NS 为 `ns1.myhostadmin.net` / `ns2.myhostadmin.net`。域名“正常”是注册状态，不能据此推断 ICP 状态；注册商与 DNS 服务商也不决定实际服务器所属平台。

已直接读取用户登录的京东云控制台：实例公网 IP `117.72.101.76`、内网 `172.16.0.10` 与目标一致，IP 正常，云防火墙放行 80/443；备案记录列表显示“暂无数据”。这只能证明当前账号未显示记录，不能排除备案在其他账号或服务商。实例“域名”页是 DNS 绑定辅助功能，页面明确允许其他 DNS 平台自行解析，列表为空不构成必须在此绑定的证据。

雨云备案页当前所选区域没有可选产品。尚未购买任何产品、提交备案申请或改动 DNS。工信部公开查询页尝试被浏览器客户端阻止，未绕过限制。随后通过用户已登录的华为云控制台核实了现有备案，不能宣称域名从未备案。

### 已核实的原备案与接入交接

用户提供主体备案号 `蜀ICP备2025142673号`。华为云备案控制台显示网站 `soulboy.cn` 的网站备案号为 `蜀ICP备2025142673号-1`，状态“已备案”，备案接入服务器为 `1.95.55.148`。当前新服务实际部署在京东云 `117.72.101.76`，两个接入环境不同。只记录公开备案号、域名和服务器信息，不复制证件、联系方式或身份材料。

[京东云官方备案说明](https://docs.jdcloud.com/cn/icp-license-service/before)明确：已在其他接入商备案的域名，改用京东云部署服务仍需办理新增接入，填写资料并等待审核。此要求已从实际渲染的官方页面核对；它不能单独证明当前网络故障的具体原因。

最初只准备[京东云备案核验入口](https://record-console.jdcloud.com/verify)，未填写实名资料或接受协议；随后用户明确授权复用原备案的证件号、有效期、地区，并同意隐私政策及申请授权码。目标轻量云资源满足条件、到期日 2027-05-27；已申请一个备案授权码，不将其值写入证据文件。实名字段已填写，用户在浏览器完成短信验证，系统识别业务为“无主体新增接入”。主体与服务信息已进入下一阶段，备注如实说明原个人博客和 NEXUS 测试子域名用途。

当前在“上传资料”阶段。域名注册证书已从雨云的“查看证书”进入西部数码实际证书页，按原样截图为 JPG（148,694 字节，满足 100K–5M 要求），仅保留在用户临时目录。京东云已自动生成个人备案承诺书；用户另行同意该承诺书及上传证书。没有把身份证号、手机号、邮箱或授权码写入仓库。

自动上传两次被 Chrome 扩展的“允许访问文件网址”权限阻止，尚未上传成功。用户已授权开启权限，但浏览器安全策略拒绝导航 `chrome://extensions`，并明确禁止绕过；因此仍需用户在 Chrome 中手动开启开关，或在上传框自行选择已准备的证书。尚未进入电子核验或最终提交，不得称为备案已提交或审核通过。进度截图只保留顶部流程，避开证件字段：[接入进度](jd-access-progress.jpg)。

接入完成或服务商确认放行后，应重做公网 HTTPS/WSS 与续期演练；不能把接入申请提交视作公网验收通过。工单材料仅为[未发送草稿](JD-NETWORK-SUPPORT-DRAFT.md)。

### 真实 Host 经已部署中继验证

2026-10-20 12:13:05–12:13:19 UTC，真实 Electron 34.5.8 UtilityProcess Host 与生产 `RemoteService` / `RemoteClient` 通过实际部署的 HTTPS/WSS、Paseo relay 集成，6 组检查通过。覆盖双向发起任务、流式事件、并发幂等与忙碌拒绝、客户端挂起不停止任务、恢复快照、双端审批竞争、Host 崩溃中断恢复、epoch 更新和撤销已有连接。随后现有真实 Host 冒烟也通过。

首次运行发现真实桌面登录缺少 `Origin`，被 Better Auth 拒绝（`Missing or null Origin`）；之前接口测试手动提供该头，漏掉了产品请求层。已修复 `RemoteService.login` 与 `RemoteCloud.request`，没有放宽账号服务的来源校验。失败原始日志 `.tmp/mobile-deployed-host-smoke.log` 保留；修复后结果见 [真实 Host 部署集成](../agent-host/evidence/deployed-remote-host.json)。远程回归 12 项通过，23.66 秒；Node 与移动类型检查、桌面构建通过。

此测试只在烟测进程内部将目标域名解析至本机 SSH 443 转发，保留 HTTPS 域名、证书和 SNI 校验；没有更改系统 hosts、DNS、代理规则或生产校验，也没有测试真实手机。因此它取代“尚未用真实 Host 经已部署中继执行”的旧缺口，不取代公网连通与真机验收。

精确抓包进一步显示：不带 SNI 的诊断请求在 0.021 秒收到 ClientHello 并正常响应；带域名的连接先完成 TCP，ClientHello 在 9.6 秒后、客户端 6 秒超时之后才到达服务器；Nginx 收到后立即响应。延长客户端超时后，公网域名测试约 19.28 秒被关闭。其他网络路径测试也未通过。此证据定位于服务器收到域名请求之前的链路延迟或过滤，不能定位到某个具体服务商设备。

脱敏数据见 [network-flow-evidence.json](network-flow-evidence.json)，控制台现状见 [备案列表截图](jd-filing-records.jpg)。没有修改防火墙规则、停用防护系统或更改用户代理规则。

## 证据与恢复

[结构化证据](deployment-server-evidence.json)保留证书指纹、服务器状态、完整 TLS 冒烟及尚未通过的公网检查。
原始输出在 `.tmp/mobile-deployment-nginx-tls.log`、`.tmp/mobile-server-certificate-issue.log`、`.tmp/mobile-server-certbot-dry-run.log`、`.tmp/mobile-tls-desktop-build.log`、`.tmp/mobile-tls-expo-export.log`。

服务器脚本 `/opt/nexus-mobile-test/deploy/remote/certbot.sh dry-run` 可重试续期演练。
公网恢复后运行 `NEXUS_SMOKE_BASE=https://remote.soulboy.cn` 对应的 `scripts/smoke-remote-tunnel.py`，不要设置 `NEXUS_SMOKE_TLS_NAME`；只有此时 API/WSS 才走实际公网，邮箱捕获仍经 SSH 私网访问。

回退 TLS 入口可恢复服务器 vhost 的 `.before-https` 备份，先 `nginx -t` 再 reload；停止新增 timer 不影响旧应用。证书及数据库私有数据继续保留，不删除。
