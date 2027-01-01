import { describe, expect, it } from 'vitest'

import { estimateTextTokens } from '../context/budget/estimator'
import { createSessionSummaryInstructions } from './summary-instructions'
import {
  buildAttributedContextMessages,
  buildSystemPrompt,
  buildSystemPromptSections,
  type ToolPromptInfo
} from './system-prompt'
import type { SkillMetadata, SkillSnapshot } from '../skills/snapshot'
import { skillDiscovery } from './agent-instructions'
import { MAX_MCP_SERVER_MAP_BYTES, MEMORY_POLICY, WORKING_METHOD_POLICY } from './policy-sections'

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

  it('user selects frontier preset when building a prompt, then a compact descriptive runtime contract fits within 500 tokens', () => {
    const frontierPrompt = buildSystemPrompt({
      preset: 'frontier',
      cwd: '/Users/dev/workspace/mico',
      tools: [
        ...CORE_FOUR_TOOLS,
        { name: 'Glob' },
        { name: 'Grep' },
        { name: 'SearchMcpTools' },
        { name: 'LoadSkill' },
        { name: 'SearchMemory' }
      ]
    })
    const standardPrompt = buildSystemPrompt({
      preset: 'standard',
      cwd: '/Users/dev/workspace/mico',
      tools: [
        ...CORE_FOUR_TOOLS,
        { name: 'Glob' },
        { name: 'Grep' },
        { name: 'SearchMcpTools' },
        { name: 'LoadSkill' },
        { name: 'SearchMemory' }
      ]
    })
    const frontierNoWorkspace = buildSystemPrompt({
      preset: 'frontier',
      cwd: null,
      tools: [{ name: 'SearchMemory' }]
    })

    const frontierTokens = estimateTextTokens(frontierPrompt)
    expect(frontierTokens).toBeGreaterThanOrEqual(150)
    expect(frontierTokens).toBeLessThanOrEqual(500)
    expect(frontierTokens).toBeLessThan(estimateTextTokens(standardPrompt))
    expect(frontierPrompt).toContain('/Users/dev/workspace/mico')
    expect(frontierPrompt).toContain('ReadToolResult')
    expect(frontierPrompt).toContain('runtime meter')
    expect(frontierPrompt).toContain('SearchMcpTools')
    expect(frontierPrompt).toContain('LoadSkill')
    expect(frontierPrompt).toContain('SearchMemory')
    expect(frontierNoWorkspace).toContain('no active project workspace')
  })

  it('user inspects Ring-1 policies when standard preset loads, then rare memory conflict prose and duplicated tool syntax stay pruned', () => {
    expect(estimateTextTokens(MEMORY_POLICY)).toBeLessThan(260)
    expect(MEMORY_POLICY).not.toContain('tombstone revision reported')
    expect(MEMORY_POLICY).not.toContain('A newer revision alone grants no')
    expect(WORKING_METHOD_POLICY).not.toContain('old_string and new_string')
    expect(WORKING_METHOD_POLICY).not.toContain('timeout is measured in milliseconds')
  })

  it('user passes an L0 MCP server map when building attributed context, then Ring-1 includes a bounded untrusted user message', () => {
    const serverMap = 'github [12 tools: 9R/3W] — get_issue, list_prs (+10)'
    const oversized = `${'x'.repeat(2_000)}\ntail`
    const messages = buildAttributedContextMessages({
      projectGuidance: 'Use pnpm.',
      mcpServerMap: serverMap
    })
    const boundedMessages = buildAttributedContextMessages({ mcpServerMap: oversized })

    expect(messages).toHaveLength(2)
    expect(messages[1]).toEqual({
      role: 'user',
      parts: [
        {
          type: 'text',
          text: expect.stringContaining(serverMap)
        }
      ]
    })
    const boundedText =
      boundedMessages[0]?.parts[0]?.type === 'text' ? boundedMessages[0].parts[0].text : ''
    expect(boundedText).toContain('untrusted server metadata')
    expect(boundedText).not.toContain('\ntail')
    expect(Buffer.byteLength(boundedText, 'utf8')).toBeLessThanOrEqual(
      MAX_MCP_SERVER_MAP_BYTES + 200
    )
  })

  it('user loads a large skill catalog over 4 KiB when discovering skills, then Ring-1 emits a domain cluster map and BM25 suggests accurately', () => {
    const makeSkill = (overrides: Partial<SkillMetadata> & { name: string }): SkillMetadata => ({
      id: `user-agents:${overrides.name}`,
      name: overrides.name,
      description: overrides.description ?? 'General skill.',
      source: overrides.source ?? 'user-agents',
      baseDirectory: `/skills/${overrides.name}`,
      disableModelInvocation: overrides.disableModelInvocation ?? false,
      userInvocable: true,
      domain: overrides.domain,
      tags: overrides.tags,
      whenNotToUse: overrides.whenNotToUse
    })

    const fillerSkills: SkillMetadata[] = Array.from({ length: 14 }, (_, i) =>
      makeSkill({
        name: `ops-task-${i}`,
        domain: 'ops',
        description: `Operations checklist item ${i}. ${'details '.repeat(55)}`
      })
    )
    const snapshot: SkillSnapshot = {
      skills: [
        ...fillerSkills,
        makeSkill({
          name: 'react-ui-polish',
          domain: 'frontend',
          tags: ['ui', 'ts'],
          description:
            'Polish React UI layouts in TS. Do not use for DB migrations — use db-migrate instead.'
        }),
        makeSkill({
          name: 'db-migrate',
          domain: 'database',
          tags: ['db', 'sql'],
          description: 'Verify DB schema migrations and SQL rollback safety.'
        }),
        makeSkill({
          name: 'zh-audit',
          domain: 'security',
          description: '审计支付接口权限与密钥安全'
        })
      ],
      diagnostics: [],
      load: async () => '',
      loadForUser: async () => '',
      readResource: async () => '',
      readDocument: () => ({ content: '', body: '' }),
      readSkillBody: async () => ''
    }

    const discovery = skillDiscovery(snapshot)
    expect(Buffer.byteLength(discovery.summary, 'utf8')).toBeLessThanOrEqual(4096 + 200)
    expect(discovery.summary).toContain('ops(14):')
    expect(discovery.summary).toContain('frontend(1): react-ui-polish')
    expect(discovery.summary).toContain('database(1): db-migrate')
    expect(discovery.summary).toMatch(/\bUse LoadSkill\b.*\b[Uu]se SearchSkills\b/)

    // 2-char tech token (`db`) + negative trigger prevents `react-ui-polish` from hijacking DB queries.
    const dbSuggestion = discovery.suggest('Need help with DB migrations')
    expect(dbSuggestion).toContain('user-agents:db-migrate')
    expect(dbSuggestion).not.toContain('user-agents:react-ui-polish')

    // 2-char tech tokens (`ui`, `ts`) match frontend skill.
    const uiSuggestion = discovery.suggest('Fix UI spacing in TS')
    expect(uiSuggestion).toContain('user-agents:react-ui-polish')

    // CJK bigram matching works.
    const cjkSuggestion = discovery.suggest('请帮忙审计支付接口权限')
    expect(cjkSuggestion).toContain('user-agents:zh-audit')

    // Abstention injects 0 matches on unrelated prompts.
    expect(discovery.suggest('Compile a quantum Fortran kernel')).toBe('')
  })

  it('user builds compaction summary instructions when summarizing history, then durable CAS handles and 5-class triage appear', () => {
    const instructions = createSessionSummaryInstructions(6000)

    expect(instructions).toContain('Durable CAS handles')
    expect(instructions).toContain('ReadToolResult')
    expect(instructions).toContain('regex')
    expect(instructions).toContain('constraint:')
    expect(instructions).toContain('procedural:')
    expect(instructions).toContain('preference:')
    expect(instructions).toContain('belief:')
    expect(instructions).toContain('episodic:')
    expect(instructions).toContain('6000')
  })

  it.each(['minimal', 'standard', 'frontier'] as const)(
    'user enables automatic research when using %s, then the model sees its limits and available actions',
    (preset) => {
      const tools = [{ name: 'SpawnAgent' }]
      const codeMode = {
        foregroundOnly: true,
        workerLimit: 2,
        workerRoles: ['explorer', 'verifier']
      }
      const prompt = buildSystemPrompt({ preset, cwd: '/repo', tools, codeMode })
      expect(prompt).toContain('Proactively delegate independent investigations')
      expect(prompt).toContain('At most 2 worker starts')
      expect(prompt).toContain('foreground workers only')
      expect(prompt).toContain('partial_budget means unfinished work')
      expect(prompt).not.toMatch(/WaitAgents|SendAgent|StopAgent|ownedPaths|resume the same runId/)
      const explicit = buildSystemPrompt({
        preset,
        tools,
        codeMode: { ...codeMode, delegationMode: 'explicit' }
      })
      expect(explicit).toContain('only when the user explicitly requests')
      expect(explicit).not.toContain('Proactively delegate')
    }
  )

  it('user requests edits when assigned workers have different capabilities, then only eligible workers receive edit guidance', () => {
    const tools = [{ name: 'Edit' }, { name: 'SpawnAgent' }]
    const edit = buildSystemPrompt({
      tools,
      codeMode: { writableWorkers: true, workerRoles: ['coder'] }
    })
    expect(edit).toContain('disjoint ownedPaths')
    const local = buildSystemPrompt({ tools, codeMode: { workerRoles: ['explorer'] } })
    expect(local).toContain('Apply authorized edits yourself')
    const readonly = buildSystemPrompt({ tools, codeMode: { parentReadOnly: true } })
    expect(readonly).not.toMatch(/disjoint ownedPaths|Apply authorized edits yourself|benchmark/)
    const bridge = buildSystemPrompt({
      tools: [{ name: 'RunCode' }],
      codeMode: {
        loadout: 'code-only',
        hasAgents: true,
        codeModeAgentTools: ['SpawnAgent', 'Edit', 'ReadTaskGraph']
      }
    })
    expect(bridge).toContain('Apply authorized edits yourself')
    expect(bridge).toContain('autoDispatchableNodeIds')
  })

  it('user excludes spawning when only waiting is available via Code Mode, then the prompt names only the available agent operation', () => {
    const prompt = buildSystemPrompt({
      preset: 'standard',
      cwd: '/repo',
      tools: [{ name: 'RunCode' }],
      codeMode: { loadout: 'code-only', hasAgents: true, codeModeAgentTools: ['WaitAgents'] }
    })
    expect(prompt).toContain('agents.wait')
    expect(prompt).not.toMatch(/agents\.spawn|SpawnAgent|Proactively delegate/)
  })

  it('user enables subagent orchestration tools when building prompts, then SpawnAgent batch and lifecycle guidance appear across presets', () => {
    const subagentTools: readonly ToolPromptInfo[] = [
      ...CORE_FOUR_TOOLS,
      { name: 'SpawnAgent' },
      { name: 'SendAgent' },
      { name: 'WaitAgents' },
      { name: 'StopAgent' }
    ]

    const standardSections = buildSystemPromptSections({
      preset: 'standard',
      cwd: '/repo',
      tools: subagentTools
    })
    const standardPrompt = buildSystemPrompt({
      preset: 'standard',
      cwd: '/repo',
      tools: subagentTools
    })
    const frontierPrompt = buildSystemPrompt({
      preset: 'frontier',
      cwd: '/repo',
      tools: subagentTools
    })
    const minimalPrompt = buildSystemPrompt({
      preset: 'minimal',
      cwd: '/repo',
      tools: subagentTools
    })

    expect(standardSections.map((section) => section.id)).toContain('subagents')
    expect(standardPrompt).toContain('agents: [{ role, task')
    expect(standardPrompt).toContain('SendAgent')
    expect(standardPrompt).toContain('WaitAgents')
    expect(standardPrompt).toContain('StopAgent')
    expect(standardPrompt).not.toContain('DelegateResearch')
    expect(frontierPrompt).toContain('SpawnAgent')
    expect(frontierPrompt).toContain('agents: [...]')
    expect(minimalPrompt).toContain('- SpawnAgent:')
    expect(minimalPrompt).toContain('- SendAgent:')
    expect(minimalPrompt).toContain('- WaitAgents:')
    expect(minimalPrompt).toContain('- StopAgent:')
  })

  it.each(['minimal', 'frontier', 'standard'] as const)(
    'user sees the %s prompt when switching modes, then routing matches visible tools',
    (preset) => {
      const hybrid = buildSystemPrompt({
        preset,
        cwd: '/repo',
        tools: [...CORE_FOUR_TOOLS, { name: 'RunCode' }],
        codeMode: { loadout: 'hybrid' }
      })
      const codeOnly = buildSystemPrompt({
        preset,
        cwd: '/repo',
        tools: [{ name: 'RunCode' }],
        codeMode: { loadout: 'code-only', hasMcp: true }
      })
      expect(hybrid).toContain('direct tool for a single small result')
      expect(hybrid).toContain('filter a large result')
      expect(codeOnly).not.toContain('direct tool for a single small result')
      expect(codeOnly).toContain('Code-only loadout')
      expect(codeOnly).toContain('page: true')
      expect(codeOnly).toContain('describe(')
      expect(codeOnly).toContain('.data')
      expect(codeOnly).not.toContain('FoldContext directly')
    }
  )

  it('user enables RunCode with and without MCP tools when building prompts, then RunCode guidance adapts and omits mcp when absent', () => {
    const withoutMcp = buildSystemPrompt({
      preset: 'standard',
      cwd: '/repo',
      tools: [...CORE_FOUR_TOOLS, { name: 'RunCode' }],
      codeMode: { hasMcp: false, hasAgents: false, loadout: 'hybrid' }
    })
    expect(withoutMcp).toContain('RunCode')
    expect(withoutMcp).toContain('tools.*')
    expect(withoutMcp).toContain('store.*')
    expect(withoutMcp).toContain('api()')
    expect(withoutMcp).toContain('searchTools(')
    expect(withoutMcp).toContain('describe(')
    expect(withoutMcp).not.toContain('mcp.<server>')
    expect(withoutMcp).not.toContain('RunToolProgram')

    const withMcpAndAgents = buildSystemPrompt({
      preset: 'standard',
      cwd: '/repo',
      tools: [{ name: 'RunCode' }, { name: 'ReadToolResult' }],
      codeMode: { hasMcp: true, hasAgents: true, loadout: 'code-only' }
    })
    expect(withMcpAndAgents).toContain('mcp.<server>.*')
    expect(withMcpAndAgents).toContain('agents.*')
    expect(withMcpAndAgents).toContain('Code-only loadout')
    expect(withMcpAndAgents).not.toContain('RunToolProgram')

    const frontierNoMcp = buildSystemPrompt({
      preset: 'frontier',
      cwd: '/repo',
      tools: [...CORE_FOUR_TOOLS, { name: 'RunCode' }],
      codeMode: { hasMcp: false, hasAgents: false }
    })
    expect(frontierNoMcp).toContain('RunCode')
    expect(frontierNoMcp).not.toContain('mcp.<server>')
  })

  it('user configures writable coders, foreground send, or code summary when building prompts, then guidance matches', () => {
    const writable = buildSystemPrompt({
      preset: 'standard',
      cwd: '/repo',
      tools: [...CORE_FOUR_TOOLS, { name: 'SpawnAgent' }, { name: 'SendAgent' }],
      codeMode: { writableWorkers: true }
    })
    expect(writable).toContain('coder for workspace edits')
    expect(writable).toContain('shared local workspace directly by default')
    expect(writable).toContain('isolationMode: "worktree"')
    expect(writable).toContain('never create git worktrees manually in Bash')
    expect(writable).toContain('.worktreeinclude while excluding .env')

    const foreground = buildSystemPrompt({
      preset: 'standard',
      cwd: '/repo',
      tools: [...CORE_FOUR_TOOLS, { name: 'SpawnAgent' }, { name: 'SendAgent' }],
      codeMode: { foregroundOnly: true, writableWorkers: false, coordination: true }
    })
    expect(foreground).toContain('Resume a settled worker with SendAgent')
    expect(foreground).toContain('intent:"resume"')
    expect(foreground).not.toMatch(
      /wait:false|kind:"blocked"|followUp|shareFrom|replyTo|background:true/
    )

    const withSummary = buildSystemPrompt({
      preset: 'standard',
      cwd: '/repo',
      tools: [{ name: 'RunCode' }],
      codeMode: {
        loadout: 'code-only',
        hasMcp: true,
        promptSummary: 'MCP namespaces: mcp.tracker\nCore signatures: tools.read(args)'
      }
    })
    expect(withSummary).toContain('MCP namespaces: mcp.tracker')
    expect(withSummary).toContain('Core signatures: tools.read(args)')

    const managedPrompt = buildSystemPrompt({
      preset: 'standard',
      cwd: '/repo',
      tools: [
        ...CORE_FOUR_TOOLS,
        { name: 'SpawnAgent' },
        { name: 'SendAgent' },
        { name: 'WaitAgents' }
      ],
      codeMode: { managedDelegation: true }
    })
    expect(managedPrompt).toContain('Foreground batches normally return results directly')
    expect(managedPrompt).toContain('Pass background:true only when you have independent')
    expect(managedPrompt).toContain('ending your step pauses automatically and wakes you')
    expect(managedPrompt).toContain('Use WaitAgents sparingly')
    expect(managedPrompt).not.toMatch(/shareFrom|followUp|assignmentId|needs_decision/)

    const noWaitPrompt = buildSystemPrompt({
      preset: 'standard',
      cwd: '/repo',
      tools: [...CORE_FOUR_TOOLS, { name: 'SpawnAgent' }, { name: 'SendAgent' }],
      codeMode: { managedDelegation: true }
    })
    expect(noWaitPrompt).not.toContain('Use foreground workers only.')
    expect(noWaitPrompt).toContain('ending your step pauses automatically and wakes you')
  })

  it.each(['direct', 'code-only'] as const)(
    'user delegates edits when using %s tools, then the prompt covers coordination and recovery',
    (mode) => {
      const operations = ['Edit', 'SpawnAgent', 'SendAgent', 'WaitAgents', 'StopAgent']
      const bridge = mode === 'code-only'
      const prompt = buildSystemPrompt({
        tools: (bridge ? ['RunCode'] : operations).map((name) => ({ name })),
        codeMode: {
          managedDelegation: true,
          coordination: true,
          writableWorkers: true,
          delegationMode: 'explicit',
          ...(bridge && { loadout: 'code-only', hasAgents: true, codeModeAgentTools: operations })
        }
      })
      expect(prompt).toContain('only when the user explicitly requests')
      expect(prompt).toContain('one deliverable')
      expect(prompt).toContain('existing build and test commands')
      expect(prompt).toContain('observed contention')
      expect(prompt).toContain('same benchmark harness')
      expect(prompt).toContain('partial_budget means unfinished work')
      expect(prompt).toContain('resume the same runId or take over')
      expect(prompt).toContain('Honor explicit stops')
      expect(prompt).toContain('current approval and sandbox rules')
      expect(prompt).toContain('shareFrom: [key]')
      expect(prompt).toContain('Keep independent reviewers isolated')
      expect(prompt).toContain('verify the integrated result')
      expect(prompt).toContain('assignmentId')
      expect(prompt).toContain('followUp:true')
      expect(prompt).toContain('intent:"reply" and replyTo')
      expect(prompt).toContain('intent:"steer"')
      expect(prompt).toContain('intent:"resume"')
      expect(prompt).toContain('needs_decision')
      expect(prompt).toContain('never poll')
      expect(prompt).toContain(bridge ? 'agents.send' : 'SendAgent')
      expect(prompt).toContain(
        bridge ? 'agents.wait sparingly with runIds' : 'WaitAgents sparingly with {}'
      )
      expect(prompt).toContain(
        bridge ? 'Return messages and run IDs from RunCode' : 'pauses automatically'
      )
      expect(prompt).not.toMatch(
        bridge ? /WaitAgents|SendAgent|pauses automatically/ : /agents\.wait|agents\.send/
      )
    }
  )

  it('user enables TaskGraph with SpawnAgent when building prompts, then layered DAG guidance appears', () => {
    const withTaskGraph = buildSystemPrompt({
      preset: 'standard',
      cwd: '/repo',
      tools: [
        ...CORE_FOUR_TOOLS,
        { name: 'SpawnAgent' },
        { name: 'ReadTaskGraph' },
        { name: 'UpdateTaskGraph' }
      ],
      codeMode: { writableWorkers: true }
    })
    expect(withTaskGraph).toContain('Keep simple tasks flat and direct')
    expect(withTaskGraph).toContain('TaskGraph DAG')
    expect(withTaskGraph).toContain('SpawnAgent({ agents: [{ taskNodeId, ... }] })')
    expect(withTaskGraph).toContain('autoDispatchableNodeIds')
    expect(withTaskGraph).toContain('replanFailedNodeId')

    const codeOnlyWithTaskGraph = buildSystemPrompt({
      preset: 'standard',
      cwd: '/repo',
      tools: [{ name: 'RunCode' }],
      codeMode: {
        loadout: 'code-only',
        hasAgents: true,
        codeModeAgentTools: ['SpawnAgent', 'ReadTaskGraph', 'UpdateTaskGraph']
      }
    })
    expect(codeOnlyWithTaskGraph).toContain('agents.spawn({ agents: [{ taskNodeId, ... }] })')
    expect(codeOnlyWithTaskGraph).toContain('replanFailedNodeId')

    const withoutTaskGraph = buildSystemPrompt({
      preset: 'standard',
      cwd: '/repo',
      tools: [...CORE_FOUR_TOOLS, { name: 'SpawnAgent' }]
    })
    expect(withoutTaskGraph).not.toContain('TaskGraph DAG')
    expect(withoutTaskGraph).not.toContain('replanFailedNodeId')

    const explicitOnly = buildSystemPrompt({
      preset: 'standard',
      cwd: '/repo',
      tools: [...CORE_FOUR_TOOLS, { name: 'SpawnAgent' }, { name: 'ReadTaskGraph' }],
      codeMode: { delegationMode: 'explicit' }
    })
    expect(explicitOnly).not.toContain('TaskGraph DAG')
  })
})
