import type {
  ChatToolTracePresentation,
  JsonObject,
  JsonValue,
  McpCallResult,
  McpSearchResults,
  McpSearchTool
} from '@mico/protocol'
import {
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  IconSwap,
  IconTooltipButton
} from '@mico/ui'
import { CheckIcon, ChevronDownIcon, CopyIcon } from 'lucide-react'
import * as React from 'react'
import {
  decodeJsonObject,
  isJsonArray,
  isJsonObject,
  parseJsonText,
  readBoolean,
  readInt,
  readString,
  readStringArray,
  readUuid
} from './json-decode'
import type { ToolActivityPart } from './tool-trace'

const INITIAL_MCP_RESULTS = 5
const MCP_TOOL_NAME_RE = /^[A-Za-z0-9_.-]{1,128}$/
const MCP_HANDLE_RE = /^[a-f0-9]{24}$/
type McpSearchEntry = McpSearchTool

function decodeMcpAnnotations(value: JsonValue | undefined): McpSearchTool['annotations'] {
  if (!isJsonObject(value)) return undefined
  const readOnlyHint = readBoolean(value.readOnlyHint)
  const destructiveHint = readBoolean(value.destructiveHint)
  const idempotentHint = readBoolean(value.idempotentHint)
  const openWorldHint = readBoolean(value.openWorldHint)
  if (
    readOnlyHint === undefined ||
    destructiveHint === undefined ||
    idempotentHint === undefined ||
    openWorldHint === undefined
  ) {
    return undefined
  }
  const result: NonNullable<McpSearchTool['annotations']> = {
    readOnlyHint,
    destructiveHint,
    idempotentHint,
    openWorldHint
  }
  if (value.title !== undefined) {
    const title = readString(value.title, { max: 256 })
    if (title === undefined) return undefined
    result.title = title
  }
  return result
}

function decodeMcpCallResult(value: JsonValue | undefined): McpCallResult | undefined {
  if (!isJsonObject(value)) return undefined
  const serverName = readString(value.serverName, { min: 1, max: 128 })
  const text = readString(value.text)
  const isTruncated = readBoolean(value.isTruncated)
  if (serverName === undefined || text === undefined || isTruncated === undefined) return undefined

  const result: McpCallResult = { serverName, text, isTruncated }
  if (value.redactedSecrets !== undefined) {
    const redactedSecrets = readInt(value.redactedSecrets, { min: 0 })
    if (redactedSecrets === undefined) return undefined
    result.redactedSecrets = redactedSecrets
  }
  if (value.handle !== undefined) {
    const handle = readString(value.handle, { pattern: MCP_HANDLE_RE })
    if (handle === undefined) return undefined
    result.handle = handle
  }
  if (value.spillHint !== undefined) {
    const spillHint = readString(value.spillHint)
    if (spillHint === undefined) return undefined
    result.spillHint = spillHint
  }
  if (value.extractedPaths !== undefined) {
    const extractedPaths = readStringArray(value.extractedPaths)
    if (extractedPaths === undefined) return undefined
    result.extractedPaths = extractedPaths
  }
  return result
}

function decodeMcpSearchTool(value: JsonValue | undefined): McpSearchTool | undefined {
  if (!isJsonObject(value)) return undefined
  const serverId = readUuid(value.serverId)
  const serverName = readString(value.serverName, { min: 1, max: 128 })
  const name = readString(value.name, { pattern: MCP_TOOL_NAME_RE })
  const description = readString(value.description, { max: 2048 })
  if (!serverId || !serverName || !name || description === undefined) return undefined
  if (!isJsonObject(value.inputSchema)) return undefined

  const tool: McpSearchTool = {
    serverId,
    serverName,
    name,
    description,
    inputSchema: value.inputSchema
  }
  if (value.title !== undefined) {
    const title = readString(value.title, { max: 256 })
    if (title === undefined) return undefined
    tool.title = title
  }
  if (value.namespace !== undefined) {
    const namespace = readString(value.namespace, { max: 128 })
    if (namespace === undefined) return undefined
    tool.namespace = namespace
  }
  if (value.schemaDeferred !== undefined) {
    const schemaDeferred = readBoolean(value.schemaDeferred)
    if (schemaDeferred === undefined) return undefined
    tool.schemaDeferred = schemaDeferred
  }
  if (value.schemaBytes !== undefined) {
    const schemaBytes = readInt(value.schemaBytes, { min: 0 })
    if (schemaBytes === undefined) return undefined
    tool.schemaBytes = schemaBytes
  }
  if (value.requiredParams !== undefined) {
    const requiredParams = readStringArray(value.requiredParams)
    if (requiredParams === undefined) return undefined
    tool.requiredParams = requiredParams
  }
  if (value.annotations !== undefined) {
    const annotations = decodeMcpAnnotations(value.annotations)
    if (!annotations) return undefined
    tool.annotations = annotations
  }
  return tool
}

