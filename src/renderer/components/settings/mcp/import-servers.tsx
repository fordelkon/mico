import {
  Badge,
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  Textarea
} from '@mico/ui'
import {
  MAX_MCP_SERVERS,
  McpPlainEnvSchema,
  McpPlainHeadersSchema,
  McpSafeEnvVarSchema,
  McpSafeHeaderNameSchema,
  type McpServer,
  McpServerSchema
} from '@shared/ipc/schemas/mcp'
import { ClipboardPasteIcon, FileJsonIcon, ShieldAlertIcon } from 'lucide-react'
import * as React from 'react'
import * as z from 'zod'

import { SettingsAlert } from '../settings-shell'

const CREDENTIAL_KEY_PATTERN =
  /(?:api[_-]?key|token|secret|password|authorization|auth|cookie|private[_-]?key|credential)/i
const CREDENTIAL_VAL_PATTERN =
  /(?:bearer\s+\S|basic\s+\S|sk-ant-|sk-[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_|AKIA[0-9A-Z]{16}|-----BEGIN\s+[A-Z ]*PRIVATE KEY-----)/i

const RawServerEntrySchema = z.object({
  name: z.string().trim().min(1).max(64).optional(),
  description: z.string().trim().max(256).optional(),
  type: z.string().optional(),
  url: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  command: z.string().optional(),
  args: z.array(z.union([z.string(), z.number(), z.boolean()])).optional(),
  env: z.record(z.string(), z.string()).optional()
})

const WrapperSchema = z.union([
  z.object({
    mcpServers: z.record(z.string().min(1).max(64), RawServerEntrySchema)
  }),
  z.object({
    servers: z.record(z.string().min(1).max(64), RawServerEntrySchema)
  })
])

type ImportedServerCandidate = {
  readonly server: McpServer
  readonly quarantinedSecrets: readonly string[]
  readonly droppedKeys: readonly string[]
}

type SplitEnvResult = {
  readonly plainEnv: Record<string, string>
  readonly quarantinedSecrets: string[]
  readonly droppedKeys: string[]
}

type SplitHeaderResult = {
  readonly plainHeaders: Record<string, string>
  readonly quarantinedSecrets: string[]
  readonly droppedKeys: string[]
}

function splitEnvEntries(rawEnv?: Record<string, string>): SplitEnvResult {
  const plainEnv: Record<string, string> = {}
  const quarantinedSecrets: string[] = []
  const droppedKeys: string[] = []
  if (!rawEnv) return { plainEnv, quarantinedSecrets, droppedKeys }

  for (const [key, value] of Object.entries(rawEnv)) {
    const safeKey = McpSafeEnvVarSchema.safeParse(key)
    if (!safeKey.success) {
      droppedKeys.push(key)
      continue
    }
    const envKey = safeKey.data
    const looksSecret =
      CREDENTIAL_KEY_PATTERN.test(envKey) ||
      CREDENTIAL_VAL_PATTERN.test(value) ||
      /\$\{[^}]*(?:key|token|secret|pass|auth)[^}]*\}/i.test(value)
    if (looksSecret) {
      quarantinedSecrets.push(envKey)
      continue
    }
    if (McpPlainEnvSchema.safeParse({ [envKey]: value }).success) {
      plainEnv[envKey] = value
    } else {
      quarantinedSecrets.push(envKey)
    }
  }

  return { plainEnv, quarantinedSecrets, droppedKeys }
}

function splitHeaderEntries(rawHeaders?: Record<string, string>): SplitHeaderResult {
  const plainHeaders: Record<string, string> = {}
  const quarantinedSecrets: string[] = []
  const droppedKeys: string[] = []
  if (!rawHeaders) return { plainHeaders, quarantinedSecrets, droppedKeys }

  for (const [key, value] of Object.entries(rawHeaders)) {
    const safeKey = McpSafeHeaderNameSchema.safeParse(key)
    if (!safeKey.success) {
      droppedKeys.push(key)
      continue
    }
    const headerKey = safeKey.data
    const looksSecret =
      CREDENTIAL_KEY_PATTERN.test(headerKey) ||
      CREDENTIAL_VAL_PATTERN.test(value) ||
      /\$\{[^}]*(?:key|token|secret|pass|auth)[^}]*\}/i.test(value)
    if (looksSecret) {
      quarantinedSecrets.push(headerKey)
      continue
    }
    if (McpPlainHeadersSchema.safeParse({ [headerKey]: value }).success) {
      plainHeaders[headerKey] = value
    } else {
      quarantinedSecrets.push(headerKey)
    }
  }

  return { plainHeaders, quarantinedSecrets, droppedKeys }
}

