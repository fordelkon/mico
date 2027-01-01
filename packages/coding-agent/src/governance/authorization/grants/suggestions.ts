import { basename, dirname, isAbsolute, relative, resolve } from 'node:path'

import type { ToolCall } from '@mico/agent-core'
import type { SuggestedApprovalGrant, SuggestedSessionRule } from '@mico/protocol'

import type { ToolOperation } from '../../../ports/tool-contract'
import {
  isProtectedWorkspaceFileName,
  isSensitiveCredentialPath,
  type WorkspacePath
} from '../../../workspace/fs/path-policy'
import { formatBashGrantToken, normalizeRootProgram } from '../../shell'
import { getMcpSchemaDigest, isAllowedSessionPrefix, resolveGrantCandidate } from './matcher'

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

function suggestBashPrefixRule(tokens: readonly string[]): SuggestedSessionRule | undefined {
  const root = normalizeRootProgram(tokens[0])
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

  const value = prefixTokens.map(formatBashGrantToken).join(' ')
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

  const candidate = resolveGrantCandidate(call, operation, target)
  if (!candidate) return undefined
  if (candidate.kind === 'bash_prefix') {
    if (!isAllowedSessionPrefix(candidate.analyzed, candidate.tokens)) return undefined
    return suggestBashPrefixRule(candidate.tokens)
  }

  if (candidate.kind === 'file_dir') {
    const relFile = relative(resolve(cwd), candidate.target.path)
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

  if (candidate.key.length > 512) return undefined
  return {
    scope: 'mcp_tool',
    value: candidate.key,
    label: `Allow calls to ${candidate.serverName}:${candidate.toolName}`
  }
}

function toSuggestedGrant(
  suggested: SuggestedSessionRule,
  operation: ToolOperation
): SuggestedApprovalGrant {
  const grant: SuggestedApprovalGrant = {
    scope: 'session',
    matcherKind: suggested.scope,
    matcherValue: suggested.value,
    label: suggested.label
  }
  const digest = getMcpSchemaDigest(operation)
  if (digest) grant.schemaDigest = digest
  return grant
}

export { suggestSessionRule, toSuggestedGrant }
