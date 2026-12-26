import { desktopApi, getDesktopApi } from '@renderer/api'
import type {
  McpAvailableRuntimes,
  McpDiscovery,
  McpMarketplaceServer,
  McpRuntimeName,
  McpSavedServer,
  McpServer
} from '@shared/ipc/schemas/mcp'
import type { SecretEntry } from '@shared/ipc/schemas/secrets'
import * as React from 'react'

import { cleanIpcMessage } from '../ipc-error'
import { useMcpDiscovery } from './use-mcp-discovery'
import { buildMcpServerDraftFromMethod, initialParamValuesForMethod } from './mcp-install-draft'
import { isMcpRuntimeName, MAX_MCP_ALLOWED_TOOLS, validateMcpServer } from './mcp-validation'

function useMcpInstallForm({
  server,
  availableRuntimes,
  otherServersToolCount,
  onBusyChange,
  onClose,
  onInstalled,
  onCustomize
}: {
  server: McpMarketplaceServer
  availableRuntimes: McpAvailableRuntimes
  otherServersToolCount: number
  onBusyChange: (busy: boolean) => void
  onClose: () => void
  onInstalled: (servers: McpSavedServer[]) => void
  onCustomize: (draft: McpServer, discovery?: McpDiscovery) => void
}) {
  const [step, setStep] = React.useState<'configure' | 'review'>('configure')
  const [methodId, setMethodId] = React.useState(() => server.installations[0]?.id ?? '')
  const [paramValues, setParamValues] = React.useState<Record<string, string>>(() =>
    initialParamValuesForMethod(server.installations[0])
  )
  const [secretIds, setSecretIds] = React.useState<Record<string, string>>({})
  const [secrets, setSecrets] = React.useState<SecretEntry[]>([])
  const [draft, setDraft] = React.useState<McpServer | null>(null)
  const [discovery, setDiscovery] = React.useState<McpDiscovery | null>(null)
  const [selectedTools, setSelectedTools] = React.useState<string[]>([])
  const [toolQuery, setToolQuery] = React.useState('')
  const [readOnlyOnly, setReadOnlyOnly] = React.useState(false)
  const [busy, setBusy] = React.useState<'discover' | 'save' | null>(null)
  const [error, setError] = React.useState('')
  const draftIdRef = React.useRef<string>(crypto.randomUUID())

  const updateBusy = React.useCallback(
    (next: 'discover' | 'save' | null): void => {
      setBusy(next)
      onBusyChange(next !== null)
    },
    [onBusyChange]
  )

  React.useEffect(() => {
    const manageSecrets = getDesktopApi()?.secrets?.manage
    if (!manageSecrets) return
    let active = true
    void manageSecrets({ action: 'list' })
      .then((view) => {
        if (active) setSecrets(view.entries)
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [])

  const activeMethod =
    server.installations.find((method) => method.id === methodId) ?? server.installations[0]

  const switchMethod = (nextMethodId: string): void => {
    const next = server.installations.find((item) => item.id === nextMethodId)
    setMethodId(nextMethodId)
    setParamValues(initialParamValuesForMethod(next))
    setSecretIds({})
    setError('')
  }

  const requiredParams = React.useMemo(
    () => (activeMethod?.parameters ?? []).filter((param) => param.required),
    [activeMethod]
  )
  const optionalParams = React.useMemo(
    () => (activeMethod?.parameters ?? []).filter((param) => !param.required),
    [activeMethod]
  )

  const requiredFilled = React.useMemo(() => {
    for (const param of requiredParams) {
      if (param.secret || param.kind === 'secret') {
        if (!secretIds[param.key]) return false
      } else {
        const val = paramValues[param.key] ?? param.defaultValue ?? ''
        if (!val.trim()) return false
      }
    }
    return Boolean(activeMethod)
  }, [activeMethod, paramValues, requiredParams, secretIds])

  const missingRuntimePrereqs = React.useMemo(() => {
    if (!activeMethod) return []
    const missing: McpRuntimeName[] = []
    for (const prereq of activeMethod.prerequisites) {
      if (isMcpRuntimeName(prereq) && !availableRuntimes[prereq]) {
        missing.push(prereq)
      }
    }
    return missing
  }, [activeMethod, availableRuntimes])

  const { discover, cancelDiscovery } = useMcpDiscovery(
    (pending) => updateBusy(pending ? 'discover' : null),
    setError
  )

  const handleDiscover = async (): Promise<void> => {
    if (!activeMethod) return
    const built = buildMcpServerDraftFromMethod(
      server,
      activeMethod,
      paramValues,
      secretIds,
      draftIdRef.current
    )
    if (!built.ok) {
      setError(built.error)
      return
    }
    try {
      await discover(built.server, (found) => {
        setDraft({ ...built.server, catalogId: found.catalogId })
        setDiscovery(found)
        setSelectedTools([])
        setToolQuery('')
        setReadOnlyOnly(false)
        setStep('review')
      })
    } catch (cause) {
      setError(
        cleanIpcMessage(
          cause,
          'Could not discover tools. Verify the configuration, credentials, and runtime prerequisites.'
        )
      )
    }
  }

  const handleInstall = async (): Promise<void> => {
    if (!draft || !discovery) return
    const finalCandidate: McpServer = {
      ...draft,
      catalogId: discovery.catalogId,
      allowedTools: selectedTools,
      enabled: selectedTools.length > 0
    }
    const parsed = validateMcpServer(finalCandidate)
    if (!parsed.ok) {
      setError(parsed.error)
      return
    }
    updateBusy('save')
    setError('')
    try {
      const updated = await desktopApi.mcp.save(parsed.data)
      onClose()
      onInstalled(updated)
    } catch (cause) {
      setError(cleanIpcMessage(cause, 'Could not save the MCP server.'))
    } finally {
      updateBusy(null)
    }
  }

  const handleCustomize = (): void => {
    if (!activeMethod) return
    if (step === 'review' && draft && discovery) {
      onClose()
      onCustomize(
        {
          ...draft,
          catalogId: discovery.catalogId,
          allowedTools: selectedTools,
          enabled: selectedTools.length > 0
        },
        discovery
      )
      return
    }
    const built = buildMcpServerDraftFromMethod(
      server,
      activeMethod,
      paramValues,
      secretIds,
      draftIdRef.current
    )
    if (built.ok) {
      onClose()
      onCustomize(built.server)
      return
    }
    const fallbackDraft: McpServer =
      activeMethod.transport === 'http'
        ? {
            id: draftIdRef.current,
            name: server.name.slice(0, 64),
            description: server.description.slice(0, 256),
            enabled: false,
            allowedTools: [],
            transport: 'http',
            url: activeMethod.url ?? ''
          }
        : {
            id: draftIdRef.current,
            name: server.name.slice(0, 64),
            description: server.description.slice(0, 256),
            enabled: false,
            allowedTools: [],
            transport: 'stdio',
            command: activeMethod.command ?? '',
            args: activeMethod.args ?? []
          }
    onClose()
    onCustomize(fallbackDraft)
  }

  const remainingQuota = Math.max(0, MAX_MCP_ALLOWED_TOOLS - otherServersToolCount)
  const hasReadOnlyTools = Boolean(discovery?.tools.some((tool) => tool.annotations?.readOnlyHint))
  const filteredTools = React.useMemo(() => {
    if (!discovery) return []
    const q = toolQuery.trim().toLowerCase()
    return discovery.tools.filter((tool) => {
      if (readOnlyOnly && !tool.annotations?.readOnlyHint) return false
      if (!q) return true
      return `${tool.name} ${tool.description}`.toLowerCase().includes(q)
    })
  }, [discovery, readOnlyOnly, toolQuery])

  const canSelectMore =
    filteredTools.some((tool) => !selectedTools.includes(tool.name)) &&
    selectedTools.length < remainingQuota

  const selectAllFiltered = (): void => {
    const next = [...selectedTools]
    for (const tool of filteredTools) {
      if (next.length >= remainingQuota) break
      if (!next.includes(tool.name)) next.push(tool.name)
    }
    setSelectedTools(next)
  }

  const toggleToolSelection = (toolName: string, isChecked: boolean): void => {
    setSelectedTools((prev) =>
      isChecked
        ? prev.includes(toolName)
          ? prev
          : [...prev, toolName]
        : prev.filter((name) => name !== toolName)
    )
  }

  const methodOptions = React.useMemo(
    () => server.installations.map((item) => ({ value: item.id, label: item.name })),
    [server.installations]
  )

  return {
    step,
    setStep,
    activeMethod,
    methodOptions,
    switchMethod,
    requiredParams,
    optionalParams,
    requiredFilled,
    missingRuntimePrereqs,
    paramValues,
    setParamValue: (key: string, nextVal: string) => {
      setError('')
      setParamValues((prev) => ({ ...prev, [key]: nextVal }))
    },
    secretIds,
    setSecretId: (key: string, nextId: string) => {
      setError('')
      setSecretIds((prev) => ({ ...prev, [key]: nextId }))
    },
    secrets,
    handleSecretCreated: (key: string, created: SecretEntry, allEntries: SecretEntry[]) => {
      setSecrets(allEntries)
      setSecretIds((prev) => ({ ...prev, [key]: created.id }))
    },
    discovery,
    selectedTools,
    clearSelectedTools: () => setSelectedTools([]),
    toggleToolSelection,
    toolQuery,
    setToolQuery,
    readOnlyOnly,
    toggleReadOnlyOnly: () => setReadOnlyOnly((prev) => !prev),
    filteredTools,
    hasReadOnlyTools,
    remainingQuota,
    canSelectMore,
    selectAllFiltered,
    busy,
    error,
    clearError: () => setError(''),
    handleDiscover,
    cancelDiscovery,
    handleInstall,
    handleCustomize
  }
}

export { useMcpInstallForm }
