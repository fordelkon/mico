import type { ChatProviderMessage } from '@mico/ai-providers'
import type {
  ContextMeasurement,
  ContextProjectionDecisionSource,
  ContextProjectionOptionalDecision
} from '@mico/protocol'
import type {
  ContextBuilder,
  ContextDraftEntry,
  ProjectionTraceCollector
} from '../../context/context-builder'
import { insertOptionalReference } from '../../context/optional-input'
import type { PreparedProviderInput } from '../../context/compression/budget-projection'
import { needsHandoff, type OptionalReferenceItem } from './plan-fence-gate'
import type { Ring1PrefixBundle } from './ring-assembly'

interface OptionalReferenceAdmissionState {
  referencesPending: boolean
  referencesAdmittedStep: number | undefined
  catalogDecision: ContextProjectionOptionalDecision
  handoffDecision: ContextProjectionOptionalDecision
  matchesDecision: ContextProjectionOptionalDecision
}

function createInitialOptionalDecisions(input: {
  readonly catalog: OptionalReferenceItem | null
  readonly handoff: OptionalReferenceItem | null
  readonly matches: OptionalReferenceItem | null
  readonly automaticSkills: boolean
  readonly hasInvocation: boolean
}): OptionalReferenceAdmissionState {
  return {
    referencesPending: Boolean(input.catalog || input.handoff || input.matches),
    referencesAdmittedStep: undefined,
    catalogDecision: input.catalog
      ? {
          source: 'skill_catalog',
          label: 'L0 skill domain map',
          status: 'skipped_policy',
          tokens: input.catalog.cost,
          reason: 'Pending step-1 admission'
        }
      : {
          source: 'skill_catalog',
          label: 'L0 skill domain map',
          status: 'empty',
          tokens: 0,
          reason: input.automaticSkills
            ? 'No workspace skills available'
            : 'Automatic skill discovery disabled'
        },
    handoffDecision: input.handoff
      ? {
          source: 'task_handoff',
          label: 'PlanFence task handoff',
          status: 'skipped_policy',
          tokens: input.handoff.cost,
          reason: 'Pending step-1 admission'
        }
      : {
          source: 'task_handoff',
          label: 'PlanFence task handoff',
          status: 'empty',
          tokens: 0,
          reason: 'No pending checkpoint handoff'
        },
    matchesDecision: input.matches
      ? {
          source: 'skill_suggestions',
          label: 'Hybrid BM25 skill suggestions',
          status: 'skipped_policy',
          tokens: input.matches.cost,
          reason: 'Pending step-1 admission'
        }
      : {
          source: 'skill_suggestions',
          label: 'Hybrid BM25 skill suggestions',
          status: input.hasInvocation ? 'skipped_policy' : 'empty',
          tokens: 0,
          reason: input.hasInvocation
            ? 'Skipped: user explicitly invoked a skill'
            : 'No matching skills above threshold'
        }
  }
}

function formatStepOptionalDecision(
  decision: ContextProjectionOptionalDecision,
  currentStep: number,
  referencesAdmittedStep: number | undefined,
  midTurnCompactedCount: number,
  isRing1 = false
): ContextProjectionOptionalDecision {
  if (decision.status !== 'admitted') return decision
  if (midTurnCompactedCount > 0) {
    return {
      ...decision,
      reason: isRing1
        ? 'Carried forward after mid-turn compaction (Ring-1)'
        : 'Carried forward after mid-turn compaction'
    }
  }
  if (referencesAdmittedStep !== undefined && currentStep > referencesAdmittedStep) {
    return {
      ...decision,
      reason: isRing1
        ? `Carried forward from step ${referencesAdmittedStep} (Ring-1)`
        : `Carried forward from step ${referencesAdmittedStep}`
    }
  }
  return decision
}

const BUDGET_SKIPPED_REASON = 'Skipped: exceeds remaining input budget'

type SharedOptionalReferenceSource = ContextProjectionDecisionSource & ContextDraftEntry['source']

type TryAdmitOptionalReferenceInput = {
  readonly messages: ChatProviderMessage[]
  readonly measurement: ContextMeasurement | undefined
  readonly item: OptionalReferenceItem
  readonly builder: ContextBuilder | undefined
  readonly index?: number
  readonly trace?: ProjectionTraceCollector | undefined
  readonly onAdmitted?: (message: ChatProviderMessage) => void
  readonly ring: ContextDraftEntry['ring']
  readonly label: string
  readonly detail: string
  readonly admittedReason: string
} & (
  | { readonly source: SharedOptionalReferenceSource; readonly entrySource?: never }
  | {
      readonly source: ContextProjectionDecisionSource
      readonly entrySource: ContextDraftEntry['source']
    }
)

