# 临时公网 IP 测试入口

2026-10-20，Asia/Shanghai。入口：<https://117.72.101.76/>。原域名接入备案继续办理。

## 验证结果与边界

- 受信任的 IP SAN 证书签发成功，实际公网 HTTPS/WSS 完整 7 项集成通过（23.21 秒），没有关闭证书校验。
- 真实 Electron 34.5.8 UtilityProcess Host 和生产 RemoteService/RemoteClient 经公网 IP 完成 6 组验证（14.50 秒）：双向任务、流式、并发幂等、忙碌拒绝、挂起重连、双端审批竞争、Host 重启、epoch 更新和撤销。随后现有 Host 冒烟通过。
- Chrome 中实际打开部署页面、登录已验证测试账号并进入电脑列表，390×844 视口布局已检查；不是实际 iPhone Safari 或蜂窝网络验收。
- 临时网页复用移动 UI 和协议。设备私钥、固定公钥及未完成发送只在页面内存，刷新需重新生成身份并由电脑授权；账号会话使用 Better Auth 浏览器 Cookie。原生平台仍用系统 SecureStore。
- 已准备独立测试账号（真实私网 Mailpit 验证）及用户桌面启动说明；密码未写入仓库或服务器日志。测试账号尚未绑定用户实际电脑，真实 SMTP 未接通。

## iPhone 操作

桌面 `NEXUS临时测试` 文件夹有 `启动NEXUS.cmd` 和 `使用说明和测试账号.txt`。
先启动本次电脑构建，在“设置 → 手机与远程访问”登录测试账号，开放工作区并开启访问；iPhone Safari 打开 IP 入口、登录同账号，核对确认码，由电脑批准首次连接。真实任务仍需要电脑上的有效模型配置。

项目为 Expo SDK 55；[官方 Expo Go 页面](https://expo.dev/go)显示最新版 SDK 58，SDK 55 的物理 iOS 安装路径需 EAS/TestFlight 团队构建。因此先提供浏览器测试页，不将其称为原生 iOS 或 TestFlight 交付。

## 部署与证书

`compose.ip-test.yaml` 新增 `control-ip`，仅绑定 `127.0.0.1:18081`，共享隔离测试 PostgreSQL/relay，未连接旧 3456 引擎。静态页面在 `/var/www/nexus-mobile-ip-web`；Nginx 根路径及静态 JS 服务页面，其余 API/WSS 转至新账号实例。公网 `/metrics` 返回 404，访问日志关闭。旧 HTTP IP 应用保持健康。

证书有效至北京时间 **2026-10-27 11:28:26**，私钥留在服务器。依 [Let's Encrypt IP 证书说明](https://letsencrypt.org/2026/03/11/shorter-certs-certbot)，使用 Certbot 5.4.0 shortlived profile。新官方镜像下载停滞后，改用固定官方 5.1.0 基础镜像，从标准 PyPI 固定升级 certbot/acme 至 5.4.0，记录实际镜像 ID。

`nexus-mobile-ip-certbot.timer` 每四小时检查，续期后先检查 Nginx 配置再 reload，实际续期模拟通过。首次模拟遇到默认随机等待，手动停止后产生失败记录；关闭额外随机等待、等待锁释放后重新模拟成功。中间一次被非阻塞锁跳过，不能计为成功。保留 `.tmp/mobile-ip-renewal*.log`。

## 页面依赖复核

发现 Markdown 显示组件依赖旧解析库，覆盖为验证过的 markdown-it 14.3.1 / linkify-it 5.0.2。常用 token、HTML 转义、不安全链接拒绝及针对性复杂度输入通过，约百万字符解析 139ms。复现：`node scripts/check-mobile-markdown.mjs`。

移动依赖树审计从 35 项降为 32 项（11 moderate、21 high），剩余涉及 Expo/Metro/React Native 构建链，未宣称移动依赖审计为零或生产安全门禁通过。类型检查及 web、iOS/Android JS 导出通过；原生安装包和真机验收未完成。

证据：[IP 集成](ip-test-evidence.json)、[公网 Host](../agent-host/evidence/deployed-remote-host-public-ip.json)、[手机宽度截图](ip-browser-phone-layout.jpg)。

## 回退

移除新增 IP HTTPS vhost、检查并 reload Nginx，停止 IP 续期 timer 和 `control-ip` 即可撤去临时入口；保留测试证书和数据库。IP HTTP 的 ACME 配置是独立 include，可另行撤去，未覆盖旧 vhost。正式域名服务和旧应用继续保留。
