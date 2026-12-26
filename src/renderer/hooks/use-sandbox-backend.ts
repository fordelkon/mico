import type { OsSandboxBackend } from '@mico/protocol'
import { getDesktopApi } from '@renderer/api'
import * as React from 'react'

/** Host capability, independent of the current chat's permissions. */
export function useSandboxBackend(): OsSandboxBackend | undefined {
  const [detected, setDetected] = React.useState<OsSandboxBackend>()
  React.useEffect(() => {
    let active = true
    void getDesktopApi()
      ?.systemSettings?.manage({ action: 'about' })
      .then(
        (result) => {
          if (active && result.kind === 'about') setDetected(result.bashSandbox)
        },
        () => {
          // Leave isolation unconfirmed when host diagnostics are unavailable.
        }
      )
    return () => {
      active = false
    }
  }, [])
  return detected
}
