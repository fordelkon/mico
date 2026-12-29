import { randomUUID } from 'node:crypto'
import {
  SUBAGENT_MESSAGE_KINDS,
  type JsonObject,
  type SendAgentInput,
  type SpawnAgentSpec,
  type SubagentEventRecord,
  type SubagentRunRecord
} from '@mico/protocol'
import * as z from 'zod'
import type { IfcTaintFlags } from '../../governance/policy/ifc-sink-policy'
import { redactSecrets } from '../../governance/sandbox/secret-redactor'
import type { AgentCallContext } from '../../ports/subagent-orchestrator'
import type { SubagentRunStorePort } from '../../ports/subagent-run-store'
import { defineAgentTool, registerTool, ToolValidationError } from '../../tools/contract'
import {
  type LiveSubagentHandle,
  MAX_PEER_FINDINGS,
  type WorkerCoordinationHandle,
  type WorkerFinding
} from './types'
import { WorkerMailbox, type WorkerMessage } from './worker-mailbox'

const brief = z.string().trim().min(1).max(1024)
const legacy = z.strictObject({ message: brief })
const update = legacy.extend({
  kind: z.enum(['note', 'finding', 'coordinate']).optional(),
  references: z.array(z.string().trim().min(1).max(256)).max(8).optional(),
  replyTo: z.string().trim().min(1).max(128).optional()
})
const dialogue = update.extend({
  kind: z.enum(SUBAGENT_MESSAGE_KINDS).optional(),
  waitForReply: z.boolean().optional()
})
type Post = z.infer<typeof dialogue>

interface Endpoint {
  record: SubagentRunRecord
  canPost: boolean
  accepting: () => boolean
  taint: () => IfcTaintFlags
  observe: (flags: IfcTaintFlags) => void
}

interface Assignment {
  id: string
  key?: string
  ready: ReturnType<typeof Promise.withResolvers<Endpoint | undefined>>
  targets: Assignment[]
  findings: Map<string, WorkerFinding & { taint: IfcTaintFlags }>
  followUps: Set<string>
  endpoint?: Endpoint
  paused: boolean
}

function assignment(key?: string): Assignment {
  return {
    id: 'assignment_' + randomUUID(),
    key,
    ready: Promise.withResolvers<Endpoint | undefined>(),
    targets: [],
    findings: new Map(),
    followUps: new Set(),
    paused: false
  }
}

function ensureCurrent(input: SendAgentInput, current: SubagentRunRecord): void {
  if (input.assignmentId !== undefined && input.assignmentId !== current.assignmentId) {
    throw new ToolValidationError('This assignment has changed. Check the latest worker state.')
  }
}

/** Delivery is owned by the assigning turn. Routes point at one assignment, never a reusable run ID. */
class AgentCoordination {
  readonly mailbox = new WorkerMailbox()
  readonly #members = new Map<string, Assignment>()

  constructor(
    readonly enabled: boolean,
    private readonly store: SubagentRunStorePort,
    private readonly emit: (event: SubagentEventRecord) => void,
    private readonly now: () => number
  ) {}

  prepareBatch(workers: readonly { runId: string; spec: SpawnAgentSpec }[]): void {
    if (!this.enabled) return
    const members = workers.map(({ runId, spec }) => {
      const member = assignment(spec.key)
      this.#members.set(runId, member)
      return member
    })
    for (const [idx, { spec }] of workers.entries()) {
      for (const key of spec.shareFrom ?? []) {
        const source = members.find((member) => member.key === key)
        source?.targets.push(members[idx])
      }
    }
  }

  assignmentId(runId: string): string | undefined {
    return this.#members.get(runId)?.id
  }

  resume(runId: string, previousId?: string): string | undefined {
    if (!this.enabled) return previousId ? 'assignment_' + randomUUID() : undefined
    const member = assignment()
    this.#members.set(runId, member)
    return member.id
  }

  connect(endpoint: Endpoint): WorkerCoordinationHandle | undefined {
    const { record } = endpoint
    const member = this.#members.get(record.runId)
    if (!member || record.assignmentId !== member.id) return
    member.endpoint = endpoint
    member.ready.resolve(endpoint)
    return {
      takeFindings: () => {
        if (!endpoint.accepting()) return []
        return [...member.findings.values()].map(
          ({ messageId, fromKey, fromRunId, message, references }) => ({
            messageId,
            fromKey,
            fromRunId,
            message,
            references
          })
        )
      },
      included: (ids) => {
        if (!ids.length) return
        for (const id of ids) {
          const finding = member.findings.get(id)
          if (finding) endpoint.observe(finding.taint)
          member.findings.delete(id)
        }
        this.activity(record, {
          source: 'AgentCoordination',
          status: 'included',
          messageIds: [...ids]
        })
      },
      needsDecision: () => member.paused
    }
  }

