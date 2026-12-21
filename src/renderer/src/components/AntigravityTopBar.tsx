import React from 'react'
import {
  PanelLeft,
  PanelRight,
  MoreVertical
} from 'lucide-react'

interface AntigravityTopBarProps {
  currentProject?: string
  currentConversationTitle?: string
  onToggleSidebar?: () => void
  isSidebarOpen?: boolean
  onToggleAuxiliaryBar?: () => void
  isAuxiliaryBarOpen?: boolean
}

export const AntigravityTopBar: React.FC<AntigravityTopBarProps> = ({
  currentProject = 'Agent',
  currentConversationTitle = 'AI Agent Reference Projects',
  onToggleSidebar,
  isSidebarOpen = true,
  onToggleAuxiliaryBar,
  isAuxiliaryBarOpen = false
}) => {
  return (
    <header className="draggable-area flex items-center justify-between px-3 h-9 bg-white dark:bg-[#11100d] border-b border-[#ece7dd] dark:border-[#2a261e] select-none shrink-0 w-full transition-colors pr-36 text-xs text-[var(--text-main)]">
      {/* Left Section: Sidebar expand button (when collapsed) & Breadcrumbs */}
      <div className="non-draggable flex items-center gap-2 min-w-0">
        {!isSidebarOpen && (
          <button
            type="button"
            onClick={onToggleSidebar}
            className="p-1 rounded-md hover:bg-black/5 dark:hover:bg-white/5 text-neutral-500 hover:text-neutral-900 dark:hover:text-white transition-colors mr-1"
            title="Expand Sidebar"
          >
            <PanelLeft className="w-3.5 h-3.5" />
          </button>
        )}

        <div className="flex items-center gap-1.5 text-xs">
          <span className="font-medium text-neutral-700 dark:text-neutral-300 hover:text-neutral-900 dark:hover:text-white px-1.5 py-0.5 rounded cursor-pointer transition-colors">
            {currentProject}
          </span>
          <span className="text-neutral-300 dark:text-neutral-600">/</span>
          <span className="font-normal text-neutral-500 dark:text-neutral-400 truncate max-w-[280px] cursor-default">
            {currentConversationTitle}
          </span>
        </div>
      </div>

      {/* Right Section: Actions */}
      <div className="non-draggable flex items-center gap-1">
        <button
          type="button"
          className="p-1 rounded-md hover:bg-black/5 dark:hover:bg-white/5 text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200 transition-colors"
          title="More actions"
        >
          <MoreVertical className="w-3.5 h-3.5" />
        </button>

        <button
          type="button"
          className="flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] text-neutral-600 dark:text-neutral-400 hover:bg-black/5 dark:hover:bg-white/5 transition-colors font-medium"
          title="Install IDE Extension"
        >
          <span className="text-amber-600 dark:text-amber-500 font-bold text-[9px]">▲</span>
          <span>IDE</span>
        </button>

        <button
          type="button"
          onClick={onToggleAuxiliaryBar}
          className={`p-1 rounded-md hover:bg-black/5 dark:hover:bg-white/5 text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200 transition-colors ${
            isAuxiliaryBarOpen ? 'bg-amber-100/70 dark:bg-amber-900/30 text-amber-700 dark:text-amber-400' : ''
          }`}
          title="Toggle Word Workbench"
        >
          <PanelRight className="w-3.5 h-3.5" />
        </button>
      </div>
    </header>
  )
}

export default AntigravityTopBar
