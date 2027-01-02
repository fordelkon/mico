import {
  isBenignGitInlineConfig,
  normalizeProgramName,
  SAFE_GIT_GLOBAL_BOOL_FLAGS,
  SHELL_C_INTERPRETERS
} from '../command-catalog'
import { tokenizeShellCommand } from './lexer'
import {
  ENV_ASSIGNMENT_RE,
  type ParsedGitCommand,
  type ParsedGitConfigArgs,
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
  let viaPrivilegeEscalation = false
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
      viaPrivilegeEscalation = true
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

  return {
    program,
    rawProgram,
    args,
    assignments,
    viaXargs,
    viaPrivilegeEscalation: viaPrivilegeEscalation || program === 'su',
    nestedCommands
  }
}

function parseGitCommand(args: readonly ShellWord[]): ParsedGitCommand {
  const configEntries: string[] = []
  let hasGlobalDirOrConfigOverride = false
  let hasPathOverride = false
  let hasUnsafeGlobalFlag = false
  let cursor = 0

  while (cursor < args.length) {
    const word = args[cursor]
    const v = word.value
    if (v === '--') {
      cursor += 1
      break
    }
    if (!v.startsWith('-')) break

    if (word.hasExpansion || word.substitutions.length > 0) {
      hasUnsafeGlobalFlag = true
    }

    if (v === '-C') {
      hasGlobalDirOrConfigOverride = true
      if (cursor + 1 >= args.length) {
        hasPathOverride = true
        cursor += 1
        continue
      }
      const dirWord = args[cursor + 1]
      if (
        dirWord.hasExpansion ||
        dirWord.substitutions.length > 0 ||
        (dirWord.value !== '.' && dirWord.value !== './')
      ) {
        hasPathOverride = true
      }
      cursor += 2
      continue
    }
    if (v.startsWith('-C') && v.length > 2) {
      hasGlobalDirOrConfigOverride = true
      const dir = v.slice(2)
      if (dir !== '.' && dir !== './') {
        hasPathOverride = true
      }
      cursor += 1
      continue
    }

    if (v === '-c') {
      hasGlobalDirOrConfigOverride = true
      if (cursor + 1 >= args.length) {
        hasUnsafeGlobalFlag = true
        cursor += 1
        continue
      }
      const entryWord = args[cursor + 1]
      configEntries.push(entryWord.value)
      if (
        entryWord.hasExpansion ||
        entryWord.substitutions.length > 0 ||
        !isBenignGitInlineConfig(entryWord.value)
      ) {
        hasUnsafeGlobalFlag = true
      }
      cursor += 2
      continue
    }
    if (v.startsWith('-c') && v.length > 2) {
      hasGlobalDirOrConfigOverride = true
      const entry = v.slice(2)
      configEntries.push(entry)
      if (!isBenignGitInlineConfig(entry)) {
        hasUnsafeGlobalFlag = true
      }
      cursor += 1
      continue
    }

    if (v === '--config-env') {
      hasGlobalDirOrConfigOverride = true
      hasUnsafeGlobalFlag = true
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
      hasUnsafeGlobalFlag = true
      configEntries.push(v.slice('--config-env='.length))
      cursor += 1
      continue
    }

    if (v === '--git-dir' || v === '--work-tree' || v === '--namespace' || v === '--super-prefix') {
      hasGlobalDirOrConfigOverride = true
      hasPathOverride = true
      cursor += cursor + 1 < args.length ? 2 : 1
      continue
    }
    if (
      v.startsWith('--git-dir=') ||
      v.startsWith('--work-tree=') ||
      v.startsWith('--namespace=') ||
      v.startsWith('--super-prefix=')
    ) {
      hasGlobalDirOrConfigOverride = true
      hasPathOverride = true
      cursor += 1
      continue
    }

    if (v === '--exec-path' || v.startsWith('--exec-path=') || v === '--bare') {
      if (v.startsWith('--exec-path=')) hasGlobalDirOrConfigOverride = true
      hasPathOverride = true
      cursor += 1
      continue
    }

    if (v === '--list-cmds' || v.startsWith('--list-cmds=')) {
      hasGlobalDirOrConfigOverride = true
      hasUnsafeGlobalFlag = true
      cursor += v === '--list-cmds' && cursor + 1 < args.length ? 2 : 1
      continue
    }

    if (SAFE_GIT_GLOBAL_BOOL_FLAGS.has(v)) {
      cursor += 1
      continue
    }

    hasUnsafeGlobalFlag = true
    cursor += 1
  }

  const subcommandWord = args[cursor]
  const subcommand = subcommandWord?.value
  const subArgs = cursor < args.length ? args.slice(cursor + 1) : []
  return {
    configEntries,
    subcommandWord,
    subcommand,
    subArgs,
    hasGlobalDirOrConfigOverride,
    hasPathOverride,
    hasUnsafeGlobalFlag
  }
}

