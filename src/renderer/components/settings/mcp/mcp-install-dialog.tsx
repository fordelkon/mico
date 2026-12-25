import {
  Badge,
  Button,
  Checkbox,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldLabel,
  Input,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  RadioSelect,
  Spinner
} from '@mico/ui'
import {
  MAX_MCP_ALLOWED_TOOLS,
  type McpAvailableRuntimes,
  type McpDiscovery,
  type McpMarketplaceMethod,
  type McpMarketplaceParam,
  type McpMarketplaceServer,
  type McpRuntimeName,
  McpRuntimeNameSchema,
  type McpSavedServer,
  type McpSecretEnv,
  type McpSecretHeader,
  type McpServer,
  McpServerSchema,
  type McpToolAnnotations,
  type McpToolInputSummary
} from '@shared/ipc/schemas/mcp'
import { type SecretEntry, SecretNameSchema, SecretValueSchema } from '@shared/ipc/schemas/secrets'
import {
  AlertTriangleIcon,
  ArrowLeftIcon,
  CheckCircle2Icon,
  ChevronRightIcon,
  DownloadIcon,
  ExternalLinkIcon,
  EyeIcon,
  EyeOffIcon,
  KeyRoundIcon,
  PlusIcon,
  SearchIcon,
  ServerIcon,
  SlidersHorizontalIcon,
  XIcon
} from 'lucide-react'
import * as React from 'react'

import { cleanIpcMessage } from '../ipc-error'
import { SettingsSegmentedControl } from '../settings-controls'
import { SettingsAlert } from '../settings-shell'

