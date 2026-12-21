import { useI18n } from '../i18n'

const zh = {
  'Unified view': '单栏显示',
  'Split view': '双栏对比',
  'Widen the pane to compare side by side.': '加宽面板后可双栏对比。',
  'Wrap lines': '自动折行',
  'Open source line': '在源码中定位',
  'Preview unavailable': '无法预览差异',
  'No text changes': '没有文本变更',
  'No newline at end of file': '文件末尾没有换行符',
  'Old': '旧行',
  'New': '新行',
  'File review': '文件评审',
  'Staged': '已暂存',
  'All changes': '全部变更',
  'Committed': '已提交',
  'Show earlier comments': '查看旧评论',
  'Draft': '草稿',
  'Comments changed. Check the review and try again.': '评论已修改，请核对后重试。',
  'Save or cancel edits before sharing this review.': '请先保存或取消对评论的修改。',
  'Working': '工作区',
  'Untracked': '未跟踪',
  'Local storage unavailable. Changes will only last in this window.': '本地存储不可用，改动仅保留在当前窗口。',
  'Comments on an earlier version are excluded.': '旧版评论已保留，不会加入本次评审。',
  'Delete comments on earlier versions of this file?': '确认删除此文件早期版本的评论吗？',
  'Delete old comments': '删除旧评论',
  'Files changed or are unavailable. Refresh and check your comments.': '文件已变化或无法访问，请刷新后检查评审意见。',
  'Checking reviews…': '正在核对评审意见…',
  'Reviewed files': '已评审文件',
  'Copy all reviews': '复制全部评审意见',
  'Add all reviews to chat': '全部加入聊天',
  'Add comment': '添加评论',
  'Edit comment': '编辑评论',
  'Delete comment': '删除评论',
  'Save comment': '保存评论',
  'Click a line number to comment. Shift-click another line to select a range.': '点击行号添加评论，按住 Shift 点击另一行可选择多行。',
  'Comment on these lines': '填写评审意见',
  'Cancel': '取消',
  'Review comments': '评审意见',
  'Copy review': '复制评审意见',
  'Copied': '已复制',
  'Copy failed': '复制失败',
  'Add to chat': '加入聊天',
  'Added to the draft': '已加入输入框',
  'Open a chat and try again, or copy the review.': '请先聚焦聊天再重试，或复制评审意见。'
}

export function useGitDiffText() {
  const { lang } = useI18n()
  return (key: keyof typeof zh) => lang === 'zh' || lang === 'zh-TW' ? zh[key] : key
}