function decodeMcpSearchResults(value: JsonValue | undefined): McpSearchResults | undefined {
  if (!isJsonObject(value) || !isJsonArray(value.tools)) return undefined
  const tools: McpSearchTool[] = []
  for (const entry of value.tools) {
    const tool = decodeMcpSearchTool(entry)
    if (!tool) return undefined
    tools.push(tool)
  }
  const result: McpSearchResults = { tools }
  if (value.nextOffset !== undefined) {
    const nextOffset = readInt(value.nextOffset, { min: 1 })
    if (nextOffset === undefined) return undefined
    result.nextOffset = nextOffset
  }
  if (value.schemaDeferred !== undefined) {
    const schemaDeferred = readBoolean(value.schemaDeferred)
    if (schemaDeferred === undefined) return undefined
    result.schemaDeferred = schemaDeferred
  }
  if (value.schemaHint !== undefined) {
    const schemaHint = readString(value.schemaHint)
    if (schemaHint === undefined) return undefined
    result.schemaHint = schemaHint
  }
  if (value.abstained !== undefined) {
    const abstained = readBoolean(value.abstained)
    if (abstained === undefined) return undefined
    result.abstained = abstained
  }
  if (value.corpusMissing !== undefined) {
    const corpusMissing = readBoolean(value.corpusMissing)
    if (corpusMissing === undefined) return undefined
    result.corpusMissing = corpusMissing
  }
  if (value.unmatchedTerms !== undefined) {
    const unmatchedTerms = readStringArray(value.unmatchedTerms)
    if (unmatchedTerms === undefined) return undefined
    result.unmatchedTerms = unmatchedTerms
  }
  if (value.disambiguationHints !== undefined) {
    const disambiguationHints = readStringArray(value.disambiguationHints)
    if (disambiguationHints === undefined) return undefined
    result.disambiguationHints = disambiguationHints
  }
  return result
}

function decodeMcpCallArguments<T>(rawInput: T): JsonObject | undefined {
  const input = decodeJsonObject(rawInput)
  if (!input) return undefined
  return isJsonObject(input.arguments) ? input.arguments : undefined
}

function McpPayloadSection({
  title,
  content,
  isError = false,
  footer
}: {
  title: string
  content: string
  isError?: boolean
  footer?: string
}): React.JSX.Element {
  const [copied, setCopied] = React.useState(false)
  const copyTimerRef = React.useRef<number | undefined>(undefined)

  React.useEffect(
    () => () => {
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current)
    },
    []
  )

  const handleCopy = React.useCallback(() => {
    void navigator.clipboard?.writeText(content).then(() => {
      setCopied(true)
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1800)
    })
  }, [content])

  const copyLabel = copied ? `Copied ${title.toLowerCase()}` : `Copy ${title.toLowerCase()}`

  return (
    <div className={isError ? 'bg-(--chat-stderr-surface)' : 'bg-transparent'}>
      <div
        className={
          isError
            ? 'flex items-center justify-between gap-2 border-b border-(--chat-stderr-border) px-2.5 py-1'
            : 'flex items-center justify-between gap-2 border-b border-border-hairline bg-code-header px-2.5 py-1'
        }
      >
        <p
          className={
            isError
              ? 'text-[11px] font-medium text-destructive'
              : 'text-[11px] font-medium text-text-secondary'
          }
        >
          {title}
        </p>
        <IconTooltipButton
          className="size-5 rounded-lg text-text-tertiary transition-[transform,scale,background-color,color] duration-150 ease-ui-out hover:bg-surface-hover hover:text-text-primary active:scale-[0.95] motion-reduce:transition-none motion-reduce:active:scale-100"
          icon={
            <IconSwap
              className="size-3"
              from={<CopyIcon aria-hidden="true" className="size-3" />}
              state={copied ? 'to' : 'from'}
              to={<CheckIcon aria-hidden="true" className="size-3 text-success" />}
            />
          }
          ink={false}
          label={copyLabel}
          size="icon-xs"
          type="button"
          onClick={handleCopy}
        />
      </div>
      <pre
        className={
          isError
            ? 'm-0 overflow-x-auto p-2.5 font-mono text-xs whitespace-pre-wrap wrap-break-word text-destructive'
            : 'm-0 overflow-x-auto p-2.5 font-mono text-xs whitespace-pre-wrap wrap-break-word text-foreground'
        }
      >
        {content || '(No output)'}
      </pre>
      {footer ? (
        <p className="border-t border-border-hairline px-2.5 py-1 text-[11px] text-text-tertiary">
          {footer}
        </p>
      ) : null}
    </div>
  )
}

