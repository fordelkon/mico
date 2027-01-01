import type { SubagentWaitResult } from '../../../ports/subagent-orchestrator'
import { ToolValidationError } from '../../../tools/core/contract'

type WorkerMessage = NonNullable<SubagentWaitResult['messages']>[number]

function wakesParent(entry: WorkerMessage): boolean {
  // Basic updates wake the parent. Coordinated notes and unsolicited findings stay quiet.
  if (!entry.assignmentId) return true
  return entry.kind !== 'note' && (entry.kind !== 'finding' || !!entry.replyTo)
}

function isDecision(entry: WorkerMessage): boolean {
  return entry.kind === 'blocked' || entry.kind === 'question'
}

type Question = {
  message: WorkerMessage
  answered: ReturnType<typeof Promise.withResolvers<void>>
  claimed: boolean
}

const DEFAULT_MAILBOX_COALESCE_QUIET_MS = 120
const DEFAULT_MAILBOX_COALESCE_MAX_MS = 350
const MAX_PENDING_UPDATES_PER_WORKER = 4

interface WaitForActivityOptions {
  readonly quietMs?: number
  readonly maxMs?: number
}

/** One parent turn owns the inbox. Reading a question does not answer it. */
class WorkerMailbox {
  readonly #pending = new Set<WorkerMessage>()
  readonly #questions = new Map<string, Question>()
  readonly #listeners = new Set<(event: WorkerMessage | undefined) => void>()
  readonly #background = new Set<string>()
  #canReply?: () => boolean
  #hasReport?: () => boolean

  open(canReply: () => boolean, hasReport: () => boolean): void {
    this.#canReply = canReply
    this.#hasReport = hasReport
  }

  get interactive(): boolean {
    return this.#canReply?.() === true
  }

  close(abort: (runId: string) => void): void {
    this.#canReply = undefined
    this.#hasReport = undefined
    for (const runId of this.#questions.keys()) {
      abort(runId)
      this.release(runId)
    }
  }

  track(runId: string): void {
    this.#background.add(runId)
  }

