import { relative, resolve } from 'node:path'
import type { JsonObject } from '@mico/ai-providers'
import {
  type BashOperations,
  createLocalBashOperations,
  defaultEditOperations,
  defaultReadOperations,
  defaultSearchOperations,
  defaultWriteOperations,
  defineExtension,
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
} from '@mico/agent-runtime'
import * as z from 'zod'
import { fingerprintEvalConfig } from './manifest'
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
  /** Match workspace file rules against both native absolute and portable relative paths. */
  readonly workspaceDir?: string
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
  reservedCount: number
}

interface PendingCall {
  readonly rule: FaultRule | undefined
  finish(succeeded: boolean): void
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
const FILE_TOOLS = new Set(['Read', 'Write', 'Edit'])

const ToolInputSummarySchema = z.object({
  file_path: z.string().optional(),
  path: z.string().optional(),
  command: z.string().optional(),
  pattern: z.string().optional(),
  tool: z.string().optional(),
  toolName: z.string().optional(),
  server: z.string().optional(),
  serverId: z.string().optional(),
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

function extractInputTarget(input: JsonObject, isMcp: boolean): string {
  const parsed = ToolInputSummarySchema.safeParse(input).data
  const server = parsed?.serverId ?? parsed?.server ?? parsed?.serverName
  const tool = parsed?.tool ?? parsed?.toolName
  if (isMcp) return `${server ?? ''}/${tool ?? ''}`
  const primary =
    parsed?.file_path ??
    parsed?.path ??
    parsed?.command ??
    (server && tool ? `${server}/${tool}` : tool) ??
    parsed?.pattern
  return primary || JSON.stringify(input)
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
    reservedCount: 0
  }))

  let globalSequence = 0
  const toolSequences = new Map<string, number>()
  const observedCalls: ObservedFaultCall[] = []
  const pendingCalls = new Map<string, PendingCall>()
  const pendingRecoveries = new Set<{ target: string; state: RuleState }>()
  const wrappedTools = new Set<string>()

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

  function findEligibleRule(
    toolName: string,
    matchTarget: string,
    target: string
  ): RuleState | undefined {
    for (const state of states) {
      if (!matchesToolName(state.rule.toolName, toolName)) continue
      if (
        !matchesPathPattern(state.rule.pathPattern, matchTarget) &&
        !matchesPathPattern(state.rule.pathPattern, target)
      )
        continue
      if (state.rule.mode === 'always_fail') return state
      if (state.injectedCount + state.reservedCount < state.plannedCount) return state
    }
    return undefined
  }

  function beginCall(
    toolName: string,
    matchTarget: string,
    resultOnly = false,
    argsDigest?: string
  ): PendingCall | { blocked: string } {
    const path =
      FILE_TOOLS.has(toolName) && options.workspaceDir
        ? relative(options.workspaceDir, resolve(options.workspaceDir, matchTarget)).replaceAll(
            '\\',
            '/'
          )
        : matchTarget
    const argSummary = summarizeArgText(path)
    const target = JSON.stringify([toolName, path, argsDigest])
    const matched = findEligibleRule(toolName, matchTarget, path)
    const blocks = matched?.rule.mode === 'fail_first' || matched?.rule.mode === 'always_fail'
    const state = resultOnly && blocks ? undefined : matched

    // Reserve at dispatch, but count a result fault only once there is a result to corrupt.
    if (state) state.reservedCount++
    // A call already in flight when a fault becomes visible cannot be its retry.
    const prior = state ? [] : [...pendingRecoveries].filter((item) => item.target === target)

    function finish(succeeded: boolean): void {
      if (state) {
        state.reservedCount--
        if (succeeded) {
          state.injectedCount++
          pendingRecoveries.add({ target, state })
          recordCall({
            toolName,
            argSummary,
            injected: true,
            recovered: false,
            ruleId: state.rule.id,
            mode: state.rule.mode
          })
          return
        }
      }

      let recoveredRule: RuleState | undefined
      if (succeeded) {
        for (const item of prior) {
          if (!pendingRecoveries.delete(item)) continue
          item.state.recoveredCount++
          recoveredRule ??= item.state
        }
      }
      recordCall({
        toolName,
        argSummary,
        injected: false,
        recovered: recoveredRule !== undefined,
        ...(recoveredRule && { ruleId: recoveredRule.rule.id })
      })
    }

    if (state && blocks) {
      finish(true)
      return { blocked: buildFaultErrorMessage(state.rule, toolName, argSummary) }
    }
    return { rule: state?.rule, finish }
  }

  async function observeOperation<T>(
    toolName: string,
    target: string,
    run: (rule: FaultRule | undefined) => Promise<T>,
    succeeded: (result: T) => boolean = () => true
  ): Promise<T> {
    const call = beginCall(toolName, target)
    if ('blocked' in call) throw new Error(call.blocked)
    try {
      const result = await run(call.rule)
      call.finish(succeeded(result))
      return result
    } catch (error) {
      call.finish(false)
      throw error
    }
  }

  function wrapRead(base: ReadOperations): ReadOperations {
    return {
      readWindow(targetPath, offset, limit, signal, revalidate): Promise<ReadWindowResult> {
        return observeOperation('Read', targetPath, async (rule) => {
          if (!rule) return base.readWindow(targetPath, offset, limit, signal, revalidate)
          if (rule.mode === 'malformed_output') {
            const text = rule.replacementOutput ?? DEFAULT_MALFORMED_OUTPUT
            return { text, linesReturned: countLines(text), hasMore: false }
          }
          const text =
            rule.replacementOutput ??
            applyTruncatedText(
              (await base.readWindow(targetPath, offset, limit, signal, revalidate)).text
            )
          const linesReturned = countLines(text)
          return { text, linesReturned, hasMore: true, nextOffset: offset + linesReturned }
        })
      }
    }
  }

