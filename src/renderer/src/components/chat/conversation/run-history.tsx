import {
  Badge,
  Button,
  Paper,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Separator,
  Spinner
} from '@mico/ui'
import type { RunDiagnostics, SessionDiagnostics } from '@shared/ipc/schemas/diagnostics'
import { ActivityIcon, RefreshCwIcon } from 'lucide-react'
import * as React from 'react'

function runStatusVariant(
  status: RunDiagnostics['status']
): 'success' | 'destructive' | 'warning' | 'outline' {
  if (status === 'completed') return 'success'
  if (status === 'failed' || status === 'interrupted') return 'destructive'
  if (status === 'cancelled') return 'warning'
  return 'outline'
}

function RunRow({ run }: { run: RunDiagnostics }): React.JSX.Element {
  const known = run.toolSuccesses + run.toolFailures
  return (
    <li>
      <Paper
        className="space-y-2 rounded-lg border border-border-subtle/70 bg-surface-secondary/45 p-2.5 text-text-secondary before:hidden"
        ink={false}
        shadow="none"
        stock="slip"
      >
        <div className="flex flex-wrap items-center gap-1.5 text-foreground">
          <strong className="text-xs font-medium">
            Turn {run.turnOrdinal} · Attempt {run.attempt}
          </strong>
          <div className="ml-auto flex items-center gap-1.5">
            {run.elapsedMs !== null && (
              <Badge
                className="font-mono text-[11px] font-normal text-text-secondary"
                ink={false}
                size="sm"
                variant="outline"
              >
                {run.elapsedMs < 1000
                  ? `${run.elapsedMs} ms`
                  : `${(run.elapsedMs / 1000).toFixed(1)} s`}
              </Badge>
            )}
            <Badge
              className="capitalize"
              ink={false}
              size="sm"
              variant={runStatusVariant(run.status)}
            >
              {run.status}
            </Badge>
          </div>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <Badge
            className="font-normal text-text-secondary"
            ink={false}
            size="sm"
            variant="outline"
          >
            {run.modelSteps} model {run.modelSteps === 1 ? 'step' : 'steps'}
          </Badge>
          <Badge
            className="font-normal text-text-secondary"
            ink={false}
            size="sm"
            variant="outline"
          >
            {run.toolCalls} tool {run.toolCalls === 1 ? 'result' : 'results'}
          </Badge>
          {run.toolFailures > 0 && (
            <Badge className="font-normal" ink={false} size="sm" variant="destructive">
              {run.toolFailures} failed
            </Badge>
          )}
          {run.permissionDenials > 0 && (
            <Badge className="font-normal" ink={false} size="sm" variant="warning">
              Denied tool results: {run.permissionDenials}
            </Badge>
          )}
          {run.repeatedFailures > 0 && (
            <Badge className="font-normal" ink={false} size="sm" variant="warning">
              Repeated failures: {run.repeatedFailures}
            </Badge>
          )}
          {run.updatesReceived > 0 && (
            <Badge
              className="font-normal text-text-secondary"
              ink={false}
              size="sm"
              variant="outline"
            >
              {run.updatesApplied} of {run.updatesReceived} corrections applied
            </Badge>
          )}
          <Badge
            className="font-normal text-text-secondary"
            ink={false}
            size="sm"
            variant="outline"
          >
            {run.reportedTokens === null
              ? 'Usage unavailable'
              : `${run.reportedTokens.toLocaleString()} tokens (${run.tokenSteps}/${run.modelSteps} steps)`}
          </Badge>
        </div>
        {known < run.toolCalls && (
          <p className="text-[11px] text-text-tertiary">
            {known} of {run.toolCalls} outcomes available
          </p>
        )}
        {run.sampled && (
          <p className="text-[11px] text-text-tertiary">
            Some step details were omitted. Counts from those details are lower bounds.
          </p>
        )}
      </Paper>
    </li>
  )
}

type RunHistoryState = {
  failed: boolean
  loading: boolean
  report?: SessionDiagnostics
  sessionId: string
}

