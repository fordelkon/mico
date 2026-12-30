import { basename } from 'node:path'

import type {
  CanonicalApprovalCommandKey,
  PrecomputedShellCommandFacts
} from '@mico/coding-agent/primitives'
import { INTERPRETER_PROGRAMS, normalizeProgramName, SHELL_C_INTERPRETERS } from './command-catalog'
import { detectDangerousProgram } from './danger-analyzer'
import {
  analyzeGitProgram,
  EMPTY_GIT_ANALYSIS,
  preprocessSafeLiteralHeredocs,
  replaceSafeHeredocCatsInWord,
  type HeredocPreprocessResult
} from './git-analyzer'
import { classifyVerification } from './intent-classifier'
import { extractNetworkDirectionFromProgram } from './network-direction'
import { parseShellProgram, unwrapSimpleCommand } from './parser'
import { isReadOnlyProgram, isZeroLocalReadProgram } from './read-analyzer'
import {
  isDestructiveBashProgram,
  isHarmlessRedirection,
  isSafeEnvAssignment
} from './safe-constructs'
import type {
  BashCommandIntentResult,
  BashNetworkDirection,
  GitCommandAnalysis,
  ShellProgram
} from './types'

const MAX_ANALYZED_SHELL_CACHE_ENTRIES = 512
const MAX_CACHEABLE_COMMAND_CHARS = 16_384
const LITERAL_HEREDOC_TOKEN_PLACEHOLDER = '__mico_literal_heredoc__'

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