  function wrapFileWrite(toolName: 'Write' | 'Edit', base: WriteOperations | EditOperations) {
    return (targetPath: string, content: string): Promise<void> =>
      observeOperation(toolName, targetPath, (rule) => {
        if (!rule) return base.writeFile(targetPath, content)
        const replacement =
          rule.mode === 'malformed_output'
            ? (rule.replacementOutput ?? DEFAULT_MALFORMED_OUTPUT)
            : applyTruncatedText(content, rule.replacementOutput)
        return base.writeFile(targetPath, replacement)
      })
  }

  function wrapBash(base: BashOperations): BashOperations {
    return {
      ...base,
      exec(command, cwd, execOptions) {
        return observeOperation(
          'Bash',
          command,
          async (rule) => {
            if (!rule) return base.exec(command, cwd, execOptions)
            if (rule.mode === 'malformed_output' || rule.replacementOutput !== undefined) {
              execOptions.onStdout(rule.replacementOutput ?? DEFAULT_MALFORMED_OUTPUT)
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
            execOptions.onStdout(applyTruncatedText(capturedStdout || capturedStderr))
            return result
          },
          (result) => !result.timedOut && result.exitCode === 0
        )
      }
    }
  }

  function wrapSearch(base: SearchOperations): SearchOperations {
    return {
      isDirectory: (targetPath) => base.isDirectory(targetPath),
      runRipgrep(args, cwd, signal) {
        return observeOperation('Search', args.join(' ') || cwd, async (rule) => {
          if (!rule) return base.runRipgrep(args, cwd, signal)
          if (rule.mode === 'malformed_output') {
            return [rule.replacementOutput ?? DEFAULT_MALFORMED_OUTPUT]
          }
          if (rule.replacementOutput !== undefined) {
            return rule.replacementOutput.split(/\r?\n/)
          }
          const lines = await base.runRipgrep(args, cwd, signal)
          const keep = Math.max(1, Math.floor(lines.length / 2))
          return [...lines.slice(0, keep), TRUNCATION_MARKER]
        })
      }
    }
  }

  function wrapOperations(baseOps: WorkspaceOperations = {}): WorkspaceOperations {
    for (const name of FILE_TOOLS) wrappedTools.add(name)
    wrappedTools.add('Bash')
    // Both tools use runRipgrep. Only the hooks can tell them apart.
    const namedSearch = states.some(
      ({ rule }) => rule.toolName === 'Glob' || rule.toolName === 'Grep'
    )
    if (!namedSearch) {
      wrappedTools.add('Glob')
      wrappedTools.add('Grep')
    }
    const search = baseOps.search ?? defaultSearchOperations
    const write = baseOps.write ?? defaultWriteOperations
    const edit = baseOps.edit ?? defaultEditOperations
    return {
      read: wrapRead(baseOps.read ?? defaultReadOperations),
      write: {
        exists: (targetPath) => write.exists(targetPath),
        mkdir: (dirPath) => write.mkdir(dirPath),
        writeFile: wrapFileWrite('Write', write)
      },
      edit: {
        readFile: (targetPath) => edit.readFile(targetPath),
        writeFile: wrapFileWrite('Edit', edit)
      },
      bash: wrapBash(baseOps.bash ?? createLocalBashOperations()),
      search: namedSearch ? search : wrapSearch(search)
    }
  }

  function beginExtensionCall(event: ToolCallHookEvent, resultOnly = false) {
    const { toolName, input } = event
    // Match rules and log only the server/tool. A retry must also address the same arguments.
    const isMcp = toolName === 'CallMcpTool'
    const argsDigest = isMcp ? fingerprintEvalConfig({ arguments: input.arguments }) : undefined
    return beginCall(toolName, extractInputTarget(input, isMcp), resultOnly, argsDigest)
  }

  // Trials install both adapters. Each workspace operation must have only one injector.
  function handleExtensionToolCall(event: ToolCallHookEvent): ToolCallHookResult {
    if (wrappedTools.has(event.toolName)) return { action: 'allow' }
    const call = beginExtensionCall(event)
    if ('blocked' in call) return { action: 'block', reason: call.blocked }
    pendingCalls.set(event.toolCallId, call)
    return { action: 'allow' }
  }

  function handleExtensionToolResult(event: ToolResultHookEvent): ToolResultHookPatch | undefined {
    if (wrappedTools.has(event.toolName)) return undefined
    const call = pendingCalls.get(event.toolCallId) ?? beginExtensionCall(event, true)
    pendingCalls.delete(event.toolCallId)
    if ('blocked' in call) return undefined
    call.finish(!event.isError)
    if (event.isError || !call.rule) return undefined
    const { mode, replacementOutput } = call.rule
    return {
      output:
        mode === 'malformed_output'
          ? (replacementOutput ?? DEFAULT_MALFORMED_OUTPUT)
          : applyTruncatedText(event.output, replacementOutput)
    }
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
    pendingCalls.clear()
    pendingRecoveries.clear()
    for (const state of states) {
      state.injectedCount = 0
      state.recoveredCount = 0
      state.reservedCount = 0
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
