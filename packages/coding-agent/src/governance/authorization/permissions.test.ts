import { createWorkspaceTools } from '../../runtime/tools/workspace-tools'
import { access, mkdir, readFile, symlink, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ToolOperation } from '../../ports/tool-contract'
import { createBashTool } from '../../tools/shell/bash-tool'
import { defineAgentTool, registerTool } from '../../tools/contract/contract'
import { createWriteTool } from '../../tools/filesystem/write-tool'
import type { BashOperations } from '../../tools/operations/types'
import { authorizeTool, rememberDenials } from './evaluator'
import { buildApprovalReason, canAutoApprove, canDelegateToClassifier } from './permission-policy'
import { createAttenuatedSessionRules, SessionApprovalRules } from './grants/session-rules'
import { createReadOnlyGrantView } from './grants/attenuation'
import { suggestSessionRule } from './grants/suggestions'
import {
  type AuthorizationAuditRecord,
  type PermissionClassificationRequest,
  type PermissionClassificationVerdict,
  type ToolApprovalOutcome,
  type ToolApprovalRequest,
  ToolClassifierBlockedError
} from './types'
import type { ApprovalGrantStorePort, StoredApprovalGrant } from '../../ports/session-store'
import type { SandboxPosture } from '../sandbox-posture'
import { getShellAnalysisCacheStats, resetShellAnalysisCache } from '../shell/analyzed-command'
import { analyzeShellCommand, defaultShellAnalyzer, isVerificationInput } from '../shell'
import {
  createSessionTaintSync,
  evaluateTaintBeforeToolCall,
  observeTaintAfterToolCall
} from '../../runtime/guards/taint-trifecta'
import { createSessionRuntimeState } from '../../runtime/session/runtime'
import { ToolRegistry } from '../../tools/registry/registry'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../test-helpers'

const writeCall = {
  toolCallId: 'write-1',
  toolName: 'Write',
  input: { file_path: 'created.txt', content: 'approved content' }
}

const kernelPosture: SandboxPosture = {
  engine: 'seatbelt',
  mode: 'workspace-write',
  networkPolicy: 'allowlist-proxy',
  failClosed: true,
  allowlistDomains: ['registry.npmjs.org'],
  inWorktree: false
}

