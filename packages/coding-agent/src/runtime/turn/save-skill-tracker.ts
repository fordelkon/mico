import type { SkillPreferences } from '../../skills/snapshot'
import type { RegisteredAgentTool } from '../../tools/contract'
import { createSaveSkillTool, SKILL_EXTRACTION_REMINDER } from '../../tools/save-skill'
import type { WorkspaceToolOptions } from '../workspace-tools'

function canSuggestExtraction(
  preferences: SkillPreferences | undefined,
  tools: WorkspaceToolOptions
): boolean {
  return Boolean(
    preferences?.suggestExtraction &&
      !preferences.disabledSources.includes('project-agents') &&
      (tools.toolProfile ?? 'full') === 'full' &&
      !tools.operations?.write &&
      !tools.excludeTools?.includes('SaveSkill') &&
      !tools.excludeTools?.includes('Write')
  )
}

interface SaveSkillSessionState {
  skillExtractionDismissed: boolean
}

interface SaveSkillTracker {
  createTool(): RegisteredAgentTool | undefined
  onSaveSkillSuccess(): void
  onSaveSkillDismissed(): void
  onVerificationSuccess(hasUnverifiedModifications: boolean): string | undefined
  onWorkspaceEdit(): void
}

function createSaveSkillTracker(
  unrestricted: boolean,
  preferences: SkillPreferences | undefined,
  tools: WorkspaceToolOptions,
  sessionState?: SaveSkillSessionState
): SaveSkillTracker {
  let state: 'waiting' | 'ready' | 'done' =
    unrestricted &&
    !sessionState?.skillExtractionDismissed &&
    canSuggestExtraction(preferences, tools)
      ? 'waiting'
      : 'done'

  return {
    createTool(): RegisteredAgentTool | undefined {
      if (state !== 'waiting') return undefined
      return createSaveSkillTool(() => state === 'ready' && !sessionState?.skillExtractionDismissed)
    },
    onSaveSkillSuccess(): void {
      if (state === 'ready') state = 'done'
    },
    onSaveSkillDismissed(): void {
      state = 'done'
      if (sessionState) sessionState.skillExtractionDismissed = true
    },
    onVerificationSuccess(hasUnverifiedModifications: boolean): string | undefined {
      if (sessionState?.skillExtractionDismissed) {
        state = 'done'
        return undefined
      }
      if (state === 'waiting' && hasUnverifiedModifications) {
        state = 'ready'
        return SKILL_EXTRACTION_REMINDER
      }
      return undefined
    },
    onWorkspaceEdit(): void {
      if (state === 'ready') state = 'done'
    }
  }
}

export { canSuggestExtraction, createSaveSkillTracker }
export type { SaveSkillSessionState, SaveSkillTracker }
