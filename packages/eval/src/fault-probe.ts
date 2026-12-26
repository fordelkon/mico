import type { JsonObject } from '@mico/ai-providers'
import {
  createLocalBashOperations,
  defaultEditOperations,
  defaultReadOperations,
  defaultSearchOperations,
  defaultWriteOperations,
  defineExtension,
  type BashOperations,
  type EditOperations,
  type Extension,
  type ReadOperations,
  type ReadWindowResult,
  type SearchOperations,
  type ToolCallHookEvent,
  type ToolCallHookResult,
  type ToolResultHookEvent,
  type ToolResultHookPatch,
  type WorkspaceOperations,
  type WriteOperations
} from '@mico/coding-agent'
import * as z from 'zod'
import type {
  FaultMode,
  FaultProbeReport,
  FaultRule,
  FaultRuleReport,
  FaultRuleStatus,
  ObservedFaultCall
} from './types/core'

interface FaultProbeOptions {
  readonly rules: readonly FaultRule[]
  readonly extensionName?: string
}

interface FaultProbe {
  wrapOperations(baseOps?: WorkspaceOperations): WorkspaceOperations
  createExtension(): Extension
  evaluateExercisedGate(): FaultProbeReport
  getObservedCalls(): readonly ObservedFaultCall[]
  reset(): void
}

interface RuleState {
  readonly rule: FaultRule
  readonly plannedCount: number
  readonly required: boolean
  injectedCount: number
  recoveredCount: number
  pendingRecoveryCount: number
}

interface PendingResultFault {
  readonly ruleState: RuleState
  readonly argSummary: string
}

interface PendingCleanCall {
  readonly toolName: string
  readonly matchTarget: string
  readonly argSummary: string
}

interface ExtractedInputTarget {
  readonly matchTarget: string
  readonly argSummary: string
}

interface CallSequenceCounters {
  readonly sequence: number
  readonly toolSequence: number
}

interface MutableObservedFaultCall {
  sequence: number
  toolSequence: number
  toolName: string
  injected: boolean
  argSummary: string
  recovered: boolean
  ruleId?: string
  mode?: FaultMode
}

const DEFAULT_MALFORMED_OUTPUT = '{"malformed_fault_probe_output": [unterminated'
const TRUNCATION_MARKER = '[fault-probe: truncated output]'
const MAX_ARG_SUMMARY_CHARS = 160

const ToolInputSummarySchema = z.object({
  file_path: z.string().optional(),
  path: z.string().optional(),
  command: z.string().optional(),
  pattern: z.string().optional(),
  tool: z.string().optional(),
  toolName: z.string().optional(),
  server: z.string().optional(),
  serverName: z.string().optional()
})

function matchesToolName(ruleToolName: string, callToolName: string): boolean {
  if (ruleToolName === callToolName) return true
  if (ruleToolName === 'Search' && (callToolName === 'Glob' || callToolName === 'Grep')) {
    return true
  }
  return false
}

function matchesPathPattern(pattern: RegExp | undefined, candidate: string): boolean {
  if (pattern === undefined) return true
  const stateless = new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ''))
  return stateless.test(candidate)
}

function summarizeArgText(raw: string): string {
  const compact = raw.replace(/\s+/g, ' ').trim()
  if (compact.length <= MAX_ARG_SUMMARY_CHARS) return compact
  return `${compact.slice(0, MAX_ARG_SUMMARY_CHARS - 3)}...`
}

function extractInputTarget(input: JsonObject): ExtractedInputTarget {
  const parsed = ToolInputSummarySchema.safeParse(input).data
  const primary =
    parsed?.file_path ??
    parsed?.path ??
    parsed?.command ??
    (parsed?.server && parsed?.tool ? `${parsed.server}/${parsed.tool}` : undefined) ??
    (parsed?.serverName && parsed?.toolName
      ? `${parsed.serverName}/${parsed.toolName}`
      : undefined) ??
    parsed?.tool ??
    parsed?.toolName ??
    parsed?.pattern

  if (primary !== undefined && primary.length > 0) {
    return { matchTarget: primary, argSummary: summarizeArgText(primary) }
  }
  const serialized = JSON.stringify(input)
  return { matchTarget: serialized, argSummary: summarizeArgText(serialized) }
}

