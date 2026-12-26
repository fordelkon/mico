import { realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path'

import type { ToolCall } from '@mico/agent-core'
import type { CommandIntent, PermissionSessionRule, SuggestedSessionRule } from '@mico/protocol'
import * as z from 'zod'

import type { ToolOperation } from '../../ports/tool-contract'
import {
  isProtectedWorkspaceFileName,
  isSensitiveCredentialPath,
  resolveWorkspacePath,
  type WorkspacePath
} from '../../workspace/fs/path-policy'
import { classifyBashCommandIntent } from '../shell'

const NonEmptyStringSchema = z.string().min(1)
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/

const FORBIDDEN_BASH_PREFIX_ROOTS = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'ash',
  'fish',
  'csh',
  'tcsh',
  'eval',
  'exec',
  'source',
  '.',
  'sudo',
  'su',
  'doas',
  'rm',
  'dd',
  'mkfs',
  'chmod',
  'chown',
  'curl',
  'wget',
  'ssh',
  'scp',
  'sftp',
  'nc',
  'ncat',
  'netcat',
  'socat',
  'powershell',
  'pwsh',
  'cmd'
])

const SUBCOMMAND_CLI_ROOTS = new Set([
  'git',
  'pnpm',
  'npm',
  'yarn',
  'bun',
  'cargo',
  'go',
  'docker',
  'kubectl',
  'make',
  'python',
  'python3',
  'node',
  'deno',
  'uv',
  'pip',
  'pip3',
  'gh'
])

function normalizeRootProgram(token: string): string {
  return basename(token)
    .replace(/\.exe$/i, '')
    .toLowerCase()
}

/**
 * Extracts argv tokens for a single simple shell command with no compound operators,
 * pipelines, redirections, subshells, substitutions, expansions, or leading env overrides.
 * Returns `null` for any complex or ambiguous shell construct (fail-closed).
 */
function extractSimpleBashTokens(command: string): readonly string[] | null {
  const trimmed = command.trim()
  if (!trimmed) return null
  const tokens: string[] = []
  let index = 0

  while (index < trimmed.length) {
    while (index < trimmed.length && (trimmed[index] === ' ' || trimmed[index] === '\t')) {
      index += 1
    }
    if (index >= trimmed.length) break

    let word = ''
    let hadQuoted = false
    while (index < trimmed.length) {
      const ch = trimmed[index]
      if (ch === ' ' || ch === '\t') break
      if (
        ch === '|' ||
        ch === '&' ||
        ch === ';' ||
        ch === '(' ||
        ch === ')' ||
        ch === '<' ||
        ch === '>' ||
        ch === '\n' ||
        ch === '\r' ||
        ch === '`' ||
        ch === '$'
      ) {
        return null
      }
      if (ch === '\\') {
        if (index + 1 >= trimmed.length || trimmed[index + 1] === '\n') return null
        word += trimmed[index + 1]
        index += 2
        continue
      }
      if (ch === "'") {
        hadQuoted = true
        index += 1
        while (index < trimmed.length && trimmed[index] !== "'") {
          word += trimmed[index]
          index += 1
        }
        if (index >= trimmed.length) return null
        index += 1
        continue
      }
      if (ch === '"') {
        hadQuoted = true
        index += 1
        while (index < trimmed.length && trimmed[index] !== '"') {
          const inner = trimmed[index]
          if (inner === '`' || inner === '$') return null
          if (inner === '\\') {
            if (index + 1 >= trimmed.length) return null
            const next = trimmed[index + 1]
            if (next === '\n') return null
            if (next === '"' || next === '\\') {
              word += next
              index += 2
              continue
            }
            word += inner + next
            index += 2
            continue
          }
          word += inner
          index += 1
        }
        if (index >= trimmed.length) return null
        index += 1
        continue
      }
      word += ch
      index += 1
    }

    if (tokens.length === 0 && !hadQuoted && ENV_ASSIGNMENT_RE.test(word)) {
      return null
    }
    tokens.push(word)
  }

  return tokens.length > 0 ? tokens : null
}

async function resolveCanonicalDirectory(cwd: string): Promise<string> {
  const lexical = resolve(cwd)
  try {
    return await realpath(lexical)
  } catch {
    return lexical
  }
}

function isWithinDirectory(baseDir: string, candidatePath: string): boolean {
  const rel = relative(baseDir, candidatePath)
  return (
    rel === '' ||
    (!rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) &&
      rel !== '..' &&
      !isAbsolute(rel))
  )
}

