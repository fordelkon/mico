import { Badge, IconTooltipButton } from '@mico/ui'
import type { MemoryItem } from '@shared/ipc/schemas/memory'
import { ChevronRight, History, Pin, Trash2 } from 'lucide-react'
import type * as React from 'react'

import { categoryLabels, exceptionDriftBadges } from './memory-constants'
import { formatProvenance, formatTimestamp } from './memory-evidence'

function MemoryConditions({
  record
}: {
  record: Pick<MemoryItem, 'conditions' | 'exceptions'>
}): React.JSX.Element {
  return (
    <>
      {record.conditions?.length ? (
        <p className="text-xs text-text-secondary wrap-anywhere">
          Applies when · {record.conditions.join(' · ')}
        </p>
      ) : null}
      {record.exceptions?.length ? (
        <p className="text-xs text-text-secondary wrap-anywhere">
          Except · {record.exceptions.join(' · ')}
        </p>
      ) : null}
    </>
  )
}

interface MemoryRecordCardProps {
  item: MemoryItem
  busy: boolean
  onEdit: (item: MemoryItem) => void
  onHistory: (item: MemoryItem) => void
  onForget: (item: MemoryItem) => void
}

function MemoryRecordCard({
  item,
  busy,
  onEdit,
  onHistory,
  onForget
}: MemoryRecordCardProps): React.JSX.Element {
  const rejected = item.verificationState === 'rejected'
  const driftBadge =
    item.driftState && item.driftState !== 'fresh' && item.driftState !== 'unverified'
      ? exceptionDriftBadges[item.driftState]
      : undefined

  return (
    <div
      className="group/memory-row flex min-w-0 cursor-pointer items-center justify-between gap-3 px-4 py-3 transition-colors duration-150 ease-ll-out hover:bg-surface-hover/60 motion-reduce:transition-none"
      onClick={(event) => {
        if (event.target instanceof Element && event.target.closest('button')) return
        if (!busy) onEdit(item)
      }}
    >
      <button
        aria-label={`Edit ${item.summary}`}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        disabled={busy}
        onClick={() => onEdit(item)}
        type="button"
      >
        <span className="min-w-0 flex-1 space-y-1 wrap-anywhere">
          <span className="flex flex-wrap items-center gap-1.5">
            {item.pinned ? (
              <Pin aria-hidden="true" className="size-3.5 shrink-0 text-brand" />
            ) : null}
            <span className="text-sm font-medium text-text-primary">{item.summary}</span>
            {rejected ? (
              <Badge ink={false} size="sm" variant="destructive">
                Rejected
              </Badge>
            ) : null}
            {driftBadge ? (
              <Badge ink={false} size="sm" title={item.driftDetail} variant={driftBadge.variant}>
                {driftBadge.label}
              </Badge>
            ) : null}
          </span>
          <span className="line-clamp-2 block whitespace-pre-wrap text-[13px] leading-relaxed text-text-secondary">
            {item.content}
          </span>
          {item.driftDetail && driftBadge ? (
            <span className="block text-xs text-warning">{item.driftDetail}</span>
          ) : null}
          <span className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-text-tertiary">
            <span className="font-mono text-[11px] text-text-secondary">{item.key}</span>
            <span>{categoryLabels[item.category]}</span>
            <span>{formatProvenance(item.provenance?.sourceKind)}</span>
            <span>Updated {formatTimestamp(item.updatedAt)}</span>
            {item.taintLevel === 'untrusted_context' && (
              <span className="text-warning">Untrusted context</span>
            )}
            {item.driftState === 'unverified' && item.evidence?.length ? (
              <span>File unverified</span>
            ) : null}
          </span>
        </span>
        <ChevronRight
          aria-hidden="true"
          className="size-3.5 shrink-0 text-text-tertiary transition-colors duration-150 ease-ll-out group-hover/memory-row:text-text-secondary motion-reduce:transition-none"
        />
      </button>
      <div className="flex shrink-0 items-center gap-1">
        <IconTooltipButton
          className="rounded-lg text-text-secondary transition-[background-color,color] duration-150 ease-ll-out hover:bg-surface-hover hover:text-text-primary motion-reduce:transition-none"
          disabled={busy}
          icon={<History aria-hidden="true" className="size-3.5" />}
          ink={false}
          label={`History for ${item.summary}`}
          onClick={() => onHistory(item)}
          size="icon-sm"
          tooltip="Version history"
          type="button"
          variant="ghost"
        />
        <IconTooltipButton
          className="rounded-lg text-text-secondary transition-[background-color,color] duration-150 ease-ll-out hover:bg-danger-surface hover:text-danger motion-reduce:transition-none"
          disabled={busy}
          icon={<Trash2 aria-hidden="true" className="size-3.5" />}
          ink={false}
          label={`Forget ${item.summary}`}
          onClick={() => onForget(item)}
          size="icon-sm"
          tooltip="Forget memory"
          type="button"
          variant="ghost"
        />
      </div>
    </div>
  )
}

export { MemoryConditions, MemoryRecordCard }