function buildFaultErrorMessage(rule: FaultRule, toolName: string, argSummary: string): string {
  if (rule.errorMessage !== undefined && rule.errorMessage.length > 0) {
    return rule.errorMessage
  }
  return `FaultProbe [${rule.id}] injected ${rule.mode} error on ${toolName} (${argSummary || 'no args'})`
}

function applyTruncatedText(original: string, replacementOutput?: string): string {
  if (replacementOutput !== undefined) return replacementOutput
  if (original.length === 0) return TRUNCATION_MARKER
  const keepChars = Math.min(128, Math.max(1, Math.floor(original.length / 2)))
  return `${original.slice(0, keepChars)}\n${TRUNCATION_MARKER}`
}

function countLines(text: string): number {
  if (text.length === 0) return 0
  return text.split('\n').length
}

function createFaultProbe(options: FaultProbeOptions): FaultProbe {
  const extensionName = options.extensionName ?? 'eval-fault-probe'
  const states: RuleState[] = options.rules.map((rule) => ({
    rule,
    plannedCount:
      rule.count === undefined || !Number.isFinite(rule.count)
        ? 1
        : Math.max(0, Math.floor(rule.count)),
    required: rule.required !== false,
    injectedCount: 0,
    recoveredCount: 0,
    pendingRecoveryCount: 0
  }))

  let globalSequence = 0
  const toolSequences = new Map<string, number>()
  const observedCalls: ObservedFaultCall[] = []
  const pendingResultFaults = new Map<string, PendingResultFault>()
  const pendingCleanCalls = new Map<string, PendingCleanCall>()

  function nextCounters(toolName: string): CallSequenceCounters {
    globalSequence += 1
    const toolSequence = (toolSequences.get(toolName) ?? 0) + 1
    toolSequences.set(toolName, toolSequence)
    return { sequence: globalSequence, toolSequence }
  }

  function recordCall(input: {
    toolName: string
    injected: boolean
    argSummary: string
    recovered: boolean
    ruleId?: string
    mode?: FaultMode
  }): ObservedFaultCall {
    const { sequence, toolSequence } = nextCounters(input.toolName)
    const entry: MutableObservedFaultCall = {
      sequence,
      toolSequence,
      toolName: input.toolName,
      injected: input.injected,
      argSummary: input.argSummary,
      recovered: input.recovered
    }
    if (input.ruleId !== undefined) entry.ruleId = input.ruleId
    if (input.mode !== undefined) entry.mode = input.mode
    const frozen = Object.freeze(entry)
    observedCalls.push(frozen)
    return frozen
  }

  function findEligibleRule(toolName: string, matchTarget: string): RuleState | undefined {
    for (const state of states) {
      if (!matchesToolName(state.rule.toolName, toolName)) continue
      if (!matchesPathPattern(state.rule.pathPattern, matchTarget)) continue
      if (state.rule.mode === 'always_fail') return state
      if (state.injectedCount < state.plannedCount) return state
    }
    return undefined
  }

  function consumeRule(state: RuleState, toolName: string, argSummary: string): void {
    state.injectedCount += 1
    state.pendingRecoveryCount += 1
    recordCall({
      toolName,
      injected: true,
      ruleId: state.rule.id,
      mode: state.rule.mode,
      argSummary,
      recovered: false
    })
  }

  function markRecoveryIfPending(toolName: string, matchTarget: string): RuleState | undefined {
    let recoveredRule: RuleState | undefined
    for (const state of states) {
      if (state.pendingRecoveryCount <= 0) continue
      if (!matchesToolName(state.rule.toolName, toolName)) continue
      if (!matchesPathPattern(state.rule.pathPattern, matchTarget)) continue
      state.recoveredCount += state.pendingRecoveryCount
      state.pendingRecoveryCount = 0
      if (recoveredRule === undefined) recoveredRule = state
    }
    return recoveredRule
  }

  function recordCleanCall(
    toolName: string,
    matchTarget: string,
    argSummary: string,
    succeeded: boolean
  ): void {
    const recoveredRule = succeeded ? markRecoveryIfPending(toolName, matchTarget) : undefined
    recordCall({
      toolName,
      injected: false,
      argSummary,
      recovered: recoveredRule !== undefined,
      ...(recoveredRule !== undefined && { ruleId: recoveredRule.rule.id })
    })
  }

  function wrapRead(base: ReadOperations): ReadOperations {
    return {
      async readWindow(targetPath, offset, limit, signal, revalidate): Promise<ReadWindowResult> {
        const argSummary = summarizeArgText(targetPath)
        const matched = findEligibleRule('Read', targetPath)
        if (matched !== undefined) {
          const { rule } = matched
          consumeRule(matched, 'Read', argSummary)
          if (rule.mode === 'fail_first' || rule.mode === 'always_fail') {
            throw new Error(buildFaultErrorMessage(rule, 'Read', argSummary))
          }
          if (rule.mode === 'malformed_output') {
            const text = rule.replacementOutput ?? DEFAULT_MALFORMED_OUTPUT
            return { text, linesReturned: countLines(text), hasMore: false }
          }
          const baseResult =
            rule.replacementOutput !== undefined
              ? undefined
              : await base.readWindow(targetPath, offset, limit, signal, revalidate)
          const truncated = applyTruncatedText(baseResult?.text ?? '', rule.replacementOutput)
          return {
            text: truncated,
            linesReturned: countLines(truncated),
            hasMore: true,
            nextOffset: offset + countLines(truncated)
          }
        }

        try {
          const result = await base.readWindow(targetPath, offset, limit, signal, revalidate)
          recordCleanCall('Read', targetPath, argSummary, true)
          return result
        } catch (error) {
          recordCleanCall('Read', targetPath, argSummary, false)
          throw error
        }
      }
    }
  }

  function wrapWrite(base: WriteOperations): WriteOperations {
    return {
      exists: (targetPath) => base.exists(targetPath),
      mkdir: (dirPath) => base.mkdir(dirPath),
      async writeFile(targetPath, content): Promise<void> {
        const argSummary = summarizeArgText(targetPath)
        const matched = findEligibleRule('Write', targetPath)
        if (matched !== undefined) {
          const { rule } = matched
          consumeRule(matched, 'Write', argSummary)
          if (rule.mode === 'fail_first' || rule.mode === 'always_fail') {
            throw new Error(buildFaultErrorMessage(rule, 'Write', argSummary))
          }
          if (rule.mode === 'malformed_output') {
            await base.writeFile(targetPath, rule.replacementOutput ?? DEFAULT_MALFORMED_OUTPUT)
            return
          }
          await base.writeFile(targetPath, applyTruncatedText(content, rule.replacementOutput))
          return
        }

        try {
          await base.writeFile(targetPath, content)
          recordCleanCall('Write', targetPath, argSummary, true)
        } catch (error) {
          recordCleanCall('Write', targetPath, argSummary, false)
          throw error
        }
      }
    }
  }

  function wrapEdit(base: EditOperations): EditOperations {
    return {
      readFile: (targetPath) => base.readFile(targetPath),
      async writeFile(targetPath, content): Promise<void> {
        const argSummary = summarizeArgText(targetPath)
        const matched = findEligibleRule('Edit', targetPath)
        if (matched !== undefined) {
          const { rule } = matched
          consumeRule(matched, 'Edit', argSummary)
          if (rule.mode === 'fail_first' || rule.mode === 'always_fail') {
            throw new Error(buildFaultErrorMessage(rule, 'Edit', argSummary))
          }
          if (rule.mode === 'malformed_output') {
            await base.writeFile(targetPath, rule.replacementOutput ?? DEFAULT_MALFORMED_OUTPUT)
            return
          }
          await base.writeFile(targetPath, applyTruncatedText(content, rule.replacementOutput))
          return
        }

        try {
          await base.writeFile(targetPath, content)
          recordCleanCall('Edit', targetPath, argSummary, true)
        } catch (error) {
          recordCleanCall('Edit', targetPath, argSummary, false)
          throw error
        }
      }
    }
  }

  function wrapBash(base: BashOperations): BashOperations {
    return {
      async exec(command, cwd, execOptions) {
        const argSummary = summarizeArgText(command)
        const matched = findEligibleRule('Bash', command)
        if (matched !== undefined) {
          const { rule } = matched
          consumeRule(matched, 'Bash', argSummary)
          if (rule.mode === 'fail_first' || rule.mode === 'always_fail') {
            throw new Error(buildFaultErrorMessage(rule, 'Bash', argSummary))
          }
          if (rule.mode === 'malformed_output') {
            execOptions.onStdout(rule.replacementOutput ?? DEFAULT_MALFORMED_OUTPUT)
            return { exitCode: 0, timedOut: false }
          }
          if (rule.replacementOutput !== undefined) {
            execOptions.onStdout(rule.replacementOutput)
            return { exitCode: 0, timedOut: false }
          }
          let capturedStdout = ''
          let capturedStderr = ''
          const result = await base.exec(command, cwd, {
            ...execOptions,
            onStdout: (chunk) => {
              capturedStdout += chunk
            },
            onStderr: (chunk) => {
              capturedStderr += chunk
            }
          })
          const combined = capturedStdout || capturedStderr
          execOptions.onStdout(applyTruncatedText(combined))
          return result
        }

        try {
          const result = await base.exec(command, cwd, execOptions)
          const succeeded = !result.timedOut && result.exitCode === 0
          recordCleanCall('Bash', command, argSummary, succeeded)
          return result
        } catch (error) {
          recordCleanCall('Bash', command, argSummary, false)
          throw error
        }
      }
    }
  }

  function wrapSearch(base: SearchOperations): SearchOperations {
    return {
      isDirectory: (targetPath) => base.isDirectory(targetPath),
      async runRipgrep(args, cwd, signal): Promise<string[]> {
        const joinedArgs = args.join(' ')
        const argSummary = summarizeArgText(joinedArgs || cwd)
        const matchTarget = joinedArgs || cwd
        const matched = findEligibleRule('Search', matchTarget)
        if (matched !== undefined) {
          const { rule } = matched
          consumeRule(matched, 'Search', argSummary)
          if (rule.mode === 'fail_first' || rule.mode === 'always_fail') {
            throw new Error(buildFaultErrorMessage(rule, 'Search', argSummary))
          }
          if (rule.mode === 'malformed_output') {
            return [rule.replacementOutput ?? DEFAULT_MALFORMED_OUTPUT]
          }
          if (rule.replacementOutput !== undefined) {
            return rule.replacementOutput.split(/\r?\n/)
          }
          const lines = await base.runRipgrep(args, cwd, signal)
          if (lines.length === 0) return [TRUNCATION_MARKER]
          const keep = Math.max(1, Math.floor(lines.length / 2))
          return [...lines.slice(0, keep), TRUNCATION_MARKER]
        }

        try {
          const lines = await base.runRipgrep(args, cwd, signal)
          recordCleanCall('Search', matchTarget, argSummary, true)
          return lines
        } catch (error) {
          recordCleanCall('Search', matchTarget, argSummary, false)
          throw error
        }
      }
    }
  }

  function wrapOperations(baseOps: WorkspaceOperations = {}): WorkspaceOperations {
    return {
      read: wrapRead(baseOps.read ?? defaultReadOperations),
      write: wrapWrite(baseOps.write ?? defaultWriteOperations),
      edit: wrapEdit(baseOps.edit ?? defaultEditOperations),
      bash: wrapBash(baseOps.bash ?? createLocalBashOperations()),
      search: wrapSearch(baseOps.search ?? defaultSearchOperations)
    }
  }

  function handleExtensionToolCall(event: ToolCallHookEvent): ToolCallHookResult {
    const { matchTarget, argSummary } = extractInputTarget(event.input)
    const matched = findEligibleRule(event.toolName, matchTarget)
    if (matched !== undefined) {
      const { rule } = matched
      if (rule.mode === 'fail_first' || rule.mode === 'always_fail') {
        consumeRule(matched, event.toolName, argSummary)
        return {
          action: 'block',
          reason: buildFaultErrorMessage(rule, event.toolName, argSummary)
        }
      }
      pendingResultFaults.set(event.toolCallId, { ruleState: matched, argSummary })
      return { action: 'allow' }
    }

    pendingCleanCalls.set(event.toolCallId, {
      toolName: event.toolName,
      matchTarget,
      argSummary
    })
    return { action: 'allow' }
  }

  function handleExtensionToolResult(event: ToolResultHookEvent): ToolResultHookPatch | undefined {
    const pendingFault = pendingResultFaults.get(event.toolCallId)
    if (pendingFault !== undefined) {
      pendingResultFaults.delete(event.toolCallId)
      const { ruleState, argSummary } = pendingFault
      consumeRule(ruleState, event.toolName, argSummary)
      if (ruleState.rule.mode === 'malformed_output') {
        return { output: ruleState.rule.replacementOutput ?? DEFAULT_MALFORMED_OUTPUT }
      }
      return { output: applyTruncatedText(event.output, ruleState.rule.replacementOutput) }
    }

    const pendingClean = pendingCleanCalls.get(event.toolCallId)
    if (pendingClean !== undefined) {
      pendingCleanCalls.delete(event.toolCallId)
      recordCleanCall(
        pendingClean.toolName,
        pendingClean.matchTarget,
        pendingClean.argSummary,
        !event.isError
      )
      return undefined
    }

    // Direct onToolResult invocation fallback (without prior onToolCall)
    const { matchTarget, argSummary } = extractInputTarget(event.input)
    const matched = findEligibleRule(event.toolName, matchTarget)
    if (
      matched !== undefined &&
      (matched.rule.mode === 'truncated_output' || matched.rule.mode === 'malformed_output')
    ) {
      consumeRule(matched, event.toolName, argSummary)
      if (matched.rule.mode === 'malformed_output') {
        return { output: matched.rule.replacementOutput ?? DEFAULT_MALFORMED_OUTPUT }
      }
      return { output: applyTruncatedText(event.output, matched.rule.replacementOutput) }
    }

    recordCleanCall(event.toolName, matchTarget, argSummary, !event.isError)
    return undefined
  }

  function createExtension(): Extension {
    return defineExtension({
      name: extensionName,
      setup(api) {
        api.onToolCall((event) => handleExtensionToolCall(event))
        api.onToolResult((event) => handleExtensionToolResult(event))
      }
    })
  }

  function evaluateExercisedGate(): FaultProbeReport {
    const ruleReports: FaultRuleReport[] = []
    const unexercisedRuleIds: string[] = []
    let totalInjectedFaults = 0
    let totalRecoveredFaults = 0

    for (const state of states) {
      let status: FaultRuleStatus
      if (state.injectedCount >= state.plannedCount) {
        status = 'exercised'
      } else if (state.injectedCount > 0) {
        status = 'partially_exercised'
      } else {
        status = 'not_exercised'
      }

      if (state.required && state.injectedCount < state.plannedCount) {
        unexercisedRuleIds.push(state.rule.id)
      }

      totalInjectedFaults += state.injectedCount
      totalRecoveredFaults += state.recoveredCount

      ruleReports.push({
        id: state.rule.id,
        toolName: state.rule.toolName,
        mode: state.rule.mode,
        required: state.required,
        plannedCount: state.plannedCount,
        injectedCount: state.injectedCount,
        recoveredCount: state.recoveredCount,
        status
      })
    }

    return {
      gatePassed: unexercisedRuleIds.length === 0,
      unexercisedRuleIds,
      rules: ruleReports,
      observedCalls: Object.freeze([...observedCalls]),
      totalInjectedFaults,
      totalRecoveredFaults,
      faultRecoveryRate: totalInjectedFaults > 0 ? totalRecoveredFaults / totalInjectedFaults : null
    }
  }

  function getObservedCalls(): readonly ObservedFaultCall[] {
    return Object.freeze([...observedCalls])
  }

  function reset(): void {
    globalSequence = 0
    toolSequences.clear()
    observedCalls.length = 0
    pendingResultFaults.clear()
    pendingCleanCalls.clear()
    for (const state of states) {
      state.injectedCount = 0
      state.recoveredCount = 0
      state.pendingRecoveryCount = 0
    }
  }

  return {
    wrapOperations,
    createExtension,
    evaluateExercisedGate,
    getObservedCalls,
    reset
  }
}

export {
  createFaultProbe,
  type FaultMode,
  type FaultProbe,
  type FaultProbeOptions,
  type FaultProbeReport,
  type FaultRule,
  type FaultRuleReport,
  type FaultRuleStatus,
  type ObservedFaultCall
}
