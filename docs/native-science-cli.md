# Native Science 命令行、脚本接口与本地 MCP

请在安装了本项目依赖的源码目录运行。原来的 `npm run cli` 仍然使用 `bin/agent-cli`。新入口只连接已开启远程访问的同一台电脑，复用 RemoteCloud、RemoteClient 和桌面端 RemoteBridge。它不会启动另一台主机、打开监听端口、注册设备、请求授权或登录账号。

## 连接前提

调用者需已有一套经过桌面确认的客户端凭据。由可信启动器在子进程环境中注入以下值，不要把密钥写进命令行、仓库或 MCP 配置明文。命令使用 Bun 的 `--no-env-file`，不从桌面设置、手机存储或 `.env` 读取凭据。当前没有签发、导出或刷新凭据的向导。缺少已授权身份时命令会拒绝连接。

| 环境变量 | SDK 字段 | 含义 |
| --- | --- | --- |
| NATIVE_SCIENCE_ORIGIN | origin | 已确认的账号服务 HTTPS 源站，不包含路径、查询参数与凭据。本机回环测试可用 HTTP |
| NATIVE_SCIENCE_TOKEN | token | 有效账号会话令牌，不含 Bearer 前缀 |
| NATIVE_SCIENCE_DEVICE_ID | deviceId | 已注册、已获批的客户端 UUID，沿用现有协议的 phone 类型 |
| NATIVE_SCIENCE_SIGNING_KEY | signingKey | 对应该设备的 Ed25519 私钥，64 字节编码为 128 位小写十六进制 |
| NATIVE_SCIENCE_HOST_ID | hostId | 已配对电脑 UUID |
| NATIVE_SCIENCE_HOST_PUBLIC_KEY | hostPublicKey | 配对时独立核验并固定的电脑加密公钥，Base64 格式 |

主机公钥变化时连接会被拒绝，应先在可信渠道重新核验。每次连接会验证账号、设备签名、配对授权、主机在线状态和加密通道中的签名挑战。调用按工作区 ID 绑定，路径从主机开放的目录中解析，同目录下的其他 ID 不会共享权限。只有支持工作区目录和历史分页的桌面版本才支持全部操作。

## 命令与返回值

```powershell
npm run --silent native-science -- --help
npm run --silent native-science -- status
npm run --silent native-science -- projects
npm run --silent native-science -- workspaces
npm run --silent native-science -- models
npm run --silent native-science -- sessions $workspaceId
npm run --silent native-science -- create $workspaceId '实验记录'
npm run --silent native-science -- history $workspaceId $sessionId
npm run --silent native-science -- history $workspaceId $sessionId before $hostEpoch $firstId
npm run --silent native-science -- history $workspaceId $sessionId after $hostEpoch $lastId
$commandId = [guid]::NewGuid().ToString()
Get-Content -Raw -Encoding UTF8 ./prompt.txt | npm run --silent native-science -- send $workspaceId $sessionId $commandId
npm run --silent native-science -- abort $workspaceId $sessionId
npm run --silent native-science -- respond $workspaceId $sessionId $requestId deny
```

先从 `workspaces` 和 `sessions` 返回的记录选取 ID。使用 PowerShell 7 的 UTF-8 管道输入消息。`send` 的可选尾部参数为供应商 ID、模型 ID，必须同时提供。返回的 `runId` 表示主机已受理。断线或超时不会触发自动重发或取消。手动重试同一条消息时应沿用原 UUID、正文和模型。每次 `create` 都会创建会话，请勿自动重试。`respond` 只接受 `approve` 或 `deny`，返回 `false` 表示该请求没有被本次操作处理。

历史首读返回最新一页，接续读取使用结果中的 `hostEpoch` 和 `history.firstId` 或 `history.lastId`。当 `history.reset` 为真时，以当前页替换本地旧页。首次读取也可能带此标记。

普通命令把 JSON 结果写入标准输出，失败时只在标准错误输出 `{"error":{"code":"..."}}`。帮助支持 `help`、`-h` 和 `--help`。退出码 0 表示命令成功，2 表示参数错误，3 表示凭据、主机公钥或权限错误，4 表示对象不存在，5 表示离线或超时，6 表示其他失败。目录、历史、工具结果和会话摘要可能包含敏感业务数据，按共享工作区的权限处理这些输出。

