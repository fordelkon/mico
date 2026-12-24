import {
  ChatToolTraceInputSchema,
  type ChatToolTracePresentation,
  McpCallResultSchema,
  McpSearchResultsSchema
} from '@mico/coding-agent/contracts'
import {
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  IconTooltipButton
} from '@mico/ui'
import { CheckIcon, ChevronDownIcon, CopyIcon } from 'lucide-react'
import * as React from 'react'
import type { z } from 'zod'
import type { ToolActivityPart } from './tool-trace'

const INITIAL_MCP_RESULTS = 5
type McpSearchEntry = z.infer<typeof McpSearchResultsSchema>['tools'][number]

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
    <div
      className={
        isError
          ? 'overflow-hidden rounded-lg bg-(--chat-stderr-surface)'
          : 'overflow-hidden rounded-lg bg-code-body'
      }
    >
      <div
        className={
          isError
            ? 'flex items-center justify-between gap-2 border-b border-(--chat-stderr-border) px-2.5 py-1.5'
            : 'flex items-center justify-between gap-2 border-b border-border-hairline bg-code-header px-2.5 py-1.5'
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
          className="size-5 rounded-lg text-text-tertiary hover:bg-surface-hover hover:text-text-primary"
          icon={
            copied ? (
              <CheckIcon aria-hidden="true" className="size-3 text-success" />
            ) : (
              <CopyIcon aria-hidden="true" className="size-3" />
            )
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
            ? 'm-0 overflow-x-auto p-2.5 font-mono text-xs whitespace-pre-wrap wrap-anywhere text-destructive'
            : 'm-0 overflow-x-auto p-2.5 font-mono text-xs whitespace-pre-wrap wrap-anywhere text-foreground'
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

function McpSchemaDisclosure({ schemaText }: { schemaText: string }): React.JSX.Element {
  return (
    <Collapsible>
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
      <CollapsibleContent className="mt-1.5" ink={false}>
        <McpPayloadSection content={schemaText} title="Schema" />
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
            <McpSchemaDisclosure schemaText={JSON.stringify(entry.inputSchema, null, 2)} />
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

// Display external text literally. It must not introduce clickable links or
// executable markup, even if a server describes its response as Markdown.
function getMcpTrace(part: ToolActivityPart, presentation?: ChatToolTracePresentation) {
  if (part.state !== 'output-available' && part.state !== 'output-error') return null
  const failed = part.state === 'output-error'
  const content = presentation?.type === 'read' ? presentation.content : part.errorText
  if (content === undefined) return null
  const call = part.toolName === 'CallMcpTool'
  let text = firstNonEmptyLine(content)
  let result = content
  let truncated = presentation?.isTruncated
  if (!failed) {
    try {
      const data = JSON.parse(content)
      if (!call) {
        const { tools, nextOffset } = McpSearchResultsSchema.parse(data)
        const count = tools.length
        return {
          text: `${count} ${count === 1 ? 'tool' : 'tools'}${nextOffset ? ' (more available)' : ''}`,
          isError: false,
          details: count ? (
            <McpSearchResultsList tools={tools} />
          ) : (
            <p>No enabled tools matched this search.</p>
          )
        }
      }
      const reply = McpCallResultSchema.parse(data)
      text = reply.serverName
      result = reply.text
      truncated ||= reply.isTruncated
    } catch {
      // A legacy or shortened result is still readable in its original form.
    }
  }
  const args = call ? ChatToolTraceInputSchema.safeParse(part.input).data?.arguments : undefined
  const summaryText = truncated ? (text ? `${text} (truncated)` : 'Truncated') : text
  return {
    text: summaryText,
    isError: failed,
    details: (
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

export { getMcpTrace }
