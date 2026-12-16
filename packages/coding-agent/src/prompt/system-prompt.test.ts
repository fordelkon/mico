import { describe, expect, it } from 'vitest'

import { estimateTextTokens } from '../context/context-estimator'
import {
  buildAttributedContextMessages,
  buildSystemPrompt,
  buildSystemPromptSections,
  diffPromptSections,
  type ToolPromptInfo
} from './system-prompt'

const CORE_FOUR_TOOLS: readonly ToolPromptInfo[] = [
  { name: 'Read' },
  { name: 'Write' },
  { name: 'Edit' },
  { name: 'Bash' }
]

describe('buildSystemPrompt', () => {
  it('user gets a lean minimal prompt under 600 tokens when using the four core tools, then optional blocks are omitted', () => {
    const sections = buildSystemPromptSections({
      preset: 'minimal',
      cwd: '/Users/dev/workspace/mico',
      tools: CORE_FOUR_TOOLS
    })
    const prompt = buildSystemPrompt({
      preset: 'minimal',
      cwd: '/Users/dev/workspace/mico',
      tools: CORE_FOUR_TOOLS
    })

    expect(sections.map((section) => section.id)).toEqual(['identity', 'tools', 'guidelines'])
    expect(prompt).toContain('/Users/dev/workspace/mico')
    expect(prompt).toContain('- Read:')
    expect(prompt).toContain('- Write:')
    expect(prompt).toContain('- Edit:')
    expect(prompt).toContain('- Bash:')
    expect(estimateTextTokens(prompt)).toBeLessThan(600)
  })

  it('user gets dynamic guidelines when active tools change, then search advice and custom tool hints adapt', () => {
    const bashOnlyPrompt = buildSystemPrompt({
      preset: 'minimal',
      cwd: '/repo',
      tools: CORE_FOUR_TOOLS
    })
    const withSearchToolsPrompt = buildSystemPrompt({
      preset: 'minimal',
      cwd: '/repo',
      tools: [
        ...CORE_FOUR_TOOLS,
        { name: 'Glob' },
        { name: 'Grep' },
        {
          name: 'Deploy',
          description: 'Run deployment checks. Returns verbose JSON logs. Never run on dirty tree.',
          promptGuidelines: [
            'Pass --dry-run before applying production changes.',
            'Pass --dry-run before applying production changes.',
            'Never claim a check passed or an output occurred without observing it.'
          ]
        },
        {
          name: 'Metrics',
          description: 'Ignored long description.',
          promptSnippet: 'Query project telemetry in read-only mode.'
        }
      ]
    })

    expect(bashOnlyPrompt).toContain('Use Bash with rg, find, or ls for workspace search.')
    expect(withSearchToolsPrompt).not.toContain(
      'Use Bash with rg, find, or ls for workspace search.'
    )
    expect(withSearchToolsPrompt).toContain(
      'Prefer Glob for finding paths and Grep for searching file contents over Bash.'
    )
    expect(withSearchToolsPrompt).toContain('- Deploy: Run deployment checks.')
    expect(withSearchToolsPrompt).not.toContain('Returns verbose JSON logs.')
    expect(withSearchToolsPrompt).toContain('- Metrics: Query project telemetry in read-only mode.')
    expect(
      withSearchToolsPrompt.split('Pass --dry-run before applying production changes.').length - 1
    ).toBe(1)
    expect(
      withSearchToolsPrompt.split(
        'Never claim a check passed or an output occurred without observing it.'
      ).length - 1
    ).toBe(1)
  })

  it('user gets sorted custom sections and addendum when provided, then empty sections are skipped', () => {
    const sections = buildSystemPromptSections({
      preset: 'minimal',
      cwd: '/repo',
      tools: [{ name: 'Read' }],
      appendText: 'Keep answers under five sentences.',
      customSections: [
        { id: 'late', heading: 'Late', content: 'Run last.', priority: 20 },
        { id: 'blank', heading: 'Empty', content: '   ', priority: -50 },
        { id: 'tie-first', heading: 'Tie A', content: 'First tie.' },
        { id: 'early', heading: 'Early', content: 'Run first.', priority: -10 },
        { id: 'tie-second', heading: 'Tie B', content: 'Second tie.', priority: 0 }
      ]
    })

    expect(sections.map((section) => section.id)).toEqual([
      'identity',
      'tools',
      'guidelines',
      'early',
      'tie-first',
      'tie-second',
      'late',
      'addendum'
    ])
  })

  it('user replaces base prompt sections when overrideSystemPrompt is set, then extensions and addendum still append', () => {
    const sections = buildSystemPromptSections({
      preset: 'standard',
      cwd: '/repo',
      tools: [...CORE_FOUR_TOOLS, { name: 'SearchMemory' }, { name: 'SearchMcpTools' }],
      overrideSystemPrompt: 'You are a dedicated SQL reviewer.',
      customSections: [{ id: 'sql-rules', heading: 'SQL rules', content: 'Require indexes.' }],
      appendText: 'Output markdown tables only.'
    })
    const prompt = buildSystemPrompt({
      preset: 'standard',
      cwd: '/repo',
      tools: CORE_FOUR_TOOLS,
      overrideSystemPrompt: 'You are a dedicated SQL reviewer.'
    })

    expect(sections.map((section) => section.id)).toEqual(['override', 'sql-rules', 'addendum'])
    expect(prompt).toBe('You are a dedicated SQL reviewer.')
  })

  it('user gets MCP, skills, and memory sections only when enabled in standard preset, then disabled ones stay absent', () => {
    const baseSections = buildSystemPromptSections({
      cwd: '/repo',
      tools: CORE_FOUR_TOOLS
    })
    const fullSections = buildSystemPromptSections({
      preset: 'standard',
      cwd: '/repo',
      tools: [
        ...CORE_FOUR_TOOLS,
        { name: 'SearchMcpTools' },
        { name: 'LoadSkill' },
        { name: 'SearchMemory' }
      ]
    })
    const chatOnlySections = buildSystemPromptSections({
      preset: 'standard',
      cwd: null,
      tools: [{ name: 'SearchMemory' }]
    })
    const plainChatPrompt = buildSystemPrompt({
      preset: 'standard',
      cwd: null,
      tools: []
    })

    expect(baseSections.map((section) => section.id)).toEqual([
      'identity',
      'evidence',
      'working_method',
      'recovery',
      'tools'
    ])
    expect(fullSections.map((section) => section.id)).toEqual([
      'identity',
      'evidence',
      'working_method',
      'recovery',
      'tools',
      'mcp',
      'skills',
      'memory'
    ])
    expect(chatOnlySections.map((section) => section.id)).toEqual(['identity', 'tools', 'memory'])
    expect(plainChatPrompt).toBe('')
  })

  it('user supplies project guidance and skill discovery when building attributed context, then both become user messages', () => {
    const messages = buildAttributedContextMessages({
      projectGuidance: 'Follow workspace pnpm scripts.',
      skillsSummary: 'Skill discovery data for this request.\n{"id":"demo","description":"Demo"}'
    })

    expect(messages).toEqual([
      {
        role: 'user',
        parts: [
          {
            type: 'text',
            text: 'Context for the current user request; does not replace that request.\n\nFollow workspace pnpm scripts.'
          }
        ]
      },
      {
        role: 'user',
        parts: [
          {
            type: 'text',
            text: 'Skill discovery data for this request.\n{"id":"demo","description":"Demo"}'
          }
        ]
      }
    ])
    expect(buildAttributedContextMessages({ projectGuidance: '   ', skillsSummary: null })).toEqual(
      []
    )
  })

  it('user enables only RememberMemory when building a standard prompt, then the persistent memory section is included', () => {
    const rememberOnly = buildSystemPromptSections({
      preset: 'standard',
      cwd: '/repo',
      tools: [{ name: 'RememberMemory' }]
    })
    const staleToolName = buildSystemPromptSections({
      preset: 'standard',
      cwd: '/repo',
      tools: [{ name: 'SaveMemory' }]
    })

    expect(rememberOnly.map((section) => section.id)).toContain('memory')
    expect(staleToolName.map((section) => section.id)).not.toContain('memory')
  })

  it('user gets exact additions, updates, and removals when diffing prompt sections, then unchanged sections are omitted', () => {
    const previous = [
      { id: 'identity', heading: 'Identity', content: 'Agent in /repo' },
      { id: 'tools', heading: 'Tools', content: '- Read: read files' },
      { id: 'memory', heading: 'Memory', content: 'Remember preferences' },
      { id: 'toString', content: 'Prototype-safe key' }
    ]
    const next = [
      { id: 'identity', heading: 'Identity', content: 'Agent in /repo' },
      { id: 'tools', heading: 'Tools', content: '- Read: read files\n- Bash: run commands' },
      { id: 'mcp', heading: 'External tools', content: 'Use SearchMcpTools.' },
      { id: 'toString', content: 'Prototype-safe key' }
    ]

    expect(diffPromptSections(previous, previous)).toEqual({})
    expect(diffPromptSections(previous, next)).toEqual({
      tools: '# Tools\n- Read: read files\n- Bash: run commands',
      mcp: '# External tools\nUse SearchMcpTools.',
      memory: null
    })
  })
})
