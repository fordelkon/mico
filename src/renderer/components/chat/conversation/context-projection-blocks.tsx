import type {
  ContextProjectionArtifactPreview,
  ContextProjectionBlock,
  ContextProjectionCheckpointSections,
  ContextProjectionMemorySlots,
  ContextProjectionPart,
  ContextProjectionPipelineSummary,
  ContextProjectionPromptSection
} from '@mico/coding-agent/contracts'
import { Button, IconTooltipButton, Spinner } from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import {
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  FileDiffIcon,
  Maximize2Icon,
  Minimize2Icon
} from 'lucide-react'
import * as React from 'react'
import {
  BUCKET_SWATCH_BY_KEY,
  formatBytes,
  formatCompactTokens,
  formatPercent,
  formatTokens,
  MEMORY_DRIFT_KEYS,
  MEMORY_DRIFT_META,
  MEMORY_SLOT_LABEL,
  type MemoryDriftKey,
  RING_META,
  TRANSFORM_LABEL
} from './context-projection-shared'

interface DiffStatusMeta {
  readonly label: string
  readonly className: string
}

interface RawPreviewState {
  readonly status: 'idle' | 'loading' | 'loaded' | 'failed'
  readonly preview: ContextProjectionArtifactPreview | null
}

const MEMORY_DRIFT_TEXT_CLASS = {
  fresh: 'text-success',
  moved: 'text-text-secondary',
  changed: 'text-warning',
  unresolved: 'text-warning',
  missing: 'text-destructive',
  unverified: 'text-text-tertiary'
} as const satisfies Record<MemoryDriftKey, string>

function getBlockTokens(block: ContextProjectionBlock): number {
  return block.calibratedTokens ?? block.estimatedTokens
}

function getPartTokens(part: ContextProjectionPart): number {
  return part.calibratedTokens ?? part.estimatedTokens
}

function isCachedPrefixBlock(block: ContextProjectionBlock): boolean {
  if (block.cacheStatus === 'cached_prefix') return true
  if (block.cacheStatus !== undefined) return false
  return block.cacheStable === true
}

function tryFormatJson(text: string): string | null {
  const trimmed = text.trim()
  if (!trimmed || trimmed.length > 200_000) return null
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2)
  } catch {
    return null
  }
}

function getDiffStatusMeta(status: ContextProjectionBlock['diffStatus']): DiffStatusMeta | null {
  if (status === 'added') return { label: 'Added', className: 'font-medium text-success' }
  if (status === 'modified') return { label: 'Modified', className: 'font-medium text-warning' }
  if (status === 'compressed') return { label: 'Compressed', className: 'text-text-secondary' }
  return null
}

function CopyButton({
  getText,
  label
}: {
  getText: () => string
  label: string
}): React.JSX.Element {
  const [status, setStatus] = React.useState<'idle' | 'copied' | 'failed'>('idle')
  const timerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)

  React.useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current)
    }
  }, [])

  const scheduleReset = (): void => {
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => setStatus('idle'), 1_500)
  }

  const handleCopy = (): void => {
    const text = getText()
    if (!navigator.clipboard?.writeText) {
      setStatus('failed')
      scheduleReset()
      return
    }
    void navigator.clipboard.writeText(text).then(
      () => {
        setStatus('copied')
        scheduleReset()
      },
      () => {
        setStatus('failed')
        scheduleReset()
      }
    )
  }

  const visibleLabel =
    status === 'copied' ? 'Copied' : status === 'failed' ? 'Could not copy' : label

  return (
    <span className="inline-flex items-center">
      <Button
        aria-label={visibleLabel}
        className="h-6 gap-1 px-1.5 text-[11px] text-text-secondary transition-colors motion-reduce:transition-none"
        ink={false}
        size="xs"
        type="button"
        variant="ghost"
        onClick={handleCopy}
      >
        {status === 'copied' ? (
          <CheckIcon aria-hidden="true" className="size-3 text-success" />
        ) : (
          <CopyIcon aria-hidden="true" className="size-3" />
        )}
        <span>{visibleLabel}</span>
      </Button>
      <span aria-live="polite" className="sr-only">
        {status === 'copied' ? 'Copied' : status === 'failed' ? 'Could not copy' : ''}
      </span>
    </span>
  )
}

