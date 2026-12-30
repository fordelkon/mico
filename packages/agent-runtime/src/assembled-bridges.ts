import type { JsonObject } from '@mico/ai-providers'
import {
  type ActiveBashSandbox,
  type BashOperations,
  checkWrittenFileSyntax as checkBaseWrittenFileSyntax,
  type Extension,
  type RegisteredAgentTool,
  registerTool
} from '@mico/coding-agent/primitives'
import {
  buildMcpCodeModeDescriptors,
  createEditPlanTools as createBaseEditPlanTools,
  createNestedToolCallRunner,
  createRunCodeTool as createBaseRunCodeTool,
  createStepApprovalBridge,
  type EditPlanTools,
  type EditPlanToolsOptions,
  type RunCodeToolOptions
} from '@mico/plugin-code-mode'
import {
  buildVerdictReceipt,
  createFrontierHarnessExtensions as createBaseFrontierHarnessExtensions,
  createReadToolResult,
  createReasoningSandwichExtension as createBaseReasoningSandwichExtension,
  createSpecCriticExtension as createBaseSpecCriticExtension,
  createVerificationGateExtension as createBaseVerificationGateExtension,
  type FrontierHarnessExtensionOptions,
  hasMaskedExitCode as baseHasMaskedExitCode,
  isVerificationInput as baseIsVerificationInput,
  isVerificationSuiteCommand as baseIsVerificationSuiteCommand,
  prepareTurnInput,
  previewStructuredJson,
  type ReasoningSandwichOptions,
  scanAddedAntiCheatViolations,
  type SpecCriticOptions,
  TurnObservations,
  type VerificationGateOptions,
  type VerificationShellAnalyzer,
  verifyVerdictReceipt
} from '@mico/plugin-context'
import {
  analyzeShellCommand,
  createLocalBashOperations,
  defaultShellAnalyzer,
  evaluateIfcSinkPolicy,
  isReadOnlyBashCommand,
  isWorkspaceBashBlocked,
  isZeroLocalReadBashCommand,
  observeIfcTaintUpdate,
  resolveActiveBashSandbox
} from '@mico/plugin-governance'
import { checkYamlSyntax } from '@mico/plugin-knowledge'
import {
  assertWritableWorkerSandboxSupported as baseAssertWritableWorkerSandboxSupported,
  type ChildDispatcherHandle,
  type ChildDispatchOptions,
  createParallelChildDispatcher as createBaseParallelChildDispatcher,
  createPatchVerifyCommandRunner,
  createWorktreeWorkerBashOperations as baseCreateWorktreeWorkerBashOperations,
  executePatchTransaction as baseExecutePatchTransaction,
  type ExecutePatchTransactionInput,
  type ExtractSecurityGateOutcome,
  type PatchReceiptCodec,
  type PatchTransactionResult,
  runExtractAndSecurityGate as baseRunExtractAndSecurityGate,
  type SubagentChildRunCodeBuildContext,
  SubagentCoordinator as BaseSubagentCoordinator,
  type SubagentCoordinatorOptions,
  type SubagentObservationStore,
  type SubagentShellAnalyzer,
  SubagentTurnBudget,
  WorktreePool as BaseWorktreePool,
  type WorktreePoolOptions,
  type WorktreeSandboxBackend,
  type WorktreeWorkerBashOperationsOptions,
  type WritableWorkerSandboxSupportOptions
} from '@mico/plugin-subagents'

function checkWrittenFileSyntax(
  filePath: string,
  content: string,
  signal: AbortSignal
): Promise<string | null> {
  return checkBaseWrittenFileSyntax(filePath, content, signal, { checkYaml: checkYamlSyntax })
}

const assembledVerificationShellAnalyzer: VerificationShellAnalyzer = {
  ...defaultShellAnalyzer,
  isVerificationSuite: (command) => analyzeShellCommand(command).isVerificationSuite,
  hasMaskedExitCode: (command) => analyzeShellCommand(command).hasMaskedExitCode
}