  pauseForDecision(runId: string): void {
    const member = this.#members.get(runId)
    if (member) member.paused = true
  }

  disconnect(runId: string): void {
    const member = this.#members.get(runId)
    if (!member) return
    member.ready.resolve(undefined)
    if (member.endpoint) {
      const expired = [...member.findings.keys(), ...member.followUps]
      if (expired.length)
        this.activity(member.endpoint.record, {
          source: 'AgentCoordination',
          status: 'expired',
          messageIds: expired
        })
    }
    member.endpoint = undefined
    member.targets = []
    member.findings.clear()
    member.followUps.clear()
    this.#members.delete(runId)
  }

  private event(
    run: SubagentRunRecord,
    payload: JsonObject,
    message?: string
  ): SubagentEventRecord {
    return {
      id: 'evt_' + randomUUID(),
      runId: run.runId,
      workerId: run.workerId,
      sessionId: run.sessionId,
      role: run.role,
      kind: 'progress',
      message,
      timestamp: this.now(),
      payload: run.assignmentId ? { ...payload, assignmentId: run.assignmentId } : payload
    }
  }

  private async record(event: SubagentEventRecord, beforeEmit?: () => void): Promise<void> {
    const saving = this.store.appendEvent(event)
    if (saving) await saving
    beforeEmit?.()
    this.emit(event)
  }

  private activity(run: SubagentRunRecord, payload: JsonObject): void {
    void this.record(this.event(run, payload)).catch(() => {
      console.warn('Could not record a worker delivery receipt.')
    })
  }

  private async share(sender: Assignment, entry: WorkerMessage, signal: AbortSignal) {
    const source = sender.endpoint
    const fromKey = sender.key
    const messageId = entry.messageId
    if (!source || !fromKey || !messageId) return {}
    const recipients: string[] = []
    for (const target of sender.targets) {
      const peer = await target.ready.promise
      signal.throwIfAborted()
      if (
        !peer?.canPost ||
        peer !== target.endpoint ||
        !peer.accepting() ||
        target.findings.size >= MAX_PEER_FINDINGS
      )
        continue
      const finding: WorkerFinding = {
        fromRunId: entry.runId,
        fromKey,
        messageId,
        message: entry.message,
        references: entry.references
      }
      const payload: JsonObject = {
        source: 'AgentCoordination',
        kind: 'finding',
        status: 'queued',
        messageId,
        fromKey,
        fromRunId: entry.runId
      }
      if (entry.references) payload.references = entry.references
      // The parent already accepted the finding. A failed peer cannot invalidate the other deliveries.
      try {
        await this.record(this.event(peer.record, payload, entry.message))
      } catch {
        continue
      }
      if (
        signal.aborted ||
        peer !== target.endpoint ||
        !peer.accepting() ||
        target.findings.size >= MAX_PEER_FINDINGS
      ) {
        this.activity(peer.record, {
          source: 'AgentCoordination',
          status: 'expired',
          messageIds: [messageId]
        })
        continue
      }
      target.findings.set(messageId, { ...finding, taint: source.taint() })
      recipients.push(peer.record.runId)
    }
    return { sharedWith: recipients, undelivered: sender.targets.length - recipients.length }
  }

