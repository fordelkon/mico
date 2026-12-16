import { Button, Popover, PopoverContent, PopoverTrigger, Spinner } from '@mico/ui'
import type { RunDiagnostics, SessionDiagnostics } from '@shared/ipc/schemas/diagnostics'
import { ActivityIcon, RefreshCwIcon } from 'lucide-react'
import * as React from 'react'

function RunRow({ run }: { run: RunDiagnostics }): React.JSX.Element {
  const known = run.toolSuccesses + run.toolFailures
  return (
    <li className="space-y-1 py-3 text-text-secondary">
      <div className="flex flex-wrap items-center gap-2 text-foreground">
        <strong className="font-medium">
          Turn {run.turnOrdinal} · Attempt {run.attempt}
        </strong>
        <span
          className={
            run.status === 'failed' || run.status === 'interrupted'
              ? 'ml-auto capitalize text-destructive'
              : 'ml-auto capitalize'
          }
        >
          {run.status}
        </span>
        {run.elapsedMs !== null && (
          <span className="text-text-secondary">
            {run.elapsedMs < 1000
              ? `${run.elapsedMs} ms`
              : `${(run.elapsedMs / 1000).toFixed(1)} s`}
          </span>
        )}
      </div>
      <p>
        {run.modelSteps} model {run.modelSteps === 1 ? 'step' : 'steps'} · {run.toolCalls} tool{' '}
        {run.toolCalls === 1 ? 'result' : 'results'}
        {run.toolFailures > 0 && (
          <span className="text-destructive"> · {run.toolFailures} failed</span>
        )}
      </p>
      {known < run.toolCalls && (
        <p>
          {known} of {run.toolCalls} outcomes available
        </p>
      )}
      {run.permissionDenials > 0 && <p>Denied tool results: {run.permissionDenials}</p>}
      {run.repeatedFailures > 0 && <p>Further failures of the same tool: {run.repeatedFailures}</p>}
      {run.updatesReceived > 0 && (
        <p>
          {run.updatesApplied} of {run.updatesReceived} corrections applied
        </p>
      )}
      <p>
        {run.reportedTokens === null
          ? 'Usage unavailable'
          : `${run.reportedTokens.toLocaleString()} tokens reported across ${run.tokenSteps} of ${run.modelSteps} model steps`}
      </p>
      {run.sampled && (
        <p>Some step details were omitted. Counts from those details are lower bounds.</p>
      )}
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
          size="sm"
          variant="ghost"
          aria-label="Run history"
          className="h-8 gap-1.5 px-2 text-xs font-normal text-text-secondary"
        >
          <ActivityIcon aria-hidden="true" /> Runs
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        aria-label="Run history"
        className="max-h-[min(72vh,var(--radix-popover-content-available-height))] w-[min(25rem,90vw)] gap-2 rounded-xl p-4 text-xs leading-relaxed tabular-nums motion-reduce:data-open:animate-none motion-reduce:data-closed:animate-none"
      >
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-medium">Run history</h2>
          <Button
            variant="ghost"
            size="sm"
            className="text-xs"
            disabled={loading}
            onClick={() => void read()}
          >
            {loading ? <Spinner aria-hidden="true" /> : <RefreshCwIcon aria-hidden="true" />}{' '}
            Refresh
          </Button>
        </div>
        {failed ? (
          <p role="alert" className="text-destructive">
            Could not read the session log. Refresh to try again.
          </p>
        ) : loading && !report ? (
          <div
            role="status"
            className="flex items-center gap-2 rounded-lg bg-muted/60 px-3 py-4 text-text-secondary"
          >
            <Spinner aria-hidden="true" className="size-3.5 motion-reduce:animate-none" />
            <span>Loading run history…</span>
          </div>
        ) : (
          report && (
            <>
              <div className="space-y-1 rounded-lg bg-muted px-3 py-2">
                <p>
                  {report.turns} {report.turns === 1 ? 'turn' : 'turns'} · {report.runs}{' '}
                  {report.runs === 1 ? 'attempt' : 'attempts'} · {report.checkpoints}{' '}
                  {report.checkpoints === 1 ? 'checkpoint' : 'checkpoints'}
                </p>
                <p className="text-text-secondary">
                  {report.failedRuns} failed · {report.cancelledRuns} cancelled ·{' '}
                  {report.interruptedRuns} interrupted
                </p>
              </div>
              <div
                tabIndex={0}
                className="min-h-0 overflow-y-auto overscroll-contain pr-1 focus-visible:outline-2 focus-visible:outline-ring"
              >
                {!report.recent.length && <p>No runs recorded yet.</p>}
                <ol className="divide-y divide-border-subtle">
                  {report.recent.map((run) => (
                    <RunRow key={`${run.turnOrdinal}-${run.attempt}`} run={run} />
                  ))}
                </ol>
              </div>
              <p className="border-t border-border-subtle pt-2 text-text-secondary">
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
