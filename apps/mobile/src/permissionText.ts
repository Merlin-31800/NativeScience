const labels = {
  "Choose permissions": "选择权限",
  "Close permissions": "关闭权限选择",
  "Follow desktop": "跟随电脑",
  "Use the desktop default": "沿用电脑当前的权限设置",
  Ask: "询问模式",
  "Ask description": "需要批准的操作会先征求你的同意",
  Plan: "计划模式",
  "Plan description": "只读分析并制定计划，不修改文件",
  Guarded: "智能防护",
  "Guarded description": "自动执行常规操作，识别出高风险命令时询问",
  "Full access": "完全访问",
  "Full access description": "修改文件和执行命令时跳过常规确认",
  Unavailable: "需先在电脑端允许",
  Scope: "仅用于从手机发起的当前会话任务，选择后不会自动发送。",
  "Guarded warning":
    "电脑可能直接修改文件、运行命令或访问网络。部分高风险操作可能无法识别，请仅在可信项目中启用。",
  "Full access warning":
    "电脑可能无需再次确认就修改或删除文件、运行命令或访问网络。请仅在可信项目中启用。",
  "Follow warning":
    "此会话后续的手机任务将采用发送时的电脑权限。电脑可能切换到完全访问，届时执行操作无需再次询问。",
  "Enable guarded": "启用智能防护",
  "Enable full access": "启用完全访问",
  "Follow confirmation": "确认跟随电脑",
  Cancel: "取消",
  Done: "完成",
};
export function t(key: keyof typeof labels) {
  return labels[key];
}
