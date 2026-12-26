import { Button, Toggle } from '@mico/ui'
import type { SectionUpdater } from '@renderer/stores'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import type { WorkspacePreferences } from '@shared/ipc/schemas/workspace-settings'
import * as React from 'react'

import {
  type SegmentedOption,
  SettingsSegmentedControl,
  settingsRowListClass
} from '../settings-controls'
import { SettingsRow } from '../settings-row'
import {
  SettingsAdvancedDisclosure,
  SettingsCardAlert,
  SettingsSectionCard
} from '../settings-shell'
import { withProjectSettings } from './project-options'

type ProjectGuidanceChoice = 'inherit' | 'on' | 'off'

const PROJECT_GUIDANCE_OPTIONS: readonly SegmentedOption<ProjectGuidanceChoice>[] = [
  { value: 'inherit', label: 'Default' },
  { value: 'on', label: 'Always load' },
  { value: 'off', label: 'Off' }
]

const WORKSPACES_VISIBLE_CAP = 10

interface WorkspaceGuidanceSectionProps {
  projects: readonly WorkspaceProject[]
  preferences: WorkspacePreferences | undefined
  saving: boolean
  error: string | undefined
  onPatch: (updater: SectionUpdater<'workspace'>) => Promise<boolean>
  onReload: () => void
}

function WorkspaceGuidanceSection({
  projects,
  preferences,
  saving,
  error,
  onPatch,
  onReload
}: WorkspaceGuidanceSectionProps): React.JSX.Element | null {
  const [showAllOverrides, setShowAllOverrides] = React.useState(false)
  const guidanceToggleId = React.useId()

  const perProjectOverrides = React.useMemo(
    () =>
      projects.filter((project) => {
        const entry = preferences?.projects.find((item) => item.id === project.id)
        return entry?.discoverGuidance !== undefined
      }).length,
    [projects, preferences]
  )

  if (!preferences && !error) return null

  const visibleOverrides = showAllOverrides ? projects : projects.slice(0, WORKSPACES_VISIBLE_CAP)
  const hiddenOverridesCount = projects.length - visibleOverrides.length

  return (
    <SettingsSectionCard
      anchorId="settings-workspaces-guidance"
      contentClassName={preferences ? settingsRowListClass : undefined}
      padded={false}
      title="Workspace guidance"
    >
      {error ? (
        <SettingsCardAlert
          action={
            !preferences ? (
              <Button ink={false} onClick={onReload} size="xs" type="button" variant="outline">
                Retry
              </Button>
            ) : undefined
          }
        >
          {error}
        </SettingsCardAlert>
      ) : null}
      {preferences ? (
        <>
          <SettingsRow
            help="Discover and include repository guidance files such as AGENTS.md, CLAUDE.md, and DESIGN.md on new turns."
            htmlFor={guidanceToggleId}
            title="Auto-load repository guidance"
          >
            <Toggle
              aria-label="Auto-load repository guidance"
              checked={preferences.discoverGuidance}
              disabled={saving}
              id={guidanceToggleId}
              ink={false}
              onCheckedChange={(discoverGuidance) => void onPatch({ discoverGuidance })}
            />
          </SettingsRow>
          {projects.length > 0 ? (
            <SettingsAdvancedDisclosure
              revealFor={['workspaces-guidance']}
              customizedCount={perProjectOverrides}
              onReset={() => {
                void onPatch((current) => ({
                  projects: current.projects
                    .map((entry) => ({
                      id: entry.id,
                      references: entry.references,
                      git: entry.git
                    }))
                    .filter((entry) => Boolean(entry.git) || entry.references.length > 0)
                }))
              }}
              resetDisabled={saving}
              resetLabel="Reset overrides"
              title="Per-workspace overrides"
            >
              {visibleOverrides.map((project) => {
                const savedOverride = preferences.projects.find(
                  (entry) => entry.id === project.id
                )?.discoverGuidance
                const choice: ProjectGuidanceChoice =
                  savedOverride === undefined ? 'inherit' : savedOverride ? 'on' : 'off'
                return (
                  <SettingsRow
                    help={<span className="font-mono">{project.rootPath}</span>}
                    key={project.id}
                    title={project.name}
                  >
                    <SettingsSegmentedControl
                      aria-label={`Guidance discovery for ${project.name}`}
                      disabled={saving}
                      onValueChange={(nextChoice) => {
                        const discoverGuidance =
                          nextChoice === 'inherit' ? undefined : nextChoice === 'on'
                        void onPatch((current) => ({
                          projects: withProjectSettings(current, project.id, {
                            discoverGuidance
                          }).projects
                        }))
                      }}
                      options={PROJECT_GUIDANCE_OPTIONS}
                      value={choice}
                    />
                  </SettingsRow>
                )
              })}
              {projects.length > WORKSPACES_VISIBLE_CAP ? (
                <div className="flex justify-center px-4 py-2">
                  <Button
                    ink={false}
                    onClick={() => setShowAllOverrides((prev) => !prev)}
                    size="xs"
                    type="button"
                    variant="ghost"
                  >
                    {showAllOverrides ? 'Show less' : `Show more (${hiddenOverridesCount})`}
                  </Button>
                </div>
              ) : null}
            </SettingsAdvancedDisclosure>
          ) : null}
        </>
      ) : null}
    </SettingsSectionCard>
  )
}

export { WorkspaceGuidanceSection }
