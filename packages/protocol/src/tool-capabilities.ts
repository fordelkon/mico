/**
 * Canonical capability matrix for built-in tools shared across context management
 * (observations, shortening, folding, compaction landmarks, read-drift detection)
 * and governance (taint tracking, IFC sink classification).
 */
interface BuiltinToolCapabilities {
  readonly localObservation: boolean
  readonly indexableObservation: boolean
  readonly observationTool: boolean
  readonly foldableExploration: boolean
  readonly readOnly: boolean
  readonly searchLandmark: boolean
  readonly workspaceRead: boolean
  readonly privateLocalRead: boolean
}

const BUILTIN_TOOL_CAPABILITIES = {
  Read: {
    localObservation: true,
    indexableObservation: true,
    observationTool: true,
    foldableExploration: true,
    readOnly: true,
    searchLandmark: false,
    workspaceRead: true,
    privateLocalRead: true
  },
  Glob: {
    localObservation: true,
    indexableObservation: true,
    observationTool: true,
    foldableExploration: true,
    readOnly: true,
    searchLandmark: true,
    workspaceRead: false,
    privateLocalRead: false
  },
  Grep: {
    localObservation: true,
    indexableObservation: true,
    observationTool: true,
    foldableExploration: true,
    readOnly: true,
    searchLandmark: true,
    workspaceRead: true,
    privateLocalRead: true
  },
  Bash: {
    localObservation: true,
    indexableObservation: true,
    observationTool: true,
    foldableExploration: false,
    readOnly: false,
    searchLandmark: false,
    workspaceRead: false,
    privateLocalRead: false
  },
  RunCode: {
    localObservation: true,
    indexableObservation: true,
    observationTool: true,
    foldableExploration: true,
    readOnly: true,
    searchLandmark: false,
    workspaceRead: true,
    privateLocalRead: true
  },
  RunToolProgram: {
    localObservation: true,
    indexableObservation: true,
    observationTool: true,
    foldableExploration: true,
    readOnly: true,
    searchLandmark: false,
    workspaceRead: false,
    privateLocalRead: false
  },
  CallMcpTool: {
    localObservation: false,
    indexableObservation: true,
    observationTool: true,
    foldableExploration: false,
    readOnly: false,
    searchLandmark: false,
    workspaceRead: false,
    privateLocalRead: false
  },
  ReadToolResult: {
    localObservation: false,
    indexableObservation: false,
    observationTool: true,
    foldableExploration: true,
    readOnly: true,
    searchLandmark: false,
    workspaceRead: true,
    privateLocalRead: true
  },
  SearchSkills: {
    localObservation: false,
    indexableObservation: false,
    observationTool: true,
    foldableExploration: true,
    readOnly: true,
    searchLandmark: true,
    workspaceRead: false,
    privateLocalRead: false
  },
  SearchMcpTools: {
    localObservation: false,
    indexableObservation: false,
    observationTool: true,
    foldableExploration: true,
    readOnly: true,
    searchLandmark: true,
    workspaceRead: false,
    privateLocalRead: false
  },
  SearchMemory: {
    localObservation: false,
    indexableObservation: false,
    observationTool: true,
    foldableExploration: true,
    readOnly: true,
    searchLandmark: true,
    workspaceRead: false,
    privateLocalRead: true
  },
  PlanEdits: {
    localObservation: false,
    indexableObservation: false,
    observationTool: false,
    foldableExploration: false,
    readOnly: false,
    searchLandmark: false,
    workspaceRead: false,
    privateLocalRead: true
  }
} as const satisfies Readonly<Record<string, BuiltinToolCapabilities>>

type BuiltinCapabilityToolName = keyof typeof BUILTIN_TOOL_CAPABILITIES

function deriveCapabilitySet(flag: keyof BuiltinToolCapabilities): ReadonlySet<string> {
  const names: string[] = []
  for (const [toolName, capabilities] of Object.entries(BUILTIN_TOOL_CAPABILITIES)) {
    if (capabilities[flag]) names.push(toolName)
  }
  return new Set(names)
}

const LOCAL_OBSERVATIONS: ReadonlySet<string> = deriveCapabilitySet('localObservation')
const INDEXABLE_OBSERVATIONS: ReadonlySet<string> = deriveCapabilitySet('indexableObservation')
const OBSERVATION_TOOLS: ReadonlySet<string> = deriveCapabilitySet('observationTool')
const FOLDABLE_EXPLORATION_TOOLS: ReadonlySet<string> = deriveCapabilitySet('foldableExploration')
const READ_ONLY_TOOLS: ReadonlySet<string> = deriveCapabilitySet('readOnly')
const SEARCH_LANDMARK_TOOLS: ReadonlySet<string> = deriveCapabilitySet('searchLandmark')
const WORKSPACE_READ_TOOLS: ReadonlySet<string> = deriveCapabilitySet('workspaceRead')
const PRIVATE_LOCAL_READ_TOOLS: ReadonlySet<string> = deriveCapabilitySet('privateLocalRead')

export {
  BUILTIN_TOOL_CAPABILITIES,
  FOLDABLE_EXPLORATION_TOOLS,
  INDEXABLE_OBSERVATIONS,
  LOCAL_OBSERVATIONS,
  OBSERVATION_TOOLS,
  PRIVATE_LOCAL_READ_TOOLS,
  READ_ONLY_TOOLS,
  SEARCH_LANDMARK_TOOLS,
  WORKSPACE_READ_TOOLS
}
export type { BuiltinCapabilityToolName, BuiltinToolCapabilities }