function isSafeExternalUrl(raw?: string): boolean {
  if (!raw) return false
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

function ToolAnnotationBadges({
  annotations
}: {
  annotations?: McpToolAnnotations
}): React.JSX.Element | null {
  if (!annotations) return null
  const badges: React.JSX.Element[] = []
  if (annotations.readOnlyHint) {
    badges.push(
      <Badge ink={false} key="read-only" size="sm" variant="success">
        Read-only
      </Badge>
    )
  }
  if (annotations.destructiveHint) {
    badges.push(
      <Badge ink={false} key="destructive" size="sm" variant="destructive">
        Destructive
      </Badge>
    )
  }
  if (annotations.idempotentHint) {
    badges.push(
      <Badge ink={false} key="idempotent" size="sm" variant="secondary">
        Idempotent
      </Badge>
    )
  }
  if (annotations.openWorldHint) {
    badges.push(
      <Badge ink={false} key="open-world" size="sm" variant="outline">
        Open world
      </Badge>
    )
  }
  if (badges.length === 0) return null
  return <>{badges}</>
}

function ToolInputSummaryDisclosure({
  inputSummary
}: {
  inputSummary?: McpToolInputSummary
}): React.JSX.Element | null {
  if (!inputSummary || inputSummary.properties.length === 0) return null

  return (
    <Collapsible className="mt-1.5">
      <CollapsibleTrigger
        className="group/param-trigger inline-flex cursor-pointer items-center gap-1 rounded-md border border-border-hairline bg-surface-well px-1.5 py-0.5 text-[11px] font-medium text-text-secondary transition-colors hover:bg-surface-hover hover:text-text-primary focus-visible:outline-2 focus-visible:outline-ring"
        type="button"
      >
        <ChevronRightIcon
          aria-hidden="true"
          className="size-3 transition-transform group-data-[state=open]/param-trigger:rotate-90 motion-reduce:transition-none"
        />
        Parameters ({inputSummary.properties.length})
      </CollapsibleTrigger>
      <CollapsibleContent ink={false}>
        <ul className="mt-1.5 space-y-1 rounded-lg border border-border-hairline bg-surface-well/65 px-2.5 py-2 text-xs">
          {inputSummary.properties.map((prop) => (
            <li className="space-y-0.5 wrap-anywhere" key={prop.name}>
              <div className="flex flex-wrap items-center gap-1.5">
                <code className="font-mono text-[11px] font-medium text-text-primary">
                  {prop.name}
                  {prop.required ? <span className="text-danger">*</span> : null}
                </code>
                <span className="font-mono text-[11px] text-text-tertiary">{prop.type}</span>
              </div>
              {prop.description ? (
                <p className="text-[11px] leading-snug text-text-secondary">{prop.description}</p>
              ) : null}
            </li>
          ))}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  )
}

function InlineSecretCreator({
  defaultName = '',
  description = '',
  existingSecrets,
  disabled = false,
  onCreated
}: {
  defaultName?: string
  description?: string
  existingSecrets: readonly SecretEntry[]
  disabled?: boolean
  onCreated: (created: SecretEntry, allEntries: SecretEntry[]) => void
}): React.JSX.Element {
  const [open, setOpen] = React.useState(false)
  const [name, setName] = React.useState(defaultName)
  const [value, setValue] = React.useState('')
  const [visible, setVisible] = React.useState(false)
  const [saving, setSaving] = React.useState(false)
  const [error, setError] = React.useState('')
  const nameInputId = React.useId()
  const valueInputId = React.useId()

  const canCreate = Boolean(window.api?.secrets?.manage)

  const handleSave = async (): Promise<void> => {
    if (!window.api?.secrets?.manage) {
      setError('Secrets vault is unavailable.')
      return
    }
    const parsedName = SecretNameSchema.safeParse(name)
    if (!parsedName.success) {
      setError(parsedName.error.issues[0]?.message ?? 'Enter a valid secret name.')
      return
    }
    const duplicate = existingSecrets.find(
      (entry) => entry.name.toLowerCase() === parsedName.data.toLowerCase()
    )
    if (duplicate) {
      setError(`A secret named “${parsedName.data}” already exists.`)
      return
    }
    const parsedValue = SecretValueSchema.safeParse(value)
    if (!parsedValue.success) {
      setError(parsedValue.error.issues[0]?.message ?? 'Enter a secret value.')
      return
    }

    setSaving(true)
    setError('')
    try {
      const result = await window.api.secrets.manage({
        action: 'save',
        name: parsedName.data,
        description: description.trim().slice(0, 160),
        value: parsedValue.data
      })
      const created = result.entries.find(
        (entry) => entry.name.toLowerCase() === parsedName.data.toLowerCase()
      )
      if (!created) {
        setError('Secret saved, but could not be selected automatically.')
        return
      }
      setValue('')
      setVisible(false)
      setOpen(false)
      onCreated(created, result.entries)
    } catch (cause) {
      setError(cleanIpcMessage(cause, 'Could not save secret.'))
    } finally {
      setSaving(false)
    }
  }

  if (!canCreate) return <></>

  if (!open) {
    return (
      <Button
        disabled={disabled}
        ink={false}
        onClick={() => {
          setError('')
          setName(defaultName)
          setValue('')
          setOpen(true)
        }}
        size="xs"
        type="button"
        variant="outline"
      >
        <KeyRoundIcon aria-hidden="true" className="size-3" />
        New secret
      </Button>
    )
  }

  return (
    <div className="mt-2 space-y-2.5 rounded-lg border border-border-subtle bg-surface-well p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-text-primary">Save new secret to vault</span>
        <Button
          aria-label="Cancel new secret"
          disabled={saving}
          ink={false}
          onClick={() => {
            setOpen(false)
            setError('')
            setValue('')
          }}
          size="icon-xs"
          type="button"
          variant="ghost"
        >
          <XIcon aria-hidden="true" className="size-3" />
        </Button>
      </div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <Field className="gap-1">
          <FieldLabel className="text-xs" htmlFor={nameInputId}>
            Secret name
          </FieldLabel>
          <Input
            className="h-8 font-mono text-xs"
            disabled={saving}
            id={nameInputId}
            ink={false}
            maxLength={64}
            onChange={(event) => {
              setError('')
              setName(event.target.value)
            }}
            placeholder="GITHUB_TOKEN"
            value={name}
          />
        </Field>
        <Field className="gap-1">
          <FieldLabel className="text-xs" htmlFor={valueInputId}>
            Secret value
          </FieldLabel>
          <InputGroup
            className="h-8 border-border-subtle bg-surface-primary shadow-none"
            ink={false}
          >
            <InputGroupInput
              className="font-mono text-xs"
              disabled={saving}
              id={valueInputId}
              onChange={(event) => {
                setError('')
                setValue(event.target.value)
              }}
              placeholder="Paste token or API key"
              type={visible ? 'text' : 'password'}
              value={value}
            />
            <InputGroupAddon align="inline-end">
              <InputGroupButton
                aria-label={visible ? 'Hide secret value' : 'Show secret value'}
                onClick={() => setVisible((prev) => !prev)}
                size="icon-xs"
              >
                {visible ? (
                  <EyeOffIcon aria-hidden="true" className="size-3" />
                ) : (
                  <EyeIcon aria-hidden="true" className="size-3" />
                )}
              </InputGroupButton>
            </InputGroupAddon>
          </InputGroup>
        </Field>
      </div>
      {error ? (
        <p className="text-xs text-danger" role="alert">
          {error}
        </p>
      ) : null}
      <div className="flex items-center justify-end gap-1.5">
        <Button
          disabled={saving}
          ink={false}
          onClick={() => {
            setOpen(false)
            setError('')
            setValue('')
          }}
          size="xs"
          type="button"
          variant="ghost"
        >
          Cancel
        </Button>
        <Button
          disabled={saving || !name.trim() || !value}
          ink={false}
          onClick={() => void handleSave()}
          size="xs"
          type="button"
          variant="default"
        >
          {saving ? <Spinner /> : <PlusIcon aria-hidden="true" className="size-3" />}
          Save secret
        </Button>
      </div>
    </div>
  )
}

function substitutePlaceholders(
  template: string,
  values: Readonly<Record<string, string>>
): string {
  return template.replace(/\$\{([A-Za-z0-9_.-]+)\}/g, (_match, key: string) => values[key] ?? '')
}

type BuildDraftResult =
  { readonly ok: true; readonly server: McpServer } | { readonly ok: false; readonly error: string }

/** Builds and validates a Mico `McpServer` draft from a marketplace preset and parameter inputs. */
function buildMcpServerDraftFromMethod(
  preset: McpMarketplaceServer,
  method: McpMarketplaceMethod,
  paramValues: Readonly<Record<string, string>>,
  secretIds: Readonly<Record<string, string>>,
  serverId: string = crypto.randomUUID()
): BuildDraftResult {
  const effectiveValues: Record<string, string> = {}
  for (const param of method.parameters) {
    if (param.secret || param.kind === 'secret') continue
    const raw = paramValues[param.key]
    effectiveValues[param.key] = (raw !== undefined ? raw : (param.defaultValue ?? '')).trim()
  }

  const allowedTools: string[] = []
  const baseFields = {
    id: serverId,
    name: preset.name.trim().slice(0, 64),
    enabled: false,
    allowedTools
  }
  const description = preset.description.trim().slice(0, 256)

  if (method.transport === 'http') {
    const url = substitutePlaceholders(method.url ?? '', effectiveValues).trim()
    const secretHeaders: McpSecretHeader[] = []
    const secretHeaderNames = new Set<string>()
    const plainHeaders: Record<string, string> = {}

    for (const param of method.parameters) {
      if (!param.headerName) continue
      if (param.secret || param.kind === 'secret') {
        const secretId = secretIds[param.key]
        if (secretId) {
          secretHeaders.push({
            name: param.headerName,
            secretId,
            prefix: param.headerPrefix ?? ''
          })
          secretHeaderNames.add(param.headerName.toLowerCase())
        }
      } else {
        const val = effectiveValues[param.key]
        if (val) plainHeaders[param.headerName] = val
      }
    }

    if (method.headers) {
      for (const [key, rawValue] of Object.entries(method.headers)) {
        if (secretHeaderNames.has(key.toLowerCase())) continue
        const resolved = substitutePlaceholders(rawValue, effectiveValues).trim()
        if (resolved) plainHeaders[key] = resolved
      }
    }

    const candidate: McpServer = {
      ...baseFields,
      transport: 'http',
      url
    }
    if (description) candidate.description = description
    if (Object.keys(plainHeaders).length > 0) candidate.headers = plainHeaders
    if (secretHeaders.length > 0) candidate.secretHeaders = secretHeaders

    const parsed = McpServerSchema.safeParse(candidate)
    if (!parsed.success) {
      return {
        ok: false,
        error: parsed.error.issues[0]?.message ?? 'Invalid HTTP MCP server configuration.'
      }
    }
    return { ok: true, server: parsed.data }
  }

  const command = substitutePlaceholders(method.command ?? '', effectiveValues).trim()
  const builtArgs: string[] = []
  for (const rawArg of method.args ?? []) {
    const purePlaceholder = /^\$\{([A-Za-z0-9_.-]+)\}$/.exec(rawArg.trim())
    if (purePlaceholder) {
      const value = effectiveValues[purePlaceholder[1]] ?? ''
      if (!value) {
        // Drop a preceding paired CLI flag (e.g. `--repository` before empty `${REPO_PATH}`).
        const prev = builtArgs.at(-1)
        if (prev && prev.startsWith('-') && !prev.includes('=')) {
          builtArgs.pop()
        }
        continue
      }
      builtArgs.push(value)
      continue
    }
    const resolved = substitutePlaceholders(rawArg, effectiveValues)
    if (resolved.length > 0) builtArgs.push(resolved)
  }

  const secretEnv: McpSecretEnv[] = []
  const secretEnvNames = new Set<string>()
  const plainEnv: Record<string, string> = {}

  for (const param of method.parameters) {
    if (!param.envVar) continue
    if (param.secret || param.kind === 'secret') {
      const secretId = secretIds[param.key]
      if (secretId) {
        secretEnv.push({ envVar: param.envVar, secretId })
        secretEnvNames.add(param.envVar)
      }
    } else {
      const val = effectiveValues[param.key]
      if (val) plainEnv[param.envVar] = val
    }
  }

  if (method.env) {
    for (const [key, rawValue] of Object.entries(method.env)) {
      if (secretEnvNames.has(key)) continue
      const resolved = substitutePlaceholders(rawValue, effectiveValues).trim()
      if (resolved) plainEnv[key] = resolved
    }
  }

  const candidate: McpServer = {
    ...baseFields,
    transport: 'stdio',
    command,
    args: builtArgs
  }
  if (description) candidate.description = description
  if (Object.keys(plainEnv).length > 0) candidate.env = plainEnv
  if (secretEnv.length > 0) candidate.secretEnv = secretEnv

  const parsed = McpServerSchema.safeParse(candidate)
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? 'Invalid local MCP server configuration.'
    }
  }
  return { ok: true, server: parsed.data }
}

