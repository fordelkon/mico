import { describe, expect, it } from 'vitest'
import {
  BUILTIN_TOOL_CAPABILITIES,
  FOLDABLE_EXPLORATION_TOOLS,
  INDEXABLE_OBSERVATIONS,
  LOCAL_OBSERVATIONS,
  OBSERVATION_TOOLS,
  PRIVATE_LOCAL_READ_TOOLS,
  READ_ONLY_TOOLS,
  SEARCH_LANDMARK_TOOLS,
  WORKSPACE_READ_TOOLS
} from './tool-capabilities'

function sorted(set: ReadonlySet<string>): string[] {
  return [...set].sort()
}

describe('tool-capabilities canonical matrix', () => {
  it('user inspects derived capability sets when enforcing tool policy, then every set matches exact matrix membership', () => {
    expect(sorted(LOCAL_OBSERVATIONS)).toEqual([
      'Bash',
      'Glob',
      'Grep',
      'Read',
      'RunCode',
      'RunToolProgram'
    ])
    expect(sorted(INDEXABLE_OBSERVATIONS)).toEqual([
      'Bash',
      'CallMcpTool',
      'Glob',
      'Grep',
      'Read',
      'RunCode',
      'RunToolProgram'
    ])
    expect(sorted(OBSERVATION_TOOLS)).toEqual([
      'Bash',
      'CallMcpTool',
      'Glob',
      'Grep',
      'Read',
      'ReadToolResult',
      'RunCode',
      'RunToolProgram',
      'SearchMcpTools',
      'SearchMemory',
      'SearchSkills'
    ])
    expect(sorted(FOLDABLE_EXPLORATION_TOOLS)).toEqual([
      'Glob',
      'Grep',
      'Read',
      'ReadToolResult',
      'RunCode',
      'RunToolProgram',
      'SearchMcpTools',
      'SearchMemory',
      'SearchSkills'
    ])
    expect(sorted(READ_ONLY_TOOLS)).toEqual([
      'Glob',
      'Grep',
      'Read',
      'ReadToolResult',
      'RunCode',
      'RunToolProgram',
      'SearchMcpTools',
      'SearchMemory',
      'SearchSkills'
    ])
    expect(sorted(SEARCH_LANDMARK_TOOLS)).toEqual([
      'Glob',
      'Grep',
      'SearchMcpTools',
      'SearchMemory',
      'SearchSkills'
    ])
    expect(sorted(WORKSPACE_READ_TOOLS)).toEqual(['Grep', 'Read', 'ReadToolResult', 'RunCode'])
    expect(sorted(PRIVATE_LOCAL_READ_TOOLS)).toEqual([
      'Grep',
      'PlanEdits',
      'Read',
      'ReadToolResult',
      'RunCode',
      'SearchMemory'
    ])
  })

  it('user audits security-sensitive boundaries when checking capabilities, then critical exclusions hold', () => {
    expect(WORKSPACE_READ_TOOLS.has('Glob')).toBe(false)
    expect(PRIVATE_LOCAL_READ_TOOLS.has('Glob')).toBe(false)

    expect(WORKSPACE_READ_TOOLS.has('SearchMemory')).toBe(false)
    expect(WORKSPACE_READ_TOOLS.has('PlanEdits')).toBe(false)
    expect(PRIVATE_LOCAL_READ_TOOLS.has('SearchMemory')).toBe(true)
    expect(PRIVATE_LOCAL_READ_TOOLS.has('PlanEdits')).toBe(true)

    expect(FOLDABLE_EXPLORATION_TOOLS.has('Bash')).toBe(false)
    expect(FOLDABLE_EXPLORATION_TOOLS.has('CallMcpTool')).toBe(false)
    expect(READ_ONLY_TOOLS.has('Bash')).toBe(false)
    expect(READ_ONLY_TOOLS.has('CallMcpTool')).toBe(false)
    expect(READ_ONLY_TOOLS.has('RunToolProgram')).toBe(true)
    expect(BUILTIN_TOOL_CAPABILITIES.RunToolProgram.readOnly).toBe(true)
  })
})