  targets(): Set<string> {
    // Messages can outlive their sender. Detached work never joins an implicit wait.
    return new Set(this.#background)
  }

  get hasReport(): boolean {
    return this.#hasReport?.() === true
  }

  settle(runId: string): void {
    this.release(runId)
    if (this.#background.delete(runId)) {
      for (const notify of this.#listeners) notify(undefined)
    }
  }

  get hasMessages(): boolean {
    return this.pending().some(wakesParent)
  }

  get unanswered(): string[] {
    return [...this.#questions]
      .filter(([, question]) => !question.claimed && question.message.kind === 'blocked')
      .map(([runId]) => runId)
  }

  async waitForActivity(
    signal: AbortSignal,
    steering: AbortSignal,
    options?: WaitForActivityOptions
  ): Promise<void> {
    signal.throwIfAborted()
    if (!this.#background.size || this.hasMessages || steering.aborted) return

    const quietMs = Math.max(0, Math.floor(options?.quietMs ?? DEFAULT_MAILBOX_COALESCE_QUIET_MS))
    const maxMs = Math.max(quietMs, Math.floor(options?.maxMs ?? DEFAULT_MAILBOX_COALESCE_MAX_MS))
    const next = Promise.withResolvers<void>()
    let quietTimer: ReturnType<typeof setTimeout> | undefined
    let maxTimer: ReturnType<typeof setTimeout> | undefined

    const clearTimers = (): void => {
      if (quietTimer !== undefined) {
        clearTimeout(quietTimer)
        quietTimer = undefined
      }
      if (maxTimer !== undefined) {
        clearTimeout(maxTimer)
        maxTimer = undefined
      }
    }

    const wakeImmediate = (): void => {
      clearTimers()
      next.resolve()
    }

    const onActivity = (event: WorkerMessage | undefined): void => {
      // Urgent signals wake in 0 ms without scheduling a timer:
      // - Last tracked background worker settled (`#background.size === 0`)
      // - Worker paused for a decision
      // - Parent steering or cancellation
      if (
        quietMs === 0 ||
        !this.#background.size ||
        (event && isDecision(event)) ||
        this.unanswered.length > 0 ||
        steering.aborted ||
        signal.aborted
      ) {
        wakeImmediate()
        return
      }

      // Active sibling background workers remain in flight: coalesce rapid
      // sibling settlements and progress updates over a short quiet window
      // capped by `maxMs` from the first activity in this wakeup cycle.
      if (maxTimer === undefined) {
        maxTimer = setTimeout(wakeImmediate, maxMs)
      }
      if (quietTimer !== undefined) {
        clearTimeout(quietTimer)
      }
      quietTimer = setTimeout(wakeImmediate, quietMs)
    }

    this.#listeners.add(onActivity)
    signal.addEventListener('abort', wakeImmediate, { once: true })
    steering.addEventListener('abort', wakeImmediate, { once: true })
    try {
      await next.promise
      signal.throwIfAborted()
    } finally {
      clearTimers()
      this.#listeners.delete(onActivity)
      signal.removeEventListener('abort', wakeImmediate)
      steering.removeEventListener('abort', wakeImmediate)
    }
  }

  // A parent waiting for one worker must still be able to unblock a sibling.
  subscribe(runIds: ReadonlySet<string>, wake: () => void, includeQuestions = false): () => void {
    const matches = (event: WorkerMessage) =>
      wakesParent(event) &&
      (runIds.has(event.runId) ||
        (includeQuestions && (isDecision(event) || event.kind === 'coordinate' || !!event.replyTo)))
    const listener = (event: WorkerMessage | undefined): void => {
      if (event && matches(event)) wake()
    }
    this.#listeners.add(listener)
    if (this.pending().some(matches) || (includeQuestions && this.unanswered.length)) wake()
    return () => this.#listeners.delete(listener)
  }

  pending(): WorkerMessage[] {
    return [...this.#pending]
  }

  acknowledge(messages: Iterable<WorkerMessage>): void {
    for (const message of messages) this.#pending.delete(message)
  }

  take(runIds?: ReadonlySet<string>, automatic = false): WorkerMessage[] {
    const messages = this.pending().filter(
      (entry) =>
        automatic ||
        !runIds ||
        runIds.has(entry.runId) ||
        isDecision(entry) ||
        entry.kind === 'coordinate' ||
        !!entry.replyTo
    )
    if (runIds) {
      for (const { message, claimed } of this.#questions.values()) {
        if (!claimed && message.kind === 'blocked' && !messages.includes(message))
          messages.push(message)
      }
    }
    this.acknowledge(messages)
    return messages
  }

  // Reserve before the steering write so two windows cannot answer the same question.
  claim(runId: string, replyTo?: string) {
    const question = this.#questions.get(runId)
    if (replyTo !== undefined && question?.message.messageId !== replyTo) {
      throw new ToolValidationError(
        'This question is no longer pending. Check the latest worker message.'
      )
    }
    if (!question) return undefined
    if (question.claimed) throw new ToolValidationError('A reply is already being delivered.')
    question.claimed = true
    return {
      messageId: question.message.messageId,
      validate: () => {
        if (this.#questions.get(runId) !== question)
          throw new ToolValidationError('The worker stopped waiting before delivery.')
      },
      cancel: () => {
        if (this.#questions.get(runId) !== question) return
        question.claimed = false
        this.#pending.add(question.message)
        for (const notify of this.#listeners) notify(question.message)
      },
      commit: () => {
        if (this.#questions.get(runId) !== question)
          throw new ToolValidationError('The worker stopped waiting before delivery.')
        this.release(runId)
      }
    }
  }

  release(runId: string): void {
    const question = this.#questions.get(runId)
    if (!question) return
    this.#questions.delete(runId)
    this.#pending.delete(question.message)
    question.answered.resolve()
  }

  reply(runId: string, signal: AbortSignal): Promise<void> | undefined {
    const question = this.#questions.get(runId)
    if (question?.message.kind !== 'blocked') return
    const abort = () => this.release(runId)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    return question.answered.promise.finally(() => signal.removeEventListener('abort', abort))
  }

  prepare(entry: WorkerMessage): () => void {
    const { runId } = entry
    const check = () => {
      if (isDecision(entry)) {
        const held = this.#questions.get(runId)
        if (!this.interactive)
          throw new ToolValidationError('The parent is no longer accepting questions.')
        if (entry.replyTo) {
          if (
            !held ||
            held.claimed ||
            held.message.kind === 'blocked' ||
            held.message.messageId !== entry.replyTo
          ) {
            throw new ToolValidationError('Only an open question can be escalated.')
          }
          if (held.message.message !== entry.message) {
            throw new ToolValidationError(
              'Keep the exact question text when escalating it. Add context in references.'
            )
          }
        } else if (held) {
          throw new ToolValidationError(
            'A question is already open. Use its messageId to escalate it.'
          )
        }
      } else {
        // Quiet evidence must never fill the slots needed to interrupt a wait.
        const unread = this.pending().filter(
          (item) =>
            item.runId === runId && !isDecision(item) && wakesParent(item) === wakesParent(entry)
        )
        if (unread.length >= MAX_PENDING_UPDATES_PER_WORKER) {
          const oldest = unread.find((item) => item.kind === 'note')
          if (oldest) return oldest
          if (entry.kind === 'note') return entry
          throw new ToolValidationError(
            'Update queue full. Include further findings in your final report.'
          )
        }
      }
      return undefined
    }
    check()
    return () => {
      const replaced = check()
      if (replaced === entry) return
      if (replaced) this.#pending.delete(replaced)
      if (isDecision(entry)) {
        const held = this.#questions.get(runId)
        if (held) {
          this.#pending.delete(held.message)
          held.message = entry
        } else {
          this.#questions.set(runId, {
            message: entry,
            claimed: false,
            answered: Promise.withResolvers<void>()
          })
        }
      }
      this.#pending.add(entry)
      if (wakesParent(entry)) for (const notify of this.#listeners) notify(entry)
    }
  }
}

export {
  DEFAULT_MAILBOX_COALESCE_MAX_MS,
  DEFAULT_MAILBOX_COALESCE_QUIET_MS,
  MAX_PENDING_UPDATES_PER_WORKER,
  type WaitForActivityOptions,
  WorkerMailbox,
  type WorkerMessage
}
