import type { SubagentRunRecord, SubagentRunState } from '@mico/protocol'
import { cn } from '@mico/ui/lib/utils'
import type { SubagentLivePhase } from '@renderer/stores'
import {
  AlertTriangleIcon,
  BanIcon,
  CheckIcon,
  CircleAlertIcon,
  CircleDashedIcon,
  ClockIcon,
  GitBranchIcon,
  MessagesSquareIcon,
  ShieldAlertIcon
} from 'lucide-react'
import * as React from 'react'
import { formatElapsedDuration } from './subagent-steps'

type SubagentGlyphTone = 'active' | 'warning' | 'success' | 'error' | 'muted'

const DOT_INDICES = [0, 1, 2, 3, 4, 5, 6, 7] as const

/** Deterministic phase offset in [0, 1400) ms so concurrent workers never pulse in lockstep. */
function hashPhaseOffsetMs(seed: string | undefined): number {
  if (!seed) return 0
  let hash = 2166136261
  for (let index = 0; index < seed.length; index += 1) {
    hash ^= seed.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0) % 1400
}

interface SubagentDotsStyle extends React.CSSProperties {
  readonly '--subagent-dot-phase': string
}

interface SubagentWorkingDotsProps {
  readonly seed?: string
  readonly className?: string
  readonly label?: string
}

/**
 * 2x4 ink-dot pulse grid replacing high-frequency spinners in subagent rows and trees.
 * Runs purely on CSS compositor properties (`opacity` / `transform`) with per-seed phase staggering.
 */
const SubagentWorkingDots = React.memo(function SubagentWorkingDots({
  seed,
  className,
  label
}: SubagentWorkingDotsProps): React.JSX.Element {
  const phaseMs = hashPhaseOffsetMs(seed)
  const dotStyle: SubagentDotsStyle = { '--subagent-dot-phase': `${phaseMs}ms` }
  return (
    <span
      aria-hidden={label ? undefined : true}
      aria-label={label}
      className={cn('subagent-dots', className)}
      data-slot="subagent-working-dots"
      role={label ? 'status' : undefined}
      style={dotStyle}
    >
      {DOT_INDICES.map((index) => (
        <span aria-hidden="true" className="subagent-dots__cell" data-cell={index} key={index} />
      ))}
    </span>
  )
})

interface SubagentStateGlyphProps {
  readonly state?: SubagentRunState
  readonly phase?: SubagentLivePhase
  readonly tone: SubagentGlyphTone
  readonly drafting?: boolean
  readonly seed?: string
  readonly className?: string
}

/** Fixed 14x14px status marker slot so row headlines stay horizontally aligned across all states. */
const SubagentStateGlyph = React.memo(function SubagentStateGlyph({
  state,
  phase,
  tone,
  drafting = false,
  seed,
  className
}: SubagentStateGlyphProps): React.JSX.Element {
  if (drafting) {
    return (
      <CircleDashedIcon
        aria-hidden="true"
        className={cn('size-3.5 shrink-0 text-text-tertiary', className)}
      />
    )
  }
  if (state === 'waiting_approval') {
    return (
      <ShieldAlertIcon
        aria-hidden="true"
        className={cn('size-3.5 shrink-0 text-warning', className)}
      />
    )
  }
  if (state === 'waiting_parent') {
    return (
      <MessagesSquareIcon
        aria-hidden="true"
        className={cn('size-3.5 shrink-0 text-warning', className)}
      />
    )
  }
  if (state === 'waiting_merge') {
    return (
      <GitBranchIcon aria-hidden="true" className={cn('size-3.5 shrink-0 text-brand', className)} />
    )
  }
  if (state === 'queued') {
    if (phase === 'preparing_worktree') {
      return (
        <GitBranchIcon
          aria-hidden="true"
          className={cn('size-3.5 shrink-0 text-text-secondary', className)}
        />
      )
    }
    return (
      <ClockIcon
        aria-hidden="true"
        className={cn('size-3.5 shrink-0 text-text-tertiary', className)}
      />
    )
  }
  if (tone === 'active' || state === 'running' || state === 'wrapping_up') {
    return <SubagentWorkingDots className={cn('text-brand', className)} seed={seed} />
  }
  if (tone === 'success') {
    return (
      <CheckIcon aria-hidden="true" className={cn('size-3.5 shrink-0 text-success', className)} />
    )
  }
  if (tone === 'error') {
    return (
      <CircleAlertIcon
        aria-hidden="true"
        className={cn('size-3.5 shrink-0 text-destructive', className)}
      />
    )
  }
  if (tone === 'warning') {
    return (
      <AlertTriangleIcon
        aria-hidden="true"
        className={cn('size-3.5 shrink-0 text-warning', className)}
      />
    )
  }
  return (
    <BanIcon aria-hidden="true" className={cn('size-3.5 shrink-0 text-text-tertiary', className)} />
  )
})

interface SubagentLiveDurationProps {
  readonly run: SubagentRunRecord
  readonly showQueuedWait?: boolean
  readonly className?: string
}

/** Ticks once per second while active; pauses automatically while awaiting approval or parent reply. */
const SubagentLiveDuration = React.memo(function SubagentLiveDuration({
  run,
  showQueuedWait = false,
  className
}: SubagentLiveDurationProps): React.JSX.Element | null {
  const isRunning = run.state === 'running' || run.state === 'wrapping_up'
  const isQueuedWait = showQueuedWait && run.state === 'queued'
  const ticking = isRunning || isQueuedWait
  const [now, setNow] = React.useState(() => Date.now())

  React.useEffect(() => {
    if (!ticking) return
    const timer = window.setInterval(() => setNow(Date.now()), 1_000)
    return () => window.clearInterval(timer)
  }, [ticking])

  if (run.state === 'queued' && !showQueuedWait) return null

  const elapsed = isQueuedWait
    ? Math.max(0, now - run.createdAt)
    : run.budget.elapsedMs + (isRunning ? Math.max(0, now - run.updatedAt) : 0)

  if (!ticking && elapsed <= 0) return null

  const paused = run.state === 'waiting_approval' || run.state === 'waiting_parent'
  return (
    <span
      className={cn('tabular-nums', className)}
      title={isQueuedWait ? 'Wait time' : paused ? 'Active time (paused)' : 'Active time'}
    >
      {formatElapsedDuration(elapsed)}
    </span>
  )
})

interface SubagentShimmerTextProps {
  readonly active?: boolean
  readonly className?: string
  readonly children: React.ReactNode
}

/**
 * Compositor-only ink shimmer reserved for at most one primary live status line per view.
 * Uses a GPU-translated `::after` wash instead of repainting text background gradients.
 */
function SubagentShimmerText({
  active = true,
  className,
  children
}: SubagentShimmerTextProps): React.JSX.Element {
  return (
    <span
      className={cn(active && 'subagent-shimmer', className)}
      data-shimmer={active ? 'true' : undefined}
    >
      {children}
    </span>
  )
}

export {
  type SubagentGlyphTone,
  SubagentLiveDuration,
  type SubagentLiveDurationProps,
  SubagentShimmerText,
  type SubagentShimmerTextProps,
  SubagentStateGlyph,
  type SubagentStateGlyphProps,
  SubagentWorkingDots,
  type SubagentWorkingDotsProps
}
