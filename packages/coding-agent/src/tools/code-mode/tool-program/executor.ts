import type { JsonObject } from '@mico/ai-providers'
import {
  MAX_FOR_EACH_ITEMS,
  MAX_PROGRAM_CONCURRENCY,
  MAX_PROGRAM_STEPS,
  MAX_TOTAL_SUBCALLS,
  ToolProgramInputSchema
} from '@mico/protocol/schemas'

import { defineAgentTool } from '../../contract'
import type { ToolRegistry } from '../../registry'
import { collectStepDependencies, computeStepInputTaint, evaluateWhenCondition } from './resolver'
import { finalizeProgramOutput, formatReturnedOutput } from './selector'
import {
  createConcurrencyLimiter,
  createKeySerializer,
  executeProgramStep,
  type ProgramRunRuntime
} from './step-runner'
import { toProgramTaintLabel } from './taint'
import type { ProgramTaintSummary, StepState, ToolProgramOptions } from './types'
import { validateToolProgramInput } from './validator'

/** Intermediate read results stay local to this invocation. The outer call is journaled. */
function createToolProgram(
  createReadRegistry: (parentToolCallId: string) => ToolRegistry,
  options?: ToolProgramOptions
) {
  return defineAgentTool({
    name: 'RunToolProgram',
    description: `Run a bounded read-only DAG of 1–${MAX_PROGRAM_STEPS} read-only ecosystem steps (Read, Glob, Grep, ReadToolResult, SearchMemory, SearchSkills, ReadSkillResource, SearchMcpTools, and verified read-only idempotent CallMcpTool; up to ${MAX_TOTAL_SUBCALLS} total subcalls, ${MAX_PROGRAM_CONCURRENCY} concurrent) with step-level IFC taint tracking and return selected output (16 KiB inline cap, with CAS spill handle when configured). Independent steps run concurrently in parallel waves. Arguments support literals, arrays, nested objects, {"from_step":1,"as":"string"|"number"}, {"item":true,"as":"string"|"number"} inside for_each, and {"template":"src/\${item}","refs":{...}}. Steps support optional for_each fan-out (max ${MAX_FOR_EACH_ITEMS} items, lines or json_array), when conditional guards, continue_on_error, and deterministic select filters (json_extract, strip_header, contains, exclude, regex/regex_group, field, trim, unique, sort, skip/take or tail, max_line_chars, count). Use return_steps to return multiple step outputs; omit to return the last step only.`,
    promptSnippet:
      'Execute a bounded read-only DAG of 1–12 workspace, observation, memory, skill, or verified read-only MCP steps with parallel waves, for_each fan-out, IFC taint tracking, and deterministic select filtering in one round-trip.',
    promptGuidelines: [
      'Use RunToolProgram instead of multiple sequential round-trips when chaining Glob/Grep/SearchMemory/SearchSkills/SearchMcpTools discovery into multi-file Read or filtered extraction (e.g., Glob/Grep with select.strip_header -> for_each Read with select.regex/unique).',
      'Independent steps without from_step dependencies execute concurrently in parallel waves (up to 6 at a time); use return_steps to combine multiple step outputs in one call.',
      'Prefer select operators (strip_header, json_extract, contains, exclude, regex, field, unique, sort, tail, count) to keep intermediate and final results concise within the 16 KiB inline ceiling.'
    ],
    inputSchema: ToolProgramInputSchema,
    async validateInput({ steps, return_steps }) {
      return validateToolProgramInput(steps, return_steps, options)
    },
    operation: () => ({ kind: 'read-only' }),
    isConcurrencySafe: () => true,
    async execute({ steps, return_steps }, context) {
      const { signal, toolCallId } = context
      const readRegistry = createReadRegistry(toolCallId)
      const depsByStep = steps.map(collectStepDependencies)
      const stepStates: Array<StepState | undefined> = Array.from(
        { length: steps.length },
        () => undefined
      )
      const pending = new Set<number>(steps.map((_, index) => index))
      const initialTaint = options?.getInitialTaint?.()

      const runtime: ProgramRunRuntime = {
        steps,
        stepStates,
        context,
        readRegistry,
        options,
        limiter: createConcurrencyLimiter(MAX_PROGRAM_CONCURRENCY),
        keySerializer: createKeySerializer(),
        reservedSubcalls: 0,
        executedSubcalls: 0,
        failedSteps: 0,
        totalRawBytes: 0,
        programHasPrivateDataRead: initialTaint?.privateDataRead === true,
        programHasObservedUntrusted: initialTaint?.untrustedExternalIngested === true
      }

      let parallelWaves = 0
      let skippedSteps = 0
      let hintsDrained = false
      let taintReported = false

      const reportObservedTaint = (): ProgramTaintSummary => {
        const summary: ProgramTaintSummary = {
          privateDataRead: runtime.programHasPrivateDataRead,
          untrustedExternalIngested: runtime.programHasObservedUntrusted
        }
        if (!taintReported) {
          taintReported = true
          options?.onTaintObserved?.(summary)
        }
        return summary
      }

      try {
        while (pending.size > 0) {
          signal.throwIfAborted()

          // Resolve ready steps that are skipped by `when` without consuming an execution wave.
          let skippedAny = true
          while (skippedAny && pending.size > 0) {
            skippedAny = false
            for (const stepIndex of pending) {
              const deps = depsByStep[stepIndex]
              let ready = true
              for (const dep of deps) {
                if (stepStates[dep] === undefined) {
                  ready = false
                  break
                }
              }
              if (!ready) continue
              if (!evaluateWhenCondition(steps[stepIndex], stepStates)) {
                pending.delete(stepIndex)
                skippedSteps += 1
                const skippedTaint = computeStepInputTaint(steps[stepIndex], stepStates)
                stepStates[stepIndex] = {
                  status: 'skipped',
                  output: '',
                  rawBytes: 0,
                  taint: skippedTaint,
                  taintLabel: toProgramTaintLabel(skippedTaint)
                }
                skippedAny = true
              }
            }
          }

          if (pending.size === 0) break

          const waveIndices: number[] = []
          for (const stepIndex of pending) {
            const deps = depsByStep[stepIndex]
            let ready = true
            for (const dep of deps) {
              if (stepStates[dep] === undefined) {
                ready = false
                break
              }
            }
            if (ready) waveIndices.push(stepIndex)
          }

          if (waveIndices.length === 0) {
            throw new Error('Tool program dependency graph could not make progress.')
          }

          parallelWaves += 1
          let waveFatalError: Error | undefined
          const settlements = await Promise.allSettled(
            waveIndices.map((stepIndex) =>
              executeProgramStep(
                runtime,
                stepIndex,
                () => waveFatalError !== undefined,
                (error) => {
                  if (waveFatalError === undefined) waveFatalError = error
                }
              )
            )
          )

          if (signal.aborted) signal.throwIfAborted()

          // Propagate the earliest failing step deterministically by ascending step index.
          for (const settlement of settlements) {
            if (settlement.status === 'rejected') throw settlement.reason
          }

          for (const stepIndex of waveIndices) {
            pending.delete(stepIndex)
          }
        }

        const combinedOutput = formatReturnedOutput(steps, stepStates, return_steps)
        hintsDrained = true
        const collectedHints = options?.drainCollectedHints?.(toolCallId) ?? []
        const finalized = finalizeProgramOutput(
          combinedOutput,
          collectedHints,
          options?.onSpillObservation
        )
        const taintSummary = reportObservedTaint()

        const details: JsonObject = {
          totalSteps: steps.length,
          executedSubcalls: runtime.executedSubcalls,
          parallelWaves,
          skippedSteps,
          failedSteps: runtime.failedSteps,
          rawBytes: runtime.totalRawBytes,
          selectedBytes: Buffer.byteLength(finalized.output),
          taintSummary
        }
        if (finalized.spillHandle !== undefined) {
          details.spillHandle = finalized.spillHandle
        }

        return {
          output: finalized.output,
          details
        }
      } finally {
        if (
          !taintReported &&
          (runtime.programHasPrivateDataRead || runtime.programHasObservedUntrusted)
        ) {
          try {
            reportObservedTaint()
          } catch {
            // Taint sync in cleanup is best-effort and must not mask execution errors.
          }
        }
        if (!hintsDrained && options?.drainCollectedHints !== undefined) {
          try {
            options.drainCollectedHints(toolCallId)
          } catch {
            // Cleanup drain is best-effort and must not mask execution errors.
          }
        }
      }
    }
  })
}

export { createToolProgram }
