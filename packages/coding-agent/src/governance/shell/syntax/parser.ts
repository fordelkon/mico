import {
  GIT_GLOBAL_VALUE_FLAGS,
  normalizeProgramName,
  SHELL_C_INTERPRETERS
} from '../command-catalog'
import { tokenizeShellCommand } from './lexer'
import {
  ENV_ASSIGNMENT_RE,
  type ParsedGitCommand,
  type ShellAssignment,
  type ShellListOperator,
  type ShellPipeline,
  type ShellProgram,
  type ShellRedirection,
  type ShellSimpleCommand,
  type ShellWord,
  type UnwrappedCommand
} from './types'

function createEmptyCommand(): ShellSimpleCommand {
  return {
    assignments: [],
    words: [],
    redirections: [],
    substitutions: []
  }
}

function isCommandNonEmpty(cmd: ShellSimpleCommand): boolean {
  return (
    cmd.words.length > 0 ||
    cmd.assignments.length > 0 ||
    cmd.redirections.length > 0 ||
    cmd.substitutions.length > 0
  )
}

function parseShellProgram(source: string): ShellProgram {
  const { tokens, incomplete } = tokenizeShellCommand(source)
  const pipelines: ShellPipeline[] = []
  const listOperators: ShellListOperator[] = []
  let pendingListOperator: ShellListOperator | null = null
  let hasControlFlowOrUnparsed = incomplete
  let hasBackground = false
  let hasTrailingOperator = false

  let currentCommands: ShellSimpleCommand[] = []
  let currentCmd = createEmptyCommand()
  let currentNegated = false
  let expectCommandAfterPipe = false
  let expectCommandAfterListOp = false

  const flushCommand = (): void => {
    if (isCommandNonEmpty(currentCmd)) {
      currentCommands.push(currentCmd)
      currentCmd = createEmptyCommand()
    }
  }

  const flushPipeline = (background: boolean): boolean => {
    flushCommand()
    if (currentCommands.length > 0) {
      if (pipelines.length > 0 && pendingListOperator !== null) {
        listOperators.push(pendingListOperator)
      }
      pendingListOperator = null
      pipelines.push({
        commands: currentCommands,
        negated: currentNegated,
        background
      })
      currentCommands = []
      currentNegated = false
      return true
    }
    return false
  }

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token.kind === 'operator') {
      if (token.value === '|') {
        flushCommand()
        if (currentCommands.length === 0) hasControlFlowOrUnparsed = true
        expectCommandAfterPipe = true
        expectCommandAfterListOp = false
        continue
      }
      if (
        token.value === '&&' ||
        token.value === '||' ||
        token.value === ';' ||
        token.value === '\n'
      ) {
        if (expectCommandAfterPipe) hasTrailingOperator = true
        expectCommandAfterPipe = false
        const flushed = flushPipeline(false)
        if (token.value === '&&' || token.value === '||') {
          expectCommandAfterListOp = true
          if (flushed || pipelines.length > 0) {
            pendingListOperator = token.value
          }
        } else if (token.value === ';') {
          expectCommandAfterListOp = false
          if (flushed || (pipelines.length > 0 && pendingListOperator === null)) {
            pendingListOperator = ';'
          }
        } else {
          // Newline after `&&` or `||` is a line continuation, preserving the logical operator.
          if (
            !expectCommandAfterListOp &&
            (flushed || (pipelines.length > 0 && pendingListOperator === null))
          ) {
            pendingListOperator = '\n'
          }
        }
        continue
      }
      if (token.value === '&') {
        hasBackground = true
        expectCommandAfterPipe = false
        expectCommandAfterListOp = false
        const flushed = flushPipeline(true)
        if (flushed || pipelines.length > 0) {
          pendingListOperator = '&'
        }
        continue
      }
      if (token.value === '(' || token.value === ')') {
        hasControlFlowOrUnparsed = true
        expectCommandAfterPipe = false
        expectCommandAfterListOp = false
        flushPipeline(false)
        continue
      }
      continue
    }

    if (token.kind === 'redir') {
      if (token.op === '<<' || token.op === '<<-') {
        hasControlFlowOrUnparsed = true
      }
      if (token.inlineTarget !== undefined) {
        const redir: ShellRedirection = {
          op: token.op,
          target: {
            raw: token.inlineTarget,
            value: token.inlineTarget,
            hasQuotes: false,
            hasExpansion: false,
            substitutions: []
          }
        }
        if (token.fd !== undefined) redir.fd = token.fd
        currentCmd.redirections.push(redir)
      } else {
        const nextToken = tokens[index + 1]
        if (nextToken && nextToken.kind === 'word') {
          index += 1
          const redir: ShellRedirection = { op: token.op, target: nextToken.word }
          if (token.fd !== undefined) redir.fd = token.fd
          currentCmd.redirections.push(redir)
          if (nextToken.word.substitutions.length > 0) {
            currentCmd.substitutions.push(...nextToken.word.substitutions)
          }
        } else {
          const redir: ShellRedirection = { op: token.op }
          if (token.fd !== undefined) redir.fd = token.fd
          currentCmd.redirections.push(redir)
          hasControlFlowOrUnparsed = true
        }
      }
      continue
    }

    // Word token
    expectCommandAfterPipe = false
    expectCommandAfterListOp = false
    const word = token.word
    if (word.substitutions.length > 0) {
      currentCmd.substitutions.push(...word.substitutions)
    }

    if (
      currentCmd.words.length === 0 &&
      currentCmd.assignments.length === 0 &&
      currentCommands.length === 0 &&
      word.raw === '!'
    ) {
      currentNegated = true
      continue
    }

    if (currentCmd.words.length === 0) {
      const assignMatch = ENV_ASSIGNMENT_RE.exec(word.value)
      if (assignMatch) {
        currentCmd.assignments.push({
          name: assignMatch[1],
          value: assignMatch[2],
          raw: word.raw,
          hasExpansion: word.hasExpansion,
          substitutions: word.substitutions
        })
        continue
      }
    }

    currentCmd.words.push(word)
  }

  if (expectCommandAfterPipe || expectCommandAfterListOp) {
    hasTrailingOperator = true
  }
  flushPipeline(false)

  return {
    pipelines,
    listOperators,
    hasControlFlowOrUnparsed,
    hasBackground,
    hasTrailingOperator
  }
}

