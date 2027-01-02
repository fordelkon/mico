import { createHash } from 'node:crypto'
import type { ChatProviderMessage } from '@mico/ai-providers'
import type { SubagentContextMode } from '@mico/protocol'
import { DEFAULT_FORK_STAGGER_MS, type DelayFn } from '../types'

interface ForkStaggerEntryInput {
  readonly index: number
  readonly effectiveContextMode: SubagentContextMode
  readonly prefixDigest?: string
  readonly prefixCacheWarm?: boolean
}

interface ForkPrefixDigestOptions {
  readonly modelKey?: string
  readonly toolNames?: readonly string[]
}

interface ForkStaggerSlot {
  readonly index: number
  readonly isStaggerLeader: boolean
  readonly isStaggerFollower: boolean
  /** Resolves immediately for leaders/isolated runs; followers await leader's step 1 or timeout. */
  readonly waitBeforeStart: (
    signal?: AbortSignal,
    callbacks?: { readonly onWaitStart?: () => void }
  ) => Promise<void>
  /** Invoked by the leader once its first model step settles (or exits early) to release followers. */
  readonly markFirstStepSettled: () => void
}

interface ForkStaggerPlanOptions {
  readonly forkStaggerMs?: number
  readonly delay?: DelayFn
}

/**
 * Deterministic SHA-256 digest over a settled fork prefix so sibling workers sharing
 * an identical KV-cache prefix coordinate through the same stagger leader.
 */
function computeForkPrefixDigest(
  messages: readonly ChatProviderMessage[],
  options?: ForkPrefixDigestOptions
): string {
  const hash = createHash('sha256')
  if (options?.modelKey !== undefined) {
    hash.update('model:')
    hash.update(options.modelKey)
    hash.update('\n')
  }
  if (options?.toolNames !== undefined) {
    hash.update('tools:')
    for (const toolName of options.toolNames) {
      hash.update(toolName)
      hash.update('\0')
    }
    hash.update('\n')
  }
  for (const message of messages) {
    hash.update(message.role)
    hash.update('\0')
    for (const part of message.parts) {
      hash.update(part.type)
      hash.update('\0')
      if (part.type === 'text' || part.type === 'reasoning') {
        hash.update(part.text)
      } else if (part.type === 'tool-call') {
        hash.update(part.toolCallId)
        hash.update('\0')
        hash.update(part.toolName)
        hash.update('\0')
        hash.update(part.argumentsJson)
      } else {
        hash.update(part.toolCallId)
        hash.update('\0')
        hash.update(part.toolName)
        hash.update('\0')
        hash.update(part.output)
      }
      hash.update('\0')
    }
    hash.update('\n')
  }
  return hash.digest('hex')
}

/**
 * Abortable timer delay using `setTimeout` with clean listener and timer disposal.
 * Works deterministically under `vi.useFakeTimers()` without leaking handles.
 */
function defaultAbortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(
      signal.reason instanceof Error
        ? signal.reason
        : new Error('Aborted during fork stagger wait.')
    )
  }
  const boundedMs = Math.max(0, Math.floor(ms))
  if (boundedMs === 0) return Promise.resolve()

  return new Promise<void>((resolveDelay, rejectDelay) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      rejectDelay(
        signal?.reason instanceof Error
          ? signal.reason
          : new Error('Aborted during fork stagger wait.')
      )
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolveDelay()
    }, boundedMs)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function waitForLeaderOrDelay(
  leaderSettled: Promise<void>,
  staggerMs: number,
  signal: AbortSignal | undefined,
  delayFn: DelayFn
): Promise<void> {
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error('Aborted during fork stagger wait.')
  }
  const raceController = new AbortController()
  const onParentAbort = (): void => {
    raceController.abort(signal?.reason ?? new Error('Aborted during fork stagger wait.'))
  }
  signal?.addEventListener('abort', onParentAbort, { once: true })

  let leaderWon = false
  const leaderPromise = leaderSettled.then(() => {
    leaderWon = true
    raceController.abort(new Error('Fork leader settled'))
  })
  const timerPromise = delayFn(staggerMs, raceController.signal).catch((error) => {
    // Ignore internal cancellation when the leader won the race cleanly.
    if (leaderWon && !signal?.aborted) return
    throw error
  })

  try {
    await Promise.race([leaderPromise, timerPromise])
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error('Aborted during fork stagger wait.')
    }
  } finally {
    signal?.removeEventListener('abort', onParentAbort)
    if (!raceController.signal.aborted) {
      raceController.abort(new Error('Fork stagger wait settled'))
    }
  }
}

