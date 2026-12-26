import { createWorkspaceTools } from '../../runtime/workspace-tools'
import { access, mkdir, readFile, symlink, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { PermissionResponseSchema } from '@mico/protocol/schemas'
import { defineAgentTool, registerTool, type ToolOperation } from '../../tools/contract'
import { buildApprovalReason } from './permission-policy'
import {
  authorizeTool,
  rememberDenials,
  SessionApprovalRules,
  type AuthorizationAuditRecord,
  type PermissionClassificationRequest,
  type PermissionClassificationVerdict,
  type ToolApprovalOutcome,
  type ToolApprovalRequest
} from './index'
import { ToolRegistry } from '../../tools/registry'
import { createWriteTool } from '../../tools/filesystem/write-tool'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../tools/test-helpers'

const writeCall = {
  toolCallId: 'write-1',
  toolName: 'Write',
  input: { file_path: 'created.txt', content: 'approved content' }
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
    const denied = await turn.executeBatch([writeCall, retry], signal)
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

  it('user accepts edits when writing ordinary files, then the file is created without prompting', async () => {
    const cwd = await createTemporaryWorkspace('mico-permissions-')
    const { result } = await createWorkspaceTools(cwd, {
      permissionMode: 'acceptEdits'
    }).execute(writeCall, new AbortController().signal)
    expect(result.isError).toBe(false)
    expect(await readFile(join(cwd, 'created.txt'), 'utf8')).toBe('approved content')
  })

  it('user accepts edits when a file tool is renamed, then its write still succeeds', async () => {
    const cwd = await createTemporaryWorkspace('mico-permissions-')
    const signal = new AbortController().signal
    const call = { ...writeCall, toolName: 'Save' }
    const tool = registerTool({ ...createWriteTool(), name: call.toolName })
    const prepared = await tool.prepare(call.input, { cwd, signal, toolCallId: call.toolCallId })

    await authorizeTool(call, cwd, signal, prepared.operation, { permissionMode: 'acceptEdits' })
    await prepared.execute()

    expect(await readFile(join(cwd, 'created.txt'), 'utf8')).toBe('approved content')
  })

  it.each([
    undefined,
    (): ToolOperation => {
      throw new Error('Unknown operation')
    }
  ])(
    'user accepts edits when tool effects are unclassified, then approval is required',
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
          permissionMode: 'acceptEdits'
        })
      ).rejects.toThrow('No approval interface is available')
      await expect(access(join(cwd, 'created.txt'))).rejects.toThrow('ENOENT')
    }
  )

  it('user edits through a protected symlink when accepting edits, then approval is still required', async () => {
    const cwd = await createTemporaryWorkspace('mico-permissions-')
    await mkdir(join(cwd, '.git'))
    await writeFile(join(cwd, '.git', 'config'), 'original')
    await symlink(join(cwd, '.git', 'config'), join(cwd, 'alias.txt'))
    const { result } = await createWorkspaceTools(cwd, {
      permissionMode: 'acceptEdits'
    }).execute(
      { ...writeCall, input: { file_path: 'alias.txt', content: 'changed' } },
      new AbortController().signal
    )
    expect(result.isError).toBe(true)
    expect(await readFile(join(cwd, '.git', 'config'), 'utf8')).toBe('original')
  })

  it('user creates through a dangling protected symlink when accepting edits, then approval is required', async () => {
    const cwd = await createTemporaryWorkspace('mico-permissions-')
    await mkdir(join(cwd, '.git'))
    await symlink(join(cwd, '.git', 'new-config'), join(cwd, 'alias.txt'))
    const { result } = await createWorkspaceTools(cwd, {
      permissionMode: 'acceptEdits'
    }).execute(
      { ...writeCall, input: { file_path: 'alias.txt', content: 'changed' } },
      new AbortController().signal
    )
    expect(result.isError).toBe(true)
    await expect(access(join(cwd, '.git', 'new-config'))).rejects.toThrow('ENOENT')
  })

  it('user receives an empty hook confirmation reason when accepting edits, then approval is still required', async () => {
    const cwd = await createTemporaryWorkspace('mico-permissions-')
    const reasons: string[] = []
    const { result } = await createWorkspaceTools(cwd, {
      permissionMode: 'acceptEdits',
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

  it.each(['.zshenv', '.zlogin', '.bash_login'])(
    'user writes %s when accepting edits, then shell startup changes require approval',
    async (file_path) => {
      const cwd = await createTemporaryWorkspace('mico-permissions-')
      const { result } = await createWorkspaceTools(cwd, {
        permissionMode: 'acceptEdits'
      }).execute(
        { ...writeCall, input: { file_path, content: 'changed' } },
        new AbortController().signal
      )
      expect(result.isError).toBe(true)
      await expect(access(join(cwd, file_path))).rejects.toThrow('ENOENT')
    }
  )

  it.each([
    'AGENTS.md',
    'AGENTS.override.md',
    'CLAUDE.md',
    '.agents/skills/demo/SKILL.md',
    '.github/skills/demo/reference.txt',
    'skills/demo/SKILL.md'
  ])(
    'user changes %s when accepting edits, then project guidance still needs approval',
    async (file_path) => {
      const cwd = await createTemporaryWorkspace('mico-permissions-')
      const requestApproval = vi.fn<() => Promise<boolean>>(async () => false)
      const { result } = await createWorkspaceTools(cwd, {
        permissionMode: 'acceptEdits',
        requestApproval
      }).execute(
        { ...writeCall, input: { file_path, content: 'changed' } },
        new AbortController().signal
      )
      expect(requestApproval).toHaveBeenCalledOnce()
      expect(result.output).toContain('Permission denied')
      await expect(access(join(cwd, file_path))).rejects.toThrow('ENOENT')
    }
  )

  it('user rejects a Bash call when accepting edits, then the command creates no file', async () => {
    const cwd = await createTemporaryWorkspace('mico-permissions-')
    const { result } = await createWorkspaceTools(cwd, {
      permissionMode: 'acceptEdits',
      requestApproval: async () => false
    }).execute(
      { toolCallId: 'bash-1', toolName: 'Bash', input: { command: 'echo changed > created.txt' } },
      new AbortController().signal
    )
    expect(result.isError).toBe(true)
    await expect(access(join(cwd, 'created.txt'))).rejects.toThrow('ENOENT')
  })

  it('user has a blocking hook when accepting edits, then the denied file is not created', async () => {
    const cwd = await createTemporaryWorkspace('mico-permissions-')
    const { result } = await createWorkspaceTools(cwd, {
      permissionMode: 'acceptEdits',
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

  it('user has a hook requiring confirmation when accepting edits, then rejection preserves the workspace', async () => {
    const cwd = await createTemporaryWorkspace('mico-permissions-')
    const { result } = await createWorkspaceTools(cwd, {
      permissionMode: 'acceptEdits',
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

  it('user waits on a stalled hook when accepting edits, then the deadline prevents the write', async () => {
    const cwd = await createTemporaryWorkspace('mico-permissions-')
    vi.useFakeTimers()
    const started = Promise.withResolvers<void>()
    const execution = createWorkspaceTools(cwd, {
      permissionMode: 'acceptEdits',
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

  it('user has a failing observer when an approved write completes, then the successful file result is preserved', async () => {
    const cwd = await createTemporaryWorkspace('mico-permissions-')
    // Main-process logging is an observer seam; keep expected failures out of test output.
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { result } = await createWorkspaceTools(cwd, {
      permissionMode: 'acceptEdits',
      interceptors: {
        afterToolCall: async () => {
          throw new Error('Observer unavailable')
        }
      }
    }).execute(writeCall, new AbortController().signal)
    expect(result.isError).toBe(false)
    expect(await readFile(join(cwd, 'created.txt'), 'utf8')).toBe('approved content')
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('afterToolCall'))
  })

  it('user waits on a stalled afterToolCall hook when a write finishes, then the timeout preserves the settled result', async () => {
    const cwd = await createTemporaryWorkspace('mico-permissions-')
    vi.useFakeTimers()
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const started = Promise.withResolvers<void>()
    const settledOutputs: string[] = []

    const pending = createWorkspaceTools(cwd, {
      permissionMode: 'acceptEdits',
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
    expect(requests[1]?.reason).toContain('Risk notice:')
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

  it.each([
    'package.json',
    'Makefile',
    'GNUmakefile',
    'justfile',
    'pyproject.toml',
    'setup.py',
    'setup.cfg',
    'conftest.py',
    'Cargo.toml',
    '.cargo/config.toml',
    '.gitattributes',
    '.gitconfig',
    '.gitmodules',
    '.envrc',
    '.husky/pre-commit',
    '.github/workflows/release.yml',
    '.npmrc',
    'packages/core/.npmrc',
    '.yarnrc',
    '.yarnrc.yml',
    '.cursor/rules/inject.mdc',
    '.codex/config.toml',
    '.pi/settings.json',
    '.gemini/settings.json',
    'pnpm-workspace.yaml',
    '.pre-commit-config.yaml',
    '.devcontainer/devcontainer.json',
    '.idea/workspace.xml',
    '.direnv/env'
  ])(
    'user writes build or indirect-execution path %s when accepting edits, then approval is still required',
    async (file_path) => {
      const cwd = await createTemporaryWorkspace('mico-permissions-')
      const requestApproval = vi.fn<() => Promise<boolean>>(async () => false)
      const { result } = await createWorkspaceTools(cwd, {
        permissionMode: 'acceptEdits',
        requestApproval
      }).execute(
        { ...writeCall, input: { file_path, content: 'changed' } },
        new AbortController().signal
      )
      expect(requestApproval).toHaveBeenCalledOnce()
      expect(result.isError).toBe(true)
      await expect(access(join(cwd, file_path))).rejects.toThrow('ENOENT')
    }
  )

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

    expect(buildApprovalReason(commandOp, undefined)).toBe(
      'This command runs on your computer without a sandbox and may access files outside this workspace.'
    )
    expect(buildApprovalReason(commandOp, undefined, undefined, { activeSandbox: 'none' })).toBe(
      'This command runs on your computer without a sandbox and may access files outside this workspace.'
    )
    expect(
      buildApprovalReason(commandOp, undefined, undefined, { activeSandbox: 'seatbelt' })
    ).toContain('macOS Seatbelt sandbox')
    expect(
      buildApprovalReason(commandOp, undefined, undefined, { activeSandbox: 'bwrap' })
    ).toContain('Linux bubblewrap sandbox')
    expect(buildApprovalReason(riskyOp, undefined, undefined, { activeSandbox: 'seatbelt' })).toBe(
      'This command runs inside the macOS Seatbelt sandbox (writes restricted to this workspace and temporary directories). Risk notice: High risk.'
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

  it('user denies with feedback or audits every decision kind when authorizing tools, then feedback and schemas stay consistent', async () => {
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

    // PermissionResponseSchema remains backward-compatible and validates new decision fields.
    const approvalId = '00000000-0000-4000-8000-000000000001'
    expect(PermissionResponseSchema.safeParse({ approvalId, decision: 'allow' }).success).toBe(true)
    expect(PermissionResponseSchema.safeParse({ approvalId, decision: 'deny' }).success).toBe(true)
    expect(
      PermissionResponseSchema.safeParse({
        approvalId,
        decision: 'allow_session_rule',
        sessionRule: { scope: 'bash_prefix', value: 'pnpm test' }
      }).success
    ).toBe(true)
    expect(
      PermissionResponseSchema.safeParse({ approvalId, decision: 'allow_session_rule' }).success
    ).toBe(false)
    expect(
      PermissionResponseSchema.safeParse({
        approvalId,
        decision: 'modify_and_allow',
        modifiedInput: { command: 'pnpm test' }
      }).success
    ).toBe(true)
    expect(
      PermissionResponseSchema.safeParse({ approvalId, decision: 'modify_and_allow' }).success
    ).toBe(false)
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
        classifyPermission: async (request): Promise<PermissionClassificationVerdict> => {
          seenRequests.push(request)
          return { decision: 'allow', rationale: 'Safe new source file in workspace' }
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
          classifyPermission: async () => {
            await unlink(join(cwd, 'alias.txt'))
            await symlink(join(cwd, '.git', 'config'), join(cwd, 'alias.txt'))
            return { decision: 'allow', rationale: 'Allowed before swap' }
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
          classifyPermission,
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
          classifyPermission,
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
          classifyPermission
        }
      )
    ).rejects.toThrow('Disallowed production deployment command')
    expect(classifyPermission).toHaveBeenCalledTimes(2)

    // ToolRegistry also caches classifier denials per registry even without requestApproval.
    const registryClassify = vi.fn<
      (request: PermissionClassificationRequest) => Promise<PermissionClassificationVerdict>
    >(async () => ({ decision: 'deny', reason: 'Blocked by registry classifier' }))
    const registry = new ToolRegistry(cwd, [registerTool(createWriteTool())], {
      classifyPermission: registryClassify
    })
    const firstReg = await registry.execute(writeCall, signal)
    const secondReg = await registry.execute({ ...writeCall, toolCallId: 'write-repeat' }, signal)
    expect(firstReg.trace.errorKind).toBe('denied')
    expect(secondReg.trace.errorKind).toBe('denied')
    expect(registryClassify).toHaveBeenCalledTimes(1)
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
          classifyPermission: async () => ({
            decision: 'escalate',
            reason: 'Needs operator confirmation'
          })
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
          classifyPermission: async () => {
            throw new Error('Classifier backend unavailable')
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
          classifyPermission: async () => null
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
          classifyPermission: async () => ({ decision: 'deny', reason: '   ' })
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
            classifyPermission: async () => {
              started.resolve()
              return new Promise(() => {})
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
        { classifyPermission, requestApproval },
        'Lethal Trifecta guard'
      )
    ).rejects.toThrow('Permission denied')

    // 2. Protected file writes (DESIGN.md, .zshrc) bypass classifier.
    await expect(
      authorizeTool(
        {
          toolCallId: 'w-design',
          toolName: 'Write',
          input: { file_path: 'DESIGN.md', content: 'x' }
        },
        cwd,
        signal,
        { kind: 'file-write', path: 'DESIGN.md', allowMissing: true },
        { classifyPermission, requestApproval }
      )
    ).rejects.toThrow('Permission denied')

    // 3. Dangerous commands bypass classifier even when blockDangerousCommands is false.
    await expect(
      authorizeTool(
        { toolCallId: 'b-danger', toolName: 'Bash', input: { command: 'rm -rf .git' } },
        cwd,
        signal,
        { kind: 'command', intent: 'dangerous', riskNotice: 'Destructive.' },
        { blockDangerousCommands: false, classifyPermission, requestApproval }
      )
    ).rejects.toThrow('Permission denied')

    // 4. Sensitive credential reads under protectSensitiveReads bypass classifier.
    await expect(
      authorizeTool(
        { toolCallId: 'r-env', toolName: 'Read', input: { file_path: '.env' } },
        cwd,
        signal,
        { kind: 'file-read', path: '.env' },
        { protectSensitiveReads: true, classifyPermission, requestApproval }
      )
    ).rejects.toThrow('Permission denied')

    expect(classifyPermission).not.toHaveBeenCalled()
    expect(requestApproval).toHaveBeenCalledTimes(4)
  })
})
