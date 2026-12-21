# 手机 Git 只读变更契约

2026-10-21，单 agent 在现有未提交工作树实施。参考 D:/paseo 固定提交 6830c46e9a277af463515250db30f83edd9d16cd 的 git/changed-files-tree 与 diff-document。

- 手机增加变更页，按暂存区、工作区、未跟踪分组，分支、计数、搜索、刷新、准确空态；单文件统一 diff，旧/新行号、增删颜色、换行/横向滚动。保留聊天和文件状态。
- 仅 git.status / git.diff，Main 前后校验开放工作区；子目录工作区不能读取同仓库外部文件。无暂存、丢弃、提交或任意 ref/命令入口。
- 使用无 shell 的固定 Git 参数；NUL 状态解析、literal pathspec、禁用外部 diff/textconv/clean/process/fsmonitor、可选锁、网络取对象；子进程限时限输出并登记 Host 监督器。
- 变更列表上限 500；diff 上限 256 KiB / 5000 行。二进制、大文件、冲突、符号链接/受保护路径准确解释；不把错误显示为无变更。列表版本过期返回冲突，不静默呈现另一版本。
- 真实临时 Git 仓库验证 staged/working/untracked、重命名/删除、空仓库、子目录/worktree、路径/链接、配置副作用为零、版本冲突；本地加密浏览器夹具调用真实服务，验证窄屏、迟到响应、离线与草稿；真实 Electron Host、类型检查与构建。
- 本轮未包含公网部署、签名包或真机验收。Git CLI 需电脑已安装；只读 raw diff 不运行仓库自定义转换器，子模块内部差异不展开。