function extractMcpToolName(call: ToolCall): string {
  const parsed = NonEmptyStringSchema.safeParse(call.input.tool)
  return parsed.success ? parsed.data : call.toolName
}

type StoredBashPrefixRule = {
  readonly scope: 'bash_prefix'
  readonly value: string
  readonly tokens: readonly string[]
  readonly canonicalCwd: string
}

type StoredFileDirRule = {
  readonly scope: 'file_dir'
  readonly value: string
  readonly canonicalCwd: string
  readonly canonicalDir: string
}

type StoredMcpToolRule = {
  readonly scope: 'mcp_tool'
  readonly value: string
  readonly serverId: string
  readonly toolName: string
}

type StoredSessionRule = StoredBashPrefixRule | StoredFileDirRule | StoredMcpToolRule

/**
 * Narrow, session-scoped approval rules.
 * - `bash_prefix`: strictly bound to canonical `cwd`; never matches compound commands or `dangerous` intent.
 * - `file_dir`: strictly bound to canonical `cwd`; never auto-approves protected or sensitive paths.
 * - `mcp_tool`: matches exact `${serverId}:${toolName}`; never crosses servers.
 */
class SessionApprovalRules {
  readonly #rules: StoredSessionRule[] = []

  async addRule(cwd: string, rule: PermissionSessionRule): Promise<boolean> {
    const trimmedValue = rule.value.trim()
    if (!trimmedValue) return false

    if (rule.scope === 'bash_prefix') {
      const tokens = extractSimpleBashTokens(trimmedValue)
      if (!tokens || tokens.length === 0) return false
      if (FORBIDDEN_BASH_PREFIX_ROOTS.has(normalizeRootProgram(tokens[0]))) return false
      if (classifyBashCommandIntent(trimmedValue).intent === 'dangerous') return false
      const canonicalCwd = await resolveCanonicalDirectory(cwd)
      const normalizedValue = tokens.join(' ')
      const exists = this.#rules.some(
        (existing) =>
          existing.scope === 'bash_prefix' &&
          existing.canonicalCwd === canonicalCwd &&
          existing.tokens.length === tokens.length &&
          existing.tokens.every((token, index) => token === tokens[index])
      )
      if (!exists) {
        this.#rules.push({
          scope: 'bash_prefix',
          value: normalizedValue,
          tokens,
          canonicalCwd
        })
      }
      return true
    }

    if (rule.scope === 'file_dir') {
      const canonicalCwd = await resolveCanonicalDirectory(cwd)
      let resolved: WorkspacePath
      try {
        resolved = await resolveWorkspacePath(cwd, trimmedValue, { allowMissing: true })
      } catch {
        return false
      }
      if (resolved.isProtected || resolved.isSensitiveCredential) return false
      const exists = this.#rules.some(
        (existing) =>
          existing.scope === 'file_dir' &&
          existing.canonicalCwd === canonicalCwd &&
          existing.canonicalDir === resolved.canonical
      )
      if (!exists) {
        this.#rules.push({
          scope: 'file_dir',
          value: trimmedValue,
          canonicalCwd,
          canonicalDir: resolved.canonical
        })
      }
      return true
    }

    const separator = trimmedValue.indexOf(':')
    if (separator <= 0 || separator >= trimmedValue.length - 1) return false
    const serverId = trimmedValue.slice(0, separator).trim()
    const toolName = trimmedValue.slice(separator + 1).trim()
    if (!serverId || !toolName) return false
    const canonicalValue = `${serverId}:${toolName}`
    const exists = this.#rules.some(
      (existing) =>
        existing.scope === 'mcp_tool' &&
        existing.serverId === serverId &&
        existing.toolName === toolName
    )
    if (!exists) {
      this.#rules.push({
        scope: 'mcp_tool',
        value: canonicalValue,
        serverId,
        toolName
      })
    }
    return true
  }

  async matches(
    call: ToolCall,
    cwd: string,
    operation: ToolOperation,
    target?: WorkspacePath
  ): Promise<PermissionSessionRule | undefined> {
    if (this.#rules.length === 0) return undefined

    if (operation.kind === 'command') {
      if (operation.intent === 'dangerous') return undefined
      const parsedCommand = NonEmptyStringSchema.safeParse(call.input.command)
      if (!parsedCommand.success) return undefined
      if (classifyBashCommandIntent(parsedCommand.data).intent === 'dangerous') return undefined
      const commandTokens = extractSimpleBashTokens(parsedCommand.data)
      if (!commandTokens) return undefined
      const canonicalCwd = await resolveCanonicalDirectory(cwd)
      for (const rule of this.#rules) {
        if (rule.scope !== 'bash_prefix') continue
        if (rule.canonicalCwd !== canonicalCwd) continue
        if (commandTokens.length < rule.tokens.length) continue
        if (rule.tokens.every((token, index) => commandTokens[index] === token)) {
          return { scope: 'bash_prefix', value: rule.value }
        }
      }
      return undefined
    }

    if (operation.kind === 'file-write') {
      if (!target || target.isProtected || target.isSensitiveCredential || target.isDeniedRead) {
        return undefined
      }
      const canonicalCwd = await resolveCanonicalDirectory(cwd)
      for (const rule of this.#rules) {
        if (rule.scope !== 'file_dir') continue
        if (rule.canonicalCwd !== canonicalCwd) continue
        if (isWithinDirectory(rule.canonicalDir, target.canonical)) {
          return { scope: 'file_dir', value: rule.value }
        }
      }
      return undefined
    }

    if (operation.kind === 'mcp') {
      const mcpToolName = extractMcpToolName(call)
      for (const rule of this.#rules) {
        if (rule.scope !== 'mcp_tool') continue
        if (rule.serverId === operation.server.serverId && rule.toolName === mcpToolName) {
          return { scope: 'mcp_tool', value: rule.value }
        }
      }
      return undefined
    }

    return undefined
  }

  list(): readonly PermissionSessionRule[] {
    return this.#rules.map(({ scope, value }) => ({ scope, value }))
  }

  clear(): void {
    this.#rules.length = 0
  }
}

