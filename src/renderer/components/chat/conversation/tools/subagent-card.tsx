import { type SubagentRunRecord, type SubagentRunState, toolLabel } from '@mico/protocol'
import { Button, Paper, Spinner } from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import { isRunActive, useSubagentRun, useSubagentsByToolCall } from '@renderer/stores'
import {
  AlertTriangleIcon,
  ArrowUpRightIcon,
  BanIcon,
  CheckIcon,
  CircleAlertIcon,
  GitBranchIcon,
  ShieldAlertIcon
} from 'lucide-react'
import * as React from 'react'
import { formatSubagentSteps } from '../../subagent-steps'
import {
  type DecodedSubagentEntry,
  decodeSubagentTrace,
  type SubagentCardToolName
} from './subagent-trace-decoder'
import type { ToolActivityPart, ToolActivityState } from './tool-trace-summary'

function formatCardRole(role: string): string {
  const trimmed = role.trim()
  if (!trimmed) return 'Agent'
  return trimmed[0].toUpperCase() + trimmed.slice(1)
}

function formatCardTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0 tok'
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M tok`
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k tok`
  return `${Math.round(tokens)} tok`
}

type SubagentCardTone = 'active' | 'warning' | 'success' | 'error' | 'muted'

type SubagentCardStatus = {
  readonly label: string
  readonly tone: SubagentCardTone
}

function formatCardState(
  state: SubagentRunState | undefined,
  status: string | undefined,
  activityState: ToolActivityState
): SubagentCardStatus {
  if (state) {
    switch (state) {
      case 'waiting_approval':
        return { label: 'Waiting approval', tone: 'warning' }
      case 'running':
        return { label: 'Running', tone: 'active' }
      case 'queued':
        return { label: 'Queued', tone: 'muted' }
      case 'wrapping_up':
        return { label: 'Wrapping up', tone: 'active' }
      case 'waiting_merge':
        return { label: 'Ready to merge', tone: 'warning' }
      case 'partial_budget':
        return { label: 'Budget reached', tone: 'warning' }
      case 'timeout':
        return { label: 'Timed out', tone: 'warning' }
      case 'failed':
        return { label: 'Failed', tone: 'error' }
      case 'completed':
        return { label: 'Completed', tone: 'success' }
      case 'merged':
        return { label: 'Merged', tone: 'success' }
      case 'aborted':
        return { label: 'Aborted', tone: 'muted' }
      case 'discarded':
        return { label: 'Discarded', tone: 'muted' }
    }
  }

  if (status === 'running_in_background') return { label: 'Background', tone: 'active' }
  if (status === 'completed') return { label: 'Completed', tone: 'success' }
  if (status === 'failed') return { label: 'Failed', tone: 'error' }
  if (status === 'timeout') return { label: 'Timed out', tone: 'warning' }
  if (status === 'aborted') return { label: 'Aborted', tone: 'muted' }

  if (activityState === 'failed') return { label: 'Failed', tone: 'error' }
  if (activityState === 'completed') return { label: 'Completed', tone: 'success' }
  if (activityState === 'incomplete') return { label: 'Interrupted', tone: 'muted' }
  if (activityState === 'awaiting-approval') return { label: 'Waiting approval', tone: 'warning' }
  return { label: 'Running', tone: 'active' }
}

function CardStatusIcon({
  state,
  tone
}: {
  readonly state?: SubagentRunState
  readonly tone: 'active' | 'warning' | 'success' | 'error' | 'muted'
}): React.JSX.Element {
  if (state === 'waiting_approval') {
    return <ShieldAlertIcon aria-hidden="true" className="size-3.5 shrink-0 text-warning" />
  }
  if (state === 'waiting_merge') {
    return <GitBranchIcon aria-hidden="true" className="size-3.5 shrink-0 text-brand" />
  }
  if (tone === 'active') {
    return (
      <Spinner
        aria-hidden="true"
        aria-label={undefined}
        className="size-3.5 shrink-0 text-brand"
        role={undefined}
      />
    )
  }
  if (tone === 'success') {
    return <CheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-success" />
  }
  if (tone === 'error') {
    return <CircleAlertIcon aria-hidden="true" className="size-3.5 shrink-0 text-destructive" />
  }
  if (tone === 'warning') {
    return <AlertTriangleIcon aria-hidden="true" className="size-3.5 shrink-0 text-warning" />
  }
  return <BanIcon aria-hidden="true" className="size-3.5 shrink-0 text-text-tertiary" />
}

