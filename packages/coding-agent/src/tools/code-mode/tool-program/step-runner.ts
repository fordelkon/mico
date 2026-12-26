import { randomUUID } from 'node:crypto'

import { toolRequestKey } from '@mico/agent-core'
import {
  formatProgramProgress,
  MAX_TOTAL_SUBCALLS,
  type ToolProgramStep
} from '@mico/protocol/schemas'

import { emitToolOutputDelta, type ToolExecutionContext, type ToolInput } from '../../contract'
import { applyProgramSelection } from '../../projection'
import type { ToolRegistry } from '../../registry'
import { computeStepInputTaint, extractForEachItems, resolveStepInput } from './resolver'
import { boundedErrorText } from './selector'
import {
  assertMcpStepAllowedAndCheckIfc,
  computeToolOutputTaint,
  joinTaint,
  toProgramTaintLabel
} from './taint'
import { ProgramPolicyError, type StepState, type ToolProgramOptions } from './types'

function createConcurrencyLimiter(limit: number) {
  let active = 0
  const queue: Array<() => void> = []

  async function run<T>(task: () => Promise<T>): Promise<T> {
    if (active >= limit) {
      await new Promise<void>((resolve) => {
        queue.push(resolve)
      })
    }
    active += 1
    try {
      return await task()
    } finally {
      active -= 1
      const next = queue.shift()
      if (next !== undefined) next()
    }
  }

  return { run }
}

/**
 * Serializes subcalls sharing an identical `(toolName, input)` key so concurrent steps
 * cannot race `rememberDenials` and prompt the user twice for the same denied request,
 * while distinct inputs proceed in parallel up to `MAX_PROGRAM_CONCURRENCY`.
 */
function createKeySerializer() {
  const tails = new Map<string, Promise<void>>()

  async function serialize<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = tails.get(key)
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous ? previous.then(() => current) : current
    tails.set(key, tail)
    if (previous !== undefined) await previous
    try {
      return await task()
    } finally {
      release()
      if (tails.get(key) === tail) tails.delete(key)
    }
  }

  return { serialize }
}

type ProgramRunRuntime = {
  readonly steps: readonly ToolProgramStep[]
  readonly stepStates: Array<StepState | undefined>
  readonly context: ToolExecutionContext
  readonly readRegistry: ToolRegistry
  readonly options: ToolProgramOptions | undefined
  readonly limiter: ReturnType<typeof createConcurrencyLimiter>
  readonly keySerializer: ReturnType<typeof createKeySerializer>
  reservedSubcalls: number
  executedSubcalls: number
  failedSteps: number
  totalRawBytes: number
  programHasPrivateDataRead: boolean
  programHasObservedUntrusted: boolean
}

function reserveSubcalls(runtime: ProgramRunRuntime, count: number, stepNumber: number): void {
  if (runtime.reservedSubcalls + count > MAX_TOTAL_SUBCALLS) {
    throw new Error(
      `Step ${stepNumber} would exceed the maximum of ${MAX_TOTAL_SUBCALLS} tool subcalls (used ${runtime.reservedSubcalls}, requested ${count}). Narrow for_each max_items or reduce step count.`
    )
  }
  runtime.reservedSubcalls += count
}

async function runSubcall(
  runtime: ProgramRunRuntime,
  toolName: ToolProgramStep['tool'],
  input: ToolInput,
  shouldSkip: () => boolean
) {
  const { signal } = runtime.context
  const key = toolRequestKey(toolName, input)
  return runtime.keySerializer.serialize(key, async () => {
    signal.throwIfAborted()
    if (shouldSkip()) return undefined
    return runtime.limiter.run(async () => {
      signal.throwIfAborted()
      if (shouldSkip()) return undefined
      runtime.executedSubcalls += 1
      return runtime.readRegistry.execute(
        {
          toolName,
          toolCallId: randomUUID(),
          input
        },
        signal
      )
    })
  })
}