const assembledWorktreeSandboxBackend: WorktreeSandboxBackend = {
  resolveActiveSandbox: resolveActiveBashSandbox,
  createHardenedBashOperations: createLocalBashOperations
}

const assembledPatchReceiptCodec: PatchReceiptCodec = {
  build: buildVerdictReceipt,
  verify: verifyVerdictReceipt
}

function createRunCodeTool(options: RunCodeToolOptions) {
  return createBaseRunCodeTool({
    ...options,
    evaluateIfcSink: options.evaluateIfcSink ?? evaluateIfcSinkPolicy,
    observeIfcTaint: options.observeIfcTaint ?? observeIfcTaintUpdate,
    isReadOnlyBash: options.isReadOnlyBash ?? isReadOnlyBashCommand,
    isWorkspaceBashBlocked: options.isWorkspaceBashBlocked ?? isWorkspaceBashBlocked,
    previewJson: options.previewJson ?? previewStructuredJson
  })
}

function createEditPlanTools(options: EditPlanToolsOptions = {}): EditPlanTools {
  return createBaseEditPlanTools({
    ...options,
    checkSyntax: options.checkSyntax ?? checkWrittenFileSyntax
  })
}

function hasMaskedExitCode(
  command: string,
  analyzer: VerificationShellAnalyzer = assembledVerificationShellAnalyzer
): boolean {
  return baseHasMaskedExitCode(command, analyzer)
}

function isVerificationSuiteCommand(
  command: string,
  analyzer: VerificationShellAnalyzer = assembledVerificationShellAnalyzer
): boolean {
  return baseIsVerificationSuiteCommand(command, analyzer)
}

function isVerificationInput(
  input: JsonObject,
  analyzer: VerificationShellAnalyzer = assembledVerificationShellAnalyzer
): boolean {
  return baseIsVerificationInput(input, analyzer)
}

const assembledSubagentShellAnalyzer: SubagentShellAnalyzer = {
  ...defaultShellAnalyzer,
  isZeroLocalRead: isZeroLocalReadBashCommand,
  isVerificationInput
}

function createAssembledReadToolResult(
  observations: SubagentObservationStore
): RegisteredAgentTool | undefined {
  if (observations instanceof TurnObservations) {
    return registerTool(createReadToolResult(observations))
  }
  return observations.createReadToolResultTool?.()
}

function createAssembledSubagentObservationStore(): SubagentObservationStore {
  const obs = new TurnObservations()
  return {
    storeExternal: (text, meta) => obs.storeExternal(text, meta),
    get: (handle) => obs.get(handle),
    has: (handle) => obs.has(handle),
    createReadToolResultTool: () => registerTool(createReadToolResult(obs)),
    prepareTurnInput: (req) =>
      prepareTurnInput({
        history: req.history,
        toolContext: {
          observations: obs,
          definitions: req.toolContext?.definitions ?? [],
          historyBudgets: req.toolContext?.historyBudgets ?? new Map()
        },
        applicationInputBudgetTokens: req.applicationInputBudgetTokens,
        toolsAllowed: req.toolsAllowed,
        thinkingEffort: req.thinkingEffort,
        signal: req.signal,
        prepareMessages: req.prepareMessages
      })
  }
}

