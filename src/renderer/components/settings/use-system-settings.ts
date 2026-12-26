import { desktopApi } from '@renderer/api'
import type {
  SystemSettingsRequest,
  SystemSettingsResult,
  UsagePeriod
} from '@shared/ipc/schemas/system-settings'
import * as React from 'react'

type Page = Exclude<SystemSettingsResult['kind'], 'action'>

function useSystemSettings(page: Page, period: UsagePeriod = '30') {
  const [data, setData] = React.useState<SystemSettingsResult>()
  const [busy, setBusy] = React.useState(true)
  const [error, setError] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const [revision, refresh] = React.useReducer((value: number) => value + 1, 0)
  const requestKey = page === 'usage' ? `${page}:${period}` : page
  const [prevKey, setPrevKey] = React.useState(requestKey)
  if (prevKey !== requestKey) {
    setPrevKey(requestKey)
    setBusy(true)
    setError('')
    setNotice('')
  }

  React.useEffect(() => {
    let active = true
    const request: SystemSettingsRequest =
      page === 'usage' ? { action: 'usage', period } : { action: page }
    void desktopApi.systemSettings
      .manage(request)
      .then(
        (result) => {
          if (active) {
            setData(result)
            setError('')
          }
        },
        () => {
          if (active) setError('Could not load this page. Refresh to try again.')
        }
      )
      .finally(() => {
        if (active) setBusy(false)
      })
    return () => {
      active = false
    }
  }, [page, period, revision])

  function reload(): void {
    setBusy(true)
    setError('')
    setNotice('')
    refresh()
  }

  async function run(request: SystemSettingsRequest, success: string): Promise<void> {
    setBusy(true)
    setError('')
    setNotice('')
    let refreshing = false
    try {
      const result = await desktopApi.systemSettings.manage(request)
      if (result.kind === 'action') {
        if (!result.completed) {
          if (request.action === 'open-folder')
            setError('Could not open the data folder. Check your file manager and try again.')
          return
        }
      } else setData(result)
      setNotice(success)
      if (request.action === 'clear-cache') {
        refreshing = true
        refresh()
      }
    } catch {
      setError(
        request.action.startsWith('export-')
          ? 'Could not export the file. Choose a new file name in a writable folder.'
          : 'Could not complete this action. Check your settings and try again.'
      )
    } finally {
      if (!refreshing) setBusy(false)
    }
  }
  return { data, busy, error, notice, reload, run }
}

export { useSystemSettings }
