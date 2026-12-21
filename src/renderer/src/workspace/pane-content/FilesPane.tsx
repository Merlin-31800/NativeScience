import { useMemo } from 'react'
import { SourceFilePanel } from '../../components/SourceFilePanel'
import { GitChangesPanel } from '../../components/GitChangesPanel'
import { usePaneHost } from '../pane-host-context'
import type { TabContentProps } from '../tab-registry'
import type { TabTarget } from '../layout-model'
import { useTabLabel } from '../tab-label'

export function FilesPane({ active, tabId, target }: TabContentProps<Extract<TabTarget, { kind: 'files' }>>) {
  const { workspace, workspaceId } = usePaneHost()
  const setLabel = useTabLabel(tabId)
  const selection = useMemo(
    () =>
      target.path
        ? {
            workspace,
            workspaceId,
            path: target.path,
            directory: !!target.directory,
            line: target.line
          }
        : undefined,
    [target, workspace, workspaceId]
  )
  return (
    <SourceFilePanel
      {...{ workspace, workspaceId, active, selection, tabId }}
      images={target.images}
      onPath={setLabel}
    />
  )
}

export function ChangesPane({ active }: TabContentProps) {
  const { workspace, workspaceId } = usePaneHost()
  return <GitChangesPanel {...{ workspace, workspaceId, active }} />
}
