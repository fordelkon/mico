import { desktopApi } from '@renderer/api'
import type { SecretEntry, SecretRequest, SecretView } from '@shared/ipc/schemas/secrets'
import * as React from 'react'

import { cleanIpcMessage } from '../ipc-error'

type SecretEditorState = { mode: 'add' } | { mode: 'edit'; entry: SecretEntry }

function useSecretsSettings() {
  const [view, setView] = React.useState<SecretView>()
  const [busy, setBusy] = React.useState(true)
  const [error, setError] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const [query, setQuery] = React.useState('')
  const [showAllSecrets, setShowAllSecrets] = React.useState(false)
  const [editor, setEditor] = React.useState<SecretEditorState | null>(null)
  const [dialogError, setDialogError] = React.useState('')
  const [removing, setRemoving] = React.useState<SecretEntry | null>(null)
  const [revision, reload] = React.useReducer((value: number) => value + 1, 0)

  React.useEffect(() => {
    let active = true
    void desktopApi.secrets
      .manage({ action: 'list' })
      .then(
        (result) => {
          if (active) setView(result)
        },
        (reason) => {
          if (active) {
            setError(cleanIpcMessage(reason, 'Could not load secrets. Refresh to try again.'))
          }
        }
      )
      .finally(() => {
        if (active) setBusy(false)
      })
    return () => {
      active = false
    }
  }, [revision])

  const refresh = React.useCallback((): void => {
    setBusy(true)
    setError('')
    setNotice('')
    reload()
  }, [])

  const runMutation = React.useCallback(
    async (
      request: SecretRequest,
      successNotice: string,
      target: 'page' | 'dialog'
    ): Promise<boolean> => {
      setBusy(true)
      setNotice('')
      if (target === 'dialog') {
        setDialogError('')
      } else {
        setError('')
      }
      try {
        const next = await desktopApi.secrets.manage(request)
        setView(next)
        setNotice(successNotice)
        return true
      } catch (reason) {
        const message = cleanIpcMessage(
          reason,
          'Could not update secrets. Check keychain access and try again.'
        )
        if (target === 'dialog') {
          setDialogError(message)
        } else {
          setError(message)
        }
        return false
      } finally {
        setBusy(false)
      }
    },
    []
  )

  const openAddDialog = React.useCallback((): void => {
    setDialogError('')
    setEditor({ mode: 'add' })
  }, [])

  const openEditDialog = React.useCallback((entry: SecretEntry): void => {
    setDialogError('')
    setEditor({ mode: 'edit', entry })
  }, [])

  const closeEditor = React.useCallback((): void => {
    setDialogError('')
    setEditor(null)
  }, [])

  const handleSave = React.useCallback(
    async (request: Extract<SecretRequest, { action: 'save' }>): Promise<void> => {
      const ok = await runMutation(
        request,
        request.id ? `Updated secret “${request.name}”.` : `Saved secret “${request.name}”.`,
        'dialog'
      )
      if (ok) {
        setEditor(null)
        setDialogError('')
      }
    },
    [runMutation]
  )

  const handleRemove = React.useCallback(
    async (entry: SecretEntry): Promise<void> => {
      const ok = await runMutation(
        { action: 'remove', id: entry.id },
        `Removed secret “${entry.name}”.`,
        'page'
      )
      if (ok) {
        setRemoving(null)
      }
    },
    [runMutation]
  )

  return {
    view,
    busy,
    error,
    notice,
    query,
    setQuery,
    showAllSecrets,
    toggleShowAllSecrets: () => setShowAllSecrets((prev) => !prev),
    editor,
    dialogError,
    removing,
    setRemoving,
    refresh,
    openAddDialog,
    openEditDialog,
    closeEditor,
    handleSave,
    handleRemove
  }
}

export { type SecretEditorState, useSecretsSettings }
