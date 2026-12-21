import { useI18n } from '../i18n'
import type { SourceError } from '@shared/sourceFiles'

const zh = {
  'Saving…': '正在保存…',
  'Files': '文件', 'Workspace': '工作区', 'Refresh': '刷新', 'Show hidden files': '显示隐藏文件',
  'Find files in workspace': '在工作区查找文件', 'Open a file to view its contents.': '打开文件查看内容。',
  'Collapse folders': '折叠目录', 'Empty folder': '空目录', 'Searching files…': '正在查找文件…',
  'Partial results. Some folders or files were not scanned.': '仅显示部分结果，未能扫描所有文件或目录。',
  'Add to chat': '加入聊天', 'Switch to a chat first.': '请先切换到聊天。', 'Path added to draft.': '路径已加入草稿。',
  'Line numbers without wrapping': '显示行号（不换行）', 'Wrap long lines without numbers': '长行换行（隐藏行号）',
  'Zoom out': '缩小', 'Zoom in': '放大', 'Fit': '适应窗口', 'Fit image': '适应窗口', 'Actual size': '原始尺寸',
  'Select a workspace to browse files.': '请选择工作区以浏览文件。', 'No matching files': '没有匹配的文件',
  'Show more': '显示更多', 'Directory scan limit reached.': '目录条目过多，仅显示已扫描的条目。',
  'Unavailable or protected path': '路径不可用或受保护', 'Parent folder': '上级目录',
  'Source': '源码', 'Preview': '预览', 'Save': '保存', 'Saved': '已保存', 'Read only': '只读',
  'Close file': '关闭文件', 'Reload from disk': '从磁盘重新加载', 'Copy path': '复制路径',
  'Path copied': '已复制路径', 'Save as': '另存为', 'Copy file': '复制文件', 'Copy saved': '副本已保存',
  'New path relative to the workspace': '新路径（相对于工作区）', 'Cancel': '取消',
  'The file changed on disk. Compare your draft or save it under a new name.': '磁盘文件已变化。请比对草稿，或将草稿另存为新文件。',
  'Disk version': '磁盘版本', 'Unsaved draft': '未保存草稿', 'Discard unsaved changes?': '确定放弃未保存的修改吗？',
  'File or folder not found.': '文件或目录不存在。',
  'A file already exists at that path. Choose another name.': '该路径已存在文件，请使用其他名称。',
  'Operation failed. Please retry.': '操作失败，请重试。', 'The folder changed. Refresh to continue.': '目录已变化，请刷新后重试。',
  'Text over 1 MiB is read only.': '文本超过 1 MiB，仅供阅读。', 'Save limit is 1 MiB.': '保存上限为 1 MiB。',
  'Preview limit is 2 MiB.': '文件超过 2 MiB，无法预览。', 'Copy limit is 16 MiB.': '文件复制上限为 16 MiB。',
  'Unsupported image, binary file or non-UTF-8 text.': '不支持预览此图片、二进制文件或非 UTF-8 文本。',
  'Formatted preview is limited to 256 KiB.': '超过 256 KiB 的文档仅显示源码。', 'Preview unavailable.': '无法生成预览。',
  'File contents': '文件内容', 'Loading': '加载中', 'Save a copy': '保存副本'
}

export function useSourceText() {
  const { lang } = useI18n()
  return (key: keyof typeof zh) => lang === 'zh' || lang === 'zh-TW' ? zh[key] : key
}

export const sourceErrors: Record<SourceError, keyof typeof zh> = {
  CONFLICT: 'The folder changed. Refresh to continue.',
  FORBIDDEN: 'Unavailable or protected path',
  NOT_FOUND: 'File or folder not found.',
  TOO_LARGE: 'Save limit is 1 MiB.',
  EXISTS: 'A file already exists at that path. Choose another name.',
  IO: 'Operation failed. Please retry.'
}
