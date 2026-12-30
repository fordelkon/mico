import type { JsonObject } from '@mico/ai-providers'
import type { BashCommandAnalyzer } from '@mico/coding-agent/primitives'
import * as z from 'zod'

/**
 * Optional shell analyzer accepted by verification helpers and Frontier Harness extensions.
 * Accepts any `@mico/coding-agent/primitives` `BashCommandAnalyzer` directly, plus optional
 * exact-AST `isVerificationSuite` / `hasMaskedExitCode` predicates when wired by a host with
 * `@mico/plugin-governance`.
 */
export interface VerificationShellAnalyzer extends BashCommandAnalyzer {
  readonly isVerificationSuite?: (command: string) => boolean
  readonly hasMaskedExitCode?: (command: string) => boolean
}

export const BashCommandInputSchema = z.object({
  command: z.string().min(1)
})

type ParsedShellListOp = '&&' | '||' | ';' | '\n'

interface ParsedShellWord {
  readonly value: string
  readonly hasQuotes: boolean
}

interface ParsedShellCommand {
  readonly words: readonly ParsedShellWord[]
}

interface ParsedShellPipeline {
  readonly commands: readonly ParsedShellCommand[]
}

interface ParsedShellProgram {
  readonly pipelines: readonly ParsedShellPipeline[]
  readonly listOperators: readonly ParsedShellListOp[]
}

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/
const VERIFY_SUITE_CMD_PATTERN =
  /\b(?:node\s+--test|(?:pnpm|npm|yarn|bun)\b[^\n;&|]*\b(?:test|lint|typecheck|check|build)\b|vitest|jest|pytest|mocha|ava|mypy|ruff|cargo\s+(?:test|check|clippy)|go\s+(?:test|vet|build)|tsc\b|eslint|oxlint|make\s+(?:test|check))\b/i

const NON_VERIFY_LEADING_CMDS = new Set([
  'echo',
  'printf',
  'true',
  'false',
  ':',
  'which',
  'type',
  'command',
  'cat',
  'head',
  'tail',
  'grep',
  'rg',
  'ls',
  'wc',
  'stat',
  'file'
])

const NOOP_VERIFY_FLAGS = new Set(['--version', '--help', '-v', '-V', '-h'])
const NODE_INLINE_EVAL_FLAGS = new Set(['-e', '--eval', '-p', '--print', '-c', '--check'])
const NODE_ALLOWED_FLAG_RE = /^(?:--[a-z0-9-]+(?:=\S+)?|-[a-df-oq-z]+)$/i
const NODE_TEST_FILE_RE = /^[^\s"']+\.(?:test|spec)\.[cm]?[jt]sx?$/i

/**
 * Quote-aware lightweight shell command splitter used when no AST-backed `shellAnalyzer`
 * is injected. Preserves single/double-quoted arguments (so patterns like `"a|b"` or
 * `'a || true'` are never mistaken for pipes or masked chains) and strips leading env
 * assignments before command heads.
 */
function parseVerificationShellProgram(source: string): ParsedShellProgram {
  const pipelines: ParsedShellPipeline[] = []
  const listOperators: ParsedShellListOp[] = []

  let currentPipeline: ParsedShellCommand[] = []
  let currentWords: ParsedShellWord[] = []
  let currentWord = ''
  let wordStarted = false
  let wordHasQuotes = false

  const flushWord = (): void => {
    if (!wordStarted) return
    currentWords.push({ value: currentWord, hasQuotes: wordHasQuotes })
    currentWord = ''
    wordStarted = false
    wordHasQuotes = false
  }

  const stripLeadingEnvWords = (words: readonly ParsedShellWord[]): readonly ParsedShellWord[] => {
    let start = 0
    while (start < words.length && ENV_ASSIGNMENT_RE.test(words[start].value)) {
      start += 1
    }
    return start > 0 ? words.slice(start) : words
  }

  const flushCommand = (): void => {
    flushWord()
    if (currentWords.length === 0) return
    const stripped = stripLeadingEnvWords(currentWords)
    currentWords = []
    if (stripped.length > 0) {
      currentPipeline.push({ words: stripped })
    }
  }

  const flushPipeline = (operator?: ParsedShellListOp): void => {
    flushCommand()
    if (currentPipeline.length > 0) {
      pipelines.push({ commands: currentPipeline })
      currentPipeline = []
      if (operator !== undefined) {
        listOperators.push(operator)
      }
    }
  }

  let quote: "'" | '"' | null = null
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]

    if (quote === "'") {
      if (ch === "'") {
        quote = null
      } else {
        currentWord += ch
      }
      continue
    }

    if (quote === '"') {
      if (ch === '\\' && i + 1 < source.length) {
        currentWord += source[i + 1]
        i += 1
        continue
      }
      if (ch === '"') {
        quote = null
      } else {
        currentWord += ch
      }
      continue
    }

    // Outside quotes.
    if (ch === '\\' && i + 1 < source.length) {
      wordStarted = true
      currentWord += source[i + 1]
      i += 1
      continue
    }

    if (ch === "'" || ch === '"') {
      quote = ch
      wordStarted = true
      wordHasQuotes = true
      continue
    }

    if (ch === '#' && !wordStarted) {
      while (i + 1 < source.length && source[i + 1] !== '\n') {
        i += 1
      }
      continue
    }

    if (ch === '\n' || ch === ';') {
      flushPipeline(ch)
      continue
    }

    if (ch === '&' && source[i + 1] === '&') {
      flushPipeline('&&')
      i += 1
      continue
    }

    if (ch === '|' && source[i + 1] === '|') {
      flushPipeline('||')
      i += 1
      continue
    }

    if (ch === '|') {
      flushCommand()
      if (source[i + 1] === '&') i += 1
      continue
    }

    if (ch === ' ' || ch === '\t' || ch === '\r') {
      flushWord()
      continue
    }

    wordStarted = true
    currentWord += ch
  }

  flushPipeline()
  return { pipelines, listOperators }
}

