import {
  ChatToolTraceInputSchema,
  type ChatToolTracePresentation,
  McpCallResultSchema,
  McpSearchResultsSchema
} from '@mico/coding-agent/contracts'
import type { ToolActivityPart } from './tool-trace'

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
            <ul className="divide-y divide-border-subtle">
              {tools.map((entry) => (
                <li
                  key={`${entry.serverId}/${entry.name}`}
                  className="space-y-1 py-2 first:pt-0 last:pb-0"
                >
                  <p className="flex flex-wrap items-baseline gap-x-2">
                    <code className="font-medium text-foreground">{entry.name}</code>
                    <span>{entry.serverName}</span>
                  </p>
                  {entry.description && <p className="whitespace-pre-wrap">{entry.description}</p>}
                  <details>
                    <summary className="cursor-pointer rounded-sm focus-visible:outline-2 focus-visible:outline-ring">
                      Input schema
                    </summary>
                    <pre className="mt-1 whitespace-pre-wrap">
                      {JSON.stringify(entry.inputSchema, null, 2)}
                    </pre>
                  </details>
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
      <div className="space-y-2">
        {args && (
          <div className="border-b border-border-subtle pb-2">
            <p className="mb-1 font-medium text-foreground">Arguments</p>
            <pre className="whitespace-pre-wrap">{JSON.stringify(args, null, 2)}</pre>
          </div>
        )}
        <div>
          <p className="mb-1 font-medium text-foreground">{failed ? 'Error' : 'Result'}</p>
          <pre className={failed ? 'whitespace-pre-wrap text-destructive' : 'whitespace-pre-wrap'}>
            {result || '(No output)'}
          </pre>
          {truncated && <p>Result truncated.</p>}
        </div>
      </div>
    )
  }
}

export { getMcpTrace }
