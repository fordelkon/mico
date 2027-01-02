import {
  assertWritableWorkerSandboxSupported,
  resolveActiveBashSandbox,
  type ToolPermissionOptions
} from '@mico/coding-agent'
import { BUILTIN_SUBAGENT_PROFILES, READONLY_BUILTIN_SUBAGENT_PROFILES } from '@mico/protocol'
import { SubagentProfileSchema } from '@mico/protocol/schemas'
import { AgentSettingsSchema } from '@shared/ipc/schemas/agent-settings'
import { DEFAULT_TIMEOUTS } from '@shared/ipc/schemas/system-settings'
import { describe, expect, it } from 'vitest'

import {
  buildDeniedReadPaths,
  buildWorkerSandboxPolicy,
  createAgentPolicy
} from './host/agent-policy'
import { WorktreeManager } from './subagents/worktree-manager'

const dummyClassifier: NonNullable<ToolPermissionOptions['classifyPermission']> = {
  classify: async () => ({
    decision: 'escalate',
    reason: 'manual review'
  })
}

describe('createAgentPolicy', () => {
  it.runIf(resolveActiveBashSandbox('auto') !== 'none')(
    'user adds a project hook when a worker is active, then its automatic verification respects the new rule',
    async () => {
      const settings = AgentSettingsSchema.parse({})
      let current = settings
      const policy = createAgentPolicy(settings, 'app', {
        cwd: process.cwd(),
        getAgentSettings: () => current
      })
      current = AgentSettingsSchema.parse({
        hooks: [
          {
            id: 'c5cfdfe2-f69c-484e-8d09-3ef214d9af39',
            name: 'Worker verification',
            enabled: true,
            tool: '*',
            projectId: 'app',
            field: 'command',
            contains: 'verified',
            action: 'block',
            reason: ''
          }
        ]
      })
      const verify = policy.subagents?.patchTransaction?.runVerifyCommand
      await expect(verify?.('echo verified', process.cwd(), 1_000)).rejects.toThrow(
        'Blocked by hook “Worker verification”.'
      )
    }
  )

  it.each([
    ['an excluded Bash tool', { excludeTools: ['Bash'] }, /requires shell access/i],
    ['a shell prompt', { permissions: { shell: 'ask' } }, /requires approval/i],
    ['read-only tools', { toolAccess: 'read-only' }, /requires shell access/i],
    ['a blocked shell', { permissions: { shell: 'block' } }, /requires shell access/i]
  ] as const)(
    'user sets %s when a worker awaits verification, then the command cannot start',
    async (_name, restriction, reason) => {
      const original = AgentSettingsSchema.parse({ sandbox: { mode: 'none' } })
      let current = original
      const policy = buildWorkerSandboxPolicy(original, [], () => current)
      current = AgentSettingsSchema.parse({ ...original, ...restriction })
      await expect(
        policy.patchTransaction.runVerifyCommand('echo verified', process.cwd(), 1_000)
      ).rejects.toThrow(reason)
    }
  )

  it.each([true, false])(
    'user supplies a dangerous check when blocking is %s, then verification never silently approves it',
    async (blockDangerousCommands) => {
      const settings = AgentSettingsSchema.parse({
        sandbox: { mode: 'none' },
        permissions: { blockDangerousCommands }
      })
      const { patchTransaction } = buildWorkerSandboxPolicy(settings, [])
      await expect(
        patchTransaction.runVerifyCommand('git -c core.pager=evil log -n 1', process.cwd(), 1_000)
      ).rejects.toThrow(
        blockDangerousCommands ? /blocked dangerous command/i : /requires approval/i
      )
    }
  )

  it('user removes an MXC tool folder when a worker awaits verification, then the old grant cannot run', async () => {
    const root = 'D:\\Rust\\.rustup'
    const current = AgentSettingsSchema.parse({
      sandbox: { mode: 'mxc', mxcToolRoots: [root], mxcReadGitMetadata: true }
    })
    const policy = buildWorkerSandboxPolicy(current, [], () => current)
    current.sandbox.mxcToolRoots = []
    expect(policy.worktreeBash.mxcToolRoots).toEqual([root])
    expect(policy.worktreeBash.mxcReadGitMetadata).toBe(true)
    await expect(
      policy.patchTransaction.runVerifyCommand('cargo --version', process.cwd(), 1_000)
    ).rejects.toThrow(/sandbox settings changed/i)
  })

  it('user allows long assignments when scheduling a report, then short reads still fit', () => {
    const settings = AgentSettingsSchema.parse({ research: { steps: 64, timeout: 1_800 } })
    const limited = createAgentPolicy(settings, null, {
      report: { remaining: () => ({ continuous: true, steps: 17, duration: 300_000 }) }
    })
    expect(limited.maxSteps).toBe(12)
    expect(limited.maxDurationMs).toBe(180_000)
    expect(limited.subagents?.enabled).toBe(false)
    expect(limited.onlyBuiltInTools).not.toContain('SpawnAgent')
    const policy = createAgentPolicy(settings, null, {
      report: { remaining: () => ({ continuous: true, steps: 18, duration: 300_000 }) }
    })
    expect(policy.onlyBuiltInTools).toContain('SpawnAgent')
    const report = policy.subagents
    expect(report?.coordination).toBe(false)
    expect(
      report?.profiles?.some(({ allowedTools }) => allowedTools.includes('MessageParent'))
    ).toBe(false)
    expect(report?.turnLimits?.unlimitedCoderSteps).toBeUndefined()
    expect(report?.turnLimits?.unlimitedReaderSteps).toBeUndefined()
    expect(report?.turnLimits?.unlimitedWorkerTime).toBeUndefined()
    expect(report?.turnLimits).toMatchObject({
      maxTasks: 1,
      maxSteps: 5,
      timeoutMs: 120_000
    })
    const stricter = AgentSettingsSchema.parse({ maxSteps: 4, research: { steps: 2, timeout: 30 } })
    const bounded = createAgentPolicy(stricter, null, {
      report: { remaining: () => ({ continuous: true, steps: 10, duration: 15_000 }) }
    })
    expect(bounded.maxSteps).toBe(4)
    expect(bounded.maxDurationMs).toBe(15_000)
    expect(bounded.subagents?.turnLimits).toMatchObject({
      maxTasks: 2,
      maxSteps: 2,
      timeoutMs: 15_000
    })
  })

  it('user tightens sandbox access when a worker awaits verification, then the stale policy cannot run a command', async () => {
    const original = AgentSettingsSchema.parse({
      sandbox: {
        mode: 'bwrap',
        networkPolicy: 'allowlist-proxy',
        allowedDomains: ['registry.npmjs.org'],
        deniedReadPaths: ['private']
      }
    })
    const current = structuredClone(original)
    const denied = buildDeniedReadPaths('app-data', original.sandbox.deniedReadPaths)
    const policy = buildWorkerSandboxPolicy(original, denied, () => current)
    expect(policy.worktreeBash).toMatchObject({
      failClosed: true,
      networkPolicy: 'allowlist-proxy',
      allowlistDomains: ['registry.npmjs.org'],
      deniedReadPaths: denied
    })
    current.sandbox.denyNetwork = true
    current.sandbox.deniedReadPaths.push('confidential')
    await expect(
      policy.patchTransaction.runVerifyCommand('echo verified', process.cwd(), 1_000)
    ).rejects.toThrow(/sandbox settings changed/i)
    const updated = buildWorkerSandboxPolicy(
      current,
      buildDeniedReadPaths('app-data', current.sandbox.deniedReadPaths)
    )
    expect(updated.worktreeBash.networkPolicy).toBe('deny')
    expect(updated.patchTransaction.verifyDenyNetwork).toBe(true)
    expect(updated.worktreeBash.deniedReadPaths).toContain('confidential')
    expect(createAgentPolicy(current, null).sandboxPosture?.networkPolicy).toBe('deny')
  })

  it('user clears the proxy allowlist when configuring a workspace, then the parent and workers inherit no development domains', () => {
    const settings = AgentSettingsSchema.parse({
      sandbox: { mode: 'bwrap', networkPolicy: 'allowlist-proxy', allowedDomains: [] }
    })
    const parent = createAgentPolicy(settings, null)
    const worker = buildWorkerSandboxPolicy(settings, [])
    expect(parent.sandboxPosture).toMatchObject({
      networkPolicy: 'allowlist-proxy',
      allowlistDomains: []
    })
    expect(parent.allowlistDomains).toEqual([])
    expect(worker.worktreeBash).toMatchObject({
      networkPolicy: 'allowlist-proxy',
      allowlistDomains: []
    })
  })

  it('user configures sandbox network policy and allowed domains when resolving policy, then posture and execution policy reflect them', () => {
    const settings = AgentSettingsSchema.parse({
      defaultSandboxMode: 'workspace-write',
      defaultApprovalMode: 'ask',
      sandbox: {
        mode: 'bwrap',
        networkPolicy: 'allowlist-proxy',
        allowedDomains: ['registry.npmjs.org', 'api.github.com']
      }
    })

    const policy = createAgentPolicy(settings, 'proj-1', {
      isInWorktree: () => true
    })

    expect(policy.sandboxMode).toBe('workspace-write')
    expect(policy.approvalMode).toBe('ask')
    expect(policy.networkPolicy).toBe('allowlist-proxy')
    expect(policy.allowlistDomains).toEqual(['registry.npmjs.org', 'api.github.com'])
    expect(policy.sandboxPosture).toMatchObject({
      mode: 'workspace-write',
      networkPolicy: 'allowlist-proxy',
      allowlistDomains: ['registry.npmjs.org', 'api.github.com'],
      inWorktree: true
    })
    expect(policy.autoAllowSafeCommands).toBe(true)
  })

  it.each(['auto', 'turbo'] as const)(
    'user can use model review when switching to %s, then Request disables it',
    (approvalMode) => {
      const settings = AgentSettingsSchema.parse({
        permissions: {
          autoClassify: {
            timeoutMs: 11_000
          }
        }
      })

      const askPolicy = createAgentPolicy(settings, 'proj-1', {
        approvalMode: 'ask',
        resolveAutoClassifier: () => dummyClassifier
      })
      expect(askPolicy.classifyPermission).toBeUndefined()

      const autoPolicy = createAgentPolicy(settings, 'proj-1', {
        approvalMode,
        resolveAutoClassifier: () => dummyClassifier
      })
      expect(autoPolicy.approvalMode).toBe(approvalMode)
      expect(autoPolicy.classifyPermission).toBe(dummyClassifier)
      expect(autoPolicy.classifyPermissionTimeoutMs).toBe(11_000)
    }
  )

  it('user schedules a report when Auto is enabled, then only unprompted reads remain', () => {
    const settings = AgentSettingsSchema.parse({
      defaultSandboxMode: 'full-access',
      defaultApprovalMode: 'auto',
      sandbox: {
        mode: 'auto',
        networkPolicy: 'deny'
      }
    })

    const policy = createAgentPolicy(settings, 'proj-1', {
      sandboxMode: 'full-access',
      approvalMode: 'auto',
      report: { remaining: () => ({ continuous: false, steps: 40, duration: 240_000 }) },
      resolveAutoClassifier: () => {
        throw new Error('Scheduled reports must never start model review.')
      }
    })

    expect(policy.sandboxModeOverride).toBe('read-only')
    expect(policy.approvalModeOverride).toBe('dont-ask')
    expect(policy.sandboxMode).toBe('read-only')
    expect(policy.approvalMode).toBe('dont-ask')
    expect(policy.sandboxPosture?.mode).toBe('read-only')
    expect(policy.classifyPermission).toBeUndefined()
    expect(policy.allowAutoApprovalClassifier).toBe(false)
    expect(policy.codeMode?.loadout).toBe('off')
    expect(policy.onlyBuiltInTools).toEqual([
      'Read',
      'Grep',
      'Glob',
      'ReadToolResult',
      'SearchMemory'
    ])
    expect(policy.subagents).toEqual({ enabled: false })
  })

  it('user limits tools when scheduling a report, then unavailable reads stay hidden', () => {
    const policy = createAgentPolicy(AgentSettingsSchema.parse({ toolAccess: 'read-only' }), null, {
      report: { remaining: () => ({ continuous: true, steps: 40, duration: 240_000 }) }
    })
    expect(policy.onlyBuiltInTools).toEqual(['Read', 'Grep', 'Glob'])
    expect(policy.subagents?.enabled).toBe(false)
  })

  it('user selects Auto when preferences are absent, then review and retry still apply', () => {
    const policy = createAgentPolicy(undefined, 'proj-1', {
      approvalMode: 'auto',
      sandboxMode: 'read-only',
      network: DEFAULT_TIMEOUTS,
      resolveAutoClassifier: () => dummyClassifier,
      desktopSettings: () => {
        throw new Error('A host without agent settings must not read desktop preferences.')
      }
    })
    expect(policy.approvalMode).toBe('auto')
    expect(policy.classifyPermission).toBe(dummyClassifier)
    expect(policy).toMatchObject(DEFAULT_TIMEOUTS.retry)
    expect(policy.subagents).toMatchObject(DEFAULT_TIMEOUTS.retry)
    expect(policy.subagents?.profiles?.some((profile) => profile.id === 'coder')).toBe(false)
    expect(policy.operations).toBeUndefined()
  })

  it('user resolves turn policy with workspace cwd when OS sandbox is supported, then coder profile and worktree isolation attach', () => {
    const settings = AgentSettingsSchema.parse({
      defaultSandboxMode: 'workspace-write',
      sandbox: {
        mode: 'auto',
        networkPolicy: 'allowlist-proxy',
        allowedDomains: ['registry.npmjs.org']
      },
      research: {
        enabled: true,
        limitWorkerStarts: true,
        limitReaderSteps: true,
        limitWorkerTime: true,
        tasks: 2,
        workerTokens: 3000,
        consecutiveFailures: 1,
        steps: 4,
        timeout: 45,
        allowFork: true
      }
    })
    const worktrees = new WorktreeManager()
    const cwd = process.cwd()
    const sandboxSupported = (() => {
      try {
        assertWritableWorkerSandboxSupported({ sandbox: 'auto' })
        return true
      } catch {
        return false
      }
    })()

    const policy = createAgentPolicy(settings, 'proj-1', {
      cwd,
      worktrees,
      userDataDir: '/tmp/mico-user-data'
    })

    expect(policy.subagents?.enabled).toBe(true)
    expect(policy.subagents?.maxDelegationDepth).toBe(2)
    expect(policy.subagents?.maxActiveWorkers).toBe(8)
    expect(policy.subagents?.turnLimits).toEqual({
      unlimitedCoderSteps: true,
      unlimitedReaderSteps: false,
      unlimitedWorkerTime: false,
      maxTasks: 2,
      maxSteps: 4,
      timeoutMs: 45_000,
      maxTotalWorkerTokens: 3000,
      maxConsecutiveFailures: 1
    })
    expect(policy.subagents?.allowFork).toBe(true)
    expect(policy.subagents?.replaceBuiltInProfiles).toBe(true)
    const profileIds = policy.subagents?.profiles?.map((profile) => profile.id) ?? []
    const expectedIds = BUILTIN_SUBAGENT_PROFILES.map((profile) => profile.id)
    const workspaceResources = worktrees.forWorkspace(cwd)
    const usesMxc = resolveActiveBashSandbox('auto') === 'mxc'

    expect(profileIds).toEqual(expectedIds)
    expect(profileIds.includes('coder')).toBe(true)
    expect(policy.subagents?.worktreePool).toBe(
      sandboxSupported ? workspaceResources.worktreePool : undefined
    )
    expect(policy.subagents?.fileLeases).toBe(workspaceResources.fileLeases)
    expect(policy.subagents?.worktreeBash?.sandbox).toBe(
      sandboxSupported ? (usesMxc ? 'mxc' : 'auto') : undefined
    )
    expect(policy.subagents?.worktreeBash?.failClosed).toBe(sandboxSupported ? true : undefined)
    expect(policy.subagents?.worktreeBash?.networkPolicy).toBe(
      sandboxSupported ? (usesMxc ? 'deny' : 'allowlist-proxy') : undefined
    )
    expect(policy.subagents?.worktreeBash?.denyNetwork).toBe(sandboxSupported ? usesMxc : undefined)
    expect(policy.subagents?.worktreeBash?.allowlistDomains).toEqual(
      sandboxSupported && !usesMxc ? ['registry.npmjs.org'] : undefined
    )
    expect(policy.subagents?.worktreeBash?.defaultTimeoutMs).toBe(
      sandboxSupported ? 120_000 : undefined
    )
    const verifyCommandRunner = expect.any(Function)
    expect(policy.subagents?.patchTransaction).toEqual(
      sandboxSupported
        ? {
            verifyTimeoutMs: 300_000,
            verifySandboxMode: usesMxc ? 'mxc' : 'auto',
            verifySandboxFailClosed: true,
            verifyDenyNetwork: usesMxc,
            runVerifyCommand: verifyCommandRunner,
            preserveWorktreeOnPatchFailure: true
          }
        : undefined
    )
  })

  it('user raises bash timeout and research ceilings when configuring policy, then workers honor them', () => {
    const roleId = '00000000-0000-4000-8000-000000000099'
    const settings = AgentSettingsSchema.parse({
      bashTimeoutSeconds: 450,
      research: {
        steps: 200,
        timeout: 14_400,
        roles: [
          {
            id: roleId,
            name: 'Deep Auditor',
            instructions: 'Audit the module thoroughly.'
          }
        ]
      }
    })
    const worker = buildWorkerSandboxPolicy(settings, [])
    expect(worker.worktreeBash.defaultTimeoutMs).toBe(450_000)
    expect(worker.patchTransaction.verifyTimeoutMs).toBe(450_000)

    const policy = createAgentPolicy(settings, 'proj-1', { cwd: process.cwd() })
    expect(policy.subagents?.turnLimits).toMatchObject({
      unlimitedCoderSteps: true,
      unlimitedReaderSteps: true,
      unlimitedWorkerTime: true
    })
    const customProfile = policy.subagents?.profiles?.find((profile) => profile.id === roleId)
    expect(customProfile).toMatchObject({
      maxSteps: 200,
      maxToolCalls: 400,
      maxInputTokens: 128_000,
      timeoutMs: 14_400_000
    })
    expect(SubagentProfileSchema.safeParse(customProfile).success).toBe(true)
  })

  it('user starts a default chat when delegation is available, then assignments have no default step or time cap', () => {
    const policy = createAgentPolicy(AgentSettingsSchema.parse({}), 'proj-1', {
      cwd: process.cwd()
    })
    expect(policy.subagents?.delegationMode).toBe('auto')
    expect(policy.subagents?.managedDelegation).toBe(true)
    expect(policy.subagents?.coordination).toBe(true)
    expect(policy.subagents?.turnLimits).toMatchObject({
      unlimitedCoderSteps: true,
      unlimitedReaderSteps: true,
      unlimitedWorkerTime: true
    })
  })

  it('user enables the coder step limit when starting a chat, then the selected worker ceiling applies to coders too', () => {
    const settings = AgentSettingsSchema.parse({
      delegateTask: false,
      research: { limitCoderSteps: true, steps: 3, timeout: 45 }
    })
    const policy = createAgentPolicy(settings, 'proj-1', { cwd: process.cwd() })
    expect(policy.subagents?.delegationMode).toBe('explicit')
    expect(policy.subagents?.managedDelegation).toBe(true)
    expect(policy.subagents?.turnLimits).toMatchObject({
      unlimitedCoderSteps: false,
      maxTasks: undefined,
      maxSteps: 3,
      timeoutMs: 45_000
    })
  })

  it('user disables OS sandbox when workspace is writable, then coder stays enabled with fileLeases while worktree isolation is omitted', () => {
    const unsandboxedSettings = AgentSettingsSchema.parse({
      sandbox: { mode: 'none', networkPolicy: 'deny' },
      research: { enabled: true }
    })
    const worktrees = new WorktreeManager()
    const cwd = process.cwd()

    const unsandboxedPolicy = createAgentPolicy(unsandboxedSettings, 'proj-1', {
      cwd,
      worktrees
    })
    expect(unsandboxedPolicy.subagents?.enabled).toBe(true)
    expect(unsandboxedPolicy.subagents?.profiles?.map((profile) => profile.id)).toEqual(
      BUILTIN_SUBAGENT_PROFILES.map((profile) => profile.id)
    )
    expect(unsandboxedPolicy.subagents?.fileLeases).toBe(worktrees.forWorkspace(cwd).fileLeases)
    expect(unsandboxedPolicy.subagents?.worktreePool).toBeUndefined()
    expect(unsandboxedPolicy.subagents?.worktreeBash).toBeUndefined()
    expect(unsandboxedPolicy.subagents?.patchTransaction).toBeUndefined()

    const readOnlySettings = AgentSettingsSchema.parse({
      defaultSandboxMode: 'read-only',
      sandbox: { mode: 'auto', networkPolicy: 'deny' },
      research: { enabled: true }
    })
    const readOnlyPolicy = createAgentPolicy(readOnlySettings, 'proj-1', { cwd, worktrees })
    expect(readOnlyPolicy.subagents?.enabled).toBe(true)
    expect(readOnlyPolicy.subagents?.profiles?.map((profile) => profile.id)).toEqual(
      READONLY_BUILTIN_SUBAGENT_PROFILES.map((profile) => profile.id)
    )
    expect(readOnlyPolicy.subagents?.worktreePool).toBeUndefined()

    const noCwdSettings = AgentSettingsSchema.parse({
      sandbox: { mode: 'auto', networkPolicy: 'deny' },
      research: { enabled: true }
    })
    const noCwdPolicy = createAgentPolicy(noCwdSettings, 'proj-1', { worktrees })
    expect(noCwdPolicy.subagents?.enabled).toBe(true)
    expect(noCwdPolicy.subagents?.profiles?.map((profile) => profile.id)).toEqual(
      READONLY_BUILTIN_SUBAGENT_PROFILES.map((profile) => profile.id)
    )
    expect(noCwdPolicy.subagents?.worktreePool).toBeUndefined()
    expect(noCwdPolicy.subagents?.fileLeases).toBeUndefined()
  })

  it('user disables research or sets read-only tool access when resolving policy, then subagent orchestration turns off', () => {
    const researchOff = createAgentPolicy(
      AgentSettingsSchema.parse({ research: { enabled: false } }),
      'proj-1',
      { cwd: process.cwd() }
    )
    expect(researchOff.subagents).toEqual({ enabled: false })

    const readOnlyTools = createAgentPolicy(
      AgentSettingsSchema.parse({ toolAccess: 'read-only', research: { enabled: true } }),
      'proj-1',
      { cwd: process.cwd() }
    )
    expect(readOnlyTools.subagents).toEqual({ enabled: false })
  })

  it('user enables Code Mode when tools are restricted, then the policy disables RunCode', () => {
    const offPolicy = createAgentPolicy(AgentSettingsSchema.parse({ codeMode: 'off' }), 'proj-1', {
      cwd: process.cwd()
    })
    expect(offPolicy.codeMode).toEqual({ loadout: 'off' })

    const onPolicy = createAgentPolicy(
      AgentSettingsSchema.parse({ codeMode: 'code-only' }),
      'proj-1',
      {
        cwd: process.cwd()
      }
    )
    expect(onPolicy.codeMode).toEqual({ loadout: 'code-only' })

    const readOnlyPolicy = createAgentPolicy(
      AgentSettingsSchema.parse({ codeMode: 'code-only', toolAccess: 'read-only' }),
      'proj-1',
      { cwd: process.cwd() }
    )
    expect(readOnlyPolicy.codeMode).toEqual({ loadout: 'off' })
  })
})