function ParameterRow({
  param,
  serverName,
  value,
  secretId,
  secrets,
  busy,
  onValueChange,
  onSecretChange,
  onSecretCreated
}: {
  param: McpMarketplaceParam
  serverName: string
  value: string
  secretId: string
  secrets: readonly SecretEntry[]
  busy: boolean
  onValueChange: (next: string) => void
  onSecretChange: (nextId: string) => void
  onSecretCreated: (created: SecretEntry, allEntries: SecretEntry[]) => void
}): React.JSX.Element {
  const inputId = React.useId()
  const isSecret = param.secret || param.kind === 'secret'

  const secretOptions = React.useMemo(
    () => [
      { value: '', label: secrets.length ? 'Choose a secret…' : 'No saved secrets' },
      ...secrets.map((entry) => ({ value: entry.id, label: entry.name }))
    ],
    [secrets]
  )

  return (
    <Field className="gap-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <FieldLabel className="text-xs font-medium text-text-primary" htmlFor={inputId}>
          {param.name}
          {param.required ? <span className="ml-0.5 text-danger">*</span> : null}
        </FieldLabel>
        {isSecret && (param.envVar || param.headerName) ? (
          <code className="font-mono text-[11px] text-text-tertiary">
            {param.envVar ??
              `${param.headerName}${param.headerPrefix ? ` (${param.headerPrefix.trim()})` : ''}`}
          </code>
        ) : null}
      </div>

      {isSecret ? (
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <RadioSelect
              aria-label={param.name}
              className="min-w-48 flex-1 justify-between [&_span]:truncate"
              disabled={busy || secrets.length === 0}
              ink={false}
              onValueChange={onSecretChange}
              options={secretOptions}
              size="sm"
              value={secretId}
            />
            <InlineSecretCreator
              defaultName={param.envVar ?? param.key}
              description={`${serverName} credential`}
              disabled={busy}
              existingSecrets={secrets}
              onCreated={onSecretCreated}
            />
          </div>
        </div>
      ) : (
        <Input
          className={
            param.kind === 'path' || param.kind === 'url' ? 'h-8 font-mono text-xs' : 'h-8 text-xs'
          }
          disabled={busy}
          id={inputId}
          ink={false}
          onChange={(event) => onValueChange(event.target.value)}
          placeholder={param.placeholder ?? param.defaultValue ?? ''}
          spellCheck={false}
          value={value}
        />
      )}

      {param.description ? (
        <p className="text-[11px] leading-snug text-text-tertiary">{param.description}</p>
      ) : null}
    </Field>
  )
}

