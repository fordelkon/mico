import { describe, expect, it } from 'vitest'

import {
  AgentPermissionsPatchSchema,
  AgentSettingsSchema,
  AutoClassifySettingsSchema,
  HookRuleSchema,
  matchesHook
} from './agent-settings'

describe('AgentSettingsSchema safe defaults', () => {
  it('user parses empty agent settings when loading defaults, then credential and danger guards enable while failClosed stays safe', () => {
    const defaults = AgentSettingsSchema.parse({})

    expect(defaults.permissions.protectSensitiveReads).toBe(true)
    expect(defaults.permissions.blockDangerousCommands).toBe(true)
    expect(defaults.permissions.autoAllowSafeCommands).toBe(false)
    expect(defaults.codeMode).toBe(false)
    expect(defaults.delegateTask).toBe(false)
    expect(defaults.sandbox.mode).toBe('auto')
    expect(defaults.sandbox.failClosed).toBe(false)
    expect(defaults.sandbox.denyNetwork).toBe(false)
    expect(defaults.sandbox.deniedReadPaths).toEqual([])
  })

  it('user overrides default agent safety guards when configuring preferences, then explicit booleans and hook matching are preserved', () => {
    const custom = AgentSettingsSchema.parse({
      permissions: {
        protectSensitiveReads: false,
        blockDangerousCommands: false,
        autoAllowSafeCommands: true
      },
      sandbox: {
        mode: 'auto',
        failClosed: true,
        denyNetwork: true,
        deniedReadPaths: ['~/.aws']
      }
    })

    expect(custom.permissions.protectSensitiveReads).toBe(false)
    expect(custom.permissions.blockDangerousCommands).toBe(false)
    expect(custom.permissions.autoAllowSafeCommands).toBe(true)
    expect(custom.sandbox.failClosed).toBe(true)
    expect(custom.sandbox.denyNetwork).toBe(true)
    expect(custom.sandbox.deniedReadPaths).toEqual(['~/.aws'])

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

  it('user parses autoClassify defaults and bounds when configuring agent permissions, then enabled defaults false and limits validate', () => {
    const defaults = AgentSettingsSchema.parse({})
    expect(defaults.permissions.autoClassify).toEqual({
      enabled: false,
      timeoutMs: 15_000,
      maxConsecutiveDenials: 3,
      maxWindowDenials: 10
    })
    expect(defaults.permissions.autoClassify.model).toBeUndefined()

    const custom = AgentSettingsSchema.parse({
      permissions: {
        autoClassify: {
          enabled: true,
          model: '  anthropic:claude-haiku  ',
          timeoutMs: 12_000,
          maxConsecutiveDenials: 5,
          maxWindowDenials: 20
        }
      }
    })
    expect(custom.permissions.autoClassify).toEqual({
      enabled: true,
      model: 'anthropic:claude-haiku',
      timeoutMs: 12_000,
      maxConsecutiveDenials: 5,
      maxWindowDenials: 20
    })

    const patch = AgentPermissionsPatchSchema.parse({
      autoClassify: custom.permissions.autoClassify
    })
    expect(patch.autoClassify).toEqual(custom.permissions.autoClassify)

    expect(AutoClassifySettingsSchema.safeParse({ timeoutMs: 2_999 }).success).toBe(false)
    expect(AutoClassifySettingsSchema.safeParse({ timeoutMs: 60_001 }).success).toBe(false)
    expect(AutoClassifySettingsSchema.safeParse({ maxConsecutiveDenials: 0 }).success).toBe(false)
    expect(AutoClassifySettingsSchema.safeParse({ maxConsecutiveDenials: 21 }).success).toBe(false)
    expect(AutoClassifySettingsSchema.safeParse({ maxWindowDenials: 0 }).success).toBe(false)
    expect(AutoClassifySettingsSchema.safeParse({ maxWindowDenials: 51 }).success).toBe(false)
    expect(AutoClassifySettingsSchema.safeParse({ model: '   ' }).success).toBe(false)
  })
})