const NOOP_VERIFY_FLAGS = new Set(['--version', '--help', '-v', '-h'])
const NODE_INLINE_EVAL_FLAGS = new Set(['-e', '--eval', '-p', '--print', '-c', '--check'])
const NODE_ALLOWED_FLAG_RE = /^(?:--[a-z0-9-]+(?:=\S+)?|-[a-df-oq-z]+)$/i
const NODE_TEST_FILE_RE = /^[^\s"']+\.(?:test|spec)\.[cm]?[jt]sx?$/i

type AnalyzedShellCommand = PrecomputedShellCommandFacts & {
  readonly program: ShellProgram
  readonly intentResult: BashCommandIntentResult
  readonly gitAccess: GitCommandAnalysis
}

type ShellAnalysisCacheStats = {
  readonly hits: number
  readonly misses: number
  readonly parses: number
  readonly size: number
}

const analyzedShellCache = new Map<string, AnalyzedShellCommand>()
let cacheHits = 0
let cacheMisses = 0
let totalParses = 0

const EMPTY_PROGRAM: ShellProgram = {
  pipelines: [],
  listOperators: [],
  hasControlFlowOrUnparsed: false,
  hasBackground: false,
  hasTrailingOperator: false
}

const EMPTY_INTENT_RESULT: BashCommandIntentResult = { intent: 'read_only' }

function normalizeRootProgram(token: string): string {
  return basename(token)
    .replace(/\.exe$/i, '')
    .toLowerCase()
}

/**
 * Formats an argv token into a shell-safe literal without unintended expansion.
 * Tokens containing both single quotes and `$` or backticks use POSIX single-quote
 * concatenation (`'...'\\''...'`) so both the shell lexer and durable grant tokenizers
 * round-trip the literal byte-for-byte without triggering `$VAR` expansion.
 */
function formatBashGrantToken(token: string): string {
  if (!/[\s"'\\|&;()<>$`]/.test(token)) return token
  if (!token.includes("'")) return `'${token}'`
  if (!token.includes('$') && !token.includes('`')) {
    return `"${token.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
  }
  return `'${token.replaceAll("'", "'\\''")}'`
}

function containsHeredocOperator(source: string): boolean {
  let pos = source.indexOf('<<')
  while (pos >= 0) {
    const prev = pos > 0 ? source[pos - 1] : ''
    const next = pos + 2 < source.length ? source[pos + 2] : ''
    if (prev !== '<' && next !== '<') return true
    pos = source.indexOf('<<', pos + 2)
  }
  return false
}

function hasInterpreterStage(program: ShellProgram): boolean {
  for (const pipeline of program.pipelines) {
    for (const cmd of pipeline.commands) {
      const unwrapped = unwrapSimpleCommand(cmd)
      if (INTERPRETER_PROGRAMS.has(unwrapped.program)) return true
    }
  }
  return false
}

function extractStrictSimpleTokensFromProgram(
  program: ShellProgram,
  isDestructive: boolean
): readonly string[] | null {
  if (
    isDestructive ||
    program.hasControlFlowOrUnparsed ||
    program.hasBackground ||
    program.hasTrailingOperator ||
    program.listOperators.length > 0 ||
    program.pipelines.length !== 1
  ) {
    return null
  }
  const pipeline = program.pipelines[0]
  if (!pipeline || pipeline.negated || pipeline.background || pipeline.commands.length !== 1) {
    return null
  }
  const cmd = pipeline.commands[0]
  if (!cmd || cmd.words.length === 0 || cmd.substitutions.length > 0) {
    return null
  }
  if (cmd.assignments.some((assignment) => !isSafeEnvAssignment(assignment))) {
    return null
  }
  if (cmd.redirections.some((redir) => !isHarmlessRedirection(redir))) {
    return null
  }
  if (cmd.words.some((word) => word.hasExpansion || word.substitutions.length > 0)) {
    return null
  }
  return cmd.words.map((word) => word.value)
}

function extractGitHeredocSimpleTokensFromProgram(
  program: ShellProgram,
  gitAccess: GitCommandAnalysis,
  isDestructive: boolean
): readonly string[] | null {
  if (
    isDestructive ||
    !gitAccess.isPureGitCommand ||
    gitAccess.writeScope !== 'metadata' ||
    gitAccess.isRemote
  ) {
    return null
  }
  if (
    program.hasControlFlowOrUnparsed ||
    program.hasBackground ||
    program.hasTrailingOperator ||
    program.listOperators.length > 0 ||
    program.pipelines.length !== 1
  ) {
    return null
  }
  const pipeline = program.pipelines[0]
  if (!pipeline || pipeline.negated || pipeline.background || pipeline.commands.length !== 1) {
    return null
  }
  const cmd = pipeline.commands[0]
  if (!cmd || cmd.words.length < 2) return null
  if (cmd.assignments.some((assignment) => !isSafeEnvAssignment(assignment))) {
    return null
  }
  if (cmd.redirections.some((redir) => !isHarmlessRedirection(redir))) {
    return null
  }
  const head = cmd.words[0]
  if (
    head.hasExpansion ||
    head.substitutions.length > 0 ||
    normalizeRootProgram(head.value) !== 'git'
  ) {
    return null
  }

  const tokens: string[] = []
  let replacedCount = 0
  for (const word of cmd.words) {
    if (!word.hasExpansion && word.substitutions.length === 0) {
      tokens.push(word.value)
      continue
    }
    const replaced = replaceSafeHeredocCatsInWord(word, LITERAL_HEREDOC_TOKEN_PLACEHOLDER)
    if (replaced === null) return null
    tokens.push(replaced)
    replacedCount += 1
  }
  return replacedCount > 0 ? tokens : null
}

function isPureUnadornedSingleCommand(program: ShellProgram): boolean {
  if (program.pipelines.length !== 1) return false
  const cmd = program.pipelines[0]?.commands[0]
  return Boolean(cmd && cmd.assignments.length === 0 && cmd.redirections.length === 0)
}

/**
 * Codex-inspired wrapper-normalized approval & classifier cache key:
 * - Unwraps `bash -c "<plain-cmd>"` / `/bin/bash -lc "<plain-cmd>"` to the inner simple argv
 *   when the inner script is a single plain non-destructive command without env/redirections.
 * - Preserves `{ kind: 'script', shellMode, script }` for compound shell scripts while still
 *   normalizing `/bin/bash` vs `bash` wrapper binary paths.
 */
function deriveCanonicalApprovalKey(
  program: ShellProgram,
  trimmed: string,
  strictSimpleTokens: readonly string[] | null,
  depth = 0
): CanonicalApprovalCommandKey {
  if (
    strictSimpleTokens &&
    strictSimpleTokens.length > 0 &&
    isPureUnadornedSingleCommand(program)
  ) {
    const prog = normalizeProgramName(strictSimpleTokens[0])
    if (
      depth < 2 &&
      strictSimpleTokens.length === 3 &&
      SHELL_C_INTERPRETERS.has(prog) &&
      (strictSimpleTokens[1] === '-c' || strictSimpleTokens[1] === '-lc')
    ) {
      const innerScript = strictSimpleTokens[2].trim()
      if (innerScript) {
        const inner = analyzeShellCommandInternal(innerScript, depth + 1)
        if (
          inner.strictSimpleTokens &&
          inner.strictSimpleTokens.length > 0 &&
          isPureUnadornedSingleCommand(inner.program)
        ) {
          return {
            kind: 'argv',
            executable: normalizeProgramName(inner.strictSimpleTokens[0]),
            argv: inner.strictSimpleTokens
          }
        }
      }
      return {
        kind: 'script',
        shellMode: strictSimpleTokens[1],
        script: innerScript
      }
    }
    return {
      kind: 'argv',
      executable: prog,
      argv: strictSimpleTokens
    }
  }
  return {
    kind: 'script',
    shellMode: '',
    script: trimmed
  }
}

function detectMaskedExitCodeFromProgram(program: ShellProgram): boolean {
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

function isDirectNodeTestCommand(
  words: readonly ShellProgram['pipelines'][number]['commands'][number]['words'][number][]
): boolean {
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

function detectVerificationSuiteFromProgram(program: ShellProgram): boolean {
  for (const pipeline of program.pipelines) {
    for (const cmd of pipeline.commands) {
      if (cmd.words.length === 0) continue
      const head = cmd.words[0]
      if (head.hasQuotes) continue
      const leadLower = head.value.toLowerCase()
      if (!leadLower || leadLower.startsWith('#') || NON_VERIFY_LEADING_CMDS.has(leadLower)) {
        continue
      }
      if (cmd.words.some((w) => !w.hasQuotes && NOOP_VERIFY_FLAGS.has(w.value))) {
        continue
      }
      const unquotedSegment = cmd.words
        .map((w) => (w.hasQuotes ? ' ' : w.value))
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

function buildEmptyAnalysis(raw: string): AnalyzedShellCommand {
  return {
    raw,
    trimmed: '',
    program: EMPTY_PROGRAM,
    intentResult: EMPTY_INTENT_RESULT,
    isReadOnly: false,
    isDestructive: false,
    isZeroLocalRead: true,
    hasMaskedExitCode: false,
    isVerificationSuite: false,
    gitAccess: EMPTY_GIT_ANALYSIS,
    networkDirection: 'none',
    simpleTokens: null,
    strictSimpleTokens: null,
    normalizedGrantPrefix: null,
    canonicalApprovalKey: { kind: 'script', shellMode: '', script: '' },
    gitSubcommands: EMPTY_GIT_ANALYSIS.subcommands,
    isPureGitCommand: false,
    gitHasPathOverride: false
  }
}

function analyzeShellCommandInternal(command: string, wrapperDepth: number): AnalyzedShellCommand {
  const cacheable = command.length <= MAX_CACHEABLE_COMMAND_CHARS
  if (cacheable) {
    const existing = analyzedShellCache.get(command)
    if (existing !== undefined) {
      cacheHits += 1
      analyzedShellCache.delete(command)
      analyzedShellCache.set(command, existing)
      return existing
    }
  }

  cacheMisses += 1
  const trimmed = command.trim()
  if (!trimmed) {
    const empty = buildEmptyAnalysis(command)
    if (cacheable) storeAnalyzedCommand(command, empty)
    return empty
  }

  let preprocessed: HeredocPreprocessResult
  if (containsHeredocOperator(trimmed)) {
    preprocessed = preprocessSafeLiteralHeredocs(trimmed)
  } else {
    preprocessed = { ok: true, normalized: trimmed, heredocSentinel: '' }
  }

  totalParses += 1
  const program = parseShellProgram(preprocessed.ok ? preprocessed.normalized : trimmed)

  const parseNestedProgram = (nested: string): ShellProgram =>
    analyzeShellCommandInternal(nested, 0).program

  let rawDangerous: BashCommandIntentResult | undefined
  if (preprocessed.ok && preprocessed.normalized !== trimmed && hasInterpreterStage(program)) {
    totalParses += 1
    rawDangerous = detectDangerousProgram(parseShellProgram(trimmed), 0, parseNestedProgram)
  }

  const dangerous = rawDangerous ?? detectDangerousProgram(program, 0, parseNestedProgram)
  const isReadOnly = dangerous === undefined && isReadOnlyProgram(program)
  const intentResult: BashCommandIntentResult =
    dangerous ??
    (isReadOnly
      ? { intent: 'read_only' }
      : (classifyVerification(program, trimmed) ?? { intent: 'standard' }))

  const gitAccess = analyzeGitProgram(program, preprocessed, dangerous)
  const networkDirection = extractNetworkDirectionFromProgram(program, parseNestedProgram)
  const isZeroLocalRead = isZeroLocalReadProgram(program)
  const isDestructive = isDestructiveBashProgram(program)
  const strictSimpleTokens = extractStrictSimpleTokensFromProgram(program, isDestructive)
  const simpleTokens =
    strictSimpleTokens ??
    extractGitHeredocSimpleTokensFromProgram(program, gitAccess, isDestructive)
  const normalizedGrantPrefix =
    simpleTokens && simpleTokens.length > 0
      ? simpleTokens.map(formatBashGrantToken).join(' ')
      : null
  const canonicalApprovalKey = deriveCanonicalApprovalKey(
    program,
    trimmed,
    strictSimpleTokens,
    wrapperDepth
  )
  const hasMaskedExitCode = detectMaskedExitCodeFromProgram(program)
  const isVerificationSuite = detectVerificationSuiteFromProgram(program)

  const analyzed: AnalyzedShellCommand = {
    raw: command,
    trimmed,
    program,
    intentResult,
    isReadOnly,
    isDestructive,
    isZeroLocalRead,
    hasMaskedExitCode,
    isVerificationSuite,
    gitAccess,
    networkDirection,
    simpleTokens,
    strictSimpleTokens,
    normalizedGrantPrefix,
    canonicalApprovalKey,
    gitSubcommands: gitAccess.subcommands,
    isPureGitCommand: gitAccess.isPureGitCommand,
    gitHasPathOverride: gitAccess.hasPathOverride
  }

  if (cacheable) {
    storeAnalyzedCommand(command, analyzed)
  }
  return analyzed
}

function storeAnalyzedCommand(key: string, analyzed: AnalyzedShellCommand): void {
  if (analyzedShellCache.size >= MAX_ANALYZED_SHELL_CACHE_ENTRIES) {
    const oldest = analyzedShellCache.keys().next().value
    if (oldest !== undefined) {
      analyzedShellCache.delete(oldest)
    }
  }
  analyzedShellCache.set(key, analyzed)
}

/**
 * Single-pass, 512-entry bounded-LRU shell command analyzer computing AST, danger/read/verify
 * intent, scoped Git write access, network direction, destructive carve-out, normalized prefix
 * tokens, verification exit-code masking, and Codex-style canonical approval keys.
 */
function analyzeShellCommand(command: string): AnalyzedShellCommand {
  return analyzeShellCommandInternal(command, 0)
}

function analyzeGitCommandAccess(command: string): GitCommandAnalysis {
  return analyzeShellCommand(command).gitAccess
}

function classifyBashCommandIntent(command: string): BashCommandIntentResult {
  return analyzeShellCommand(command).intentResult
}

function isReadOnlyBashCommand(command: string): boolean {
  return analyzeShellCommand(command).isReadOnly
}

function extractBashNetworkDirection(command: string): BashNetworkDirection {
  return analyzeShellCommand(command).networkDirection
}

function isZeroLocalReadBashCommand(command: string): boolean {
  return analyzeShellCommand(command).isZeroLocalRead
}

function getShellAnalysisCacheStats(): ShellAnalysisCacheStats {
  return {
    hits: cacheHits,
    misses: cacheMisses,
    parses: totalParses,
    size: analyzedShellCache.size
  }
}

function resetShellAnalysisCache(): void {
  analyzedShellCache.clear()
  cacheHits = 0
  cacheMisses = 0
  totalParses = 0
}

export {
  analyzeGitCommandAccess,
  analyzeShellCommand,
  classifyBashCommandIntent,
  extractBashNetworkDirection,
  formatBashGrantToken,
  getShellAnalysisCacheStats,
  isReadOnlyBashCommand,
  isZeroLocalReadBashCommand,
  MAX_ANALYZED_SHELL_CACHE_ENTRIES,
  MAX_CACHEABLE_COMMAND_CHARS,
  normalizeRootProgram,
  resetShellAnalysisCache,
  type AnalyzedShellCommand,
  type CanonicalApprovalCommandKey,
  type ShellAnalysisCacheStats
}
