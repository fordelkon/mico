import { describe, expect, it } from 'vitest'

import { prepareEditArguments } from './edit-arguments'
import { getToolPresentation } from './presentation'
import { getToolTracePresentation } from './trace'
import { ToolTraceInputSchema, ToolTraceSourceInputSchema } from './trace.schema'

describe('tool presentation', () => {
  it.each(['Weather', 'toString', '__proto__'])(
    'user encounters %s when the tool is unfamiliar, then its own identity and generic details remain',
    (toolName) => {
      const presentation = getToolPresentation(toolName)

      expect(presentation).toMatchObject({
        known: false,
        label: toolName,
        iconKind: 'tool',
        activityLabel: toolName,
        completedSummary: { group: toolName, unit: 'call', verb: toolName }
      })
    }
  )

  it.each([
    { toolName: 'RunCodeProgram', label: 'Code sequence' },
    { toolName: 'SpawnAgent', label: 'Spawn agent' },
    { toolName: 'SendAgent', label: 'Message agent' },
    { toolName: 'WaitAgents', label: 'Wait for agents' },
    { toolName: 'StopAgent', label: 'Stop agent' },
    { toolName: 'ReadTaskGraph', label: 'Read task graph' },
    { toolName: 'UpdateTaskGraph', label: 'Update task graph' },
    { toolName: 'FoldContext', label: 'Fold context' }
  ])(
    'user invokes $toolName when running Tier 2/3 tools, then known presentation and read preview apply',
    ({ toolName, label }) => {
      expect(getToolPresentation(toolName)).toMatchObject({ known: true, label })
      expect(
        getToolTracePresentation(toolName, ToolTraceInputSchema.parse({}), '{"ok":true}')
      ).toEqual({
        type: 'read',
        content: '{"ok":true}',
        isTruncated: false
      })
    }
  )

  it('user invokes RunCode when executing a code program, then known presentation and code-program preview apply', () => {
    expect(getToolPresentation('RunCode')).toMatchObject({ known: true, label: 'Code mode' })
    const input = ToolTraceInputSchema.parse({ code: 'return 1 + 1' })
    expect(input.code).toBe('return 1 + 1')
    expect(getToolTracePresentation('RunCode', input, '2')).toEqual({
      type: 'code-program',
      content: '2',
      isTruncated: false
    })
  })
})

describe('edit argument preparation', () => {
  it('user passes aliased edit keys and JSON additional_edits when preparing arguments, then aliases promote without mutating input', () => {
    const frozen = Object.freeze({
      path: 'src/app.ts',
      oldText: 'old()',
      newText: 'new()',
      additional_edits: JSON.stringify([{ old_text: 'a', new_text: 'b' }])
    })
    const normalized = prepareEditArguments(frozen)

    expect(normalized).toEqual({
      file_path: 'src/app.ts',
      old_string: 'old()',
      new_string: 'new()',
      additional_edits: [{ old_string: 'a', new_string: 'b' }]
    })
    expect(frozen).toEqual({
      path: 'src/app.ts',
      oldText: 'old()',
      newText: 'new()',
      additional_edits: JSON.stringify([{ old_text: 'a', new_text: 'b' }])
    })

    const singleObject = prepareEditArguments({
      file_path: 'src/app.ts',
      path: 'other.ts',
      old_string: 'x',
      new_string: 'y',
      additional_edits: { oldText: 'c', newText: 'd' }
    })
    expect(singleObject).toEqual({
      file_path: 'src/app.ts',
      path: 'other.ts',
      old_string: 'x',
      new_string: 'y',
      additional_edits: [{ old_string: 'c', new_string: 'd' }]
    })
  })
})

describe('tool trace interpretation', () => {
  it('user receives overlapping input fields when a tool runs, then canonical fields take precedence', () => {
    const input = ToolTraceInputSchema.parse({
      file_path: 'current.ts',
      path: 'previous.ts',
      pattern: 'current pattern',
      query: 'previous query',
      old_string: 'removed'
    })

    expect(input.path).toBe('current.ts')
    expect(input.query).toBe('current pattern')
    expect(getToolTracePresentation('Edit', input, undefined)).toEqual({
      type: 'edit',
      edits: [{ oldText: 'removed', newText: '' }],
      isTruncated: false
    })
  })

  it.each([
    { toolName: 'LoadSkill', input: { skill_id: 'review' }, path: 'review/SKILL.md' },
    {
      toolName: 'ReadSkillResource',
      input: { skill_id: 'review', relative_path: 'references/guide.md' },
      path: 'review/references/guide.md'
    }
  ])(
    'user inspects $toolName when a skill is read, then the path and complete body are available',
    ({ toolName, input, path }) => {
      const body = '# Skill instructions\nRead the complete reference before continuing.'
      const source = ToolTraceSourceInputSchema.parse(input)
      const display = ToolTraceInputSchema.parse(input)

      expect(source.path).toBe(path)
      expect(display.path).toBe(path)
      expect(getToolTracePresentation(toolName, display, body)).toEqual({
        type: 'read',
        content: body,
        isTruncated: false
      })
    }
  )

  it('user revisits a saved trace when a summary replaces output, then its saved preview wins', () => {
    const input = ToolTraceInputSchema.parse({
      content: 'draft',
      __micoPresentation: {
        type: 'write',
        content: 'saved preview',
        operation: 'created',
        isTruncated: true
      }
    })

    expect(getToolTracePresentation('Write', input, 'Wrote file.')).toEqual({
      type: 'write',
      content: 'saved preview',
      operation: 'created',
      isTruncated: true
    })
  })

  it('user receives oversized live metadata when a trace arrives, then display rejects it before normalization', () => {
    expect(ToolTraceInputSchema.safeParse({ command: 'x'.repeat(65_537) }).success).toBe(false)
    expect(
      ToolTraceInputSchema.safeParse({ file_path: 'current.ts', path: 'x'.repeat(4_097) }).success
    ).toBe(false)
    expect(ToolTraceInputSchema.parse({ file_path: 'x'.repeat(4_097) }).path).toHaveLength(4_097)
    expect(
      ToolTraceSourceInputSchema.parse({ command: 'x'.repeat(65_537), path: 'x'.repeat(4_097) })
    ).toMatchObject({ command: 'x'.repeat(65_537), path: 'x'.repeat(4_097) })
  })

  it('user receives an invalid saved preview when loading a trace, then display rejects the input', () => {
    expect(
      ToolTraceInputSchema.safeParse({
        __micoPresentation: { type: 'bash', content: 'x'.repeat(65_537), isTruncated: false }
      }).success
    ).toBe(false)
  })

  it('user watches a draft when output has not arrived, then only available preview content is exposed', () => {
    expect(
      getToolTracePresentation('Bash', ToolTraceInputSchema.parse({ command: 'ls' }), undefined)
    ).toEqual({ type: 'bash', content: '', isTruncated: false })
    expect(
      getToolTracePresentation('Edit', ToolTraceInputSchema.parse({}), undefined)
    ).toBeUndefined()
    expect(
      getToolTracePresentation('Read', ToolTraceInputSchema.parse({}), undefined)
    ).toBeUndefined()
    expect(
      getToolTracePresentation('Write', ToolTraceInputSchema.parse({ content: '' }), undefined)
    ).toEqual({ type: 'write', content: '', operation: 'unknown', isTruncated: false })
  })
})
