import type { ToolCall } from '@mico/agent-core'
import * as z from 'zod'

import type { ToolOperation } from '../../../ports/tool-contract'
import type { WorkspacePath } from '../../../workspace/fs/path-policy'
import { analyzeShellCommand, normalizeRootProgram, type AnalyzedShellCommand } from '../../shell'
import { isRestrictedCommand } from '../permission-policy'

const NonEmptyStringSchema = z.string().min(1)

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

const FORBIDDEN_GIT_PREFIX_SUBCOMMANDS = new Set([
  'config',
  'remote',
  'worktree',
  'submodule',
  'init'
])

function isForbiddenGitBashPrefix({ simpleTokens, gitAccess }: AnalyzedShellCommand): boolean {
  if (gitAccess.writeScope === 'config' || gitAccess.isRemote) return true
  if (simpleTokens && simpleTokens.length >= 2 && normalizeRootProgram(simpleTokens[0]) === 'git') {
    if (FORBIDDEN_GIT_PREFIX_SUBCOMMANDS.has(simpleTokens[1].toLowerCase())) return true
  }
  return gitAccess.subcommands.some((sub) => FORBIDDEN_GIT_PREFIX_SUBCOMMANDS.has(sub))
}

function extractMcpToolName(call: ToolCall): string {
  const parsed = NonEmptyStringSchema.safeParse(call.input.tool)
  return parsed.success ? parsed.data : call.toolName
}

function parseMcpToolKey(value: string): { serverId: string; toolName: string } | null {
  const separator = value.indexOf(':')
  if (separator <= 0 || separator >= value.length - 1) return null
  const serverId = value.slice(0, separator).trim()
  const toolName = value.slice(separator + 1).trim()
  if (!serverId || !toolName) return null
  return { serverId, toolName }
}

function getMcpSchemaDigest(operation: ToolOperation): string | undefined {
  if (operation.kind !== 'mcp') return undefined
  return (operation.schemaDigest ?? operation.server.schemaDigest)?.trim() || undefined
}

function canReuseApproval(operation: ToolOperation, target?: WorkspacePath): boolean {
  if (target?.isProtected || target?.isSensitiveCredential || target?.isDeniedRead) return false
  return operation.kind !== 'command' || !isRestrictedCommand(operation)
}

/** Rules and grants match actual arguments, even if a tool reports a weaker operation. */
function resolveGrantCandidate(call: ToolCall, operation: ToolOperation, target?: WorkspacePath) {
  if (!canReuseApproval(operation, target)) return undefined
  switch (operation.kind) {
    case 'command': {
      const command = NonEmptyStringSchema.safeParse(call.input.command)
      if (!command.success) return undefined
      const analyzed = analyzeShellCommand(command.data)
      const { simpleTokens, gitAccess, intentResult } = analyzed
      if (
        !simpleTokens?.length ||
        analyzed.isDestructive ||
        intentResult.intent === 'dangerous' ||
        gitAccess.writeScope === 'config' ||
        gitAccess.isRemote
      )
        return undefined
      return { kind: 'bash_prefix' as const, tokens: simpleTokens, analyzed }
    }
    case 'file-write':
      return target && { kind: 'file_dir' as const, target }
    case 'mcp': {
      const toolName = extractMcpToolName(call)
      return {
        kind: 'mcp_tool' as const,
        key: `${operation.server.serverId}:${toolName}`,
        serverName: operation.server.serverName,
        toolName,
        schemaDigest: getMcpSchemaDigest(operation)
      }
    }
    default:
      return undefined
  }
}

/** New prefixes are narrower than the commands allowed to match them (e.g. Git heredocs). */
function isAllowedBashPrefix(analyzed: AnalyzedShellCommand): boolean {
  return (
    analyzed.normalizedGrantPrefix !== null &&
    !analyzed.isDestructive &&
    analyzed.intentResult.intent !== 'dangerous' &&
    !isForbiddenGitBashPrefix(analyzed)
  )
}

function isAllowedSessionPrefix(
  analyzed: AnalyzedShellCommand,
  tokens: readonly string[]
): boolean {
  return (
    tokens.length > 0 &&
    !FORBIDDEN_BASH_PREFIX_ROOTS.has(normalizeRootProgram(tokens[0])) &&
    isAllowedBashPrefix(analyzed)
  )
}

export {
  canReuseApproval,
  extractMcpToolName,
  getMcpSchemaDigest,
  isAllowedBashPrefix,
  isAllowedSessionPrefix,
  parseMcpToolKey,
  resolveGrantCandidate
}
