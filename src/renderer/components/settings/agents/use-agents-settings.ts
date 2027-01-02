import type { ExcludableToolName } from '@mico/protocol'
import { usePreferences } from '@renderer/hooks/use-preferences'
import type {
  AgentSettings,
  HarnessSettings,
  ResearchRole
} from '@shared/ipc/schemas/agent-settings'
import * as React from 'react'

import { DEFAULT_AGENTS, MAX_APPEND_PROMPT_LENGTH, type ResearchSettings } from './agents-defaults'
import type { PolicyPatch } from './policy-page'

interface AgentsSettingsController {
  value: AgentSettings | undefined
  saving: boolean
  error: string | undefined
  patch: PolicyPatch
  reload: () => void
  editingProfile: ResearchRole | undefined
  showAllProfiles: boolean
  openNewProfile: () => void
  openEditProfile: (role: ResearchRole) => void
  closeProfileEditor: () => void
  toggleShowAllProfiles: () => void
  changeResearch: (delta: Partial<ResearchSettings>) => Promise<boolean>
  updateHarness: (updater: (current: HarnessSettings) => HarnessSettings) => Promise<boolean>
  toggleExcludedTool: (tool: ExcludableToolName) => void
  resetAdvancedHarness: () => void
}

function useAgentsSettings(): AgentsSettingsController {
  const { value, patch, saving, error, reload } = usePreferences('agents')
  const [editingProfile, setEditingProfile] = React.useState<ResearchRole>()
  const [showAllProfiles, setShowAllProfiles] = React.useState(false)

  const changeResearch = React.useCallback(
    (delta: Partial<ResearchSettings>): Promise<boolean> =>
      patch((current) => ({ research: { ...current.research, ...delta } })),
    [patch]
  )

  const updateHarness = React.useCallback(
    (updater: (current: HarnessSettings) => HarnessSettings): Promise<boolean> =>
      patch((current) => ({ harness: updater(current.harness) })),
    [patch]
  )

  const toggleExcludedTool = React.useCallback(
    (tool: ExcludableToolName): void => {
      void patch((current) => {
        const exists = current.excludeTools.includes(tool)
        const excludeTools = exists
          ? current.excludeTools.filter((item) => item !== tool)
          : [...current.excludeTools, tool]
        return { excludeTools }
      })
    },
    [patch]
  )

  const resetAdvancedHarness = React.useCallback((): void => {
    void patch((current) => ({
      harness: {
        ...DEFAULT_AGENTS.harness,
        localContextSnapshot: current.harness.localContextSnapshot,
        editFeedback: current.harness.editFeedback,
        verificationGate: {
          ...DEFAULT_AGENTS.harness.verificationGate,
          enabled: current.harness.verificationGate.enabled
        }
      },
      promptPreset: DEFAULT_AGENTS.promptPreset,
      appendSystemPrompt: DEFAULT_AGENTS.appendSystemPrompt,
      excludeTools: []
    }))
  }, [patch])

  const openNewProfile = React.useCallback((): void => {
    setEditingProfile({ id: crypto.randomUUID(), name: '', instructions: '' })
  }, [])

  const openEditProfile = React.useCallback((role: ResearchRole): void => {
    setEditingProfile(role)
  }, [])

  const closeProfileEditor = React.useCallback((): void => {
    setEditingProfile(undefined)
  }, [])

  const toggleShowAllProfiles = React.useCallback((): void => {
    setShowAllProfiles((prev) => !prev)
  }, [])

  return {
    value,
    saving,
    error,
    patch,
    reload,
    editingProfile,
    showAllProfiles,
    openNewProfile,
    openEditProfile,
    closeProfileEditor,
    toggleShowAllProfiles,
    changeResearch,
    updateHarness,
    toggleExcludedTool,
    resetAdvancedHarness
  }
}

interface AppendInstructionsState {
  appendText: string
  appendDirty: boolean
  appendNotice: string | null
  showAppendCount: boolean
  onChangeText: (next: string) => void
  onCommit: () => Promise<void>
  onDiscard: () => void
  clearPending: () => void
}

function useAppendInstructionsDraft(
  savedPrompt: string,
  saving: boolean,
  patch: PolicyPatch
): AppendInstructionsState {
  const [appendDraft, setAppendDraft] = React.useState<string | null>(null)
  const [appendNotice, setAppendNotice] = React.useState<string | null>(null)
  const pendingAppendRef = React.useRef<string | null>(null)
  const appendText = appendDraft ?? savedPrompt
  const appendDirty = appendText.trim() !== savedPrompt
  const showAppendCount = appendText.length >= Math.floor(MAX_APPEND_PROMPT_LENGTH * 0.8)

  React.useEffect(() => {
    const trimmed = appendText.trim()
    pendingAppendRef.current =
      appendDirty && trimmed.length <= MAX_APPEND_PROMPT_LENGTH ? trimmed : null
  }, [appendDirty, appendText])

  React.useEffect(() => {
    return () => {
      if (pendingAppendRef.current !== null) {
        void patch({ appendSystemPrompt: pendingAppendRef.current })
      }
    }
  }, [patch])

  const onCommit = React.useCallback(async (): Promise<void> => {
    if (!appendDirty || saving) return
    const trimmed = appendText.trim()
    if (trimmed.length > MAX_APPEND_PROMPT_LENGTH) return
    pendingAppendRef.current = null
    const ok = await patch({ appendSystemPrompt: trimmed })
    if (ok) {
      setAppendDraft(null)
      setAppendNotice(trimmed ? 'Instructions saved.' : 'Instructions cleared.')
    } else {
      pendingAppendRef.current = trimmed
    }
  }, [appendDirty, appendText, patch, saving])

  const clearPending = React.useCallback((): void => {
    pendingAppendRef.current = null
    setAppendDraft(null)
    setAppendNotice(null)
  }, [])

  const onChangeText = React.useCallback((next: string): void => {
    setAppendNotice(null)
    setAppendDraft(next)
  }, [])

  return {
    appendText,
    appendDirty,
    appendNotice,
    showAppendCount,
    onChangeText,
    onCommit,
    onDiscard: clearPending,
    clearPending
  }
}

export {
  type AgentsSettingsController,
  type AppendInstructionsState,
  useAgentsSettings,
  useAppendInstructionsDraft
}
