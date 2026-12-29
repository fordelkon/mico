import { analyzeShellCommand } from './analyzed-command'
import {
  BASH_DEV_NET_RE,
  BIDIRECTIONAL_NET_PROGRAMS,
  CLOUD_NETWORK_CLI_PROGRAMS,
  CURL_OUTBOUND_LONG_FLAGS,
  DOCKER_GLOBAL_VALUE_FLAGS,
  extractInlineScriptArg,
  GH_OUTBOUND_ACTIONS,
  INLINE_ANY_NETWORK_RE,
  INLINE_NETWORK_FETCH_RE,
  INLINE_OUTBOUND_NET_RE,
  INPUT_REDIR_OPS,
  OPAQUE_SHELL_SCRIPT_PROGRAMS,
  PYTHON_NET_MODULES,
  SCP_RSYNC_VALUE_FLAGS,
  SCRIPT_INTERPRETER_PROGRAMS,
  VERIFY_SCRIPT_RE,
  WGET_OUTBOUND_LONG_FLAGS
} from './command-catalog'
import { parseGitCommand, unwrapSimpleCommand } from './parser'
import {
  MAX_RECURSION_DEPTH,
  type BashNetworkDirection,
  type ShellProgram,
  type ShellRedirection,
  type ShellSimpleCommand,
  type ShellWord
} from './types'

function isRemoteScpOperand(operand: string): boolean {
  // Exclude Windows drive letters like `C:\foo` and flags.
  if (operand.startsWith('-') || /^[A-Za-z]:[\\/]/.test(operand)) return false
  return /^[^/\\]+:/.test(operand)
}

function hasInputRedirection(redirections: readonly ShellRedirection[]): boolean {
  return redirections.some((redir) => INPUT_REDIR_OPS.has(redir.op))
}

function commandUsesDevNetPseudoDevice(cmd: ShellSimpleCommand): boolean {
  for (const redir of cmd.redirections) {
    if (redir.target && BASH_DEV_NET_RE.test(redir.target.value)) return true
  }
  for (const word of cmd.words) {
    if (BASH_DEV_NET_RE.test(word.value)) return true
  }
  for (const assignment of cmd.assignments) {
    if (BASH_DEV_NET_RE.test(assignment.value)) return true
  }
  return false
}

function isOutboundHttpMethod(value: string): boolean {
  const upper = value.toUpperCase()
  return upper === 'POST' || upper === 'PUT' || upper === 'PATCH' || upper === 'DELETE'
}

function extractInlineCodeForInterpreter(
  prog: string,
  args: readonly ShellWord[]
): string | undefined {
  if (prog.startsWith('python')) return extractInlineScriptArg(args, '-c')
  if (prog === 'php') return extractInlineScriptArg(args, '-r')
  if (prog === 'perl' || prog === 'ruby') {
    return extractInlineScriptArg(args, '-e') ?? extractInlineScriptArg(args, '-E')
  }
  if (prog === 'pwsh' || prog === 'powershell') {
    for (let i = 0; i < args.length; i += 1) {
      const v = args[i].value
      if (v === '--') break
      if ((v === '-c' || /^-(?:command|c)$/i.test(v)) && i + 1 < args.length) {
        return args[i + 1].value
      }
    }
    return undefined
  }
  if (prog === 'deno') {
    if (args[0]?.value === 'eval' && args[1]) return args[1].value
    return undefined
  }
  // node / bun: -e, -p, --eval, --print (both space-separated and `=` forms)
  for (let i = 0; i < args.length; i += 1) {
    const v = args[i].value
    if (v === '--') break
    if ((v === '-e' || v === '-p' || v === '--eval' || v === '--print') && i + 1 < args.length) {
      return args[i + 1].value
    }
    if (v.startsWith('--eval=')) return v.slice('--eval='.length)
    if (v.startsWith('--print=')) return v.slice('--print='.length)
    if ((v.startsWith('-e') || v.startsWith('-p')) && v.length > 2 && !v.startsWith('--')) {
      return v.slice(2)
    }
  }
  return undefined
}