function RunHistory({ sessionId }: { sessionId: string }): React.JSX.Element {
  const [state, setState] = React.useState<RunHistoryState>(() => ({
    failed: false,
    loading: false,
    sessionId
  }))
  const requestIdRef = React.useRef(0)

  const current =
    state.sessionId === sessionId
      ? state
      : { failed: false, loading: false, report: undefined, sessionId }
  const { failed, loading, report } = current

  const read = async (): Promise<void> => {
    if (loading) return
    const requestId = ++requestIdRef.current
    setState((previous) => ({
      failed: false,
      loading: true,
      report: previous.sessionId === sessionId ? previous.report : undefined,
      sessionId
    }))
    try {
      const next = await window.api.sessions.diagnostics(sessionId)
      if (requestId !== requestIdRef.current) return
      setState({ failed: false, loading: false, report: next, sessionId })
    } catch {
      if (requestId !== requestIdRef.current) return
      setState((previous) => ({
        failed: true,
        loading: false,
        report: previous.sessionId === sessionId ? previous.report : undefined,
        sessionId
      }))
    }
  }

  return (
    <Popover
      onOpenChange={(open) => {
        if (open) void read()
      }}
    >
      <PopoverTrigger asChild>
        <Button
          aria-label="Run history"
          className="h-7 gap-1.5 rounded-lg px-2 text-xs font-normal text-text-secondary transition-colors duration-150 hover:bg-muted/70 hover:text-text-primary"
          ink={false}
          size="sm"
          variant="ghost"
        >
          <ActivityIcon aria-hidden="true" /> Runs
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        aria-label="Run history"
        className="max-h-[min(72vh,var(--radix-popover-content-available-height))] w-[min(26rem,90vw)] gap-2.5 rounded-xl p-4 text-xs leading-relaxed tabular-nums motion-reduce:data-open:animate-none motion-reduce:data-closed:animate-none"
      >
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-medium">Run history</h2>
          <Button
            className="text-xs"
            disabled={loading}
            ink={false}
            size="sm"
            variant="ghost"
            onClick={() => void read()}
          >
            {loading ? <Spinner aria-hidden="true" /> : <RefreshCwIcon aria-hidden="true" />}{' '}
            Refresh
          </Button>
        </div>
        {failed ? (
          <p className="text-destructive" role="alert">
            Could not read the session log. Refresh to try again.
          </p>
        ) : loading && !report ? (
          <div
            className="flex items-center gap-2 rounded-lg bg-muted/60 px-3 py-4 text-text-secondary"
            role="status"
          >
            <Spinner aria-hidden="true" className="size-3.5 motion-reduce:animate-none" />
            <span>Loading run history…</span>
          </div>
        ) : (
          report && (
            <>
              <Paper
                className="space-y-1.5 rounded-lg border border-border-subtle/70 bg-surface-secondary/45 px-3 py-2.5 before:hidden"
                ink={false}
                shadow="none"
                stock="pad"
              >
                <div className="flex flex-wrap gap-1.5">
                  <Badge
                    className="font-normal text-foreground"
                    ink={false}
                    size="sm"
                    variant="outline"
                  >
                    {report.turns} {report.turns === 1 ? 'turn' : 'turns'}
                  </Badge>
                  <Badge
                    className="font-normal text-foreground"
                    ink={false}
                    size="sm"
                    variant="outline"
                  >
                    {report.runs} {report.runs === 1 ? 'attempt' : 'attempts'}
                  </Badge>
                  <Badge
                    className="font-normal text-foreground"
                    ink={false}
                    size="sm"
                    variant="outline"
                  >
                    {report.checkpoints} {report.checkpoints === 1 ? 'checkpoint' : 'checkpoints'}
                  </Badge>
                </div>
                <p className="text-[11px] text-text-secondary">
                  {report.failedRuns} failed · {report.cancelledRuns} cancelled ·{' '}
                  {report.interruptedRuns} interrupted
                </p>
              </Paper>
              <div
                className="min-h-0 overflow-y-auto overscroll-contain pr-1 focus-visible:outline-2 focus-visible:outline-ring"
                tabIndex={0}
              >
                {!report.recent.length && (
                  <p className="py-2 text-text-secondary">No runs recorded yet.</p>
                )}
                <ol className="space-y-2">
                  {report.recent.map((run) => (
                    <RunRow key={`${run.turnOrdinal}-${run.attempt}`} run={run} />
                  ))}
                </ol>
              </div>
              <Separator className="bg-border-subtle/70" ink={false} variant="hairline" />
              <p className="text-[11px] text-text-secondary">
                Showing {report.recent.length} of {report.runs} attempts. Usage covers parent model
                steps only. Refresh for new events.
              </p>
            </>
          )
        )}
      </PopoverContent>
    </Popover>
  )
}

export { RunHistory }
