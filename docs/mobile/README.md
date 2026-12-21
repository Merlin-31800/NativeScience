# NEXUS 手机端与远程访问

源码功能与本地测试不能替代真机、真实 SMTP 和生产验收。当前验收状态见 [EVIDENCE.md](EVIDENCE.md)。

已部署临时 IP HTTPS 浏览器测试入口 <https://117.72.101.76/>，操作与证据见 [IP-TEMPORARY-TEST.md](IP-TEMPORARY-TEST.md)。

## 本地开发

桌面端：设置 `NEXUS_CONTROL_ORIGIN=https://你的账号服务域名` 后运行根目录 `npm run dev`。
设置 → 手机与远程访问 → 注册/登录 → 开放当前工作区 → 开启远程访问。
发布构建时设置同一环境变量，地址会编入桌面应用，普通用户无需配置；进程环境可覆盖构建默认值。

手机端：在 `apps/mobile` 执行 `npm ci`，复制 `.env.example` 为 `.env` 并填写同一服务地址，
执行 `npm start`。使用 development build 或真机测试；Expo Go 不作为发布验收依据。
同账号发现电脑，新手机需在两端核对确认码，并在电脑上确认一次。

电脑明确退出或休眠会断开远程访问。手机退到后台会释放连接，返回前台自动获取快照；
不会因为手机断开而取消电脑任务。首版不包含后台推送，待审批任务需重新打开 App 处理。

## 服务器部署

在 `deploy/remote` 复制 `.env.example` 为 `.env`。准备大陆服务器、已指向该服务器的域名、
HTTPS 可用的 80/443 入口、SMTP 发信账号。独立生成数据库密码、认证密钥与票据密钥；
数据库密码使用十六进制，避免数据库 URL 转义问题。执行：

```sh
docker compose build
docker compose up -d
docker compose ps
curl -f https://你的域名/ready
```

迁移为独立一次性任务；成功后才启动 API。只有 Caddy 暴露公网端口，数据库和原始
Paseo relay 必须保留在私网。账号表由 Better Auth 迁移，设备关系表由版本化 SQL 创建。
数据库卷应定期备份并演练恢复；不要把现有旧网关端口改为手机入口。

中继固定至 Paseo Relay `3fc41c96c8c63f3a7109e832899cc57d473c4531`，
加密包固定为 `@getpaseo/relay@0.12.0`。保留 Apache-2.0 许可及相应版权声明。
该源码版本已在现有服务器完成 Docker 构建和 SSH 隧道加密往返验证；
公网 HTTPS/WSS 和真机跨网验收仍未完成。记录见 [DEPLOYMENT-TEST.md](DEPLOYMENT-TEST.md)。

### 已有 Nginx 的服务器：独立测试环境

服务器已有服务占用 80 端口时，使用覆盖配置，避免启动 Caddy：

```sh
docker compose -p nexus-mobile-test -f compose.yaml -f compose.test.yaml build
docker compose -p nexus-mobile-test -f compose.yaml -f compose.test.yaml up -d
```

控制服务只绑定 `127.0.0.1:18080`，测试收件箱只绑定 `127.0.0.1:18025`。
测试 `.env` 使用 `SMTP_HOST=mailpit`、`SMTP_PORT=1025`、`SMTP_SECURE=false`，
用户名和密码填独立测试值；邮件只在私网捕获，不会发送给实际用户。
没有域名时可先用 `PUBLIC_ORIGIN=https://nexus-mobile-test.invalid` 完成 SSH 隧道内部测试；
该地址不能用于手机连接，也不能作为公网部署成功的证据。
提供真实域名及证书后，参考 `deploy/remote/nginx.conf.example` 增加独立站点，
修改 `PUBLIC_ORIGIN` 后重建服务；先执行 `nginx -t` 再 reload。
真实用户验收还需替换正式 SMTP 配置。

在有本项目 SSH 配置的开发机器执行 `python scripts/smoke-remote-tunnel.py`，
验证真实 PostgreSQL、SMTP 捕获、设备签名、权限边界与 Paseo Relay 加密往返。
脚本只通过 SSH 转发访问测试端口；测试账号使用 `@nexus.invalid`，不输出令牌或验证链接。
该测试没有接入真机 UI，也没有代替真实 Electron Host 跨网验收。

已部署入口还可与真实 Electron UtilityProcess Host 联测。在 PowerShell 设置
`$env:NEXUS_DEPLOYED_HOST_SMOKE='1'`、`$env:NEXUS_SMOKE_SSH_DNS='1'` 后执行同一脚本。
此模式额外绑定本机回环 443（该端口须空闲），仅在测试进程中解析目标域名到 SSH 转发，
保持 HTTPS 证书与 SNI 校验，不改系统 DNS/hosts；仍不能证明公网或手机连通。
结果写入 `docs/agent-host/evidence/deployed-remote-host.json`。

## 构建与分发

在 `apps/mobile` 执行 `npm run typecheck`、`npm run export` 验证 JS 打包。
安装 EAS CLI、登录项目所有者账号，将 `EAS_PROJECT_ID` 和构建环境中的
`EXPO_PUBLIC_CONTROL_ORIGIN` 设置为真实值。`npm run build:android` 生成内部 APK；
`npm run build:ios` 生成签名 iOS 构建，`npm run submit:ios` 提交 TestFlight。
需要 Apple Developer、应用标识和签名权限；这些操作不由本地源码构建代替。

扩大分发前，在 iOS 与 Android 真机上验证 Wi-Fi/蜂窝切换、锁屏、审批双端竞态、
电脑休眠、Host 崩溃恢复及撤销设备。记录设备、网络、构建号、时间和实际结果。

## 运维与回滚

`/health` 表示进程存活，`/ready` 检查数据库连通，`/metrics` 返回请求、错误、连接和拒绝计数。错误日志只含请求关联 ID 与错误类别；
不要启用包含票据 URL 的访问日志，不记录邮件链接、密码、私钥和聊天内容。
连接异常时检查 API 就绪、私网 relay 健康及设备在线心跳；停机或授权失效必须显示离线。

回滚时关闭电脑远程访问或停止这套独立服务；本地会话仍由原 Agent Host 保存。
恢复旧服务前保留 PostgreSQL 备份，首次授权私钥留在操作系统安全存储中。

控制服务使用 Node 24。WebSocket/账号集成测试由 `npm run test:remote` 在 Node 下运行，
与部署运行时一致；保留原桌面 Bun 测试。不要用 Bun 1.4.2/Windows 运行控制服务：
在畸形升级请求测试中观察到运行时崩溃，见 [remote-bun-crash.txt](remote-bun-crash.txt)。
SQLite 安装与构建的自动修复机制见 [NATIVE-SQLITE.md](NATIVE-SQLITE.md)。
