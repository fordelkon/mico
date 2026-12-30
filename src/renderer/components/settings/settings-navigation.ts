import * as React from 'react'

import type { SettingsDeepHit, SettingsPage } from './settings-catalog'

type NavigateSettings = (page: SettingsPage, hit?: SettingsDeepHit) => void
const SettingsNavigationContext = React.createContext<NavigateSettings | undefined>(undefined)

function useSettingsNavigation(): NavigateSettings | undefined {
  return React.useContext(SettingsNavigationContext)
}

export { type NavigateSettings, SettingsNavigationContext, useSettingsNavigation }
