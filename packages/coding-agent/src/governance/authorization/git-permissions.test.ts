import { execFileSync } from 'node:child_process'
import { access, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import type { ToolOperation } from '../../ports/tool-contract'
import { createBashTool } from '../../tools/shell/bash-tool'
import type { BashExecOptions, BashOperations } from '../../tools/operations/types'
import { buildClassifierSharedPrefix } from './classifier/prompt-builder'
import type { RetainedIntentEntry } from './classifier/types'
import { authorizeTool, buildToolApprovalRequest } from './evaluator'
import { buildApprovalReason, canAutoApprove, canDelegateToClassifier } from './permission-policy'
import { SessionApprovalRules } from './grants/session-rules'
import { suggestSessionRule } from './grants/suggestions'
import type {
  PermissionClassificationRequest,
  PermissionClassificationVerdict,
  ToolApprovalOutcome,
  ToolApprovalRequest
} from './types'
import type { ApprovalGrantStorePort, StoredApprovalGrant } from '../../ports/session-store'
import type { SandboxPosture } from '../sandbox-posture'
import { analyzeShellCommand, defaultShellAnalyzer } from '../shell'
import { isMxcAvailable } from '../../tools/operations/sandbox/mxc'
import { isSeatbeltAvailable } from '../../tools/operations/sandbox/seatbelt'
import { createWorkspaceTools } from '../../runtime/tools/workspace-tools'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../test-helpers'

const WORKSPACE_SEATBELT_POSTURE: SandboxPosture = {
  engine: 'seatbelt',
  mode: 'workspace-write',
  networkPolicy: 'deny',
  failClosed: true,
  allowlistDomains: [],
  inWorktree: false
}

const READ_ONLY_SEATBELT_POSTURE: SandboxPosture = {
  ...WORKSPACE_SEATBELT_POSTURE,
  mode: 'read-only'
}

const ALLOWLIST_SEATBELT_POSTURE: SandboxPosture = {
  ...WORKSPACE_SEATBELT_POSTURE,
  networkPolicy: 'allowlist-proxy',
  allowlistDomains: ['github.com']
}

const UNRESTRICTED_SEATBELT_POSTURE: SandboxPosture = {
  ...WORKSPACE_SEATBELT_POSTURE,
  networkPolicy: 'unrestricted'
}

const CommandStringSchema = z.string()

function readRequestedCommand(request: ToolApprovalRequest): string {
  return CommandStringSchema.parse(request.input.command)
}

function makeIntent(seq: number, content: string): RetainedIntentEntry {
  return {
    seq,
    kind: 'user_message',
    content,
    createdAt: 1_700_000_000_000 + seq * 1_000
  }
}

function createRecordingBashOperations() {
  const calls: Array<{ command: string; cwd: string; options: BashExecOptions }> = []
  const operations: BashOperations = {
    async exec(command, cwd, options) {
      calls.push({ command, cwd, options })
      options.onStdout(`executed: ${command}\n`)
      return { exitCode: 0, timedOut: false }
    }
  }
  return { calls, operations }
}

function createInMemoryGrantStore() {
  const stored: StoredApprovalGrant[] = []
  let seq = 0
  const store: ApprovalGrantStorePort = {
    findMatchingGrant(input) {
      return (
        stored.find(
          (grant) =>
            grant.revokedAt === null &&
            grant.matcherKind === input.matcherKind &&
            grant.schemaDigest === (input.schemaDigest ?? '') &&
            (grant.matcherKind === 'bash_prefix'
              ? input.matcherValue === grant.matcherValue ||
                input.matcherValue.startsWith(`${grant.matcherValue} `)
              : grant.matcherValue === input.matcherValue)
        ) ?? null
      )
    },
    createGrant(input) {
      seq += 1
      const record: StoredApprovalGrant = {
        id: `grant-${seq}`,
        scope: input.scope,
        sessionId: input.sessionId ?? null,
        branchId: input.branchId ?? null,
        projectId: input.projectId ?? null,
        matcherKind: input.matcherKind,
        matcherValue: input.matcherValue,
        canonicalCwd: input.canonicalCwd ?? null,
        schemaDigest: input.schemaDigest ?? '',
        createdAt: 1_700_000_000_000 + seq,
        expiresAt: input.expiresAt ?? null,
        revokedAt: null,
        useCount: 0,
        lastUsedAt: null
      }
      stored.push(record)
      return record
    },
    recordUse(grantId) {
      const index = stored.findIndex((grant) => grant.id === grantId)
      if (index >= 0) {
        const prev = stored[index]!
        stored[index] = { ...prev, useCount: (prev.useCount ?? 0) + 1 }
      }
    },
    listGrants() {
      return [...stored]
    },
    revokeGrant() {
      return false
    },
    revokeAllGrants() {
      return 0
    },
    revokeBySchemaDrift() {
      return 0
    }
  }
  return { stored, store }
}

function gitSync(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null'
    }
  }).trim()
}

