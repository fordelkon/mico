import type { ChatProviderMessage } from '@mico/ai-providers'
import type { ContextProjectionOptionalDecision } from '@mico/protocol'
import type { LatchedScopedGuidance } from '../session-runtime'
import type { ContextBuilder, ProjectionTraceCollector } from '../../context/context-builder'
import { insertOptionalReference } from '../../context/optional-input'
import type { PreparedProviderInput } from '../../context/provider-input'
import { needsHandoff, type OptionalReferenceItem } from './plan-fence-gate'
import { resolveSafeGuidanceSlot, type Ring1PrefixBundle } from './ring-assembly'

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
  readonly latchedScopedGuidance: readonly LatchedScopedGuidance[]
  readonly latchedTailNotices: readonly LatchedScopedGuidance[]
  readonly builder: ContextBuilder | undefined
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
  latchedScopedGuidance,
  latchedTailNotices,
  builder,
  trace
}: AdmitOptionalReferencesInput): void {
  const prefixEnd = ring1.prefix.length + ring1.staticWorkspaceContext.length
  if (ring1.catalog) {
    if (insertOptionalReference(messages, measurement, ring1.catalog, prefixEnd)) {
      staticExtras.push(ring1.catalog.message)
      builder?.insertAt(prefixEnd, {
        message: ring1.catalog.message,
        ring: 'ring1_static',
        source: 'skill_catalog',
        bucket: 'skillsAndMcpCatalog',
        label: 'L0 skill domain map',
        detail: 'Ring-1 immutable skill catalog'
      })
      trace?.shiftFrom(prefixEnd, 1)
      state.catalogDecision = {
        source: 'skill_catalog',
        label: 'L0 skill domain map',
        status: 'admitted',
        tokens: ring1.catalog.cost,
        reason: 'Admitted at Ring-1 prefix end'
      }
    } else {
      state.catalogDecision = {
        source: 'skill_catalog',
        label: 'L0 skill domain map',
        status: 'skipped_budget',
        tokens: ring1.catalog.cost,
        reason: 'Skipped: exceeds remaining input budget'
      }
    }
  }
  const turnStart =
    builder !== undefined
      ? builder.dynamicInsertIndex
      : prefixEnd +
        staticExtras.length +
        (ring1.quarantinedConstraints ? 1 : 0) +
        boundary +
        latchedScopedGuidance.filter(
          (entry) => resolveSafeGuidanceSlot(history, entry.insertAt) < boundary
        ).length +
        latchedTailNotices.filter(
          (entry) => resolveSafeGuidanceSlot(history, entry.insertAt) < boundary
        ).length
  if (handoff) {
    if (!needsHandoff(history, boundary)) {
      state.handoffDecision = {
        source: 'task_handoff',
        label: 'PlanFence task handoff',
        status: 'skipped_policy',
        tokens: handoff.cost,
        reason: 'Retired: superseded by post-checkpoint turn or progress update'
      }
    } else if (insertOptionalReference(messages, measurement, handoff, turnStart)) {
      // Unshift so handoff stays ahead of initialDynamicExtras identically on Step 1 & Step 2.
      dynamicExtras.unshift(handoff.message)
      builder?.insertAt(turnStart, {
        message: handoff.message,
        ring: 'dynamic',
        source: 'task_handoff',
        bucket: 'recalledMemory',
        label: 'PlanFence task handoff',
        detail: 'Checkpoint progress reminder'
      })
      trace?.shiftFrom(turnStart, 1)
      state.handoffDecision = {
        source: 'task_handoff',
        label: 'PlanFence task handoff',
        status: 'admitted',
        tokens: handoff.cost,
        reason: 'Admitted at turn boundary'
      }
    } else {
      state.handoffDecision = {
        source: 'task_handoff',
        label: 'PlanFence task handoff',
        status: 'skipped_budget',
        tokens: handoff.cost,
        reason: 'Skipped: exceeds remaining input budget'
      }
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
    } else if (insertOptionalReference(messages, measurement, ring1.matches, turnStart)) {
      dynamicExtras.unshift(ring1.matches.message)
      builder?.insertAt(turnStart, {
        message: ring1.matches.message,
        ring: 'dynamic',
        source: 'skill_suggestions',
        bucket: 'skillsAndMcpCatalog',
        label: 'Hybrid BM25 skill suggestions',
        detail: 'Top matched skills for prompt'
      })
      trace?.shiftFrom(turnStart, 1)
      state.matchesDecision = {
        source: 'skill_suggestions',
        label: 'Hybrid BM25 skill suggestions',
        status: 'admitted',
        tokens: ring1.matches.cost,
        reason: 'Admitted ahead of handoff at turn boundary'
      }
    } else {
      state.matchesDecision = {
        source: 'skill_suggestions',
        label: 'Hybrid BM25 skill suggestions',
        status: 'skipped_budget',
        tokens: ring1.matches.cost,
        reason: 'Skipped: exceeds remaining input budget'
      }
    }
  }
  state.referencesPending = false
  state.referencesAdmittedStep = stepNumber
}

export { admitOptionalReferences, createInitialOptionalDecisions, formatStepOptionalDecision }
export type { OptionalReferenceAdmissionState }