## TypeScript 脚本

通过 Bun 调用源码模块。下例中的 `credentials` 由调用者按上表注入，`workspaceId` 和 `sessionId` 是已经选定的 ID。

```ts
import { connectNativeScience } from "./src/sdk/native-science";

const client = await connectNativeScience(credentials, {
  onStatus: (status) => console.error(status),
});
try {
  const sessions = await client.sessions(workspaceId);
  const page = await client.history(workspaceId, sessionId);
  console.log(sessions.length, page.messages.length);
  const unsubscribe = await client.subscribe(workspaceId, sessionId, (update) => {
    if (update.type === "snapshot") console.log(update.value.hostEpoch, update.value.seq);
    if (update.type === "event") console.log(update.value.seq);
    if (update.type === "error") console.error(update.code);
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 10_000));
  } finally {
    await unsubscribe();
  }
} finally {
  client.close();
}
```

`catalog()` 返回项目、工作区与会话归属。另有 `capabilities()`、`models()`、`create(workspaceId, title)`、`send(workspaceId, sessionId, prompt, commandId, model?)`、`abort(workspaceId, sessionId)` 和 `respond(workspaceId, sessionId, requestId, approved)`。可设置 `requestTimeoutMs` 覆盖单次请求超时。默认普通请求为 30 秒，取消为 70 秒。

普通查询不会订阅。相同会话的并发订阅共享连接，每个订阅可独立退订。稍后加入的监听者会触发新快照。重连或发现序号缺口时，以新快照为准。重复关闭和退订均安全。切换到另一个工作区 ID 前，先退订原 ID。长期离线或授权撤销时，请关闭客户端，核验授权后重新建立连接。

## 本地 MCP

MCP 默认关闭。仅在可信启动器明确设置 `NATIVE_SCIENCE_MCP_ACCESS` 后，将 `bun` 作为子进程命令，参数为 `["--no-env-file", "./bin/native-science.mjs", "mcp"]`，工作目录为源码根目录。标准输入输出由 MCP 协议独占。

| 启动档位 | 可调用工具 |
| --- | --- |
| read | workspaces、models、sessions、history |
| operate | read 全部工具，另加 create、send、abort |
| full | operate 全部工具，另加 respond，能够批准或拒绝待处理请求 |

选择满足需要的最低档位。各档位均受桌面既有授权限制，工具参数无法更换主机、添加代理身份或调用任意 RPC。档位只限制该 stdio 进程的工具清单，不构成独立令牌授权。请由可信启动器持有账号与设备凭据。没有新增 OAuth、独立 MCP 令牌签发、网络监听、心跳任务、语音或浏览器工具。

本入口不管理主机启停、克隆、工作树、插件、终端、计划任务、代理身份与运行队列。未验证公网部署、真实手机凭据、真实模型调用或其他产品客户端兼容性。

## 定向验收

运行 `npm run test:remote -- tests/remote_native_science.nodecheck.ts`。测试使用临时内存密钥与仅绑定回环地址的测试服务，实际执行签名、加密、RemoteBridge、Bun 和 MCP 客户端握手。主机业务与模型由测试替身提供。

| 场景 | 层级 | 前置状态 | 预期结果 | 失败模式 | 自动化 |
| --- | --- | --- | --- | --- | --- |
| 帮助与参数 | CLI | 无凭据 | 帮助可用，业务请求拒绝 | 错误退出码或泄密 | Vitest 子进程 |
| 授权与资源 | SDK、CLI | 仅开放同路径的一个 ID | 可列目录和历史，私有会话拒绝 | 越权或误订阅 | 回环加密协议 |
| 重复及并发 | SDK | 双订阅、断线、代次变更 | 快照先行，独立退订和关闭 | 重复订阅或旧事件泄漏 | 回环加密协议 |
| 发送与中断 | SDK、CLI | 请求超时或成功受理 | 不重发，取消仅影响指定会话 | 自动重试或错误取消 | 回环加密协议 |
| 工具与撤销 | MCP | 三档权限、运行时撤销工作区共享 | 工具清单受限，撤销后拒绝新请求 | 身份冒用或继续读历史 | MCP stdio 客户端 |

