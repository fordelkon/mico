import type { Extension } from '@mico/coding-agent/primitives'
import {
  type LocalContextSnapshotOptions,
  createLocalContextSnapshotExtension
} from './local-context-snapshot'
import {
  type EditFeedbackAndBreakerOptions,
  createEditFeedbackAndBreakerExtension
} from './edit-feedback'
import { type VerificationGateOptions, createVerificationGateExtension } from './verification-gate'
import { type SpecCriticOptions, createSpecCriticExtension } from './spec-critic'
import {
  type ReasoningSandwichOptions,
  createReasoningSandwichExtension
} from './reasoning-sandwich'
import type { VerificationShellAnalyzer } from './verification-command'

export interface FrontierHarnessExtensionOptions {
  readonly localContext?: LocalContextSnapshotOptions | false
  readonly editFeedback?: EditFeedbackAndBreakerOptions | false
  readonly verificationGate?: VerificationGateOptions | false
  readonly specCritic?: SpecCriticOptions | false
  readonly reasoningSandwich?: ReasoningSandwichOptions | false
  /** Optional shell command analyzer forwarded to verification-aware frontier extensions. */
  readonly shellAnalyzer?: VerificationShellAnalyzer
}

/**
 * Composes Mico's empirically grounded frontier harness extensions as one opt-in bundle.
 * Forwards full `VerificationGateOptions` (including `redhand` incremental anti-cheat
 * `detectAntiCheat` / `maxAntiCheatBlocks`, `BriefCheck` `verifyCitations`, and optional
 * `shellAnalyzer`) unchanged.
 */
export function createFrontierHarnessExtensions(
  options: FrontierHarnessExtensionOptions = {}
): Extension[] {
  const extensions: Extension[] = []
  if (options.localContext !== false) {
    extensions.push(createLocalContextSnapshotExtension(options.localContext))
  }
  if (options.reasoningSandwich) {
    const sandwichOptions: ReasoningSandwichOptions =
      options.shellAnalyzer !== undefined && options.reasoningSandwich.shellAnalyzer === undefined
        ? { ...options.reasoningSandwich, shellAnalyzer: options.shellAnalyzer }
        : options.reasoningSandwich
    extensions.push(createReasoningSandwichExtension(sandwichOptions))
  }
  if (options.editFeedback !== false) {
    extensions.push(createEditFeedbackAndBreakerExtension(options.editFeedback))
  }
  if (options.verificationGate !== false) {
    const gateOptions: VerificationGateOptions | undefined =
      options.shellAnalyzer === undefined
        ? options.verificationGate
        : options.verificationGate === undefined
          ? { shellAnalyzer: options.shellAnalyzer }
          : options.verificationGate.shellAnalyzer === undefined
            ? { ...options.verificationGate, shellAnalyzer: options.shellAnalyzer }
            : options.verificationGate
    extensions.push(createVerificationGateExtension(gateOptions))
  }
  if (options.specCritic) {
    const criticOptions: SpecCriticOptions =
      options.shellAnalyzer !== undefined && options.specCritic.shellAnalyzer === undefined
        ? { ...options.specCritic, shellAnalyzer: options.shellAnalyzer }
        : options.specCritic
    extensions.push(createSpecCriticExtension(criticOptions))
  }
  return extensions
}
