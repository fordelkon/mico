import { SHORT_CODE_LOAD_RUNNERS, UNIVERSAL_CODE_LOAD_LONG_FLAGS } from './command-catalog'
import { detectDangerousProgram } from './danger-analyzer'
import { parseShellProgram } from './parser'
import { isReadOnlyProgram } from './read-analyzer'
import type { BashCommandIntentResult, ShellProgram, ShellWord } from './types'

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
    const checkShortFlags = !allowShortDashCAndR || afterDoubleDash
    if (checkShortFlags) {
      if (v === '-r' || v === '-c' || v === '-e' || v === '-p') {
        return true
      }
      if (runner === 'pytest' && v === '-o') {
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

function isWorkspaceVerifyProgram(program: ShellProgram): boolean {
  if (
    program.pipelines.length !== 1 ||
    program.hasControlFlowOrUnparsed ||
    program.hasBackground ||
    program.hasTrailingOperator
  ) {
    return false
  }
  const pipeline = program.pipelines[0]
  if (pipeline.negated || pipeline.background || pipeline.commands.length !== 1) return false

  const cmd = pipeline.commands[0]
  if (
    cmd.assignments.length > 0 ||
    cmd.redirections.length > 0 ||
    cmd.substitutions.length > 0 ||
    cmd.words.length === 0
  ) {
    return false
  }
  if (cmd.words.some((word) => word.hasExpansion)) return false

  const rawHead = cmd.words[0].value
  if (rawHead.includes('/')) return false
  const head = rawHead.toLowerCase()
  const args = cmd.words.slice(1)

  const verifyScripts = new Set(['test', 'lint', 'typecheck', 'check', 'build'])
  const verifyExecBins = new Set(['vitest', 'jest', 'tsc', 'oxlint', 'eslint', 'biome'])

  if (head === 'pnpm') {
    let i = 0
    while (i < args.length) {
      const v = args[i].value
      if (v === '--filter' || v === '-F' || v === '--dir' || v === '-C') {
        if (i + 1 >= args.length) return false
        i += 2
        continue
      }
      if (v === '--workspace-root' || v === '-w') {
        i += 1
        continue
      }
      break
    }
    const sub = args[i]?.value.toLowerCase()
    if (!sub) return false
    if (sub === 'exec') {
      const bin = args[i + 1]?.value.toLowerCase()
      if (!bin || !verifyExecBins.has(bin)) return false
      return !hasCodeLoadingFlag(args.slice(i + 2), bin, bin === 'tsc')
    }
    const scriptIndex = sub === 'run' ? i + 1 : i
    const script = args[scriptIndex]?.value.toLowerCase()
    if (!script || !verifyScripts.has(script)) return false
    return !hasCodeLoadingFlag(args.slice(scriptIndex + 1), 'pnpm', true)
  }

  if (head === 'npm' || head === 'yarn' || head === 'bun') {
    const first = args[0]?.value.toLowerCase()
    if (!first) return false
    const scriptIndex = first === 'run' ? 1 : 0
    const script = args[scriptIndex]?.value.toLowerCase()
    if (!script || !verifyScripts.has(script)) return false
    return !hasCodeLoadingFlag(args.slice(scriptIndex + 1), head, true)
  }

  if (head === 'npx' || head === 'bunx') {
    const bin = args[0]?.value.toLowerCase()
    if (!bin || !verifyExecBins.has(bin)) return false
    return !hasCodeLoadingFlag(args.slice(1), bin, bin === 'tsc')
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

  if (head === 'tsc') {
    return !hasCodeLoadingFlag(args, 'tsc', true)
  }

  if (head === 'cargo') {
    const sub = args[0]?.value.toLowerCase()
    if (sub !== 'test' && sub !== 'check' && sub !== 'clippy') return false
    return !hasCodeLoadingFlag(args.slice(1), 'cargo', true)
  }

  if (head === 'go') {
    const sub = args[0]?.value.toLowerCase()
    if (sub !== 'test' && sub !== 'vet') return false
    return !hasCodeLoadingFlag(args.slice(1), 'go', true)
  }

  return false
}

/**
 * Zero-token deterministic POSIX shell intent classifier inspired by `nah` and `claude-bulkhead`.
 * Parses quotes, escapes, pipelines, redirections, command substitutions, and wrapper commands
 * to classify commands into `dangerous`, `read_only`, `workspace_verify`, or `standard`.
 */
function classifyBashCommandIntent(command: string): BashCommandIntentResult {
  const trimmed = command.trim()
  if (!trimmed) return { intent: 'read_only' }

  const program = parseShellProgram(trimmed)

  const dangerous = detectDangerousProgram(program)
  if (dangerous) return dangerous

  if (isReadOnlyProgram(program)) {
    return { intent: 'read_only' }
  }

  if (isWorkspaceVerifyProgram(program)) {
    return { intent: 'workspace_verify' }
  }

  return { intent: 'standard' }
}

/** Only parallelize simple, recognized commands without env-var hijacks or shell expansions. */
function isReadOnlyBashCommand(command: string): boolean {
  const trimmed = command.trim()
  if (!trimmed) return false
  const program = parseShellProgram(trimmed)
  if (detectDangerousProgram(program)) return false
  return isReadOnlyProgram(program)
}

export { classifyBashCommandIntent, isReadOnlyBashCommand }
