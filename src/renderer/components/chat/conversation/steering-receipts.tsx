import type { SteeringReceipt } from '@mico/coding-agent/contracts'
import { Badge, Button, IconSwap, IconTooltipButton } from '@mico/ui'
import type { MicoUIMessage } from '@renderer/types/chat'
import { CheckIcon, CircleMinusIcon, Clock3Icon, CopyIcon } from 'lucide-react'
import * as React from 'react'

const EMPTY_RECEIPT_GROUPS: ReadonlyMap<string, SteeringReceipt[]> = new Map()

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
  const [copied, setCopied] = React.useState<boolean>()
  const [expanded, setExpanded] = React.useState(false)
  const long = receipt.text.length > 220 || receipt.text.split('\n').length > 3
  const isCopied = copied === true

  React.useEffect(() => {
    if (copied === undefined) return
    const timer = window.setTimeout(() => setCopied(undefined), 2500)
    return () => window.clearTimeout(timer)
  }, [copied])

  return (
    <aside
      aria-label="Reply correction"
      className="mt-2.5 w-full rounded-xl border border-border-subtle bg-surface-secondary/60 px-3.5 py-2.5 text-text-primary"
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
        <span className="text-xs font-medium text-text-secondary">Correction</span>
        {receipt.status === 'applied' ? (
          <span className="text-xs text-text-tertiary">Applied</span>
        ) : receipt.status === 'pending' ? (
          <Badge className="font-normal" ink={false} size="sm" variant="warning">
            <Clock3Icon aria-hidden="true" />
            Pending
          </Badge>
        ) : (
          <Badge
            className="bg-surface-primary/65 font-normal text-text-secondary"
            ink={false}
            size="sm"
            variant="outline"
          >
            <CircleMinusIcon aria-hidden="true" />
            Not applied
          </Badge>
        )}
        <IconTooltipButton
          className="ml-auto text-text-tertiary hover:text-text-primary"
          icon={
            <IconSwap
              from={<CopyIcon aria-hidden="true" />}
              state={isCopied ? 'to' : 'from'}
              to={<CheckIcon aria-hidden="true" className="text-success" />}
            />
          }
          ink={false}
          label="Copy correction"
          size="icon-xs"
          tooltip={isCopied ? 'Copied' : 'Copy correction'}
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
        <Button
          aria-expanded={expanded}
          className="mt-1 -ml-2 text-text-secondary"
          ink={false}
          size="xs"
          type="button"
          variant="ghost"
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? 'Show less' : 'Show more'}
        </Button>
      )}
      {receipt.status === 'expired' && (
        <p className="mt-1.5 text-xs text-text-secondary">Reply ended before this was applied.</p>
      )}
      <span aria-live="polite" className={copied === false ? 'text-xs' : 'sr-only'}>
        {copied === false ? 'Could not copy.' : isCopied ? 'Copied' : ''}
      </span>
    </aside>
  )
})

export { groupReceipts, SteeringReceiptRow }
