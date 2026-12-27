import type { ContextProjectionArtifactPreview, ContextProjectionPart } from '@mico/protocol'
import { Button, Spinner } from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import { getDesktopApi } from '@renderer/api'
import { FileDiffIcon, Maximize2Icon, Minimize2Icon } from 'lucide-react'
import * as React from 'react'
import { formatBytes, formatTokens } from '../context-projection-shared'
import { CopyButton } from './copy-buttons'

interface RawPreviewState {
  readonly status: 'idle' | 'loading' | 'loaded' | 'failed'
  readonly preview: ContextProjectionArtifactPreview | null
}

function getPartTokens(part: ContextProjectionPart): number {
  return part.calibratedTokens ?? part.estimatedTokens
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

  const canReadArtifact = Boolean(
    part.artifactHandle && getDesktopApi()?.sessions?.readArtifactPreview
  )

  const loadRawPreview = React.useCallback(async (): Promise<void> => {
    const handle = part.artifactHandle
    const reader = getDesktopApi()?.sessions?.readArtifactPreview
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
                  'overflow-auto overscroll-contain whitespace-pre-wrap break-words p-2.5 font-mono text-[11px] leading-relaxed text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring'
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
              'overflow-auto overscroll-contain whitespace-pre-wrap break-words p-2.5 font-mono text-[11px] leading-relaxed text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring'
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

export { ProjectionPartCard }
