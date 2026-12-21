# Electron SQLite ABI 修复

## 根因

Node 24 的 ABI 为 137，本项目固定的 Electron 34.5.8 使用 ABI 132。
普通 npm/node-gyp 安装可能生成 Node 版本的 `better_sqlite3.node`。
之前项目没有声明必需的 SQLite、jsdom、tree-kill 等直接依赖，也没有安装/构建时的
真实 Electron 原生模块检查，因此本机已有 node_modules 掩盖了干净安装的问题。

## 防止复发

- 显式声明运行时依赖，固定 Electron 版本并同步 npm/Bun 锁文件。
- `postinstall`、`prestart`、`predev`、`prebuild`、`prepackage` 和
  `prepackage:portable` 统一运行 `scripts/ensure-electron-native.mjs`。
- 探针在项目实际安装的 Electron 中加载 SQLite，并创建 FTS5 表、插入数据、全文检索。
- 探针失败时按实际 Electron 版本强制重建 SQLite；不信任旧 rebuild 缓存标记。
  重建后再次实测，仍失败则阻止启动/构建，不把失败静默隐藏。
- 打包保留 `npmRebuild`、解包 `.node`，`afterPack` 在打包产物自己的 Electron
  中加载产物内 SQLite；错误产物不能通过打包门禁。

## 验证

`npm run native:check`：只检查，不修改依赖。

`npm run native:repair`：检查并在必要时修复。

`npm run native:test`：保存正常二进制，故意安装/编译 Node ABI 版本，确认 Electron
拒绝加载及只读检查失败，然后通过普通 `npm run build` 的 prebuild 自动修复。
最后再次验证 Electron SQLite/FTS5。实验失败会恢复保存的正常二进制。

实际实验已重现 ABI 137 → 132 不匹配，普通 build 已自动修复并成功构建。
原始证据见 [native-repair-evidence.json](native-repair-evidence.json)。
故障注入仅用于隔离开发环境，勿在运行中的发布目录执行。

原先的 Host 首次失败保留在 [host-first-attempt.json](host-first-attempt.json)，
后续 Host 验收见 [mobile-remote.json](../agent-host/evidence/mobile-remote.json)。