function createAssembledChildRunCodeTool(
  ctx: SubagentChildRunCodeBuildContext
): RegisteredAgentTool | undefined {
  const { innerRegistry } = ctx
  if (!innerRegistry.preflight || !innerRegistry.execute) return undefined
  const innerPreflight = innerRegistry.preflight.bind(innerRegistry)
  const innerExecute = innerRegistry.execute.bind(innerRegistry)
  const childMcpDescriptors = ctx.allowedTools.includes('CallMcpTool')
    ? buildMcpCodeModeDescriptors(ctx.mcpToolCatalog, ctx.mcpGatePredicate)
    : []
  const childRunner = createNestedToolCallRunner({
    dispatch: {
      listDescriptors: () => [...(innerRegistry.codeModeDescriptors ?? []), ...childMcpDescriptors],
      isConcurrencySafe: (toolName, input) =>
        innerRegistry.isConcurrencySafe?.({ toolName, input }) ?? false,
      async preflight(call, signal) {
        const res = await innerPreflight(call, signal)
        if (res.status === 'allow') return { status: 'allow', decision: res.decision }
        if (res.status === 'block') {
          return { status: 'block', reason: res.reason, errorKind: res.errorKind }
        }
        return {
          status: 'needs_approval',
          reason: res.reason,
          toolName: res.snapshot.toolName,
          input: res.snapshot.input,
          request: res.request
        }
      },
      execute: (call, signal, onOutputDelta, preApproved) =>
        innerExecute(call, signal, onOutputDelta, undefined, { preApproved })
    }
  })
  const approvalHost =
    !ctx.dontAsk && innerRegistry.promptApproval
      ? {
          cwd: innerRegistry.cwd,
          promptApproval: innerRegistry.promptApproval.bind(innerRegistry)
        }
      : undefined
  return registerTool(
    createRunCodeTool({
      runner: childRunner,
      hasMcpTools: childMcpDescriptors.length > 0,
      sandboxPosture: innerRegistry.sandboxPosture,
      getInitialTaint: ctx.getWorkerTaint,
      onTaintObserved: ctx.observeWorkerTaint,
      onSpillObservation: (fullOutput) => {
        const spilled = ctx.onSpillObservation(fullOutput)
        return spilled?.handle ? { handle: spilled.handle } : undefined
      },
      requestStepApproval: approvalHost ? createStepApprovalBridge(approvalHost) : undefined
    })
  )
}

function withAssembledSubagentDefaults(
  options: SubagentCoordinatorOptions
): SubagentCoordinatorOptions {
  return {
    ...options,
    createObservationStore:
      options.createObservationStore ?? createAssembledSubagentObservationStore,
    createReadToolResult: options.createReadToolResult ?? createAssembledReadToolResult,
    createChildRunCodeTool: options.createChildRunCodeTool ?? createAssembledChildRunCodeTool,
    shellAnalyzer: options.shellAnalyzer ?? assembledSubagentShellAnalyzer,
    isVerificationInput: options.isVerificationInput ?? isVerificationInput,
    worktreeBash: {
      ...options.worktreeBash,
      sandboxBackend: options.worktreeBash?.sandboxBackend ?? assembledWorktreeSandboxBackend
    },
    patchTransaction: {
      ...options.patchTransaction,
      antiCheatScanner: options.patchTransaction?.antiCheatScanner ?? scanAddedAntiCheatViolations,
      receiptCodec: options.patchTransaction?.receiptCodec ?? assembledPatchReceiptCodec,
      bashOperationsFactory:
        options.patchTransaction?.bashOperationsFactory ?? createLocalBashOperations
    }
  }
}

class SubagentCoordinator extends BaseSubagentCoordinator {
  constructor(
    options: SubagentCoordinatorOptions,
    turnBudget = new SubagentTurnBudget(options.turnLimits)
  ) {
    super(withAssembledSubagentDefaults(options), turnBudget)
  }
}

function createParallelChildDispatcher(options: ChildDispatchOptions): ChildDispatcherHandle {
  return createBaseParallelChildDispatcher({
    ...options,
    createReadToolResult: options.createReadToolResult ?? createAssembledReadToolResult,
    createChildRunCodeTool: options.createChildRunCodeTool ?? createAssembledChildRunCodeTool,
    shellAnalyzer: options.shellAnalyzer ?? assembledSubagentShellAnalyzer,
    isVerificationInput: options.isVerificationInput ?? isVerificationInput
  })
}

function createFrontierHarnessExtensions(
  options: FrontierHarnessExtensionOptions = {}
): Extension[] {
  return createBaseFrontierHarnessExtensions({
    ...options,
    shellAnalyzer: options.shellAnalyzer ?? assembledVerificationShellAnalyzer
  })
}

