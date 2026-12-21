import { fireCreateInTab, getNewTabCards, type TabContentProps } from '../tab-registry'
import type { TabTarget } from '../layout-model'
import { useLayoutStore } from '../layout-store'
import { useDesktopText } from '../../i18n/desktop'

export function NewTabPane({ tabId }: TabContentProps<Extract<TabTarget, { kind: 'new_tab' }>>) {
  const t = useDesktopText()
  return (
    <div className="ns-new-pane" data-testid="new-tab-landing">
      <section>
        <h2>{t('Open in this pane')}</h2>
        <div>
          {getNewTabCards().map(({ kind, card }) => (
            <button
              key={kind}
              type="button"
              data-testid={`new-tab-card-${kind}`}
              onClick={() => {
                if (!tabId) return
                if (kind === 'word') useLayoutStore.getState().retargetTab(tabId, { kind: 'word', path: '' })
                else fireCreateInTab(kind, tabId)
              }}
            >
              {card.icon}
              <span>{kind === 'chat' ? t('New chat') : card.title}</span>
            </button>
          ))}
        </div>
      </section>
    </div>
  )
}
