const labels = {
  "Upload attachments": "上传附件",
  "Confirm upload": "确认上传",
  Uploading: "正在上传",
  "Files will be saved":
    "文件将保存到电脑工作区的 {directory} 文件夹。移除附件不会删除电脑上已上传的文件。",
  "Attachment limits": "每条消息最多 {count} 个附件，每个不超过 {size}。",
  "Unsupported attachment":
    "文件名或格式不支持。请选择文档、图片、数据或代码文件。",
  "Empty attachment": "无法上传空文件。",
  "Unable to read file": "无法读取文件，请检查访问权限并重新选择。",
  "Upload denied": "没有上传权限，请在电脑上检查工作区授权。",
  "Workspace busy": "电脑工作区繁忙，请稍后重试。",
  "Upload conflict": "电脑上的文件或上传记录已变化，请重新选择文件。",
  "Unable to save": "电脑未能保存文件，请检查工作区和可用空间。",
  "Update desktop": "当前电脑版本不支持上传附件，请更新电脑端。",
  "Session unavailable": "会话或工作区已不可用，请重新选择。",
  "Connection interrupted": "与电脑的连接已中断，请重新连接后重试。",
  "Upload failed": "未能确认上传结果，请检查电脑连接后重试。",
  "Remove attachment": "移除附件",
  Cancel: "取消",
  Retry: "重试",
};
export function t(key: keyof typeof labels) {
  return labels[key];
}
