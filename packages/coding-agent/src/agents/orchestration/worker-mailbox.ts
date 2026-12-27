import { randomUUID } from 'node:crypto'
import * as z from 'zod'
import { redactSecrets } from '../../governance/sandbox/secret-redactor'
import { defineAgentTool, registerTool, ToolValidationError } from '../../tools/contract'

type WorkerMessage = { runId: string; message: string; messageId?: string; waitForReply?: true }
type Question = {
  message: WorkerMessage
  answered: ReturnType<typeof Promise.withResolvers<void>>
  claimed: boolean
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
    return new Set([...this.#background, ...this.pending().map(({ runId }) => runId)])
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
    return this.#pending.size > 0
  }

  get unanswered(): string[] {
    return [...this.#questions].filter(([, question]) => !question.claimed).map(([runId]) => runId)
  }

  async waitForActivity(signal: AbortSignal, steering: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    if (!this.#background.size || this.hasMessages || steering.aborted) return
    const next = Promise.withResolvers<void>()
    const wake = (): void => next.resolve()
    this.#listeners.add(wake)
    signal.addEventListener('abort', wake, { once: true })
    steering.addEventListener('abort', wake, { once: true })
    try {
      await next.promise
      signal.throwIfAborted()
    } finally {
      this.#listeners.delete(wake)
      signal.removeEventListener('abort', wake)
      steering.removeEventListener('abort', wake)
    }
  }

  // A parent waiting for one worker must still be able to unblock a sibling.
  subscribe(runIds: ReadonlySet<string>, wake: () => void, includeQuestions = false): () => void {
    const matches = (event: WorkerMessage) =>
      runIds.has(event.runId) || (includeQuestions && event.waitForReply)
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

  take(runIds?: ReadonlySet<string>): WorkerMessage[] {
    const messages = this.pending().filter((entry) => !runIds || runIds.has(entry.runId))
    if (runIds) {
      for (const { message, claimed } of this.#questions.values()) {
        if (!claimed && !messages.includes(message)) messages.push(message)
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
    if (!question) return
    const abort = () => this.release(runId)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    return question.answered.promise.finally(() => signal.removeEventListener('abort', abort))
  }

  tool(
    runId: string,
    record: (message: string, toolCallId: string, id: string, waitForReply: boolean) => void,
    allowQuestions: boolean
  ) {
    const publish = (message: string, toolCallId: string, waiting: boolean) => {
      if (waiting && (!this.interactive || this.#questions.has(runId))) {
        throw new ToolValidationError(
          'The parent cannot accept another question. Report unresolved work.'
        )
      }
      if (this.pending().filter((entry) => entry.runId === runId).length >= 4) {
        throw new ToolValidationError(
          'Update queue full. Include further findings in your final report.'
        )
      }
      const id = `evt_${randomUUID()}`
      const entry: WorkerMessage = waiting
        ? { runId, message, waitForReply: true, messageId: id }
        : { runId, message }
      if (waiting) {
        this.#questions.set(runId, {
          message: entry,
          answered: Promise.withResolvers<void>(),
          claimed: false
        })
      }
      this.#pending.add(entry)
      record(message, toolCallId, id, waiting)
      for (const notify of this.#listeners) notify(entry)
    }
    const messageField = z.string().trim().min(1).max(1024)
    return registerTool(
      defineAgentTool({
        name: 'MessageParent',
        description: [
          'Send a finding or blocker to the parent. Continue independent work without polling.',
          allowQuestions &&
            'If you cannot proceed without a decision, ask one specific question with waitForReply:true. You will pause after this step and receive the answer as an instruction.'
        ]
          .filter(Boolean)
          .join(' '),
        inputSchema: allowQuestions
          ? z.strictObject({ message: messageField, waitForReply: z.boolean().optional() })
          : z.strictObject({ message: messageField }),
        isConcurrencySafe: () => true,
        operation: () => ({ kind: 'read-only' }),
        async execute(input, context) {
          context.signal.throwIfAborted()
          const waiting = 'waitForReply' in input && input.waitForReply === true
          publish(redactSecrets(input.message).text, context.toolCallId, waiting)
          return {
            output: waiting
              ? 'Question sent. Awaiting an instruction from the parent.'
              : 'Update queued for the parent. Continue your assignment.'
          }
        }
      })
    )
  }
}

export { WorkerMailbox, type WorkerMessage }
