# 现有服务器测试部署

日期：2026-10-20，服务器 `117.72.101.76`。当前工作区含未提交实现，不能用服务器旧主干部署脚本更新本次功能。

## 隔离契约

- 新目录 `/opt/nexus-mobile-test`，Compose 项目 `nexus-mobile-test`；不覆盖 `/opt/claude-code-agent`。
- 保留现有 `claude-code-agent.service`、3456 端口和 Nginx 80 端口；部署前后检查旧 `/health`。
- 新 API 只绑定 `127.0.0.1:18080`，测试收件箱只绑定 `127.0.0.1:18025`；数据库和原始中继没有宿主机公开端口。
- 账号、设备和测试数据进入独立 PostgreSQL 卷。密钥在服务器生成，`.env` 权限为 600，目录权限为 700。
- 不使用真实收件人。Mailpit 捕获 SMTP，验证链接和认证令牌不写入测试输出。
- 没有真实域名和证书时仅通过 SSH 隧道验证；不开放明文公网账号入口。

## 门禁与验证

`scripts/smoke-remote-tunnel.py` 建立本地回环到服务器测试端口的 SSH 转发，运行
`scripts/smoke-remote-deployment.mjs`。必须实际验证以下行为才记录通过：

1. PostgreSQL 迁移成功、API ready，真实 SMTP 捕获收到验证邮件。
2. 未验证账号不能登录；验证后取得真实 Better Auth bearer 会话。
3. 设备签名注册、同账号发现、未授权拒绝、仅电脑可批准。
4. 跨账号设备被拒绝。
5. 固定版本 Elixir Paseo Relay 的 v2 控制通道通知和两条数据通道真实连通，Paseo 加密组件双向交换消息。
6. 撤销后拒绝新票据，并在权限复检周期内断开已有连接。
7. 测试结束关闭电脑远程状态，旧服务健康检查继续通过。

这组检查不包含真机 UI、真实邮件投递、手机网络切换或真实 Electron Host 经公网 TLS 的任务执行。
这些条件必须另行验证，不能从中继消息往返推断通过。

## 当前运行记录

- 已确认 Docker 29.5.2、Compose 5.1.4 可用，服务器约 4 GB 内存、34 GB 空余磁盘。
- 已上传最小控制服务及部署源码，启动首次镜像构建和拉取。
- 已验证覆盖配置排除 Caddy，不占用原有 80 端口。
- 本轮本地远程回归：12 pass，0 fail，23.19 秒；不是服务器运行结果。
- PostgreSQL 17 容器实际迁移完成，迁移退出码为 0；账号服务 `/ready` 返回 200。
- 真实账号/设备冒烟通过：真实 PostgreSQL、SMTP 捕获与验证邮件、未验证登录拒绝、Bearer 登录、设备签名注册、同账号发现、首次授权、手机伪造电脑审批拒绝及跨账号拒绝。
- 第二个测试账号第一次撞到真实登录频率限制（429），首次完整脚本未通过；修改 harness 按服务端 `X-Retry-After` 等待，未放宽业务限流。随后账号阶段 5 项通过，12.23 秒。
- 初次依赖审计发现控制服务的 nodemailer 和 ws 高危公告；已固定 nodemailer 10.1.7、ws 8.22.0，控制服务生产依赖审计为 0，重新部署镜像。根项目直接 ws 同步更新，其他既有依赖不属于这次审计为 0 的声明范围。
- 升级后本地远程回归 12 pass、0 fail，23.10 秒；根目录和控制服务类型检查通过；Electron 实际 SQLite/FTS5 门禁通过（34.5.8 / ABI 132 / SQLite 3.49.2）。
- 原中继构建因 Debian Git/Perl 包下载耗时过长中止；改为同一固定 revision 的源码归档，SHA-256 `50006c2610c3c769188a51e73f592cfb56b0c19ed3a22a115f78a1380fcab2e5`。实际 Docker 校验下载通过；Elixir 构建继续执行。
- DNS 核验：`soulboy.cn` 为腾讯 CloudBase CNAME，`remote.soulboy.cn` 在公共 DNS 返回 NXDOMAIN；已请求添加 `remote` A 记录至 `117.72.101.76`，保留根域名用途。
- 已将私网测试 origin 改为 `https://remote.soulboy.cn`。Nginx 只增加该主机名的 HTTP ACME 入口，其余路径暂时返回 503。第一次 `nginx -t` 检出宝塔服务器没有 `/var/log/nginx`，未 reload；补齐日志目录后配置检查、reload 和主机名路由检查通过，旧服务仍然健康。
- 2026-10-20 11:07:07–11:07:30 UTC：完整服务器冒烟 7 项通过（22.62 秒），包含真实 Paseo v2 发现、两条数据通道、加密往返以及撤销已有连接。当前 PostgreSQL/账号/收件箱 healthy，relay running，迁移 Exited(0)。19 个部署源文件与本地 SHA-256 一致，旧服务健康检查为 ok。
- ACME 预检发现测试目录权限 700 阻止 Nginx 读取校验文件，原路径探针返回 404；将公开校验目录移至 `/var/www/nexus-mobile-test-acme`，保留源码及密钥目录权限 700，实际 HTTP 校验文件内容匹配后删除探针。域名解析完成后可在此 webroot 签发证书。
- 公网 TLS、真实 SMTP、真实 Host 经中继执行和手机验收未完成；不能据此宣称手机可直接使用或生产就绪。结构化证据：[deployment-server-evidence.json](deployment-server-evidence.json)。
- 后续 DNS 已生效，生产证书已安装，实际 Nginx HTTPS/WSS 经 SSH 转发的 7 项集成检查通过；公网域名访问超时、ACME 续期演练失败。此结果取代“等待 DNS 添加”的状态，尚未取代公网验收缺口，详见 [TLS-DEPLOYMENT.md](TLS-DEPLOYMENT.md)。
- 后续核实华为云现有网站备案 `蜀ICP备2025142673号-1` 为“已备案”，接入 IP 为 `1.95.55.148`；京东云目标 IP 为 `117.72.101.76`，当前账号未显示接入记录。已按官方说明准备新增接入核验入口，未填写证件信息、同意隐私政策或提交。此事实不等于已确定公网超时根因。
- 原始本地输出：`.tmp/mobile-deployment-accounts.log`（首次失败）、`.tmp/mobile-deployment-accounts-fixed.log`（账号阶段通过）、`.tmp/mobile-deployment-full-relay.log`（完整链路通过）、`.tmp/mobile-deployment-regression-fixed.log`、`.tmp/mobile-control-audit-fixed.json`、`.tmp/mobile-server-relay-build.log`。

## 回退

在 `/opt/nexus-mobile-test/deploy/remote` 执行：

```sh
docker compose -p nexus-mobile-test -f compose.yaml -f compose.test.yaml down
```

保留数据库卷和 `.env` 供排查；不使用 `down -v`。这不会停止旧 systemd 服务。
未来新增 Nginx 站点时单独备份和回退该站点，先验证配置再 reload。
