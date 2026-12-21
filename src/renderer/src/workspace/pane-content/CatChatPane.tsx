import type { TabTarget } from '../layout-model'
import type { TabContentProps } from '../tab-registry'
import { CatHomeChat } from '../../components/cats/CatHomeChat'

export function CatChatPane({
  target,
  active,
}: TabContentProps<Extract<TabTarget, { kind: 'cat_chat' }>>) {
  return (
    <div className="flex-1 flex flex-col min-h-0 bg-white dark:bg-neutral-950">
      <CatHomeChat
        key={target.catId}
        catId={target.catId}
        active={active}
        fullBleed
        catDisplayName={target.title}
      />
    </div>
  )
}
