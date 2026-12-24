import { Button } from '@mico/ui'
import { usePreferences } from '@renderer/hooks/use-preferences'
import type * as React from 'react'

import { SettingsSegmentedControl, settingsRowListClass } from '../settings-controls'
import { SettingsRow } from '../settings-row'
import { SettingsCardAlert, SettingsRowsSkeleton, SettingsSectionCard } from '../settings-shell'

const toolHelp = {
  default: 'Use the tools enabled for this workspace. Permissions and hooks still apply.',
  'read-only': 'Only read files and search the workspace. Permissions and hooks still apply.',
  none: 'Reply without calling tools. Project instructions and saved context still apply.'
}

function SkillSelection(): React.JSX.Element {
  const { value, saving, error, update, reload } = usePreferences('skills')
  if (error)
    return (
      <SettingsCardAlert
        action={
          <Button ink={false} onClick={reload} size="sm" variant="outline">
            Retry
          </Button>
        }
      >
        {error}
      </SettingsCardAlert>
    )
  if (!value) return <SettingsRowsSkeleton label="Loading skill selection" rows={1} />
  return (
    <SettingsRow
      title="Skill selection"
      tooltip="Auto shares the skill catalog and suggests matches. In Manual, use $ to include a skill."
    >
      <SettingsSegmentedControl
        aria-label="Skill selection"
        disabled={saving}
        value={value.manualOnly ? 'manual' : 'auto'}
        options={[
          { value: 'auto', label: 'Auto' },
          { value: 'manual', label: 'Manual' }
        ]}
        onValueChange={(mode) => void update({ ...value, manualOnly: mode === 'manual' })}
      />
    </SettingsRow>
  )
}

function ToolSettings(): React.JSX.Element {
  const { value, saving, error, update, reload } = usePreferences('agents')
  return (
    <SettingsSectionCard
      contentClassName={settingsRowListClass}
      padded={false}
      title="Tools"
      tooltip="Changes apply to the next turn in every chat."
    >
      {value ? (
        <SettingsRow title="Available tools" tooltip={toolHelp[value.toolAccess]}>
          <SettingsSegmentedControl
            aria-label="Available tools"
            disabled={saving}
            onValueChange={(toolAccess) => void update({ ...value, toolAccess })}
            options={[
              { value: 'default', label: 'Default' },
              { value: 'read-only', label: 'Read-only' },
              { value: 'none', label: 'No tools' }
            ]}
            value={value.toolAccess}
          />
        </SettingsRow>
      ) : !error ? (
        <SettingsRowsSkeleton label="Loading tools" rows={2} />
      ) : null}
      {value && value.toolAccess === 'default' ? <SkillSelection /> : null}
      {error && (
        <SettingsCardAlert
          action={
            !value && (
              <Button ink={false} onClick={reload} size="sm" variant="outline">
                Retry
              </Button>
            )
          }
        >
          {error}
        </SettingsCardAlert>
      )}
    </SettingsSectionCard>
  )
}

export { ToolSettings }