/**
 * Coordinates prompt-cache warm-up staggering for parallel fork batches:
 * When >= 2 workers launch with `effectiveContextMode === 'fork'` sharing a parent
 * `prefixDigest`, worker 0 starts immediately to populate the shared KV cache while
 * workers `1..k-1` await `Promise.race([worker0FirstStepSettled, delay(forkStaggerMs, signal)])`.
 */
function createForkStaggerPlan(
  entries: readonly ForkStaggerEntryInput[],
  options: ForkStaggerPlanOptions = {}
): readonly ForkStaggerSlot[] {
  const staggerMs = Math.max(0, Math.floor(options.forkStaggerMs ?? DEFAULT_FORK_STAGGER_MS))
  const delayFn = options.delay ?? defaultAbortableDelay

  const groupsByDigest = new Map<string, number[]>()
  for (const entry of entries) {
    if (
      entry.effectiveContextMode !== 'fork' ||
      !entry.prefixDigest ||
      entry.prefixCacheWarm === true
    ) {
      continue
    }
    const list = groupsByDigest.get(entry.prefixDigest)
    if (list) list.push(entry.index)
    else groupsByDigest.set(entry.prefixDigest, [entry.index])
  }

  const leaderResolvers = new Map<
    string,
    {
      readonly deferred: ReturnType<typeof Promise.withResolvers<void>>
      settled: boolean
    }
  >()
  const leaderIndexByDigest = new Map<string, number>()
  for (const [digest, indices] of groupsByDigest.entries()) {
    if (indices.length >= 2) {
      leaderIndexByDigest.set(digest, indices[0])
      leaderResolvers.set(digest, {
        deferred: Promise.withResolvers<void>(),
        settled: false
      })
    }
  }

  return entries.map((entry): ForkStaggerSlot => {
    const digest =
      entry.effectiveContextMode === 'fork' && entry.prefixCacheWarm !== true
        ? entry.prefixDigest
        : undefined
    const leaderIndex = digest !== undefined ? leaderIndexByDigest.get(digest) : undefined
    const leaderState = digest !== undefined ? leaderResolvers.get(digest) : undefined

    if (leaderIndex === undefined || leaderState === undefined) {
      return immediateForkSlot(entry.index)
    }

    if (entry.index === leaderIndex) {
      return {
        index: entry.index,
        isStaggerLeader: true,
        isStaggerFollower: false,
        waitBeforeStart: async (signal) => {
          signal?.throwIfAborted()
        },
        markFirstStepSettled: () => {
          if (leaderState.settled) return
          leaderState.settled = true
          leaderState.deferred.resolve()
        }
      }
    }

    return {
      index: entry.index,
      isStaggerLeader: false,
      isStaggerFollower: true,
      waitBeforeStart: async (signal, callbacks) => {
        signal?.throwIfAborted()
        if (leaderState.settled || staggerMs === 0) return
        callbacks?.onWaitStart?.()
        await waitForLeaderOrDelay(leaderState.deferred.promise, staggerMs, signal, delayFn)
      },
      markFirstStepSettled: () => {}
    }
  })
}

function immediateForkSlot(index: number): ForkStaggerSlot {
  return {
    index,
    isStaggerLeader: false,
    isStaggerFollower: false,
    waitBeforeStart: async (signal) => signal?.throwIfAborted(),
    markFirstStepSettled: () => {}
  }
}

export {
  computeForkPrefixDigest,
  createForkStaggerPlan,
  defaultAbortableDelay,
  type ForkPrefixDigestOptions,
  type ForkStaggerEntryInput,
  type ForkStaggerPlanOptions,
  type ForkStaggerSlot,
  immediateForkSlot
}
