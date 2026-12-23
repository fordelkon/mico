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
import { MAX_MCP_SERVERS, type McpServer, McpServerSchema } from '@shared/ipc/schemas/mcp'
import { FileJsonIcon } from 'lucide-react'
import * as React from 'react'
import * as z from 'zod'

import { SettingsAlert } from '../settings-shell'

const [http, stdio] = McpServerSchema.options
const transportConfig = z.union([
  http
    .pick({ url: true })
    .extend({ type: z.enum(['http', 'streamable-http']).optional() })
    .strict(),
  stdio
    .pick({ command: true, args: true })
    .partial({ args: true })
    .extend({ type: z.literal('stdio').optional() })
    .strict()
])
const importSchema = z.strictObject({
  mcpServers: z.record(z.string().min(1).max(64), transportConfig)
})

function parseServers(text: string): McpServer[] {
  let result: unknown
  try {
    result = JSON.parse(text)
  } catch {
    throw new Error('Invalid JSON. Check the quotes, commas and brackets.')
  }
  const parsed = importSchema.safeParse(result)
  if (!parsed.success) {
    throw new Error(
      'Use an mcpServers object with a URL or a command and arguments per server. Remove headers, credentials and unsupported fields.'
    )
  }
  const entries = Object.entries(parsed.data.mcpServers)
  if (entries.length === 0 || entries.length > MAX_MCP_SERVERS) {
    throw new Error(`Paste between 1 and ${MAX_MCP_SERVERS} server definitions at a time.`)
  }
  return entries.map(([name, target]) => {
    const connection =
      'url' in target
        ? { transport: 'http' as const, url: target.url }
        : { transport: 'stdio' as const, command: target.command, args: target.args ?? [] }
    const server = McpServerSchema.safeParse({
      ...connection,
      name,
      id: crypto.randomUUID(),
      enabled: false,
      allowedTools: []
    })
    if (!server.success) {
      throw new Error('Check each server name and connection, then preview again.')
    }
    return server.data
  })
}

function ImportServers({
  disabled,
  onSelect
}: {
  disabled: boolean
  onSelect: (server: McpServer) => void
}): React.JSX.Element {
  const [open, setOpen] = React.useState(false)
  const [text, setText] = React.useState('')
  const [error, setError] = React.useState('')
  const [servers, setServers] = React.useState<McpServer[]>([])

  const edit = (value: string): void => {
    setText(value)
    setServers([])
    setError('')
  }

  const preview = (): void => {
    try {
      setServers(parseServers(text))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Check the server configuration.')
    }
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
            Paste a configuration without secrets. Preview it locally, then choose one server to
            review. Discovery starts only when you request it.
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="-mx-(--dialog-p) space-y-3 px-(--dialog-p) py-1">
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
          {servers.length ? (
            <div className="divide-y divide-border-hairline rounded-xl border border-border-hairline bg-surface-well">
              {servers.map((server) => (
                <div className="flex items-center gap-3 px-4 py-3" key={server.id}>
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-sm font-medium text-text-primary wrap-anywhere">
                        {server.name}
                      </p>
                      <Badge
                        className="border-border-hairline bg-surface-primary font-mono text-[10px] text-text-secondary"
                        ink={false}
                        size="sm"
                        variant="outline"
                      >
                        {server.transport === 'http' ? 'HTTP' : 'stdio'}
                      </Badge>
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
                    onClick={() => {
                      setOpen(false)
                      onSelect(server)
                    }}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    Review
                  </Button>
                </div>
              ))}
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
          {!servers.length ? (
            <Button disabled={!text.trim()} ink={true} onClick={preview} size="sm" type="button">
              Preview
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export { ImportServers }
