import { randomUUID } from 'node:crypto'
import * as z from 'zod'

import {
  formatProgramProgress,
  MAX_ARGUMENT_CHARS,
  type ToolProgramStep,
  ToolProgramStepsSchema
} from '../contracts/tool-program'
import { defineAgentTool, emitToolOutputDelta, type ToolInput } from './contract'
import type { ToolRegistry } from './registry'

const MAX_RESULT_BYTES = 16 * 1024

function selectOutput(output: string, selection: ToolProgramStep['select']): string {
  if (!selection) return output
  let lines = output.length ? output.split(/\r?\n/) : []
  if (selection.contains !== undefined) {
    const { contains } = selection
    lines = lines.filter((line) => line.includes(contains))
  }
  const start = selection.skip ?? 0
  lines = lines.slice(start, selection.take === undefined ? undefined : start + selection.take)
  return selection.count ? String(lines.length) : lines.join('\n')
}

function resolveInput(input: ToolProgramStep['input'], outputs: string[]): ToolInput {
  return Object.fromEntries(
    Object.entries(input).map(([name, value]) => {
      if (!(value instanceof Object)) return [name, value]
      const output = outputs[value.from_step - 1]
      if (output.length > MAX_ARGUMENT_CHARS)
        throw new Error(
          `Select a shorter result from step ${value.from_step} before passing it to "${name}".`
        )
      return [name, output]
    })
  )
}

function boundedOutput(output: string): string {
  if (Buffer.byteLength(output) <= MAX_RESULT_BYTES) return output
  const note = '\n[Result truncated. Narrow the selection to see more.]'
  const prefix = Buffer.from(output).subarray(0, MAX_RESULT_BYTES - Buffer.byteLength(note))
  // A streaming decode omits a partial final UTF-8 character.
  return new TextDecoder().decode(prefix, { stream: true }) + note
}

/** Intermediate read results stay local to this invocation. The outer call is journaled. */
function createToolProgram(createReadRegistry: (parentToolCallId: string) => ToolRegistry) {
  return defineAgentTool({
    name: 'RunToolProgram',
    description:
      'Run 1–8 sequential Read, Glob or Grep calls and return the last step only (16 KiB). Use the individual tool input fields. An argument {"from_step":1} uses the selected text of a previous step as a string. Optional select filters lines by literal contains, skips then takes lines, and optionally returns their count. For example, Glob with select {"skip":1,"take":1} yields the first path after its header for a subsequent Read.',
    inputSchema: z.strictObject({ steps: ToolProgramStepsSchema }),
    async validateInput({ steps }) {
      // Check dependencies before requesting approval or reading an unrelated file.
      for (const [index, step] of steps.entries()) {
        for (const [name, value] of Object.entries(step.input)) {
          if (value instanceof Object && value.from_step > index)
            return {
              message: `Step ${index + 1} argument "${name}" must reference an earlier step. Step numbers start at 1.`
            }
        }
      }
      return null
    },
    operation: () => ({ kind: 'read-only' }),
    isConcurrencySafe: () => true,
    async execute({ steps }, context) {
      const { signal, toolCallId } = context
      const readRegistry = createReadRegistry(toolCallId)
      const outputs: string[] = []
      for (const step of steps) {
        signal.throwIfAborted()
        emitToolOutputDelta(context, {
          stream: 'preview',
          delta: formatProgramProgress(outputs.length + 1)
        })
        const { result } = await readRegistry.execute(
          {
            toolName: step.tool,
            toolCallId: randomUUID(),
            input: resolveInput(step.input, outputs)
          },
          signal
        )
        if (result.isError)
          throw new Error(
            boundedOutput(`Step ${outputs.length + 1} (${step.tool}) failed. ${result.output}`)
          )
        outputs.push(selectOutput(result.output, step.select))
      }
      return { output: boundedOutput(outputs[outputs.length - 1]!) }
    }
  })
}

export { createToolProgram }
