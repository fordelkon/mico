import * as z from 'zod'
import { redactSecrets } from '../../governance/sandbox/secret-redactor'
import { defineAgentTool, registerTool, ToolValidationError } from '../../tools/contract'

type WorkerMessage = { runId: string; message: string }

/** The assigning turn owns the inbox, so unread messages survive worker settlement. */
class WorkerUpdates {
  #pending: WorkerMessage[] = []
  readonly #listeners = new Set<(runId: string) => void>()
  readonly #background = new Set<string>()
  readonly #activity = new Set<() => void>()

  track(runId: string): void {
    this.#background.add(runId)
  }

  settle(runId: string): void {
    if (this.#background.delete(runId)) {
      for (const wake of this.#activity) wake()
    }
  }

  get hasMessages(): boolean {
    return this.#pending.length > 0
  }

  async waitForActivity(signal: AbortSignal, steering: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    if (!this.#background.size || this.hasMessages || steering.aborted) return
    const next = Promise.withResolvers<void>()
    const wake = (): void => next.resolve()
    this.#activity.add(wake)
    signal.addEventListener('abort', wake, { once: true })
    steering.addEventListener('abort', wake, { once: true })
    try {
      await next.promise
      signal.throwIfAborted()
    } finally {
      this.#activity.delete(wake)
      signal.removeEventListener('abort', wake)
      steering.removeEventListener('abort', wake)
    }
  }

  subscribe(runIds: ReadonlySet<string>, wake: () => void): () => void {
    const listener = (runId: string): void => {
      if (runIds.has(runId)) wake()
    }
    this.#listeners.add(listener)
    if (this.#pending.some(({ runId }) => runIds.has(runId))) wake()
    return () => this.#listeners.delete(listener)
  }

  take(runIds?: ReadonlySet<string>): WorkerMessage[] {
    if (!runIds) return this.#pending.splice(0)
    const messages = this.#pending.filter(({ runId }) => runIds.has(runId))
    this.#pending = this.#pending.filter(({ runId }) => !runIds.has(runId))
    return messages
  }

  tool(runId: string, record: (message: string, toolCallId: string) => void) {
    const publish = (message: string, toolCallId: string) => {
      if (this.#pending.filter((entry) => entry.runId === runId).length >= 4) {
        throw new ToolValidationError(
          'Update queue full. Include further findings in your final report.'
        )
      }
      this.#pending.push({ runId, message })
      record(message, toolCallId)
      for (const notify of this.#listeners) notify(runId)
      for (const wake of this.#activity) wake()
    }
    return registerTool(
      defineAgentTool({
        name: 'MessageParent',
        description:
          'Tell the parent promptly about a blocker, a decision you need, or a finding that unblocks another worker. The parent receives your message at its next step or during a wait. Continue independent work and finish with evidence and any unresolved questions. Do not poll for a reply.',
        inputSchema: z.strictObject({ message: z.string().trim().min(1).max(1024) }),
        isConcurrencySafe: () => true,
        operation: () => ({ kind: 'read-only' }),
        async execute(input, context) {
          context.signal.throwIfAborted()
          publish(redactSecrets(input.message).text, context.toolCallId)
          return { output: 'Update queued for the parent. Continue your assignment.' }
        }
      })
    )
  }
}

export { WorkerUpdates }
