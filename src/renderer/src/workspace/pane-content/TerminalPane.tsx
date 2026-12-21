import { TerminalView } from '../../components/TerminalView'
import { usePaneHost } from '../pane-host-context'
import type { TabContentProps } from '../tab-registry'

export function TerminalPane({ tabId, active }: TabContentProps) {
  const { workspace, workspaceId } = usePaneHost()
  if (!tabId) return null
  return (
    <div className="flex-1 min-h-0 bg-[#0d0e12]" data-testid="terminal-pane">
      <TerminalView isOpen={active} workspace={workspace} workspaceId={workspaceId} slot={'tab:' + tabId} variant="pane" />
    </div>
  )
}
