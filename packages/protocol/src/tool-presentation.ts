type ToolIconKind =
  'command' | 'edit' | 'write' | 'read' | 'search' | 'skill' | 'tool' | 'research' | 'handoff'

type ToolPresentation = {
  known: boolean
  label: string
  iconKind: ToolIconKind
  activityLabel: string
  completedSummary: { group: string; unit: string; verb: string }
}

// These identities are shared by invocation labels and activity summaries.
// Execution state, running messages, and detail projections retain their own owners.
const TOOL_PRESENTATIONS = {
  SaveSkill: {
    label: 'Save project skill',
    iconKind: 'skill',
    activityLabel: 'Saving project skill',
    completedSummary: { group: 'skill-write', unit: 'skill', verb: 'Saved' }
  },
  ReadToolResult: {
    label: 'Read saved result',
    iconKind: 'read',
    activityLabel: 'Reviewing saved output',
    completedSummary: { group: 'result', unit: 'saved result', verb: 'Read' }
  },
  SearchSkills: {
    label: 'Search skills',
    iconKind: 'skill',
    activityLabel: 'Finding skills',
    completedSummary: { group: 'skill-search', unit: 'skill search', verb: 'Ran' }
  },
  SearchMcpTools: {
    label: 'Search MCP tools',
    iconKind: 'search',
    activityLabel: 'Finding MCP tools',
    completedSummary: { group: 'mcp-search', unit: 'MCP search', verb: 'Ran' }
  },
  CallMcpTool: {
    label: 'MCP tool',
    iconKind: 'tool',
    activityLabel: 'Calling MCP tool',
    completedSummary: { group: 'mcp-tool', unit: 'MCP tool', verb: 'Called' }
  },
  RunToolProgram: {
    label: 'Read sequence',
    iconKind: 'read',
    activityLabel: 'Running read sequence',
    completedSummary: { group: 'program', unit: 'read sequence', verb: 'Ran' }
  },
  RunCodeProgram: {
    label: 'Code sequence',
    iconKind: 'command',
    activityLabel: 'Running code sequence',
    completedSummary: { group: 'code-program', unit: 'code sequence', verb: 'Ran' }
  },
  RunCode: {
    label: 'Code mode',
    iconKind: 'command',
    activityLabel: 'Running code program',
    completedSummary: { group: 'code-program', unit: 'code program', verb: 'Ran' }
  },
  DelegateResearch: {
    label: 'Parallel research',
    iconKind: 'research',
    activityLabel: 'Researching',
    completedSummary: { group: 'research', unit: 'research request', verb: 'Ran' }
  },
  DelegateTask: {
    label: 'Delegate task',
    iconKind: 'research',
    activityLabel: 'Delegating task',
    completedSummary: { group: 'delegate-task', unit: 'subagent task', verb: 'Delegated' }
  },
  SpawnAgent: {
    label: 'Spawn agent',
    iconKind: 'research',
    activityLabel: 'Spawning subagent',
    completedSummary: { group: 'subagent-spawn', unit: 'subagent', verb: 'Spawned' }
  },
  SendAgent: {
    label: 'Message agent',
    iconKind: 'research',
    activityLabel: 'Messaging subagent',
    completedSummary: { group: 'subagent-send', unit: 'subagent message', verb: 'Sent' }
  },
  WaitAgents: {
    label: 'Wait for agents',
    iconKind: 'research',
    activityLabel: 'Waiting for subagents',
    completedSummary: { group: 'subagent-wait', unit: 'subagent wait', verb: 'Waited' }
  },
  StopAgent: {
    label: 'Stop agent',
    iconKind: 'research',
    activityLabel: 'Stopping subagent',
    completedSummary: { group: 'subagent-stop', unit: 'subagent', verb: 'Stopped' }
  },
  RecordTaskProgress: {
    label: 'Save handoff',
    iconKind: 'handoff',
    activityLabel: 'Saving handoff',
    completedSummary: { group: 'record-progress', unit: 'handoff', verb: 'Saved' }
  },
  ReadTaskProgress: {
    label: 'Read handoff',
    iconKind: 'handoff',
    activityLabel: 'Reading handoff',
    completedSummary: { group: 'read-progress', unit: 'handoff', verb: 'Read' }
  },
  ReadTaskGraph: {
    label: 'Read task graph',
    iconKind: 'handoff',
    activityLabel: 'Reading task graph',
    completedSummary: { group: 'read-task-graph', unit: 'task graph', verb: 'Read' }
  },
  UpdateTaskGraph: {
    label: 'Update task graph',
    iconKind: 'handoff',
    activityLabel: 'Updating task graph',
    completedSummary: { group: 'update-task-graph', unit: 'task graph', verb: 'Updated' }
  },
  FoldContext: {
    label: 'Fold context',
    iconKind: 'read',
    activityLabel: 'Folding context',
    completedSummary: { group: 'fold-context', unit: 'context fold', verb: 'Folded' }
  },
  Bash: {
    label: 'Bash',
    iconKind: 'command',
    activityLabel: 'Running',
    completedSummary: { group: 'bash', unit: 'command', verb: 'Ran' }
  },
  Edit: {
    label: 'Update',
    iconKind: 'edit',
    activityLabel: 'Updating',
    completedSummary: { group: 'edit', unit: 'file', verb: 'Updated' }
  },
  Read: {
    label: 'Read',
    iconKind: 'read',
    activityLabel: 'Reading',
    completedSummary: { group: 'read', unit: 'file', verb: 'Read' }
  },
  Write: {
    label: 'Write',
    iconKind: 'write',
    activityLabel: 'Writing',
    completedSummary: { group: 'write', unit: 'file', verb: 'Wrote' }
  },
  Glob: {
    label: 'Glob',
    iconKind: 'search',
    activityLabel: 'Searching',
    completedSummary: { group: 'search', unit: 'pattern', verb: 'Searched' }
  },
  Grep: {
    label: 'Grep',
    iconKind: 'search',
    activityLabel: 'Searching',
    completedSummary: { group: 'search', unit: 'pattern', verb: 'Searched' }
  },
  LoadSkill: {
    label: 'Load skill',
    iconKind: 'skill',
    activityLabel: 'Loading skill',
    completedSummary: { group: 'LoadSkill', unit: 'call', verb: 'Load skill' }
  },
  ReadSkillResource: {
    label: 'Read skill resource',
    iconKind: 'read',
    activityLabel: 'Reading skill resource',
    completedSummary: { group: 'ReadSkillResource', unit: 'call', verb: 'Read skill resource' }
  }
} as const satisfies Record<string, Omit<ToolPresentation, 'known'>>

/** Unknown tools retain their name and generic details instead of impersonating a built-in. */
function getToolPresentation(toolName: string): ToolPresentation {
  if (Object.hasOwn(TOOL_PRESENTATIONS, toolName)) {
    // SAFETY: The own-property check above restricts the key to this table's built-in entries.
    const presentation = TOOL_PRESENTATIONS[toolName as keyof typeof TOOL_PRESENTATIONS]
    return { ...presentation, known: true }
  }
  return {
    known: false,
    label: toolName,
    iconKind: 'tool',
    activityLabel: toolName,
    completedSummary: { group: toolName, unit: 'call', verb: toolName }
  }
}

/** Stable names for built-in tool capabilities, shown in invocation labels like Bash(npm test). */
function toolLabel(toolName: string): string {
  return getToolPresentation(toolName).label
}

export type { ToolIconKind, ToolPresentation }
export { getToolPresentation, toolLabel }
