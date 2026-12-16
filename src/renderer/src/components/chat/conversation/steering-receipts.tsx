import type { SteeringReceipt } from '@mico/coding-agent/contracts'
import { IconTooltipButton } from '@mico/ui'
import type { MicoUIMessage } from '@renderer/types/chat'
import { CheckIcon, CircleMinusIcon, Clock3Icon, CopyIcon, CornerDownRightIcon } from 'lucide-react'
import * as React from 'react'

const EMPTY_RECEIPT_GROUPS: ReadonlyMap<string, SteeringReceipt[]> = new Map()

const states = {
  pending: { label: 'Waiting for the next model step', Icon: Clock3Icon },
  applied: { label: 'Applied to this reply', Icon: CheckIcon },
  expired: { label: 'Not applied', Icon: CircleMinusIcon }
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
  const { label, Icon } = states[receipt.status]
  const [copied, setCopied] = React.useState<boolean>()
  const [expanded, setExpanded] = React.useState(false)
  const long = receipt.text.length > 220 || receipt.text.split('\n').length > 3
  React.useEffect(() => {
    if (copied === undefined) return
    const timer = window.setTimeout(() => setCopied(undefined), 2500)
    return () => window.clearTimeout(timer)
  }, [copied])
  return (
    <div className="mt-3 ml-auto max-w-[min(90%,36rem)] w-fit rounded-xl bg-chat-user px-3 py-2 text-chat-user-foreground">
      <div className="flex flex-wrap items-center gap-x-1.5 text-xs">
        <CornerDownRightIcon aria-hidden="true" className="size-3.5" />
        <span className="font-medium">Correction</span>
        <Icon aria-hidden="true" className="ml-1 size-3.5" />
        <span>{label}</span>
        <IconTooltipButton
          size="icon-xs"
          label="Copy correction"
          className="ml-auto"
          icon={copied ? <CheckIcon aria-hidden="true" /> : <CopyIcon aria-hidden="true" />}
          onClick={() =>
            void navigator.clipboard.writeText(receipt.text).then(
              () => setCopied(true),
              () => setCopied(false)
            )
          }
        />
      </div>
      <p className="mt-0.5 whitespace-pre-wrap wrap-anywhere text-sm">
        {long && !expanded
          ? receipt.text.split('\n').slice(0, 3).join('\n').slice(0, 220) + '…'
          : receipt.text}
      </p>
      {long && (
        <button
          className="mt-1 text-xs underline underline-offset-2"
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? 'Show less' : 'Show full correction'}
        </button>
      )}
      {receipt.status === 'expired' && (
        <p className="mt-1 text-xs">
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
    </div>
  )
})

export { groupReceipts, SteeringReceiptRow }
