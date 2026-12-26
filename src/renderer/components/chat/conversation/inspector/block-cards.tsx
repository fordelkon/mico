import type {
  ContextProjectionCheckpointSections,
  ContextProjectionMemorySlots,
  ContextProjectionPromptSection
} from '@mico/protocol'
import { cn } from '@mico/ui/lib/utils'
import type * as React from 'react'
import {
  formatBytes,
  formatPercent,
  formatTokens,
  MEMORY_DRIFT_KEYS,
  MEMORY_DRIFT_META,
  MEMORY_SLOT_LABEL,
  type MemoryDriftKey
} from '../context-projection-shared'

const MEMORY_DRIFT_TEXT_CLASS = {
  fresh: 'text-success',
  moved: 'text-text-secondary',
  changed: 'text-warning',
  unresolved: 'text-warning',
  missing: 'text-destructive',
  unverified: 'text-text-tertiary'
} as const satisfies Record<MemoryDriftKey, string>

function SystemPromptSectionsCard({
  sections
}: {
  sections: readonly ContextProjectionPromptSection[]
}): React.JSX.Element {
  const totalTokens = sections.reduce((sum, section) => sum + section.tokens, 0)
  return (
    <div className="space-y-1.5 rounded-lg bg-surface-well/45 px-3 py-2.5">
      <div className="flex items-center justify-between gap-2 text-[11px]">
        <span className="font-medium text-foreground">System prompt sections</span>
        <span className="text-text-tertiary tabular-nums">
          {formatTokens(totalTokens)} tok across {sections.length}{' '}
          {sections.length === 1 ? 'section' : 'sections'}
        </span>
      </div>
      <ul className="space-y-1.5">
        {sections.map((section) => {
          const widthPct = totalTokens > 0 ? Math.min(100, (section.tokens / totalTokens) * 100) : 0
          return (
            <li key={section.id} className="space-y-1">
              <div className="flex items-center justify-between gap-2 text-[11px] tabular-nums">
                <span className="min-w-0 truncate text-text-secondary">{section.title}</span>
                <span className="shrink-0 text-text-tertiary">
                  {formatTokens(section.tokens)} tok ({formatPercent(section.tokens, totalTokens)})
                </span>
              </div>
              <div
                aria-hidden="true"
                className="h-1 w-full overflow-hidden rounded-full bg-surface-well-strong"
              >
                <div
                  className="h-full rounded-full bg-brand/70"
                  style={{ width: `${widthPct}%` }}
                />
              </div>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function MemorySlotsCard({
  memorySlots
}: {
  memorySlots: ContextProjectionMemorySlots
}): React.JSX.Element {
  const activeDrifts = MEMORY_DRIFT_KEYS.filter((key) => memorySlots.drift[key] > 0)
  return (
    <div className="space-y-2 rounded-lg bg-surface-well/45 px-3 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] tabular-nums">
        <span className="font-medium text-foreground">Recalled memory slots</span>
        <span className="text-text-tertiary">
          {memorySlots.totalRecords} {memorySlots.totalRecords === 1 ? 'record' : 'records'},{' '}
          {formatBytes(memorySlots.totalBytes)}
        </span>
      </div>

      {memorySlots.unavailable && (
        <p className="text-[11px] text-warning">Memory store was unavailable on this step.</p>
      )}

      {memorySlots.slots.length > 0 && (
        <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
          {memorySlots.slots.map((entry) => (
            <div
              key={entry.slot}
              className="rounded-md bg-surface-primary/70 px-2 py-1.5 text-[11px] tabular-nums"
            >
              <div className="text-text-tertiary">{MEMORY_SLOT_LABEL[entry.slot]}</div>
              <div className="font-medium text-foreground">
                {entry.count} ({formatBytes(entry.bytes)})
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px]">
        <span className="text-text-tertiary">Evidence drift:</span>
        {activeDrifts.length === 0 ? (
          <span className="text-text-secondary">No drift signals</span>
        ) : (
          activeDrifts.map((key) => {
            const meta = MEMORY_DRIFT_META[key]
            return (
              <span
                key={key}
                className={cn('font-medium tabular-nums', MEMORY_DRIFT_TEXT_CLASS[key])}
              >
                {meta.label} {memorySlots.drift[key]}
              </span>
            )
          })
        )}
      </div>
    </div>
  )
}

function CheckpointSectionsCard({
  sections
}: {
  sections: ContextProjectionCheckpointSections
}): React.JSX.Element {
  const counts: readonly (readonly [string, number])[] = [
    ['Pinned constraints', sections.pinnedConstraints],
    ['Read files', sections.readFiles],
    ['Modified files', sections.modifiedFiles],
    ['Verified dead ends', sections.verifiedDeadEnds],
    ['Eviction landmarks', sections.evictionLandmarks],
    ...(sections.retainedHandles !== undefined
      ? ([['Retained handles', sections.retainedHandles]] as const)
      : [])
  ]
  return (
    <div className="space-y-1.5 rounded-lg bg-surface-well/45 px-3 py-2.5">
      <div className="text-[11px] font-medium text-foreground">Compaction XML summary</div>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-[11px] tabular-nums sm:grid-cols-3">
        {counts.map(([label, value]) => (
          <div key={label} className="flex items-center justify-between gap-2">
            <dt className="text-text-tertiary">{label}</dt>
            <dd className="font-medium text-foreground">{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  )
}

export { CheckpointSectionsCard, MemorySlotsCard, SystemPromptSectionsCard }
