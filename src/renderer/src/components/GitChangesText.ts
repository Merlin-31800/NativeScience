import { useI18n } from '../i18n'

const zh = {
  'Stage': '暂存', 'Unstage': '取消暂存', 'Restore': '还原', 'Commit': '提交',
  'Restore working file?': '还原工作区文件？',
  'This discards unstaged edits to this file and restores the index version. This cannot be undone.': '将丢弃这个文件未暂存的修改，恢复到暂存区版本。此操作无法撤销。',
  'Commit staged files': '提交已暂存文件', 'Only these staged versions will be committed locally.': '只在本地提交下列文件的暂存版本。',
  'Commit message': '提交说明', 'Cancel': '取消', 'Restore file': '还原文件', 'Commit locally': '本地提交',
  'Restored': '已还原', 'Committed locally': '已在本地提交', 'Removed from staging': '已取消暂存',
  'Working…': '正在处理…', 'Close': '关闭',
  'The selection has changed. Cancel and review it again.': '文件或分支已变化，请取消后重新核对。',
  'Refresh and check the staged files before committing.': '暂存区列表不完整或已改变，请刷新并核对后再提交。',
  'Set your Git user name and email before committing.': '请先配置 Git 用户名和邮箱。',
  'Use the terminal to run the configured Git hooks.': '仓库启用了 Git 钩子，请在终端执行此操作。',
  'Use the terminal to sign this commit.': '此仓库需要签名，请在终端提交。',
  'This file uses Git content conversion. Use the terminal.': '此文件启用了 Git 内容转换，请在终端操作。',
  'The repository state or file type requires the terminal.': '当前仓库状态或文件类型需要在终端处理。',
  'Git operation failed. Refresh and check the repository.': 'Git 操作失败，请刷新并检查仓库状态。',
  'Word documents': 'Word 文档', 'Open a Word document': '打开 Word 文档',
  'Focus the document pane': '定位文档窗格', 'Overview': '概览',
  'You can create a document from the document toolbar.': '可从文档工具栏新建文档。',
  'Subagents': '子代理', 'Artifacts': '产物', 'Open terminal': '打开终端',
  'Workspace tools': '工作区工具', 'Resize sidebar': '拖动调整侧边栏宽度',
  'Restore sidebar': '还原侧边栏宽度', 'Maximize sidebar': '最大化侧边栏', 'Close sidebar': '收起侧边栏',
  'Changes': '变更', 'View Git changes': '查看 Git 变更', 'Compare': '对比范围',
  'Uncommitted': '未提交', 'Committed': '已提交', 'All changes': '全部变更',
  'Staged': '已暂存', 'Unstaged': '未暂存', 'Untracked': '未跟踪',
  'Base branch': '基准分支', 'Automatic': '自动选择', 'Apply': '应用', 'Refresh': '刷新',
  'Filter changes': '筛选变更的文件', 'Back to changes': '返回变更列表', 'Open source': '打开源码',
  'Previous file': '上一个文件', 'Next file': '下一个文件', 'Show tree': '显示目录树', 'Hide tree': '隐藏目录树',
  'No uncommitted changes.': '没有未提交的变更。', 'No changes against this base.': '与基准分支相比没有变更。',
  'No matching files.': '没有匹配的文件。', 'Select a workspace to view changes.': '请选择工作区以查看变更。',
  'Some files are hidden or the list was truncated.': '部分文件已隐藏或超出显示上限。',
  'Loading changes…': '正在读取变更…', 'Loading diff…': '正在读取差异…',
  'Added': '新增', 'Modified': '修改', 'Renamed': '重命名', 'Copied': '复制', 'Deleted': '删除',
  'Type changed': '类型变更', 'Conflicted': '冲突', 'Unavailable': '不可用',
  'Git is not installed or not on PATH.': '未安装 Git 或未将它加入 PATH。',
  'This workspace is not a Git repository.': '此工作区不是 Git 仓库。',
  'Git is busy. Refresh to retry.': 'Git 繁忙，请稍后刷新。',
  'This workspace is unavailable.': '工作区不可用或未授权。',
  'The changes have been updated. Refresh to continue.': '变更已更新，请刷新后重试。',
  'The query timed out or exceeded the size limit.': '查询超时或超出大小限制。',
  'Check the base branch or enter a different one.': '请检查或重新选择基准分支。',
  'Could not read Git changes. Refresh to retry.': '无法读取 Git 变更，请刷新后重试。'
}

export function useGitChangesText() {
  const { lang } = useI18n()
  return (key: keyof typeof zh) => lang === 'zh' || lang === 'zh-TW' ? zh[key] : key
}

export function changesError(error: unknown): keyof typeof zh {
  // Electron IPC may keep only the message of the thrown Error.
  const value = String((error as {code?:string})?.code ?? '') + ' ' + String(error)
  if (/NOT_REPOSITORY/.test(value)) return 'This workspace is not a Git repository.'
  if (/GIT_UNAVAILABLE/.test(value)) return 'Git is not installed or not on PATH.'
  if (/GIT_BUSY/.test(value)) return 'Git is busy. Refresh to retry.'
  if (/GIT_LIMIT/.test(value)) return 'The query timed out or exceeded the size limit.'
  if (/FORBIDDEN|UNAVAILABLE_WORKSPACE/.test(value)) return 'This workspace is unavailable.'
  if (/CONFLICT/.test(value)) return 'The changes have been updated. Refresh to continue.'
  if (/BASE|INVALID_REF/.test(value)) return 'Check the base branch or enter a different one.'
  return 'Could not read Git changes. Refresh to retry.'
}
