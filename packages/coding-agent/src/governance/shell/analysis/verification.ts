import type { BashCommandIntentResult } from '../../../ports/tool-contract'
import {
  NON_VERIFY_LEADING_CMDS,
  NOOP_VERIFY_FLAGS,
  VERIFY_SUITE_CMD_PATTERN
} from '../../../workspace/verification-patterns'
import {
  SAFE_VERIFY_PIPE_FILTERS,
  SHORT_CODE_LOAD_RUNNERS,
  UNIVERSAL_CODE_LOAD_LONG_FLAGS,
  VERIFY_SCRIPT_RE
} from '../command-catalog'
import {
  countUniqPositionalOperands,
  hasSafeReadArguments,
  isReadOnlyPipeline,
  isSafeReadOnlySearchCommand
} from './read'
import { isStaticCommand } from './safe-constructs'
import type { ShellPipeline, ShellProgram, ShellSimpleCommand, ShellWord } from '../syntax/types'

const NODE_INLINE_EVAL_FLAGS = new Set(['-e', '--eval', '-p', '--print', '-c', '--check'])
const NODE_ALLOWED_FLAG_RE = /^(?:--[a-z0-9-]+(?:=\S+)?|-[a-df-oq-z]+)$/i
const NODE_TEST_FILE_RE = /^[^\s"']+\.(?:test|spec)\.[cm]?[jt]sx?$/i

const VERIFY_EXEC_BINS = new Set<string>([
  'vitest',
  'jest',
  'tsc',
  'oxlint',
  'eslint',
  'biome',
  'prettier',
  'pyright'
])

const CARGO_VERIFY_SUBCOMMANDS = new Set<string>([
  'test',
  'check',
  'clippy',
  'bench',
  'build',
  'nextest'
])

const BIOME_VERIFY_SUBCOMMANDS = new Set<string>(['check', 'lint', 'ci'])

const UV_RUN_VALUE_FLAGS = new Set<string>([
  '-p',
  '--python',
  '--group',
  '--only-group',
  '--extra',
  '--directory',
  '--project',
  '--package'
])

const UV_RUN_SAFE_BOOL_FLAGS = new Set<string>([
  '--frozen',
  '--offline',
  '--no-sync',
  '--locked',
  '--quiet',
  '-q',
  '--verbose',
  '-v',
  '--all-extras',
  '--all-groups',
  '--dev',
  '--no-dev',
  '--no-default-groups'
])

const MAKE_FORBIDDEN_FLAGS = new Set<string>([
  '-f',
  '--file',
  '--makefile',
  '-C',
  '--directory',
  '-e',
  '--environment-overrides',
  '-E',
  '--eval',
  '-I',
  '--include-dir'
])

function hasCodeLoadingFlag(
  args: readonly ShellWord[],
  runner: string,
  allowShortDashCAndR: boolean
): boolean {
  let afterDoubleDash = false
  for (const arg of args) {
    const v = arg.value
    if (v === '--') {
      afterDoubleDash = true
      continue
    }
    const eqIndex = v.indexOf('=')
    const flagName = eqIndex >= 0 ? v.slice(0, eqIndex) : v
    if (UNIVERSAL_CODE_LOAD_LONG_FLAGS.has(flagName)) {
      return true
    }
    if (runner === 'pytest') {
      // Pytest's `-r` controls short summary reporting (e.g. `-ra`, `-rs`, `-rp`), NOT code loading.
      // Only `-c` (config), `-p` (plugin), and `-o` (override-ini) load/override execution config.
      if (
        flagName === '--override-ini' ||
        v === '-c' ||
        v === '-p' ||
        v === '-o' ||
        (!v.startsWith('--') && /^-[cpo]/.test(v)) ||
        (/^-[A-Za-z]+$/.test(v) && !v.startsWith('-r') && /[cpo]/.test(v.slice(1)))
      ) {
        return true
      }
      continue
    }
    const checkShortFlags = !allowShortDashCAndR || afterDoubleDash
    if (checkShortFlags) {
      if (v === '-r' || v === '-c' || v === '-e' || v === '-p') {
        return true
      }
      if (
        SHORT_CODE_LOAD_RUNNERS.has(runner) &&
        /^-[A-Za-z]+$/.test(v) &&
        /[rc]/.test(v.slice(1))
      ) {
        return true
      }
    }
  }
  return false
}

function isBiomeVerifyArgs(args: readonly ShellWord[]): boolean {
  const sub = args[0]?.value.toLowerCase()
  if (!sub || !BIOME_VERIFY_SUBCOMMANDS.has(sub)) return false
  const rest = args.slice(1)
  if (
    rest.some((arg) => {
      const v = arg.value
      return v === '--write' || v === '--unsafe' || v === '--fix'
    })
  ) {
    return false
  }
  return !hasCodeLoadingFlag(rest, 'biome', true)
}

function isPrettierVerifyArgs(args: readonly ShellWord[]): boolean {
  const hasCheck = args.some((arg) => arg.value === '--check')
  if (!hasCheck) return false
  if (args.some((arg) => arg.value === '--write' || arg.value === '-w')) return false
  return !hasCodeLoadingFlag(args, 'prettier', true)
}

function isRuffVerifyArgs(args: readonly ShellWord[]): boolean {
  const sub = args[0]?.value.toLowerCase()
  if (sub !== 'check') return false
  const rest = args.slice(1)
  if (rest.some((arg) => arg.value === '--fix' || arg.value === '--unsafe-fixes')) return false
  return !hasCodeLoadingFlag(rest, 'ruff', true)
}

function isExecVerifyBin(bin: string, binArgs: readonly ShellWord[]): boolean {
  if (!VERIFY_EXEC_BINS.has(bin)) return false
  if (bin === 'biome') return isBiomeVerifyArgs(binArgs)
  if (bin === 'prettier') return isPrettierVerifyArgs(binArgs)
  if (bin === 'pyright') return !hasCodeLoadingFlag(binArgs, 'pyright', true)
  return !hasCodeLoadingFlag(binArgs, bin, bin === 'tsc')
}

function isMakeVerifyArgs(args: readonly ShellWord[]): boolean {
  if (hasCodeLoadingFlag(args, 'make', true)) return false
  const targets: string[] = []
  let endOfOptions = false
  for (let i = 0; i < args.length; i += 1) {
    const v = args[i].value
    if (!endOfOptions && v === '--') {
      endOfOptions = true
      continue
    }
    if (!endOfOptions && v.startsWith('-')) {
      const eqIdx = v.indexOf('=')
      const flagName = eqIdx >= 0 ? v.slice(0, eqIdx) : v
      if (MAKE_FORBIDDEN_FLAGS.has(flagName)) return false
      if (!v.startsWith('--') && /^-[fCeEI]/.test(v)) return false
      if (v === '-j' || v === '--jobs') {
        if (i + 1 < args.length && /^\d+$/.test(args[i + 1].value)) {
          i += 1
        }
      }
      continue
    }
    if (v.includes('=')) return false
    targets.push(v.toLowerCase())
  }
  return targets.length > 0 && targets.every((target) => target === 'test' || target === 'check')
}

function isUvRunVerifyArgs(args: readonly ShellWord[]): boolean {
  if (args[0]?.value.toLowerCase() !== 'run') return false
  let i = 1
  while (i < args.length) {
    const v = args[i].value
    if (v === '--') {
      i += 1
      break
    }
    if (!v.startsWith('-')) break
    if (UV_RUN_SAFE_BOOL_FLAGS.has(v)) {
      i += 1
      continue
    }
    const eqIdx = v.indexOf('=')
    if (eqIdx >= 0 && UV_RUN_VALUE_FLAGS.has(v.slice(0, eqIdx))) {
      i += 1
      continue
    }
    if (UV_RUN_VALUE_FLAGS.has(v)) {
      if (i + 1 >= args.length) return false
      i += 2
      continue
    }
    return false
  }
  const tool = args[i]?.value.toLowerCase()
  const toolArgs = args.slice(i + 1)
  if (tool === 'pytest') return !hasCodeLoadingFlag(toolArgs, 'pytest', false)
  if (tool === 'ruff') return isRuffVerifyArgs(toolArgs)
  if (tool === 'mypy' || tool === 'pyright') return !hasCodeLoadingFlag(toolArgs, tool, true)
  return false
}

function isWorkspaceVerifySimpleCommand(cmd: ShellSimpleCommand): boolean {
  if (!isStaticCommand(cmd)) return false
  const rawHead = cmd.words[0].value
  if (!rawHead || rawHead.includes('/')) return false

  const args = cmd.words.slice(1)
  const head = rawHead.toLowerCase()

  if (head === 'pnpm') {
    let i = 0
    while (i < args.length) {
      const v = args[i].value
      if (v === '--filter' || v === '-F' || v === '--dir' || v === '-C') {
        if (i + 1 >= args.length) return false
        i += 2
        continue
      }
      if (v.startsWith('--filter=') || v.startsWith('--dir=')) {
        i += 1
        continue
      }
      if (
        v === '--workspace-root' ||
        v === '-w' ||
        v === '-r' ||
        v === '--recursive' ||
        v === '-s' ||
        v === '--silent' ||
        v === '--if-present'
      ) {
        i += 1
        continue
      }
      break
    }
    const sub = args[i]?.value.toLowerCase()
    if (!sub) return false
    if (sub === 'exec') {
      const bin = args[i + 1]?.value.toLowerCase()
      if (!bin) return false
      return isExecVerifyBin(bin, args.slice(i + 2))
    }
    if (VERIFY_EXEC_BINS.has(sub)) {
      return isExecVerifyBin(sub, args.slice(i + 1))
    }
    let scriptIndex = sub === 'run' ? i + 1 : i
    if (sub === 'run' && args[scriptIndex]?.value === '--if-present') {
      scriptIndex += 1
    }
    const script = args[scriptIndex]?.value.toLowerCase()
    if (!script || !VERIFY_SCRIPT_RE.test(script)) return false
    return !hasCodeLoadingFlag(args.slice(scriptIndex + 1), 'pnpm', true)
  }

  if (head === 'npm' || head === 'yarn' || head === 'bun') {
    let i = 0
    while (i < args.length) {
      const v = args[i].value
      if (head === 'npm') {
        if (v === '-w' || v === '--workspace' || v === '--prefix' || v === '-C') {
          if (i + 1 >= args.length) return false
          i += 2
          continue
        }
        if (
          v.startsWith('--workspace=') ||
          v.startsWith('--prefix=') ||
          v === '--workspaces' ||
          v === '-ws' ||
          v === '--if-present' ||
          v === '--silent' ||
          v === '-s'
        ) {
          i += 1
          continue
        }
      } else if (head === 'yarn') {
        if (v === '--cwd' || v === 'workspace') {
          if (i + 1 >= args.length) return false
          i += 2
          continue
        }
        if (v === '--silent' || v === '-s') {
          i += 1
          continue
        }
      } else if (head === 'bun') {
        if (v === '--cwd' || v === '--filter') {
          if (i + 1 >= args.length) return false
          i += 2
          continue
        }
        if (v.startsWith('--filter=')) {
          i += 1
          continue
        }
      }
      break
    }
    const first = args[i]?.value.toLowerCase()
    if (!first) return false
    const scriptIndex = first === 'run' ? i + 1 : i
    const script = args[scriptIndex]?.value.toLowerCase()
    if (!script || !VERIFY_SCRIPT_RE.test(script)) return false
    return !hasCodeLoadingFlag(args.slice(scriptIndex + 1), head, true)
  }

  if (head === 'npx' || head === 'bunx') {
    const bin = args[0]?.value.toLowerCase()
    if (!bin) return false
    return isExecVerifyBin(bin, args.slice(1))
  }

  if (head === 'node') {
    if (!args.some((arg) => arg.value === '--test')) return false
    return !hasCodeLoadingFlag(args, 'node', false)
  }

  if (
    head === 'vitest' ||
    head === 'jest' ||
    head === 'pytest' ||
    head === 'oxlint' ||
    head === 'eslint'
  ) {
    return !hasCodeLoadingFlag(args, head, false)
  }

  if (head === 'tsc' || head === 'mypy' || head === 'pyright') {
    return !hasCodeLoadingFlag(args, head, true)
  }

  if (head === 'biome') return isBiomeVerifyArgs(args)
  if (head === 'prettier') return isPrettierVerifyArgs(args)
  if (head === 'ruff') return isRuffVerifyArgs(args)
  if (head === 'uv') return isUvRunVerifyArgs(args)

  if (head === 'cargo') {
    const sub = args[0]?.value.toLowerCase()
    if (!sub) return false
    const rest = args.slice(1)
    if (CARGO_VERIFY_SUBCOMMANDS.has(sub)) {
      return !hasCodeLoadingFlag(rest, 'cargo', true)
    }
    if (sub === 'fmt') {
      if (!rest.some((arg) => arg.value === '--check')) return false
      return !hasCodeLoadingFlag(rest, 'cargo', true)
    }
    return false
  }

  if (head === 'go') {
    const sub = args[0]?.value.toLowerCase()
    if (sub !== 'test' && sub !== 'vet' && sub !== 'build') return false
    const rest = args.slice(1)
    if (
      rest.some((arg) => {
        const v = arg.value
        return (
          v === '-exec' || v.startsWith('-exec=') || v === '-toolexec' || v.startsWith('-toolexec=')
        )
      })
    ) {
      return false
    }
    return !hasCodeLoadingFlag(rest, 'go', true)
  }

  if (head === 'make') return isMakeVerifyArgs(args)

  if (head === 'swift' || head === 'dotnet') {
    const sub = args[0]?.value.toLowerCase()
    if (sub !== 'test' && sub !== 'build') return false
    return !hasCodeLoadingFlag(args.slice(1), head, true)
  }

  return false
}

function isSafeVerifyPipeFilterCommand(cmd: ShellSimpleCommand, stageIndex: number): boolean {
  if (!isStaticCommand(cmd)) return false
  const programWord = cmd.words[0].value
  if (!SAFE_VERIFY_PIPE_FILTERS.has(programWord)) return false

  const args = cmd.words.slice(1)
  if (!hasSafeReadArguments(programWord, args)) return false
  if (programWord === 'grep' || programWord === 'rg') {
    return isSafeReadOnlySearchCommand(programWord, args, stageIndex)
  }
  if (programWord === 'uniq' && countUniqPositionalOperands(args) > 0) {
    return false
  }
  return true
}

function isWorkspaceVerifyPipeline(pipeline: ShellPipeline): boolean {
  if (pipeline.negated || pipeline.background || pipeline.commands.length === 0) return false
  if (!isWorkspaceVerifySimpleCommand(pipeline.commands[0])) return false
  for (let stageIndex = 1; stageIndex < pipeline.commands.length; stageIndex += 1) {
    if (!isSafeVerifyPipeFilterCommand(pipeline.commands[stageIndex], stageIndex)) {
      return false
    }
  }
  return true
}

// A version probe can still execute a project-local shim. Match literal tool
// names and arguments only, and require containment even on legacy hosts.
const VERSION_PROBES = new Set([
  'git --version',
  'git version',
  'cargo --version',
  'cargo -V',
  'rustc --version',
  'rustc -V',
  'python --version',
  'python -V',
  'python3 --version',
  'python3 -V',
  'go version',
  'node --version',
  'node -v',
  'npm --version',
  'pnpm --version',
  'dotnet --version',
  'java --version',
  'java -version',
  'javac -version',
  'cmake --version',
  'swift --version'
])

function isVersionProbe(pipeline: ShellPipeline): boolean {
  if (pipeline.negated || pipeline.background || pipeline.commands.length !== 1) return false
  const cmd = pipeline.commands[0]
  return (
    cmd.assignments.length === 0 &&
    cmd.redirections.length === 0 &&
    cmd.words.length === 2 &&
    VERSION_PROBES.has(cmd.words[0].raw + ' ' + cmd.words[1].raw)
  )
}

function classifyVerification(
  program: ShellProgram,
  source: string
): BashCommandIntentResult | undefined {
  if (
    program.pipelines.length === 0 ||
    program.hasControlFlowOrUnparsed ||
    program.hasBackground ||
    program.hasTrailingOperator
  ) {
    return undefined
  }

  if (program.pipelines.length > 1) {
    if (
      program.listOperators.length !== program.pipelines.length - 1 ||
      !program.listOperators.every((op) => op === '&&')
    ) {
      return undefined
    }
  }

  let hasVerifyPipeline = false
  let hasVersionProbe = false
  for (const pipeline of program.pipelines) {
    if (isVersionProbe(pipeline)) {
      // The POSIX lexer strips comments but cmd.exe treats them as arguments.
      if (source.includes('#')) return undefined
      hasVersionProbe = true
      continue
    }
    if (isWorkspaceVerifyPipeline(pipeline)) {
      hasVerifyPipeline = true
      continue
    }
    if (isReadOnlyPipeline(pipeline)) {
      continue
    }
    return undefined
  }
  if (hasVersionProbe) return { intent: 'workspace_verify', requiresSandboxForAutoApproval: true }
  return hasVerifyPipeline ? { intent: 'workspace_verify' } : undefined
}

// Verification evidence is independent of permission to execute a verification command.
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

function isDirectNodeTestCommand(words: readonly ShellWord[]): boolean {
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

function isVerificationCandidateSimpleCommand(cmd: ShellSimpleCommand): boolean {
  if (cmd.words.length === 0) return false
  const head = cmd.words[0]
  if (head.hasQuotes) return false
  const leadLower = head.value.toLowerCase()
  if (!leadLower || leadLower.startsWith('#') || NON_VERIFY_LEADING_CMDS.has(leadLower)) {
    return false
  }
  if (cmd.words.some((w) => !w.hasQuotes && NOOP_VERIFY_FLAGS.has(w.value))) {
    return false
  }
  return true
}

function isAnalyzedVerificationSimpleCommand(cmd: ShellSimpleCommand): boolean {
  if (!isVerificationCandidateSimpleCommand(cmd)) return false
  const unquotedSegment = cmd.words
    .map((w) => (w.hasQuotes ? ' ' : w.value))
    .join(' ')
    .trim()
  if (VERIFY_SUITE_CMD_PATTERN.test(unquotedSegment)) {
    return true
  }
  const leadLower = cmd.words[0].value.toLowerCase()
  return leadLower === 'node' && isDirectNodeTestCommand(cmd.words)
}

function detectVerificationSuiteFromProgram(program: ShellProgram): boolean {
  for (const pipeline of program.pipelines) {
    for (const cmd of pipeline.commands) {
      if (isAnalyzedVerificationSimpleCommand(cmd)) return true
    }
  }
  return false
}

export {
  classifyVerification,
  detectMaskedExitCodeFromProgram,
  detectVerificationSuiteFromProgram,
  isAnalyzedVerificationSimpleCommand,
  isVerificationCandidateSimpleCommand
}