interface SubagentCardRowData {
  readonly key: string
  readonly runId?: string
  readonly role: string
  readonly headline: string
  readonly state?: SubagentRunState
  readonly status?: string
  readonly stepsLabel?: string
  readonly tokensLabel?: string
  readonly filesLabel?: string
  readonly mergeConflict?: boolean
  readonly snippet?: string
  readonly isError: boolean
}

function buildRowFromRecord(
  run: SubagentRunRecord,
  fallback?: DecodedSubagentEntry
): SubagentCardRowData {
  const headline =
    run.title?.trim() ||
    fallback?.title?.trim() ||
    run.task.trim() ||
    fallback?.task?.trim() ||
    run.workerId
  const filesCount = run.worktree?.diffStat?.filesChanged ?? fallback?.filesChanged
  return {
    key: run.runId,
    runId: run.runId,
    role: run.role,
    headline,
    state: run.state,
    mergeConflict: run.state === 'waiting_merge' && run.worktree?.state === 'conflict',
    stepsLabel: formatSubagentSteps(run.budget),
    tokensLabel: run.usage.totalTokens > 0 ? formatCardTokens(run.usage.totalTokens) : undefined,
    filesLabel:
      run.worktree?.diffStat?.filesChanged === 0
        ? 'No file changes'
        : filesCount !== undefined && filesCount > 0
          ? `${filesCount} ${filesCount === 1 ? 'file' : 'files'}`
          : undefined,
    snippet:
      run.state === 'timeout'
        ? `Active time limit reached after ${Math.ceil(run.budget.timeoutMs / 1000)} seconds.`
        : (run.error ?? run.summary ?? fallback?.error ?? fallback?.summary),
    isError: run.state === 'failed' || Boolean(run.error)
  }
}

function buildRowFromDecoded(entry: DecodedSubagentEntry, index: number): SubagentCardRowData {
  const headline =
    entry.title?.trim() || entry.task?.trim() || entry.workerId || entry.runId || 'Subagent'
  return {
    key: entry.runId ?? entry.workerId ?? `decoded-${index}`,
    runId: entry.runId,
    role: entry.role,
    headline,
    state: entry.state,
    status: entry.status,
    stepsLabel:
      entry.stepsUsed !== undefined
        ? `${entry.stepsUsed} ${entry.stepsUsed === 1 ? 'step' : 'steps'}`
        : undefined,
    tokensLabel:
      entry.totalTokens !== undefined && entry.totalTokens > 0
        ? formatCardTokens(entry.totalTokens)
        : undefined,
    filesLabel:
      entry.filesChanged !== undefined && entry.filesChanged > 0
        ? `${entry.filesChanged} ${entry.filesChanged === 1 ? 'file' : 'files'}`
        : undefined,
    snippet: entry.error ?? entry.summary,
    isError: entry.state === 'failed' || entry.status === 'failed' || Boolean(entry.error)
  }
}

interface SubagentCardProps {
  readonly part: ToolActivityPart
  readonly toolName: SubagentCardToolName
  readonly sessionId?: string
  readonly activityState: ToolActivityState
  readonly onOpenAgent?: (runId: string) => void
}