function CopyIconButton({
  getText,
  label
}: {
  getText: () => string
  label: string
}): React.JSX.Element {
  const [status, setStatus] = React.useState<'idle' | 'copied' | 'failed'>('idle')
  const timerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)

  React.useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current)
    }
  }, [])

  const scheduleReset = (): void => {
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => setStatus('idle'), 1_500)
  }

  const handleCopy = (): void => {
    const text = getText()
    if (!navigator.clipboard?.writeText) {
      setStatus('failed')
      scheduleReset()
      return
    }
    void navigator.clipboard.writeText(text).then(
      () => {
        setStatus('copied')
        scheduleReset()
      },
      () => {
        setStatus('failed')
        scheduleReset()
      }
    )
  }

  const resolvedTooltip =
    status === 'copied' ? 'Copied' : status === 'failed' ? 'Could not copy' : label

  return (
    <span className="inline-flex items-center">
      <IconTooltipButton
        className="size-6 rounded-md text-text-secondary hover:bg-surface-hover hover:text-foreground"
        icon={
          status === 'copied' ? (
            <CheckIcon aria-hidden="true" className="size-3 text-success" />
          ) : (
            <CopyIcon aria-hidden="true" className="size-3" />
          )
        }
        ink={false}
        label={resolvedTooltip}
        size="icon-xs"
        tooltip={resolvedTooltip}
        tooltipSide="bottom"
        type="button"
        onClick={handleCopy}
      />
      <span aria-live="polite" className="sr-only">
        {status === 'copied' ? 'Copied' : status === 'failed' ? 'Could not copy' : ''}
      </span>
    </span>
  )
}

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

