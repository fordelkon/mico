import * as z from 'zod'

import {
  DEFAULT_BASH_TIMEOUT_MS,
  defineAgentTool,
  emitToolOutputDelta,
  MAX_BASH_OUTPUT_BYTES,
  ToolExecutionFailureError,
  type AgentTool,
  type ToolExecutionContext,
  type ToolExecutionResult
} from './contract'
import { createLocalBashOperations, type BashOperations } from './operations'
import { sliceUtf8Start, truncateHeadTail } from './truncate'

const BashInputSchema = z.strictObject({
  command: z
    .string()
    .min(1)
    .max(64 * 1024),
  timeout: z
    .number()
    .positive()
    .finite()
    .optional()
    .describe('Timeout in milliseconds. Default 120000; capped at 600000.'),
  description: z.string().optional().describe('Short description of what this command does.'),
  run_in_background: z
    .literal(false)
    .optional()
    .describe('Only foreground execution is supported. Omit or set false.')
})
type BashInput = z.infer<typeof BashInputSchema>

type BashToolOptions = {
  operations?: BashOperations
}

// Segments classified by their leading program. A compound command is
// read-only only when EVERY segment is in the read sets (or the neutral set,
// whose members have no side effects but do not make a command a read).
// Anything unclassifiable — including any redirect — fails closed to serial.
// Programs with arbitrary execution or file output options (find, fd, tree)
// stay serial. This scheduling hint never grants command permission.
const BASH_SEARCH_SEGMENTS = new Set(['grep', 'rg'])
const BASH_READ_SEGMENTS = new Set(['cat', 'head', 'tail', 'wc', 'jq', 'stat'])
const BASH_LIST_SEGMENTS = new Set(['ls', 'du', 'df'])
const BASH_NEUTRAL_SEGMENTS = new Set(['echo', 'printf'])
// git is writable overall, but these read-only subcommands are common in agent turns.
const BASH_GIT_READ_SUBCOMMANDS = new Set(['status', 'log', 'diff', 'show', 'ls-files'])

/** Only parallelize simple, recognized commands. */
function isReadOnlyBashCommand(command: string): boolean {
  // Shell expansion and quoting can hide an additional command or output option.
  if (/[<>&$`()"'\\%^]/.test(command.replaceAll('&&', ''))) return false
  if (/\s--(?:output|pre|ext-diff|textconv)/.test(command)) return false
  const segments = command.split(/&&|\|\||[;|\n]/)
  return segments.every((segment) => {
    const program = segment.trim().split(/\s+/).filter(Boolean)[0]
    if (!program) return false
    if (BASH_SEARCH_SEGMENTS.has(program)) return true
    if (BASH_READ_SEGMENTS.has(program)) return true
    if (BASH_LIST_SEGMENTS.has(program)) return true
    if (BASH_NEUTRAL_SEGMENTS.has(program)) return true
    if (program === 'git') {
      const subcommand = segment.trim().split(/\s+/).filter(Boolean)[1]
      return subcommand !== undefined && BASH_GIT_READ_SUBCOMMANDS.has(subcommand)
    }
    return false
  })
}

async function executeShell(
  operations: BashOperations,
  command: string,
  timeoutMs: number,
  context: ToolExecutionContext
): Promise<ToolExecutionResult> {
  const startedPerf = performance.now()
  let output = ''
  let outputBytes = 0
  let previewLeft = MAX_BASH_OUTPUT_BYTES
  let wasTruncated = false

  const append = (stream: 'stdout' | 'stderr', text: string) => {
    if (!text) return
    const size = Buffer.byteLength(text, 'utf8')
    output += text
    outputBytes += size
    // Amortize trimming for noisy commands while retaining late diagnostics.
    if (outputBytes > MAX_BASH_OUTPUT_BYTES * 2) {
      const trimmed = truncateHeadTail(output, MAX_BASH_OUTPUT_BYTES)
      output = trimmed.content
      outputBytes = trimmed.outputBytes
      if (trimmed.truncated) wasTruncated = true
    }
    if (previewLeft <= 0) return
    const delta = size <= previewLeft ? text : sliceUtf8Start(text, previewLeft)
    previewLeft -= size
    if (delta) emitToolOutputDelta(context, { stream, delta })
  }

  const execResult = await operations.exec(command, context.cwd, {
    timeoutMs,
    signal: context.signal,
    onStdout: (text) => append('stdout', text),
    onStderr: (text) => append('stderr', text)
  })

  const durationMs = Math.max(0, Math.round(performance.now() - startedPerf))
  const finalResult = truncateHeadTail(output, MAX_BASH_OUTPUT_BYTES)
  const truncated = wasTruncated || finalResult.truncated
  const displayOutput = finalResult.content || '(no output)'
  const details = {
    exitCode: execResult.exitCode,
    timedOut: execResult.timedOut,
    truncated,
    durationMs
  }

  if (execResult.timedOut) {
    throw new ToolExecutionFailureError(
      `Command timed out after ${timeoutMs} milliseconds\n\n${displayOutput}`,
      { details }
    )
  }
  if (execResult.exitCode !== 0) {
    throw new ToolExecutionFailureError(
      `Command exited with code ${execResult.exitCode ?? 'unknown'}\n\n${displayOutput}`,
      { details }
    )
  }

  return {
    output: displayOutput,
    details
  }
}

function createBashTool(options: BashToolOptions = {}): AgentTool<BashInput> {
  const operations = options.operations ?? createLocalBashOperations()
  return defineAgentTool({
    name: 'Bash',
    description:
      'Execute a foreground shell command starting in the project workspace. timeout is in milliseconds. Background tasks are not supported. This tool is not sandboxed.',
    promptSnippet:
      'Run foreground shell commands in the workspace directory with bounded output and timeout control.',
    promptGuidelines: [
      'Prefer Read, Edit, Write, Glob, and Grep over shell commands for file inspection and edits.',
      'Use Bash for builds, tests, git operations, and CLI tooling; commands are not sandboxed.'
    ],
    isConcurrencySafe: ({ command }) => isReadOnlyBashCommand(command),
    inputSchema: BashInputSchema,
    operation: () => ({ kind: 'command' }),
    execute({ command, timeout }, context) {
      return executeShell(
        operations,
        command,
        Math.min(timeout ?? DEFAULT_BASH_TIMEOUT_MS, 600_000),
        context
      )
    }
  })
}

export { createBashTool, type BashToolOptions }