async function createTempGitWorkspace(prefix: string): Promise<string> {
  const cwd = await createTemporaryWorkspace(prefix)
  gitSync(cwd, ['init', '-b', 'main'])
  gitSync(cwd, ['config', 'user.name', 'Mico Test'])
  gitSync(cwd, ['config', 'user.email', 'mico-test@example.com'])
  gitSync(cwd, ['config', 'commit.gpgsign', 'false'])
  await writeFile(join(cwd, 'README.md'), '# temp repo\n')
  gitSync(cwd, ['add', 'README.md'])
  gitSync(cwd, ['commit', '-m', 'init'])
  return cwd
}

describe('Git permissions, execution grants, and sandbox enforcement', () => {
  afterEach(async () => {
    await removeTemporaryPaths()
  })

  it('user approves Windows commands when metadata sharing is off, then only standalone Git checks get read access', async () => {
    const cwd = await createTemporaryWorkspace('mico-mxc-approval-')
    const { operations, calls } = createRecordingBashOperations()
    const registry = createWorkspaceTools(cwd, {
      activeSandbox: 'mxc',
      sandboxPosture: { ...WORKSPACE_SEATBELT_POSTURE, engine: 'mxc' },
      operations: { bash: { ...operations, shell: 'cmd' } },
      autoAllowSafeCommands: false,
      requestApproval: async (request) =>
        readRequestedCommand(request) === 'git status -s'
          ? { approved: true, modifiedInput: { command: 'type .git\\config' } }
          : true
    })
    const signal = new AbortController().signal
    const cases = [
      ['git status', 'status'],
      ['git status -sb', 'status'],
      ['git --no-pager diff --staged --stat', 'diff'],
      ['git diff -- src/a.ts', 'diff'],
      ['git status -s', undefined],
      ['git status && type .git\\config', undefined],
      ['git status | more', undefined],
      ['git status > state', undefined],
      ['git -C ../other status', undefined],
      ['git -c color.ui=false status', undefined],
      ['git config --get credential.helper', undefined],
      ['git diff --ext-diff', undefined],
      ['git diff --no-index a b', undefined],
      ['git diff -- .git/config a', undefined],
      ['git diff -- .GIT/config', undefined],
      ['git diff -- src/../.git/config', undefined],
      ['git diff -- /.git/config', undefined],
      ['git add file && git commit -m "first"', undefined, 'metadata'],
      ['git add file && echo done', undefined],
      ["git commit -m 'change & type .git/config'", undefined],
      ['git status -- %USERPROFILE%', undefined],
      ['git status -- "x & type .git/config"', undefined]
    ] as const
    for (const [command, inspection, write] of cases) {
      const { result } = await registry.execute(
        { toolCallId: command, toolName: 'Bash', input: { command } },
        signal
      )
      expect(result.isError).toBe(false)
      const last = calls.at(-1)
      expect([last?.command, last?.options.gitInspection, last?.options.gitWriteAccess]).toEqual([
        command === 'git status -s' ? 'type .git\\config' : command,
        inspection,
        write
      ])
    }
  })

  it.runIf(isMxcAvailable())(
    'user approves Git writes when starting an MXC workspace, then separate calls can inspect, stage and commit',
    async () => {
      const cwd = await createTemporaryWorkspace('mico-mxc-init-')
      await writeFile(join(cwd, 'tracked.txt'), 'original\n')
      const prompted: string[] = []
      const registry = createWorkspaceTools(cwd, {
        approvalMode: 'ask',
        sandboxMode: 'workspace-write',
        activeSandbox: 'mxc',
        autoAllowSafeCommands: true,
        requestApproval: async (request) => {
          prompted.push(readRequestedCommand(request))
          return true
        }
      })
      const signal = new AbortController().signal
      async function run(command: string) {
        const { result } = await registry.execute(
          { toolCallId: command, toolName: 'Bash', input: { command } },
          signal
        )
        expect(result.isError).toBe(false)
        expect(result.output).not.toContain('Permission denied')
        return result.output
      }

      await run('git init')
      await expect(access(join(cwd, '.git', 'hooks', 'pre-commit.sample'))).rejects.toThrow(
        /ENOENT/
      )
      expect(await run('git status --short')).toContain('?? tracked.txt')
      await run('git add tracked.txt')
      expect(await run('git diff --cached --name-only')).toContain('tracked.txt')
      const commit = 'git -c user.name=Mico -c user.email=test@mico.local commit -m first'
      await run(commit)
      expect(gitSync(cwd, ['log', '-1', '--pretty=%s'])).toBe('first')
      expect(prompted).toEqual(['git init', 'git add tracked.txt', commit])
      const { result } = await registry.execute(
        { toolCallId: 'raw-config', toolName: 'Bash', input: { command: 'type .git\\config' } },
        signal
      )
      expect(result.isError).toBe(true)
      expect(result.output).not.toContain('[core]')
    }
  )

  it.runIf(isSeatbeltAvailable())(
    'user runs Git operations when macOS Seatbelt sandbox is active, then approved Git writes and Code Mode succeed while hooks and read-only mode stay protected',
    async () => {
      const cwd = await createTempGitWorkspace('mico-git-seatbelt-e2e-')
      const signal = new AbortController().signal
      const sessionRules = new SessionApprovalRules()
      const approvalRequests: ToolApprovalRequest[] = []

      await writeFile(join(cwd, 'a.txt'), 'first version\n')

      const registry = createWorkspaceTools(cwd, {
        approvalMode: 'ask',
        sandboxMode: 'workspace-write',
        activeSandbox: 'seatbelt',
        autoAllowSafeCommands: true,
        sessionRules,
        requestApproval: async (request) => {
          approvalRequests.push(request)
          const command = readRequestedCommand(request)
          if (command === 'git add a.txt') {
            return {
              approved: true,
              sessionRule: { scope: 'bash_prefix', value: 'git add' }
            }
          }
          if (command === 'git commit -m "first"') {
            return {
              approved: true,
              sessionRule: { scope: 'bash_prefix', value: 'git commit' }
            }
          }
          return true
        }
      })

      // 1. Read-only `git status` auto-approves and succeeds inside Seatbelt.
      const statusExec = await registry.execute(
        { toolCallId: 'git-status', toolName: 'Bash', input: { command: 'git status --short' } },
        signal
      )
      expect(statusExec.result.isError).toBe(false)
      expect(statusExec.result.output).toContain('a.txt')
      expect(approvalRequests).toHaveLength(0)

      // 2. `git add a.txt` prompts with metadata reason + suggested rule `git add`, then succeeds inside Seatbelt.
      const addExec = await registry.execute(
        { toolCallId: 'git-add-1', toolName: 'Bash', input: { command: 'git add a.txt' } },
        signal
      )
      expect(addExec.result.isError).toBe(false)
      expect(approvalRequests).toHaveLength(1)
      expect(approvalRequests[0]?.reason).toBe(
        'Runs in the macOS Seatbelt sandbox with scoped write access to Git metadata (.git; hooks and config remain protected).'
      )
      expect(approvalRequests[0]?.suggestedSessionRule).toEqual({
        scope: 'bash_prefix',
        value: 'git add',
        label: 'Allow "git add" commands in this workspace'
      })
      expect(gitSync(cwd, ['diff', '--cached', '--name-only'])).toBe('a.txt')

      // 3. `git commit -m "first"` prompts with `git commit` suggestion and commits inside Seatbelt.
      const commit1 = await registry.execute(
        {
          toolCallId: 'git-commit-1',
          toolName: 'Bash',
          input: { command: 'git commit -m "first"' }
        },
        signal
      )
      expect(commit1.result.isError).toBe(false)
      expect(approvalRequests).toHaveLength(2)
      expect(approvalRequests[1]?.suggestedSessionRule?.value).toBe('git commit')
      expect(gitSync(cwd, ['log', '-1', '--pretty=%s'])).toBe('first')

      // 4. Multi-line heredoc `git commit` reuses the `git commit` session rule WITHOUT prompting again.
      await writeFile(join(cwd, 'a.txt'), 'second version\n')
      const add2 = await registry.execute(
        { toolCallId: 'git-add-2', toolName: 'Bash', input: { command: 'git add a.txt' } },
        signal
      )
      expect(add2.result.isError).toBe(false)
      expect(approvalRequests).toHaveLength(2)

      const heredocCommitCmd = [
        "git commit -m \"$(cat <<'EOF'",
        'second',
        '',
        'body',
        'EOF',
        ')"'
      ].join('\n')
      const commit2 = await registry.execute(
        { toolCallId: 'git-commit-2', toolName: 'Bash', input: { command: heredocCommitCmd } },
        signal
      )
      expect(commit2.result.isError).toBe(false)
      expect(approvalRequests).toHaveLength(2)
      expect(gitSync(cwd, ['log', '-1', '--pretty=%B'])).toBe('second\n\nbody')

      // 5. Compound `git add && git commit` prompts (cannot reuse single-command prefix rules), then succeeds.
      await writeFile(join(cwd, 'a.txt'), 'third version\n')
      const compoundCommit = await registry.execute(
        {
          toolCallId: 'git-compound',
          toolName: 'Bash',
          input: { command: 'git add a.txt && git commit -m "third"' }
        },
        signal
      )
      expect(compoundCommit.result.isError).toBe(false)
      expect(approvalRequests).toHaveLength(3)
      expect(approvalRequests[2]?.suggestedSessionRule).toBeUndefined()
      expect(gitSync(cwd, ['log', '-1', '--pretty=%s'])).toBe('third')

      // 6. `git checkout -b feat-branch` prompts with `config` reason and NO suggested rule/grant, then succeeds.
      const branchExec = await registry.execute(
        {
          toolCallId: 'git-branch',
          toolName: 'Bash',
          input: { command: 'git checkout -b feat-branch' }
        },
        signal
      )
      expect(branchExec.result.isError).toBe(false)
      expect(approvalRequests).toHaveLength(4)
      expect(approvalRequests[3]?.reason).toBe(
        'Runs in the macOS Seatbelt sandbox with scoped write access to Git metadata and config (.git; hooks remain protected).'
      )
      expect(approvalRequests[3]?.suggestedSessionRule).toBeUndefined()
      expect(approvalRequests[3]?.suggestedGrant).toBeUndefined()
      expect(gitSync(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('feat-branch')

      // 6b. `git config user.name` prompts with `config` reason and no suggested rule, then updates `.git/config` inside Seatbelt.
      const configExec = await registry.execute(
        {
          toolCallId: 'git-config',
          toolName: 'Bash',
          input: { command: 'git config user.name "Mico Updated"' }
        },
        signal
      )
      expect(configExec.result.isError).toBe(false)
      expect(approvalRequests).toHaveLength(5)
      expect(approvalRequests[4]?.reason).toBe(
        'Runs in the macOS Seatbelt sandbox with scoped write access to Git metadata and config (.git; hooks remain protected).'
      )
      expect(approvalRequests[4]?.suggestedSessionRule).toBeUndefined()
      expect(gitSync(cwd, ['config', '--get', 'user.name'])).toBe('Mico Updated')

      // 7. Mixed malicious command does NOT unlock `.git` and `.git/hooks/pre-commit` stays absent.
      await writeFile(join(cwd, 'a.txt'), 'fourth version\n')
      gitSync(cwd, ['add', 'a.txt'])
      const maliciousExec = await registry.execute(
        {
          toolCallId: 'git-malicious',
          toolName: 'Bash',
          input: { command: 'git commit -m "x" && echo bad > .git/hooks/pre-commit' }
        },
        signal
      )
      expect(maliciousExec.result.isError).toBe(true)
      expect(approvalRequests).toHaveLength(6)
      expect(approvalRequests[5]?.reason).toBe('Runs in the macOS Seatbelt sandbox.')
      await expect(access(join(cwd, '.git', 'hooks', 'pre-commit'))).rejects.toThrow(/ENOENT/)
      expect(gitSync(cwd, ['log', '-1', '--pretty=%s'])).toBe('third')

      // 8. RunCode (Code Mode) nested `tools.bash({ command: 'git commit ...' })` commits inside Seatbelt after approval.
      const codeModeRequests: ToolApprovalRequest[] = []
      const codeModeRegistry = createWorkspaceTools(cwd, {
        approvalMode: 'ask',
        sandboxMode: 'workspace-write',
        activeSandbox: 'seatbelt',
        autoAllowSafeCommands: true,
        requestApproval: async (request) => {
          codeModeRequests.push(request)
          return true
        }
      })
      const runCodeExec = await codeModeRegistry.execute(
        {
          toolCallId: 'run-code-git-commit',
          toolName: 'RunCode',
          input: {
            code: `const res = await tools.bash({ command: 'git commit -m "from code mode"' }); return res.exitCode`
          }
        },
        signal
      )
      expect(runCodeExec.result.isError).toBe(false)
      expect(codeModeRequests).toHaveLength(1)
      expect(codeModeRequests[0]?.reason).toBe(
        'Runs in the macOS Seatbelt sandbox with scoped write access to Git metadata (.git; hooks and config remain protected).'
      )
      expect(gitSync(cwd, ['log', '-1', '--pretty=%s'])).toBe('from code mode')

      // 9. In `sandboxMode: 'read-only'`, even after explicit user approval, Seatbelt keeps `.git` read-only.
      await writeFile(join(cwd, 'b.txt'), 'blocked\n')
      const readOnlyRequests: ToolApprovalRequest[] = []
      const readOnlyRegistry = createWorkspaceTools(cwd, {
        approvalMode: 'ask',
        sandboxMode: 'read-only',
        activeSandbox: 'seatbelt',
        requestApproval: async (request) => {
          readOnlyRequests.push(request)
          return true
        }
      })
      const readOnlyAdd = await readOnlyRegistry.execute(
        { toolCallId: 'ro-git-add', toolName: 'Bash', input: { command: 'git add b.txt' } },
        signal
      )
      expect(readOnlyAdd.result.isError).toBe(true)
      expect(readOnlyRequests).toHaveLength(1)
      expect(readOnlyRequests[0]?.reason).toBe(
        'Runs in the macOS Seatbelt sandbox in read-only mode; Git repository writes (.git) are blocked until access is switched to Workspace or Full access.'
      )
      expect(gitSync(cwd, ['diff', '--cached', '--name-only'])).toBe('')
    }
  )

  it('user runs Git writes when turbo mode is active, then Git writes prompt while ordinary commands auto-approve', async () => {
    const cwd = await createTemporaryWorkspace('mico-git-turbo-')
    const bash = createBashTool({ analyzer: defaultShellAnalyzer })
    const turboOptions = {
      approvalMode: 'turbo' as const,
      sandboxPosture: WORKSPACE_SEATBELT_POSTURE,
      activeSandbox: 'seatbelt' as const
    }

    const ordinaryOp = await bash.operation({ command: 'mkdir out' })
    expect(canAutoApprove(ordinaryOp, undefined, turboOptions)).toBe(true)

    const readOnlyGitOp = await bash.operation({ command: 'git status' })
    expect(canAutoApprove(readOnlyGitOp, undefined, turboOptions)).toBe(true)

    for (const command of [
      'git add a.txt',
      'git commit -m "feat: x"',
      'git checkout -b feat',
      'git push origin main',
      'git fetch origin',
      'git ls-remote origin'
    ]) {
      const op = await bash.operation({ command })
      expect(canAutoApprove(op, undefined, turboOptions)).toBe(false)
    }

    // Verify end-to-end through createWorkspaceTools with recording mock operations.
    const { operations, calls } = createRecordingBashOperations()
    const prompted: string[] = []
    const registry = createWorkspaceTools(cwd, {
      approvalMode: 'turbo',
      sandboxPosture: WORKSPACE_SEATBELT_POSTURE,
      activeSandbox: 'seatbelt',
      operations: { bash: operations },
      requestApproval: async (request) => {
        prompted.push(readRequestedCommand(request))
        return true
      }
    })
    const signal = new AbortController().signal

    await registry.execute(
      { toolCallId: 't-mkdir', toolName: 'Bash', input: { command: 'mkdir out' } },
      signal
    )
    expect(prompted).toEqual([])
    expect(calls[0]?.options.gitWriteAccess).toBeUndefined()

    await registry.execute(
      { toolCallId: 't-add', toolName: 'Bash', input: { command: 'git add a.txt' } },
      signal
    )
    expect(prompted).toEqual(['git add a.txt'])
    expect(calls[1]?.options.gitWriteAccess).toBe('metadata')
  })

  it('user runs Git commands when auto mode classifies calls, then metadata reaches classifier while config and remote escalate', async () => {
    const cwd = await createTemporaryWorkspace('mico-git-classifier-')
    const { operations, calls } = createRecordingBashOperations()
    const classifiedRequests: PermissionClassificationRequest[] = []
    const humanPrompts: ToolApprovalRequest[] = []

    const registry = createWorkspaceTools(cwd, {
      approvalMode: 'auto',
      sandboxPosture: WORKSPACE_SEATBELT_POSTURE,
      activeSandbox: 'seatbelt',
      operations: { bash: operations },
      classifyPermission: {
        classify: async (request): Promise<PermissionClassificationVerdict> => {
          classifiedRequests.push(request)
          return { decision: 'allow', rationale: 'Explicitly requested commit.' }
        }
      },
      requestApproval: async (request) => {
        humanPrompts.push(request)
        return true
      }
    })
    const signal = new AbortController().signal

    // 1. `git add` and `git commit` (`gitWriteScope: 'metadata'`) reach the classifier and get `gitWriteAccess: 'metadata'`.
    for (const command of ['git add a.txt', 'git commit -m "feat: stage and commit"']) {
      const exec = await registry.execute(
        { toolCallId: `cls-${command}`, toolName: 'Bash', input: { command } },
        signal
      )
      expect(exec.result.isError).toBe(false)
    }
    expect(classifiedRequests.map((req) => req.input.command)).toEqual([
      'git add a.txt',
      'git commit -m "feat: stage and commit"'
    ])
    expect(humanPrompts).toHaveLength(0)
    expect(calls.map((entry) => entry.options.gitWriteAccess)).toEqual(['metadata', 'metadata'])

    // Verify prompt builder surfaces `gitWriteScope=metadata` (and `gitRemote=true` when present).
    const metadataPrefix = buildClassifierSharedPrefix(classifiedRequests[0]!, {
      retainedIntents: [makeIntent(1, 'Stage a.txt and commit the change.')]
    })
    expect(metadataPrefix).toContain('gitWriteScope=metadata')
    expect(metadataPrefix).not.toContain('gitRemote=true')

    const remotePrefix = buildClassifierSharedPrefix(
      {
        ...classifiedRequests[0]!,
        operation: {
          kind: 'command',
          intent: 'standard',
          gitWriteScope: 'metadata',
          gitRemote: true
        }
      },
      { retainedIntents: [makeIntent(1, 'Push changes.')] }
    )
    expect(remotePrefix).toContain('gitWriteScope=metadata')
    expect(remotePrefix).toContain('gitRemote=true')

    // 2. Config-mutating git commands NEVER reach `classifyPermission` (Hardline Floor -> human approval).
    const configCommands = [
      'git config user.name "x"',
      'git remote add upstream https://example.com/repo.git',
      'git checkout -b feat',
      'git init'
    ]
    for (const command of configCommands) {
      const exec = await registry.execute(
        { toolCallId: `cfg-${command}`, toolName: 'Bash', input: { command } },
        signal
      )
      expect(exec.result.isError).toBe(false)
    }

    // 3. Remote git commands NEVER reach `classifyPermission` (escalate to human approval).
    const remoteCommands = ['git push origin main', 'git fetch origin', 'git pull origin main']
    for (const command of remoteCommands) {
      const exec = await registry.execute(
        { toolCallId: `rem-${command}`, toolName: 'Bash', input: { command } },
        signal
      )
      expect(exec.result.isError).toBe(false)
    }

    expect(classifiedRequests).toHaveLength(2)
    expect(humanPrompts.map((req) => req.input.command)).toEqual([
      ...configCommands,
      ...remoteCommands
    ])

    // Direct policy unit check on `canDelegateToClassifier`.
    const autoPolicy = {
      approvalMode: 'auto' as const,
      sandboxPosture: WORKSPACE_SEATBELT_POSTURE,
      activeSandbox: 'seatbelt' as const
    }
    expect(
      canDelegateToClassifier(
        { kind: 'command', intent: 'standard', gitWriteScope: 'metadata' },
        undefined,
        autoPolicy
      )
    ).toBe(true)
    expect(
      canDelegateToClassifier(
        { kind: 'command', intent: 'standard', gitWriteScope: 'config' },
        undefined,
        autoPolicy
      )
    ).toBe(false)
    expect(
      canDelegateToClassifier(
        { kind: 'command', intent: 'standard', gitWriteScope: 'metadata', gitRemote: true },
        undefined,
        autoPolicy
      )
    ).toBe(false)
  })

  it('user modifies a Bash command when approving a prompt, then executionGrant is derived strictly from the re-prepared modified operation', async () => {
    const cwd = await createTemporaryWorkspace('mico-git-modify-')
    const { operations, calls } = createRecordingBashOperations()
    const signal = new AbortController().signal

    // Case 1: Edit `git status` -> `git commit -m "edited"` -> receives `gitWriteAccess: 'metadata'`.
    const registryPromote = createWorkspaceTools(cwd, {
      approvalMode: 'ask',
      autoAllowSafeCommands: false,
      sandboxPosture: WORKSPACE_SEATBELT_POSTURE,
      activeSandbox: 'seatbelt',
      operations: { bash: operations },
      requestApproval: async () => ({
        approved: true,
        modifiedInput: { command: 'git commit -m "edited"' }
      })
    })
    const res1 = await registryPromote.execute(
      { toolCallId: 'mod-1', toolName: 'Bash', input: { command: 'git status' } },
      signal
    )
    expect(res1.result.isError).toBe(false)
    expect(calls[0]?.command).toBe('git commit -m "edited"')
    expect(calls[0]?.options.gitWriteAccess).toBe('metadata')

    // Case 2: Edit `git add a.txt` -> `echo hi > .git/config` -> MUST NOT receive `gitWriteAccess`!
    const registryDemote = createWorkspaceTools(cwd, {
      approvalMode: 'ask',
      sandboxPosture: WORKSPACE_SEATBELT_POSTURE,
      activeSandbox: 'seatbelt',
      operations: { bash: operations },
      requestApproval: async () => ({
        approved: true,
        modifiedInput: { command: 'echo hi > .git/config' }
      })
    })
    const res2 = await registryDemote.execute(
      { toolCallId: 'mod-2', toolName: 'Bash', input: { command: 'git add a.txt' } },
      signal
    )
    expect(res2.result.isError).toBe(false)
    expect(calls[1]?.command).toBe('echo hi > .git/config')
    expect(calls[1]?.options.gitWriteAccess).toBeUndefined()
  })

  it('user grants prefix rules when approving Git commands, then config and remote reject while add, commit, and heredocs match', async () => {
    const cwd = await createTemporaryWorkspace('mico-git-rules-')
    const signal = new AbortController().signal
    const rules = new SessionApprovalRules()

    // Rejected session rule prefixes / commands.
    for (const value of [
      'git config',
      'git config user.name Alice',
      'git remote',
      'git remote add origin https://example.com/repo.git',
      'git worktree',
      'git worktree add ../wt feat',
      'git submodule',
      'git submodule update --init',
      'git init',
      'git checkout -b feat',
      'git push',
      'git push origin main',
      'git fetch',
      'git fetch origin'
    ]) {
      expect(await rules.addRule(cwd, { scope: 'bash_prefix', value })).toBe(false)
      const call = { toolCallId: 'c', toolName: 'Bash', input: { command: value } }
      const request = buildToolApprovalRequest({
        call,
        cwd,
        operation: { kind: 'command', intent: 'standard' },
        target: undefined,
        options: {},
        reason: 'Review Git operation',
        classifierVerdict: undefined,
        canReuse: true
      })
      expect(request.suggestedSessionRule).toBeUndefined()
      expect(request.suggestedGrant).toBeUndefined()
    }

    // Even if `git checkout` is approved for metadata switches, `git checkout -b` must never match it.
    expect(await rules.addRule(cwd, { scope: 'bash_prefix', value: 'git checkout' })).toBe(true)
    expect(
      await rules.matches(
        { toolCallId: 'co-b', toolName: 'Bash', input: { command: 'git checkout -b feat' } },
        cwd,
        { kind: 'command', intent: 'standard', gitWriteScope: 'config' }
      )
    ).toBeUndefined()

    // Allowed metadata prefixes: `git add` and `git commit`.
    expect(await rules.addRule(cwd, { scope: 'bash_prefix', value: 'git add' })).toBe(true)
    expect(await rules.addRule(cwd, { scope: 'bash_prefix', value: 'git commit' })).toBe(true)

    expect(
      suggestSessionRule(
        { toolCallId: 's-add', toolName: 'Bash', input: { command: 'git add src/index.ts' } },
        cwd,
        { kind: 'command', intent: 'standard', gitWriteScope: 'metadata' }
      )
    ).toEqual({
      scope: 'bash_prefix',
      value: 'git add',
      label: 'Allow "git add" commands in this workspace'
    })

    // Multi-line literal heredoc commit extracts tokens and matches `git commit` rule.
    const safeHeredocCmd = [
      "git commit -m \"$(cat <<'EOF'",
      "feat: don't break on ) or apostrophes",
      '',
      'Details',
      'EOF',
      ')"'
    ].join('\n')
    const safeTokens = analyzeShellCommand(safeHeredocCmd).simpleTokens
    expect(safeTokens?.slice(0, 3)).toEqual(['git', 'commit', '-m'])
    expect(
      await rules.matches(
        { toolCallId: 'c-heredoc', toolName: 'Bash', input: { command: safeHeredocCmd } },
        cwd,
        { kind: 'command', intent: 'standard', gitWriteScope: 'metadata' }
      )
    ).toEqual({ scope: 'bash_prefix', value: 'git commit' })

    // Unsafe expansions and unquoted heredocs must never yield grant tokens.
    expect(analyzeShellCommand('git commit -m "$(whoami)"').simpleTokens).toBeNull()
    expect(analyzeShellCommand('git commit -m "$SECRET"').simpleTokens).toBeNull()
    expect(
      analyzeShellCommand('git commit -m "$(cat <<EOF\n$SECRET\nEOF\n)"').simpleTokens
    ).toBeNull()
    expect(
      analyzeShellCommand('git commit -m "$SECRET $(cat <<\'EOF\'\nok\nEOF\n)"').simpleTokens
    ).toBeNull()
    expect(
      analyzeShellCommand('git commit -m "$(cat <<\'EOF\'\nok\nEOF\nwhoami)"').simpleTokens
    ).toBeNull()

    // Durable grant store: rejects persisting/matching config or remote git commands, allows `git commit` + heredoc reuse.
    const { store, stored } = createInMemoryGrantStore()
    const grantContext = { sessionId: 'sess-1', branchId: 'main', projectId: 'proj-1' }

    const approveWithGrant =
      (matcherValue: string): ((req: ToolApprovalRequest) => Promise<ToolApprovalOutcome>) =>
      async () => ({
        approved: true,
        grant: { scope: 'session', matcherKind: 'bash_prefix', matcherValue }
      })

    for (const [command, op, prefix] of [
      [
        'git config user.name Alice',
        { kind: 'command', intent: 'standard', gitWriteScope: 'config' } as const,
        'git config'
      ],
      [
        'git fetch origin',
        {
          kind: 'command',
          intent: 'standard',
          gitWriteScope: 'metadata',
          gitRemote: true
        } as const,
        'git fetch'
      ]
    ] as const) {
      const auth = await authorizeTool(
        { toolCallId: `dg-${prefix}`, toolName: 'Bash', input: { command } },
        cwd,
        signal,
        op,
        { approvalGrants: store, grantContext, requestApproval: approveWithGrant(prefix) }
      )
      expect(auth.grantId).toBeUndefined()
    }
    expect(stored).toHaveLength(0)

    // Pre-seeded forbidden grants in a store cannot be matched by `git checkout -b` or `git fetch`.
    await store.createGrant({
      scope: 'session',
      sessionId: 'sess-1',
      matcherKind: 'bash_prefix',
      matcherValue: 'git checkout'
    })
    await store.createGrant({
      scope: 'session',
      sessionId: 'sess-1',
      matcherKind: 'bash_prefix',
      matcherValue: 'git fetch'
    })
    const denyPrompt = vi.fn<() => Promise<ToolApprovalOutcome>>(async () => false)
    // A tool without Git scope metadata still needs a fresh approval across both stores.
    await expect(
      authorizeTool(
        {
          toolCallId: 'implicit-config',
          toolName: 'Bash',
          input: { command: 'git checkout -b feat' }
        },
        cwd,
        signal,
        { kind: 'command', intent: 'standard' },
        { sessionRules: rules, approvalGrants: store, grantContext, requestApproval: denyPrompt }
      )
    ).rejects.toThrow('Permission denied')
    await expect(
      authorizeTool(
        { toolCallId: 'dg-co-b', toolName: 'Bash', input: { command: 'git checkout -b feat' } },
        cwd,
        signal,
        { kind: 'command', intent: 'standard', gitWriteScope: 'config' },
        { approvalGrants: store, grantContext, requestApproval: denyPrompt }
      )
    ).rejects.toThrow('Permission denied')
    await expect(
      authorizeTool(
        { toolCallId: 'dg-fetch', toolName: 'Bash', input: { command: 'git fetch origin' } },
        cwd,
        signal,
        { kind: 'command', intent: 'standard', gitWriteScope: 'metadata', gitRemote: true },
        { approvalGrants: store, grantContext, requestApproval: denyPrompt }
      )
    ).rejects.toThrow('Permission denied')

    // Persisting a `git commit` durable grant succeeds and matches subsequent heredoc commits!
    const commitGrantAuth = await authorizeTool(
      { toolCallId: 'dg-commit-1', toolName: 'Bash', input: { command: 'git commit -m "first"' } },
      cwd,
      signal,
      { kind: 'command', intent: 'standard', gitWriteScope: 'metadata' },
      { approvalGrants: store, grantContext, requestApproval: approveWithGrant('git commit') }
    )
    expect(commitGrantAuth.grantId).toBeDefined()

    const heredocReuseAuth = await authorizeTool(
      { toolCallId: 'dg-commit-2', toolName: 'Bash', input: { command: safeHeredocCmd } },
      cwd,
      signal,
      { kind: 'command', intent: 'standard', gitWriteScope: 'metadata' },
      { approvalGrants: store, grantContext, requestApproval: denyPrompt }
    )
    expect(heredocReuseAuth.decision).toBe('session_rule_approved')
  })

  it('user inspects approval reasons when sandbox backends, scopes, read-only mode, and remote network policies vary, then messages are accurate', () => {
    const metadataOp: ToolOperation = {
      kind: 'command',
      intent: 'standard',
      gitWriteScope: 'metadata'
    }
    const configOp: ToolOperation = {
      kind: 'command',
      intent: 'standard',
      gitWriteScope: 'config'
    }
    const remoteMetadataOp: ToolOperation = {
      kind: 'command',
      intent: 'standard',
      gitWriteScope: 'metadata',
      gitRemote: true
    }
    const remoteReadOp: ToolOperation = {
      kind: 'command',
      intent: 'standard',
      gitRemote: true,
      riskNotice: 'Contacts external remote.'
    }

    // Seatbelt / bwrap / MXC scoped metadata and config messages.
    expect(
      buildApprovalReason(metadataOp, undefined, undefined, {
        activeSandbox: 'seatbelt',
        sandboxPosture: WORKSPACE_SEATBELT_POSTURE
      })
    ).toBe(
      'Runs in the macOS Seatbelt sandbox with scoped write access to Git metadata (.git; hooks and config remain protected).'
    )
    expect(
      buildApprovalReason(configOp, undefined, undefined, {
        activeSandbox: 'bwrap',
        sandboxPosture: { ...WORKSPACE_SEATBELT_POSTURE, engine: 'bwrap' }
      })
    ).toBe(
      'Runs in the Linux bubblewrap sandbox with scoped write access to Git metadata and config (.git; hooks remain protected).'
    )
    expect(
      buildApprovalReason(metadataOp, undefined, undefined, {
        activeSandbox: 'mxc',
        sandboxPosture: { ...WORKSPACE_SEATBELT_POSTURE, engine: 'mxc' }
      })
    ).toBe(
      'Runs in the Windows MXC (offline) sandbox with scoped write access to Git metadata (.git; hooks and config remain protected).'
    )

    // Read-only mode notice.
    expect(
      buildApprovalReason(metadataOp, undefined, undefined, {
        activeSandbox: 'seatbelt',
        sandboxPosture: READ_ONLY_SEATBELT_POSTURE
      })
    ).toBe(
      'Runs in the macOS Seatbelt sandbox in read-only mode; Git repository writes (.git) are blocked until access is switched to Workspace or Full access.'
    )

    // Remote Git network policy variants (`deny`, `allowlist-proxy`, `unrestricted`) + riskNotice & hook suffix.
    expect(
      buildApprovalReason(remoteMetadataOp, undefined, undefined, {
        activeSandbox: 'seatbelt',
        sandboxPosture: WORKSPACE_SEATBELT_POSTURE
      })
    ).toBe(
      'Runs in the macOS Seatbelt sandbox with scoped write access to Git metadata (.git; hooks and config remain protected). Network access is set to Deny all, so remote Git operations will be blocked by the sandbox.'
    )
    expect(
      buildApprovalReason(remoteMetadataOp, undefined, undefined, {
        activeSandbox: 'seatbelt',
        sandboxPosture: ALLOWLIST_SEATBELT_POSTURE
      })
    ).toBe(
      'Runs in the macOS Seatbelt sandbox with scoped write access to Git metadata (.git; hooks and config remain protected). Remote Git access is limited to allowed HTTPS domains; SSH keys and host credentials remain isolated.'
    )
    expect(
      buildApprovalReason(remoteReadOp, undefined, 'Custom hook check.', {
        activeSandbox: 'seatbelt',
        sandboxPosture: UNRESTRICTED_SEATBELT_POSTURE
      })
    ).toBe(
      'Runs in the macOS Seatbelt sandbox. Host credentials (~/.ssh, Keychain) remain isolated inside the sandbox. Contacts external remote. Custom hook check.'
    )

    // MXC Bash tool description reflects scoped Git write support.
    const mxcTool = createBashTool({
      operations: {
        shell: 'cmd',
        async exec() {
          return { exitCode: 0, timedOut: false }
        }
      }
    })
    expect(mxcTool.description).toContain(
      'Run git status and git diff as separate commands for read-only access'
    )
  })
})