function createVerificationGateExtension(options: VerificationGateOptions = {}): Extension {
  return createBaseVerificationGateExtension({
    ...options,
    shellAnalyzer: options.shellAnalyzer ?? assembledVerificationShellAnalyzer
  })
}

function createSpecCriticExtension(options: SpecCriticOptions): Extension {
  return createBaseSpecCriticExtension({
    ...options,
    shellAnalyzer: options.shellAnalyzer ?? assembledVerificationShellAnalyzer
  })
}

function createReasoningSandwichExtension(options: ReasoningSandwichOptions = {}): Extension {
  return createBaseReasoningSandwichExtension({
    ...options,
    shellAnalyzer: options.shellAnalyzer ?? assembledVerificationShellAnalyzer
  })
}

class WorktreePool extends BaseWorktreePool {
  constructor(options: WorktreePoolOptions) {
    super({
      ...options,
      antiCheatScanner: options.antiCheatScanner ?? scanAddedAntiCheatViolations,
      receiptCodec: options.receiptCodec ?? assembledPatchReceiptCodec,
      bashOperationsFactory: options.bashOperationsFactory ?? createLocalBashOperations
    })
  }
}

function assertWritableWorkerSandboxSupported(
  options: WritableWorkerSandboxSupportOptions = {}
): ActiveBashSandbox {
  return baseAssertWritableWorkerSandboxSupported({
    ...options,
    sandboxBackend: options.sandboxBackend ?? assembledWorktreeSandboxBackend
  })
}

function createWorktreeWorkerBashOperations(
  worktreePath: string,
  options: WorktreeWorkerBashOperationsOptions = {}
): BashOperations {
  return baseCreateWorktreeWorkerBashOperations(worktreePath, {
    ...options,
    sandboxBackend: options.sandboxBackend ?? assembledWorktreeSandboxBackend
  })
}

function executePatchTransaction(
  input: ExecutePatchTransactionInput
): Promise<PatchTransactionResult> {
  return baseExecutePatchTransaction({
    ...input,
    antiCheatScanner: input.antiCheatScanner ?? scanAddedAntiCheatViolations,
    receiptCodec: input.receiptCodec ?? assembledPatchReceiptCodec,
    bashOperationsFactory: input.bashOperationsFactory ?? createLocalBashOperations
  })
}

function runExtractAndSecurityGate(
  mainCwd: string,
  worktreePath: string,
  input: Pick<ExecutePatchTransactionInput, 'baseFileHashes' | 'ownedPaths' | 'antiCheatScanner'>
): Promise<ExtractSecurityGateOutcome> {
  return baseRunExtractAndSecurityGate(mainCwd, worktreePath, {
    ...input,
    antiCheatScanner: input.antiCheatScanner ?? scanAddedAntiCheatViolations
  })
}

export {
  assembledPatchReceiptCodec,
  assembledSubagentShellAnalyzer,
  assembledVerificationShellAnalyzer,
  assembledWorktreeSandboxBackend,
  assertWritableWorkerSandboxSupported,
  checkWrittenFileSyntax,
  checkYamlSyntax,
  createAssembledChildRunCodeTool,
  createAssembledReadToolResult,
  createAssembledSubagentObservationStore,
  createEditPlanTools,
  createFrontierHarnessExtensions,
  createParallelChildDispatcher,
  createPatchVerifyCommandRunner,
  createReasoningSandwichExtension,
  createRunCodeTool,
  createSpecCriticExtension,
  createVerificationGateExtension,
  createWorktreeWorkerBashOperations,
  executePatchTransaction,
  hasMaskedExitCode,
  isVerificationInput,
  isVerificationSuiteCommand,
  runExtractAndSecurityGate,
  SubagentCoordinator,
  withAssembledSubagentDefaults,
  WorktreePool
}