function buildCandidate(
  name: string,
  entry: z.output<typeof RawServerEntrySchema>
): ImportedServerCandidate {
  const trimmedName = (name.trim() || entry.name?.trim() || 'Imported server').slice(0, 64)
  const description = entry.description?.trim().slice(0, 256)
  const url = entry.url?.trim() ?? ''
  const command = entry.command?.trim() ?? ''

  if (url && !command) {
    const { plainHeaders, quarantinedSecrets, droppedKeys } = splitHeaderEntries(entry.headers)
    const candidate: McpServer = {
      id: crypto.randomUUID(),
      name: trimmedName,
      enabled: false,
      allowedTools: [],
      transport: 'http',
      url
    }
    if (description) candidate.description = description
    if (Object.keys(plainHeaders).length > 0) candidate.headers = plainHeaders

    const parsed = McpServerSchema.safeParse(candidate)
    if (!parsed.success) {
      throw new Error(
        `${trimmedName}: ${parsed.error.issues[0]?.message ?? 'Invalid HTTP server configuration.'}`
      )
    }
    return { server: parsed.data, quarantinedSecrets, droppedKeys }
  }

  if (command) {
    const { plainEnv, quarantinedSecrets, droppedKeys } = splitEnvEntries(entry.env)
    const args = (entry.args ?? []).map((item) => String(item))
    const candidate: McpServer = {
      id: crypto.randomUUID(),
      name: trimmedName,
      enabled: false,
      allowedTools: [],
      transport: 'stdio',
      command,
      args
    }
    if (description) candidate.description = description
    if (Object.keys(plainEnv).length > 0) candidate.env = plainEnv

    const parsed = McpServerSchema.safeParse(candidate)
    if (!parsed.success) {
      throw new Error(
        `${trimmedName}: ${parsed.error.issues[0]?.message ?? 'Invalid local command configuration.'}`
      )
    }
    return { server: parsed.data, quarantinedSecrets, droppedKeys }
  }

  throw new Error(
    `${trimmedName}: Provide either a server URL or a command executable in the configuration.`
  )
}

/**
 * Parses Claude Desktop (`mcpServers`), VS Code (`servers`), or bare single-server JSON configs.
 * Preserves safe non-secret `env`/`headers` and quarantines credential-like keys so plaintext
 * secrets are never imported into server drafts.
 */
function parseImportedServers(text: string): ImportedServerCandidate[] {
  let raw: z.output<typeof z.json>
  try {
    const parsedJson = z.json().safeParse(JSON.parse(text))
    if (!parsedJson.success) {
      throw new Error('Invalid JSON structure.')
    }
    raw = parsedJson.data
  } catch {
    throw new Error('Invalid JSON. Check the quotes, commas, and brackets.')
  }

  const wrapped = WrapperSchema.safeParse(raw)
  if (wrapped.success) {
    const map = 'mcpServers' in wrapped.data ? wrapped.data.mcpServers : wrapped.data.servers
    const entries = Object.entries(map)
    if (entries.length === 0 || entries.length > MAX_MCP_SERVERS) {
      throw new Error(`Paste between 1 and ${MAX_MCP_SERVERS} server definitions at a time.`)
    }
    return entries.map(([name, entry]) => buildCandidate(name, entry))
  }

  const bare = RawServerEntrySchema.safeParse(raw)
  if (bare.success && (bare.data.url?.trim() || bare.data.command?.trim())) {
    const fallbackName = bare.data.name?.trim() || 'Imported server'
    return [buildCandidate(fallbackName, bare.data)]
  }

  throw new Error(
    'Paste a Claude Desktop ("mcpServers"), VS Code ("servers"), or single server JSON object with a URL or command.'
  )
}

