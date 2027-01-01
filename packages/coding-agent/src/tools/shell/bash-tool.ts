import * as z from 'zod'
import { formatObservationHandleRef } from '../../context/observations/handle-codec'
import { redactSecrets } from '../../governance/security/secret-redactor'
import {
  type AgentTool,
  type BashCommandAnalyzer,
  type BashCommandClassification,
  type BashCommandIntent,
  type BashCommandIntentResult,
  type BashGitAccessSummary,
  type BashNetworkDirection,
  DEFAULT_BASH_TIMEOUT_MS,
  defineAgentTool,
  emitToolOutputDelta,
  MAX_BASH_OUTPUT_BYTES,
  type ToolExecutionContext,
  ToolExecutionFailureError,
  type ToolExecutionResult,
  type ToolOperation
} from '../core/contract'
import { classifyCmdGitInspection, isCmdGitChain } from '../operations/process/cmd'
import { createBasicBashOperations } from '../operations/process/child'
import type { BashExecOptions, BashOperations } from '../operations/types'
import { sliceUtf8End, sliceUtf8Start, truncateHeadTail } from '../output/truncate'

// Strip ANSI CSI/OSC terminal color and cursor sequences so model context and literal
// search handles stay clean without losing readable stdout/stderr content.
function stripAnsi(text: string): string {
  let escIndex = text.indexOf('\u001B')
  if (escIndex === -1) return text
  const esc = 0x1b
  const bel = 0x07
  const parts: string[] = []
  let runStart = 0
  while (escIndex !== -1) {
    if (escIndex > runStart) {
      parts.push(text.slice(runStart, escIndex))
    }
    const next = text.charCodeAt(escIndex + 1)
    let afterEsc: number
    if (next === 0x5b) {
      // CSI sequence: ESC [ ... final byte 0x40-0x7E
      let cursor = escIndex + 2
      while (cursor < text.length) {
        const code = text.charCodeAt(cursor)
        cursor += 1
        if (code >= 0x40 && code <= 0x7e) break
      }
      afterEsc = cursor
    } else if (next === 0x5d) {
      // OSC sequence: ESC ] ... BEL or ST (ESC \)
      let cursor = escIndex + 2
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
      afterEsc = cursor
    } else if (next >= 0x40 && next <= 0x5f) {
      afterEsc = escIndex + 2
    } else {
      afterEsc = escIndex + 1
    }
    runStart = afterEsc
    escIndex = text.indexOf('\u001B', runStart)
  }
  if (runStart < text.length) {
    parts.push(text.slice(runStart))
  }
  return parts.join('')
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

const MAX_BASH_CAPTURE_BYTES = 512 * 1024
const MAX_BASH_STRUCTURED_STREAM_BYTES = 1024 * 1024

const BashOutputSchema = z.object({
  exitCode: z.number().int().nullable(),
  timedOut: z.boolean(),
  stdout: z.string(),
  stderr: z.string(),
  truncated: z.boolean(),
  structuredTruncated: z.boolean(),
  totalBytes: z.number().int(),
  durationMs: z.number().int(),
  outputHandle: z.string().optional()
})
type BashOutput = z.infer<typeof BashOutputSchema>

type BashFullOutputMeta = {
  command: string
  isError: boolean
  exitCode: number | null
}

type BashFullOutputHook = (output: string, meta: BashFullOutputMeta) => string | undefined

type BashExecutionDetails = {
  exitCode: number | null
  timedOut: boolean
  truncated: boolean
  totalBytes: number
  durationMs: number
  outputHandle?: string
}

type BashToolOptions = {
  operations?: BashOperations
  /** Optional shell command analyzer providing read-only, intent, and Git-access classification. */
  analyzer?: BashCommandAnalyzer
  /** Optional default timeout in milliseconds when the tool call omits `timeout` (clamped 5s..600s). */
  defaultTimeoutMs?: number
  /**
   * Optional pre-spill full-output hook invoked when command output exceeds the inline
   * spill ceiling (`MAX_BASH_OUTPUT_BYTES`). Receives complete ANSI-stripped output up to
   * `MAX_BASH_CAPTURE_BYTES` (512 KiB) before middle bytes are discarded and may return a
   * durable `ReadToolResult` handle to embed in the truncation notice.
   */
  onFullOutput?: BashFullOutputHook
}

async function executeShell(
  operations: BashOperations,
  command: string,
  timeoutMs: number,
  context: ToolExecutionContext,
  onFullOutput?: BashFullOutputHook,
  analyzer?: BashCommandAnalyzer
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
  const captureChunks: string[] = []
  let captureBytes = 0
  let captureCapped = false
  const structuredStdoutChunks: string[] = []
  const structuredStderrChunks: string[] = []
  let structuredBytes = 0
  let structuredTruncated = false

  const appendStructuredStream = (
    stream: 'stdout' | 'stderr',
    text: string,
    size: number
  ): void => {
    if (structuredBytes >= MAX_BASH_STRUCTURED_STREAM_BYTES) {
      structuredTruncated = true
      return
    }
    const target = stream === 'stdout' ? structuredStdoutChunks : structuredStderrChunks
    const remaining = MAX_BASH_STRUCTURED_STREAM_BYTES - structuredBytes
    if (size <= remaining) {
      target.push(text)
      structuredBytes += size
    } else {
      const sliced = sliceUtf8Start(text, remaining)
      if (sliced) {
        target.push(sliced)
        structuredBytes += Buffer.byteLength(sliced, 'utf8')
      }
      structuredTruncated = true
    }
  }

  const appendCapture = (text: string, size: number): void => {
    if (!onFullOutput) return
    if (captureBytes >= MAX_BASH_CAPTURE_BYTES) {
      captureCapped = true
      return
    }
    const remaining = MAX_BASH_CAPTURE_BYTES - captureBytes
    if (size <= remaining) {
      captureChunks.push(text)
      captureBytes += size
    } else {
      const sliced = sliceUtf8Start(text, remaining)
      if (sliced) {
        captureChunks.push(sliced)
        captureBytes += Buffer.byteLength(sliced, 'utf8')
      }
      captureCapped = true
    }
  }

  const append = (stream: 'stdout' | 'stderr', text: string) => {
    if (!text) return
    const size = Buffer.byteLength(text, 'utf8')
    totalBytes += size
    appendCapture(text, size)
    appendStructuredStream(stream, text, size)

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
    if (delta) emitToolOutputDelta(context, { stream, delta: redactSecrets(delta).text })
  }

  // Keep the original approval requirement even when cmd.exe cannot safely
  // execute the reviewed command with Git write access.
  const grant = context.executionGrant
  const gitSubcommandCount = analyzer?.analyzeGitAccess(command).subcommands.length ?? 0
  const stripWrite =
    operations.shell === 'cmd' &&
    grant?.gitWriteAccess &&
    !isCmdGitChain(command, gitSubcommandCount)
  const execOptions: BashExecOptions = {
    ...(stripWrite ? undefined : grant),
    timeoutMs,
    signal: context.signal,
    onStdout: (text) => append('stdout', text),
    onStderr: (text) => append('stderr', text)
  }
  const execResult = await operations.exec(command, context.cwd, execOptions)

  const durationMs = Math.max(0, Math.round(performance.now() - startedPerf))
  const isError = execResult.timedOut || execResult.exitCode !== 0
  let displayOutput: string
  let truncated: boolean
  let outputHandle: string | undefined
  let cleanedInlineOutput: string | undefined
  let sanitizedCaptureOutput: string | undefined

  if (!spilled) {
    // Late Guillotine: redact secret material before inline truncation.
    cleanedInlineOutput = redactSecrets(stripAnsi(fullOutput)).text
    const finalResult = truncateHeadTail(cleanedInlineOutput, MAX_BASH_OUTPUT_BYTES)
    truncated = finalResult.truncated
    displayOutput = finalResult.content || '(no output)'
  } else {
    truncated = true
    if (onFullOutput) {
      // Late Guillotine: redact secret material before CAS spill persistence.
      sanitizedCaptureOutput = redactSecrets(stripAnsi(captureChunks.join(''))).text
      try {
        const candidate = onFullOutput(sanitizedCaptureOutput, {
          command,
          isError,
          exitCode: execResult.exitCode
        })
        const trimmedHandle = candidate?.trim()
        if (trimmedHandle) outputHandle = trimmedHandle
      } catch {
        // Storage failures must not mask command stdout/stderr or exit status.
      }
    }
    const cleanedHead =
      sanitizedCaptureOutput !== undefined
        ? sliceUtf8Start(sanitizedCaptureOutput, headBudget)
        : redactSecrets(stripAnsi(headBuffer)).text
    const finalTail =
      sanitizedCaptureOutput !== undefined && !captureCapped
        ? sliceUtf8End(sanitizedCaptureOutput, tailBudget)
        : sliceUtf8End(redactSecrets(stripAnsi(tailBuffer)).text, tailBudget)
    const handleNotice = outputHandle
      ? captureCapped
        ? ` First ${Math.round(MAX_BASH_CAPTURE_BYTES / 1024)} KiB saved; use ${formatObservationHandleRef(outputHandle)} to inspect omitted sections.`
        : ` Full output saved; use ${formatObservationHandleRef(outputHandle)} to inspect omitted sections.`
      : ''
    const marker = `\n\n[Output truncated (${totalBytes.toLocaleString('en-US')} total bytes). Showing head and tail within ${Math.round(MAX_BASH_OUTPUT_BYTES / 1024)} KiB limit.${handleNotice}]\n\n`
    const markerBytes = Buffer.byteLength(marker, 'utf8')
    const safeHeadBudget = Math.max(0, Math.floor((MAX_BASH_OUTPUT_BYTES - markerBytes) * 0.25))
    const safeTailBudget = Math.max(0, MAX_BASH_OUTPUT_BYTES - markerBytes - safeHeadBudget)
    displayOutput = `${sliceUtf8Start(cleanedHead, safeHeadBudget)}${marker}${sliceUtf8End(finalTail, safeTailBudget)}`
  }
  const details: BashExecutionDetails = {
    exitCode: execResult.exitCode,
    timedOut: execResult.timedOut,
    truncated,
    totalBytes,
    durationMs
  }
  if (outputHandle !== undefined) details.outputHandle = outputHandle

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

  const reusableSingleStreamClean = !structuredTruncated
    ? !spilled
      ? cleanedInlineOutput
      : !captureCapped
        ? sanitizedCaptureOutput
        : undefined
    : undefined

  let structuredStdout: string
  let structuredStderr: string
  if (reusableSingleStreamClean !== undefined && structuredStderrChunks.length === 0) {
    structuredStdout = reusableSingleStreamClean
    structuredStderr = ''
  } else if (reusableSingleStreamClean !== undefined && structuredStdoutChunks.length === 0) {
    structuredStdout = ''
    structuredStderr = reusableSingleStreamClean
  } else {
    structuredStdout =
      structuredStdoutChunks.length === 0
        ? ''
        : redactSecrets(stripAnsi(structuredStdoutChunks.join(''))).text
    structuredStderr =
      structuredStderrChunks.length === 0
        ? ''
        : redactSecrets(stripAnsi(structuredStderrChunks.join(''))).text
  }
  const structuredContent: BashOutput = {
    exitCode: execResult.exitCode,
    timedOut: execResult.timedOut,
    stdout: structuredStdout,
    stderr: structuredStderr,
    truncated,
    structuredTruncated,
    totalBytes,
    durationMs
  }
  if (outputHandle !== undefined) structuredContent.outputHandle = outputHandle

  return {
    output: displayOutput,
    details,
    structuredContent
  }
}

function createBashTool(options: BashToolOptions = {}): AgentTool<BashInput, BashOutput> {
  const operations = options.operations ?? createBasicBashOperations()
  const analyzer = options.analyzer
  const onFullOutput = options.onFullOutput
  const defaultTimeoutMs =
    options.defaultTimeoutMs !== undefined && Number.isFinite(options.defaultTimeoutMs)
      ? Math.max(5_000, Math.min(Math.trunc(options.defaultTimeoutMs), 600_000))
      : DEFAULT_BASH_TIMEOUT_MS
  return defineAgentTool({
    name: 'Bash',
    description:
      operations.shell === 'cmd'
        ? "Run a foreground Windows cmd.exe command offline in the workspace. Use Windows syntax and explicit relative paths for workspace executables. Probe tools directly with commands like cargo --version because where.exe can miss sandboxed installations. Run git status and git diff as separate commands for read-only access to a regular workspace-root .git directory. Approved Git writes can update metadata while hooks stay protected. timeout is in milliseconds. Exit code is reported automatically; run verification commands directly without pipes or trailing '; echo'."
        : "Execute a foreground shell command starting in the project workspace. timeout is in milliseconds. Background tasks are not supported. Exit code is reported automatically; run verification commands directly without pipes or trailing '; echo'.",
    promptSnippet:
      operations.shell === 'cmd'
        ? 'Run Windows cmd.exe commands offline in Microsoft MXC. Use Windows syntax.'
        : 'Run foreground shell commands in the workspace directory with bounded output and timeout control.',
    promptGuidelines: [
      'Prefer Read, Edit, Write, Glob, and Grep over shell commands for file inspection and edits.',
      'Use Bash for builds, tests, git operations, and CLI tooling.',
      'Run Git write operations (such as git add or git commit) as standalone git commands rather than chaining arbitrary non-Git commands so the workspace sandbox can grant scoped repository access.',
      "Exit code is reported automatically; run verification commands directly without pipes or trailing '; echo'."
    ],
    isConcurrencySafe: ({ command }) => analyzer?.isReadOnly(command) ?? false,
    inputSchema: BashInputSchema,
    outputSchema: BashOutputSchema,
    codeMode: { namespace: 'tools', method: 'bash' },
    operation: ({ command }) => {
      if (!analyzer) {
        return { kind: 'command', intent: 'standard' }
      }
      const classified = analyzer.classifyIntent(command)
      const gitAccess = analyzer.analyzeGitAccess(command)
      const operation: Extract<ToolOperation, { kind: 'command' }> = {
        kind: 'command',
        intent: classified.intent
      }
      if (classified.requiresSandboxForAutoApproval) {
        operation.requiresSandboxForAutoApproval = true
      }
      if (classified.riskNotice) {
        operation.riskNotice = classified.riskNotice
      }
      if (operations.shell === 'cmd' && classified.intent === 'read_only') {
        const inspection = classifyCmdGitInspection(command)
        if (inspection) operation.gitInspection = inspection
      }
      if (gitAccess.writeScope !== 'none') {
        operation.gitWriteScope = gitAccess.writeScope
      }
      if (gitAccess.isRemote) {
        operation.gitRemote = true
      }
      return operation
    },
    execute({ command, timeout }, context) {
      return executeShell(
        operations,
        command,
        Math.min(timeout ?? defaultTimeoutMs, 600_000),
        context,
        onFullOutput,
        analyzer
      )
    }
  })
}

export {
  type BashCommandAnalyzer,
  type BashCommandClassification,
  type BashCommandIntent,
  type BashCommandIntentResult,
  type BashFullOutputHook,
  type BashFullOutputMeta,
  type BashGitAccessSummary,
  type BashNetworkDirection,
  type BashToolOptions,
  createBashTool,
  MAX_BASH_CAPTURE_BYTES,
  MAX_BASH_STRUCTURED_STREAM_BYTES
}