function McpSchemaDisclosure({ inputSchema }: { inputSchema: JsonObject }): React.JSX.Element {
  const [open, setOpen] = React.useState(false)
  const [hasOpened, setHasOpened] = React.useState(false)
  const schemaText = React.useMemo(
    () => (hasOpened || open ? JSON.stringify(inputSchema, null, 2) : null),
    [hasOpened, inputSchema, open]
  )

  return (
    <Collapsible
      open={open}
      onOpenChange={(nextOpen) => {
        if (nextOpen) setHasOpened(true)
        setOpen(nextOpen)
      }}
    >
      <CollapsibleTrigger asChild>
        <button
          className="inline-flex cursor-pointer items-center gap-1 rounded-sm text-xs font-medium text-text-secondary hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          type="button"
        >
          <ChevronDownIcon
            aria-hidden="true"
            className="size-3.5 transition-transform duration-150 group-data-[state=open]/collapsible:rotate-180 motion-reduce:transition-none"
          />
          <span>Input schema</span>
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-1.5 border-t border-border-hairline" ink={false}>
        {schemaText !== null ? <McpPayloadSection content={schemaText} title="Schema" /> : null}
      </CollapsibleContent>
    </Collapsible>
  )
}

function McpSearchResultsList({ tools }: { tools: readonly McpSearchEntry[] }): React.JSX.Element {
  const [showAll, setShowAll] = React.useState(false)
  const visibleTools = showAll ? tools : tools.slice(0, INITIAL_MCP_RESULTS)
  const hasMore = tools.length > INITIAL_MCP_RESULTS

  return (
    <div className="space-y-2">
      <ul className="divide-y divide-border-hairline">
        {visibleTools.map((entry) => (
          <li
            className="space-y-1.5 py-2.5 first:pt-0 last:pb-0"
            key={`${entry.serverId}/${entry.name}`}
          >
            <div className="flex flex-wrap items-baseline gap-2">
              <code className="font-mono text-xs font-medium text-foreground">{entry.name}</code>
              <span className="text-xs text-text-tertiary">{entry.serverName}</span>
            </div>
            {entry.description && (
              <p className="whitespace-pre-wrap text-text-secondary">{entry.description}</p>
            )}
            <McpSchemaDisclosure inputSchema={entry.inputSchema} />
          </li>
        ))}
      </ul>
      {hasMore ? (
        <Button
          className="-ml-1.5 px-1.5"
          ink={false}
          onClick={() => setShowAll((current) => !current)}
          size="xs"
          type="button"
          variant="ghost"
        >
          {showAll ? 'Show less' : 'Show more'}
        </Button>
      ) : null}
    </div>
  )
}

function firstNonEmptyLine(text: string): string {
  const line = text
    .split('\n')
    .find((candidate) => candidate.trim())
    ?.trim()
  return line ? line.slice(0, 160) : ''
}

type McpTrace = {
  readonly text: string
  readonly isError: boolean
  readonly renderDetails: () => React.JSX.Element
}