function ImportServers({
  disabled,
  onSelect
}: {
  disabled: boolean
  onSelect: (server: McpServer, remainingQueue?: McpServer[]) => void
}): React.JSX.Element {
  const [open, setOpen] = React.useState(false)
  const [text, setText] = React.useState('')
  const [error, setError] = React.useState('')
  const [candidates, setCandidates] = React.useState<ImportedServerCandidate[]>([])

  const edit = (value: string): void => {
    setText(value)
    setCandidates([])
    setError('')
  }

  const previewText = (rawText: string): void => {
    try {
      setCandidates(parseImportedServers(rawText))
      setError('')
    } catch (cause) {
      setCandidates([])
      setError(cause instanceof Error ? cause.message : 'Check the server configuration.')
    }
  }

  const pasteFromClipboard = async (): Promise<void> => {
    if (!navigator.clipboard?.readText) {
      setError('Clipboard access is unavailable. Paste JSON directly into the field below.')
      return
    }
    try {
      const clipText = await navigator.clipboard.readText()
      if (!clipText.trim()) {
        setError('Clipboard is empty.')
        return
      }
      setText(clipText)
      previewText(clipText)
    } catch {
      setError('Could not read from clipboard. Paste JSON directly into the field below.')
    }
  }

  const allQuarantinedSecrets = React.useMemo(
    () => [...new Set(candidates.flatMap((item) => item.quarantinedSecrets))],
    [candidates]
  )
  const allDroppedKeys = React.useMemo(
    () => [...new Set(candidates.flatMap((item) => item.droppedKeys))],
    [candidates]
  )

  const reviewAt = (index: number): void => {
    const chosen = candidates[index]
    if (!chosen) return
    const remaining = candidates.filter((_, idx) => idx !== index).map((item) => item.server)
    setOpen(false)
    edit('')
    onSelect(chosen.server, remaining)
  }

  return (
    <Dialog
      onOpenChange={(next) => {
        if (!next) edit('')
        setOpen(next)
      }}
      open={open}
    >
      <DialogTrigger asChild>
        <Button disabled={disabled} ink={false} size="sm" type="button" variant="outline">
          <FileJsonIcon aria-hidden="true" />
          Import JSON
        </Button>
      </DialogTrigger>
      <DialogContent className="flex max-h-[calc(100dvh-3rem)] min-h-0 flex-col gap-0 [--dialog-p:1.5rem] sm:max-w-lg">
        <DialogHeader className="pb-4">
          <DialogTitle className="font-serif text-xl font-semibold tracking-heading text-text-primary">
            Import MCP servers
          </DialogTitle>
          <DialogDescription>
            Supports Claude Desktop (<code>mcpServers</code>), VS Code (<code>servers</code>), or a
            single server JSON object. Credential fields are stripped automatically so you can bind
            them safely via Secrets.
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="-mx-(--dialog-p) space-y-3 px-(--dialog-p) py-1">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-text-secondary">Configuration JSON</span>
            <Button
              ink={false}
              onClick={() => void pasteFromClipboard()}
              size="xs"
              type="button"
              variant="outline"
            >
              <ClipboardPasteIcon aria-hidden="true" className="size-3.5" />
              Paste from clipboard
            </Button>
          </div>
          <Textarea
            aria-label="Server configuration JSON"
            className="min-h-32 font-mono text-xs"
            ink={false}
            maxLength={128 * 1024}
            onChange={(event) => edit(event.target.value)}
            placeholder={'{"mcpServers":{"Docs":{"url":"https://example.com/mcp"}}}'}
            rows={6}
            spellCheck={false}
            value={text}
          />
          {error ? <SettingsAlert>{error}</SettingsAlert> : null}
          {allQuarantinedSecrets.length > 0 ? (
            <SettingsAlert
              icon={<ShieldAlertIcon aria-hidden="true" />}
              role="status"
              title="Credentials quarantined for security"
              variant="warning"
            >
              Removed credential fields from plaintext import:{' '}
              <code className="font-mono">{allQuarantinedSecrets.join(', ')}</code>. Bind them via
              Secrets in the server editor before discovering tools.
            </SettingsAlert>
          ) : null}
          {allDroppedKeys.length > 0 ? (
            <SettingsAlert role="status" variant="info">
              Skipped blocked or reserved fields:{' '}
              <code className="font-mono">{allDroppedKeys.join(', ')}</code>.
            </SettingsAlert>
          ) : null}
          {candidates.length > 0 ? (
            <div className="divide-y divide-border-hairline border-t border-border-hairline pt-1">
              {candidates.map((candidate, index) => {
                const { server, quarantinedSecrets } = candidate
                const plainCount =
                  server.transport === 'http'
                    ? Object.keys(server.headers ?? {}).length
                    : Object.keys(server.env ?? {}).length
                return (
                  <div
                    className="flex items-center gap-3 py-3 first:pt-2 last:pb-0"
                    key={server.id}
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <p className="text-sm font-medium text-text-primary wrap-anywhere">
                          {server.name}
                        </p>
                        {plainCount > 0 ? (
                          <Badge ink={false} size="sm" variant="outline">
                            {plainCount} {server.transport === 'http' ? 'header' : 'env'}
                            {plainCount === 1 ? '' : 's'}
                          </Badge>
                        ) : null}
                        {quarantinedSecrets.length > 0 ? (
                          <Badge ink={false} size="sm" variant="warning">
                            {quarantinedSecrets.length} secret
                            {quarantinedSecrets.length === 1 ? '' : 's'} to bind
                          </Badge>
                        ) : null}
                      </div>
                      <p className="font-mono text-xs text-text-tertiary wrap-anywhere" dir="ltr">
                        {server.transport === 'http'
                          ? server.url
                          : JSON.stringify([server.command, ...server.args])}
                      </p>
                    </div>
                    <Button
                      aria-label={`Review ${server.name}`}
                      ink={false}
                      onClick={() => reviewAt(index)}
                      size="sm"
                      type="button"
                      variant="outline"
                    >
                      Review
                    </Button>
                  </div>
                )
              })}
            </div>
          ) : null}
        </DialogBody>
        <DialogFooter className="mt-4">
          <Button
            ink={false}
            onClick={() => {
              edit('')
              setOpen(false)
            }}
            size="sm"
            type="button"
            variant="ghost"
          >
            Cancel
          </Button>
          {candidates.length === 0 ? (
            <Button
              disabled={!text.trim()}
              ink={true}
              onClick={() => previewText(text)}
              size="sm"
              type="button"
            >
              Preview servers
            </Button>
          ) : candidates.length > 1 ? (
            <Button ink={true} onClick={() => reviewAt(0)} size="sm" type="button">
              Review all ({candidates.length})
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export { ImportServers, type ImportedServerCandidate, parseImportedServers }
