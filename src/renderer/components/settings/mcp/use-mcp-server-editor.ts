import { desktopApi, getDesktopApi } from '@renderer/api'
import type {
  McpDiscovery,
  McpSavedServer,
  McpSecretHeader,
  McpServer
} from '@shared/ipc/schemas/mcp'
import type { SecretEntry } from '@shared/ipc/schemas/secrets'
import * as React from 'react'

import { cleanIpcMessage } from '../ipc-error'
import { isUnchangedMcpTool } from './mcp-helpers'
import { useMcpDiscovery } from './use-mcp-discovery'
import {
  MAX_MCP_ALLOWED_TOOLS,
  validateMcpServer,
  validatePlainEnv,
  validatePlainHeaders,
  validateSecretEnv,
  validateSecretHeader
} from './mcp-validation'

function useMcpServerEditor({
  initial,
  onClose,
  otherServersToolCount
}: {
  initial: McpSavedServer
  onClose: (servers?: McpSavedServer[]) => void
  otherServersToolCount: number
}) {
  const [draft, setDraft] = React.useState<McpServer>(initial)
  const [catalog, setCatalog] = React.useState<McpDiscovery | undefined>(initial.discovery)
  const [busy, setBusy] = React.useState<'discover' | 'save'>()
  const [error, setError] = React.useState('')
  const { discover, cancelDiscovery } = useMcpDiscovery(
    (pending) => setBusy(pending ? 'discover' : undefined),
    setError
  )
  const [query, setQuery] = React.useState('')
  const [readOnlyFilter, setReadOnlyFilter] = React.useState(false)
  const [secrets, setSecrets] = React.useState<SecretEntry[]>([])
  const [plainFieldKey, setPlainFieldKey] = React.useState('')
  const [plainFieldValue, setPlainFieldValue] = React.useState('')
  const [plainBindingError, setPlainBindingError] = React.useState('')
  const [secretFieldKey, setSecretFieldKey] = React.useState('')
  const [secretPrefix, setSecretPrefix] = React.useState<McpSecretHeader['prefix']>('Bearer ')
  const [selectedSecretId, setSelectedSecretId] = React.useState('')
  const [secretBindingError, setSecretBindingError] = React.useState('')

  React.useEffect(() => {
    let active = true
    const manageSecrets = getDesktopApi()?.secrets?.manage
    if (!manageSecrets) return
    void manageSecrets({ action: 'list' })
      .then((result) => {
        if (active) setSecrets(result.entries)
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [])

  const secretById = React.useMemo(
    () => new Map(secrets.map((entry) => [entry.id, entry.name])),
    [secrets]
  )

  const secretOptions = React.useMemo(
    () => [
      { value: '', label: secrets.length ? 'Choose a secret…' : 'No saved secrets' },
      ...secrets.map((entry) => ({ value: entry.id, label: entry.name }))
    ],
    [secrets]
  )

  const changeTarget = (next: McpServer): void => {
    setDraft({ ...next, allowedTools: [], enabled: false, catalogId: undefined })
    setCatalog(undefined)
    setQuery('')
    setReadOnlyFilter(false)
    setError('')
  }

  const switchTransport = (transport: 'http' | 'stdio'): void => {
    if (draft.transport === transport) return
    setPlainBindingError('')
    setSecretBindingError('')
    changeTarget(
      transport === 'http'
        ? {
            id: draft.id,
            name: draft.name,
            description: draft.description,
            enabled: false,
            allowedTools: [],
            timeoutMs: draft.timeoutMs,
            transport: 'http',
            url: ''
          }
        : {
            id: draft.id,
            name: draft.name,
            description: draft.description,
            enabled: false,
            allowedTools: [],
            timeoutMs: draft.timeoutMs,
            transport: 'stdio',
            command: '',
            args: []
          }
    )
  }

  const submit = async (action: 'discover' | 'save'): Promise<void> => {
    const cleanedDraft: McpServer = {
      ...draft,
      description: draft.description?.trim() || undefined
    }
    const parsed = validateMcpServer(cleanedDraft)
    if (!parsed.ok) {
      setError(!draft.name.trim() ? 'Enter a server name.' : parsed.error)
      return
    }
    try {
      if (action === 'save') {
        setBusy('save')
        setError('')
        onClose(await desktopApi.mcp.save(parsed.data))
        return
      }
      await discover(parsed.data, (found) => {
        const previousToolsByName = new Map((catalog?.tools ?? []).map((tool) => [tool.name, tool]))
        const foundToolsByName = new Map(found.tools.map((tool) => [tool.name, tool]))
        const preservedTools = parsed.data.allowedTools.filter((name) => {
          const previousTool = previousToolsByName.get(name)
          const nextTool = foundToolsByName.get(name)
          return Boolean(previousTool && nextTool && isUnchangedMcpTool(previousTool, nextTool))
        })
        setQuery('')
        setReadOnlyFilter(false)
        setCatalog(found)
        setDraft({
          ...parsed.data,
          catalogId: found.catalogId,
          allowedTools: preservedTools,
          enabled: parsed.data.enabled && preservedTools.length > 0
        })
      })
    } catch (cause) {
      if (action === 'discover') {
        setCatalog(undefined)
        setDraft({ ...draft, allowedTools: [], enabled: false, catalogId: undefined })
        setError(
          cleanIpcMessage(
            cause,
            'Could not discover tools. Check the address, server availability and MCP support, then try again.'
          )
        )
      } else {
        setError(
          cleanIpcMessage(
            cause,
            `Could not confirm the saved server. Check the limit of ${MAX_MCP_ALLOWED_TOOLS.toLocaleString()} selected tools across all servers and rediscover tools before retrying.`
          )
        )
      }
    } finally {
      if (action === 'save') setBusy(undefined)
    }
  }

  const addPlainBinding = (): void => {
    const key = plainFieldKey.trim()
    const value = plainFieldValue.trim()
    if (draft.transport === 'http') {
      const parsed = validatePlainHeaders({ ...draft.headers, [key]: value })
      if (!parsed.ok) {
        setPlainBindingError(parsed.error)
        return
      }
      setPlainBindingError('')
      setPlainFieldKey('')
      setPlainFieldValue('')
      changeTarget({ ...draft, headers: parsed.data })
      return
    }

    const parsed = validatePlainEnv({ ...draft.env, [key]: value })
    if (!parsed.ok) {
      setPlainBindingError(parsed.error)
      return
    }
    setPlainBindingError('')
    setPlainFieldKey('')
    setPlainFieldValue('')
    changeTarget({ ...draft, env: parsed.data })
  }

  const removePlainBinding = (key: string): void => {
    if (draft.transport === 'http') {
      const next = { ...draft.headers }
      delete next[key]
      changeTarget({ ...draft, headers: Object.keys(next).length ? next : undefined })
    } else {
      const next = { ...draft.env }
      delete next[key]
      changeTarget({ ...draft, env: Object.keys(next).length ? next : undefined })
    }
  }

  const addSecretBinding = (): void => {
    if (draft.transport === 'http') {
      const parsed = validateSecretHeader({
        name: secretFieldKey.trim(),
        secretId: selectedSecretId,
        prefix: secretPrefix
      })
      if (!parsed.ok) {
        setSecretBindingError(parsed.error)
        return
      }
      const current = draft.secretHeaders ?? []
      if (current.some((item) => item.name.toLowerCase() === parsed.data.name.toLowerCase())) {
        setSecretBindingError('This header name is already bound.')
        return
      }
      if (current.length >= 8) {
        setSecretBindingError('Up to 8 secret headers are supported per HTTP server.')
        return
      }
      setSecretBindingError('')
      setSecretFieldKey('')
      setSelectedSecretId('')
      changeTarget({ ...draft, secretHeaders: [...current, parsed.data] })
      return
    }

    const parsed = validateSecretEnv({
      envVar: secretFieldKey.trim(),
      secretId: selectedSecretId
    })
    if (!parsed.ok) {
      setSecretBindingError(parsed.error)
      return
    }
    const current = draft.secretEnv ?? []
    if (current.some((item) => item.envVar === parsed.data.envVar)) {
      setSecretBindingError('This environment variable is already bound.')
      return
    }
    if (current.length >= 16) {
      setSecretBindingError('Up to 16 secret environment variables are supported.')
      return
    }
    setSecretBindingError('')
    setSecretFieldKey('')
    setSelectedSecretId('')
    changeTarget({ ...draft, secretEnv: [...current, parsed.data] })
  }

  const removeSecretHeader = (name: string): void => {
    if (draft.transport !== 'http') return
    const next = (draft.secretHeaders ?? []).filter((entry) => entry.name !== name)
    changeTarget({ ...draft, secretHeaders: next.length ? next : undefined })
  }

  const removeSecretEnv = (envVar: string): void => {
    if (draft.transport !== 'stdio') return
    const next = (draft.secretEnv ?? []).filter((entry) => entry.envVar !== envVar)
    changeTarget({ ...draft, secretEnv: next.length ? next : undefined })
  }

  const plainBindingsEntries =
    draft.transport === 'http'
      ? Object.entries(draft.headers ?? {})
      : Object.entries(draft.env ?? {})
  const secretBindingsCount =
    draft.transport === 'http' ? (draft.secretHeaders?.length ?? 0) : (draft.secretEnv?.length ?? 0)
  const editorAdvancedCount =
    (draft.timeoutMs !== undefined ? 1 : 0) + plainBindingsEntries.length + secretBindingsCount

  const resetAdvanced = (): void => {
    setPlainBindingError('')
    setSecretBindingError('')
    const hasTargetBindings = plainBindingsEntries.length > 0 || secretBindingsCount > 0
    if (draft.transport === 'http') {
      const next: McpServer = {
        ...draft,
        timeoutMs: undefined,
        headers: undefined,
        secretHeaders: undefined
      }
      if (hasTargetBindings) changeTarget(next)
      else setDraft(next)
    } else {
      const next: McpServer = {
        ...draft,
        timeoutMs: undefined,
        env: undefined,
        secretEnv: undefined
      }
      if (hasTargetBindings) changeTarget(next)
      else setDraft(next)
    }
  }

  const hasReadOnlyAnnotations = Boolean(
    catalog?.tools.some((tool) => tool.annotations?.readOnlyHint)
  )
  const filteredTools =
    catalog?.tools.filter((tool) => {
      if (readOnlyFilter && !tool.annotations?.readOnlyHint) return false
      return `${tool.name} ${tool.description}`.toLowerCase().includes(query.trim().toLowerCase())
    }) ?? []
  const totalSelectedTools = otherServersToolCount + draft.allowedTools.length
  const remainingQuota = Math.max(0, MAX_MCP_ALLOWED_TOOLS - otherServersToolCount)

  const selectAllFiltered = (): void => {
    if (!filteredTools.length) return
    const nextAllowed = [...draft.allowedTools]
    for (const tool of filteredTools) {
      if (nextAllowed.length >= remainingQuota) break
      if (!nextAllowed.includes(tool.name)) nextAllowed.push(tool.name)
    }
    setDraft({ ...draft, allowedTools: nextAllowed })
  }

  const clearAllTools = (): void => {
    setDraft({ ...draft, allowedTools: [], enabled: false })
  }

  const toggleTool = (toolName: string, isChecked: boolean): void => {
    const allowedTools = isChecked
      ? [...draft.allowedTools, toolName]
      : draft.allowedTools.filter((name) => name !== toolName)
    setDraft({
      ...draft,
      allowedTools,
      enabled: draft.enabled && allowedTools.length > 0
    })
  }

  const canSelectMore =
    filteredTools.some((tool) => !draft.allowedTools.includes(tool.name)) &&
    draft.allowedTools.length < remainingQuota

  return {
    draft,
    setDraft,
    changeTarget,
    switchTransport,
    catalog,
    busy,
    error,
    query,
    setQuery,
    readOnlyFilter,
    toggleReadOnlyFilter: () => setReadOnlyFilter((current) => !current),
    secrets,
    secretById,
    secretOptions,
    plainBindingsEntries,
    plainFieldKey,
    setPlainFieldKey: (value: string) => {
      setPlainBindingError('')
      setPlainFieldKey(value)
    },
    plainFieldValue,
    setPlainFieldValue: (value: string) => {
      setPlainBindingError('')
      setPlainFieldValue(value)
    },
    plainBindingError,
    secretFieldKey,
    setSecretFieldKey: (value: string) => {
      setSecretBindingError('')
      setSecretFieldKey(value)
    },
    secretPrefix,
    setSecretPrefix,
    selectedSecretId,
    setSelectedSecretId: (value: string) => {
      setSecretBindingError('')
      setSelectedSecretId(value)
    },
    secretBindingError,
    handleSecretCreated: (created: SecretEntry, allEntries: SecretEntry[]) => {
      setSecrets(allEntries)
      setSelectedSecretId(created.id)
      setSecretBindingError('')
    },
    editorAdvancedCount,
    hasReadOnlyAnnotations,
    filteredTools,
    totalSelectedTools,
    canSelectMore,
    submit,
    cancelDiscovery,
    addPlainBinding,
    removePlainBinding,
    addSecretBinding,
    removeSecretHeader,
    removeSecretEnv,
    resetAdvanced,
    selectAllFiltered,
    clearAllTools,
    toggleTool
  }
}

export { useMcpServerEditor }
