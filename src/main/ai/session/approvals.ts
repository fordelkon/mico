import { randomUUID } from 'node:crypto'
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path'

import { classifyBashCommandIntent, type ToolApprovalRequest } from '@mico/coding-agent'
import type { PermissionResponse, ToolPermissionData } from '@mico/coding-agent/contracts'
import * as z from 'zod'

type PermissionSessionRule = NonNullable<PermissionResponse['sessionRule']>
type SuggestedSessionRule = NonNullable<ToolPermissionData['suggestedSessionRule']>
type ApprovalToolInput = ToolPermissionData['input']

type ToolApprovalDecision =
  | {
      approved: true
      sessionRule?: PermissionSessionRule
      modifiedInput?: ApprovalToolInput
    }
  | {
      approved: false
      feedback?: string
    }

type ToolApprovalOutcome = boolean | ToolApprovalDecision

type PendingApprovalRequest = ToolApprovalRequest & {
  ownerId: string
  sessionId: string
  requestId: string
}

type PendingPermission = {
  ownerId: string
  isDangerous: boolean
  settle: (state: 'approved' | 'denied' | 'cancelled', outcome?: ToolApprovalDecision) => void
}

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

const PROTECTED_PATH_SEGMENTS = new Set([
  '.git',
  '.mico',
  '.claude',
  '.vscode',
  '.husky',
  '.github',
  '.cursor',
  '.codex',
  '.pi',
  '.agents',
  '.gemini',
  '.devcontainer',
  '.idea',
  '.direnv'
])

const PROTECTED_FILE_BASENAMES = new Set([
  '.env',
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  '.netrc',
  '.pypirc',
  '.gitmodules',
  '.gitattributes',
  '.gitconfig',
  '.envrc',
  'package.json',
  'makefile',
  'gnumakefile',
  'justfile',
  'pyproject.toml',
  'setup.py',
  'setup.cfg',
  'conftest.py',
  'cargo.toml',
  'pnpm-workspace.yaml',
  '.pre-commit-config.yaml',
  'agents.md',
  'agents.override.md',
  'claude.md'
])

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
            if (index + 1 >= trimmed.length || trimmed[index + 1] === '\n') return null
            const next = trimmed[index + 1]
            word += next === '"' || next === '\\' ? next : inner + next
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

    if (tokens.length === 0 && !hadQuoted && ENV_ASSIGNMENT_RE.test(word)) return null
    tokens.push(word)
  }

  return tokens.length > 0 ? tokens : null
}

function isProtectedRelativePath(relPath: string): boolean {
  const segments = relPath
    .split(/[\\/]/)
    .filter(Boolean)
    .map((segment) => segment.normalize('NFKC').toLowerCase())
  if (segments.some((segment) => PROTECTED_PATH_SEGMENTS.has(segment))) return true
  const fileName = segments[segments.length - 1]
  if (!fileName) return false
  return (
    fileName === '.env' ||
    fileName.startsWith('.env.') ||
    fileName.startsWith('.yarnrc.') ||
    PROTECTED_FILE_BASENAMES.has(fileName)
  )
}

function resolveRequestIntent(request: ToolApprovalRequest): ToolPermissionData['intent'] {
  if (request.intent !== undefined) return request.intent
  if (request.toolName !== 'Bash') return undefined
  const parsedCommand = NonEmptyStringSchema.safeParse(request.input.command)
  if (!parsedCommand.success) return undefined
  return classifyBashCommandIntent(parsedCommand.data).intent
}