function unwrapSimpleCommand(cmd: ShellSimpleCommand): UnwrappedCommand {
  const assignments: ShellAssignment[] = [...cmd.assignments]
  const nestedCommands: string[] = []
  let cursor = 0
  let viaXargs = false
  const words = cmd.words

  while (cursor < words.length) {
    const rawProgram = words[cursor].value
    const program = normalizeProgramName(rawProgram)

    if (program === 'export' || program === 'declare' || program === 'typeset') {
      for (let i = cursor + 1; i < words.length; i += 1) {
        const arg = words[i]
        if (arg.value === '--' || arg.value.startsWith('-')) continue
        const match = ENV_ASSIGNMENT_RE.exec(arg.value)
        if (match) {
          assignments.push({
            name: match[1],
            value: match[2],
            raw: arg.raw,
            hasExpansion: arg.hasExpansion,
            substitutions: arg.substitutions
          })
        }
      }
      break
    }

    if (program === 'env') {
      let i = cursor + 1
      while (i < words.length) {
        const arg = words[i].value
        if (arg === '--') {
          i += 1
          break
        }
        if (arg === '-S' || arg === '--split-string') {
          if (i + 1 < words.length) {
            nestedCommands.push(words[i + 1].value)
            i += 2
            continue
          }
          i += 1
          continue
        }
        if (arg.startsWith('--split-string=')) {
          nestedCommands.push(arg.slice('--split-string='.length))
          i += 1
          continue
        }
        if (arg.startsWith('-S') && arg.length > 2) {
          nestedCommands.push(arg.slice(2))
          i += 1
          continue
        }
        if (arg === '-u' || arg === '--unset' || arg === '-C' || arg === '--chdir') {
          i += 2
          continue
        }
        if (arg.startsWith('-')) {
          i += 1
          continue
        }
        const match = ENV_ASSIGNMENT_RE.exec(arg)
        if (match) {
          assignments.push({
            name: match[1],
            value: match[2],
            raw: words[i].raw,
            hasExpansion: words[i].hasExpansion,
            substitutions: words[i].substitutions
          })
          i += 1
          continue
        }
        break
      }
      cursor = i
      continue
    }

    if (program === 'sudo') {
      let i = cursor + 1
      const sudoValueFlags = new Set(['-u', '-g', '-C', '-p', '-h', '-r', '-t', '-T', '-U'])
      while (i < words.length) {
        const arg = words[i].value
        if (arg === '--') {
          i += 1
          break
        }
        if (sudoValueFlags.has(arg)) {
          i += 2
          continue
        }
        if (arg.startsWith('-')) {
          i += 1
          continue
        }
        const match = ENV_ASSIGNMENT_RE.exec(arg)
        if (match) {
          assignments.push({
            name: match[1],
            value: match[2],
            raw: words[i].raw,
            hasExpansion: words[i].hasExpansion,
            substitutions: words[i].substitutions
          })
          i += 1
          continue
        }
        break
      }
      cursor = i
      continue
    }

    if (program === 'command') {
      let i = cursor + 1
      let isQueryOnly = false
      while (i < words.length) {
        const arg = words[i].value
        if (arg === '--') {
          i += 1
          break
        }
        if (arg === '-v' || arg === '-V') {
          isQueryOnly = true
          break
        }
        if (arg === '-p') {
          i += 1
          continue
        }
        break
      }
      if (isQueryOnly) break
      cursor = i
      continue
    }

    if (program === 'nohup' || program === 'time' || program === 'builtin' || program === 'exec') {
      let i = cursor + 1
      while (i < words.length) {
        const arg = words[i].value
        if (arg === '--') {
          i += 1
          break
        }
        if (program === 'exec' && arg === '-a') {
          i += 2
          continue
        }
        if (arg.startsWith('-')) {
          i += 1
          continue
        }
        break
      }
      cursor = i
      continue
    }

    if (program === 'nice') {
      let i = cursor + 1
      while (i < words.length) {
        const arg = words[i].value
        if (arg === '--') {
          i += 1
          break
        }
        if (arg === '-n' || arg === '--adjustment') {
          i += 2
          continue
        }
        if (arg.startsWith('-')) {
          i += 1
          continue
        }
        break
      }
      cursor = i
      continue
    }

    if (program === 'timeout') {
      let i = cursor + 1
      const timeoutValueFlags = new Set(['-s', '--signal', '-k', '--kill-after'])
      while (i < words.length) {
        const arg = words[i].value
        if (arg === '--') {
          i += 1
          break
        }
        if (timeoutValueFlags.has(arg)) {
          i += 2
          continue
        }
        if (arg.startsWith('-')) {
          i += 1
          continue
        }
        // Skip the duration positional argument.
        i += 1
        break
      }
      cursor = i
      continue
    }

    if (program === 'stdbuf') {
      let i = cursor + 1
      while (i < words.length) {
        const arg = words[i].value
        if (arg === '--') {
          i += 1
          break
        }
        if (arg === '-i' || arg === '-o' || arg === '-e') {
          i += 2
          continue
        }
        if (arg.startsWith('-')) {
          i += 1
          continue
        }
        break
      }
      cursor = i
      continue
    }

    if (program === 'xargs') {
      viaXargs = true
      let i = cursor + 1
      const xargsValueFlags = new Set(['-I', '-L', '-n', '-P', '-s', '-d', '-E', '-a', '-J'])
      while (i < words.length) {
        const arg = words[i].value
        if (arg === '--') {
          i += 1
          break
        }
        if (xargsValueFlags.has(arg)) {
          i += 2
          continue
        }
        if (arg.startsWith('-')) {
          i += 1
          continue
        }
        break
      }
      cursor = i
      continue
    }

    break
  }

  const rawProgram = words[cursor]?.value ?? ''
  const program = rawProgram ? normalizeProgramName(rawProgram) : ''
  const args = cursor < words.length ? words.slice(cursor + 1) : []

  // Recursively inspect `sh -c "<script>"` / `bash -lc "<script>"` bodies.
  if (SHELL_C_INTERPRETERS.has(program)) {
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i].value
      if (arg === '--') break
      if (arg === '-c' || (/^-[A-Za-z]+$/.test(arg) && arg.includes('c'))) {
        if (i + 1 < args.length) {
          nestedCommands.push(args[i + 1].value)
        }
        break
      }
    }
  }

  return { program, rawProgram, args, assignments, viaXargs, nestedCommands }
}

