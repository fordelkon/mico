import * as z from 'zod'

import {
  DEFAULT_BASH_TIMEOUT_MS,
  defineAgentTool,
  emitToolOutputDelta,
  MAX_BASH_OUTPUT_BYTES,
  ToolExecutionFailureError,
  type AgentTool,
  type BashCommandClassification,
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

const MAX_BASH_CAPTURE_BYTES = 512 * 1024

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

const DANGEROUS_ENV_ASSIGNMENT_RE =
  /(?:^|[;&|\n\r])\s*(?:(?:export|env|declare(?:\s+-[A-Za-z]+)*|typeset(?:\s+-[A-Za-z]+)*)\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)*?(GIT_SSH_COMMAND|GIT_SSH|GIT_EXTERNAL_DIFF|GIT_ASKPASS|SSH_ASKPASS|GIT_EXEC_PATH|GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_[A-Za-z0-9_]+|GIT_CONFIG_VALUE_[A-Za-z0-9_]+|ELECTRON_RUN_AS_NODE|(?:NPM_CONFIG|npm_config)_[A-Za-z0-9_]+|PERL5OPT|RUBYOPT|PAGER|GIT_PAGER|MANPAGER|LESSOPEN|LESSCLOSE|NODE_OPTIONS|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_INSERT_LIBRARIES|DYLD_FRAMEWORK_PATH|BASH_ENV|ENV|PROMPT_COMMAND|PYTHONPATH|PYTHONSTARTUP)=/

const NETWORK_PIPE_EXEC_RE =
  /\b(?:curl|wget|fetch|aria2c)\b[^\n|;]*\|\s*(?:sudo\s+|env\s+)*(?:sh|bash|zsh|dash|ksh|node|deno|bun|python|python3|perl|ruby|osascript)\b/i

const NETWORK_SUBST_EXEC_RE =
  /\b(?:sh|bash|zsh|dash|eval|source|node|python|python3|perl|ruby)\b[^\n;]*(?:\$\(|<\(|`)\s*(?:curl|wget|fetch)\b/i

const ENCODED_PIPE_EXEC_RE =
  /\b(?:base64\s+(?:-d|-D|--decode)|openssl\s+enc\s+[^\n|]*-d)\b[^\n|;]*\|\s*(?:sudo\s+|env\s+)*(?:sh|bash|zsh|dash|eval|node|python|python3|perl|ruby)\b/i

const DESTRUCTIVE_GIT_RE =
  /\bgit\s+(?:push\b[^\n;&|]*(?:--force(?:-with-lease)?|-f\b)|reset\s+--hard\b|clean\s+-[^\n;&|]*f|checkout\s+--\s+\.)/i

const RM_COMMAND_WRAPPERS = new Set(['sudo', 'env', 'command', 'nohup', 'nice'])

const WORKSPACE_VERIFY_UNSAFE_SYNTAX_RE = /&&|\|\||[;&|`<>]|\$\(|[\r\n]/

const WORKSPACE_VERIFY_RE =
  /^(?:pnpm(?:\s+(?:--filter\s+\S+|-F\s+\S+|--dir\s+\S+|-C\s+\S+|--workspace-root|-w))*\s+(?:(?:run\s+)?(?:test|lint|typecheck|check|build)\b|exec\s+(?:vitest|jest|tsc|oxlint|eslint|biome)\b)|(?:npm|yarn|bun)\s+(?:run\s+)?(?:test|lint|typecheck|check|build)\b|(?:npx|bunx)\s+(?:vitest|jest|tsc|oxlint|eslint|biome)\b|node\s+--test\b|vitest\b|jest\b|pytest\b|cargo\s+(?:test|check|clippy)\b|go\s+(?:test|vet)\b|tsc\b|oxlint\b|eslint\b)/i

const SENSITIVE_READ_BASENAMES = new Set([
  '.env',
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  '.netrc',
  '.pypirc',
  'providers.db',
  'providers.db-wal',
  'providers.db-shm',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'credentials'
])
const SENSITIVE_READ_SEGMENTS = new Set(['.ssh', '.aws', '.gnupg', '.kube'])
const SENSITIVE_SYSTEM_PATHS_RE =
  /^\/(?:private\/)?etc\/(?:passwd|shadow|master\.passwd|sudoers)(?:$|\/)|^\/proc(?:$|\/)/i

function stripSimpleQuotes(token: string): string {
  if (
    token.length >= 2 &&
    ((token.startsWith('"') && token.endsWith('"')) ||
      (token.startsWith("'") && token.endsWith("'")))
  ) {
    return token.slice(1, -1)
  }
  return token
}

function isHighBlastRadiusRmTarget(rawTarget: string): boolean {
  const target = stripSimpleQuotes(rawTarget)
  if (!target) return false
  if (
    target === '/' ||
    target === '/*' ||
    target === '*' ||
    target === './*' ||
    target === '.' ||
    target === './' ||
    target === '..' ||
    target.startsWith('../') ||
    target === '~' ||
    target.startsWith('~/') ||
    target === '$HOME' ||
    target === '${HOME}' ||
    target.startsWith('$HOME/') ||
    target.startsWith('${HOME}/')
  ) {
    return true
  }
  const normalized = target.replace(/\/+$/, '')
  return normalized === '.git' || normalized === './.git' || normalized.endsWith('/.git')
}

function isDestructiveRmCommand(command: string): boolean {
  const segments = command.split(/&&|\|\||[;|&(\n\r`]/)
  for (const segment of segments) {
    const tokens = segment.trim().split(/\s+/).filter(Boolean)
    let index = 0
    while (index < tokens.length) {
      const token = tokens[index]
      if (RM_COMMAND_WRAPPERS.has(token) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
        index += 1
        continue
      }
      break
    }
    const program = tokens[index]
    if (!program) continue
    const baseProgram = program.includes('/')
      ? program.slice(program.lastIndexOf('/') + 1)
      : program
    if (baseProgram !== 'rm') continue

    let hasRecursive = false
    let hasForce = false
    let endOfOptions = false
    const targets: string[] = []

    for (let cursor = index + 1; cursor < tokens.length; cursor += 1) {
      const token = tokens[cursor]
      if (!endOfOptions && token === '--') {
        endOfOptions = true
        continue
      }
      if (!endOfOptions && token.startsWith('-')) {
        if (token === '--recursive') {
          hasRecursive = true
        } else if (token === '--force') {
          hasForce = true
        } else if (/^-[A-Za-z]+$/.test(token)) {
          if (/[rR]/.test(token)) hasRecursive = true
          if (token.includes('f')) hasForce = true
        }
        continue
      }
      targets.push(token)
    }

    if (hasRecursive && hasForce && targets.some(isHighBlastRadiusRmTarget)) {
      return true
    }
  }
  return false
}

function targetsSensitiveReadPath(token: string): boolean {
  if (!token) return false
  // Check git revspecs such as `HEAD:.env` as well as direct file path operands.
  const candidates = token.includes(':') ? [token, ...token.split(':').filter(Boolean)] : [token]
  for (const candidate of candidates) {
    if (candidate.startsWith('~')) return true
    if (SENSITIVE_SYSTEM_PATHS_RE.test(candidate)) return true
    const parts = candidate.split(/[\\/]/).filter(Boolean)
    for (const rawPart of parts) {
      if (rawPart === '..') return true
      const part = rawPart.replace(/[. ]+$/u, '').toLowerCase()
      if (SENSITIVE_READ_SEGMENTS.has(part)) return true
    }
    const last = parts.at(-1)
    if (last !== undefined) {
      const base = last.replace(/[. ]+$/u, '').toLowerCase()
      if (
        SENSITIVE_READ_BASENAMES.has(base) ||
        base.startsWith('.env.') ||
        base.startsWith('.yarnrc.')
      ) {
        return true
      }
    }
  }
  return false
}

/**
 * Zero-token deterministic command intent & composition classifier inspired by `nah`.
 * Detects piped network/encoded execution, environment-variable binary hijacking,
 * and high-blast-radius git/filesystem mutations without extra model calls.
 */
function classifyBashCommandIntent(command: string): BashCommandClassification {
  const trimmed = command.trim()
  if (!trimmed) return { intent: 'read_only' }

  if (NETWORK_PIPE_EXEC_RE.test(trimmed) || NETWORK_SUBST_EXEC_RE.test(trimmed)) {
    return {
      intent: 'dangerous',
      matchedRule: 'network_pipe_exec',
      riskNotice:
        'Pipes or substitutes remote network content directly into an interpreter (remote code execution vector).'
    }
  }

  if (ENCODED_PIPE_EXEC_RE.test(trimmed)) {
    return {
      intent: 'dangerous',
      matchedRule: 'encoded_pipe_exec',
      riskNotice:
        'Pipes base64-decoded content directly into an interpreter (obfuscated execution vector).'
    }
  }

  const envMatch = DANGEROUS_ENV_ASSIGNMENT_RE.exec(trimmed)
  if (envMatch) {
    return {
      intent: 'dangerous',
      matchedRule: 'env_binary_hijack',
      riskNotice: `Overrides execution-hijacking environment variable ${envMatch[1]} before running a command.`
    }
  }

  if (isDestructiveRmCommand(trimmed)) {
    return {
      intent: 'dangerous',
      matchedRule: 'destructive_fs_delete',
      riskNotice:
        'Performs a recursive forced deletion targeting root, home, wildcard, repository metadata, or parent traversal paths.'
    }
  }

  if (DESTRUCTIVE_GIT_RE.test(trimmed)) {
    return {
      intent: 'dangerous',
      matchedRule: 'destructive_git_history',
      riskNotice:
        'Discards uncommitted work or rewrites remote Git history (force-push / hard-reset / clean).'
    }
  }

  if (isReadOnlyBashCommand(trimmed)) {
    return { intent: 'read_only' }
  }

  if (!WORKSPACE_VERIFY_UNSAFE_SYNTAX_RE.test(trimmed) && WORKSPACE_VERIFY_RE.test(trimmed)) {
    return { intent: 'workspace_verify' }
  }

  return { intent: 'standard' }
}

/** Only parallelize simple, recognized commands without env-var hijacks or shell expansions. */
function isReadOnlyBashCommand(command: string): boolean {
  // Shell expansion, quoting, or leading VAR=value assignments can hide execution hooks.
  if (/[<>&$`()"'\\%^=]/.test(command.replaceAll('&&', ''))) return false
  if (/\s--(?:output|pre|ext-diff|textconv)/.test(command)) return false
  const segments = command.split(/&&|\|\||[;|\n]/)
  return segments.every((segment) => {
    const tokens = segment.trim().split(/\s+/).filter(Boolean)
    const program = tokens[0]
    if (!program || program.includes('=')) return false
    if (tokens.slice(1).some(targetsSensitiveReadPath)) return false
    if (BASH_SEARCH_SEGMENTS.has(program)) return true
    if (BASH_READ_SEGMENTS.has(program)) return true
    if (BASH_LIST_SEGMENTS.has(program)) return true
    if (BASH_NEUTRAL_SEGMENTS.has(program)) return true
    if (program === 'git') {
      if (tokens.includes('-c') || tokens.some((tok) => tok.startsWith('--config-env'))) {
        return false
      }
      const subcommand = tokens[1]
      return subcommand !== undefined && BASH_GIT_READ_SUBCOMMANDS.has(subcommand)
    }
    return false
  })
}

async function executeShell(
  operations: BashOperations,
  command: string,
  timeoutMs: number,
  context: ToolExecutionContext,
  onFullOutput?: BashFullOutputHook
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
  const isError = execResult.timedOut || execResult.exitCode !== 0
  let displayOutput: string
  let truncated: boolean
  let outputHandle: string | undefined

  if (!spilled) {
    const cleaned = stripAnsi(fullOutput)
    const finalResult = truncateHeadTail(cleaned, MAX_BASH_OUTPUT_BYTES)
    truncated = finalResult.truncated
    displayOutput = finalResult.content || '(no output)'
  } else {
    truncated = true
    if (onFullOutput) {
      try {
        const candidate = onFullOutput(stripAnsi(captureChunks.join('')), {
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
    const finalTail = stripAnsi(sliceUtf8End(tailBuffer, tailBudget))
    const cleanedHead = stripAnsi(headBuffer)
    const handleNotice = outputHandle
      ? captureCapped
        ? ` First ${Math.round(MAX_BASH_CAPTURE_BYTES / 1024)} KiB saved; use ReadToolResult handle=${outputHandle} to inspect omitted sections.`
        : ` Full output saved; use ReadToolResult handle=${outputHandle} to inspect omitted sections.`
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

  return {
    output: displayOutput,
    details
  }
}

function createBashTool(options: BashToolOptions = {}): AgentTool<BashInput> {
  const operations = options.operations ?? createLocalBashOperations()
  const onFullOutput = options.onFullOutput
  const defaultTimeoutMs =
    options.defaultTimeoutMs !== undefined && Number.isFinite(options.defaultTimeoutMs)
      ? Math.max(5_000, Math.min(Math.trunc(options.defaultTimeoutMs), 600_000))
      : DEFAULT_BASH_TIMEOUT_MS
  return defineAgentTool({
    name: 'Bash',
    description:
      'Execute a foreground shell command starting in the project workspace. timeout is in milliseconds. Background tasks are not supported.',
    promptSnippet:
      'Run foreground shell commands in the workspace directory with bounded output and timeout control.',
    promptGuidelines: [
      'Prefer Read, Edit, Write, Glob, and Grep over shell commands for file inspection and edits.',
      'Use Bash for builds, tests, git operations, and CLI tooling.'
    ],
    isConcurrencySafe: ({ command }) => isReadOnlyBashCommand(command),
    inputSchema: BashInputSchema,
    operation: ({ command }) => {
      const classified = classifyBashCommandIntent(command)
      return classified.riskNotice
        ? { kind: 'command', intent: classified.intent, riskNotice: classified.riskNotice }
        : { kind: 'command', intent: classified.intent }
    },
    execute({ command, timeout }, context) {
      return executeShell(
        operations,
        command,
        Math.min(timeout ?? defaultTimeoutMs, 600_000),
        context,
        onFullOutput
      )
    }
  })
}

export {
  classifyBashCommandIntent,
  createBashTool,
  isReadOnlyBashCommand,
  MAX_BASH_CAPTURE_BYTES,
  type BashFullOutputHook,
  type BashFullOutputMeta,
  type BashToolOptions
}
