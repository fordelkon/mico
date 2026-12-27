import type { SteeringReceipt } from '@mico/protocol'
import { Badge, Button, IconSwap, IconTooltipButton } from '@mico/ui'
import type { MicoUIMessage } from '@renderer/types/chat'
import { CheckIcon, CircleMinusIcon, Clock3Icon, CopyIcon, SignpostIcon } from 'lucide-react'
import * as React from 'react'

const EMPTY_RECEIPT_GROUPS: ReadonlyMap<string, SteeringReceipt[]> = new Map()
const EMPTY_EMBEDDED_IDS: readonly string[] = Object.freeze([])

type CachedEmbeddedSteeringIds = {
  readonly ids: readonly string[]
  readonly lastPart: MicoUIMessage['parts'][number] | undefined
  readonly parts: MicoUIMessage['parts']
  readonly partsLength: number
}

const embeddedSteeringIdsCache = new WeakMap<MicoUIMessage, CachedEmbeddedSteeringIds>()

function getEmbeddedSteeringIds(message: MicoUIMessage, isTailMessage: boolean): readonly string[] {
  const parts = message.parts
  const partsLength = parts.length
  const lastPart = partsLength > 0 ? parts[partsLength - 1] : undefined

  const cached = embeddedSteeringIdsCache.get(message)
  if (
    cached &&
    cached.parts === parts &&
    cached.partsLength === partsLength &&
    cached.lastPart === lastPart
  ) {
    return cached.ids
  }

  let ids: string[] | null = null
  for (const part of parts) {
    if (part.type === 'data-steering') {
      ids ??= []
      ids.push(part.data.id)
    }
  }
  const resolved: readonly string[] = ids ? Object.freeze(ids) : EMPTY_EMBEDDED_IDS
  if (!isTailMessage || message.role !== 'assistant') {
    embeddedSteeringIdsCache.set(message, {
      ids: resolved,
      lastPart,
      parts,
      partsLength
    })
  }
  return resolved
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
  const tailIndex = messages.length - 1
  for (let index = 0; index <= tailIndex; index += 1) {
    const message = messages[index]
    const embeddedIds = getEmbeddedSteeringIds(message, index === tailIndex)
    for (const id of embeddedIds) embedded.add(id)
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
      className="mt-2 ml-auto w-fit max-w-[85%] min-w-44 rounded-(--radius-message) border border-border-subtle bg-chat-user/75 px-3 py-2 text-text-primary"
    >
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs">
        <SignpostIcon aria-hidden="true" className="size-3.5 shrink-0 text-text-tertiary" />
        <span className="text-xs font-medium text-text-secondary">Correction</span>
        {receipt.status === 'applied' ? (
          <span className="rounded-full bg-surface-primary/70 px-1.5 py-0.5 text-[11px] leading-none text-text-tertiary">
            Applied
          </span>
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
      <p className="mt-1 whitespace-pre-wrap wrap-break-word text-[13px] leading-[1.55] text-text-primary">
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
