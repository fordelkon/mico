import * as React from 'react'

import type { SettingsDeepHit } from './settings-catalog'

const SettingsSearchTarget = React.createContext<SettingsDeepHit | null>(null)

/** Apply each navigation request once. A manual tab or disclosure change then takes precedence. */
function useSettingsSearchState<T extends boolean | string>(
  initial: T,
  resolve: (id: SettingsDeepHit['id']) => T | undefined
): [T, React.Dispatch<React.SetStateAction<T>>] {
  const target = React.useContext(SettingsSearchTarget)
  const requested = target ? resolve(target.id) : undefined
  const [value, setValue] = React.useState<T>(requested ?? initial)
  const request = requested === undefined ? null : target
  const [previous, setPrevious] = React.useState(request)
  if (previous !== request) {
    setPrevious(request)
    if (requested !== undefined) setValue(requested)
  }
  return [value, setValue]
}

export { SettingsSearchTarget, useSettingsSearchState }