function deriveSuggestedSessionRule(
  request: ToolApprovalRequest,
  intent: ToolPermissionData['intent']
): SuggestedSessionRule | undefined {
  if (intent === 'dangerous') return undefined
  if (request.suggestedSessionRule !== undefined) {
    return { ...request.suggestedSessionRule }
  }

  if (request.mcp) {
    const parsedTool = NonEmptyStringSchema.safeParse(request.input.tool)
    const mcpToolName = parsedTool.success ? parsedTool.data : request.toolName
    const value = `${request.mcp.serverId}:${mcpToolName}`
    if (value.length > 512) return undefined
    return {
      scope: 'mcp_tool',
      value,
      label: `Allow ${request.mcp.serverName}:${mcpToolName} in this session`
    }
  }

  if (request.toolName === 'Bash') {
    const parsedCommand = NonEmptyStringSchema.safeParse(request.input.command)
    if (!parsedCommand.success) return undefined
    if (classifyBashCommandIntent(parsedCommand.data).intent === 'dangerous') return undefined
    const tokens = extractSimpleBashTokens(parsedCommand.data)
    if (!tokens || tokens.length === 0) return undefined
    const root = basename(tokens[0])
      .replace(/\.exe$/i, '')
      .toLowerCase()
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

  if (request.toolName === 'Write' || request.toolName === 'Edit') {
    const parsedPath = NonEmptyStringSchema.safeParse(request.input.file_path)
    if (!parsedPath.success) return undefined
    const workspaceRoot = resolve(request.cwd)
    const resolvedTarget = resolve(workspaceRoot, parsedPath.data)
    const relPath = relative(workspaceRoot, resolvedTarget)
    if (!relPath || relPath.startsWith('..') || isAbsolute(relPath)) return undefined
    if (isProtectedRelativePath(relPath)) return undefined
    const relDir = dirname(relPath).replaceAll('\\', '/')
    const normalizedDir = relDir === '' || relDir === '.' ? '.' : relDir
    if (normalizedDir !== '.' && isProtectedRelativePath(normalizedDir)) return undefined
    return {
      scope: 'file_dir',
      value: normalizedDir,
      label:
        normalizedDir === '.'
          ? 'Allow file edits in this workspace'
          : `Allow file edits in ${normalizedDir}/`
    }
  }

  return undefined
}

/** Pending approvals are process-local and never replayed from persisted transcripts. */
class ToolApprovals {
  readonly #pending = new Map<string, PendingPermission>()

  readonly requestOutcome = (
    request: PendingApprovalRequest,
    signal: AbortSignal,
    emit: (data: ToolPermissionData) => void
  ): Promise<ToolApprovalOutcome> => {
    signal.throwIfAborted()
    const intent = resolveRequestIntent(request)
    const suggestedSessionRule = deriveSuggestedSessionRule(request, intent)
    const data: ToolPermissionData = {
      approvalId: randomUUID(),
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      input: structuredClone(request.input),
      cwd: request.cwd,
      reason: request.reason,
      state: 'pending'
    }
    if (request.mcp) data.mcp = { ...request.mcp }
    if (intent !== undefined) data.intent = intent
    if (suggestedSessionRule !== undefined) data.suggestedSessionRule = suggestedSessionRule
    if (request.allowEditInput !== undefined) {
      data.allowEditInput = request.allowEditInput
    } else if (
      request.toolName === 'Bash' ||
      request.toolName === 'Write' ||
      request.toolName === 'Edit' ||
      request.mcp !== undefined
    ) {
      data.allowEditInput = true
    }

    return new Promise((resolvePromise, reject) => {
      const abort = (): void => settle('cancelled')
      const settle = (
        state: 'approved' | 'denied' | 'cancelled',
        outcome?: ToolApprovalDecision
      ): void => {
        if (!this.#pending.delete(data.approvalId)) return
        signal.removeEventListener('abort', abort)
        try {
          emit({ ...data, state })
        } catch {
          reject(
            new Error('Could not deliver the approval decision. The operation was not executed.')
          )
          return
        }
        if (state === 'cancelled') reject(signal.reason)
        else resolvePromise(outcome ?? { approved: state === 'approved' })
      }
      this.#pending.set(data.approvalId, {
        ownerId: request.ownerId,
        isDangerous: intent === 'dangerous',
        settle
      })
      signal.addEventListener('abort', abort, { once: true })
      try {
        emit(data)
      } catch {
        this.#pending.delete(data.approvalId)
        signal.removeEventListener('abort', abort)
        reject(new Error('Could not request tool approval. The operation was not executed.'))
      }
      if (signal.aborted) abort()
    })
  }

  readonly request = (
    request: PendingApprovalRequest,
    signal: AbortSignal,
    emit: (data: ToolPermissionData) => void
  ): Promise<boolean> => {
    return this.requestOutcome(request, signal, emit).then((outcome) => {
      if (outcome === true) return true
      if (outcome === false) return false
      return outcome.approved
    })
  }

  respond(ownerId: string, response: PermissionResponse): void {
    const pending = this.#pending.get(response.approvalId)
    if (!pending || pending.ownerId !== ownerId)
      throw new Error(
        'This tool approval is not pending for this window. Return to the active conversation and review its current request.'
      )

    if (response.decision === 'allow') {
      pending.settle('approved', { approved: true })
      return
    }
    if (response.decision === 'allow_session_rule') {
      if (pending.isDangerous) {
        throw new Error('Session approval rules cannot be created for dangerous commands.')
      }
      if (!response.sessionRule) {
        throw new Error('A session rule is required when approving with allow_session_rule.')
      }
      pending.settle('approved', {
        approved: true,
        sessionRule: { ...response.sessionRule }
      })
      return
    }
    if (response.decision === 'modify_and_allow') {
      if (!response.modifiedInput) {
        throw new Error('Modified tool input is required when approving with modify_and_allow.')
      }
      pending.settle('approved', {
        approved: true,
        modifiedInput: structuredClone(response.modifiedInput)
      })
      return
    }

    const feedback = response.feedback?.trim() || undefined
    pending.settle('denied', feedback ? { approved: false, feedback } : { approved: false })
  }
}

export { ToolApprovals }
export type { PendingApprovalRequest, ToolApprovalDecision, ToolApprovalOutcome }
