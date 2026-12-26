import type { ContextMeasurement } from '@mico/protocol'
import { Button, IconTooltipButton, Spinner } from '@mico/ui'
import type { SessionDiagnostics } from '@shared/ipc/schemas/diagnostics'
import { LayersIcon, Minimize2Icon, RefreshCwIcon, XIcon } from 'lucide-react'
import * as React from 'react'
import { RunsTab } from '../workspace-dock/runs-tab'
import {
  ContextProjectionInspector,
  type ContextProjectionInspectorProps
} from './inspector/inspector-view'
import { ProjectionDetailSkeleton } from './inspector/step-header'
import { type ExternalStepSelection, useContextProjections } from './use-context-projections'

interface ContextProjectionWorkbenchProps {
  sessionId: string
  contextMeasurement?: ContextMeasurement
  isResponding?: boolean
  externalSelection?: ExternalStepSelection | null
  embedded?: boolean
  onCompact?: () => void
  canCompact?: boolean
  onDiagnosticsChange?: (report: SessionDiagnostics | undefined) => void
  onClose?: () => void
}

function ContextProjectionWorkbench({
  sessionId,
  contextMeasurement,
  isResponding,
  externalSelection,
  embedded = false,
  onCompact,
  canCompact = false,
  onDiagnosticsChange,
  onClose
}: ContextProjectionWorkbenchProps): React.JSX.Element {
  const {
    report,
    steps,
    auxiliarySteps,
    loading,
    failed,
    selectedStep,
    detail,
    detailLoading,
    detailFailed,
    selectStep,
    refresh,
    retryDetail
  } = useContextProjections({
    sessionId,
    active: true,
    contextMeasurement,
    isResponding,
    externalSelection
  })

  React.useEffect(() => {
    onDiagnosticsChange?.(report)
  }, [onDiagnosticsChange, report])

  const handleRefreshOverview = React.useCallback((): void => {
    refresh({ forceDetailRefresh: true })
  }, [refresh])

  const fallbackActionBar = (
    <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border-hairline px-3">
      <span className="truncate text-xs text-text-tertiary">
        {report && report.runs > 0 ? 'Session activity' : 'No steps yet'}
      </span>
      <div className="flex shrink-0 items-center gap-1">
        {isResponding && (
          <span className="inline-flex items-center gap-1 px-1 text-[11px] text-text-secondary">
            <span aria-hidden="true" className="size-1.5 rounded-full bg-brand" />
            <span>Live</span>
          </span>
        )}
        {onCompact && (
          <Button
            className="h-6 gap-1 px-2 text-[11px] text-text-secondary hover:text-foreground"
            disabled={!canCompact}
            ink={false}
            size="xs"
            type="button"
            variant="ghost"
            onClick={onCompact}
          >
            <Minimize2Icon aria-hidden="true" className="size-3" />
            <span>Compact now</span>
          </Button>
        )}
        <IconTooltipButton
          className="size-6 rounded-md text-text-secondary hover:bg-surface-hover hover:text-foreground"
          disabled={loading}
          icon={
            loading ? (
              <Spinner aria-hidden="true" className="size-3 motion-reduce:animate-none" />
            ) : (
              <RefreshCwIcon aria-hidden="true" className="size-3" />
            )
          }
          ink={false}
          label="Refresh context"
          size="icon-xs"
          tooltip="Refresh context"
          tooltipSide="bottom"
          type="button"
          onClick={handleRefreshOverview}
        />
      </div>
    </div>
  )

  return (
    <div className="flex min-h-0 flex-1 flex-col text-xs leading-relaxed tabular-nums">
      {embedded ? (
        <h2 className="sr-only">Context projection</h2>
      ) : (
        <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border-hairline px-3">
          <div className="flex min-w-0 items-center gap-2">
            <LayersIcon aria-hidden="true" className="size-3.5 shrink-0 text-text-secondary" />
            <h2 className="truncate text-sm font-medium text-foreground">Context projection</h2>
          </div>
          {onClose && (
            <IconTooltipButton
              className="size-6 rounded-md text-text-tertiary hover:bg-surface-hover hover:text-foreground"
              icon={<XIcon aria-hidden="true" className="size-3" />}
              ink={false}
              label="Close context workbench"
              size="icon-xs"
              tooltip="Close context workbench"
              tooltipSide="bottom"
              type="button"
              onClick={onClose}
            />
          )}
        </div>
      )}

      {!sessionId ? (
        <p className="px-3 py-8 text-center text-xs text-text-tertiary">
          Send a message to inspect context projections.
        </p>
      ) : failed ? (
        <>
          {fallbackActionBar}
          <div className="space-y-2 px-3 py-3" role="alert">
            <p className="text-destructive">Could not load context projections.</p>
            <Button
              ink={false}
              size="xs"
              type="button"
              variant="ghost"
              onClick={handleRefreshOverview}
            >
              Retry
            </Button>
          </div>
        </>
      ) : loading && steps.length === 0 && !report ? (
        <>
          {fallbackActionBar}
          <ProjectionDetailSkeleton />
        </>
      ) : selectedStep ? (
        <ContextProjectionInspector
          auxiliarySteps={auxiliarySteps}
          canCompact={canCompact}
          detail={detail}
          failed={detailFailed}
          isResponding={isResponding}
          loading={detailLoading}
          refreshLoading={loading}
          report={report ?? null}
          sessionId={sessionId}
          step={selectedStep}
          steps={steps}
          onCompact={onCompact}
          onRefreshOverview={handleRefreshOverview}
          onRetry={retryDetail}
          onSelectStep={selectStep}
        />
      ) : report && report.runs > 0 ? (
        <>
          {fallbackActionBar}
          <RunsTab
            isResponding={isResponding}
            report={report}
            selectedStepKey={null}
            sessionId={sessionId}
            steps={steps}
            onInspectStep={selectStep}
            onRefresh={handleRefreshOverview}
          />
        </>
      ) : report ? (
        <>
          {fallbackActionBar}
          <div className="flex min-h-0 flex-1 flex-col">
            <RunsTab
              isResponding={isResponding}
              report={report}
              selectedStepKey={null}
              sessionId={sessionId}
              steps={steps}
              onInspectStep={selectStep}
              onRefresh={handleRefreshOverview}
            />
            <p className="shrink-0 border-t border-border-hairline px-3 py-2 text-[11px] text-text-tertiary">
              Send a message to record live context projections alongside the conversation.
            </p>
          </div>
        </>
      ) : (
        <>
          {fallbackActionBar}
          <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-4 py-12 text-center">
            <LayersIcon aria-hidden="true" className="size-5 text-text-tertiary/55" />
            <p className="text-xs font-medium text-foreground">
              No context projection steps recorded yet.
            </p>
            <p className="max-w-64 text-[11px] leading-relaxed text-text-tertiary">
              Send a message to inspect assembled rings, KV-cache boundaries, compression savings,
              and declared tool schemas live.
            </p>
          </div>
        </>
      )}
    </div>
  )
}

export type { ContextProjectionInspectorProps, ContextProjectionWorkbenchProps }
export { ContextProjectionInspector, ContextProjectionWorkbench }