function ProjectionPartCard({
  sessionId,
  part
}: {
  sessionId: string
  part: ContextProjectionPart
}): React.JSX.Element {
  const prettyProjected = React.useMemo(() => tryFormatJson(part.text), [part.text])
  const [formatMode, setFormatMode] = React.useState<'pretty' | 'raw'>('pretty')
  const [expandedHeight, setExpandedHeight] = React.useState(false)
  const [viewSource, setViewSource] = React.useState<'projected' | 'raw_cas'>('projected')
  const [rawState, setRawState] = React.useState<RawPreviewState>({
    status: 'idle',
    preview: null
  })

  const canReadArtifact = Boolean(part.artifactHandle && window.api?.sessions?.readArtifactPreview)

  const loadRawPreview = React.useCallback(async (): Promise<void> => {
    const handle = part.artifactHandle
    const reader = window.api?.sessions?.readArtifactPreview
    if (!handle || !reader) return
    setViewSource('raw_cas')
    setRawState({ status: 'loading', preview: null })
    try {
      const preview = await reader({ sessionId, handle })
      setRawState({ status: 'loaded', preview })
    } catch {
      setRawState({ status: 'failed', preview: null })
    }
  }, [part.artifactHandle, sessionId])

  const handleCompareRawClick = (): void => {
    if (rawState.status === 'loaded') {
      setViewSource((prev) => (prev === 'raw_cas' ? 'projected' : 'raw_cas'))
      return
    }
    void loadRawPreview()
  }

  const partTokens = getPartTokens(part)
  const partSavedTokens =
    part.originalTokens !== undefined && part.originalTokens > partTokens
      ? part.originalTokens - partTokens
      : 0
  const savedBytes = Math.max(0, part.rawBytes - part.projectedBytes)
  const savedBytesPct =
    savedBytes > 0 && part.rawBytes > 0 ? Math.round((savedBytes * 100) / part.rawBytes) : 0
  const showCompressionStrip = savedBytes > 0 || partSavedTokens > 0
  const projectedRatioPct =
    part.rawBytes > 0
      ? Math.max(2, Math.min(100, (part.projectedBytes / part.rawBytes) * 100))
      : 100

  const prettyRawCas = React.useMemo(
    () => (rawState.preview ? tryFormatJson(rawState.preview.text) : null),
    [rawState.preview]
  )

  const activePrettyAvailable =
    viewSource === 'raw_cas' ? prettyRawCas !== null : prettyProjected !== null
  const activeDisplayText =
    viewSource === 'raw_cas'
      ? rawState.preview
        ? formatMode === 'pretty' && prettyRawCas !== null
          ? prettyRawCas
          : rawState.preview.text
        : ''
      : formatMode === 'pretty' && prettyProjected !== null
        ? prettyProjected
        : part.text

  const ageLabel =
    part.inHotWindow === true
      ? part.observationAgeSteps !== undefined
        ? `Hot window (age ${part.observationAgeSteps})`
        : 'Hot window'
      : part.inHotWindow === false
        ? part.observationAgeSteps !== undefined
          ? `Cold (age ${part.observationAgeSteps})`
          : 'Cold'
        : part.observationAgeSteps !== undefined
          ? `Age ${part.observationAgeSteps}`
          : null

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-text-tertiary">
        <span className="font-mono font-medium text-foreground">{part.type}</span>
        {part.toolName && <span className="font-mono text-text-secondary">{part.toolName}</span>}
        {part.isError && <span className="font-medium text-destructive">Error</span>}
        {ageLabel && <span>{ageLabel}</span>}
        {part.latchedFromPriorStep && <span>Latched</span>}
        {part.hasMemoryHints && <span>Path memory hint injected</span>}
        {part.artifactHandle && <span className="font-mono">handle={part.artifactHandle}</span>}
        {part.foldSpanKey && <span className="font-mono">span={part.foldSpanKey}</span>}
        {part.redactedSecretsCount && part.redactedSecretsCount > 0 ? (
          <span className="font-medium text-warning">{part.redactedSecretsCount} redacted</span>
        ) : null}
        <span className="ml-auto tabular-nums">
          {formatTokens(partTokens)} tok
          {partSavedTokens > 0 && part.originalTokens !== undefined
            ? ` (from ${formatTokens(part.originalTokens)})`
            : ''}
        </span>
      </div>

      {part.crusherDetail && (
        <p className="text-[11px] text-text-secondary">{part.crusherDetail}</p>
      )}

      {showCompressionStrip && (
        <div className="space-y-1 text-[11px] tabular-nums">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-text-secondary">
              {formatBytes(part.rawBytes)} &rarr; {formatBytes(part.projectedBytes)}
              {savedBytesPct > 0 ? ` (-${savedBytesPct}% saved)` : ''}
            </span>
            {part.originalTokens !== undefined && (
              <span className="text-text-tertiary">
                {formatTokens(part.originalTokens)} &rarr; {formatTokens(partTokens)} tok
              </span>
            )}
          </div>
          <div
            aria-hidden="true"
            className="h-1 w-full overflow-hidden rounded-full bg-surface-well-strong"
          >
            <div
              className="h-full rounded-full bg-(--ll-tangerine)"
              style={{ width: `${projectedRatioPct}%` }}
            />
          </div>
        </div>
      )}

      <div className="overflow-hidden rounded-lg border border-border-hairline bg-code-body">
        <div className="flex flex-wrap items-center justify-between gap-1.5 border-b border-border-hairline bg-code-header px-2.5 py-1">
          <div className="flex flex-wrap items-center gap-1.5">
            {canReadArtifact && rawState.status !== 'loaded' && (
              <Button
                className="h-6 gap-1 px-1.5 text-[11px] text-text-secondary"
                disabled={rawState.status === 'loading'}
                ink={false}
                size="xs"
                type="button"
                variant="ghost"
                onClick={handleCompareRawClick}
              >
                <FileDiffIcon aria-hidden="true" className="size-3" />
                <span>Compare raw</span>
              </Button>
            )}
            {canReadArtifact && rawState.status === 'loaded' && (
              <div
                aria-label="Payload source view"
                className="inline-flex items-center rounded-md bg-surface-well-strong/80 p-0.5"
                role="group"
              >
                <button
                  aria-pressed={viewSource === 'projected'}
                  className={cn(
                    'cursor-pointer rounded-xs px-1.5 py-0.5 text-[11px] transition-colors focus-visible:outline-2 focus-visible:outline-ring motion-reduce:transition-none',
                    viewSource === 'projected'
                      ? 'bg-surface-primary font-medium text-foreground shadow-xs'
                      : 'text-text-tertiary hover:text-text-secondary'
                  )}
                  type="button"
                  onClick={() => setViewSource('projected')}
                >
                  Projected
                </button>
                <button
                  aria-pressed={viewSource === 'raw_cas'}
                  className={cn(
                    'cursor-pointer rounded-xs px-1.5 py-0.5 text-[11px] transition-colors focus-visible:outline-2 focus-visible:outline-ring motion-reduce:transition-none',
                    viewSource === 'raw_cas'
                      ? 'bg-surface-primary font-medium text-foreground shadow-xs'
                      : 'text-text-tertiary hover:text-text-secondary'
                  )}
                  type="button"
                  onClick={() => setViewSource('raw_cas')}
                >
                  Raw (CAS)
                </button>
              </div>
            )}
            {activePrettyAvailable && (
              <div
                aria-label="JSON format view"
                className="inline-flex items-center rounded-md bg-surface-well-strong/80 p-0.5"
                role="group"
              >
                <button
                  aria-pressed={formatMode === 'pretty'}
                  className={cn(
                    'cursor-pointer rounded-xs px-1.5 py-0.5 text-[11px] transition-colors focus-visible:outline-2 focus-visible:outline-ring motion-reduce:transition-none',
                    formatMode === 'pretty'
                      ? 'bg-surface-primary font-medium text-foreground shadow-xs'
                      : 'text-text-tertiary hover:text-text-secondary'
                  )}
                  type="button"
                  onClick={() => setFormatMode('pretty')}
                >
                  Pretty
                </button>
                <button
                  aria-pressed={formatMode === 'raw'}
                  className={cn(
                    'cursor-pointer rounded-xs px-1.5 py-0.5 text-[11px] transition-colors focus-visible:outline-2 focus-visible:outline-ring motion-reduce:transition-none',
                    formatMode === 'raw'
                      ? 'bg-surface-primary font-medium text-foreground shadow-xs'
                      : 'text-text-tertiary hover:text-text-secondary'
                  )}
                  type="button"
                  onClick={() => setFormatMode('raw')}
                >
                  Raw
                </button>
              </div>
            )}
          </div>

          <div className="flex items-center gap-1">
            <Button
              className="h-6 gap-1 px-1.5 text-[11px] text-text-secondary"
              ink={false}
              size="xs"
              type="button"
              variant="ghost"
              onClick={() => setExpandedHeight((prev) => !prev)}
            >
              {expandedHeight ? (
                <Minimize2Icon aria-hidden="true" className="size-3" />
              ) : (
                <Maximize2Icon aria-hidden="true" className="size-3" />
              )}
              <span>{expandedHeight ? 'Compact height' : 'Expand height'}</span>
            </Button>
            <CopyButton getText={() => activeDisplayText || part.text} label="Copy" />
          </div>
        </div>

        {viewSource === 'raw_cas' ? (
          rawState.status === 'loading' ? (
            <div
              className="flex items-center gap-2 p-2.5 text-[11px] text-text-secondary"
              role="status"
            >
              <Spinner aria-hidden="true" className="size-3.5 motion-reduce:animate-none" />
              <span>Loading raw CAS artifact…</span>
            </div>
          ) : rawState.status === 'failed' ? (
            <div
              className="flex items-center justify-between gap-2 p-2.5 text-[11px] text-destructive"
              role="alert"
            >
              <span>Could not load raw CAS artifact.</span>
              <Button
                ink={false}
                size="xs"
                type="button"
                variant="ghost"
                onClick={() => void loadRawPreview()}
              >
                Retry
              </Button>
            </div>
          ) : rawState.preview === null ? (
            <p className="p-2.5 text-[11px] text-text-tertiary">
              Original raw artifact is no longer available in CAS.
            </p>
          ) : (
            <div>
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 border-b border-border-hairline bg-surface-well/35 px-2.5 py-1 text-[11px] text-text-tertiary tabular-nums">
                <span>Raw CAS artifact ({formatBytes(rawState.preview.rawBytes)})</span>
                {rawState.preview.redactedSecretsCount > 0 && (
                  <span className="font-medium text-warning">
                    {rawState.preview.redactedSecretsCount} secrets redacted
                  </span>
                )}
                {rawState.preview.truncated && <span>Preview truncated</span>}
              </div>
              <pre
                aria-label="Raw CAS payload"
                className={cn(
                  expandedHeight ? 'max-h-[30rem]' : 'max-h-60',
                  'overflow-auto overscroll-contain whitespace-pre-wrap break-words p-2.5 font-mono text-[11px] leading-relaxed text-foreground focus-visible:outline-2 focus-visible:outline-ring'
                )}
                role="region"
                tabIndex={0}
              >
                {activeDisplayText || '(empty)'}
              </pre>
            </div>
          )
        ) : (
          <pre
            aria-label="Block payload"
            className={cn(
              expandedHeight ? 'max-h-[30rem]' : 'max-h-60',
              'overflow-auto overscroll-contain whitespace-pre-wrap break-words p-2.5 font-mono text-[11px] leading-relaxed text-foreground focus-visible:outline-2 focus-visible:outline-ring'
            )}
            role="region"
            tabIndex={0}
          >
            {activeDisplayText || '(empty)'}
          </pre>
        )}
      </div>

      {viewSource === 'projected' && part.truncated && (
        <p className="text-[11px] text-text-tertiary">
          Preview truncated for inspection (projected payload: {formatBytes(part.projectedBytes)}).
        </p>
      )}
    </div>
  )
}

