const labels = {
  Actions: "操作",
  "Git actions": "Git 操作",
  Branch: "分支",
  Close: "关闭",
  Back: "返回",
  Cancel: "取消",
  "Choose a change": "选择文件",
  "Staged changes": "暂存区",
  "Working changes": "工作区",
  Untracked: "未跟踪",
  Stage: "暂存",
  Unstage: "取消暂存",
  Restore: "还原",
  "Commit staged": "提交暂存区",
  "Stage this file": "暂存该文件",
  "Restore file": "还原文件",
  "Commit locally": "提交到本地",
  "Stage impact":
    "将此文件的全部工作区变更加入暂存区，包括未暂存的更改或删除。",
  "Unstage impact": "将此文件移出暂存区，保留工作区内容。",
  "Restore impact":
    "用暂存区的版本还原整个文件。未暂存的改动将丢失，无法撤销。",
  "Commit impact": "仅在电脑上提交下列暂存版本，不包含未暂存的改动，不会推送。",
  "Commit message": "提交说明",
  "No staged changes": "暂存文件后即可提交。",
  "Incomplete selection": "暂存清单不完整或包含不支持的文件，请在电脑上检查。",
  "Unsupported file": "此变更需要在电脑上处理。",
  "Check changes": "刷新并重新核对",
  "Review again": "变更或分支已更新，请刷新后重新核对。",
  "No access": "当前工作区不再允许写入，请在电脑上检查授权。",
  Working: "处理中…",
  "Identity required": "请先在电脑上配置 Git 用户名和邮箱。",
  "Configured hooks": "仓库配置了 Git 钩子，请在电脑上执行此操作。",
  "Signing required": "此仓库需要签名，请在电脑上提交。",
  "Content conversion": "此文件需要执行 Git 内容转换，请在电脑上处理。",
  Unsupported: "此仓库状态或文件类型需要在电脑上处理。",
  Locked: "仓库正被占用，请稍后刷新。",
  Unavailable: "请检查电脑上的 Git 和仓库状态。",
  Uncertain: "暂时无法确认结果。请刷新核对，应用不会自动重试。",
  Staged: "已暂存",
  Unstaged: "已取消暂存",
  Restored: "已还原",
  Committed: "已提交到本地",
};
export function t(key: keyof typeof labels) {
  return labels[key];
}

const errors: Record<string, keyof typeof labels> = {
  FORBIDDEN: "No access",
  ACCESS_DENIED: "No access",
  READ_ONLY: "No access",
  CONFLICT: "Review again",
  GIT_STAGED_MISMATCH: "Review again",
  GIT_BUSY: "Locked",
  GIT_IDENTITY: "Identity required",
  GIT_HOOKS: "Configured hooks",
  GIT_SIGNING: "Signing required",
  GIT_FILTER: "Content conversion",
  GIT_UNSUPPORTED: "Unsupported",
  GIT_UNAVAILABLE: "Unavailable",
  GIT_ERROR: "Unavailable",
  NOT_REPOSITORY: "Unavailable",
};
export function describeGitFailure(error: unknown) {
  const code = String((error as { code?: string })?.code ?? "");
  return t(Object.hasOwn(errors, code) ? errors[code] : "Uncertain");
}
