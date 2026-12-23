import {
  ChatToolTraceInputSchema,
  type ChatToolTracePresentation,
  McpCallResultSchema,
  McpSearchResultsSchema
} from '@mico/coding-agent/contracts'
import { Badge, Button, Collapsible, CollapsibleContent, CollapsibleTrigger } from '@mico/ui'
import { CheckIcon, ChevronDownIcon, CopyIcon } from 'lucide-react'
import * as React from 'react'
import type { ToolActivityPart } from './tool-trace'

function McpPayloadSection({
  title,
  content,
  isError = false,
  bordered = false,
  footer
}: {
  title: string
  content: string
  isError?: boolean
  bordered?: boolean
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
        bordered
          ? isError
            ? 'overflow-hidden rounded-lg border border-(--chat-stderr-border) bg-(--chat-stderr-surface)'
            : 'overflow-hidden rounded-lg border border-border-hairline bg-code-body'
          : isError
            ? 'overflow-hidden bg-(--chat-stderr-surface)'
            : 'overflow-hidden bg-code-body'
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
        <Button
          aria-label={copyLabel}
          className="size-5 rounded-lg text-text-tertiary hover:bg-surface-hover hover:text-text-primary"
          ink={false}
          size="icon-xs"
          title={copyLabel}
          type="button"
          variant="ghost"
          onClick={handleCopy}
        >
          {copied ? (
            <CheckIcon aria-hidden="true" className="size-3 text-success" />
          ) : (
            <CopyIcon aria-hidden="true" className="size-3" />
          )}
        </Button>
      </div>
      <pre
        className={
          isError
            ? 'm-0 overflow-x-auto border-l-2 border-l-(--chat-stderr-accent) p-2.5 font-mono text-xs whitespace-pre-wrap wrap-anywhere text-destructive'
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
        <McpPayloadSection bordered content={schemaText} title="Schema" />
      </CollapsibleContent>
    </Collapsible>
  )
}

// Display external text literally. It must not introduce clickable links or
// executable markup, even if a server describes its response as Markdown.
function getMcpTrace(part: ToolActivityPart, presentation?: ChatToolTracePresentation) {
  if (part.state !== 'output-available' && part.state !== 'output-error') return null
  const failed = part.state === 'output-error'
  const content = presentation?.type === 'read' ? presentation.content : part.errorText
  if (content === undefined) return null
  const call = part.toolName === 'CallMcpTool'
  let text = failed ? 'See error details.' : 'See tool output.'
  let result = content
  let truncated = presentation?.isTruncated
  if (!failed) {
    try {
      const data = JSON.parse(content)
      if (!call) {
        const { tools, nextOffset } = McpSearchResultsSchema.parse(data)
        const count = tools.length
        return {
          text: `${count} ${count === 1 ? 'tool' : 'tools'}${nextOffset ? ' · More available' : ''}`,
          isError: false,
          details: count ? (
            <ul className="divide-y divide-border-hairline">
              {tools.map((entry) => (
                <li
                  className="space-y-1.5 py-2.5 first:pt-0 last:pb-0"
                  key={`${entry.serverId}/${entry.name}`}
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <code className="font-mono text-xs font-medium text-foreground">
                      {entry.name}
                    </code>
                    <Badge
                      className="font-normal text-text-secondary"
                      ink={false}
                      size="sm"
                      variant="outline"
                    >
                      {entry.serverName}
                    </Badge>
                  </div>
                  {entry.description && (
                    <p className="whitespace-pre-wrap text-text-secondary">{entry.description}</p>
                  )}
                  <McpSchemaDisclosure schemaText={JSON.stringify(entry.inputSchema, null, 2)} />
                </li>
              ))}
            </ul>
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
  return {
    text: truncated ? `${text} · Truncated` : text,
    isError: failed,
    details: (
      <div className="divide-y divide-border-hairline">
        {args && <McpPayloadSection content={JSON.stringify(args, null, 2)} title="Arguments" />}
        <McpPayloadSection
          content={result}
          footer={truncated ? 'Result truncated.' : undefined}
          isError={failed}
          title={failed ? 'Error' : 'Result'}
        />
      </div>
    )
  }
}

export { getMcpTrace }