function ProjectionBlockRow({
  sessionId,
  block,
  totalBlockTokens,
  expanded,
  onToggle,
  inCachedPrefix,
  isDivergencePoint,
  isAnthropicBreakpoint,
  isResponsesDeltaStart
}: {
  sessionId: string
  block: ContextProjectionBlock
  totalBlockTokens: number
  expanded: boolean
  onToggle: () => void
  inCachedPrefix: boolean
  isDivergencePoint: boolean
  isAnthropicBreakpoint: boolean
  isResponsesDeltaStart: boolean
}): React.JSX.Element {
  const ringInfo = RING_META[block.ring]
  const swatchClass = BUCKET_SWATCH_BY_KEY[block.bucket]
  const blockTokens = getBlockTokens(block)
  const savedBytes = Math.max(0, block.rawBytes - block.projectedBytes)
  const savedPercent =
    savedBytes > 0 && block.rawBytes > 0 ? Math.round((savedBytes * 100) / block.rawBytes) : 0
  const diffMeta = getDiffStatusMeta(block.diffStatus)

  const serializeBlock = (): string =>
    block.parts
      .map((part) => {
        const header =
          part.type === 'tool-call'
            ? `[tool-call ${part.toolName ?? ''} ${part.toolCallId ?? ''}]`
            : part.type === 'tool-result'
              ? `[tool-result ${part.toolName ?? ''} ${part.toolCallId ?? ''}${part.isError ? ' ERROR' : ''}]`
              : `[${part.type}]`
        return `${header}\n${part.text}`
      })
      .join('\n\n')

  return (
    <li className={cn(inCachedPrefix && 'bg-success/[0.03]')} data-projection-block={block.index}>
      <button
        aria-expanded={expanded}
        className="group flex w-full cursor-pointer items-start gap-2.5 px-3 py-2 text-left transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-ring motion-reduce:transition-none"
        type="button"
        onClick={onToggle}
      >
        <span
          aria-hidden="true"
          className={cn('mt-0.5 w-[2.5px] shrink-0 self-stretch rounded-full', swatchClass)}
        />
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex items-baseline justify-between gap-2">
            <div className="flex min-w-0 items-baseline gap-1.5">
              <span className="shrink-0 font-mono text-[11px] text-text-tertiary tabular-nums">
                #{block.index}
              </span>
              <span className="min-w-0 truncate text-xs font-medium text-foreground">
                {block.label}
              </span>
            </div>
            <div className="flex shrink-0 items-baseline gap-1.5 tabular-nums">
              <span className="text-xs font-medium text-foreground">
                {formatTokens(blockTokens)}
              </span>
              <span className="text-[11px] text-text-tertiary">
                {savedPercent > 0
                  ? `-${savedPercent}%`
                  : formatPercent(blockTokens, totalBlockTokens)}
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-text-tertiary">
            <span>{ringInfo.label}</span>
            <span className="font-mono">{block.role}</span>
            {block.detail && <span className="truncate">{block.detail}</span>}
            {block.transforms.map((transform) => (
              <span
                key={transform}
                className={
                  transform === 'anchor_stripped' || transform === 'sawtooth_phase2'
                    ? 'font-medium text-warning'
                    : 'text-text-secondary'
                }
              >
                {TRANSFORM_LABEL[transform]}
              </span>
            ))}
            {diffMeta && <span className={diffMeta.className}>{diffMeta.label}</span>}
            {isDivergencePoint && (
              <span className="font-medium text-warning">Prefix diverges here</span>
            )}
            {isAnthropicBreakpoint && <span className="text-success">Cache breakpoint</span>}
            {isResponsesDeltaStart && <span className="text-brand">Delta start</span>}
          </div>
        </div>
        <ChevronDownIcon
          aria-hidden="true"
          className={cn(
            'mt-0.5 size-3.5 shrink-0 text-text-tertiary transition-transform duration-150 motion-reduce:transition-none',
            expanded && 'rotate-180'
          )}
        />
      </button>

      {expanded && (
        <div className="space-y-2.5 px-3 pb-3 pt-1 pl-6">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-text-tertiary">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 tabular-nums">
              <span>
                Projected {formatBytes(block.projectedBytes)}
                {savedBytes > 0 ? ` (raw ${formatBytes(block.rawBytes)})` : ''}
              </span>
              <span>
                {block.parts.length} {block.parts.length === 1 ? 'part' : 'parts'}
              </span>
            </div>
            <CopyButton getText={serializeBlock} label="Copy block" />
          </div>

          {block.sections && block.sections.length > 0 && (
            <SystemPromptSectionsCard sections={block.sections} />
          )}

          {block.memorySlots && <MemorySlotsCard memorySlots={block.memorySlots} />}

          {block.checkpointSections && (
            <CheckpointSectionsCard sections={block.checkpointSections} />
          )}

          <div className="space-y-2.5">
            {block.parts.map((part, partIndex) => (
              <ProjectionPartCard
                key={`${block.index}-${partIndex}-${part.toolCallId ?? part.type}-${part.artifactHandle ?? ''}`}
                part={part}
                sessionId={sessionId}
              />
            ))}
          </div>
        </div>
      )}
    </li>
  )
}

