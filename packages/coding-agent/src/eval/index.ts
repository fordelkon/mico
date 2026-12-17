export {
  gradeScenarioWorkspace,
  materializeScenarioWorkspace,
  verifyScenarioNegativeControl
} from './grader'
export {
  DEFAULT_REFERENCE_EVAL_PRICING,
  formatPairedEvalMarkdown,
  isVerificationCommand,
  runPairedEvalSuite,
  runSingleEvalTrial
} from './runner'
export {
  ADVANCED_EVAL_SCENARIOS,
  ALL_EVAL_SCENARIOS,
  COMPACTION_CLIFF_EVAL_SCENARIOS,
  CORE_EVAL_SCENARIOS,
  EVAL_SCENARIOS,
  LONG_HORIZON_EVAL_SCENARIOS,
  selectEvalScenarios
} from './scenarios'
export {
  exactMcNemarTest,
  hodgesLehmannMedian,
  mean,
  median,
  pairedBootstrapCI,
  pairedCohensDz,
  pairedPermutationTest,
  passAtK,
  passHatK,
  wilsonInterval
} from './statistics'
export type {
  ArmAggregateSummary,
  ConfidenceInterval,
  EvalArm,
  EvalCostPricing,
  EvalExtensionFactoryContext,
  EvalFailureCategory,
  EvalGradingResult,
  EvalScenario,
  EvalTrialMetrics,
  EvalTrialResult,
  PairedContinuousStats,
  PairedEvalReport,
  PairedEvalRunOptions,
  PairedSolveRateStats
} from './types'
