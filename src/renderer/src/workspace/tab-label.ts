import { useCallback, useEffect } from 'react'
import { create } from 'zustand'

// Display metadata only. Never persist a browser's navigated address or title.
export const useTabLabels = create<Record<string, string | undefined>>(() => ({}))
export function useTabLabel(tabId?: string) {
  const update = useCallback(
    (label?: string) => {
      if (tabId) useTabLabels.setState({ [tabId]: label })
    },
    [tabId]
  )
  useEffect(
    () => () => {
      if (!tabId) return
      const next = { ...useTabLabels.getState() }
      delete next[tabId]
      useTabLabels.setState(next, true)
    },
    [tabId]
  )
  return update
}
