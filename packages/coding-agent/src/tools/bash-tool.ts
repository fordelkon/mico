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
import { sliceUtf8End, sliceUtf8Start, truncateHeadTail } from './truncate'

// Strip ANSI CSI/OSC terminal color and cursor sequences so model context and literal
// search handles stay clean without losing readable stdout/stderr content.
function stripAnsi(text: string): string {
  const esc = 0x1b
  const bel = 0x07
  if (!text.includes('\u001B')) return text
  let out = ''
  let index = 0
  while (index < text.length) {
    if (text.charCodeAt(index) !== esc) {
      out += text[index]
      index += 1
      continue
    }
    const next = text.charCodeAt(index + 1)
    if (next === 0x5b) {
      // CSI sequence: ESC [ ... final byte 0x40-0x7E
      let cursor = index + 2
      while (cursor < text.length) {
        const code = text.charCodeAt(cursor)
        cursor += 1
        if (code >= 0x40 && code <= 0x7e) break
      }
      index = cursor
    } else if (next === 0x5d) {
      // OSC sequence: ESC ] ... BEL or ST (ESC \)
      let cursor = index + 2
      while (cursor < text.length) {
        const code = text.charCodeAt(cursor)
        if (code === bel) {
          cursor += 1
          break
        }
        if (code === esc && text.charCodeAt(cursor + 1) === 0x5c) {
          cursor += 2
          break
        }
        cursor += 1
      }
      index = cursor
    } else if (next >= 0x40 && next <= 0x5f) {
      index += 2
    } else {
      index += 1
    }
  }
  return out
}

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
  // Tail-biased 25% head / 75% tail preserves failing test assertions and stack tails.
  const headBudget = Math.floor(MAX_BASH_OUTPUT_BYTES * 0.25)
  const tailBudget = MAX_BASH_OUTPUT_BYTES - headBudget
  let fullOutput = ''
  let fullOutputBytes = 0
  let totalBytes = 0
  let headBuffer = ''
  let tailBuffer = ''
  let tailBytes = 0
  let previewLeft = MAX_BASH_OUTPUT_BYTES
  let spilled = false

  const append = (stream: 'stdout' | 'stderr', text: string) => {
    if (!text) return
    const size = Buffer.byteLength(text, 'utf8')
    totalBytes += size

    if (!spilled) {
      if (fullOutputBytes + size <= MAX_BASH_OUTPUT_BYTES) {
        fullOutput += text
        fullOutputBytes += size
      } else {
        spilled = true
        const combined = fullOutput + text
        headBuffer = sliceUtf8Start(combined, headBudget)
        tailBuffer = sliceUtf8End(combined, tailBudget)
        tailBytes = Buffer.byteLength(tailBuffer, 'utf8')
        fullOutput = ''
      }
    } else {
      tailBuffer += text
      tailBytes += size
      // Retain a clean tail window without repeatedly re-truncating head or stacking markers.
      if (tailBytes > tailBudget * 2) {
        tailBuffer = sliceUtf8End(tailBuffer, tailBudget)
        tailBytes = Buffer.byteLength(tailBuffer, 'utf8')
      }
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
  let displayOutput: string
  let truncated: boolean
  if (!spilled) {
    const cleaned = stripAnsi(fullOutput)
    const finalResult = truncateHeadTail(cleaned, MAX_BASH_OUTPUT_BYTES)
    truncated = finalResult.truncated
    displayOutput = finalResult.content || '(no output)'
  } else {
    truncated = true
    const finalTail = stripAnsi(sliceUtf8End(tailBuffer, tailBudget))
    const cleanedHead = stripAnsi(headBuffer)
    const marker = `\n\n[Output truncated (${totalBytes.toLocaleString('en-US')} total bytes). Showing head and tail within ${Math.round(MAX_BASH_OUTPUT_BYTES / 1024)} KiB limit.]\n\n`
    const markerBytes = Buffer.byteLength(marker, 'utf8')
    const safeHeadBudget = Math.max(0, Math.floor((MAX_BASH_OUTPUT_BYTES - markerBytes) * 0.25))
    const safeTailBudget = Math.max(0, MAX_BASH_OUTPUT_BYTES - markerBytes - safeHeadBudget)
    displayOutput = `${sliceUtf8Start(cleanedHead, safeHeadBudget)}${marker}${sliceUtf8End(finalTail, safeTailBudget)}`
  }
  const details = {
    exitCode: execResult.exitCode,
    timedOut: execResult.timedOut,
    truncated,
    totalBytes,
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
