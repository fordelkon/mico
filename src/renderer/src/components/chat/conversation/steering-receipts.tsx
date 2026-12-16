import type { SteeringReceipt } from '@mico/coding-agent/contracts'
import { Badge, IconTooltipButton, Paper } from '@mico/ui'
import type { MicoUIMessage } from '@renderer/types/chat'
import { CheckIcon, CircleMinusIcon, Clock3Icon, CopyIcon, CornerDownRightIcon } from 'lucide-react'
import * as React from 'react'

const EMPTY_RECEIPT_GROUPS: ReadonlyMap<string, SteeringReceipt[]> = new Map()

const states = {
  pending: {
    label: 'Waiting for the next model step',
    badgeVariant: 'warning' as const,
    Icon: Clock3Icon
  },
  applied: {
    label: 'Applied to this reply',
    badgeVariant: 'success' as const,
    Icon: CheckIcon
  },
  expired: {
    label: 'Not applied',
    badgeVariant: 'outline' as const,
    Icon: CircleMinusIcon
  }
}

// A turn may end before an assistant bubble exists. Keep receipts next to the
// last message of their own turn without inserting synthetic SDK messages.
function groupReceipts(
  messages: readonly MicoUIMessage[],
  receipts?: readonly SteeringReceipt[]
): ReadonlyMap<string, SteeringReceipt[]> {
  if (!receipts?.length) return EMPTY_RECEIPT_GROUPS
  const groups = new Map<string, SteeringReceipt[]>()
  const tails: string[] = []
  const embedded = new Set<string>()
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type === 'data-steering') embedded.add(part.data.id)
    }
    if (message.role === 'user') tails.push(message.id)
    else if (tails.length) tails[tails.length - 1] = message.id
  }
  for (const receipt of receipts) {
    const id = tails[receipt.turnOrdinal - 1]
    if (!id || embedded.has(receipt.id)) continue
    const group = groups.get(id)
    if (group) group.push(receipt)
    else groups.set(id, [receipt])
  }
  return groups
}

const SteeringReceiptRow = React.memo(function SteeringReceiptRow({
  receipt
}: {
  receipt: SteeringReceipt
}): React.JSX.Element {
  const { label, badgeVariant, Icon } = states[receipt.status]
  const [copied, setCopied] = React.useState<boolean>()
  const [expanded, setExpanded] = React.useState(false)
  const long = receipt.text.length > 220 || receipt.text.split('\n').length > 3
  React.useEffect(() => {
    if (copied === undefined) return
    const timer = window.setTimeout(() => setCopied(undefined), 2500)
    return () => window.clearTimeout(timer)
  }, [copied])
  return (
    <Paper
      aria-label="Reply correction"
      as="aside"
      className="mt-2.5 max-w-[min(94%,38rem)] rounded-l-none rounded-r-lg border border-border-subtle/80 border-l-2 border-l-brand/65 bg-surface-secondary/55 px-3 py-2 text-text-primary before:hidden"
      ink={false}
      shadow="none"
      stock="note"
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
        <span className="inline-flex items-center gap-1 text-[11px] font-semibold tracking-wide text-text-secondary">
          <CornerDownRightIcon aria-hidden="true" className="size-3.5 text-brand" />
          Correction
        </span>
        <Badge
          className={
            receipt.status === 'expired'
              ? 'bg-surface-primary/65 font-normal text-text-secondary'
              : 'font-normal'
          }
          ink={false}
          size="sm"
          variant={badgeVariant}
        >
          <Icon aria-hidden="true" />
          {label}
        </Badge>
        <IconTooltipButton
          className="ml-auto text-text-tertiary hover:text-text-primary"
          icon={copied ? <CheckIcon aria-hidden="true" /> : <CopyIcon aria-hidden="true" />}
          ink={false}
          label="Copy correction"
          size="icon-xs"
          onClick={() =>
            void navigator.clipboard.writeText(receipt.text).then(
              () => setCopied(true),
              () => setCopied(false)
            )
          }
        />
      </div>
      <p className="mt-1.5 whitespace-pre-wrap wrap-anywhere text-sm leading-relaxed text-text-primary">
        {long && !expanded
          ? receipt.text.split('\n').slice(0, 3).join('\n').slice(0, 220) + '…'
          : receipt.text}
      </p>
      {long && (
        <button
          aria-expanded={expanded}
          className="mt-1 text-xs text-text-secondary underline underline-offset-2 hover:text-text-primary"
          type="button"
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? 'Show less' : 'Show full correction'}
        </button>
      )}
      {receipt.status === 'expired' && (
        <p className="mt-1.5 text-xs text-text-secondary">
          The reply ended before this could be used. Copy it to send again.
        </p>
      )}
      <span aria-live="polite" className={copied === false ? 'text-xs' : 'sr-only'}>
        {copied === false
          ? 'Copy failed. Select and copy the text manually.'
          : copied
            ? 'Copied'
            : ''}
      </span>
    </Paper>
  )
})

export { groupReceipts, SteeringReceiptRow }
