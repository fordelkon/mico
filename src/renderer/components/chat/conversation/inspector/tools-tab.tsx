import type { ContextProjectionSnapshot } from '@mico/protocol'
import * as React from 'react'
import { formatPercent, formatTokens } from '../context-projection-shared'

const InspectorToolsTab = React.memo(function InspectorToolsTab({
  detail
}: {
  detail: ContextProjectionSnapshot
}): React.JSX.Element {
  const { measurement, pipeline, tools } = detail
  const { sortedTools, totalToolTokens } = React.useMemo(() => {
    const sorted = tools.toSorted((a, b) => b.tokens - a.tokens)
    let total = 0
    for (const tool of sorted) total += tool.tokens
    return { sortedTools: sorted, totalToolTokens: total }
  }, [tools])

  return (
    <div className="space-y-3 px-3 py-3">
      {pipeline.toolsPinnedForCache && (
        <p className="rounded-lg bg-surface-well/45 px-3 py-2 text-[11px] text-text-secondary">
          Tools stayed pinned at Token 0 with <code className="font-mono">toolChoice=none</code> to
          preserve the provider KV cache on this tool-disallowed step.
        </p>
      )}
      {!pipeline.toolsAllowed &&
        !pipeline.toolsPinnedForCache &&
        sortedTools.length === 0 &&
        pipeline.wireProtocol === 'ollama' && (
          <p className="rounded-lg bg-surface-well/45 px-3 py-2 text-[11px] text-text-secondary">
            Tool schemas were omitted on this Ollama request because tool use was disabled on this
            step.
          </p>
        )}
      {measurement.schemaTruncated && (
        <p className="rounded-lg bg-surface-well/45 px-3 py-2 text-[11px] text-warning">
          Tool schema token estimation hit the node cap; displayed counts are lower bounds.
        </p>
      )}
      {sortedTools.length === 0 ? (
        <p className="py-8 text-center text-[11px] text-text-tertiary">
          No tools were attached to this model request.
        </p>
      ) : (
        <ul className="divide-y divide-border-hairline rounded-lg bg-surface-well/45 px-3 py-1">
          {sortedTools.map((tool) => {
            const sharePct =
              totalToolTokens > 0 ? Math.min(100, (tool.tokens / totalToolTokens) * 100) : 0
            return (
              <li key={tool.name} className="space-y-1.5 py-2 first:pt-1 last:pb-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-mono text-xs font-medium text-foreground">
                    {tool.name}
                  </span>
                  <span className="shrink-0 text-[11px] text-text-secondary tabular-nums">
                    {formatTokens(tool.tokens)} tok ({formatPercent(tool.tokens, totalToolTokens)})
                  </span>
                </div>
                <div
                  aria-hidden="true"
                  className="h-1 w-full overflow-hidden rounded-full bg-surface-well-strong"
                >
                  <div
                    className="h-full rounded-full bg-brand/70"
                    style={{ width: `${sharePct}%` }}
                  />
                </div>
                {tool.descriptionPreview && (
                  <p className="line-clamp-2 text-[11px] text-text-tertiary">
                    {tool.descriptionPreview}
                  </p>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
})

export { InspectorToolsTab }
