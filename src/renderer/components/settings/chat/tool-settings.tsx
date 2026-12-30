import { Button } from '@mico/ui'
import { usePreferences } from '@renderer/hooks/use-preferences'
import { ArrowRightIcon } from 'lucide-react'
import type * as React from 'react'

import { SettingsSegmentedControl, settingsRowListClass } from '../settings-controls'
import { useSettingsNavigation } from '../settings-navigation'
import { SettingsRow } from '../settings-row'
import { SettingsCardAlert, SettingsRowsSkeleton, SettingsSectionCard } from '../settings-shell'

const toolHelp = {
  default: 'Use the tools enabled for this workspace. Permissions and hooks still apply.',
  'read-only': 'Only read files and search the workspace. Permissions and hooks still apply.',
  none: 'Reply without calling tools. Project instructions and saved context still apply.'
}

function SkillSelection(): React.JSX.Element {
  const { value, saving, error, patch, reload } = usePreferences('skills')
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
      help="Auto shares the skill catalog and suggests matches; Manual uses $ in the composer."
      title="Skill selection"
    >
      <SettingsSegmentedControl
        aria-label="Skill selection"
        disabled={saving}
        value={value.manualOnly ? 'manual' : 'auto'}
        options={[
          { value: 'auto', label: 'Auto' },
          { value: 'manual', label: 'Manual' }
        ]}
        onValueChange={(mode) => void patch({ manualOnly: mode === 'manual' })}
      />
    </SettingsRow>
  )
}

function ToolSettings(): React.JSX.Element {
  const navigate = useSettingsNavigation()
  const { value, saving, error, patch, reload } = usePreferences('agents')
  return (
    <SettingsSectionCard
      action={
        navigate && value?.toolAccess === 'default' ? (
          <Button
            ink={false}
            onClick={() => navigate('skills')}
            size="xs"
            type="button"
            variant="ghost"
          >
            Manage skills
            <ArrowRightIcon aria-hidden="true" className="size-3" />
          </Button>
        ) : undefined
      }
      anchorId="settings-chat-tools"
      contentClassName={settingsRowListClass}
      description="Changes apply to the next turn in every chat."
      padded={false}
      title="Tools"
    >
      {value ? (
        <SettingsRow help={toolHelp[value.toolAccess]} title="Available tools">
          <SettingsSegmentedControl
            aria-label="Available tools"
            disabled={saving}
            onValueChange={(toolAccess) => void patch({ toolAccess })}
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