function extractPythonModuleName(args: readonly ShellWord[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const v = args[i].value
    if (v === '--') break
    if (v === '-m' && i + 1 < args.length) return args[i + 1].value
    if (v.startsWith('-m') && v.length > 2 && !v.startsWith('--')) return v.slice(2)
  }
  return undefined
}

function hasPositionalScriptOperand(prog: string, args: readonly ShellWord[]): boolean {
  const valueFlags = new Set([
    '-r',
    '--require',
    '--import',
    '--loader',
    '--conditions',
    '-C',
    '-I',
    '-W',
    '-X',
    '-m',
    '-c',
    '-e',
    '-p',
    '-f',
    '-d'
  ])
  for (let i = 0; i < args.length; i += 1) {
    const v = args[i].value
    if (v === '--') return i + 1 < args.length
    if (v === '-') return true
    if (prog === 'deno' || prog === 'bun') {
      if (v === 'run' || v === 'eval') return i + 1 < args.length
    }
    if (v.startsWith('-')) {
      if (valueFlags.has(v)) i += 1
      continue
    }
    return true
  }
  return false
}

function extractScpRsyncOperands(args: readonly ShellWord[]): string[] {
  const operands: string[] = []
  let endOfOptions = false
  for (let i = 0; i < args.length; i += 1) {
    const v = args[i].value
    if (!endOfOptions && v === '--') {
      endOfOptions = true
      continue
    }
    if (!endOfOptions && v.startsWith('-')) {
      if (SCP_RSYNC_VALUE_FLAGS.has(v)) {
        i += 1
      }
      continue
    }
    operands.push(v)
  }
  return operands
}

type PackageManagerSubcommand = {
  sub?: string
  next?: string
}

function extractPackageManagerSubcommand(
  prog: string,
  args: readonly ShellWord[]
): PackageManagerSubcommand {
  let cursor = 0
  while (cursor < args.length) {
    const v = args[cursor].value
    if (v === '--') {
      cursor += 1
      break
    }
    if (prog === 'pnpm' && (v === '--filter' || v === '-F' || v === '--dir' || v === '-C')) {
      cursor += 2
      continue
    }
    if (prog === 'npm' && (v === '-w' || v === '--workspace' || v === '--prefix' || v === '-C')) {
      cursor += 2
      continue
    }
    if ((prog === 'yarn' || prog === 'bun') && (v === '--cwd' || v === '--filter')) {
      cursor += 2
      continue
    }
    if (prog === 'cargo' && (v === '-C' || v === '--manifest-path')) {
      cursor += 2
      continue
    }
    if (v.startsWith('-')) {
      cursor += 1
      continue
    }
    break
  }
  const sub = args[cursor]?.value.toLowerCase()
  const next = args[cursor + 1]?.value.toLowerCase()
  return { sub, next }
}

