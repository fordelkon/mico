import type { ChatProviderMessage } from '@mico/ai-providers'
import type {
  ContextProjectionDecisionSource,
  ContextProjectionOptionalDecision
} from '@mico/protocol'
import type { ContextBuilder } from '../../context/assembly/context-builder'
import type { OptionalReferenceItem } from '../../context/assembly/optional-input'
import type { ContextDraftEntry } from '../../context/assembly/ring-taggers'
import { needsHandoff } from '../guards/plan-fence-gate'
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
  readonly builder: ContextBuilder
  readonly item: OptionalReferenceItem
  readonly index?: number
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
  const { builder, item, index, onAdmitted, source, label } = input
  const admitted = builder.tryAdmit({
    item,
    index,
    meta: {
      ring: input.ring,
      source: input.entrySource ?? input.source,
      bucket: item.bucket,
      label,
      detail: input.detail
    }
  })
  if (!admitted) {
    return {
      source,
      label,
      status: 'skipped_budget',
      tokens: item.cost,
      reason: BUDGET_SKIPPED_REASON
    }
  }
  onAdmitted?.(item.message)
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
  readonly history: readonly ChatProviderMessage[]
  readonly boundary: number
  readonly toolsAllowed: boolean
  readonly stepNumber: number
  readonly ring1: Ring1PrefixBundle
  readonly handoff: OptionalReferenceItem | null
  readonly staticExtras: ChatProviderMessage[]
  readonly dynamicExtras: ChatProviderMessage[]
  readonly builder: ContextBuilder
}

/**
 * Choose once per attempt. The handoff gets space first, then skill matches
 * unshift ahead of handoff so Step 1 and Step 2 emit the exact same order:
 * `[matches?, handoff?, ...initialDynamicExtras, ...memoryMessages]`.
 * All message splices, trace shifts, measurement deltas, and raw token updates
 * execute atomically through `builder.tryAdmit`.
 */
function admitOptionalReferences({
  state,
  history,
  boundary,
  toolsAllowed,
  stepNumber,
  ring1,
  handoff,
  staticExtras,
  dynamicExtras,
  builder
}: AdmitOptionalReferencesInput): void {
  const prefixEnd = ring1.prefix.length + ring1.staticWorkspaceContext.length
  if (ring1.catalog) {
    state.catalogDecision = tryAdmitOptionalReference({
      builder,
      item: ring1.catalog,
      index: prefixEnd,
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
        builder,
        item: handoff,
        index: turnStart,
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
        builder,
        item: ring1.matches,
        index: turnStart,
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
