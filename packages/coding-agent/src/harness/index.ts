export {
  createEditFeedbackAndBreakerExtension,
  createFrontierHarnessExtensions,
  createLocalContextSnapshotExtension,
  createSpecCriticExtension,
  createVerificationGateExtension,
  type EditFeedbackAndBreakerOptions,
  type FrontierHarnessExtensionOptions,
  type LocalContextSnapshotOptions,
  type SpecCriticOptions,
  type VerificationGateOptions
} from './middleware'
export { createMinimalHarness } from './minimal-harness'
export { createTestHarness } from './test-harness'
export { createWorkspaceHarness } from './workspace-harness'
export type {
  HarnessApprovalPolicy,
  HarnessAutoCompactionOptions,
  HarnessCompactOptions,
  HarnessCompactionResult,
  HarnessPromptOptions,
  HarnessTurnResult,
  MinimalHarness,
  MinimalHarnessOptions,
  TestHarness,
  TestHarnessOptions,
  WorkspaceHarness,
  WorkspaceHarnessOptions
} from './types'