function CacheBoundaryRule({
  pipeline,
  hasAnthropicBreakpoint
}: {
  pipeline: ContextProjectionPipelineSummary
  hasAnthropicBreakpoint: boolean
}): React.JSX.Element {
  if (pipeline.firstDivergenceIndex !== null) {
    return (
      <li role="presentation">
        <div className="bg-warning-surface/55 px-3 py-1.5 text-[11px] text-warning" role="note">
          <span className="font-medium">Prefix diverged at #{pipeline.firstDivergenceIndex}</span>
          {pipeline.stepDiff?.divergenceReason && (
            <span className="ml-1.5 text-text-secondary">{pipeline.stepDiff.divergenceReason}</span>
          )}
        </div>
      </li>
    )
  }

  if (pipeline.responsesDeltaStartIndex !== undefined) {
    return (
      <li className="px-3 py-1.5" role="presentation">
        <div className="flex items-center gap-2 text-[11px] text-text-tertiary">
          <span
            aria-hidden="true"
            className="h-px flex-1 border-t border-dashed border-border-default"
          />
          <span>OpenAI Responses delta boundary (from #{pipeline.responsesDeltaStartIndex})</span>
          <span
            aria-hidden="true"
            className="h-px flex-1 border-t border-dashed border-border-default"
          />
        </div>
      </li>
    )
  }

  return (
    <li className="px-3 py-1.5" role="presentation">
      <div className="flex items-center gap-2 text-[11px] text-text-tertiary">
        <span
          aria-hidden="true"
          className="h-px flex-1 border-t border-dashed border-border-default"
        />
        <span>
          Cache boundary / new step suffix below
          {hasAnthropicBreakpoint ? ' (Anthropic breakpoint)' : ''}
        </span>
        <span
          aria-hidden="true"
          className="h-px flex-1 border-t border-dashed border-border-default"
        />
      </div>
    </li>
  )
}

function ProjectionBlockList({
  sessionId,
  allBlocks,
  filteredBlocks,
  pipeline,
  expandedBlocks,
  onToggleBlock
}: {
  sessionId: string
  allBlocks: readonly ContextProjectionBlock[]
  filteredBlocks: readonly ContextProjectionBlock[]
  pipeline: ContextProjectionPipelineSummary
  expandedBlocks: ReadonlySet<number>
  onToggleBlock: (index: number) => void
}): React.JSX.Element {
  const totalBlockTokens = allBlocks.reduce((sum, block) => sum + getBlockTokens(block), 0)
  const anthropicBreakpoints = new Set(pipeline.anthropicCacheBreakpointIndices ?? [])

  const allPrefixBlocks = allBlocks.filter(isCachedPrefixBlock)
  const warmPrefixTokens = allPrefixBlocks.reduce((sum, block) => sum + getBlockTokens(block), 0)
  const firstPrefixIndex = allPrefixBlocks[0]?.index ?? 0
  const lastPrefixIndex = allPrefixBlocks.at(-1)?.index ?? 0

  let firstVisiblePrefixPos = -1
  let lastVisiblePrefixPos = -1
  for (let idx = 0; idx < filteredBlocks.length; idx += 1) {
    if (isCachedPrefixBlock(filteredBlocks[idx])) {
      if (firstVisiblePrefixPos === -1) firstVisiblePrefixPos = idx
      lastVisiblePrefixPos = idx
    }
  }

  const hasVisibleSuffixAfterPrefix =
    lastVisiblePrefixPos >= 0 && lastVisiblePrefixPos < filteredBlocks.length - 1
  const shouldRenderBoundaryAfterPrefix =
    lastVisiblePrefixPos >= 0 &&
    (pipeline.prefixCacheStableBlocks > 0 || allPrefixBlocks.length > 0) &&
    (hasVisibleSuffixAfterPrefix || pipeline.firstDivergenceIndex !== null)
  const shouldRenderStandaloneDivergence =
    !shouldRenderBoundaryAfterPrefix &&
    pipeline.firstDivergenceIndex !== null &&
    filteredBlocks.some((block) => block.index === pipeline.firstDivergenceIndex)

  const hasAnthropicBreakpoint = anthropicBreakpoints.size > 0

  return (
    <ol className="divide-y divide-border-hairline">
      {shouldRenderStandaloneDivergence && (
        <CacheBoundaryRule hasAnthropicBreakpoint={hasAnthropicBreakpoint} pipeline={pipeline} />
      )}
      {filteredBlocks.map((block, pos) => {
        const inCachedPrefix = isCachedPrefixBlock(block)
        return (
          <React.Fragment key={block.index}>
            {pos === firstVisiblePrefixPos && allPrefixBlocks.length > 0 && (
              <li className="bg-success/[0.04] px-3 py-1.5" role="presentation">
                <div className="flex items-center gap-1.5 text-[11px] text-success tabular-nums">
                  <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-success" />
                  <span className="font-medium">
                    Frozen KV-Cache Prefix (
                    {firstPrefixIndex === lastPrefixIndex
                      ? `#${firstPrefixIndex}`
                      : `#${firstPrefixIndex} - #${lastPrefixIndex}`}
                    , {formatCompactTokens(warmPrefixTokens)} tok warm)
                  </span>
                </div>
              </li>
            )}
            <ProjectionBlockRow
              block={block}
              expanded={expandedBlocks.has(block.index)}
              inCachedPrefix={inCachedPrefix}
              isAnthropicBreakpoint={anthropicBreakpoints.has(block.index)}
              isDivergencePoint={pipeline.firstDivergenceIndex === block.index}
              isResponsesDeltaStart={pipeline.responsesDeltaStartIndex === block.index}
              sessionId={sessionId}
              totalBlockTokens={totalBlockTokens}
              onToggle={() => onToggleBlock(block.index)}
            />
            {shouldRenderBoundaryAfterPrefix && pos === lastVisiblePrefixPos && (
              <CacheBoundaryRule
                hasAnthropicBreakpoint={hasAnthropicBreakpoint}
                pipeline={pipeline}
              />
            )}
          </React.Fragment>
        )
      })}
    </ol>
  )
}

export { CopyButton, CopyIconButton, ProjectionBlockList }
