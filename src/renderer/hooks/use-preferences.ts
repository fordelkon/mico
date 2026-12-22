import type { Preferences } from '@shared/ipc/schemas/preferences'
import * as React from 'react'

const changes = new Set<(snapshot: Preferences) => void>()
let pending: Promise<Preferences> | undefined

function loadPreferences(): Promise<Preferences> {
  pending ??= window.api.preferences.get().finally(() => {
    pending = undefined
  })
  return pending
}

function usePreferences<K extends keyof Preferences>(section: K) {
  const [value, setValue] = React.useState<Preferences[K]>()
  const [error, setError] = React.useState<string>()
  const [saving, setSaving] = React.useState(false)
  const [reloadCount, setReloadCount] = React.useState(0)
  const busy = React.useRef(false)

  const reload = React.useCallback(() => {
    setError(undefined)
    setReloadCount((count) => count + 1)
  }, [])

  React.useEffect(() => {
    let active = true
    const receive = (snapshot: Preferences): void => {
      active = false
      setValue(snapshot[section])
      setError(undefined)
    }
    changes.add(receive)
    if (!window.api?.preferences) {
      queueMicrotask(() => {
        if (active) setError('Settings are unavailable. Restart Mico and try again.')
      })
    } else {
      void loadPreferences().then(
        (snapshot) => {
          if (active) setValue(snapshot[section])
        },
        () => {
          if (active) setError('Could not load settings. Try again.')
        }
      )
    }
    return () => {
      active = false
      changes.delete(receive)
    }
  }, [section, reloadCount])

  const update = React.useCallback(
    async (next: Preferences[K]): Promise<boolean> => {
      if (busy.current) return false
      busy.current = true
      setSaving(true)
      setError(undefined)
      try {
        const snapshot = await window.api.preferences.update({ [section]: next })
        for (const receive of changes) receive(snapshot)
        return true
      } catch {
        setError('Could not save settings. Review your changes and try again.')
        return false
      } finally {
        busy.current = false
        setSaving(false)
      }
    },
    [section]
  )

  return { value, saving, error, update, reload }
}

export { usePreferences }
