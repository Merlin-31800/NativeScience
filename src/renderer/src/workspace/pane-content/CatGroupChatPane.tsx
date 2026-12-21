import type { TabTarget } from '../layout-model'
import type { TabContentProps } from '../tab-registry'
import { CatGroupHomeChat } from '../../components/cats/CatGroupHomeChat'

/**
 * Native workspace tab for a Cats group chat.
 * The full-screen chat surface reuses Native ChatTimeline + ApprovalCard + FloatingInputDock.
 * CatsWorkbench keeps the group management (create/archive/members/dispatch) surface.
 */
export function CatGroupChatPane({ target, active }: TabContentProps<Extract<TabTarget, { kind: 'cat_group_chat' }>>) {
  return (
    <div
      className="flex-1 flex flex-col min-h-0 bg-white dark:bg-neutral-950 overflow-hidden"
      data-testid="cat-group-chat-pane"
    >
      <CatGroupHomeChat
        key={target.groupId}
        groupId={target.groupId}
        groupTitle={target.title}
        active={active}
      />
    </div>
  )
}