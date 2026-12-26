import * as z from 'zod'
import { redactSecrets } from '../../governance/sandbox/secret-redactor'
import { defineAgentTool, registerTool, ToolValidationError } from '../../tools/contract'

/** Live hints for one assignment. The durable final report supersedes unread hints. */
class WorkerUpdates {
  readonly #pending: string[] = []
  readonly #listeners = new Set<() => void>()

  subscribe(wake: () => void): () => void {
    this.#listeners.add(wake)
    if (this.#pending.length) wake()
    return () => this.#listeners.delete(wake)
  }

  take(): string[] {
    return this.#pending.splice(0)
  }

  tool(record: (message: string) => void) {
    const publish = (message: string) => {
      if (this.#pending.length >= 4) {
        throw new ToolValidationError(
          'Update queue full. Include further findings in your final report.'
        )
      }
      this.#pending.push(message)
      record(message)
      for (const wake of this.#listeners) wake()
    }
    return registerTool(
      defineAgentTool({
        name: 'MessageParent',
        description:
          'Notify the parent of a blocker or a finding that changes its plan. This wakes WaitAgents without stopping you. Continue independent work and finish with a complete report, including unresolved questions. Do not poll for a reply.',
        inputSchema: z.strictObject({ message: z.string().trim().min(1).max(1024) }),
        isConcurrencySafe: () => true,
        operation: () => ({ kind: 'read-only' }),
        async execute(input, context) {
          context.signal.throwIfAborted()
          publish(redactSecrets(input.message).text)
          return { output: 'Update queued for the parent. Continue your assignment.' }
        }
      })
    )
  }
}

export { WorkerUpdates }