function isDirectNodeTestCommand(words: readonly ParsedShellWord[]): boolean {
  if (words.length < 2) return false
  for (let i = 1; i < words.length; i += 1) {
    const word = words[i]
    if (!word.hasQuotes) {
      const val = word.value
      const eqIdx = val.indexOf('=')
      const flagName = eqIdx >= 0 ? val.slice(0, eqIdx) : val
      if (NODE_INLINE_EVAL_FLAGS.has(flagName)) return false
      if (val.startsWith('-') && !val.startsWith('--') && /[epc]/i.test(val.slice(1))) {
        return false
      }
    }
  }
  for (let i = 1; i < words.length - 1; i += 1) {
    const word = words[i]
    if (word.hasQuotes || !NODE_ALLOWED_FLAG_RE.test(word.value)) return false
  }
  const target = words[words.length - 1]
  return Boolean(target && NODE_TEST_FILE_RE.test(target.value))
}

function hasNoopOrVersionProbe(program: ParsedShellProgram): boolean {
  for (const pipeline of program.pipelines) {
    for (const cmd of pipeline.commands) {
      if (cmd.words.some((word) => !word.hasQuotes && NOOP_VERIFY_FLAGS.has(word.value))) {
        return true
      }
      if (
        cmd.words.length === 2 &&
        !cmd.words[0].hasQuotes &&
        !cmd.words[1].hasQuotes &&
        (cmd.words[0].value.toLowerCase() === 'git' || cmd.words[0].value.toLowerCase() === 'go') &&
        cmd.words[1].value.toLowerCase() === 'version'
      ) {
        return true
      }
    }
  }
  return false
}