describe('tool permissions', () => {
  afterEach(async () => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    await removeTemporaryPaths()
  })

  it('user has no approval host when writing, then the workspace stays unchanged', async () => {
    const cwd = await createTemporaryWorkspace('mico-permissions-')
    const { result } = await createWorkspaceTools(cwd).execute(
      writeCall,
      new AbortController().signal
    )
    expect(result.isError).toBe(true)
    await expect(access(join(cwd, 'created.txt'))).rejects.toThrow('ENOENT')
  })

  it('user denies a write when the model repeats it, then only changed inputs or a new turn prompt again', async () => {
    const cwd = await createTemporaryWorkspace('mico-permissions-')
    const signal = new AbortController().signal
    const decisions = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true)
    const turn = createWorkspaceTools(cwd, { requestApproval: decisions })
    const retry = {
      ...writeCall,
      toolCallId: 'write-2',
      input: { content: writeCall.input.content, file_path: writeCall.input.file_path }
    }
    const denied = await turn.executeBatch({ calls: [writeCall, retry], signal })
    expect(denied.map((item) => item.result.isError)).toEqual([true, true])
    await expect(access(join(cwd, 'created.txt'))).rejects.toThrow('ENOENT')
    expect(decisions).toHaveBeenCalledTimes(1)
    const changed = {
      ...writeCall,
      toolCallId: 'write-3',
      input: { ...writeCall.input, file_path: 'other.txt' }
    }
    expect((await turn.execute(changed, signal)).result.isError).toBe(false)
    const fresh = createWorkspaceTools(cwd, { requestApproval: decisions })
    expect((await fresh.execute(writeCall, signal)).result.isError).toBe(false)
    expect(decisions).toHaveBeenCalledTimes(3)
  })

  it('user approves a pending write when prompted, then only the approved content is written', async () => {
    const cwd = await createTemporaryWorkspace('mico-permissions-')
    const pending = Promise.withResolvers<boolean>()
    const requested = Promise.withResolvers<void>()
    const registry = createWorkspaceTools(cwd, {
      requestApproval: async () => {
        requested.resolve()
        return pending.promise
      }
    })
    const execution = registry.execute(writeCall, new AbortController().signal)
    await requested.promise
    await expect(access(join(cwd, 'created.txt'))).rejects.toThrow('ENOENT')
    pending.resolve(true)
    expect((await execution).result.isError).toBe(false)
    expect(await readFile(join(cwd, 'created.txt'), 'utf8')).toBe('approved content')
  })

  it('user chooses Auto when writing ordinary files, then the file is created without prompting', async () => {
    const cwd = await createTemporaryWorkspace('mico-permissions-')
    const { result } = await createWorkspaceTools(cwd, {
      approvalMode: 'auto'
    }).execute(writeCall, new AbortController().signal)
    expect(result.isError).toBe(false)
    expect(await readFile(join(cwd, 'created.txt'), 'utf8')).toBe('approved content')
  })

  it('user chooses Auto when a file tool is renamed, then its write still succeeds', async () => {
    const cwd = await createTemporaryWorkspace('mico-permissions-')
    const signal = new AbortController().signal
    const call = { ...writeCall, toolName: 'Save' }
    const tool = registerTool({ ...createWriteTool(), name: call.toolName })
    const prepared = await tool.prepare(call.input, { cwd, signal, toolCallId: call.toolCallId })

    await authorizeTool(call, cwd, signal, prepared.operation, { approvalMode: 'auto' })
    await prepared.execute()

    expect(await readFile(join(cwd, 'created.txt'), 'utf8')).toBe('approved content')
  })

  it.each([
    undefined,
    (): ToolOperation => {
      throw new Error('Unknown operation')
    }
  ])(
    'user chooses Auto when tool effects are unclassified, then approval is required',
    async (operation) => {
      const cwd = await createTemporaryWorkspace('mico-permissions-')
      const signal = new AbortController().signal
      const write = createWriteTool()
      const definition = {
        name: write.name,
        description: write.description,
        inputSchema: write.inputSchema,
        execute: write.execute
      }
      const tool = registerTool(
        defineAgentTool(operation ? { ...definition, operation } : definition)
      )
      const prepared = await tool.prepare(writeCall.input, {
        cwd,
        signal,
        toolCallId: writeCall.toolCallId
      })

      await expect(
        authorizeTool(writeCall, cwd, signal, prepared.operation, {
          approvalMode: 'auto'
        })
      ).rejects.toThrow('No approval interface is available')
      await expect(access(join(cwd, 'created.txt'))).rejects.toThrow('ENOENT')
    }
  )

  it('user edits through a protected symlink when using Auto, then approval is still required', async () => {
    const cwd = await createTemporaryWorkspace('mico-permissions-')
    await mkdir(join(cwd, '.git'))
    await writeFile(join(cwd, '.git', 'config'), 'original')
    await symlink(join(cwd, '.git', 'config'), join(cwd, 'alias.txt'))
    const { result } = await createWorkspaceTools(cwd, {
      approvalMode: 'auto'
    }).execute(
      { ...writeCall, input: { file_path: 'alias.txt', content: 'changed' } },
      new AbortController().signal
    )
    expect(result.isError).toBe(true)
    expect(await readFile(join(cwd, '.git', 'config'), 'utf8')).toBe('original')
  })

  it('user creates through a dangling protected symlink when using Auto, then approval is required', async () => {
    const cwd = await createTemporaryWorkspace('mico-permissions-')
    await mkdir(join(cwd, '.git'))
    await symlink(join(cwd, '.git', 'new-config'), join(cwd, 'alias.txt'))
    const { result } = await createWorkspaceTools(cwd, {
      approvalMode: 'auto'
    }).execute(
      { ...writeCall, input: { file_path: 'alias.txt', content: 'changed' } },
      new AbortController().signal
    )
    expect(result.isError).toBe(true)
    await expect(access(join(cwd, '.git', 'new-config'))).rejects.toThrow('ENOENT')
  })

  it('user receives an empty hook confirmation reason when using Auto, then approval is still required', async () => {
    const cwd = await createTemporaryWorkspace('mico-permissions-')
    const reasons: string[] = []
    const { result } = await createWorkspaceTools(cwd, {
      approvalMode: 'auto',
      requestApproval: async (request) => {
        reasons.push(request.reason)
        return false
      },
      interceptors: { beforeToolCall: async () => ({ action: 'ask', reason: '' }) }
    }).execute(writeCall, new AbortController().signal)
    expect(result.isError).toBe(true)
    expect(reasons).toEqual(['A beforeToolCall hook requires your approval.'])
    await expect(access(join(cwd, 'created.txt'))).rejects.toThrow('ENOENT')
  })

  // path-policy.test.ts owns the full matrix. Exercise real writes across protection classes.
  it.each([
    '.zshenv',
    '.husky/pre-commit',
    'packages/core/.npmrc',
    'package.json',
    'AGENTS.md',
    '.github/workflows/release.yml',
    '.github/skills/demo/reference.txt'
  ])(
    'user denies an Auto write to %s when prompted, then no file is created',
    async (file_path) => {
      const cwd = await createTemporaryWorkspace('mico-permissions-')
      const requestApproval = vi.fn<() => Promise<boolean>>(async () => false)
      const { result } = await createWorkspaceTools(cwd, {
        approvalMode: 'auto',
        requestApproval
      }).execute(
        { ...writeCall, input: { file_path, content: 'changed' } },
        new AbortController().signal
      )
      expect(requestApproval).toHaveBeenCalledOnce()
      expect(result.isError).toBe(true)
      expect(result.output).toContain('Permission denied')
      await expect(access(join(cwd, file_path))).rejects.toThrow('ENOENT')
    }
  )

  it('user rejects a Bash call when using Auto, then the command creates no file', async () => {
    const cwd = await createTemporaryWorkspace('mico-permissions-')
    const { result } = await createWorkspaceTools(cwd, {
      approvalMode: 'auto',
      requestApproval: async () => false
    }).execute(
      { toolCallId: 'bash-1', toolName: 'Bash', input: { command: 'echo changed > created.txt' } },
      new AbortController().signal
    )
    expect(result.isError).toBe(true)
    await expect(access(join(cwd, 'created.txt'))).rejects.toThrow('ENOENT')
  })

  it('user has a blocking hook when using Auto, then the denied file is not created', async () => {
    const cwd = await createTemporaryWorkspace('mico-permissions-')
    const { result } = await createWorkspaceTools(cwd, {
      approvalMode: 'auto',
      interceptors: {
        beforeToolCall: async () => ({
          action: 'block',
          reason: 'Project policy blocks this change.'
        })
      }
    }).execute(writeCall, new AbortController().signal)
    expect(result.output).toContain('Project policy blocks this change.')
    await expect(access(join(cwd, 'created.txt'))).rejects.toThrow('ENOENT')
  })

  it('user has a hook requiring confirmation when using Auto, then rejection preserves the workspace', async () => {
    const cwd = await createTemporaryWorkspace('mico-permissions-')
    const { result } = await createWorkspaceTools(cwd, {
      approvalMode: 'auto',
      interceptors: {
        beforeToolCall: async () => ({ action: 'ask', reason: 'Review this change.' })
      },
      requestApproval: async () => false
    }).execute(writeCall, new AbortController().signal)
    expect(result.isError).toBe(true)
    await expect(access(join(cwd, 'created.txt'))).rejects.toThrow('ENOENT')
  })

  it('user approves a path changed by a symlink when waiting, then the new target remains untouched', async () => {
    const cwd = await createTemporaryWorkspace('mico-permissions-')
    await writeFile(join(cwd, 'ordinary.txt'), 'ordinary')
    await mkdir(join(cwd, '.git'))
    await writeFile(join(cwd, '.git', 'config'), 'protected')
    await symlink(join(cwd, 'ordinary.txt'), join(cwd, 'alias.txt'))
    const registry = createWorkspaceTools(cwd, {
      requestApproval: async () => {
        await unlink(join(cwd, 'alias.txt'))
        await symlink(join(cwd, '.git', 'config'), join(cwd, 'alias.txt'))
        return true
      }
    })
    const { result } = await registry.execute(
      { ...writeCall, input: { file_path: 'alias.txt', content: 'changed' } },
      new AbortController().signal
    )
    expect(result.isError).toBe(true)
    expect(await readFile(join(cwd, '.git', 'config'), 'utf8')).toBe('protected')
  })

  it('user waits on a stalled hook when using Auto, then the deadline prevents the write', async () => {
    const cwd = await createTemporaryWorkspace('mico-permissions-')
    vi.useFakeTimers()
    const started = Promise.withResolvers<void>()
    const execution = createWorkspaceTools(cwd, {
      approvalMode: 'auto',
      interceptors: {
        beforeToolCall: async () => {
          started.resolve()
          return new Promise(() => {})
        }
      }
    }).execute(writeCall, new AbortController().signal)
    await started.promise
    await vi.advanceTimersByTimeAsync(10_000)
    const settled = await execution
    expect(settled.result.output).toContain('hook timed out')
    expect(settled.trace.errorKind).toBe('blocked')
    await expect(access(join(cwd, 'created.txt'))).rejects.toThrow('ENOENT')
  })

  it('user waits on a stalled afterToolCall hook when a write finishes, then the timeout preserves the settled result', async () => {
    const cwd = await createTemporaryWorkspace('mico-permissions-')
    vi.useFakeTimers()
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const started = Promise.withResolvers<void>()
    const settledOutputs: string[] = []

    const pending = createWorkspaceTools(cwd, {
      approvalMode: 'auto',
      hookTimeoutMs: 500,
      interceptors: {
        afterToolCall: async () => {
          started.resolve()
          return new Promise(() => {})
        }
      }
    }).execute(writeCall, new AbortController().signal, undefined, {
      onExecutionSettled: (execution) => {
        settledOutputs.push(execution.result.output)
      }
    })

    await started.promise
    await vi.advanceTimersByTimeAsync(500)
    const execution = await pending

    expect(execution.result.isError).toBe(false)
    expect(settledOutputs).toHaveLength(1)
    expect(await readFile(join(cwd, 'created.txt'), 'utf8')).toBe('approved content')
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('afterToolCall'))
  })

  it('user enables autoAllowSafeCommands when running Bash, then safe commands run while standard and dangerous still prompt', async () => {
    const cwd = await createTemporaryWorkspace('mico-permissions-')
    const requests: ToolApprovalRequest[] = []
    const executedCommands: string[] = []
    const registry = createWorkspaceTools(cwd, {
      autoAllowSafeCommands: true,
      requestApproval: async (request) => {
        requests.push(request)
        return false
      },
      operations: {
        bash: {
          async exec(command) {
            executedCommands.push(command)
            return { exitCode: 0, timedOut: false }
          }
        }
      }
    })
    const signal = new AbortController().signal

    const readOnly = await registry.execute(
      { toolCallId: 'b-ro', toolName: 'Bash', input: { command: 'ls -la' } },
      signal
    )
    const verify = await registry.execute(
      { toolCallId: 'b-ver', toolName: 'Bash', input: { command: 'pnpm test' } },
      signal
    )
    const compoundBypass = await registry.execute(
      {
        toolCallId: 'b-compound',
        toolName: 'Bash',
        input: { command: 'pnpm test && rm -rf src/' }
      },
      signal
    )
    const dangerous = await registry.execute(
      {
        toolCallId: 'b-danger',
        toolName: 'Bash',
        input: { command: 'export LD_PRELOAD=/tmp/pwn.so && ls' }
      },
      signal
    )

    expect(readOnly.result.isError).toBe(false)
    expect(verify.result.isError).toBe(false)
    expect(compoundBypass.result.isError).toBe(true)
    expect(dangerous.result.isError).toBe(true)
    expect(executedCommands).toEqual(['ls -la', 'pnpm test'])
    expect(requests).toHaveLength(2)
    expect(requests[0]?.intent).toBe('standard')
    expect(requests[1]?.intent).toBe('dangerous')
    expect(requests[1]?.reason).toContain('Safer alternative')
  })

  it('user probes tool versions when checks are enabled, then only contained commands skip approval', async () => {
    const cwd = await createTemporaryWorkspace('mico-versions-')
    const signal = new AbortController().signal
    const call = {
      toolCallId: 'versions',
      toolName: 'Bash',
      input: { command: 'git status && cargo --version' }
    }
    const options = {
      autoAllowSafeCommands: true,
      requestApproval: async () => false,
      operations: { bash: { exec: async () => ({ exitCode: 0, timedOut: false }) } }
    }
    for (const sandboxPosture of [
      kernelPosture,
      { ...kernelPosture, engine: 'mxc' as const, networkPolicy: 'deny' as const }
    ]) {
      const registry = createWorkspaceTools(cwd, { ...options, sandboxPosture })
      expect((await registry.preflight(call, signal)).status).toBe('allow')
      expect((await registry.execute(call, signal)).result.isError).toBe(false)
      const automatic = createWorkspaceTools(cwd, {
        ...options,
        approvalMode: 'auto',
        sandboxPosture,
        autoAllowSafeCommands: false
      })
      expect((await automatic.preflight(call, signal)).status).toBe('allow')
    }
    for (const overrides of [
      {},
      { sandboxPosture: { ...kernelPosture, networkPolicy: 'unrestricted' as const } },
      { sandboxPosture: kernelPosture, autoAllowSafeCommands: false },
      { sandboxPosture: kernelPosture, approvalMode: 'plan' as const }
    ]) {
      const registry = createWorkspaceTools(cwd, { ...options, ...overrides })
      expect((await registry.preflight(call, signal)).status).toBe('needs_approval')
      expect((await registry.execute(call, signal)).trace.errorKind).toBe('denied')
    }
  })

  it('user enables blockDangerousCommands when a dangerous command runs, then it is hard-blocked even under auto-approve', async () => {
    const cwd = await createTemporaryWorkspace('mico-permissions-')
    const requestApproval = vi.fn<() => Promise<boolean>>(async () => true)
    const executedCommands: string[] = []
    const registry = createWorkspaceTools(cwd, {
      autoAllowSafeCommands: true,
      blockDangerousCommands: true,
      requestApproval,
      operations: {
        bash: {
          async exec(command) {
            executedCommands.push(command)
            return { exitCode: 0, timedOut: false }
          }
        }
      }
    })

    const { result, trace } = await registry.execute(
      { toolCallId: 'b-rm', toolName: 'Bash', input: { command: 'rm -rf .git' } },
      new AbortController().signal
    )

    expect(result.isError).toBe(true)
    expect(result.output).toContain('Blocked dangerous command')
    expect(trace.errorKind).toBe('denied')
    expect(requestApproval).not.toHaveBeenCalled()
    expect(executedCommands).toEqual([])
  })

  it('user enables protectSensitiveReads when reading credential files or symlinks, then sensitive reads prompt while ordinary reads succeed', async () => {
    const cwd = await createTemporaryWorkspace('mico-permissions-')
    await writeFile(join(cwd, 'notes.txt'), 'public note')
    await writeFile(join(cwd, '.env'), 'SECRET=1')
    await writeFile(join(cwd, '.env.local'), 'SECRET=2')
    await writeFile(join(cwd, '.npmrc'), '//registry/:_authToken=abc')
    await writeFile(join(cwd, '.yarnrc.yml'), 'npmAuthToken: abc')
    await symlink(join(cwd, '.env'), join(cwd, 'alias-secret.txt'))

    const requestedInputs: Array<ToolApprovalRequest['input']> = []
    const registry = createWorkspaceTools(cwd, {
      protectSensitiveReads: true,
      requestApproval: async (request) => {
        requestedInputs.push(request.input)
        return false
      }
    })
    const signal = new AbortController().signal

    const ordinary = await registry.execute(
      { toolCallId: 'r-ok', toolName: 'Read', input: { file_path: 'notes.txt' } },
      signal
    )
    expect(ordinary.result.isError).toBe(false)
    expect(ordinary.result.output).toContain('public note')

    for (const filePath of ['.env', '.env.local', '.npmrc', '.yarnrc.yml', 'alias-secret.txt']) {
      const denied = await registry.execute(
        { toolCallId: `r-${filePath}`, toolName: 'Read', input: { file_path: filePath } },
        signal
      )
      expect(denied.result.isError).toBe(true)
      expect(denied.result.output).toContain('Permission denied')
    }
    expect(requestedInputs).toEqual([
      { file_path: '.env' },
      { file_path: '.env.local' },
      { file_path: '.npmrc' },
      { file_path: '.yarnrc.yml' },
      { file_path: 'alias-secret.txt' }
    ])
  })

  it('user enables protectSensitiveReads when running Grep on .env, then workspace tools require explicit approval', async () => {
    const cwd = await createTemporaryWorkspace('mico-permissions-grep-')
    await writeFile(join(cwd, '.env'), 'API_KEY=secret-123\n')
    const requestApproval = vi.fn<() => Promise<boolean>>(async () => false)
    const registry = createWorkspaceTools(cwd, {
      protectSensitiveReads: true,
      requestApproval
    })

    const { result } = await registry.execute(
      {
        toolCallId: 'grep-env',
        toolName: 'Grep',
        input: { pattern: '.', path: '.env', output_mode: 'content' }
      },
      new AbortController().signal
    )

    expect(requestApproval).toHaveBeenCalledOnce()
    expect(result.isError).toBe(true)
    expect(result.output).toContain('Permission denied')
  })

  it('user sets deniedReadPaths when authorizing Read or Grep, then access is hard-blocked before prompting', async () => {
    const cwd = await createTemporaryWorkspace('mico-permissions-denied-read-')
    await mkdir(join(cwd, 'secrets'), { recursive: true })
    await writeFile(join(cwd, 'secrets', 'prod.env'), 'SECRET=1\n')
    await symlink(join(cwd, 'secrets', 'prod.env'), join(cwd, 'link.txt'))
    const requestApproval = vi.fn<() => Promise<boolean>>(async () => true)
    const signal = new AbortController().signal

    await expect(
      authorizeTool(
        { toolCallId: 'r-denied', toolName: 'Read', input: { file_path: 'secrets/prod.env' } },
        cwd,
        signal,
        { kind: 'file-read', path: 'secrets/prod.env' },
        { deniedReadPaths: ['secrets'], requestApproval }
      )
    ).rejects.toThrow('deniedReadPaths')

    await expect(
      authorizeTool(
        { toolCallId: 'r-link', toolName: 'Read', input: { file_path: 'link.txt' } },
        cwd,
        signal,
        { kind: 'file-read', path: 'link.txt' },
        { deniedReadPaths: [join(cwd, 'secrets')], requestApproval }
      )
    ).rejects.toThrow('deniedReadPaths')

    expect(requestApproval).not.toHaveBeenCalled()
  })

  it('user inspects approval reasons when activeSandbox varies, then Seatbelt, bwrap, and unsandboxed messages are accurate', async () => {
    const commandOp: ToolOperation = { kind: 'command', intent: 'standard' }
    const riskyOp: ToolOperation = {
      kind: 'command',
      intent: 'dangerous',
      riskNotice: 'High risk.'
    }

    const uncontained = 'Runs without a sandbox and can access files outside this workspace.'
    expect(buildApprovalReason(commandOp, undefined)).toBe(uncontained)
    expect(buildApprovalReason(commandOp, undefined, undefined, { activeSandbox: 'none' })).toBe(
      uncontained
    )
    expect(
      buildApprovalReason(commandOp, undefined, undefined, {
        sandboxPosture: { ...kernelPosture, mode: 'full-access' }
      })
    ).toBe(uncontained)
    expect(
      buildApprovalReason(commandOp, undefined, undefined, { activeSandbox: 'seatbelt' })
    ).toContain('macOS Seatbelt sandbox')
    expect(
      buildApprovalReason(commandOp, undefined, undefined, { activeSandbox: 'bwrap' })
    ).toContain('Linux bubblewrap sandbox')
    expect(buildApprovalReason(riskyOp, undefined, undefined, { activeSandbox: 'seatbelt' })).toBe(
      'Runs in the macOS Seatbelt sandbox. High risk.'
    )

    const cwd = await createTemporaryWorkspace('mico-permissions-sandbox-reason-')
    const reasons: string[] = []
    await expect(
      authorizeTool(
        { toolCallId: 'b-sb', toolName: 'Bash', input: { command: 'echo hi > out.txt' } },
        cwd,
        new AbortController().signal,
        commandOp,
        {
          activeSandbox: 'seatbelt',
          requestApproval: async (request) => {
            reasons.push(request.reason)
            return false
          }
        }
      )
    ).rejects.toThrow('Permission denied')
    expect(reasons[0]).toContain('macOS Seatbelt sandbox')
  })

  it.each([
    { mode: 'workspace-write', activeSandbox: 'none' },
    { mode: 'full-access', activeSandbox: 'seatbelt' }
  ] as const)(
    'user reviews a command when $mode uses $activeSandbox, then preflight, approval and audit agree',
    async ({ mode, activeSandbox }) => {
      const cwd = await createTemporaryWorkspace('mico-review-sandbox-')
      const signal = new AbortController().signal
      const call = { toolCallId: 'check', toolName: 'Bash', input: { command: 'pnpm test' } }
      const requests: ToolApprovalRequest[] = []
      const audit: AuthorizationAuditRecord[] = []
      const registry = createWorkspaceTools(cwd, {
        sandboxPosture: { ...kernelPosture, mode },
        activeSandbox,
        requestApproval: async (request) => {
          requests.push(request)
          return false
        },
        onAuthorizationDecision: (record) => audit.push(record)
      })
      const preview = await registry.preflight(call, signal)
      if (preview.status !== 'needs_approval') throw new Error('Expected command review')
      expect((await registry.execute(call, signal)).trace.errorKind).toBe('denied')
      expect(requests).toHaveLength(1)
      for (const request of [preview.request, ...requests]) {
        expect(request.reason).toContain('Runs without a sandbox')
        expect(request.sandboxMode).toBe(mode)
        expect(request.containment).toEqual({
          backend: 'none',
          active: false,
          networkPolicy: 'unrestricted'
        })
      }
      expect(audit).toContainEqual(
        expect.objectContaining({ decision: 'user_denied', sandboxMode: 'none' })
      )
    }
  )

  it('user grants a bash_prefix session rule when approving a command, then safe prefix matches in cwd while bypasses and other cwds prompt', async () => {
    const cwdA = await createTemporaryWorkspace('mico-session-rule-a-')
    const cwdB = await createTemporaryWorkspace('mico-session-rule-b-')
    const signal = new AbortController().signal
    const sessionRules = new SessionApprovalRules()
    const seenRequests: ToolApprovalRequest[] = []
    const auditLog: AuthorizationAuditRecord[] = []

    const first = await authorizeTool(
      { toolCallId: 'b-1', toolName: 'Bash', input: { command: 'pnpm test src/a.test.ts' } },
      cwdA,
      signal,
      { kind: 'command', intent: 'workspace_verify' },
      {
        sessionRules,
        activeSandbox: 'seatbelt',
        onAuthorizationDecision: (record) => auditLog.push(record),
        requestApproval: async (request) => {
          seenRequests.push(request)
          return {
            approved: true,
            sessionRule: { scope: 'bash_prefix', value: 'pnpm test' }
          }
        }
      }
    )

    expect(first.decision).toBe('user_approved')
    expect(seenRequests[0]?.suggestedSessionRule).toEqual({
      scope: 'bash_prefix',
      value: 'pnpm test',
      label: 'Allow "pnpm test" commands in this workspace'
    })

    // Matching prefix in same cwd auto-approves without prompting.
    const requestApproval = vi.fn<() => Promise<ToolApprovalOutcome>>(async () => false)
    const second = await authorizeTool(
      { toolCallId: 'b-2', toolName: 'Bash', input: { command: 'pnpm test src/b.test.ts' } },
      cwdA,
      signal,
      { kind: 'command', intent: 'workspace_verify' },
      {
        sessionRules,
        requestApproval,
        onAuthorizationDecision: (record) => auditLog.push(record)
      }
    )
    expect(second.decision).toBe('session_rule_approved')
    expect(requestApproval).not.toHaveBeenCalled()

    // Compound bypass, dangerous command, and different cwd must all prompt.
    for (const candidate of [
      {
        cwd: cwdA,
        command: 'pnpm test && rm -rf src',
        intent: 'standard' as const
      },
      {
        cwd: cwdA,
        command: 'pnpm test; whoami',
        intent: 'standard' as const
      },
      {
        cwd: cwdA,
        command: 'pnpm test > .env',
        intent: 'standard' as const
      },
      {
        cwd: cwdB,
        command: 'pnpm test src/b.test.ts',
        intent: 'workspace_verify' as const
      }
    ]) {
      await expect(
        authorizeTool(
          {
            toolCallId: `b-${candidate.command}`,
            toolName: 'Bash',
            input: { command: candidate.command }
          },
          candidate.cwd,
          signal,
          { kind: 'command', intent: candidate.intent },
          { sessionRules, requestApproval }
        )
      ).rejects.toThrow('Permission denied')
    }
    expect(requestApproval).toHaveBeenCalledTimes(4)

    // Dangerous commands never receive a suggested session rule and cannot be matched.
    const dangerousRequests: ToolApprovalRequest[] = []
    await expect(
      authorizeTool(
        { toolCallId: 'b-danger', toolName: 'Bash', input: { command: 'rm -rf .git' } },
        cwdA,
        signal,
        { kind: 'command', intent: 'dangerous', riskNotice: 'Destructive.' },
        {
          sessionRules,
          requestApproval: async (request) => {
            dangerousRequests.push(request)
            return false
          }
        }
      )
    ).rejects.toThrow('Permission denied')
    expect(dangerousRequests[0]?.suggestedSessionRule).toBeUndefined()
    expect(auditLog.map((entry) => entry.decision)).toEqual([
      'user_approved',
      'session_rule_approved'
    ])
    expect(auditLog[0]?.sandboxMode).toBe('seatbelt')
    expect(auditLog[1]?.ruleScope).toEqual({ scope: 'bash_prefix', value: 'pnpm test' })
  })

  it('user grants file_dir and mcp_tool session rules when authorizing writes and MCP calls, then protected paths and other servers stay gated', async () => {
    const cwd = await createTemporaryWorkspace('mico-file-mcp-rule-')
    await mkdir(join(cwd, 'src'), { recursive: true })
    await mkdir(join(cwd, 'docs'), { recursive: true })
    const signal = new AbortController().signal
    const sessionRules = new SessionApprovalRules()

    expect(await sessionRules.addRule(cwd, { scope: 'file_dir', value: 'src' })).toBe(true)
    expect(await sessionRules.addRule(cwd, { scope: 'file_dir', value: '../outside' })).toBe(false)
    expect(await sessionRules.addRule(cwd, { scope: 'file_dir', value: '.git' })).toBe(false)

    const denyPrompt = vi.fn<() => Promise<ToolApprovalOutcome>>(async () => false)

    // Ordinary file inside src/ is approved by file_dir rule.
    const allowedWrite = await authorizeTool(
      {
        toolCallId: 'w-src',
        toolName: 'Write',
        input: { file_path: 'src/index.ts', content: 'export {}' }
      },
      cwd,
      signal,
      { kind: 'file-write', path: 'src/index.ts', allowMissing: true },
      { sessionRules, requestApproval: denyPrompt }
    )
    expect(allowedWrite.decision).toBe('session_rule_approved')

    // Protected file inside src/ (.env) and file outside src/ (docs/) still prompt.
    await expect(
      authorizeTool(
        {
          toolCallId: 'w-env',
          toolName: 'Write',
          input: { file_path: 'src/.env', content: 'SECRET=1' }
        },
        cwd,
        signal,
        { kind: 'file-write', path: 'src/.env', allowMissing: true },
        { sessionRules, requestApproval: denyPrompt }
      )
    ).rejects.toThrow('Permission denied')

    await expect(
      authorizeTool(
        {
          toolCallId: 'w-docs',
          toolName: 'Write',
          input: { file_path: 'docs/readme.md', content: 'hi' }
        },
        cwd,
        signal,
        { kind: 'file-write', path: 'docs/readme.md', allowMissing: true },
        { sessionRules, requestApproval: denyPrompt }
      )
    ).rejects.toThrow('Permission denied')

    // MCP rule matches exact serverId:toolName and never crosses servers.
    const serverA = '34710ed7-1966-47ad-9c03-7971e2c26817'
    const serverB = '44710ed7-1966-47ad-9c03-7971e2c26818'
    expect(await sessionRules.addRule(cwd, { scope: 'mcp_tool', value: `${serverA}:lookup` })).toBe(
      true
    )

    const allowedMcp = await authorizeTool(
      {
        toolCallId: 'm-a',
        toolName: 'CallMcpTool',
        input: { serverId: serverA, tool: 'lookup', arguments: {} }
      },
      cwd,
      signal,
      {
        kind: 'mcp',
        server: { serverId: serverA, serverName: 'Server A', target: 'https://a.example/mcp' }
      },
      { sessionRules, requestApproval: denyPrompt }
    )
    expect(allowedMcp.decision).toBe('session_rule_approved')

    await expect(
      authorizeTool(
        {
          toolCallId: 'm-b',
          toolName: 'CallMcpTool',
          input: { serverId: serverB, tool: 'lookup', arguments: {} }
        },
        cwd,
        signal,
        {
          kind: 'mcp',
          server: { serverId: serverB, serverName: 'Server B', target: 'https://b.example/mcp' }
        },
        { sessionRules, requestApproval: denyPrompt }
      )
    ).rejects.toThrow('Permission denied')
  })

  it('user gives feedback when denying a command, then the error and audit include it', async () => {
    const cwd = await createTemporaryWorkspace('mico-feedback-audit-')
    const signal = new AbortController().signal
    const auditLog: AuthorizationAuditRecord[] = []

    const wrapped = rememberDenials(async () => ({
      approved: false,
      feedback: 'Use vitest instead of raw node.'
    }))

    await expect(
      authorizeTool(
        { toolCallId: 'b-fb', toolName: 'Bash', input: { command: 'node check.js' } },
        cwd,
        signal,
        { kind: 'command', intent: 'standard' },
        {
          requestApproval: wrapped,
          onAuthorizationDecision: (record) => auditLog.push(record)
        }
      )
    ).rejects.toThrow('User feedback: Use vitest instead of raw node.')

    expect(auditLog[0]).toMatchObject({
      toolCallId: 'b-fb',
      decision: 'user_denied',
      feedback: 'Use vitest instead of raw node.'
    })
    expect(auditLog[0]?.argsSha256).toMatch(/^[a-f0-9]{64}$/)
  })

  it('user enables classifyPermission when classifier allows a write, then audit records allow and TOCTOU symlink swaps are rejected', async () => {
    const cwd = await createTemporaryWorkspace('mico-classifier-allow-')
    const signal = new AbortController().signal
    const auditLog: AuthorizationAuditRecord[] = []
    const requestApproval = vi.fn<() => Promise<ToolApprovalOutcome>>(async () => false)
    const seenRequests: PermissionClassificationRequest[] = []

    const allowed = await authorizeTool(
      writeCall,
      cwd,
      signal,
      { kind: 'file-write', path: 'created.txt', allowMissing: true },
      {
        requestApproval,
        onAuthorizationDecision: (record) => auditLog.push(record),
        classifyPermission: {
          classify: async (request): Promise<PermissionClassificationVerdict> => {
            seenRequests.push(request)
            return { decision: 'allow', rationale: 'Safe new source file in workspace' }
          }
        }
      }
    )

    expect(allowed.decision).toBe('auto_approved')
    expect(requestApproval).not.toHaveBeenCalled()
    expect(seenRequests).toHaveLength(1)
    expect(seenRequests[0]?.toolName).toBe('Write')
    expect(auditLog).toHaveLength(1)
    expect(auditLog[0]).toMatchObject({
      toolCallId: writeCall.toolCallId,
      decision: 'auto_approved',
      reason: 'classifier: Safe new source file in workspace'
    })

    // Symlink swapped while async classifier is pending must be caught by post-async revalidate().
    await writeFile(join(cwd, 'ordinary.txt'), 'ordinary')
    await mkdir(join(cwd, '.git'))
    await writeFile(join(cwd, '.git', 'config'), 'protected')
    await symlink(join(cwd, 'ordinary.txt'), join(cwd, 'alias.txt'))

    const swapAudit: AuthorizationAuditRecord[] = []
    await expect(
      authorizeTool(
        {
          toolCallId: 'swap-1',
          toolName: 'Write',
          input: { file_path: 'alias.txt', content: 'x' }
        },
        cwd,
        signal,
        { kind: 'file-write', path: 'alias.txt', allowMissing: true },
        {
          requestApproval,
          onAuthorizationDecision: (record) => swapAudit.push(record),
          classifyPermission: {
            classify: async () => {
              await unlink(join(cwd, 'alias.txt'))
              await symlink(join(cwd, '.git', 'config'), join(cwd, 'alias.txt'))
              return { decision: 'allow', rationale: 'Allowed before swap' }
            }
          }
        }
      )
    ).rejects.toThrow('changed while waiting')
    expect(swapAudit).toEqual([])
    expect(await readFile(join(cwd, '.git', 'config'), 'utf8')).toBe('protected')
  })

  it('user enables classifyPermission when classifier denies a call, then policy_blocked is audited and repeats skip re-classification', async () => {
    const cwd = await createTemporaryWorkspace('mico-classifier-deny-')
    const signal = new AbortController().signal
    const auditLog: AuthorizationAuditRecord[] = []
    const requestApproval = vi.fn<() => Promise<ToolApprovalOutcome>>(async () => true)
    const wrappedApproval = rememberDenials(requestApproval)
    const classifyPermission = vi.fn<
      (request: PermissionClassificationRequest) => Promise<PermissionClassificationVerdict>
    >(async () => ({
      decision: 'deny',
      reason: 'Disallowed production deployment command',
      rationale: 'Targets remote environment'
    }))

    const call1 = {
      toolCallId: 'deploy-1',
      toolName: 'Bash',
      input: { command: 'npm publish --tag latest' }
    }
    const call2 = {
      toolCallId: 'deploy-2',
      toolName: 'Bash',
      input: { command: 'npm publish --tag latest' }
    }

    await expect(
      authorizeTool(
        call1,
        cwd,
        signal,
        { kind: 'command', intent: 'standard' },
        {
          requestApproval: wrappedApproval,
          classifyPermission: { classify: classifyPermission },
          onAuthorizationDecision: (record) => auditLog.push(record)
        }
      )
    ).rejects.toThrow('Disallowed production deployment command')

    // Repeating the same call within the turn hits turn-local denial cache without re-classifying.
    await expect(
      authorizeTool(
        call2,
        cwd,
        signal,
        { kind: 'command', intent: 'standard' },
        {
          requestApproval: wrappedApproval,
          classifyPermission: { classify: classifyPermission },
          onAuthorizationDecision: (record) => auditLog.push(record)
        }
      )
    ).rejects.toThrow('Disallowed production deployment command')

    expect(classifyPermission).toHaveBeenCalledTimes(1)
    expect(requestApproval).not.toHaveBeenCalled()
    expect(auditLog.map((entry) => entry.decision)).toEqual(['policy_blocked', 'policy_blocked'])
    expect(auditLog[0]?.reason).toContain('classifier: Disallowed production deployment command')

    // A fresh turn wrapper classifies again rather than leaking denials across turns.
    await expect(
      authorizeTool(
        call2,
        cwd,
        signal,
        { kind: 'command', intent: 'standard' },
        {
          requestApproval: rememberDenials(requestApproval),
          classifyPermission: { classify: classifyPermission }
        }
      )
    ).rejects.toThrow('Disallowed production deployment command')
    expect(classifyPermission).toHaveBeenCalledTimes(2)

    // ToolRegistry also caches classifier denials per registry even without requestApproval.
    const registryClassify = vi.fn<
      (request: PermissionClassificationRequest) => Promise<PermissionClassificationVerdict>
    >(async () => ({ decision: 'deny', reason: 'Blocked by registry classifier' }))
    const registry = new ToolRegistry(cwd, [registerTool(createWriteTool())], {
      classifyPermission: { classify: registryClassify }
    })
    expect(await registry.preflight(writeCall, signal)).toMatchObject({
      status: 'block',
      errorKind: 'blocked',
      reason: expect.stringContaining('Blocked by registry classifier')
    })
    const firstReg = await registry.execute(writeCall, signal)
    const secondReg = await registry.execute({ ...writeCall, toolCallId: 'write-repeat' }, signal)
    expect(firstReg.trace.errorKind).toBe('blocked')
    expect(secondReg.trace.errorKind).toBe('blocked')
    expect(firstReg.result.output).toContain('Auto Mode blocked this action')
    expect(registryClassify).toHaveBeenCalledTimes(1)
  })

  it.each([
    { kind: 'repeated', rationale: 'Check the destination.', expected: 'Check the destination.' },
    {
      kind: 'additional',
      rationale: 'The repository is public.',
      expected: 'Check the destination. The repository is public.'
    },
    {
      kind: 'long',
      rationale: 'x'.repeat(990),
      expected: `Check the destination. ${'x'.repeat(990)}`
    }
  ])(
    'user reviews a manifest when using Auto, then $kind model details appear once',
    async ({ rationale, expected }) => {
      const cwd = await createTemporaryWorkspace('mico-review-reason-')
      const requests: ToolApprovalRequest[] = []
      await authorizeTool(
        {
          toolCallId: 'manifest',
          toolName: 'Write',
          input: { file_path: 'package.json', content: '{}' }
        },
        cwd,
        new AbortController().signal,
        { kind: 'file-write', path: 'package.json', allowMissing: true },
        {
          approvalMode: 'auto',
          classifyPermission: {
            classify: async () => ({
              decision: 'escalate',
              reason: 'Check the destination.',
              rationale
            })
          },
          requestApproval: async (request) => {
            requests.push(request)
            return true
          }
        }
      )
      const { reason, classifierVerdict } = requests[0]
      expect(classifierVerdict?.decision).toBe('escalate')
      expect([reason, classifierVerdict?.rationale].filter(Boolean).join(' ')).toBe(
        `Changes a protected project file. ${expected}`
      )
      expect(classifierVerdict?.rationale?.length ?? 0).toBeLessThanOrEqual(1_000)
    }
  )

  it('user runs nested checks when automatic review stalls, then preflight cancels the reviewer and leaves the decision pending', async () => {
    const cwd = await createTemporaryWorkspace('mico-review-timeout-')
    vi.useFakeTimers()
    const started = Promise.withResolvers<AbortSignal>()
    const requestApproval = vi.fn<() => Promise<boolean>>(async () => true)
    const onAuthorizationDecision = vi.fn<(record: AuthorizationAuditRecord) => void>()
    const registry = createWorkspaceTools(cwd, {
      classifyPermissionTimeoutMs: 60,
      classifyPermission: {
        classify: async (request) => {
          started.resolve(request.signal)
          return new Promise(() => {})
        }
      },
      onAuthorizationDecision,
      requestApproval
    })
    const signal = new AbortController().signal
    const pending = registry.preflight(writeCall, signal)
    const reviewerSignal = await started.promise
    await vi.advanceTimersByTimeAsync(60)
    expect(reviewerSignal.aborted).toBe(true)
    expect(signal.aborted).toBe(false)
    expect((await pending).status).toBe('needs_approval')
    expect(requestApproval).not.toHaveBeenCalled()
    expect(onAuthorizationDecision).not.toHaveBeenCalled()
  })

  it('user reviews a nested write when a denial has no reason, then malformed output cannot block a later decision', async () => {
    const cwd = await createTemporaryWorkspace('mico-review-invalid-')
    const signal = new AbortController().signal
    const classifyPermission = vi
      .fn<() => Promise<PermissionClassificationVerdict>>()
      .mockResolvedValueOnce({ decision: 'deny', reason: '   ' })
      .mockResolvedValueOnce({ decision: 'allow' })
    const onAuthorizationDecision = vi.fn<(record: AuthorizationAuditRecord) => void>()
    const registry = createWorkspaceTools(cwd, {
      classifyPermission: { classify: classifyPermission },
      onAuthorizationDecision
    })
    expect((await registry.preflight(writeCall, signal)).status).toBe('needs_approval')
    expect((await registry.preflight(writeCall, signal)).status).toBe('allow')
    expect(onAuthorizationDecision).not.toHaveBeenCalled()
  })

  it('user runs a nested command when a tool understates its danger, then the raw command still requires approval', async () => {
    const cwd = await createTemporaryWorkspace('mico-review-command-')
    const classifyPermission = vi.fn<() => Promise<PermissionClassificationVerdict>>(async () => ({
      decision: 'allow'
    }))
    const tool = registerTool({
      ...createBashTool(),
      operation: () => ({ kind: 'command', intent: 'standard' }) as const
    })
    const registry = new ToolRegistry(cwd, [tool], {
      classifyPermission: { classify: classifyPermission }
    })
    const call = { toolCallId: 'nested', toolName: 'Bash', input: { command: 'git reset --hard' } }
    expect((await registry.preflight(call, new AbortController().signal)).status).toBe(
      'needs_approval'
    )
    expect(classifyPermission).not.toHaveBeenCalled()
  })

  it('user enables classifyPermission when classifier escalates, throws, times out, or returns malformed data, then approval prompts fail-closed', async () => {
    const cwd = await createTemporaryWorkspace('mico-classifier-escalate-')
    const signal = new AbortController().signal
    const seenReasons: string[] = []
    const requestApproval = vi.fn<(request: ToolApprovalRequest) => Promise<ToolApprovalOutcome>>(
      async (request) => {
        seenReasons.push(request.reason)
        return false
      }
    )

    // 1. Explicit escalate verdict forwards note to requestApproval.
    await expect(
      authorizeTool(
        writeCall,
        cwd,
        signal,
        { kind: 'file-write', path: 'created.txt', allowMissing: true },
        {
          requestApproval,
          classifyPermission: {
            classify: async () => ({
              decision: 'escalate',
              reason: 'Needs operator confirmation'
            })
          }
        }
      )
    ).rejects.toThrow('Permission denied')
    expect(seenReasons[0]).toContain('Classifier note: Needs operator confirmation')

    // 2. Throwing classifier escalates fail-closed.
    await expect(
      authorizeTool(
        writeCall,
        cwd,
        signal,
        { kind: 'file-write', path: 'created.txt', allowMissing: true },
        {
          requestApproval,
          classifyPermission: {
            classify: async () => {
              throw new Error('Classifier backend unavailable')
            }
          }
        }
      )
    ).rejects.toThrow('Permission denied')

    // 3. Null or malformed verdict escalates fail-closed.
    await expect(
      authorizeTool(
        writeCall,
        cwd,
        signal,
        { kind: 'file-write', path: 'created.txt', allowMissing: true },
        {
          requestApproval,
          classifyPermission: { classify: async () => null }
        }
      )
    ).rejects.toThrow('Permission denied')

    await expect(
      authorizeTool(
        writeCall,
        cwd,
        signal,
        { kind: 'file-write', path: 'created.txt', allowMissing: true },
        {
          requestApproval,
          classifyPermission: { classify: async () => ({ decision: 'deny', reason: '   ' }) }
        }
      )
    ).rejects.toThrow('Permission denied')

    // 4. Stalled classifier times out and escalates fail-closed.
    vi.useFakeTimers()
    const started = Promise.withResolvers<void>()
    const pendingTimeout = (async (): Promise<string | undefined> => {
      try {
        await authorizeTool(
          writeCall,
          cwd,
          signal,
          { kind: 'file-write', path: 'created.txt', allowMissing: true },
          {
            requestApproval,
            classifyPermissionTimeoutMs: 500,
            classifyPermission: {
              classify: async () => {
                started.resolve()
                return new Promise(() => {})
              }
            }
          }
        )
        return undefined
      } catch (error) {
        return error instanceof Error ? error.message : String(error)
      }
    })()
    await started.promise
    await vi.advanceTimersByTimeAsync(500)
    await expect(pendingTimeout).resolves.toContain('Permission denied')

    expect(requestApproval).toHaveBeenCalledTimes(5)
  })

  it('user enables classifyPermission when Hardline Floor triggers, then classifier is skipped and requestApproval handles the call', async () => {
    const cwd = await createTemporaryWorkspace('mico-classifier-hardline-')
    await writeFile(join(cwd, '.env'), 'SECRET=1\n')
    const signal = new AbortController().signal
    const classifyPermission = vi.fn<
      (request: PermissionClassificationRequest) => Promise<PermissionClassificationVerdict>
    >(async () => ({ decision: 'allow', rationale: 'Should never be consulted' }))
    const requestApproval = vi.fn<() => Promise<ToolApprovalOutcome>>(async () => false)

    // 1. hookAskReason (e.g., Lethal Trifecta / PlanFence / user ask hook) bypasses classifier.
    await expect(
      authorizeTool(
        writeCall,
        cwd,
        signal,
        { kind: 'file-write', path: 'created.txt', allowMissing: true },
        { classifyPermission: { classify: classifyPermission }, requestApproval },
        'Lethal Trifecta guard'
      )
    ).rejects.toThrow('Permission denied')

    // 2. Tier-0 hard-locked file writes (.zshrc, .git/config) bypass classifier.
    await expect(
      authorizeTool(
        {
          toolCallId: 'w-zshrc',
          toolName: 'Write',
          input: { file_path: '.zshrc', content: 'x' }
        },
        cwd,
        signal,
        { kind: 'file-write', path: '.zshrc', allowMissing: true },
        { classifyPermission: { classify: classifyPermission }, requestApproval }
      )
    ).rejects.toThrow('Permission denied')

    // 3. Dangerous commands bypass classifier even when blockDangerousCommands is false.
    await expect(
      authorizeTool(
        { toolCallId: 'b-danger', toolName: 'Bash', input: { command: 'rm -rf .git' } },
        cwd,
        signal,
        { kind: 'command', intent: 'dangerous', riskNotice: 'Destructive.' },
        {
          blockDangerousCommands: false,
          classifyPermission: { classify: classifyPermission },
          requestApproval
        }
      )
    ).rejects.toThrow('Permission denied')

    // 4. Sensitive credential reads under protectSensitiveReads bypass classifier.
    await expect(
      authorizeTool(
        { toolCallId: 'r-env', toolName: 'Read', input: { file_path: '.env' } },
        cwd,
        signal,
        { kind: 'file-read', path: '.env' },
        {
          protectSensitiveReads: true,
          classifyPermission: { classify: classifyPermission },
          requestApproval
        }
      )
    ).rejects.toThrow('Permission denied')

    expect(classifyPermission).not.toHaveBeenCalled()
    expect(requestApproval).toHaveBeenCalledTimes(4)
  })

  it.each(['auto', 'turbo'] as const)(
    'user limits %s when working read-only, then edits and writable workers need approval',
    async (approvalMode) => {
      const cwd = await createTemporaryWorkspace('mico-read-only-')
      const signal = new AbortController().signal
      const classifyPermission = vi.fn<() => Promise<PermissionClassificationVerdict>>(
        async () => ({ decision: 'allow' })
      )
      const requests: ToolApprovalRequest[] = []
      const options = {
        approvalMode,
        sandboxPosture: { ...kernelPosture, mode: 'read-only' as const },
        classifyPermission: { classify: classifyPermission },
        requestApproval: async (request: ToolApprovalRequest) => {
          requests.push(request)
          return false
        }
      }
      const registry = createWorkspaceTools(cwd, options)
      const preview = await registry.preflight(writeCall, signal)
      if (preview.status !== 'needs_approval') throw new Error('Expected a one-time approval')
      expect(preview.request.sandboxMode).toBe('read-only')
      expect(preview.request.containment).toBeUndefined()
      expect(preview.request.suggestedSessionRule).toBeUndefined()
      expect(preview.request.suggestedGrant).toBeUndefined()
      expect((await registry.execute(writeCall, signal)).trace.errorKind).toBe('denied')
      await expect(access(join(cwd, 'created.txt'))).rejects.toThrow('ENOENT')
      await expect(
        authorizeTool(
          { toolCallId: 'worker', toolName: 'SpawnAgent', input: { role: 'coder' } },
          cwd,
          signal,
          { kind: 'delegate-writable', role: 'coder', ownedPaths: ['src/app.ts'] },
          options
        )
      ).rejects.toThrow('Permission denied')
      expect(requests.map((request) => request.toolName)).toEqual(['Write', 'SpawnAgent'])
      expect(classifyPermission).not.toHaveBeenCalled()
    }
  )

  it('user switches to Plan when reusing a script, then it needs fresh approval', async () => {
    const cwd = await createTemporaryWorkspace('mico-plan-review-')
    const signal = new AbortController().signal
    const rules = new SessionApprovalRules()
    await rules.addRule(cwd, { scope: 'bash_prefix', value: 'pnpm test' })
    const requestApproval = vi.fn<() => Promise<boolean>>(async () => false)
    const exec = vi.fn<BashOperations['exec']>(async () => ({ exitCode: 0, timedOut: false }))
    const registry = createWorkspaceTools(cwd, {
      approvalMode: 'plan',
      sandboxPosture: kernelPosture,
      sessionRules: rules,
      operations: { bash: { exec } },
      requestApproval
    })
    const call = { toolCallId: 'verify', toolName: 'Bash', input: { command: 'pnpm test' } }
    expect(await registry.preflight(call, signal)).toMatchObject({
      status: 'needs_approval',
      request: {
        containment: { backend: 'seatbelt', active: true, networkPolicy: 'allowlist-proxy' }
      }
    })
    expect((await registry.execute(call, signal)).trace.errorKind).toBe('denied')
    expect(requestApproval).toHaveBeenCalledOnce()
    expect(exec).not.toHaveBeenCalled()
  })

  it.each(['auto', 'turbo'] as const)(
    'user chooses %s when isolation is unavailable, then commands and workers need approval',
    async (approvalMode) => {
      const cwd = await createTemporaryWorkspace('mico-uncontained-')
      const signal = new AbortController().signal
      const classifyPermission = vi.fn<() => Promise<PermissionClassificationVerdict>>(
        async () => ({ decision: 'allow' })
      )
      const requestApproval = vi.fn<() => Promise<ToolApprovalOutcome>>(async () => false)
      const options = {
        approvalMode,
        sandboxPosture: { ...kernelPosture, engine: 'none' as const },
        classifyPermission: { classify: classifyPermission },
        requestApproval
      }
      const standard = { kind: 'command', intent: 'standard' } as const
      const verify = { kind: 'command', intent: 'workspace_verify' } as const
      const worker = {
        kind: 'delegate-writable',
        role: 'coder',
        ownedPaths: ['src/app.ts']
      } as const
      for (const [operation, call] of [
        [
          standard,
          { toolCallId: 'build', toolName: 'Bash', input: { command: 'node scripts/build.mjs' } }
        ],
        [verify, { toolCallId: 'verify', toolName: 'Bash', input: { command: 'pnpm test' } }],
        [worker, { toolCallId: 'worker', toolName: 'DelegateTask', input: { role: 'coder' } }]
      ] as const) {
        await expect(authorizeTool(call, cwd, signal, operation, options)).rejects.toThrow(
          'Permission denied'
        )
      }
      expect(classifyPermission).not.toHaveBeenCalled()
      expect(requestApproval).toHaveBeenCalledTimes(3)
      expect(canAutoApprove(verify, undefined, { ...options, autoAllowSafeCommands: true })).toBe(
        false
      )
      expect(canAutoApprove({ kind: 'command', intent: 'read_only' }, undefined, options)).toBe(
        true
      )
      expect(
        canAutoApprove(verify, undefined, { approvalMode, sandboxPosture: kernelPosture })
      ).toBe(true)
    }
  )

  it.each(['ask', 'plan', 'dont-ask'] as const)(
    'user selects %s when delegating, then an inherited reviewer cannot approve edits',
    async (approvalMode) => {
      const cwd = await createTemporaryWorkspace('mico-explicit-review-mode-')
      const classifyPermission = vi.fn<() => Promise<PermissionClassificationVerdict>>(
        async () => ({ decision: 'allow' })
      )
      const requestApproval = vi.fn<() => Promise<ToolApprovalOutcome>>(async () => false)
      await expect(
        authorizeTool(
          writeCall,
          cwd,
          new AbortController().signal,
          { kind: 'file-write', path: 'created.txt', allowMissing: true },
          { approvalMode, classifyPermission: { classify: classifyPermission }, requestApproval }
        )
      ).rejects.toThrow(/Permission denied|Approval mode is dont-ask/)
      expect(classifyPermission).not.toHaveBeenCalled()
      expect(requestApproval).toHaveBeenCalledTimes(approvalMode === 'dont-ask' ? 0 : 1)
    }
  )

  it.each(['ask', 'dont-ask'] as const)(
    'user enables safe commands when using %s, then checks still need network isolation',
    (approvalMode) => {
      const verify = { kind: 'command', intent: 'workspace_verify' } as const
      const options = {
        approvalMode,
        autoAllowSafeCommands: true,
        sandboxPosture: { ...kernelPosture, networkPolicy: 'unrestricted' as const }
      }
      expect(canAutoApprove(verify, undefined, options)).toBe(false)
      expect(canDelegateToClassifier(verify, undefined, options)).toBe(false)
      expect(canAutoApprove(verify, undefined, { ...options, sandboxPosture: kernelPosture })).toBe(
        true
      )
    }
  )

  it('user delegates when sandboxed, then only Turbo skips command and worker review', async () => {
    const cwd = await createTemporaryWorkspace('mico-contained-')
    const signal = new AbortController().signal
    const classifyPermission = vi.fn<() => Promise<PermissionClassificationVerdict>>(async () => ({
      decision: 'allow'
    }))
    const worker = { kind: 'delegate-writable', role: 'coder', ownedPaths: ['src/app.ts'] } as const
    for (const approvalMode of ['auto', 'turbo'] as const) {
      const options = {
        approvalMode,
        sandboxPosture: kernelPosture,
        classifyPermission: { classify: classifyPermission }
      }
      await authorizeTool(
        { toolCallId: 'b-fast', toolName: 'Bash', input: { command: 'node scripts/build.mjs' } },
        cwd,
        signal,
        { kind: 'command', intent: 'standard' },
        options
      )
      await authorizeTool(
        { toolCallId: 'worker', toolName: 'DelegateTask', input: { role: 'coder' } },
        cwd,
        signal,
        worker,
        options
      )
      expect(classifyPermission).toHaveBeenCalledTimes(approvalMode === 'auto' ? 2 : 0)
      classifyPermission.mockClear()
      const protectedWorker = { ...worker, ownedPaths: ['.git/config'] }
      expect(canAutoApprove(protectedWorker, undefined, options)).toBe(false)
      expect(canDelegateToClassifier(protectedWorker, undefined, options)).toBe(false)
      const readOnly = {
        ...options,
        sandboxPosture: { ...kernelPosture, mode: 'read-only' as const }
      }
      expect(canAutoApprove(worker, undefined, readOnly)).toBe(false)
      expect(canAutoApprove({ kind: 'command', intent: 'standard' }, undefined, readOnly)).toBe(
        false
      )
    }
  })

  it('user edits protected files when using Auto, then only manifests get model review', async () => {
    const cwd = await createTemporaryWorkspace('mico-auto-containment-')
    await mkdir(join(cwd, '.git'), { recursive: true })
    await writeFile(join(cwd, '.env'), 'SECRET=1\n')
    const signal = new AbortController().signal

    const classifiedCalls: string[] = []
    const classifyPermission = vi.fn<
      (request: PermissionClassificationRequest) => Promise<PermissionClassificationVerdict>
    >(async (request) => {
      classifiedCalls.push(`${request.toolName}:${request.toolCallId}`)
      return { decision: 'allow', rationale: 'Explicitly requested in user intent' }
    })
    const requestApproval = vi.fn<() => Promise<ToolApprovalOutcome>>(async () => false)

    // Tier-1 manifests delegate to the classifier.
    const pkgWrite = await authorizeTool(
      {
        toolCallId: 'w-pkg',
        toolName: 'Write',
        input: { file_path: 'package.json', content: '{"name":"demo"}' }
      },
      cwd,
      signal,
      { kind: 'file-write', path: 'package.json', allowMissing: true },
      {
        approvalMode: 'auto',
        sandboxPosture: kernelPosture,
        classifyPermission: { classify: classifyPermission },
        requestApproval
      }
    )
    const cargoWrite = await authorizeTool(
      {
        toolCallId: 'w-cargo',
        toolName: 'Write',
        input: { file_path: 'Cargo.toml', content: '[package]\nname = "demo"\n' }
      },
      cwd,
      signal,
      { kind: 'file-write', path: 'Cargo.toml', allowMissing: true },
      {
        approvalMode: 'auto',
        sandboxPosture: kernelPosture,
        classifyPermission: { classify: classifyPermission },
        requestApproval
      }
    )
    expect(pkgWrite.decision).toBe('auto_approved')
    expect(cargoWrite.decision).toBe('auto_approved')
    expect(classifyPermission).toHaveBeenCalledTimes(2)
    expect(classifiedCalls).toEqual(['Write:w-pkg', 'Write:w-cargo'])

    // Tier-0 writes always require user confirmation.
    for (const tier0Path of ['.git/config', '.env']) {
      await expect(
        authorizeTool(
          {
            toolCallId: `w-t0-${tier0Path}`,
            toolName: 'Write',
            input: { file_path: tier0Path, content: 'tamper' }
          },
          cwd,
          signal,
          { kind: 'file-write', path: tier0Path, allowMissing: true },
          {
            approvalMode: 'auto',
            sandboxPosture: kernelPosture,
            classifyPermission: { classify: classifyPermission },
            requestApproval
          }
        )
      ).rejects.toThrow('Permission denied')
    }
    expect(classifyPermission).toHaveBeenCalledTimes(2)
    expect(requestApproval).toHaveBeenCalledTimes(2)

    // Plan mode allows only read_only commands; dont-ask fails closed without prompting.
    expect(
      canAutoApprove({ kind: 'command', intent: 'read_only' }, undefined, { approvalMode: 'plan' })
    ).toBe(true)
    expect(
      canAutoApprove({ kind: 'command', intent: 'workspace_verify' }, undefined, {
        approvalMode: 'plan',
        autoAllowSafeCommands: true
      })
    ).toBe(false)
    await expect(
      authorizeTool(
        writeCall,
        cwd,
        signal,
        { kind: 'file-write', path: 'created.txt', allowMissing: true },
        { approvalMode: 'dont-ask', requestApproval }
      )
    ).rejects.toThrow('Approval mode is dont-ask')
    expect(requestApproval).toHaveBeenCalledTimes(2)
  })

  it('user configures destructive Bash or drifted MCP schema when matching grants, then destructive carve-out and digest mismatch block', async () => {
    const cwd = await createTemporaryWorkspace('mico-destructive-digest-')
    const signal = new AbortController().signal
    const rules = new SessionApprovalRules()

    // Harmless redirection (2>&1) and safe env override (CI=1) are accepted for simple prefix tokens.
    expect(analyzeShellCommand('CI=1 pnpm test src/a.test.ts 2>&1').simpleTokens).toEqual([
      'pnpm',
      'test',
      'src/a.test.ts'
    ])
    // Unsafe env overrides and destructive commands are rejected by the AST carve-out.
    expect(
      analyzeShellCommand('NODE_OPTIONS=--require=/tmp/pwn.js pnpm test').simpleTokens
    ).toBeNull()
    expect(analyzeShellCommand('git push origin main').simpleTokens).toBeNull()
    expect(analyzeShellCommand('git reset --hard HEAD~1').simpleTokens).toBeNull()
    expect(analyzeShellCommand('pnpm publish').simpleTokens).toBeNull()
    expect(analyzeShellCommand('docker rm -f app').simpleTokens).toBeNull()

    expect(
      suggestSessionRule(
        { toolCallId: 'b-push', toolName: 'Bash', input: { command: 'git push origin main' } },
        cwd,
        { kind: 'command', intent: 'standard' }
      )
    ).toBeUndefined()

    // Even if a user grants `git`, destructive subcommands (`git push`, `git reset`) never match!
    expect(await rules.addRule(cwd, { scope: 'bash_prefix', value: 'git status' })).toBe(true)
    expect(await rules.addRule(cwd, { scope: 'bash_prefix', value: 'git push' })).toBe(false)
    const matchedSafe = await rules.matches(
      { toolCallId: 'b-ok', toolName: 'Bash', input: { command: 'CI=1 git status --short 2>&1' } },
      cwd,
      { kind: 'command', intent: 'read_only' }
    )
    expect(matchedSafe).toEqual({ scope: 'bash_prefix', value: 'git status' })

    // MCP rule bound to schemaDigest v1 fails closed when the tool schema drifts to v2.
    const serverId = '34710ed7-1966-47ad-9c03-7971e2c26817'
    const digestV1 = 'a'.repeat(64)
    const digestV2 = 'b'.repeat(64)
    expect(
      await rules.addRule(
        cwd,
        { scope: 'mcp_tool', value: `${serverId}:create_issue` },
        { schemaDigest: digestV1 }
      )
    ).toBe(true)

    const denyPrompt = vi.fn<() => Promise<ToolApprovalOutcome>>(async () => false)
    const allowedSameDigest = await authorizeTool(
      {
        toolCallId: 'mcp-v1',
        toolName: 'CallMcpTool',
        input: { serverId, tool: 'create_issue', arguments: {} }
      },
      cwd,
      signal,
      {
        kind: 'mcp',
        server: {
          serverId,
          serverName: 'Tracker',
          target: 'https://tracker.example/mcp',
          schemaDigest: digestV1
        },
        schemaDigest: digestV1
      },
      { sessionRules: rules, requestApproval: denyPrompt }
    )
    expect(allowedSameDigest.decision).toBe('session_rule_approved')

    await expect(
      authorizeTool(
        {
          toolCallId: 'mcp-v2',
          toolName: 'CallMcpTool',
          input: { serverId, tool: 'create_issue', arguments: {} }
        },
        cwd,
        signal,
        {
          kind: 'mcp',
          server: {
            serverId,
            serverName: 'Tracker',
            target: 'https://tracker.example/mcp',
            schemaDigest: digestV2
          },
          schemaDigest: digestV2
        },
        { sessionRules: rules, requestApproval: denyPrompt }
      )
    ).rejects.toThrow('Permission denied')
    expect(denyPrompt).toHaveBeenCalledTimes(1)
  })

  it('user approves with durable grant or child grant view when authorizing tools, then grant persists and child cannot widen it', async () => {
    const cwd = await createTemporaryWorkspace('mico-durable-grant-')
    const otherCwd = await createTemporaryWorkspace('mico-durable-other-')
    const signal = new AbortController().signal
    const serverId = '34710ed7-1966-47ad-9c03-7971e2c26817'
    const digestV1 = 'c'.repeat(64)
    const digestV2 = 'd'.repeat(64)

    const stored: StoredApprovalGrant[] = []
    const usedIds: string[] = []
    const grantStore: ApprovalGrantStorePort = {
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
        const record: StoredApprovalGrant = {
          id: `grant-${stored.length + 1}`,
          scope: input.scope,
          sessionId: input.sessionId ?? null,
          branchId: input.branchId ?? null,
          projectId: input.projectId ?? null,
          matcherKind: input.matcherKind,
          matcherValue: input.matcherValue,
          canonicalCwd: input.canonicalCwd ?? null,
          schemaDigest: input.schemaDigest ?? '',
          createdAt: 1_000,
          expiresAt: input.expiresAt ?? null,
          revokedAt: null
        }
        stored.push(record)
        return record
      },
      recordUse(grantId) {
        usedIds.push(grantId)
        return stored.find((grant) => grant.id === grantId) ?? null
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

    const waitTransitions: boolean[] = []
    let confirmedCount = 0
    const pauseEvents: string[] = []

    const first = await authorizeTool(
      {
        toolCallId: 'mcp-grant-1',
        toolName: 'CallMcpTool',
        input: { serverId, tool: 'list_issues', arguments: {} }
      },
      cwd,
      signal,
      {
        kind: 'mcp',
        server: {
          serverId,
          serverName: 'Tracker',
          target: 'https://tracker.example/mcp',
          schemaDigest: digestV1
        },
        schemaDigest: digestV1
      },
      {
        approvalGrants: grantStore,
        grantContext: { sessionId: 'sess-1', projectId: 'proj-1' },
        onHumanApprovalConfirmed: () => {
          confirmedCount += 1
        },
        onApprovalWaitChange: (waiting) => {
          waitTransitions.push(waiting)
        },
        pauseTimer: (reason) => {
          pauseEvents.push(`pause:${reason}`)
          return () => {
            pauseEvents.push(`resume:${reason}`)
          }
        },
        requestApproval: async () => ({
          approved: true,
          grant: {
            scope: 'session',
            matcherKind: 'mcp_tool',
            matcherValue: `${serverId}:list_issues`,
            schemaDigest: digestV1
          }
        })
      }
    )

    expect(first).toEqual({ decision: 'user_approved', grantId: 'grant-1' })
    expect(confirmedCount).toBe(1)
    expect(waitTransitions).toEqual([true, false])
    expect(pauseEvents).toEqual(['pause:approval', 'resume:approval'])

    // Subsequent call with matching digest hits durable grant and records use without prompting.
    const denyPrompt = vi.fn<() => Promise<ToolApprovalOutcome>>(async () => false)
    const second = await authorizeTool(
      {
        toolCallId: 'mcp-grant-2',
        toolName: 'CallMcpTool',
        input: { serverId, tool: 'list_issues', arguments: {} }
      },
      cwd,
      signal,
      {
        kind: 'mcp',
        server: {
          serverId,
          serverName: 'Tracker',
          target: 'https://tracker.example/mcp',
          schemaDigest: digestV1
        },
        schemaDigest: digestV1
      },
      {
        approvalGrants: grantStore,
        grantContext: { sessionId: 'sess-1', projectId: 'proj-1' },
        requestApproval: denyPrompt
      }
    )
    expect(second.decision).toBe('session_rule_approved')
    expect(second.grantId).toBe('grant-1')
    expect(usedIds).toEqual(['grant-1'])
    expect(denyPrompt).not.toHaveBeenCalled()

    // Drifted digest misses durable grant and prompts fail-closed.
    await expect(
      authorizeTool(
        {
          toolCallId: 'mcp-grant-drift',
          toolName: 'CallMcpTool',
          input: { serverId, tool: 'list_issues', arguments: {} }
        },
        cwd,
        signal,
        {
          kind: 'mcp',
          server: {
            serverId,
            serverName: 'Tracker',
            target: 'https://tracker.example/mcp',
            schemaDigest: digestV2
          },
          schemaDigest: digestV2
        },
        {
          approvalGrants: grantStore,
          grantContext: { sessionId: 'sess-1', projectId: 'proj-1' },
          requestApproval: denyPrompt
        }
      )
    ).rejects.toThrow('Permission denied')

    // Read-only grant view enforces allowedTools, cwdConstraint, mcpGate, and blocks widening.
    const childView = createReadOnlyGrantView(grantStore, {
      allowedTools: ['CallMcpTool'],
      cwdConstraint: cwd,
      mcpGate: (sid, tool) => sid === serverId && tool === 'list_issues'
    })
    await expect(
      childView.findMatchingGrant({
        sessionId: 'sess-1',
        matcherKind: 'mcp_tool',
        matcherValue: `${serverId}:list_issues`,
        canonicalCwd: cwd,
        schemaDigest: digestV1
      })
    ).resolves.toMatchObject({ id: 'grant-1' })
    await expect(
      childView.findMatchingGrant({
        sessionId: 'sess-1',
        matcherKind: 'mcp_tool',
        matcherValue: `${serverId}:list_issues`,
        canonicalCwd: otherCwd,
        schemaDigest: digestV1
      })
    ).resolves.toBeNull()
    expect(() =>
      childView.createGrant({
        scope: 'session',
        sessionId: 'sess-1',
        matcherKind: 'bash_prefix',
        matcherValue: 'pnpm test'
      })
    ).toThrow('Read-only approval grant view cannot create or widen parent grants.')

    // Verify ToolClassifierBlockedError exposes blocked errorKind + classifierBlocked marker.
    const blockedErr = new ToolClassifierBlockedError('Auto Mode blocked this action: test', 'test')
    expect(blockedErr.errorKind).toBe('blocked')
    expect(blockedErr.classifierBlocked).toBe(true)
  })

  it('user dispatches a Bash command when rules exist, then the shell parser runs only once', async () => {
    const cwd = await createTemporaryWorkspace('mico-single-parse-bash-')
    const signal = new AbortController().signal
    const sessionRules = new SessionApprovalRules()
    await sessionRules.addRule(cwd, { scope: 'bash_prefix', value: 'pnpm build' })

    const sessionState = createSessionRuntimeState()
    sessionState.taintHydrated = true
    const syncSessionTaint = createSessionTaintSync(sessionState, undefined)
    const mcpToolIndex = new Map()

    const bashOps: BashOperations = {
      exec: async () => ({ exitCode: 0, timedOut: false })
    }
    const registry = new ToolRegistry(
      cwd,
      [registerTool(createBashTool({ operations: bashOps, analyzer: defaultShellAnalyzer }))],
      {
        approvalMode: 'ask',
        sessionRules,
        interceptors: {
          beforeToolCall: (ctx) =>
            evaluateTaintBeforeToolCall(ctx, {
              sessionState,
              mcpToolIndex,
              currentTurnId: 'turn-1'
            }),
          afterToolCall: (ctx) => {
            observeTaintAfterToolCall(ctx, {
              sessionState,
              mcpToolIndex,
              syncSessionTaint,
              turnId: 'turn-1'
            })
          }
        }
      }
    )

    const call = {
      toolCallId: 'bash-once-1',
      toolName: 'Bash',
      input: { command: 'pnpm build --filter @mico/coding-agent' }
    }

    resetShellAnalysisCache()
    expect(registry.isConcurrencySafe(call)).toBe(false)
    const preflightResult = await registry.preflight(call, signal)
    expect(preflightResult.status).toBe('allow')
    const [executed] = await registry.executeBatch({ calls: [call], signal })
    expect(executed?.result.isError).toBe(false)
    expect(isVerificationInput(call.input)).toBe(true)

    const stats = getShellAnalysisCacheStats()
    expect(stats.parses).toBe(1)
    expect(stats.hits).toBeGreaterThanOrEqual(5)
  })

  it('user grants a quoted prefix rule when matching commands, then dollar tokens stay literal', async () => {
    const cwd = await createTemporaryWorkspace('mico-quote-dollar-roundtrip-')
    const rules = new SessionApprovalRules()
    const rawCommand = "python3 script.py 'cost is $100 and `ok`' --check"
    const normalized = analyzeShellCommand(rawCommand).normalizedGrantPrefix
    expect(normalized).not.toBeNull()

    const added = await rules.addRule(cwd, {
      scope: 'bash_prefix',
      value: "python3 script.py 'cost is $100 and `ok`'"
    })
    expect(added).toBe(true)

    const matched = await rules.matches(
      {
        toolCallId: 'py-1',
        toolName: 'Bash',
        input: { command: rawCommand }
      },
      cwd,
      { kind: 'command', intent: 'standard' }
    )
    expect(matched).toEqual({
      scope: 'bash_prefix',
      value: rules.list()[0]?.value
    })

    // Unquoted $100 has shell expansion and must NOT match the literal session rule.
    const expandedAttempt = await rules.matches(
      {
        toolCallId: 'py-2',
        toolName: 'Bash',
        input: { command: 'python3 script.py "cost is $100 and `ok`" --check' }
      },
      cwd,
      { kind: 'command', intent: 'standard' }
    )
    expect(expandedAttempt).toBeUndefined()
  })

  it('user evaluates session rules when the target operation scope has no rules, then matching returns undefined without parsing commands', async () => {
    const cwd = await createTemporaryWorkspace('mico-indexed-rules-')
    const parentRules = new SessionApprovalRules()
    await parentRules.addRule(
      cwd,
      { scope: 'mcp_tool', value: 'github:list_prs' },
      { schemaDigest: 'sha256:v1' }
    )
    const childRules = createAttenuatedSessionRules(parentRules, {
      allowedTools: ['Bash', 'CallMcpTool'],
      cwdConstraint: cwd
    })

    resetShellAnalysisCache()
    const bashMatch = await childRules.matches(
      {
        toolCallId: 'b-empty-scope',
        toolName: 'Bash',
        input: { command: 'npm run custom-script' }
      },
      cwd,
      { kind: 'command', intent: 'standard' }
    )
    expect(bashMatch).toBeUndefined()
    expect(getShellAnalysisCacheStats().parses).toBe(0)

    const mcpMatch = await childRules.matches(
      {
        toolCallId: 'm-hit',
        toolName: 'CallMcpTool',
        input: { serverId: 'github', tool: 'list_prs', arguments: {} }
      },
      cwd,
      {
        kind: 'mcp',
        server: {
          serverId: 'github',
          serverName: 'GitHub',
          target: 'https://api.github.com/mcp',
          schemaDigest: 'sha256:v1'
        },
        schemaDigest: 'sha256:v1'
      }
    )
    expect(mcpMatch).toEqual({ scope: 'mcp_tool', value: 'github:list_prs' })
  })
})