function initialParamValuesForMethod(method?: McpMarketplaceMethod) {
  return Object.fromEntries(
    (method?.parameters ?? []).flatMap((param) =>
      param.defaultValue !== undefined ? [[param.key, param.defaultValue]] : []
    )
  )
}

function McpInstallDialogBody({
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
}): React.JSX.Element {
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
    if (!window.api?.secrets?.manage) return
    let active = true
    void window.api.secrets
      .manage({ action: 'list' })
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
      const parsed = McpRuntimeNameSchema.safeParse(prereq)
      if (parsed.success && !availableRuntimes[parsed.data]) {
        missing.push(parsed.data)
      }
    }
    return missing
  }, [activeMethod, availableRuntimes])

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
    updateBusy('discover')
    setError('')
    try {
      const found = await window.api.mcp.discover(built.server)
      if (!found) {
        // User cancelled OS stdio confirmation prompt.
        return
      }
      setDraft({ ...built.server, catalogId: found.catalogId })
      setDiscovery(found)
      setSelectedTools([])
      setToolQuery('')
      setReadOnlyOnly(false)
      setStep('review')
    } catch (cause) {
      setError(
        cleanIpcMessage(
          cause,
          'Could not discover tools. Verify the configuration, credentials, and runtime prerequisites.'
        )
      )
    } finally {
      updateBusy(null)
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
    const parsed = McpServerSchema.safeParse(finalCandidate)
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? 'Invalid MCP server configuration.')
      return
    }
    updateBusy('save')
    setError('')
    try {
      const updated = await window.api.mcp.save(parsed.data)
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

  const methodOptions = React.useMemo(
    () => server.installations.map((item) => ({ value: item.id, label: item.name })),
    [server.installations]
  )

  return (
    <>
      <DialogHeader className="-mx-(--dialog-p) -mt-(--dialog-p) rounded-t-2xl border-b border-border-hairline bg-surface-well/70 px-(--dialog-p) pt-5 pb-4">
        <div className="flex items-start gap-3">
          <div className="flex size-10 shrink-0 items-center justify-center rounded-xl border border-border-subtle bg-surface-primary text-text-primary">
            <ServerIcon aria-hidden="true" className="size-5" />
          </div>
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <DialogTitle className="font-serif text-lg font-semibold tracking-heading text-text-primary">
                {server.name}
              </DialogTitle>
              {server.verified ? (
                <Badge ink={false} size="sm" variant="secondary">
                  <CheckCircle2Icon aria-hidden="true" className="size-3" />
                  Verified
                </Badge>
              ) : null}
            </div>
            <DialogDescription className="text-xs leading-relaxed text-text-secondary">
              <span>by {server.author}</span>
              {server.description ? ` — ${server.description}` : ''}
            </DialogDescription>
            <div className="flex flex-wrap items-center gap-3 pt-1 text-[11px]">
              <span
                className={
                  step === 'configure' ? 'font-semibold text-text-primary' : 'text-text-tertiary'
                }
              >
                1. Configure
              </span>
              <span aria-hidden="true" className="text-text-tertiary">
                →
              </span>
              <span
                className={
                  step === 'review' ? 'font-semibold text-text-primary' : 'text-text-tertiary'
                }
              >
                2. Review &amp; Enable
              </span>
              {isSafeExternalUrl(server.url) && server.url ? (
                <a
                  className="ml-auto inline-flex items-center gap-1 font-medium text-brand hover:underline"
                  href={server.url}
                  rel="noreferrer"
                  target="_blank"
                >
                  View documentation
                  <ExternalLinkIcon aria-hidden="true" className="size-3" />
                </a>
              ) : null}
            </div>
          </div>
        </div>
      </DialogHeader>

      <DialogBody className="-mx-(--dialog-p) space-y-4 px-(--dialog-p) py-4">
        {step === 'configure' && activeMethod ? (
          <>
            {server.installations.length > 1 ? (
              <div className="space-y-1.5">
                <span className="block text-xs font-medium text-text-primary">
                  Installation method
                </span>
                {server.installations.length <= 3 ? (
                  <SettingsSegmentedControl
                    aria-label="Installation method"
                    disabled={busy !== null}
                    onValueChange={switchMethod}
                    options={methodOptions}
                    value={activeMethod.id}
                  />
                ) : (
                  <RadioSelect
                    aria-label="Installation method"
                    disabled={busy !== null}
                    ink={false}
                    onValueChange={switchMethod}
                    options={methodOptions}
                    size="sm"
                    value={activeMethod.id}
                  />
                )}
                {activeMethod.description ? (
                  <p className="text-xs text-text-tertiary">{activeMethod.description}</p>
                ) : null}
              </div>
            ) : activeMethod.description ? (
              <p className="text-xs text-text-secondary">{activeMethod.description}</p>
            ) : null}

            {activeMethod.prerequisites.length > 0 ? (
              <div className="space-y-1.5">
                <span className="block text-xs font-medium text-text-primary">Prerequisites</span>
                <div className="flex flex-wrap items-center gap-1.5">
                  {activeMethod.prerequisites.map((prereq) => {
                    const parsedRuntime = McpRuntimeNameSchema.safeParse(prereq)
                    const isRuntime = parsedRuntime.success
                    const detected = isRuntime ? availableRuntimes[parsedRuntime.data] : undefined
                    return (
                      <Badge
                        className="font-mono"
                        ink={false}
                        key={prereq}
                        size="sm"
                        variant={
                          detected === true ? 'success' : detected === false ? 'warning' : 'outline'
                        }
                      >
                        {detected === true ? (
                          <CheckCircle2Icon aria-hidden="true" className="size-3" />
                        ) : detected === false ? (
                          <AlertTriangleIcon aria-hidden="true" className="size-3" />
                        ) : null}
                        {prereq}
                      </Badge>
                    )
                  })}
                </div>
                {missingRuntimePrereqs.length > 0 ? (
                  <p className="text-xs text-warning">
                    {missingRuntimePrereqs.join(', ')} not detected on PATH. Install the runtime
                    before discovering tools, or switch to a Remote HTTP method if available.
                  </p>
                ) : null}
              </div>
            ) : null}

            {requiredParams.length > 0 ? (
              <div className="space-y-3">
                <h4 className="text-xs font-semibold tracking-wide text-text-primary uppercase">
                  Required parameters
                </h4>
                <div className="space-y-3 border-l-2 border-border-hairline pl-3.5">
                  {requiredParams.map((param) => (
                    <ParameterRow
                      busy={busy !== null}
                      key={param.key}
                      onSecretChange={(nextId) => {
                        setError('')
                        setSecretIds((prev) => ({ ...prev, [param.key]: nextId }))
                      }}
                      onSecretCreated={(created, allEntries) => {
                        setSecrets(allEntries)
                        setSecretIds((prev) => ({ ...prev, [param.key]: created.id }))
                      }}
                      onValueChange={(nextVal) => {
                        setError('')
                        setParamValues((prev) => ({ ...prev, [param.key]: nextVal }))
                      }}
                      param={param}
                      secretId={secretIds[param.key] ?? ''}
                      secrets={secrets}
                      serverName={server.name}
                      value={paramValues[param.key] ?? ''}
                    />
                  ))}
                </div>
              </div>
            ) : null}

            {optionalParams.length > 0 ? (
              <div className="space-y-3">
                <h4 className="text-xs font-semibold tracking-wide text-text-tertiary uppercase">
                  Optional parameters
                </h4>
                <div className="space-y-3 border-l-2 border-border-hairline pl-3.5">
                  {optionalParams.map((param) => (
                    <ParameterRow
                      busy={busy !== null}
                      key={param.key}
                      onSecretChange={(nextId) => {
                        setError('')
                        setSecretIds((prev) => ({ ...prev, [param.key]: nextId }))
                      }}
                      onSecretCreated={(created, allEntries) => {
                        setSecrets(allEntries)
                        setSecretIds((prev) => ({ ...prev, [param.key]: created.id }))
                      }}
                      onValueChange={(nextVal) => {
                        setError('')
                        setParamValues((prev) => ({ ...prev, [param.key]: nextVal }))
                      }}
                      param={param}
                      secretId={secretIds[param.key] ?? ''}
                      secrets={secrets}
                      serverName={server.name}
                      value={paramValues[param.key] ?? ''}
                    />
                  ))}
                </div>
              </div>
            ) : null}

            {activeMethod.transport === 'stdio' ? (
              <SettingsAlert role="note" variant="warning">
                Local MCP commands run outside a sandbox after you confirm the native OS prompt
                during tool discovery.
              </SettingsAlert>
            ) : null}
          </>
        ) : null}

        {step === 'review' && discovery ? (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border-hairline bg-surface-well px-3 py-2 text-xs">
              <div className="space-y-0.5">
                <p className="font-medium text-text-primary">
                  {discovery.name}{' '}
                  <span className="font-mono text-text-tertiary">({discovery.version})</span>
                </p>
                <p className="text-text-secondary tabular-nums">
                  {discovery.tools.length} {discovery.tools.length === 1 ? 'tool' : 'tools'}{' '}
                  discovered
                  {discovery.excluded ? ` · ${discovery.excluded} excluded` : ''} ·{' '}
                  {selectedTools.length} selected
                </p>
              </div>
              <div className="flex items-center gap-1">
                <Button
                  disabled={!canSelectMore || busy !== null}
                  ink={false}
                  onClick={selectAllFiltered}
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  Select all
                </Button>
                <Button
                  disabled={selectedTools.length === 0 || busy !== null}
                  ink={false}
                  onClick={() => setSelectedTools([])}
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  Clear all
                </Button>
              </div>
            </div>

            {discovery.tools.length > 4 || hasReadOnlyTools ? (
              <div className="flex flex-wrap items-center gap-2">
                <InputGroup
                  className="min-w-44 flex-1 border-border-subtle bg-surface-primary shadow-none"
                  ink={false}
                >
                  <InputGroupAddon>
                    <SearchIcon aria-hidden="true" className="size-3.5 text-text-tertiary" />
                  </InputGroupAddon>
                  <InputGroupInput
                    aria-label="Filter discovered tools"
                    onChange={(event) => setToolQuery(event.target.value)}
                    placeholder="Filter discovered tools…"
                    value={toolQuery}
                  />
                  {toolQuery ? (
                    <InputGroupAddon align="inline-end">
                      <InputGroupButton
                        aria-label="Clear tool filter"
                        onClick={() => setToolQuery('')}
                        size="icon-xs"
                      >
                        <XIcon aria-hidden="true" className="size-3" />
                      </InputGroupButton>
                    </InputGroupAddon>
                  ) : null}
                </InputGroup>
                {hasReadOnlyTools ? (
                  <Button
                    aria-pressed={readOnlyOnly}
                    className={
                      readOnlyOnly
                        ? 'border-brand-border bg-brand-surface text-brand hover:bg-brand-surface'
                        : undefined
                    }
                    ink={false}
                    onClick={() => setReadOnlyOnly((prev) => !prev)}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    Read-only only
                  </Button>
                ) : null}
              </div>
            ) : null}

            <div className="max-h-64 divide-y divide-border-hairline overflow-y-auto rounded-lg border border-border-hairline">
              {filteredTools.length === 0 ? (
                <p className="px-3 py-6 text-center text-xs text-text-secondary">
                  {toolQuery || readOnlyOnly
                    ? 'No tools match your filter.'
                    : 'No tools reported by this server.'}
                </p>
              ) : (
                filteredTools.map((tool) => {
                  const checkboxId = `install-tool-${tool.name}`
                  const checked = selectedTools.includes(tool.name)
                  const atQuota = !checked && selectedTools.length >= remainingQuota
                  return (
                    <div className="flex items-start gap-2.5 px-3 py-2.5" key={tool.name}>
                      <Checkbox
                        aria-label={tool.name}
                        checked={checked}
                        className="mt-0.5"
                        disabled={atQuota || busy !== null}
                        id={checkboxId}
                        ink={false}
                        onCheckedChange={(next) => {
                          const isChecked = next === true
                          setSelectedTools((prev) =>
                            isChecked
                              ? prev.includes(tool.name)
                                ? prev
                                : [...prev, tool.name]
                              : prev.filter((name) => name !== tool.name)
                          )
                        }}
                      />
                      <div className="min-w-0 flex-1 space-y-0.5 wrap-anywhere">
                        <label
                          className="flex cursor-pointer flex-wrap items-center gap-1.5"
                          htmlFor={checkboxId}
                        >
                          <span className="font-mono text-xs font-medium text-text-primary">
                            {tool.name}
                          </span>
                          <ToolAnnotationBadges annotations={tool.annotations} />
                        </label>
                        {tool.description ? (
                          <p className="text-xs leading-relaxed text-text-secondary">
                            {tool.description}
                          </p>
                        ) : null}
                        <ToolInputSummaryDisclosure inputSummary={tool.inputSummary} />
                      </div>
                    </div>
                  )
                })
              )}
            </div>

            {selectedTools.length === 0 ? (
              <p className="text-xs text-text-tertiary">
                Select tools to enable the server right away, or install it disabled to review
                later.
              </p>
            ) : null}
          </div>
        ) : null}

        {error ? <SettingsAlert variant="destructive">{error}</SettingsAlert> : null}
      </DialogBody>

      <DialogFooter className="mt-0 items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          {step === 'review' ? (
            <Button
              disabled={busy !== null}
              ink={false}
              onClick={() => {
                setStep('configure')
                setError('')
              }}
              size="sm"
              type="button"
              variant="outline"
            >
              <ArrowLeftIcon aria-hidden="true" className="size-3.5" />
              Back
            </Button>
          ) : null}
          <Button
            disabled={busy !== null}
            ink={false}
            onClick={handleCustomize}
            size="sm"
            type="button"
            variant="ghost"
          >
            <SlidersHorizontalIcon aria-hidden="true" className="size-3.5" />
            Customize in full editor
          </Button>
        </div>
        <div className="flex items-center gap-2">
          <Button
            disabled={busy !== null}
            ink={false}
            onClick={onClose}
            size="sm"
            type="button"
            variant="ghost"
          >
            Cancel
          </Button>
          {step === 'configure' ? (
            <Button
              disabled={busy !== null || !requiredFilled}
              ink={true}
              onClick={() => void handleDiscover()}
              size="sm"
              type="button"
            >
              {busy === 'discover' ? <Spinner /> : <SearchIcon aria-hidden="true" />}
              {busy === 'discover' ? 'Discovering…' : 'Discover & review tools'}
            </Button>
          ) : (
            <Button
              disabled={busy !== null}
              ink={true}
              onClick={() => void handleInstall()}
              size="sm"
              type="button"
            >
              {busy === 'save' ? <Spinner /> : <DownloadIcon aria-hidden="true" />}
              {busy === 'save' ? 'Installing…' : 'Install server'}
            </Button>
          )}
        </div>
      </DialogFooter>
    </>
  )
}