async function executeProgramStep(
  runtime: ProgramRunRuntime,
  stepIndex: number,
  hasWaveFatalError: () => boolean,
  onFatalError: (error: Error) => void
): Promise<void> {
  const { steps, stepStates, context, options } = runtime
  const { signal } = context
  const step = steps[stepIndex]
  const stepNumber = stepIndex + 1
  const inputTaint = computeStepInputTaint(step, stepStates)

  try {
    if (step.for_each !== undefined) {
      const items = extractForEachItems(step, stepNumber, stepStates)
      if (items.length === 0) {
        stepStates[stepIndex] = {
          status: 'succeeded',
          output: '',
          rawBytes: 0,
          taint: inputTaint,
          taintLabel: toProgramTaintLabel(inputTaint)
        }
        return
      }

      // Resolve and policy-check all for_each items before reserving or dispatching subcalls.
      const preparedItems = items.map((item) => {
        const resolvedInput = resolveStepInput(step, stepNumber, stepStates, item)
        const mcpClassification =
          step.tool === 'CallMcpTool'
            ? assertMcpStepAllowedAndCheckIfc(
                stepNumber,
                resolvedInput,
                inputTaint,
                runtime.programHasPrivateDataRead,
                runtime.programHasObservedUntrusted,
                options?.classifyMcpTool
              )
            : undefined
        return { item, resolvedInput, mcpClassification }
      })

      reserveSubcalls(runtime, items.length, stepNumber)
      // Pessimistic pre-dispatch taint latching prevents same-wave concurrent steps
      // from racing past the Lethal Trifecta guard before subcalls finish.
      for (const { mcpClassification } of preparedItems) {
        const projectedTaint = computeToolOutputTaint(step.tool, inputTaint, mcpClassification)
        if (projectedTaint.hasPrivate) runtime.programHasPrivateDataRead = true
        if (projectedTaint.hasUntrusted) runtime.programHasObservedUntrusted = true
      }
      emitToolOutputDelta(context, {
        stream: 'preview',
        delta: formatProgramProgress(stepNumber)
      })

      let stepFatalError: Error | undefined
      const itemAbort = () => hasWaveFatalError() || stepFatalError !== undefined

      const settlements = await Promise.allSettled(
        preparedItems.map(async ({ item, resolvedInput, mcpClassification }) => {
          const execution = await runSubcall(runtime, step.tool, resolvedInput, itemAbort)
          if (execution === undefined) {
            return { item, skipped: true as const }
          }
          const { result } = execution
          if (result.isError) {
            if (!step.continue_on_error) {
              const error = new Error(
                boundedErrorText(
                  `Step ${stepNumber} (${step.tool}, item ${JSON.stringify(item)}) failed. ${result.output}`
                )
              )
              if (stepFatalError === undefined) stepFatalError = error
              throw error
            }
            return {
              item,
              skipped: false as const,
              isError: true as const,
              output: result.output,
              rawBytes: Buffer.byteLength(result.output),
              itemTaint: inputTaint
            }
          }
          const itemTaint = computeToolOutputTaint(step.tool, inputTaint, mcpClassification)
          return {
            item,
            skipped: false as const,
            isError: false as const,
            output: result.output,
            rawBytes: Buffer.byteLength(result.output),
            itemTaint
          }
        })
      )

      if (signal.aborted) signal.throwIfAborted()

      const sections: string[] = []
      let stepRawBytes = 0
      let failedItemCount = 0
      let firstItemError: string | undefined
      let stepOutputTaint = inputTaint

      for (let itemIndex = 0; itemIndex < settlements.length; itemIndex += 1) {
        const settlement = settlements[itemIndex]
        if (settlement.status === 'rejected') {
          if (step.continue_on_error && !(settlement.reason instanceof ProgramPolicyError)) {
            failedItemCount += 1
            const detail =
              settlement.reason instanceof Error ? settlement.reason.message : 'Subcall failed.'
            if (firstItemError === undefined) firstItemError = detail
            sections.push(`=== [${items[itemIndex]}] ===\n[Error: ${detail}]`)
            continue
          }
          throw settlement.reason
        }
        const value = settlement.value
        if (value.skipped) continue
        stepRawBytes += value.rawBytes
        if (value.isError) {
          failedItemCount += 1
          if (firstItemError === undefined) firstItemError = value.output
          sections.push(`=== [${value.item}] ===\n[Error: ${value.output}]`)
        } else {
          stepOutputTaint = joinTaint(stepOutputTaint, value.itemTaint)
          sections.push(`=== [${value.item}] ===\n${value.output}`)
        }
      }

      if (stepFatalError !== undefined && !step.continue_on_error) {
        throw stepFatalError
      }

      if (stepOutputTaint.hasPrivate) runtime.programHasPrivateDataRead = true
      if (stepOutputTaint.hasUntrusted) runtime.programHasObservedUntrusted = true

      runtime.totalRawBytes += stepRawBytes
      const combined = sections.join('\n')
      const selected = applyProgramSelection(combined, step.select)
      if (failedItemCount === items.length) {
        runtime.failedSteps += 1
        stepStates[stepIndex] = {
          status: 'failed',
          output: selected,
          rawBytes: stepRawBytes,
          taint: stepOutputTaint,
          taintLabel: toProgramTaintLabel(stepOutputTaint),
          errorMessage: firstItemError ?? `All ${items.length} for_each items failed.`
        }
      } else {
        stepStates[stepIndex] = {
          status: 'succeeded',
          output: selected,
          rawBytes: stepRawBytes,
          taint: stepOutputTaint,
          taintLabel: toProgramTaintLabel(stepOutputTaint)
        }
      }
      return
    }

    // Standard single-subcall step
    const resolvedInput = resolveStepInput(step, stepNumber, stepStates)
    const mcpClassification =
      step.tool === 'CallMcpTool'
        ? assertMcpStepAllowedAndCheckIfc(
            stepNumber,
            resolvedInput,
            inputTaint,
            runtime.programHasPrivateDataRead,
            runtime.programHasObservedUntrusted,
            options?.classifyMcpTool
          )
        : undefined

    reserveSubcalls(runtime, 1, stepNumber)
    // Pessimistic pre-dispatch taint latching prevents same-wave concurrent steps
    // from racing past the Lethal Trifecta guard before subcalls resolve.
    const preDispatchTaint = computeToolOutputTaint(step.tool, inputTaint, mcpClassification)
    if (preDispatchTaint.hasPrivate) runtime.programHasPrivateDataRead = true
    if (preDispatchTaint.hasUntrusted) runtime.programHasObservedUntrusted = true
    emitToolOutputDelta(context, {
      stream: 'preview',
      delta: formatProgramProgress(stepNumber)
    })

    const execution = await runSubcall(runtime, step.tool, resolvedInput, hasWaveFatalError)
    if (execution === undefined) return
    const { result } = execution
    const rawBytes = Buffer.byteLength(result.output)
    runtime.totalRawBytes += rawBytes

    if (result.isError) {
      const errorMessage = boundedErrorText(
        `Step ${stepNumber} (${step.tool}) failed. ${result.output}`
      )
      if (step.continue_on_error) {
        runtime.failedSteps += 1
        stepStates[stepIndex] = {
          status: 'failed',
          output: '',
          rawBytes,
          taint: inputTaint,
          taintLabel: toProgramTaintLabel(inputTaint),
          errorMessage
        }
        return
      }
      throw new Error(errorMessage)
    }

    const outputTaint = computeToolOutputTaint(step.tool, inputTaint, mcpClassification)
    if (outputTaint.hasPrivate) runtime.programHasPrivateDataRead = true
    if (outputTaint.hasUntrusted) runtime.programHasObservedUntrusted = true

    stepStates[stepIndex] = {
      status: 'succeeded',
      output: applyProgramSelection(result.output, step.select),
      rawBytes,
      taint: outputTaint,
      taintLabel: toProgramTaintLabel(outputTaint)
    }
  } catch (error) {
    if (signal.aborted) throw error
    const err = error instanceof Error ? error : new Error(`Step ${stepNumber} failed.`)
    if (step.continue_on_error && !(err instanceof ProgramPolicyError)) {
      runtime.failedSteps += 1
      stepStates[stepIndex] = {
        status: 'failed',
        output: '',
        rawBytes: 0,
        taint: inputTaint,
        taintLabel: toProgramTaintLabel(inputTaint),
        errorMessage: boundedErrorText(err.message)
      }
      return
    }
    onFatalError(err)
    throw err
  }
}

export { createConcurrencyLimiter, createKeySerializer, executeProgramStep, type ProgramRunRuntime }