function collectNetworkDirection(
  program: ShellProgram,
  state: { inbound: boolean; outbound: boolean },
  depth = 0
): void {
  if (depth > MAX_RECURSION_DEPTH) return

  for (const pipeline of program.pipelines) {
    for (let stageIndex = 0; stageIndex < pipeline.commands.length; stageIndex += 1) {
      const cmd = pipeline.commands[stageIndex]
      if (commandUsesDevNetPseudoDevice(cmd)) {
        state.inbound = true
        state.outbound = true
      }

      const unwrapped = unwrapSimpleCommand(cmd)
      const prog = unwrapped.program
      const args = unwrapped.args
      const hasStdin = hasInputRedirection(cmd.redirections) || stageIndex > 0

      if (prog === 'curl') {
        state.inbound = true
        if (hasInputRedirection(cmd.redirections)) state.outbound = true
        for (let i = 0; i < args.length; i += 1) {
          const arg = args[i]
          const v = arg.value
          const eqIdx = v.indexOf('=')
          const flagName = eqIdx >= 0 ? v.slice(0, eqIdx) : v
          if (CURL_OUTBOUND_LONG_FLAGS.has(flagName)) {
            state.outbound = true
          }
          if (!v.startsWith('--') && /^-[dFTHKbuAeG]/.test(v)) {
            state.outbound = true
          }
          if (/^-[A-Za-z]+$/.test(v) && /[dFTHKbuAeG]/.test(v.slice(1))) {
            state.outbound = true
          }
          if (
            (v === '-X' || v === '--request' || (/^-[A-Za-z]+$/.test(v) && v.endsWith('X'))) &&
            i + 1 < args.length &&
            isOutboundHttpMethod(args[i + 1].value)
          ) {
            state.outbound = true
          }
          if (!v.startsWith('--') && v.startsWith('-X') && v.length > 2) {
            if (isOutboundHttpMethod(v.slice(2))) state.outbound = true
          }
          if (v.startsWith('--request=') && isOutboundHttpMethod(v.slice('--request='.length))) {
            state.outbound = true
          }
          if (
            arg.hasExpansion ||
            arg.substitutions.length > 0 ||
            v.includes('?') ||
            v.startsWith('@')
          ) {
            state.outbound = true
          }
        }
      } else if (prog === 'wget') {
        state.inbound = true
        if (hasInputRedirection(cmd.redirections)) state.outbound = true
        for (let i = 0; i < args.length; i += 1) {
          const arg = args[i]
          const v = arg.value
          const eqIdx = v.indexOf('=')
          const flagName = eqIdx >= 0 ? v.slice(0, eqIdx) : v
          if (WGET_OUTBOUND_LONG_FLAGS.has(flagName)) {
            state.outbound = true
          }
          if (!v.startsWith('--') && /^-[Ui]/.test(v)) {
            state.outbound = true
          }
          if (v === '--method' && i + 1 < args.length && isOutboundHttpMethod(args[i + 1].value)) {
            state.outbound = true
          }
          if (v.startsWith('--method=') && isOutboundHttpMethod(v.slice('--method='.length))) {
            state.outbound = true
          }
          if (arg.hasExpansion || arg.substitutions.length > 0 || v.includes('?')) {
            state.outbound = true
          }
        }
      } else if (prog === 'http' || prog === 'xh') {
        state.inbound = true
        if (hasStdin) state.outbound = true
        for (const arg of args) {
          const v = arg.value
          if (
            isOutboundHttpMethod(v) ||
            arg.hasExpansion ||
            arg.substitutions.length > 0 ||
            v.includes('?') ||
            (!v.startsWith('-') &&
              !/^https?:\/\//i.test(v) &&
              (/^[A-Za-z0-9_-]+:(?!=)/.test(v) || /^[A-Za-z0-9_.-]+(?:==|:=|=|@)/.test(v)))
          ) {
            state.outbound = true
          }
        }
      } else if (prog === 'fetch' || prog === 'aria2c' || prog === 'lynx') {
        state.inbound = true
        if (
          args.some(
            (arg) =>
              arg.hasExpansion ||
              arg.substitutions.length > 0 ||
              arg.value.includes('?') ||
              arg.value === '--header' ||
              arg.value.startsWith('--header=')
          )
        ) {
          state.outbound = true
        }
      } else if (prog === 'git') {
        const parsedGit = parseGitCommand(args)
        const sub = parsedGit.subcommand
        if (
          sub === 'fetch' ||
          sub === 'pull' ||
          sub === 'clone' ||
          sub === 'ls-remote' ||
          sub === 'submodule'
        ) {
          state.inbound = true
        } else if (sub === 'push' || sub === 'send-email') {
          state.outbound = true
        }
      } else if (prog === 'gh') {
        const positionals = args
          .filter((a) => !a.value.startsWith('-'))
          .map((a) => a.value.toLowerCase())
        const first = positionals[0]
        const second = positionals[1]
        if (first === 'api') {
          state.inbound = true
          const hasMutationOrExfil = args.some((a, idx) => {
            const v = a.value
            if (
              v === '-f' ||
              v === '-F' ||
              v === '-H' ||
              v === '--field' ||
              v === '--raw-field' ||
              v === '--input' ||
              v === '--header' ||
              v.startsWith('--field=') ||
              v.startsWith('--raw-field=') ||
              v.startsWith('--input=') ||
              v.startsWith('--header=') ||
              (!v.startsWith('--') && /^-[fFH]/.test(v)) ||
              a.hasExpansion ||
              a.substitutions.length > 0 ||
              v.includes('?')
            ) {
              return true
            }
            if ((v === '-X' || v === '--method') && idx + 1 < args.length) {
              return isOutboundHttpMethod(args[idx + 1].value)
            }
            if (v.startsWith('--method=')) {
              return isOutboundHttpMethod(v.slice('--method='.length))
            }
            if (!v.startsWith('--') && v.startsWith('-X') && v.length > 2) {
              return isOutboundHttpMethod(v.slice(2))
            }
            return false
          })
          if (hasMutationOrExfil) state.outbound = true
        } else if (second !== undefined && GH_OUTBOUND_ACTIONS.has(second)) {
          state.outbound = true
        } else if (first !== undefined) {
          state.inbound = true
          if (args.some((a) => a.hasExpansion || a.substitutions.length > 0)) {
            state.outbound = true
          }
        }
      } else if (CLOUD_NETWORK_CLI_PROGRAMS.has(prog) || BIDIRECTIONAL_NET_PROGRAMS.has(prog)) {
        state.inbound = true
        state.outbound = true
      } else if (prog === 'openssl') {
        if (args.some((a) => a.value === 's_client')) {
          state.inbound = true
          state.outbound = true
        }
      } else if (prog === 'docker' || prog === 'podman' || prog === 'nerdctl') {
        let cursor = 0
        while (cursor < args.length) {
          const v = args[cursor].value
          if (v === '--') {
            cursor += 1
            break
          }
          if (DOCKER_GLOBAL_VALUE_FLAGS.has(v)) {
            cursor += 2
            continue
          }
          if (v.startsWith('-')) {
            cursor += 1
            continue
          }
          break
        }
        const sub = args[cursor]?.value.toLowerCase()
        const subArgs = args.slice(cursor + 1).map((a) => a.value.toLowerCase())
        if (sub === 'push' || sub === 'login') {
          state.outbound = true
        } else if (sub === 'pull' || sub === 'search') {
          state.inbound = true
        } else if (
          (sub === 'build' || sub === 'buildx' || sub === 'compose' || sub === 'manifest') &&
          (subArgs.includes('--push') || subArgs.includes('push'))
        ) {
          state.outbound = true
        }
      } else if (prog === 'scp' || prog === 'sftp' || prog === 'rsync') {
        const operands = extractScpRsyncOperands(args)
        if (operands.length >= 2) {
          const dest = operands[operands.length - 1]
          const sources = operands.slice(0, -1)
          if (isRemoteScpOperand(dest)) state.outbound = true
          if (sources.some(isRemoteScpOperand)) state.inbound = true
        } else if (prog === 'sftp' || operands.some(isRemoteScpOperand)) {
          state.inbound = true
          state.outbound = true
        }
      } else if (
        prog === 'npm' ||
        prog === 'pnpm' ||
        prog === 'yarn' ||
        prog === 'bun' ||
        prog === 'pip' ||
        prog === 'pip3' ||
        prog === 'cargo'
      ) {
        if (prog === 'bun') {
          const code = extractInlineCodeForInterpreter(prog, args)
          if (code !== undefined) {
            if (
              INLINE_NETWORK_FETCH_RE.test(code) ||
              INLINE_OUTBOUND_NET_RE.test(code) ||
              INLINE_ANY_NETWORK_RE.test(code)
            ) {
              state.inbound = true
              state.outbound = true
            }
          } else {
            const { sub, next } = extractPackageManagerSubcommand(prog, args)
            const isBunVerifyScript =
              (sub !== undefined && VERIFY_SCRIPT_RE.test(sub)) ||
              (sub === 'run' && next !== undefined && VERIFY_SCRIPT_RE.test(next))
            if (sub === 'publish') {
              state.outbound = true
            } else if (
              sub === 'install' ||
              sub === 'add' ||
              sub === 'update' ||
              sub === 'upgrade' ||
              sub === 'download' ||
              sub === 'dlx'
            ) {
              state.inbound = true
            } else if (!isBunVerifyScript && (hasPositionalScriptOperand(prog, args) || hasStdin)) {
              state.outbound = true
            }
          }
        } else {
          const { sub } = extractPackageManagerSubcommand(prog, args)
          if (sub === 'publish') state.outbound = true
          else if (
            sub === 'install' ||
            sub === 'add' ||
            sub === 'update' ||
            sub === 'upgrade' ||
            sub === 'download' ||
            sub === 'dlx'
          ) {
            state.inbound = true
          }
        }
      } else if (SCRIPT_INTERPRETER_PROGRAMS.has(prog)) {
        const code = extractInlineCodeForInterpreter(prog, args)
        if (code !== undefined) {
          if (
            INLINE_NETWORK_FETCH_RE.test(code) ||
            INLINE_OUTBOUND_NET_RE.test(code) ||
            INLINE_ANY_NETWORK_RE.test(code)
          ) {
            state.inbound = true
            state.outbound = true
          }
        } else if (prog.startsWith('python') && extractPythonModuleName(args) !== undefined) {
          const mod = extractPythonModuleName(args)?.toLowerCase()
          if (mod && PYTHON_NET_MODULES.has(mod)) {
            state.inbound = true
            state.outbound = true
          }
        } else {
          const isNodeTestRunner =
            prog === 'node' && args.some((arg) => arg.value === '--test') && !hasStdin
          if (!isNodeTestRunner && (hasPositionalScriptOperand(prog, args) || hasStdin)) {
            // Opaque script file or piped stdin cannot be statically proven network-free;
            // conservatively classify as outbound so dual-tainted Lethal Trifecta sessions
            // require approval without falsely tainting clean sessions as inbound-untrusted.
            state.outbound = true
          }
        }
      } else if (OPAQUE_SHELL_SCRIPT_PROGRAMS.has(prog) && unwrapped.nestedCommands.length === 0) {
        if (
          prog === 'source' ||
          prog === '.' ||
          hasPositionalScriptOperand(prog, args) ||
          hasStdin
        ) {
          state.outbound = true
        }
      }

      for (const nested of [...cmd.substitutions, ...unwrapped.nestedCommands]) {
        collectNetworkDirection(analyzeShellCommand(nested).program, state, depth + 1)
      }
    }
  }
}

function extractNetworkDirectionFromProgram(program: ShellProgram): BashNetworkDirection {
  const state = { inbound: false, outbound: false }
  collectNetworkDirection(program, state)
  if (state.inbound && state.outbound) return 'both'
  if (state.inbound) return 'inbound'
  if (state.outbound) return 'outbound'
  return 'none'
}

/**
 * Classifies whether a shell command performs inbound external network ingestion,
 * outbound data transmission, both, or no network I/O. Intended for Lethal Trifecta
 * taint tracking and exfiltration gating.
 */
function extractBashNetworkDirection(command: string): BashNetworkDirection {
  return analyzeShellCommand(command).networkDirection
}

export { extractBashNetworkDirection, extractNetworkDirectionFromProgram }
