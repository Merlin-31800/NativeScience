import { MessageSquareText, FileText, TerminalSquare, Globe, ListChecks } from 'lucide-react'
import { registerTabKind } from '../tab-registry'
import { useLayoutStore } from '../layout-store'
import { useSessionMetaStore } from '../session-meta'
import { ChatPane } from './ChatPane'
import { WordPane } from './WordPane'
import { NewTabPane } from './NewTabPane'
import { TerminalPane } from './TerminalPane'
import { BrowserPane } from './BrowserPane'
import { BrowserAgentPane } from './BrowserAgentPane'
import { ReviewPane } from './ReviewPane'
import { SubagentPane } from './SubagentPane'
import { CatChatPane } from './CatChatPane'
import { CatGroupChatPane } from './CatGroupChatPane'

/**
 * 内置 tab kind 注册(App 启动时调用一次;D1:新类型只加注册项,
 * 自动获得布局/拖拽能力 + new_tab 落地页卡片)。
 */
export function registerBuiltinTabs(): void {
  registerTabKind({
    kind: 'chat',
    // 与 @ 提及候选同源(session-meta):所见即所@;装载前回退短 id
    title: (t) => {
      const meta = useSessionMetaStore.getState().titles[t.sessionId]
      return meta ? meta.slice(0, 16) : `会话 ${String(t.sessionId).slice(0, 8)}`
    },
    component: ChatPane,
    sidebarSection: 'sessions',
    newCard: { title: '辅助对话', icon: <MessageSquareText className="w-5 h-5" />, description: '新的 Agent 会话' },
    // 卡片点击:新建会话 → 本格变成该会话(创建失败保持落地页)
    onCreateInTab: (tabId) => {
      void (async () => {
        try {
          const {layoutKey,workspaceId} = useLayoutStore.getState()
          const sess = await window.electronAPI?.createSession?.('New Conversation',undefined,workspaceId ?? undefined)
          if (sess && useLayoutStore.getState().layoutKey===layoutKey) {
            useLayoutStore.getState().retargetTab(tabId, { kind: 'chat', sessionId: sess.id })
            window.dispatchEvent(new Event('nexus-sessions-changed'))
          }
        } catch (err) {
          console.error('[NewTab] Failed to create session:', err)
        }
      })()
    }
  })
  registerTabKind({
    kind: 'word',
    title: (t) => String(t.path).split(/[\\/]/).pop() || '文档',
    component: WordPane,
    sidebarSection: 'docs',
    newCard: { title: '文档', icon: <FileText className="w-5 h-5" />, description: 'Word 文档' }
    // word 的 onCreateInTab 由 NewTabPane 内置文档选择器处理(需要本地交互态)
  })
  registerTabKind({
    kind: 'new_tab',
    title: () => '新建…',
    component: NewTabPane,
    sidebarSection: 'sessions'
  })
  registerTabKind({
    kind: 'terminal',
    title: () => '终端',
    component: TerminalPane,
    sidebarSection: 'sessions',
    newCard: { title: '终端', icon: <TerminalSquare className="w-5 h-5" />, description: '命令行 Shell' },
    onCreateInTab: (tabId) => useLayoutStore.getState().retargetTab(tabId, { kind: 'terminal' })
  })
  registerTabKind({
    kind: 'browser',
    title: (t) => (t.startUrl ? String(t.startUrl).replace(/^https?:\/\//, '').slice(0, 24) : '浏览器'),
    component: BrowserPane,
    sidebarSection: 'docs',
    newCard: { title: '浏览器', icon: <Globe className="w-5 h-5" />, description: '内置网页浏览' },
    onCreateInTab: (tabId) =>
      useLayoutStore.getState().retargetTab(tabId, { kind: 'browser', startUrl: 'https://example.com' })
  })
  registerTabKind({
    kind: 'browser_agent',
    title: (t) => t.title || '新网页',
    component: BrowserAgentPane,
    sidebarSection: 'docs',
    newCard: { title: 'AI 浏览器', icon: <Globe className="w-5 h-5" />, description: '让 AI 自动操作网页' },
    onCreateInTab: (tabId) => useLayoutStore.getState().retargetTab(tabId, { kind: 'browser_agent' })
  })
  registerTabKind({
    kind: 'review',
    title: (t) => (t.workspacePath ? '审查 · ' + String(t.workspacePath).split(/[\/]/).pop() : '审查'),
    component: ReviewPane,
    sidebarSection: 'docs',
    newCard: { title: '审查', icon: <ListChecks className="w-5 h-5" />, description: '文件与会话概览' },
    onCreateInTab: (tabId) => useLayoutStore.getState().retargetTab(tabId, { kind: 'review' })
  })
  // R9 子代理详情:非用户创建型(无 newCard),由聊天工具行/侧栏主视图打开
  registerTabKind({
    kind: 'subagent',
    title: (t) => `子代理 ${t.agentId.slice(0, 6)}`,
    component: SubagentPane,
    sidebarSection: 'sessions'
  })
  registerTabKind({
    kind: 'cat_group_chat',
    title: (t) => t.title || `Group ${t.groupId.slice(0, 8)}`,
    component: CatGroupChatPane,
    sidebarSection: 'sessions'
  })
  registerTabKind({
    kind: 'cat_chat',
    title: (t) => t.title || `Cat ${t.catId.slice(0, 8)}`,
    component: CatChatPane,
    sidebarSection: 'sessions'
  })
}
