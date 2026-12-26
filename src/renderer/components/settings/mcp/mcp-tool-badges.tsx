import { Badge, Collapsible, CollapsibleContent, CollapsibleTrigger } from '@mico/ui'
import type { McpToolAnnotations, McpToolInputSummary } from '@shared/ipc/schemas/mcp'
import { ChevronRightIcon } from 'lucide-react'
import type * as React from 'react'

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

export { ToolAnnotationBadges, ToolInputSummaryDisclosure }
