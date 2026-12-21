import { useState } from 'react'
import { ArrowUpRight, Globe, Image } from 'lucide-react'
import { fireCreateInTab, getNewTabCards, type TabContentProps } from '../tab-registry'
import type { TabTarget } from '../layout-model'
import { useLayoutStore } from '../layout-store'
import { useDesktopText } from '../../i18n/desktop'

export function NewTabPane({ tabId }: TabContentProps<Extract<TabTarget, { kind: 'new_tab' }>>) {
  const t = useDesktopText()
  const [address,setAddress] = useState('')
  const show = (target:TabTarget) => tabId && useLayoutStore.getState().retargetTab(tabId,target)
  return (
    <div className="ns-new-pane" data-testid="new-tab-landing">
      <section>
        <h2>{t('Open in this pane')}</h2>
        <div>
          <button type="button" data-testid="new-tab-card-images" onClick={() => show({kind:'files',images:true})}>
            <Image size={18}/><span>{t('Images')}</span>
          </button>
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
              <span>{kind === 'chat' ? t('Side chat') : kind === 'files' ? t('File') : kind === 'browser' ? t('Web page') : kind === 'terminal' ? t('Terminal') : card.title}</span>
            </button>
          ))}
        </div>
        <form onSubmit={e => { e.preventDefault(); if(address.trim()) show({kind:'browser',startUrl:address.trim()}) }}>
          <Globe size={16}/>
          <input aria-label={t('Search or enter an address')} placeholder={t('Search or enter an address')}
            value={address} onChange={e=>setAddress(e.target.value)} spellCheck={false}/>
          <button type="submit" disabled={!address.trim()} title={t('Open browser')}><ArrowUpRight size={16}/></button>
        </form>
      </section>
    </div>
  )
}