function suggestBashPrefixRule(
  command: string,
  intent: CommandIntent | undefined
): SuggestedSessionRule | undefined {
  if (intent === 'dangerous') return undefined
  if (classifyBashCommandIntent(command).intent === 'dangerous') return undefined
  const tokens = extractSimpleBashTokens(command)
  if (!tokens || tokens.length === 0) return undefined
  const root = normalizeRootProgram(tokens[0])
  if (FORBIDDEN_BASH_PREFIX_ROOTS.has(root)) return undefined

  let prefixTokens: readonly string[]
  if (SUBCOMMAND_CLI_ROOTS.has(root)) {
    if (tokens.length < 2 || tokens[1].startsWith('-')) return undefined
    if (tokens[1] === 'run' && tokens.length >= 3 && !tokens[2].startsWith('-')) {
      prefixTokens = tokens.slice(0, 3)
    } else {
      prefixTokens = tokens.slice(0, 2)
    }
  } else {
    prefixTokens = [tokens[0]]
  }

  const value = prefixTokens.join(' ')
  if (value.length > 512) return undefined
  return {
    scope: 'bash_prefix',
    value,
    label: `Allow "${value}" commands in this workspace`
  }
}

function suggestSessionRule(
  call: ToolCall,
  cwd: string,
  operation: ToolOperation,
  target?: WorkspacePath,
  hookAskReason?: string
): SuggestedSessionRule | undefined {
  if (hookAskReason !== undefined) return undefined

  if (operation.kind === 'command') {
    const parsedCommand = NonEmptyStringSchema.safeParse(call.input.command)
    if (!parsedCommand.success) return undefined
    return suggestBashPrefixRule(parsedCommand.data, operation.intent)
  }

  if (operation.kind === 'file-write') {
    if (!target || target.isProtected || target.isSensitiveCredential || target.isDeniedRead) {
      return undefined
    }
    const relFile = relative(resolve(cwd), target.path)
    if (!relFile || relFile.startsWith('..') || isAbsolute(relFile)) return undefined
    const relDir = dirname(relFile).replaceAll('\\', '/')
    const normalizedDir = relDir === '' || relDir === '.' ? '.' : relDir
    if (
      normalizedDir !== '.' &&
      (isProtectedWorkspaceFileName(basename(normalizedDir)) ||
        isSensitiveCredentialPath(normalizedDir))
    ) {
      return undefined
    }
    return {
      scope: 'file_dir',
      value: normalizedDir,
      label:
        normalizedDir === '.'
          ? 'Allow file edits in this workspace'
          : `Allow file edits in ${normalizedDir}/`
    }
  }

  if (operation.kind === 'mcp') {
    const mcpToolName = extractMcpToolName(call)
    const value = `${operation.server.serverId}:${mcpToolName}`
    if (value.length > 512) return undefined
    return {
      scope: 'mcp_tool',
      value,
      label: `Allow ${operation.server.serverName}:${mcpToolName} in this session`
    }
  }

  return undefined
}

export { extractSimpleBashTokens, SessionApprovalRules, suggestSessionRule }