type CachedMcpTraceEntry = {
  readonly state: ToolActivityPart['state']
  readonly toolName: string
  readonly input: ToolActivityPart['input']
  readonly errorText: string | undefined
  readonly presentation: ChatToolTracePresentation | undefined
  readonly trace: McpTrace | null
}

const MAX_MCP_PARSED_CONTENT_CACHE = 32
const mcpTraceByPartCache = new WeakMap<ToolActivityPart, CachedMcpTraceEntry>()
const mcpParsedContentCache = new Map<string, JsonValue | undefined>()

function parseMcpContentCached(content: string): JsonValue | undefined {
  if (mcpParsedContentCache.has(content)) {
    return mcpParsedContentCache.get(content)
  }
  const parsed = parseJsonText(content)
  if (mcpParsedContentCache.size >= MAX_MCP_PARSED_CONTENT_CACHE) {
    const oldestKey = mcpParsedContentCache.keys().next().value
    if (oldestKey !== undefined) mcpParsedContentCache.delete(oldestKey)
  }
  mcpParsedContentCache.set(content, parsed)
  return parsed
}

// Display external text literally. It must not introduce clickable links or
// executable markup, even if a server describes its response as Markdown.
function getMcpTrace(
  part: ToolActivityPart,
  presentation?: ChatToolTracePresentation
): McpTrace | null {
  if (part.state !== 'output-available' && part.state !== 'output-error') return null
  const errorText = part.state === 'output-error' ? part.errorText : undefined
  const cached = mcpTraceByPartCache.get(part)
  if (
    cached &&
    cached.state === part.state &&
    cached.toolName === part.toolName &&
    cached.input === part.input &&
    cached.errorText === errorText &&
    cached.presentation === presentation
  ) {
    return cached.trace
  }

  const failed = part.state === 'output-error'
  const content = presentation?.type === 'read' ? presentation.content : part.errorText
  if (content === undefined) {
    mcpTraceByPartCache.set(part, {
      state: part.state,
      toolName: part.toolName,
      input: part.input,
      errorText,
      presentation,
      trace: null
    })
    return null
  }
  const call = part.toolName === 'CallMcpTool'
  let text = firstNonEmptyLine(content)
  let result = content
  let truncated = presentation?.isTruncated
  if (!failed) {
    const data = parseMcpContentCached(content)
    if (!call) {
      const parsedSearch = decodeMcpSearchResults(data)
      if (parsedSearch) {
        const count = parsedSearch.tools.length
        const trace: McpTrace = {
          text: `${count} ${count === 1 ? 'tool' : 'tools'}${parsedSearch.nextOffset ? ' (more available)' : ''}`,
          isError: false,
          renderDetails: () =>
            count ? (
              <McpSearchResultsList tools={parsedSearch.tools} />
            ) : (
              <p>No enabled tools matched this search.</p>
            )
        }
        mcpTraceByPartCache.set(part, {
          state: part.state,
          toolName: part.toolName,
          input: part.input,
          errorText,
          presentation,
          trace
        })
        return trace
      }
    } else {
      const reply = decodeMcpCallResult(data)
      if (reply) {
        text = reply.serverName
        result = reply.text
        truncated ||= reply.isTruncated
      }
    }
  }
  const summaryText = truncated ? (text ? `${text} (truncated)` : 'Truncated') : text
  const trace: McpTrace = {
    text: summaryText,
    isError: failed,
    renderDetails: () => {
      const args = call ? decodeMcpCallArguments(part.input) : undefined
      return (
        <div className="divide-y divide-border-hairline">
          {args && <McpPayloadSection content={JSON.stringify(args, null, 2)} title="Arguments" />}
          <McpPayloadSection
            content={result}
            footer={truncated ? 'Result truncated' : undefined}
            isError={failed}
            title={failed ? 'Error' : 'Result'}
          />
        </div>
      )
    }
  }
  mcpTraceByPartCache.set(part, {
    state: part.state,
    toolName: part.toolName,
    input: part.input,
    errorText,
    presentation,
    trace
  })
  return trace
}

export { getMcpTrace, type McpTrace }