const GIT_CONFIG_SAFE_READ_QUERY_FLAGS = new Set<string>([
  '--get',
  '--get-all',
  '--get-regexp',
  '--list',
  '-l'
])

const GIT_CONFIG_EXTRA_QUERY_FLAGS = new Set<string>([
  '--get-urlmatch',
  '--get-color',
  '--get-colorbool'
])

const GIT_CONFIG_MUTATION_FLAGS = new Set<string>([
  '--add',
  '--replace-all',
  '--unset',
  '--unset-all'
])

const GIT_CONFIG_SAFE_MODIFIER_FLAGS = new Set<string>([
  '--local',
  '--global',
  '--system',
  '--worktree',
  '--show-origin',
  '--show-scope',
  '--name-only',
  '--null',
  '-z',
  '--bool',
  '--int',
  '--bool-or-int',
  '--path',
  '--no-includes',
  '--includes',
  '--fixed-value'
])

const GIT_CONFIG_SAFE_VALUE_FLAGS = new Set<string>(['--type', '--default'])

const GIT_CONFIG_EXTRA_VALUE_FLAGS = new Set<string>([
  '-f',
  '--file',
  '--blob',
  '--value',
  '--comment',
  '--url'
])

function parseGitConfigArgs(subArgs: readonly ShellWord[]): ParsedGitConfigArgs {
  let hasQueryFlag = false
  let hasSafeReadQueryFlag = false
  let hasListFlag = false
  let hasGetFlag = false
  let hasShowOriginOrScope = false
  let hasMutationFlag = false
  let hasUnsafeReadFlag = false
  let subVerb: 'set' | 'unset' | 'get' | 'list' | undefined
  let endOfOptions = false
  const positionals: string[] = []

  for (let i = 0; i < subArgs.length; i += 1) {
    const v = subArgs[i].value
    if (!endOfOptions && v === '--') {
      endOfOptions = true
      continue
    }
    if (!endOfOptions && v.startsWith('-')) {
      if (GIT_CONFIG_SAFE_READ_QUERY_FLAGS.has(v)) {
        hasQueryFlag = true
        hasSafeReadQueryFlag = true
        if (v === '--list' || v === '-l') hasListFlag = true
        else hasGetFlag = true
        continue
      }
      if (GIT_CONFIG_EXTRA_QUERY_FLAGS.has(v)) {
        hasQueryFlag = true
        hasUnsafeReadFlag = true
        continue
      }
      if (GIT_CONFIG_MUTATION_FLAGS.has(v)) {
        hasMutationFlag = true
        hasUnsafeReadFlag = true
        continue
      }
      if (GIT_CONFIG_SAFE_MODIFIER_FLAGS.has(v)) {
        if (v === '--show-origin' || v === '--show-scope') {
          hasShowOriginOrScope = true
        }
        continue
      }
      const eqIdx = v.indexOf('=')
      if (eqIdx >= 0) {
        if (!GIT_CONFIG_SAFE_VALUE_FLAGS.has(v.slice(0, eqIdx))) {
          hasUnsafeReadFlag = true
        }
        continue
      }
      if (GIT_CONFIG_SAFE_VALUE_FLAGS.has(v)) {
        i += 1
        continue
      }
      if (GIT_CONFIG_EXTRA_VALUE_FLAGS.has(v)) {
        hasUnsafeReadFlag = true
        i += 1
        continue
      }
      hasUnsafeReadFlag = true
      continue
    }
    // Git 2.46+ subcommand verbs (`git config set|unset|get|list ...`) precede key/value.
    if (
      !endOfOptions &&
      subVerb === undefined &&
      positionals.length === 0 &&
      !hasQueryFlag &&
      !hasMutationFlag &&
      (v === 'set' || v === 'unset' || v === 'get' || v === 'list')
    ) {
      subVerb = v
      continue
    }
    positionals.push(v)
  }

  return {
    hasQueryFlag,
    hasSafeReadQueryFlag,
    hasListFlag,
    hasGetFlag,
    hasShowOriginOrScope,
    hasMutationFlag,
    hasUnsafeReadFlag,
    ...(subVerb !== undefined && { subVerb }),
    positionals
  }
}

export { parseGitCommand, parseGitConfigArgs, parseShellProgram, unwrapSimpleCommand }
