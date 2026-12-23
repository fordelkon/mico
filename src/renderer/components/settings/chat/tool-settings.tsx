import { Button, Spinner } from '@mico/ui'
import { usePreferences } from '@renderer/hooks/use-preferences'
import { WrenchIcon } from 'lucide-react'
import type * as React from 'react'

import { SettingsSegmentedControl, settingsRowListClass } from '../settings-controls'
import { SettingsRow } from '../settings-row'
import { SettingsCardAlert, SettingsSectionCard } from '../settings-shell'

const toolHelp = {
  default: 'Use the tools enabled for this workspace. Permissions and hooks still apply.',
  'read-only': 'Only read files and search the workspace. Permissions and hooks still apply.',
  none: 'Reply without calling tools. Project instructions and saved context still apply.'
}

function SkillSelection({ restricted }: { restricted: boolean }): React.JSX.Element {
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
  if (!value)
    return (
      <div className="flex min-h-20 items-center justify-center">
        <Spinner aria-label="Loading skill selection" />
      </div>
    )
  return (
    <SettingsRow
      title="Skill selection"
      help={
        restricted
          ? 'Only Default tools can discover skills. Use $ to include a skill yourself.'
          : 'Auto shares the skill catalog and suggests matches. In Manual, use $ to include a skill.'
      }
    >
      <SettingsSegmentedControl
        aria-label="Skill selection"
        disabled={saving || restricted}
        value={restricted || value.manualOnly ? 'manual' : 'auto'}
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
      description="Changes apply to the next turn in every chat."
      icon={<WrenchIcon />}
      padded={false}
      title="Tools"
    >
      {value ? (
        <SettingsRow help={toolHelp[value.toolAccess]} title="Available tools">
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
        <div className="flex min-h-20 items-center justify-center">
          <Spinner aria-label="Loading tools" />
        </div>
      ) : null}
      {value && <SkillSelection restricted={value.toolAccess !== 'default'} />}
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
