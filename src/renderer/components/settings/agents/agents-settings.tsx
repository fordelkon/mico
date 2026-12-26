import { Button } from '@mico/ui'
import type * as React from 'react'

import { SettingsAlert, SettingsPageShell, SettingsPageSkeleton } from '../settings-shell'
import { TurnBudgetsSection } from './agents-budgets-section'
import { CodingHarnessSection } from './agents-harness-section'
import { ResearchWorkersSection, SandboxedProgramsSection } from './agents-research-section'
import { AgentProfileEditorDialog, ResearchProfilesSection } from './agents-roles-section'
import { useAgentsSettings } from './use-agents-settings'

function AgentsSettings(): React.JSX.Element {
  const {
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
  } = useAgentsSettings()

  if (!value && !error) {
    return <SettingsPageSkeleton />
  }

  return (
    <SettingsPageShell
      description="Configure research workers, automated code verification, and turn budgets."
      title="Agents"
    >
      {error ? (
        <SettingsAlert
          action={
            !value ? (
              <Button ink={false} onClick={reload} size="sm" variant="outline">
                Retry
              </Button>
            ) : undefined
          }
        >
          {error}
        </SettingsAlert>
      ) : null}

      {value ? (
        <div aria-busy={saving} className="flex min-w-0 flex-col gap-7">
          <ResearchWorkersSection
            onChangeResearch={changeResearch}
            patch={patch}
            saving={saving}
            value={value}
          />

          <SandboxedProgramsSection patch={patch} saving={saving} value={value} />

          <ResearchProfilesSection
            onAddProfile={openNewProfile}
            onEditProfile={openEditProfile}
            onSelectProfile={(selected) => void changeResearch({ selected })}
            onToggleShowAll={toggleShowAllProfiles}
            research={value.research}
            saving={saving}
            showAllProfiles={showAllProfiles}
          />

          <CodingHarnessSection
            onResetAdvanced={resetAdvancedHarness}
            onToggleExcludedTool={toggleExcludedTool}
            patch={patch}
            saving={saving}
            updateHarness={updateHarness}
            value={value}
          />

          <TurnBudgetsSection patch={patch} saving={saving} value={value} />

          {editingProfile ? (
            <AgentProfileEditorDialog
              close={closeProfileEditor}
              draft={editingProfile}
              error={error}
              key={editingProfile.id}
              research={value.research}
              save={changeResearch}
              saving={saving}
            />
          ) : null}
        </div>
      ) : null}
    </SettingsPageShell>
  )
}

export { AgentsSettings }