function tryAdmitOptionalReference(
  input: TryAdmitOptionalReferenceInput
): ContextProjectionOptionalDecision {
  const { messages, measurement, item, index, builder, trace, onAdmitted, source, label } = input
  const inserted =
    index === undefined
      ? insertOptionalReference(messages, measurement, item)
      : insertOptionalReference(messages, measurement, item, index)
  if (!inserted) {
    return {
      source,
      label,
      status: 'skipped_budget',
      tokens: item.cost,
      reason: BUDGET_SKIPPED_REASON
    }
  }
  onAdmitted?.(item.message)
  const entry: ContextDraftEntry = {
    message: item.message,
    ring: input.ring,
    source: input.entrySource ?? input.source,
    bucket: item.bucket,
    label,
    detail: input.detail
  }
  if (index === undefined) {
    builder?.add(entry)
  } else {
    builder?.insertAt(index, entry)
    trace?.shiftFrom(index, 1)
  }
  return {
    source,
    label,
    status: 'admitted',
    tokens: item.cost,
    reason: input.admittedReason
  }
}

interface AdmitOptionalReferencesInput {
  readonly state: OptionalReferenceAdmissionState
  readonly prepared: PreparedProviderInput
  readonly history: readonly ChatProviderMessage[]
  readonly boundary: number
  readonly toolsAllowed: boolean
  readonly stepNumber: number
  readonly ring1: Ring1PrefixBundle
  readonly handoff: OptionalReferenceItem | null
  readonly staticExtras: ChatProviderMessage[]
  readonly dynamicExtras: ChatProviderMessage[]
  readonly builder: ContextBuilder
  readonly trace: ProjectionTraceCollector | undefined
}

/**
 * Choose once per attempt. The handoff gets space first, then skill matches
 * unshift ahead of handoff so Step 1 and Step 2 emit the exact same order:
 * `[matches?, handoff?, ...initialDynamicExtras, ...memoryMessages]`.
 */
function admitOptionalReferences({
  state,
  prepared: {
    request: { messages },
    measurement
  },
  history,
  boundary,
  toolsAllowed,
  stepNumber,
  ring1,
  handoff,
  staticExtras,
  dynamicExtras,
  builder,
  trace
}: AdmitOptionalReferencesInput): void {
  const prefixEnd = ring1.prefix.length + ring1.staticWorkspaceContext.length
  if (ring1.catalog) {
    state.catalogDecision = tryAdmitOptionalReference({
      messages,
      measurement,
      item: ring1.catalog,
      index: prefixEnd,
      builder,
      trace,
      onAdmitted: (message) => {
        staticExtras.push(message)
      },
      ring: 'ring1_static',
      source: 'skill_catalog',
      label: 'L0 skill domain map',
      detail: 'Ring-1 immutable skill catalog',
      admittedReason: 'Admitted at Ring-1 prefix end'
    })
  }
  const turnStart = builder.dynamicInsertIndex
  if (handoff) {
    if (!needsHandoff(history, boundary)) {
      state.handoffDecision = {
        source: 'task_handoff',
        label: 'PlanFence task handoff',
        status: 'skipped_policy',
        tokens: handoff.cost,
        reason: 'Retired: superseded by post-checkpoint turn or progress update'
      }
    } else {
      // Unshift so handoff stays ahead of initialDynamicExtras identically on Step 1 & Step 2.
      state.handoffDecision = tryAdmitOptionalReference({
        messages,
        measurement,
        item: handoff,
        index: turnStart,
        builder,
        trace,
        onAdmitted: (message) => {
          dynamicExtras.unshift(message)
        },
        ring: 'dynamic',
        source: 'task_handoff',
        label: 'PlanFence task handoff',
        detail: 'Checkpoint progress reminder',
        admittedReason: 'Admitted at turn boundary'
      })
    }
  }
  if (ring1.matches) {
    if (!toolsAllowed) {
      state.matchesDecision = {
        source: 'skill_suggestions',
        label: 'Hybrid BM25 skill suggestions',
        status: 'skipped_policy',
        tokens: ring1.matches.cost,
        reason: 'Skipped: tools disallowed on this step'
      }
    } else {
      state.matchesDecision = tryAdmitOptionalReference({
        messages,
        measurement,
        item: ring1.matches,
        index: turnStart,
        builder,
        trace,
        onAdmitted: (message) => {
          dynamicExtras.unshift(message)
        },
        ring: 'dynamic',
        source: 'skill_suggestions',
        label: 'Hybrid BM25 skill suggestions',
        detail: 'Top matched skills for prompt',
        admittedReason: 'Admitted ahead of handoff at turn boundary'
      })
    }
  }
  state.referencesPending = false
  state.referencesAdmittedStep = stepNumber
}

export {
  admitOptionalReferences,
  createInitialOptionalDecisions,
  formatStepOptionalDecision,
  tryAdmitOptionalReference
}
export type { OptionalReferenceAdmissionState }
