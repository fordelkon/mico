import type { Extension } from '../types'
import {
  createEditFeedbackAndBreakerExtension,
  type EditFeedbackAndBreakerOptions
} from './edit-feedback'
import {
  createLocalContextSnapshotExtension,
  type LocalContextSnapshotOptions
} from './local-context-snapshot'
import {
  createReasoningSandwichExtension,
  type ReasoningSandwichOptions
} from './reasoning-sandwich'
import { createSpecCriticExtension, type SpecCriticOptions } from './spec-critic'
import { createVerificationGateExtension, type VerificationGateOptions } from './verification-gate'

export interface FrontierHarnessExtensionOptions {
  readonly localContext?: LocalContextSnapshotOptions | false
  readonly editFeedback?: EditFeedbackAndBreakerOptions | false
  readonly verificationGate?: VerificationGateOptions | false
  readonly specCritic?: SpecCriticOptions | false
  readonly reasoningSandwich?: ReasoningSandwichOptions | false
}

/**
 * Composes Mico's empirically grounded frontier harness extensions as one opt-in bundle.
 * Forwards full `VerificationGateOptions` (including `redhand` incremental anti-cheat
 * `detectAntiCheat` / `maxAntiCheatBlocks` and `BriefCheck` `verifyCitations`) unchanged.
 */
export function createFrontierHarnessExtensions(
  options: FrontierHarnessExtensionOptions = {}
): Extension[] {
  const extensions: Extension[] = []
  if (options.localContext !== false) {
    extensions.push(createLocalContextSnapshotExtension(options.localContext))
  }
  if (options.reasoningSandwich) {
    extensions.push(createReasoningSandwichExtension(options.reasoningSandwich))
  }
  if (options.editFeedback !== false) {
    extensions.push(createEditFeedbackAndBreakerExtension(options.editFeedback))
  }
  if (options.verificationGate !== false) {
    extensions.push(createVerificationGateExtension(options.verificationGate))
  }
  if (options.specCritic) {
    extensions.push(createSpecCriticExtension(options.specCritic))
  }
  return extensions
}