function standaloneHasMaskedExitCode(command: string): boolean {
  const program = parseVerificationShellProgram(command)
  let hasPipefail = false
  let hasUnmaskedPipe = false

  for (let pIndex = 0; pIndex < program.pipelines.length; pIndex += 1) {
    const pipeline = program.pipelines[pIndex]
    if (!pipeline) continue

    for (const cmd of pipeline.commands) {
      const head = cmd.words[0]
      if (head && !head.hasQuotes && head.value === 'set') {
        const args = cmd.words.slice(1)
        for (let i = 0; i < args.length; i += 1) {
          const val = args[i].value
          if (val === '+e' || /^\+[A-Za-z]*e/.test(val)) return true
          if (val === '+o' && args[i + 1]?.value === 'errexit') return true
          if (val === '+o' && args[i + 1]?.value === 'pipefail') {
            hasPipefail = false
          }
          if ((val === '-o' || /^-[A-Za-z]*o$/.test(val)) && args[i + 1]?.value === 'pipefail') {
            hasPipefail = true
          }
        }
      }
    }

    if (pipeline.commands.length > 1 && !hasPipefail) {
      hasUnmaskedPipe = true
    }

    if (pIndex > 0) {
      const op = program.listOperators[pIndex - 1]
      if (op === '||' || op === ';' || op === '\n') {
        const firstCmd = pipeline.commands[0]
        const head = firstCmd?.words[0]
        if (head && !head.hasQuotes) {
          const v = head.value
          if (v === 'true' || v === ':' || v === 'echo' || v === 'printf') return true
          if (
            v === 'exit' &&
            (firstCmd.words.length === 1 ||
              (firstCmd.words.length === 2 &&
                !firstCmd.words[1].hasQuotes &&
                firstCmd.words[1].value === '0'))
          ) {
            return true
          }
        }
      }
    }
  }

  return hasUnmaskedPipe
}

function standaloneIsVerificationSuiteCommand(program: ParsedShellProgram): boolean {
  for (const pipeline of program.pipelines) {
    for (const cmd of pipeline.commands) {
      if (cmd.words.length === 0) continue
      const head = cmd.words[0]
      if (head.hasQuotes) continue
      const leadLower = head.value.toLowerCase()
      if (!leadLower || leadLower.startsWith('#') || NON_VERIFY_LEADING_CMDS.has(leadLower)) {
        continue
      }
      if (cmd.words.some((word) => !word.hasQuotes && NOOP_VERIFY_FLAGS.has(word.value))) {
        continue
      }
      const unquotedSegment = cmd.words
        .map((word) => (word.hasQuotes ? ' ' : word.value))
        .join(' ')
        .trim()
      if (VERIFY_SUITE_CMD_PATTERN.test(unquotedSegment)) {
        return true
      }
      if (leadLower === 'node' && isDirectNodeTestCommand(cmd.words)) {
        return true
      }
    }
  }
  return false
}

/**
 * Checks whether a shell command is statically read-only via the injected `analyzer`.
 * Defaults conservatively to `false` when no `analyzer` is supplied so callers never fail open.
 */
export function isReadOnlyVerificationCommand(
  command: string,
  analyzer?: VerificationShellAnalyzer
): boolean {
  return analyzer?.isReadOnly(command) ?? false
}

/**
 * Checks whether a shell command masks exit codes via unguarded pipes (`|` without pipefail),
 * `set +e` / `set +o errexit`, or explicit success swallowing (`|| true`, `; true`, `|| :`,
 * `; :`, `|| echo`, `; echo`, `; exit 0`, etc.).
 */
export function hasMaskedExitCode(command: string, analyzer?: VerificationShellAnalyzer): boolean {
  if (analyzer?.hasMaskedExitCode) {
    return analyzer.hasMaskedExitCode(command)
  }
  return standaloneHasMaskedExitCode(command)
}

/**
 * Checks whether a shell command runs an actual verification suite rather than a no-op
 * (`--version`, `-v`, `--help`, `-h`) or quoted text (`echo "pnpm test"`, `printf "node --test"`).
 */
export function isVerificationSuiteCommand(
  command: string,
  analyzer?: VerificationShellAnalyzer
): boolean {
  if (analyzer?.isVerificationSuite) {
    return analyzer.isVerificationSuite(command)
  }
  const program = parseVerificationShellProgram(command)
  if (standaloneIsVerificationSuiteCommand(program)) {
    return true
  }
  if (analyzer) {
    const classified = analyzer.classifyIntent(command)
    if (
      classified.intent === 'workspace_verify' &&
      !classified.requiresSandboxForAutoApproval &&
      !hasNoopOrVersionProbe(program)
    ) {
      return true
    }
  }
  return false
}

/** A successful command can clear pending edits only if its exit status is meaningful. */
export function isVerificationInput(
  input: JsonObject,
  analyzer?: VerificationShellAnalyzer
): boolean {
  const parsed = BashCommandInputSchema.safeParse(input)
  if (!parsed.success) return false
  return (
    isVerificationSuiteCommand(parsed.data.command, analyzer) &&
    !hasMaskedExitCode(parsed.data.command, analyzer)
  )
}
