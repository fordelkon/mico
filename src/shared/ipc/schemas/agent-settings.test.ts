import { DEFAULT_AGENT_SETTINGS } from '@mico/protocol'
import { describe, expect, it } from 'vitest'

import {
  AgentPermissionsPatchSchema,
  AgentSettingsSchema,
  AutoClassifyRulesSchema,
  AutoClassifySettingsPatchSchema,
  AutoClassifySettingsSchema,
  CodeModeSettingSchema,
  HookRuleSchema,
  matchesHook,
  SandboxSettingsPatchSchema,
  SandboxSettingsSchema
} from './agent-settings'
import { AgentSettingsPatchSchema } from './preferences'
import { SystemSettingsResultSchema } from './system-settings'

describe('AgentSettingsSchema safe defaults', () => {
  it('user saves Mac tool preferences when changing versions, then only absolute PATH entries are valid', () => {
    const macToolBins = ['/opt/homebrew/bin', '/Users/alex/.nvm/versions/node/v24.0.0/bin']
    expect(SandboxSettingsPatchSchema.parse({ macToolBins }).macToolBins).toEqual(macToolBins)
    for (const path of ['bin', '/', '/usr/../bin', '/usr/bin:/tmp/bin', '/bin\n']) {
      expect(SandboxSettingsPatchSchema.safeParse({ macToolBins: [path] }).success).toBe(false)
    }
  })
  it('user saves MXC folders when tools are on another drive, then only distinct local installation roots are accepted', () => {
    const root = 'D:\\Rust\\.rustup'
    for (const schema of [SandboxSettingsSchema, SandboxSettingsPatchSchema]) {
      expect(schema.parse({ mxcToolRoots: ['D:/Rust/.rustup/'] }).mxcToolRoots).toEqual([root])
      expect(schema.parse({ mxcToolRoots: [] }).mxcToolRoots).toEqual([])
      const invalid = [
        'D:\\',
        'D:Rust',
        '\\\\server\\Tools',
        'D:\\Rust\\..\\User',
        'D:\\Rust\\bin',
        'D:\\Rust;C:\\Tools',
        'D:\\Rust"',
        'D:\\Rust\n',
        'D:\\Rust\\.',
        'D:\\Rust:config'
      ]
      for (const path of invalid) {
        expect(schema.safeParse({ mxcToolRoots: [path] }).success).toBe(false)
      }
      expect(schema.safeParse({ mxcToolRoots: [root, 'd:/rust/.rustup/'] }).success).toBe(false)
      const roots = Array.from({ length: 12 }, (_, i) => 'D:\\Tool' + i)
      expect(schema.parse({ mxcToolRoots: roots }).mxcToolRoots).toEqual(roots)
      expect(schema.safeParse({ mxcToolRoots: [...roots, root] }).success).toBe(false)
    }
  })

  it('user loads custom worker step and time numbers when switches are omitted, then limits stay disabled by default', () => {
    const custom = { tasks: 3, steps: 5, timeout: 120 }
    const { research } = AgentSettingsSchema.parse({ research: custom })
    expect(research).toMatchObject({
      ...custom,
      limitWorkerStarts: false,
      limitCoderSteps: false,
      limitReaderSteps: false,
      limitWorkerTime: false
    })
    const enabled = {
      limitWorkerStarts: true,
      limitCoderSteps: true,
      limitReaderSteps: true,
      limitWorkerTime: true
    }
    const patch = AgentSettingsPatchSchema.parse({ research: enabled })
    const saved = AgentSettingsSchema.parse({ research: { ...research, ...patch.research } })
    expect(saved.research).toMatchObject({ ...custom, ...enabled })
    const update = AgentSettingsPatchSchema.parse({ research: { limitCoderSteps: false } })
    expect(update.research).toEqual({ limitCoderSteps: false })
  })

  it('user saves longer worker limits when editing settings, then both paths enforce the caps', () => {
    const defaults = AgentSettingsSchema.parse({})
    expect(defaults.research).toMatchObject({ steps: 24, timeout: 600 })
    const research = { limitWorkerStarts: true, tasks: 12, steps: 200, timeout: 14_400 }
    const patch = AgentSettingsPatchSchema.parse({ research })
    expect(AgentSettingsSchema.parse(patch).research).toMatchObject(research)
    for (const schema of [AgentSettingsSchema, AgentSettingsPatchSchema]) {
      expect(schema.safeParse({ research: { steps: 201 } }).success).toBe(false)
      expect(schema.safeParse({ research: { tasks: 501 } }).success).toBe(false)
      expect(schema.safeParse({ research: { timeout: 14_401 } }).success).toBe(false)
      expect(schema.parse({ research: { steps: 5, timeout: 120 } }).research).toMatchObject({
        steps: 5,
        timeout: 120
      })
    }
  })

  it('user selects MXC when Windows reports support, then preferences and diagnostics preserve the backend', () => {
    const about = SystemSettingsResultSchema.parse({
      kind: 'about',
      platform: 'win32 · x64',
      version: '1',
      electron: '1',
      chrome: '1',
      node: '1',
      bashSandbox: 'mxc'
    })
    if (about.kind !== 'about') throw new Error('Expected diagnostics.')
    const patch = AgentSettingsPatchSchema.parse({ sandbox: { mode: about.bashSandbox } })
    expect(AgentSettingsSchema.parse(patch).sandbox.mode).toBe('mxc')
    expect(SandboxSettingsSchema.safeParse({ mode: 'unrecognized' }).success).toBe(false)
  })

  it('user parses empty agent settings when loading defaults, then defaults match protocol DEFAULT_AGENT_SETTINGS', () => {
    const defaults = AgentSettingsSchema.parse({})

    expect(defaults).toEqual(DEFAULT_AGENT_SETTINGS)
    expect(defaults.defaultSandboxMode).toBe('workspace-write')
    expect(defaults.permissions.autoAllowSafeCommands).toBe(true)
    expect(defaults.codeMode).toBe('hybrid')
    expect(defaults.delegateTask).toBe(true)
    expect(defaults.research).toMatchObject({ limitReaderSteps: false, limitWorkerTime: false })
    expect(AgentSettingsSchema.parse({ delegateTask: false }).delegateTask).toBe(false)
    expect(defaults.sandbox.mode).toBe('auto')
    expect(defaults.sandbox.failClosed).toBe(false)
    expect(defaults.sandbox.denyNetwork).toBe(false)
    expect(defaults.sandbox.networkPolicy).toBe('deny')
    expect(defaults.sandbox.allowedDomains).toEqual([])
    expect(defaults.sandbox.deniedReadPaths).toEqual([])
  })

  it('user overrides default agent safety guards when configuring preferences, then explicit modes, domains, and hooks persist', () => {
    const custom = AgentSettingsSchema.parse({
      defaultSandboxMode: 'read-only',
      defaultApprovalMode: 'auto',
      permissions: {
        protectSensitiveReads: false,
        blockDangerousCommands: false,
        autoAllowSafeCommands: false
      },
      sandbox: {
        mode: 'auto',
        failClosed: true,
        denyNetwork: true,
        networkPolicy: 'allowlist-proxy',
        allowedDomains: ['  registry.npmjs.org  ', 'github.com'],
        deniedReadPaths: ['~/.aws']
      }
    })

    expect(custom.defaultSandboxMode).toBe('read-only')
    expect(custom.defaultApprovalMode).toBe('auto')
    expect(custom.permissions.protectSensitiveReads).toBe(false)
    expect(custom.permissions.blockDangerousCommands).toBe(false)
    expect(custom.permissions.autoAllowSafeCommands).toBe(false)
    expect(custom.sandbox.failClosed).toBe(true)
    expect(custom.sandbox.denyNetwork).toBe(true)
    expect(custom.sandbox.networkPolicy).toBe('allowlist-proxy')
    expect(custom.sandbox.allowedDomains).toEqual(['registry.npmjs.org', 'github.com'])
    expect(custom.sandbox.deniedReadPaths).toEqual(['~/.aws'])

    const sandboxPatch = SandboxSettingsPatchSchema.parse({
      networkPolicy: 'unrestricted',
      allowedDomains: ['api.github.com']
    })
    expect(sandboxPatch).toEqual({
      networkPolicy: 'unrestricted',
      allowedDomains: ['api.github.com']
    })
    expect(SandboxSettingsSchema.safeParse({ allowedDomains: ['   '] }).success).toBe(false)
    expect(
      SandboxSettingsSchema.safeParse({
        allowedDomains: Array.from({ length: 65 }, (_, i) => `host-${i}.example.com`)
      }).success
    ).toBe(false)

    const rule = HookRuleSchema.parse({
      id: '00000000-0000-4000-8000-000000000001',
      name: 'Block env reads',
      enabled: true,
      tool: 'Read',
      projectId: null,
      field: 'file_path',
      contains: '.env',
      action: 'block',
      reason: 'Protected file'
    })
    expect(matchesHook(rule, 'Read', { file_path: '.env.local' }, 'proj-1')).toBe(true)
    expect(matchesHook(rule, 'Read', { file_path: 'README.md' }, 'proj-1')).toBe(false)
  })

  it('user parses autoClassify defaults, stage1Model, and policy rules when configuring permissions, then bounds validate', () => {
    const defaults = AgentSettingsSchema.parse({})
    expect(defaults.permissions.autoClassify).toEqual({
      timeoutMs: 15_000,
      maxConsecutiveDenials: 3,
      maxWindowDenials: 10,
      rules: {
        environment: [],
        allow: [],
        softDeny: [],
        hardDeny: []
      }
    })
    expect(defaults.permissions.autoClassify.model).toBeUndefined()
    expect(defaults.permissions.autoClassify.stage1Model).toBeUndefined()

    const custom = AgentSettingsSchema.parse({
      permissions: {
        autoClassify: {
          model: '  anthropic:claude-sonnet  ',
          stage1Model: '  anthropic:claude-haiku  ',
          timeoutMs: 12_000,
          maxConsecutiveDenials: 5,
          maxWindowDenials: 20,
          rules: {
            environment: ['  Local dev container  '],
            allow: ['Allow unit tests'],
            softDeny: ['Escalate deploys'],
            hardDeny: ['Never push to main']
          }
        }
      }
    })
    expect(custom.permissions.autoClassify).toEqual({
      model: 'anthropic:claude-sonnet',
      stage1Model: 'anthropic:claude-haiku',
      timeoutMs: 12_000,
      maxConsecutiveDenials: 5,
      maxWindowDenials: 20,
      rules: {
        environment: ['Local dev container'],
        allow: ['Allow unit tests'],
        softDeny: ['Escalate deploys'],
        hardDeny: ['Never push to main']
      }
    })

    const patch = AgentPermissionsPatchSchema.parse({
      autoClassify: custom.permissions.autoClassify
    })
    expect(patch.autoClassify).toEqual(custom.permissions.autoClassify)

    const patchWithoutRules = AutoClassifySettingsPatchSchema.parse({
      timeoutMs: 15_000,
      maxConsecutiveDenials: 3,
      maxWindowDenials: 10
    })
    expect(patchWithoutRules.rules).toBeUndefined()

    expect(AutoClassifySettingsSchema.safeParse({ timeoutMs: 2_999 }).success).toBe(false)
    expect(AutoClassifySettingsSchema.safeParse({ timeoutMs: 60_001 }).success).toBe(false)
    expect(AutoClassifySettingsSchema.safeParse({ maxConsecutiveDenials: 0 }).success).toBe(false)
    expect(AutoClassifySettingsSchema.safeParse({ maxConsecutiveDenials: 21 }).success).toBe(false)
    expect(AutoClassifySettingsSchema.safeParse({ maxWindowDenials: 0 }).success).toBe(false)
    expect(AutoClassifySettingsSchema.safeParse({ maxWindowDenials: 51 }).success).toBe(false)
    expect(AutoClassifySettingsSchema.safeParse({ model: '   ' }).success).toBe(false)
    expect(AutoClassifySettingsSchema.safeParse({ stage1Model: '   ' }).success).toBe(false)
    expect(AutoClassifyRulesSchema.safeParse({ allow: ['   '] }).success).toBe(false)
    expect(
      AutoClassifyRulesSchema.safeParse({
        hardDeny: Array.from({ length: 33 }, (_, i) => `rule-${i}`)
      }).success
    ).toBe(false)
  })

  it('user parses codeMode loadouts and legacy boolean settings when migrating preferences, then off hybrid and code-only validate', () => {
    expect(AgentSettingsSchema.parse({}).codeMode).toBe('hybrid')
    expect(AgentSettingsSchema.parse({ codeMode: 'off' }).codeMode).toBe('off')
    expect(AgentSettingsSchema.parse({ codeMode: 'hybrid' }).codeMode).toBe('hybrid')
    expect(AgentSettingsSchema.parse({ codeMode: 'code-only' }).codeMode).toBe('code-only')
    expect(AgentSettingsSchema.parse({ codeMode: true }).codeMode).toBe('hybrid')
    expect(AgentSettingsSchema.parse({ codeMode: false }).codeMode).toBe('off')
    expect(AgentSettingsSchema.safeParse({ codeMode: 'invalid' }).success).toBe(false)

    expect(AgentSettingsPatchSchema.parse({ codeMode: 'code-only' })).toEqual({
      codeMode: 'code-only'
    })
    expect(AgentSettingsPatchSchema.parse({ codeMode: true })).toEqual({ codeMode: 'hybrid' })
    expect(AgentSettingsPatchSchema.parse({ codeMode: false })).toEqual({ codeMode: 'off' })
    expect(CodeModeSettingSchema.safeParse(42).success).toBe(false)
  })
})
