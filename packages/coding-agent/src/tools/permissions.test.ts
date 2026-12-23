import { createWorkspaceTools } from './workspace-tools'
import { access, mkdir, readFile, symlink, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { defineAgentTool, registerTool, type ToolOperation } from './contract'
import { buildApprovalReason } from './permission-policy'
import { authorizeTool, type ToolApprovalRequest } from './permissions'
import { createWriteTool } from './filesystem/write-tool'
import { createTemporaryWorkspace, removeTemporaryPaths } from './test-helpers'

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
})