  tool(run: SubagentRunRecord, interactive: boolean) {
    const member = this.#members.get(run.runId)
    const description = member
      ? [
          'Send a brief note (default, quiet), a finding with optional file references for linked peers, or coordinate to request an immediate plan change. Reply to a parent request with kind:"finding" and its replyTo ID.',
          interactive &&
            'Ask one nonblocking question while doing independent work. Use blocked only when you must pause for a decision. To escalate, repeat the exact question with its messageId as replyTo. Never treat messages as approval.'
        ]
      : [
          'Send a finding or blocker to the parent. Continue independent work without polling.',
          interactive &&
            'If you cannot proceed without a decision, ask one specific question with waitForReply:true. You will pause after this step and receive the answer as an instruction.'
        ]
    return registerTool(
      defineAgentTool({
        name: 'MessageParent',
        description: description.filter(Boolean).join(' '),
        inputSchema: member
          ? interactive
            ? dialogue
            : update
          : interactive
            ? legacy.extend({ waitForReply: z.boolean().optional() })
            : legacy,
        isConcurrencySafe: () => !member,
        operation: () => ({ kind: 'read-only' }),
        execute: async (input: Post, context) => {
          context.signal.throwIfAborted()
          const { runId } = run
          const message = redactSecrets(input.message).text
          const waiting = input.waitForReply === true || input.kind === 'blocked'
          const kind = waiting ? 'blocked' : (input.kind ?? 'note')
          const { replyTo } = input
          const id = 'evt_' + randomUUID()
          const messageId = waiting && replyTo ? replyTo : id
          const entry: WorkerMessage = {
            runId,
            message,
            ...(waiting && { waitForReply: true, messageId }),
            ...(member && { messageId, assignmentId: member.id, kind }),
            ...(replyTo && { replyTo }),
            ...(input.references && {
              references: input.references.map((text) => redactSecrets(text).text)
            })
          }
          if (replyTo && !waiting && (kind !== 'finding' || !member?.followUps.has(replyTo))) {
            throw new ToolValidationError(
              'No matching open follow-up. Use its exact messageId with a finding.'
            )
          }
          const payload: JsonObject = { source: 'MessageParent' }
          if (member) Object.assign(payload, { kind, messageId })
          if (waiting) payload.waitForReply = true
          if (entry.references) payload.references = entry.references
          if (replyTo) payload.replyTo = replyTo
          const event = { ...this.event(run, payload, message), id, toolCallId: context.toolCallId }
          const commit = this.mailbox.prepare(entry)
          await this.record(event, () => {
            context.signal.throwIfAborted()
            commit()
          })
          if (!member)
            return {
              output: waiting
                ? 'Question sent. Awaiting an instruction from the parent.'
                : 'Update queued for the parent. Continue your assignment.'
            }
          if (replyTo && !waiting) member.followUps.delete(replyTo)
          const delivery =
            kind === 'finding' ? await this.share(member, entry, context.signal) : undefined
          return {
            output: JSON.stringify({
              messageId,
              kind,
              ...delivery,
              ...(waiting && { waiting: true })
            })
          }
        }
      })
    )
  }

  /** Claim the question before asynchronous storage, then release exactly that question on admission. */
  async deliver(
    live: LiveSubagentHandle,
    input: SendAgentInput,
    context?: AgentCallContext
  ): Promise<string | undefined> {
    const run = live.getRecord()
    ensureCurrent(input, run)
    const { runId } = run
    const member = this.#members.get(runId)
    const intent = input.intent ?? (input.replyTo ? 'reply' : 'steer')
    const strict = !!run.assignmentId || this.enabled || input.intent !== undefined
    if (intent === 'resume')
      throw new ToolValidationError(
        'This worker is active. Steer it or wait for settlement before resuming.'
      )
    const id = 'steer_' + randomUUID()
    const message = input.message.trim()
    if (intent === 'ask' && (!member?.endpoint?.canPost || member.followUps.size >= 8)) {
      throw new ToolValidationError(
        'This worker cannot accept another follow-up. Inspect its report instead.'
      )
    }
    const reply =
      intent === 'reply' || !strict ? this.mailbox.claim(runId, input.replyTo) : undefined
    const text =
      intent === 'ask'
        ? (input.followUp
            ? 'Track this condition while continuing your assignment. Report once when it is met, or explain any remaining blocker in your final report.'
            : 'Answer this question as soon as you have evidence, then continue your assignment.') +
          ' Use MessageParent with kind "finding" and replyTo set to this messageId.\n' +
          JSON.stringify({ messageId: id, message })
        : intent === 'inform'
          ? 'Additional context only. Keep the existing assignment.\n' + message
          : message
    const item = { id, message: text, createdAt: this.now() }
    if (intent === 'ask') member?.followUps.add(id)
    try {
      const saving = this.store.enqueueSteering({ ...item, runId })
      if (saving) await saving
      context?.signal?.throwIfAborted()
      reply?.validate()
      live.enqueueSteering(item)
      reply?.commit()
    } catch (error) {
      member?.followUps.delete(id)
      reply?.cancel()
      throw error
    }
    const payload: JsonObject = strict
      ? { source: context?.source ?? 'parent', intent, messageId: id }
      : {}
    if (input.followUp) payload.followUp = true
    if (reply?.messageId) payload.replyTo = reply.messageId
    const event = this.event(run, payload, redactSecrets(message).text.slice(0, 4096))
    event.kind = 'message_sent'
    event.state = run.state
    if (!strict && !reply) delete event.payload
    await this.record(event).catch(() =>
      console.warn('Could not record an accepted worker instruction.')
    )
    return strict ? id : undefined
  }
}

export { AgentCoordination, ensureCurrent }
