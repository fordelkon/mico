import {
  Badge,
  Button,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Separator,
  Spinner
} from '@mico/ui'
import type { RunDiagnostics, SessionDiagnostics } from '@shared/ipc/schemas/diagnostics'
import { ActivityIcon, ChevronDownIcon, RefreshCwIcon } from 'lucide-react'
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
  const hasIssues = run.toolFailures > 0 || run.permissionDenials > 0 || run.repeatedFailures > 0
  return (
    <li className="space-y-1.5 py-2.5 text-text-secondary first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center gap-1.5 text-foreground">
        <strong className="text-xs font-medium">
          Turn {run.turnOrdinal} · Attempt {run.attempt}
        </strong>
        <div className="ml-auto flex items-center gap-2">
          {run.elapsedMs !== null && (
            <span className="font-mono text-[11px] text-text-tertiary tabular-nums">
              {run.elapsedMs < 1000
                ? `${run.elapsedMs} ms`
                : `${(run.elapsedMs / 1000).toFixed(1)} s`}
            </span>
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
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 font-mono text-[11px] text-text-tertiary tabular-nums">
        <span>
          {run.modelSteps} model {run.modelSteps === 1 ? 'step' : 'steps'}
        </span>
        <span aria-hidden="true">·</span>
        <span>
          {run.toolCalls} tool {run.toolCalls === 1 ? 'result' : 'results'}
        </span>
        <span aria-hidden="true">·</span>
        <span>
          {run.reportedTokens === null
            ? 'Usage unavailable'
            : `${run.reportedTokens.toLocaleString()} tokens (${run.tokenSteps}/${run.modelSteps} steps)`}
        </span>
        {run.updatesReceived > 0 && (
          <>
            <span aria-hidden="true">·</span>
            <span>
              {run.updatesApplied} of {run.updatesReceived} corrections applied
            </span>
          </>
        )}
      </div>
      {hasIssues && (
        <div className="flex flex-wrap gap-1.5 pt-0.5">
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
        </div>
      )}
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
  const [open, setOpen] = React.useState(false)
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
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen)
        if (nextOpen) void read()
      }}
    >
      <PopoverTrigger asChild>
        <Button
          aria-label="Run history"
          className="h-7 shrink-0 gap-1.5 rounded-lg px-2 text-xs font-normal text-text-secondary transition-colors duration-150 hover:bg-surface-hover hover:text-text-primary data-[state=open]:bg-surface-active data-[state=open]:text-text-primary"
          ink={false}
          size="sm"
          variant="ghost"
        >
          <ActivityIcon aria-hidden="true" />
          Runs
          <ChevronDownIcon
            aria-hidden="true"
            className={
              open
                ? 'size-3.5 rotate-180 transition-transform duration-150 motion-reduce:transition-none'
                : 'size-3.5 transition-transform duration-150 motion-reduce:transition-none'
            }
          />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        aria-label="Run history"
        className="flex max-h-[min(72vh,var(--radix-popover-content-available-height))] w-[min(26rem,90vw)] flex-col gap-2.5 rounded-xl p-4 text-xs leading-relaxed tabular-nums motion-reduce:data-open:animate-none motion-reduce:data-closed:animate-none"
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
            className="flex items-center gap-2 rounded-lg bg-surface-well px-3 py-4 text-text-secondary"
            role="status"
          >
            <Spinner aria-hidden="true" className="size-3.5 motion-reduce:animate-none" />
            <span>Loading run history…</span>
          </div>
        ) : (
          report && (
            <>
              <div className="space-y-1 rounded-lg bg-surface-well px-3 py-2">
                <p className="font-mono text-[11px] font-medium text-foreground tabular-nums">
                  {report.turns} {report.turns === 1 ? 'turn' : 'turns'} · {report.runs}{' '}
                  {report.runs === 1 ? 'attempt' : 'attempts'} · {report.checkpoints}{' '}
                  {report.checkpoints === 1 ? 'checkpoint' : 'checkpoints'}
                </p>
                <p className="font-mono text-[11px] text-text-tertiary tabular-nums">
                  {report.failedRuns} failed · {report.cancelledRuns} cancelled ·{' '}
                  {report.interruptedRuns} interrupted
                </p>
              </div>
              <div
                className="min-h-0 overflow-y-auto overscroll-contain pr-1 focus-visible:outline-2 focus-visible:outline-ring"
                tabIndex={0}
              >
                {!report.recent.length && (
                  <p className="py-2 text-text-secondary">No runs recorded yet.</p>
                )}
                <ol className="divide-y divide-border-hairline">
                  {report.recent.map((run) => (
                    <RunRow key={`${run.turnOrdinal}-${run.attempt}`} run={run} />
                  ))}
                </ol>
              </div>
              <Separator className="bg-border-hairline" ink={false} variant="hairline" />
              <p className="text-[11px] text-text-tertiary">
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