const SubagentCard = React.memo(function SubagentCard({
  part,
  toolName,
  sessionId,
  activityState,
  onOpenAgent
}: SubagentCardProps): React.JSX.Element {
  const rawOutput = 'output' in part ? part.output : undefined
  const decoded = React.useMemo(
    () => decodeSubagentTrace(toolName, part.input, rawOutput),
    [part.input, rawOutput, toolName]
  )

  const liveByToolCall = useSubagentsByToolCall(sessionId ?? null, part.toolCallId)
  const liveByPrimaryRun = useSubagentRun(sessionId ?? null, decoded.primaryRunId ?? null)

  const rows = React.useMemo((): readonly SubagentCardRowData[] => {
    if (toolName === 'SpawnAgent' && liveByToolCall.length > 0) {
      return liveByToolCall.map((run) =>
        buildRowFromRecord(
          run,
          decoded.entries.find((entry) => entry.runId === run.runId)
        )
      )
    }
    if (liveByPrimaryRun && decoded.entries.length <= 1) {
      return [buildRowFromRecord(liveByPrimaryRun, decoded.entries[0])]
    }
    if (decoded.entries.length > 0) {
      return decoded.entries.map((entry, index) => {
        if (liveByPrimaryRun && entry.runId === liveByPrimaryRun.runId) {
          return buildRowFromRecord(liveByPrimaryRun, entry)
        }
        return buildRowFromDecoded(entry, index)
      })
    }
    return [
      {
        key: part.toolCallId,
        role: 'agent',
        headline: toolLabel(toolName),
        snippet: part.state === 'output-error' ? part.errorText : undefined,
        isError: part.state === 'output-error'
      }
    ]
  }, [
    decoded.entries,
    liveByPrimaryRun,
    liveByToolCall,
    part.errorText,
    part.state,
    part.toolCallId,
    toolName
  ])

  const anyWaitingApproval = rows.some((row) => row.state === 'waiting_approval')
  const anyActive = rows.some((row) => (row.state ? isRunActive(row.state) : false))

  return (
    <section
      aria-label={`${toolLabel(toolName)} subagent activity`}
      className="my-1 w-full min-w-0"
      data-subagent-tool={toolName}
    >
      <Paper
        className={cn(
          'rounded-xl border border-border-subtle px-3 py-2 text-xs text-foreground [--ll-paper:var(--surface-primary)]',
          anyWaitingApproval && 'border-warning/45 bg-warning-surface/35'
        )}
        ink={false}
        radius={12}
        seed={part.toolCallId}
        shadow="none"
        stock="slip"
      >
        <div className="divide-y divide-border-hairline/70">
          {rows.map((row) => {
            const statusInfo = formatCardState(row.state, row.status, activityState)
            const metaParts = [row.stepsLabel, row.tokensLabel, row.filesLabel].filter(Boolean)
            const inspectRunId = row.runId
            const canInspect = Boolean(inspectRunId && onOpenAgent)
            const preview = row.snippet
              ?.trim()
              .split('\n', 1)[0]
              ?.replace(/^#{1,6}\s+/, '')

            return (
              <div
                className="relative flex flex-col gap-0.5 py-2 first:pt-0 last:pb-0"
                key={row.key}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <CardStatusIcon state={row.state} tone={statusInfo.tone} />
                  <span
                    className="line-clamp-2 min-w-0 flex-1 text-[13px] font-medium text-text-primary wrap-anywhere"
                    title={row.headline}
                  >
                    {row.headline}
                  </span>
                  <span
                    className={cn(
                      'shrink-0 text-[11px] font-medium',
                      statusInfo.tone === 'warning'
                        ? 'text-warning'
                        : statusInfo.tone === 'error'
                          ? 'text-destructive'
                          : statusInfo.tone === 'success'
                            ? 'text-success'
                            : statusInfo.tone === 'active'
                              ? 'text-brand'
                              : 'text-text-tertiary'
                    )}
                  >
                    {row.mergeConflict ? 'Merge conflict' : statusInfo.label}
                  </span>
                  {canInspect && inspectRunId && onOpenAgent ? (
                    <Button
                      className="static h-6 shrink-0 gap-1 px-1.5 text-[11px] text-text-secondary after:absolute after:inset-0 hover:text-text-primary"
                      title={`Open conversation · ${row.headline}`}
                      ink={false}
                      size="xs"
                      type="button"
                      variant="ghost"
                      onClick={() => onOpenAgent(inspectRunId)}
                    >
                      <span>Inspect</span>
                      <ArrowUpRightIcon aria-hidden="true" className="size-3" />
                    </Button>
                  ) : null}
                </div>

                <div className="min-w-0 pl-5.5 text-xs text-text-tertiary">
                  <span>{formatCardRole(row.role)}</span>
                  {metaParts.length > 0 && (
                    <span className="tabular-nums"> · {metaParts.join(' · ')}</span>
                  )}
                  {preview ? (
                    <span
                      className={cn(
                        'mt-0.5 wrap-anywhere',
                        row.isError || !canInspect ? 'line-clamp-2' : 'line-clamp-1',
                        row.isError ? 'text-destructive' : 'text-text-secondary'
                      )}
                    >
                      {preview.length > 220 ? preview.slice(0, 220) + '…' : preview}
                    </span>
                  ) : null}
                </div>
              </div>
            )
          })}
        </div>
        {decoded.timedOut ? (
          <p className="mt-1 pl-5.5 text-[11px] text-warning">
            Wait timed out while{' '}
            {anyActive ? 'agents continue running in the background' : 'waiting'}.
          </p>
        ) : null}
      </Paper>
    </section>
  )
})

export { SubagentCard, type SubagentCardProps }