function parseGitCommand(args: readonly ShellWord[]): ParsedGitCommand {
  const configEntries: string[] = []
  let hasGlobalDirOrConfigOverride = false
  let cursor = 0

  while (cursor < args.length) {
    const v = args[cursor].value
    if (v === '--') {
      cursor += 1
      break
    }
    if (v === '-c') {
      hasGlobalDirOrConfigOverride = true
      if (cursor + 1 < args.length) {
        configEntries.push(args[cursor + 1].value)
        cursor += 2
        continue
      }
      cursor += 1
      continue
    }
    if (v.startsWith('-c') && v.length > 2) {
      hasGlobalDirOrConfigOverride = true
      configEntries.push(v.slice(2))
      cursor += 1
      continue
    }
    if (v === '--config-env') {
      hasGlobalDirOrConfigOverride = true
      if (cursor + 1 < args.length) {
        configEntries.push(args[cursor + 1].value)
        cursor += 2
        continue
      }
      cursor += 1
      continue
    }
    if (v.startsWith('--config-env=')) {
      hasGlobalDirOrConfigOverride = true
      configEntries.push(v.slice('--config-env='.length))
      cursor += 1
      continue
    }
    if (GIT_GLOBAL_VALUE_FLAGS.has(v)) {
      hasGlobalDirOrConfigOverride = true
      cursor += 2
      continue
    }
    if (
      v.startsWith('--git-dir=') ||
      v.startsWith('--work-tree=') ||
      v.startsWith('--namespace=') ||
      v.startsWith('--super-prefix=') ||
      v.startsWith('--exec-path=')
    ) {
      hasGlobalDirOrConfigOverride = true
      cursor += 1
      continue
    }
    if (v.startsWith('-')) {
      cursor += 1
      continue
    }
    break
  }

  const subcommand = args[cursor]?.value
  const subArgs = cursor < args.length ? args.slice(cursor + 1) : []
  return { configEntries, subcommand, subArgs, hasGlobalDirOrConfigOverride }
}

export { parseGitCommand, parseShellProgram, unwrapSimpleCommand }