function McpInstallDialog({
  server,
  open,
  availableRuntimes,
  otherServersToolCount,
  onOpenChange,
  onInstalled,
  onCustomize
}: {
  server: McpMarketplaceServer | null
  open: boolean
  availableRuntimes: McpAvailableRuntimes
  otherServersToolCount: number
  onOpenChange: (open: boolean) => void
  onInstalled: (servers: McpSavedServer[]) => void
  onCustomize: (draft: McpServer, discovery?: McpDiscovery) => void
}): React.JSX.Element {
  const [dialogBusy, setDialogBusy] = React.useState(false)

  return (
    <Dialog
      onOpenChange={(nextOpen) => {
        if (dialogBusy) return
        onOpenChange(nextOpen)
      }}
      open={open}
    >
      <DialogContent className="flex max-h-[calc(100dvh-3rem)] min-h-0 flex-col gap-0 [--dialog-p:1.5rem] sm:max-w-xl">
        {open && server ? (
          <McpInstallDialogBody
            availableRuntimes={availableRuntimes}
            key={server.id}
            onBusyChange={setDialogBusy}
            onClose={() => onOpenChange(false)}
            onCustomize={onCustomize}
            onInstalled={onInstalled}
            otherServersToolCount={otherServersToolCount}
            server={server}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

export {
  InlineSecretCreator,
  McpInstallDialog,
  ToolAnnotationBadges,
  ToolInputSummaryDisclosure,
  buildMcpServerDraftFromMethod
}
